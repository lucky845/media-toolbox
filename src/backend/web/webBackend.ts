// Web 后端：Worker + wasm。
//
// 关键设计：
//  - **图片任务独占一个 worker**；取消优先走软取消（给 worker 一个在检查点停下的
//    机会），未在宽限期内响应则回退 terminate。
//  - 保留一个「空闲 worker」复用，减少每次任务的 30–80 ms 启动开销。
//  - 所有 URL 都经 `import.meta.env.BASE_URL` 拼接（规格 §16）。

import { arrayBufferView } from '@/shared/byteBuffers';
import { downloadOutput } from './downloadOutput';
import { pickWebFiles } from './pickFiles';
import { pickWebOutputDirectory } from './pickOutputDirectory';
import { waitWithAbort } from '@/shared/waitWithAbort';
import { wasmPairUrls } from './wasmPairUrls';
import { videoCodecSupport, webVideoEngines, WEB_VIDEO_MAX_BYTES } from './videoCapabilities';
import { getDocBackend } from './docBackend';
import type { VideoProbeResult } from '../types';
import {
  PROTOCOL_VERSION,
  isTerminal,
  type FromWorker,
  type ToWorker,
} from './workers/protocol';
import type {
  Capabilities,
  ImageMeta,
  ImageProbeResult,
  InputRef,
  PdfMeta,
  Limits,
  LogEntry,
  OutputData,
  Progress,
  RunOptions,
  TaskPayload,
  TaskResult,
  ToolError,
} from '../types';

/** wasm 与胶水的位置：全部相对 BASE_URL，禁止硬编码绝对路径 */
function wasmUrls(): { glue: string; wasm: string } {
  return wasmPairUrls('image');
}

interface PendingTask {
  resolve: (r: TaskResult) => void;
  reject: (e: ToolError) => void;
  onProgress: (p: Progress) => void;
  onLog?: (e: LogEntry) => void;
  settled: boolean;
  /** 软取消宽限期定时器；worker 在宽限期内回送 cancelled 时清除 */
  cancelTimer?: number;
}

const cancelled: ToolError = {
  code: 'CANCELLED', message: '已取消', retryable: false, desktopHint: false,
};

/**
 * 软取消宽限期（毫秒）。
 *
 * `process_image` 是不可中断的同步调用，worker 事件循环在整段流水线期间被阻塞，
 * 主线程无法在流水线进行中确认取消。优先向 worker 发送 cancel 消息，给其一个在
 * 检查点停下的机会；若在宽限期内没有回送 cancelled，说明已进入流水线，回退硬取消
 * （terminate 重建），保证取消始终有界、及时。
 */
const CANCEL_GRACE_MS = 250;
/** Keep preflight reads responsive without retaining a whole batch of source images in memory. */
const PROBE_BATCH_READ = 4;

export class WebBackend implements Backend_ {
  readonly kind = 'web' as const;

  private worker: Worker | null = null;
  private ready = false;
  private initPromise: Promise<void> | null = null;
  private rejectInit: ((error: ToolError) => void) | null = null;
  private limitsCache: Limits | null = null;
  private capsCache: Capabilities | null = null;
  private loadPath = '';
  /** init 阶段（无 taskId）的日志，供「能力与限制」页与排障读取 */
  private initLogs: LogEntry[] = [];
  /** taskId → 待决任务 */
  private pending = new Map<string, PendingTask>();
  /**
   * 探测请求的待决项。
   *
   * 这里必须同时持有 resolve/reject/timer 三样东西：
   *  - 只存 resolve 时，worker 返回的 `error` 无处可去，只能等超时定时器触发，
   *    用户看到的是误导性的「探测超时」，而不是真实原因（如超像素上限）；
   *  - 成功时必须 clearTimeout，否则会留下野定时器（旧实现只在失败路径删过）。
   */
  private probes = new Map<
    string,
    { resolve: (results: ImageProbeResult[]) => void; reject: (e: unknown) => void; timer: number }
  >();

  // ---- 初始化 ----

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;

    const w = new Worker(new URL('./workers/image.worker.ts', import.meta.url), {
      type: 'module',
      name: 'media-image',
    });

    w.onmessage = (ev: MessageEvent<FromWorker>) => this.onMessage(ev.data);
    w.onerror = (ev) => {
      const err: ToolError = {
        code: 'INTERNAL',
        message: 'Worker 异常退出',
        detail: ev.message,
        retryable: true,
        desktopHint: false,
      };
      if (this.worker === w) this.stopWorker(err);
    };

    const { glue, wasm } = wasmUrls();
    // Worker 加载运行所需资源，生产环境的离线预缓存由 Service Worker 负责。
    const initMsg: ToWorker = { v: PROTOCOL_VERSION, type: 'init', glueUrl: glue, wasmUrl: wasm };
    w.postMessage(initMsg);

    this.worker = w;
    return w;
  }

  private init(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.initPromise) return this.initPromise;

    const w = this.ensureWorker();
    this.initPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.stopWorker({
          code: 'WASM_LOAD_FAILED',
          message: '核心模块加载超时（30 秒）',
          retryable: true,
          desktopHint: true,
        });
      }, 30_000);

      this.rejectInit = (error) => {
        clearTimeout(timeout);
        reject(error);
      };
      w.onmessage = (ev: MessageEvent<FromWorker>) => {
        if (this.worker !== w) return;
        const m = ev.data;
        if (m.type === 'ready') {
          clearTimeout(timeout);
          this.ready = true;
          this.limitsCache = m.limits;
          this.loadPath = m.loadPath;
          this.rejectInit = null;
          resolve();
          return;
        }
        if (m.type === 'error' && m.taskId === 'init') {
          clearTimeout(timeout);
          this.rejectInit = null;
          this.initPromise = null;
          this.worker = null;
          w.terminate();
          reject(m.error);
          return;
        }
        // 其他消息交给正常分发
        this.onMessage(m);
      };
    });

    return this.initPromise;
  }

  private stopWorker(error: ToolError): void {
    const worker = this.worker;
    this.worker = null;
    this.ready = false;
    this.initPromise = null;
    this.limitsCache = null;
    worker?.terminate();
    this.rejectInit?.(error);
    this.rejectInit = null;
    for (const pending of this.pending.values()) {
      if (pending.cancelTimer) {
        clearTimeout(pending.cancelTimer);
        pending.cancelTimer = undefined;
      }
      if (!pending.settled) {
        pending.settled = true;
        pending.reject(error);
      }
    }
    this.pending.clear();
    for (const [id, probe] of this.probes) {
      clearTimeout(probe.timer);
      this.probes.delete(id);
      probe.reject(error);
    }
  }

  private clearCancelTimer(p: PendingTask): void {
    if (p.cancelTimer) {
      clearTimeout(p.cancelTimer);
      p.cancelTimer = undefined;
    }
  }

  private onMessage(m: FromWorker): void {
    switch (m.type) {
      case 'ready':
        this.ready = true;
        this.limitsCache = m.limits;
        this.loadPath = m.loadPath;
        return;
      case 'probed': {
        const batch = this.probes.get(m.taskId);
        if (batch) {
          this.probes.delete(m.taskId);
          clearTimeout(batch.timer);
          batch.resolve([{ meta: m.meta }]);
        }
        return;
      }
      case 'probedBatch': {
        const batch = this.probes.get(m.taskId);
        if (batch) {
          this.probes.delete(m.taskId);
          clearTimeout(batch.timer);
          batch.resolve(m.results);
        }
        return;
      }
      case 'progress': {
        const p = this.pending.get(m.taskId);
        if (p && !p.settled) p.onProgress(m.p);
        return;
      }
      case 'done': {
        const p = this.pending.get(m.taskId);
        if (!p || p.settled) return;
        this.clearCancelTimer(p);
        p.settled = true;
        this.pending.delete(m.taskId);
        if (!m.outputName) {
          p.reject({
            code: 'INTERNAL',
            message: '图片处理结果缺少输出文件名',
            retryable: true,
            desktopHint: false,
          });
          return;
        }
        p.resolve({
          bytes: new Uint8Array(m.output),
          meta: m.meta,
          outputName: m.outputName,
        });
        return;
      }
      case 'cancelled': {
        const p = this.pending.get(m.taskId);
        if (!p || p.settled) return;
        this.clearCancelTimer(p);
        p.settled = true;
        this.pending.delete(m.taskId);
        p.reject({
          code: 'CANCELLED',
          message: '已取消',
          retryable: false,
          desktopHint: false,
        });
        return;
      }
      case 'error': {
        // 探测请求走的是 probes 而不是 pending，必须在这里一并处理，
        // 否则 worker 报的真实错误会被丢弃，只剩一个 15 秒后的「探测超时」。
        const probe = this.probes.get(m.taskId);
        if (probe) {
          this.probes.delete(m.taskId);
          clearTimeout(probe.timer);
          probe.reject(m.error);
          return;
        }
        const p = this.pending.get(m.taskId);
        if (!p || p.settled) return;
        this.clearCancelTimer(p);
        p.settled = true;
        this.pending.delete(m.taskId);
        p.reject(m.error);
        return;
      }
      case 'log': {
        if (m.taskId === 'init') {
          this.initLogs.push({ level: m.level, message: m.message, at: Date.now() });
          if (this.initLogs.length > 50) this.initLogs.shift();
          return;
        }
        const p = this.pending.get(m.taskId);
        if (p && p.onLog) {
          p.onLog({ level: m.level, message: m.message, at: Date.now() });
        }
        return;
      }
    }
  }

  // ---- Backend 接口 ----

  async capabilities(): Promise<Capabilities> {
    await this.init();

    const caps = this.capsCache ??= await this.mergeBrowserCaps();
    const installed = await this.isServiceWorkerActivated();
    return { ...caps, offline: { ...caps.offline, installed } };
  }

  /** 单独探测 SW 是否已激活（与 mergeBrowserCaps 内同一判据） */
  private async isServiceWorkerActivated(): Promise<boolean> {
    if (!('serviceWorker' in navigator)) return false;
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      return reg?.active?.state === 'activated';
    } catch {
      return false;
    }
  }

  async limits(): Promise<Limits> {
    await this.init();
    if (!this.limitsCache) throw new Error('limits 未初始化');
    // 图片处理和取消共用同一个 Worker，只能调度一个运行任务。
    return { ...this.limitsCache, maxConcurrent: 1 };
  }

  private async mergeBrowserCaps(): Promise<Capabilities> {
    // 这里的能力对象是「wasm 静态能力 + 浏览器动态能力」的合并。
    // 静态部分来自 Rust（唯一来源），动态部分只能在这里探测。
    const has = (k: string) => {
      try {
        return k in globalThis;
      } catch {
        return false;
      }
    };

    const videoEncoder = has('VideoEncoder');
    const videoDecoder = has('VideoDecoder');
    // 真实编解码器由浏览器/OS 决定，用 isConfigSupported 逐个探测而非 UA 猜（docs/COMPATIBILITY.md）。
    const codecs = await videoCodecSupport();
    const savePicker = typeof (globalThis as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function';
    const dirPicker = typeof (globalThis as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
    const sw = 'serviceWorker' in navigator;
    const coi = (self as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
    const ua = navigator.userAgent;
    const major = (/(?:Chrome|Firefox|Version)\/(\d+)/.exec(ua)?.[1] ?? '0');

    return {
      kind: 'web',
      contractVersion: 1,
      image: {
        formats: ['jpeg', 'png', 'webp', 'gif', 'bmp', 'tiff', 'qoi', 'ico'],
        avif: false,
        maxPixels: 20_000_000,
        parallel: 1,
        pngOptimize: false,
      },
      video: {
        available: videoEncoder && videoDecoder,
        engines: webVideoEngines(videoEncoder, videoDecoder),
        decoders: codecs.decoders,
        encoders: codecs.encoders,
        hardwareEncoder: false,
        maxBytes: WEB_VIDEO_MAX_BYTES,
        maxDurationSec: 300,
        inputContainers: ['mp4'],
        outputContainers: ['mp4', 'webm'],
        audioPassthrough: true,
      },
      pdf: { render: true, edit: true, maxPages: 100, maxDpi: 200 },
      office: { wordToPdf: 'structured', pdfToWord: 'structured' },
      cancel: { hard: false },
      fileSystem: { directoryPicker: dirPicker, savePicker },
      offline: { serviceWorker: sw, installed: false },
      env: { userAgentMajor: major, crossOriginIsolated: coi },
    };
  }

  probePdf(ref: InputRef, signal?: AbortSignal): Promise<PdfMeta> {
    return getDocBackend().probePdf(ref, signal);
  }

  async readPdf(ref: InputRef): Promise<ArrayBuffer> {
    if (!ref.file) throw { code: 'INVALID_PARAMS', message: 'Web PDF 预览需要浏览器文件', retryable: false, desktopHint: false } satisfies ToolError;
    return ref.file.arrayBuffer();
  }

  async run(task: TaskPayload, opts: RunOptions): Promise<TaskResult> {
    const { signal } = opts;
    if (signal.aborted) throw cancelled;

    // 视频转码走浏览器原生 WebCodecs（主线程 + 浏览器内部编解码线程），不经过 wasm worker。
    if (task.kind === 'video.transcode') {
      const { getVideoBackend } = await waitWithAbort(import('./videoBackend'), signal, cancelled);
      return getVideoBackend().run(task.input, task.params, opts);
    }

    // PDF 结构操作：委托给专用后端（它内部是 core_doc wasm worker）。
    if (
      task.kind === 'pdf.merge' || task.kind === 'pdf.split' ||
      task.kind === 'pdf.rotate' || task.kind === 'pdf.extract' || task.kind === 'pdf.reorder' ||
      task.kind === 'pdf.encrypt' || task.kind === 'pdf.decrypt'
    ) {
      return getDocBackend().run(task, opts);
    }

    // 文档结构化：docx2pdf 用 mammoth 读 docx 文本；pdf2docx 用 core_doc 的 PDF 文本抽取。
    // 两者都只产出「结构化中间产物」（JSON 段落），Web 不承诺高保真（UI 常驻声明）。
    if (task.kind === 'office.structure') {
      if (task.direction === 'docx2pdf') {
        return this.structureDocx(task.input, opts);
      }
      return getDocBackend().run(task, opts);
    }

    if (task.kind !== 'image.process') {
      throw {
        code: 'UNSUPPORTED_FORMAT',
        message: `当前版本暂不支持 ${task.kind}`,
        retryable: false,
        desktopHint: false,
      } satisfies ToolError;
    }

    await waitWithAbort(this.init(), signal, cancelled);
    if (signal.aborted) throw cancelled;
    const w = this.worker;
    if (!w) throw { code: 'WASM_LOAD_FAILED', message: 'Worker 不可用', retryable: true, desktopHint: false } satisfies ToolError;

    const file = task.input.file;
    const buf = file ? await waitWithAbort(file.arrayBuffer(), signal, cancelled) : undefined;
    if (signal.aborted || this.worker !== w) throw cancelled;

    if (!buf?.byteLength) {
      throw {
        code: 'IO',
        message: '无法读取文件内容',
        retryable: false,
        desktopHint: false,
      } satisfies ToolError;
    }

    const onAbort = () => this.cancel(opts.taskId);
    return new Promise<TaskResult>((resolve, reject) => {
      const p: PendingTask = {
        resolve,
        reject,
        onProgress: opts.onProgress,
        onLog: opts.onLog,
        settled: false,
      };
      this.pending.set(opts.taskId, p);

      signal.addEventListener('abort', onAbort, { once: true });

      const msg: ToWorker = {
        v: PROTOCOL_VERSION,
        type: 'run',
        taskId: opts.taskId,
        input: buf,
        inputName: task.input.name,
        params: task.params,
        encode: task.encode,
      };
      try {
        w.postMessage(msg, [buf]);
      } catch (error) {
        this.pending.delete(opts.taskId);
        reject(error);
      }
    }).finally(() => signal.removeEventListener('abort', onAbort));
  }

  cancel(taskId: string): void {
    const p = this.pending.get(taskId);
    if (!p || p.settled) return;

    // 优先软取消：向 worker 发送 cancel 消息，给其一个在检查点（探测后、流水线前）
    // 停下的机会，保留 worker 供后续任务复用，避免每次取消都重建 wasm。
    // process_image 是不可中断的同步调用：若宽限期内没有回送 cancelled，说明已
    // 进入流水线，回退硬取消（terminate 重建），保证取消有界、及时。
    const w = this.worker;
    if (w) {
      try {
        w.postMessage({ v: PROTOCOL_VERSION, type: 'cancel', taskId } satisfies ToWorker);
      } catch {
        this.stopWorker(cancelled);
        return;
      }
      p.cancelTimer = window.setTimeout(() => {
        if (this.pending.get(taskId) === p && !p.settled) {
          this.stopWorker(cancelled);
        }
      }, CANCEL_GRACE_MS);
    } else {
      this.stopWorker(cancelled);
    }
  }

  /** 探测单张图（不入队） */
  probe(ref: InputRef, signal?: AbortSignal): Promise<ImageMeta> {
    return this.probeChunk([ref], signal).then((results) => {
      const result = results[0]!;
      if (result.error) throw result.error;
      return result.meta;
    });
  }

  /** Probe several images in memory-bounded chunks; a failed file does not shift later results. */
  async probeBatch(refs: InputRef[]): Promise<ImageProbeResult[]> {
    const results: ImageProbeResult[] = [];
    for (let start = 0; start < refs.length; start += PROBE_BATCH_READ) {
      results.push(...await this.probeChunk(refs.slice(start, start + PROBE_BATCH_READ)));
    }
    return results;
  }

  private async probeChunk(refs: InputRef[], signal?: AbortSignal): Promise<ImageProbeResult[]> {
    if (refs.length === 0) return [];
    signal?.throwIfAborted();
    await waitWithAbort(this.init(), signal);
    signal?.throwIfAborted();
    const w = this.worker;
    if (!w) throw new Error('worker 不可用');
    const read = await waitWithAbort(Promise.allSettled(refs.map((ref) => ref.file?.arrayBuffer() ?? new ArrayBuffer(0))), signal);
    signal?.throwIfAborted();
    if (this.worker !== w) throw cancelled;
    const results: Array<ImageProbeResult | undefined> = refs.map((_, index): ImageProbeResult | undefined => {
      const outcome = read[index]!;
      if (outcome.status === 'fulfilled') return undefined;
      return {
        error: {
          code: 'IO',
          message: '无法读取文件内容',
          detail: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
          retryable: true,
          desktopHint: false,
        },
      };
    });
    const readable = read.flatMap((outcome, index) => outcome.status === 'fulfilled' ? [{ index, input: outcome.value }] : []);
    if (readable.length === 0) return results as ImageProbeResult[];
    const taskId = `probe-${Math.random().toString(36).slice(2, 10)}`;

    const request = new Promise<ImageProbeResult[]>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.probes.delete(taskId);
        reject(new Error('探测超时'));
      }, 15_000);
      this.probes.set(taskId, { resolve, reject, timer });
      try {
        w.postMessage(
          { v: PROTOCOL_VERSION, type: 'probeBatch', taskId, inputs: readable.map(({ input }) => input) } satisfies ToWorker,
          readable.map(({ input }) => input),
        );
      } catch (error) {
        clearTimeout(timer);
        this.probes.delete(taskId);
        reject(error);
      }
    });
    const probed = await waitWithAbort(request, signal).finally(() => {
      const probe = this.probes.get(taskId);
      if (!probe) return;
      clearTimeout(probe.timer);
      this.probes.delete(taskId);
      probe.reject(signal?.reason);
    });
    probed.forEach((result, position) => {
      results[readable[position]!.index] = result;
    });
    return results as ImageProbeResult[];
  }

  private async structureDocx(ref: InputRef, opts: RunOptions): Promise<TaskResult> {
    if (!ref.file) {
      throw { code: 'IO', message: '结构化读取需要浏览器文件对象', retryable: false, desktopHint: false } satisfies ToolError;
    }
    const { signal } = opts;
    const input = await waitWithAbort(ref.file.arrayBuffer(), signal, cancelled);
    if (signal.aborted) throw cancelled;
    const worker = new Worker(new URL('./workers/docx.worker.ts', import.meta.url), { type: 'module', name: 'media-docx' });
    let output: { bytes: ArrayBuffer; paragraphs: number };
    try {
      output = await waitWithAbort(new Promise<typeof output>((resolve, reject) => {
        worker.onmessage = ({ data }: MessageEvent<typeof output | { error: string }>) => {
          if ('error' in data) reject({ code: 'DECODE_FAILED', message: '无法解析 Word 文档', detail: data.error, retryable: false, desktopHint: true } satisfies ToolError);
          else resolve(data);
        };
        worker.onerror = (error) => reject({ code: 'INTERNAL', message: 'Word 解析 Worker 发生错误', detail: error.message, retryable: true, desktopHint: false } satisfies ToolError);
        worker.onmessageerror = () => reject({ code: 'INTERNAL', message: '无法读取 Word 解析结果', retryable: true, desktopHint: false } satisfies ToolError);
        worker.postMessage(input, [input]);
      }), signal, cancelled);
      if (signal.aborted) throw cancelled;
    } finally {
      worker.terminate();
    }
    opts.onProgress({ done: 1, total: 1, phase: 'finalizing', unit: 'percent' });
    const bytes = new Uint8Array(output.bytes);
    return {
      bytes,
      outputName: 'structured.json',
      meta: {
        outFormat: 'pdf',
        outWidth: 0,
        outHeight: 0,
        inputBytes: ref.size,
        outputBytes: bytes.length,
        outputHash: '',
        savingsRatio: 0,
        savingsText: `${output.paragraphs} 个结构化段落（不承诺高保真）`,
      },
    };
  }

  /** 视频探测（Web 侧由 mp4box 解封装，主线程，无字节进 wasm） */
  async probeVideo(ref: InputRef, signal?: AbortSignal): Promise<VideoProbeResult> {
    signal?.throwIfAborted();
    if (!ref.file) throw new Error('视频探测需要浏览器文件对象');
    const { getVideoBackend } = await waitWithAbort(import('./videoBackend'), signal);
    return getVideoBackend().probe(ref, signal);
  }

  pickFiles(accept: string, multiple: boolean): Promise<InputRef[]> {
    return pickWebFiles(accept, multiple);
  }

  pickOutputDirectory = pickWebOutputDirectory;

  async saveOutput(bytes: OutputData, name: string, options?: { directDownload?: boolean }): Promise<'downloaded' | 'saved' | 'cancelled'> {
    // 优先用 File System Access API（可让用户选目录），降级到 <a download>
    const picker = (globalThis as {
      showSaveFilePicker?: (o: unknown) => Promise<FileSystemFileHandle>;
    }).showSaveFilePicker;

    if (picker && !options?.directDownload) {
      try {
        const handle = await picker({
          suggestedName: name,
          types: [
            {
              description: '输出文件',
              accept: { 'application/octet-stream': [`.${name.split('.').pop() ?? 'bin'}`] },
            },
          ],
        });
        const writable = await handle.createWritable();
        await writable.write(bytes instanceof Blob ? bytes : arrayBufferView(bytes));
        await writable.close();
        return 'saved';
      } catch (e) {
        if ((e as { name?: string }).name === 'AbortError') return 'cancelled';
        // 其他错误（权限、不支持的类型）降级到下载
      }
    }

    return downloadOutput(bytes, name);
  }

  /** 本机加载路径（排障用） */
  getLoadPath(): string {
    return this.loadPath;
  }

  /** init 阶段日志（含 MIME 降级信息），不落盘不外发 */
  getInitLogs(): LogEntry[] {
    return [...this.initLogs];
  }

  dispose(): void {
    this.stopWorker({ code: 'CANCELLED', message: '后端已释放', retryable: false, desktopHint: false });
  }
}

// 避免循环依赖：Backend 类型在 types.ts，这里只是实现
import type { Backend as Backend_ } from '../types';

void isTerminal;
