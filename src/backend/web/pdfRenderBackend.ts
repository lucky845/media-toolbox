// PDF→图片渲染后端（主线程执行 pdf.js）。
//
// 关键架构决策（由真实 Chromium 原型验证，不要改成「专用 Worker 内跑 pdf.js」）：
//   1. pdf.js 6.x 的 ESM 构建强制要求 GlobalWorkerOptions.workerSrc，getDocument 会在
//      调用方上下文里再 new Worker(pdf.worker.min.mjs, {type:'module'})。在专用 Worker
//      内派生嵌套 Worker 后，握手消息无法被内部 MessageHandler 消费，task.promise 永久挂起。
//   2. pdf.js 的 worker 侧渲染（rendererSrc）依赖 globalThis.document.fonts —— 专用 Worker
//      里没有 document，这条路也不通。
//   3. 默认 DOMCanvasFactory 同样依赖 document。
// 因此：pdf.min.mjs 在主线程**动态 import**（独立懒加载 chunk），解析交给 pdf.js 自带的
// pdf.worker.min.mjs（本来就不阻塞主线程），逐页渲染到 OffscreenCanvas，页间主动 yield，
// 只有可见页才进入 DOM（由 PdfPreview 的 IntersectionObserver 负责）。
//
// 这不是「把渲染塞回主线程假装没事」：每页渲染只有几十毫秒，页间 await setTimeout(0)
// 让 UI 有机会响应；解析这一重活仍在 pdf.js 自己的 Worker 里。

import type { PageRange, PdfRenderParams, RunOptions, TaskResult, ToolError } from '../types';
import { installPdfJsMapCompat } from './pdfMapCompat';

// pdf.js 只在编译期提供类型；运行时通过 BASE_URL 拼出的同源 URL 动态 import，
// 不进 Vite 模块图（路径必须是 /pdfjs/pdf.min.mjs，见 scripts/build/copy-pdfjs.mjs）。
interface PdfViewport {
  width: number;
  height: number;
}

interface EncodedImage {
  blob: Blob;
  format: PdfRenderParams['format'];
}

interface PdfPageLike {
  getViewport(opts: { scale: number }): PdfViewport;
  render(opts: {
    canvasContext: OffscreenCanvasRenderingContext2D;
    viewport: PdfViewport;
    background: string;
  }): { promise: Promise<void>; cancel(): void };
  cleanup(): void;
}

interface PdfDocLike {
  numPages: number;
  getPage(n: number): Promise<PdfPageLike>;
}

interface PdfLoadingTask {
  promise: Promise<PdfDocLike>;
  destroy(): Promise<void>;
}

interface PdfJsLike {
  GlobalWorkerOptions: {
    workerSrc: string;
  };
  getDocument(src: {
    data: Uint8Array;
    useSystemFonts: boolean;
    BinaryDataFactory: typeof PdfBinaryDataFactory;
  }): PdfLoadingTask;
}

const MAX_PREVIEW_PIXELS = 2_000_000;
const MAX_PAGE_PIXELS = 20_000_000; // 与 Web 图片阈值一致
const MAX_LONG_IMAGE_PIXELS = 40_000_000;
const MAX_LONG_IMAGE_SIDE = 16_384;
const LONG_IMAGE_GAP = 8;

function cancelled(): ToolError {
  return { code: 'CANCELLED', message: '已取消', retryable: false, desktopHint: false };
}

async function waitForPdfStep<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(cancelled());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, interrupted]);
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
}

function toToolError(e: unknown, signal?: AbortSignal): ToolError {
  if (signal?.aborted) return cancelled();
  const detail = e instanceof Error ? e.message : String(e);
  if (/password|encrypted/i.test(detail)) {
    return {
      code: 'DECODE_FAILED',
      message: 'PDF 已加密，在线版无法渲染',
      detail,
      retryable: false,
      desktopHint: true,
    };
  }
  if (/invalid page|out of range/i.test(detail)) {
    return { code: 'INVALID_PARAMS', message: '页码超出范围', detail, retryable: false, desktopHint: false };
  }
  return {
    code: 'DECODE_FAILED',
    message: 'PDF 渲染失败',
    detail,
    retryable: false,
    desktopHint: true,
  };
}

function baseUrl(): string {
  const base = import.meta.env.BASE_URL || '/';
  return base.endsWith('/') ? base : `${base}/`;
}

class PdfBinaryDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    if (kind !== 'standardFontDataUrl' || !/^Foxit[A-Za-z]+\.pfb$/.test(filename)) {
      throw new Error(`PDF resource unavailable: ${kind}/${filename}`);
    }
    const response = await fetch(`${baseUrl()}pdfjs/standard_fonts/${filename}`);
    if (!response.ok) throw new Error(`PDF font unavailable: ${filename} (${response.status})`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

/** FNV-1a，仅用于结果元信息里给个稳定摘要，不用于安全用途 */
async function shortHash(blob: Blob | undefined): Promise<string> {
  let h = 0x811c9dc5;
  if (blob) {
    const chunks = blob.stream().getReader();
    try {
      while (true) {
        const { value, done } = await chunks.read();
        if (done) break;
        for (const byte of value) {
          h ^= byte;
          h = Math.imul(h, 0x01000193);
        }
      }
    } finally {
      chunks.releaseLock();
    }
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function pageScale(page: PdfPageLike, dpi: number, maxWidth = Infinity, maxPixels = MAX_PAGE_PIXELS): number {
  const { width, height } = page.getViewport({ scale: 1 });
  const wanted = dpi / 72;
  if (!(width > 0) || !(height > 0)) return wanted;
  return Math.min(wanted, maxWidth / width, Math.sqrt(maxPixels / (width * height)));
}

async function encodeCanvas(canvas: OffscreenCanvas, format: PdfRenderParams['format'], quality: number): Promise<EncodedImage> {
  const type = `image/${format}`;
  const blob = await canvas.convertToBlob({ type, quality }).catch((error) => {
    if (format === 'png') throw error;
    return canvas.convertToBlob({ type: 'image/png' });
  });
  const actualFormat = blob.type === 'image/png' ? 'png' : format;
  if (blob.type !== `image/${actualFormat}`) {
    throw {
      code: 'ENCODE_FAILED',
      message: '浏览器返回了无法识别的图片格式',
      detail: blob.type,
      retryable: false,
      desktopHint: false,
    } satisfies ToolError;
  }
  return { blob, format: actualFormat };
}

function extension(format: PdfRenderParams['format']): string {
  return format === 'jpeg' ? 'jpg' : format;
}

function sleep0(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

let libPromise: Promise<PdfJsLike> | null = null;

function loadLib(): Promise<PdfJsLike> {
  if (libPromise) return libPromise;
  installPdfJsMapCompat();
  const url = `${baseUrl()}pdfjs/pdf.min.mjs`;
  libPromise = import(/* @vite-ignore */ url)
    .then((mod) => {
      const lib = mod as unknown as PdfJsLike;
      const workerSource = [
        'const proto = globalThis.Map.prototype;',
        "if (typeof proto.getOrInsertComputed !== 'function') Object.defineProperty(proto, 'getOrInsertComputed', { configurable: true, writable: true, value(key, callback) { if (this.has(key)) return this.get(key); const value = callback(key); this.set(key, value); return value; } });",
        `await import(${JSON.stringify(new URL(`${baseUrl()}pdfjs/pdf.worker.min.mjs`, globalThis.location.href).href)});`,
      ].join('\n');
      // All document sessions share this URL. Each loading task owns its worker.
      lib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
      return lib;
    })
    .catch((e) => {
      libPromise = null;
      throw e;
    });
  return libPromise;
}

export class PdfRenderBackend {
  private documentPromise: Promise<PdfDocLike> | null = null;
  private loadingTask: PdfLoadingTask | null = null;
  private disposed = false;

  constructor(private readonly file: File) {}

  private open(): Promise<PdfDocLike> {
    if (this.disposed) return Promise.reject(cancelled());
    this.documentPromise ??= this.loadDocument();
    return this.documentPromise;
  }

  private async loadDocument(): Promise<PdfDocLike> {
    try {
      const lib = await loadLib();
      if (this.disposed) throw cancelled();
      const data = new Uint8Array(await this.file.arrayBuffer());
      if (this.disposed) throw cancelled();
      this.loadingTask = lib.getDocument({ data, useSystemFonts: true, BinaryDataFactory: PdfBinaryDataFactory });
      return await this.loadingTask.promise;
    } catch (e) {
      this.destroyLoadingTask();
      throw this.disposed ? cancelled() : toToolError(e);
    }
  }

  private destroyLoadingTask(): void {
    const task = this.loadingTask;
    this.loadingTask = null;
    if (task) void task.destroy().catch(() => {});
  }

  private async renderCanvas(page: PdfPageLike, viewport: PdfViewport, signal: AbortSignal): Promise<OffscreenCanvas> {
    if (signal.aborted) throw cancelled();
    // pdf.js tracks active canvases across render cancellation. Allocate one per render.
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)));
    try {
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) throw new Error('无法获取 OffscreenCanvas 2D 上下文');
      const task = page.render({ canvasContext: ctx, viewport, background: '#ffffff' });
      const onAbort = () => task.cancel();
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        await task.promise;
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
      if (signal.aborted) throw cancelled();
      return canvas;
    } catch (e) {
      canvas.width = 0;
      throw toToolError(e, signal);
    } finally {
      page.cleanup();
    }
  }

  /** 调用方消费画布后释放像素缓冲。 */
  async renderPreviewPage(pageNumber: number, dpi: number, maxWidth: number, signal: AbortSignal): Promise<OffscreenCanvas> {
    if (signal.aborted) throw cancelled();
    try {
      const doc = await waitForPdfStep(this.open(), signal);
      if (signal.aborted) throw cancelled();
      const page = await waitForPdfStep(doc.getPage(pageNumber), signal);
      const scale = pageScale(page, dpi, maxWidth, MAX_PREVIEW_PIXELS);
      return this.renderCanvas(page, page.getViewport({ scale }), signal);
    } catch (e) {
      throw toToolError(e, signal);
    }
  }

  private resolvePages(doc: PdfDocLike, ranges: PageRange[]): number[] {
    if (!ranges.length) return Array.from({ length: doc.numPages }, (_, index) => index + 1);
    const selected = new Set<number>();
    for (const range of ranges) {
      const from = Math.max(1, range.from);
      const to = Math.min(doc.numPages, range.toInclusive);
      for (let page = from; page <= to; page++) selected.add(page);
    }
    return [...selected].sort((a, b) => a - b);
  }

  private async renderLongImage(
    doc: PdfDocLike,
    pages: number[],
    params: PdfRenderParams,
    opts: RunOptions,
  ): Promise<EncodedImage & { width: number; height: number }> {
    const { signal } = opts;
    const layout: Array<{ page: PdfPageLike; scale: number; width: number; height: number; top: number }> = [];
    let totalWidth = 0;
    let totalHeight = 0;
    for (const number of pages) {
      if (signal.aborted) throw cancelled();
      const page = await waitForPdfStep(doc.getPage(number), signal);
      const scale = pageScale(page, params.dpi);
      const viewport = page.getViewport({ scale });
      const width = Math.max(1, Math.round(viewport.width));
      const height = Math.max(1, Math.round(viewport.height));
      if (layout.length) totalHeight += LONG_IMAGE_GAP;
      layout.push({ page, scale, width, height, top: totalHeight });
      totalWidth = Math.max(totalWidth, width);
      totalHeight += height;
    }
    const scale = Math.min(1, Math.sqrt(MAX_LONG_IMAGE_PIXELS / (totalWidth * totalHeight)),
      MAX_LONG_IMAGE_SIDE / totalWidth, MAX_LONG_IMAGE_SIDE / totalHeight);
    const width = Math.max(1, Math.floor(totalWidth * scale));
    const height = Math.max(1, Math.floor(totalHeight * scale));
    if (signal.aborted) throw cancelled();
    const composite = new OffscreenCanvas(width, height);
    try {
      const ctx = composite.getContext('2d', { alpha: false });
      if (!ctx) throw new Error('无法创建长图画布');
      ctx.fillStyle = params.background || '#ffffff';
      ctx.fillRect(0, 0, width, height);
      for (const [i, entry] of layout.entries()) {
        opts.onProgress({ done: i, total: pages.length, phase: 'decoding', unit: 'pages' });
        // Scale cumulative coordinates so per-page rounding cannot clip the last page.
        const top = Math.floor(entry.top * scale);
        const bottom = Math.floor((entry.top + entry.height) * scale);
        const pageWidth = Math.max(1, Math.floor(entry.width * scale));
        const viewport = entry.page.getViewport({ scale: entry.scale * scale });
        const canvas = await this.renderCanvas(entry.page, viewport, signal);
        try {
          ctx.drawImage(canvas, 0, top, pageWidth, bottom - top);
        } finally {
          canvas.width = 0;
        }
        if (i % 2 === 1) await sleep0();
      }
      if (signal.aborted) throw cancelled();
      const image = await encodeCanvas(composite, params.format, params.quality);
      return { ...image, width, height };
    } finally {
      composite.width = 0;
    }
  }

  /** 渲染并导出。多页时 outputs 里逐页返回；longImage 时合成一张长图。 */
  async render(
    params: PdfRenderParams,
    opts: RunOptions,
    /** 页数上限来自 capabilities().pdf.maxPages（-1 表示不限）；不再在渲染层硬编码。 */
    maxPages = 100,
  ): Promise<TaskResult> {
    const { signal } = opts;
    if (signal.aborted) throw cancelled();
    const doc = await waitForPdfStep(this.open(), signal);
    const pages = this.resolvePages(doc, params.pages);
    if (!pages.length) throw { code: 'INVALID_PARAMS', message: '页码范围内没有页面', retryable: false, desktopHint: false } satisfies ToolError;
    if (maxPages > 0 && pages.length > maxPages) {
      throw {
        code: 'PAGE_LIMIT',
        message: `当前形态单次最多渲染 ${maxPages} 页，请缩小页码范围`,
        retryable: false,
        desktopHint: true,
      } satisfies ToolError;
    }

    let outputBlob: Blob | undefined;
    let outName = '';
    let outFormat = params.format;
    let outWidth = 0;
    let outHeight = 0;
    const outputs: Array<{ name: string; bytes: Blob }> = [];

    if (params.longImage && pages.length > 1) {
      const result = await this.renderLongImage(doc, pages, params, opts);
      outputBlob = result.blob;
      outFormat = result.format;
      outWidth = result.width;
      outHeight = result.height;
      outName = `pages-${pages[0]}-${pages[pages.length - 1]}-long.${extension(result.format)}`;
    } else {
      for (let i = 0; i < pages.length; i++) {
        if (signal.aborted) throw cancelled();
        opts.onProgress?.({ done: i, total: pages.length, phase: 'decoding', unit: 'pages' });
        const page = await waitForPdfStep(doc.getPage(pages[i]!), signal);
        const canvas = await this.renderCanvas(page, page.getViewport({ scale: pageScale(page, params.dpi) }), signal);
        try {
          const image = await encodeCanvas(canvas, params.format, params.quality);
          outputs.push({
            name: `page-${String(pages[i]!).padStart(3, '0')}.${extension(image.format)}`,
            bytes: image.blob,
          });
          if (i === 0) {
            outFormat = image.format;
            outWidth = canvas.width;
            outHeight = canvas.height;
            outputBlob = image.blob;
            outName = outputs[0]!.name;
          }
        } finally {
          canvas.width = 0;
        }
        if (i % 2 === 1) await sleep0();
      }
    }

    if (signal.aborted) throw cancelled();
    const outputHash = await waitForPdfStep(shortHash(outputBlob), signal);
    opts.onProgress?.({ done: pages.length, total: pages.length, phase: 'finalizing', unit: 'pages' });
    return {
      bytes: new Uint8Array(0),
      outputBlob: outputs.length > 1 ? undefined : outputBlob,
      outputs: outputs.length > 1 ? outputs : undefined,
      outputName: outName,
      meta: {
        outFormat,
        outWidth,
        outHeight,
        inputBytes: this.file.size,
        outputBytes: outputs.length ? outputs.reduce((s, o) => s + o.bytes.size, 0) : outputBlob?.size ?? 0,
        outputHash,
        savingsRatio: 0,
        savingsText: 'PDF 渲染为图片',
      },
    };
  }

  dispose(): void {
    this.disposed = true;
    this.documentPromise = null;
    this.destroyLoadingTask();
  }
}
