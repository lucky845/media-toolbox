// 桌面后端：Tauri invoke + listen。
//
// 与 Web 后端的差异**只在这里**：
//  - 输入是文件路径（不读进 JS），输出写文件（不经过 JS 内存）
//  - 进度走 Tauri event（100ms 一次，节流在 Rust 侧）
//  - 取消是硬取消（信号 + 进程树），所以 cancel.hard === true
//
// 这个文件通过动态 import 加载，不会进 Web 首屏包。

import type { UnlistenFn } from '@tauri-apps/api/event';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { waitWithAbort } from '@/shared/waitWithAbort';
import { outputSize } from '@/shared/byteBuffers';

import type {
  Backend,
  Capabilities,
  ImageMeta,
  ImageResultMeta,
  InputRef,
  PdfMeta,
  Limits,
  LogEntry,
  OutputData,
  OutputDirectoryWriter,
  Progress,
  RunOptions,
  TaskPayload,
  TaskResult,
  ToolError,
  VideoProbeResult,
  VideoResultMeta,
} from '../types';

interface DesktopProgressEvent {
  taskId: string;
  done: number;
  total: number;
  phase: Progress['phase'];
  unit: Progress['unit'];
  speed?: number;
  etaSec?: number;
}

interface DesktopLogEvent {
  taskId: string;
  level: LogEntry['level'];
  message: string;
}

export class DesktopBackend implements Backend {
  readonly kind = 'desktop' as const;

  private capabilitiesPromise?: Promise<Capabilities>;
  private limitsCache: Limits | null = null;
  private listenerRegistration?: Promise<UnlistenFn[]>;
  private pendingSave = Promise.resolve();

  private attachListeners(): Promise<UnlistenFn[]> {
    if (!this.listenerRegistration) {
      const registration = this.registerListeners();
      this.listenerRegistration = registration;
      void registration.catch(() => {
        if (this.listenerRegistration === registration) this.listenerRegistration = undefined;
      });
    }
    return this.listenerRegistration;
  }

  private async registerListeners(): Promise<UnlistenFn[]> {
    const stopProgress = await listen<DesktopProgressEvent>('task://progress', (ev) => {
      this.progressHandlers.get(ev.payload.taskId)?.({
        done: ev.payload.done,
        total: ev.payload.total,
        phase: ev.payload.phase,
        unit: ev.payload.unit,
      });
    });
    try {
      const stopLog = await listen<DesktopLogEvent>('task://log', (ev) => {
        this.logHandlers.get(ev.payload.taskId)?.({
          level: ev.payload.level,
          message: ev.payload.message,
          at: Date.now(),
        });
      });
      return [stopProgress, stopLog];
    } catch (error) {
      stopProgress();
      throw error;
    }
  }

  private progressHandlers = new Map<string, (p: Progress) => void>();
  private logHandlers = new Map<string, (e: LogEntry) => void>();

  capabilities(): Promise<Capabilities> {
    this.capabilitiesPromise ??= this.attachListeners()
      .then(() => invoke<Capabilities>('probe_capabilities'))
      .catch((error) => {
        this.capabilitiesPromise = undefined;
        throw error;
      });
    return this.capabilitiesPromise;
  }

  async limits(): Promise<Limits> {
    if (this.limitsCache) return this.limitsCache;
    const caps = await this.capabilities();
    // 桌面阈值来自 capabilities 里的 image.maxPixels 等（同一份 Rust 常量）
    // 这里构造一个与 Web 同形状的 Limits，避免 UI 两套代码
    const l: Limits = {
      maxPixels: Number.MAX_SAFE_INTEGER,
      maxBytes: caps.video.maxBytes > 0 ? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER,
      maxBatch: Number.MAX_SAFE_INTEGER,
      maxDurationSec: Number.MAX_SAFE_INTEGER,
      maxPages: Number.MAX_SAFE_INTEGER,
      maxMemoryBytes: 0,
      maxConcurrent: 4,
      isRestricted: false,
    };
    this.limitsCache = l;
    return l;
  }

  async run(task: TaskPayload, opts: RunOptions): Promise<TaskResult> {
    await this.attachListeners();
    if (opts.signal.aborted) {
      throw { code: 'CANCELLED', message: '任务已取消', retryable: true, desktopHint: false } satisfies ToolError;
    }
    this.progressHandlers.set(opts.taskId, opts.onProgress);
    if (opts.onLog) this.logHandlers.set(opts.taskId, opts.onLog);

    const onAbort = () => this.cancel(opts.taskId);
    opts.signal.addEventListener('abort', onAbort, { once: true });

    try {
      if (task.kind === 'image.process') {
        // 桌面：路径进、路径出。中间的字节不进 JS。
        if (!task.input.path) {
          throw {
            code: 'INVALID_PARAMS',
            message: '桌面端需要文件路径',
            retryable: false,
            desktopHint: false,
          } satisfies ToolError;
        }
        // 输出路径由 Rust 决定（同目录 + 命名规则），前端只拿回结果元数据
        const r = await invoke<{
          outputPath: string;
          meta: ImageResultMeta;
          outputBytes: number;
        }>('image_process', {
          args: {
            inputPath: task.input.path,
            params: task.params,
            encode: task.encode,
            taskId: opts.taskId,
          },
        });

        const name = r.outputPath.split(/[\\/]/).pop() ?? 'output';
        const preview = opts.preview !== false && r.outputBytes <= 8 * 1024 * 1024 && r.meta.outFormat !== 'qoi' && r.meta.outFormat !== 'tiff'
          ? await invoke<ArrayBuffer>('read_output_preview', { path: r.outputPath }).catch(() => undefined)
          : undefined;
        return {
          bytes: preview ? new Uint8Array(preview) : new Uint8Array(0),
          meta: r.meta,
          outputName: name,
          savedOutputs: [{ name, path: r.outputPath, bytes: r.outputBytes }],
        };
      }

      if (task.kind === 'pdf.merge' || task.kind === 'pdf.split' || task.kind === 'pdf.rotate' || task.kind === 'pdf.extract' || task.kind === 'pdf.reorder' ||
      task.kind === 'pdf.encrypt' || task.kind === 'pdf.decrypt') {
        const requirePath = (ref: InputRef) => {
          if (ref.path) return ref.path;
          throw { code: 'INVALID_PARAMS', message: '桌面端 PDF 操作需要文件路径', retryable: false, desktopHint: false } satisfies ToolError;
        };
        let request: Record<string, unknown>;
        let inputBytes: number;
        if (task.kind === 'pdf.merge') {
          request = { kind: task.kind, inputPaths: task.inputs.map(requirePath), taskId: opts.taskId };
          inputBytes = task.inputs.reduce((n, ref) => n + ref.size, 0);
        } else {
          const { input, ...operation } = task;
          request = { ...operation, inputPath: requirePath(input), taskId: opts.taskId };
          inputBytes = input.size;
        }
        const r = await invoke<{ outputName: string; outputs: Array<{ name: string; path: string; bytes: number }>; text?: string }>('pdf_run', { request });
        return {
          bytes: new Uint8Array(0), text: r.text, outputName: r.outputName,
          savedOutputs: r.outputs,
          meta: {
            outFormat: 'pdf', outWidth: 0, outHeight: 0, inputBytes,
            outputBytes: r.outputs.reduce((n, out) => n + out.bytes, 0),
            outputHash: '', savingsRatio: 0, savingsText: `已写入 ${r.outputName}`,
          },
        };
      }

      if (task.kind === 'office.convert') {
        // 桌面：LibreOffice headless 原生转换，输出路径由 Rust 决定并已写盘。
        if (!task.input.path) {
          throw {
            code: 'INVALID_PARAMS',
            message: '桌面端需要文件路径',
            retryable: false,
            desktopHint: false,
          } satisfies ToolError;
        }
        const r = await invoke<{ outputPath: string; direction: string }>('office_convert', {
          inputPath: task.input.path,
          direction: task.direction,
          taskId: opts.taskId,
        });
        return {
          bytes: new Uint8Array(0),
          meta: {
            outFormat: 'pdf',
            outWidth: 0,
            outHeight: 0,
            inputBytes: task.input.size,
            outputBytes: 0,
            outputHash: '',
            savingsRatio: 0,
            savingsText: `已写入 ${r.outputPath.split(/[\\/]/).pop() ?? '文件'}`,
          },
          outputName: r.outputPath.split(/[\\/]/).pop() ?? 'document',
        };
      }

      if (task.kind === 'video.transcode') {
        // 桌面：ffprobe 探测 + FFmpeg sidecar 转码，输出路径由 Rust 决定（不经过 JS 字节）。
        if (!task.input.path) {
          throw {
            code: 'INVALID_PARAMS',
            message: '桌面端需要文件路径',
            retryable: false,
            desktopHint: false,
          } satisfies ToolError;
        }
        const p = task.params;
        const r = await invoke<VideoResultMeta & { outputPath: string }>('video_transcode', {
          args: {
            inputPath: task.input.path,
            container: p.container,
            bitrateMbps: p.bitrateMbps,
            scalePercent: p.scalePercent,
            fps: p.fps > 0 ? p.fps : undefined,
            keepAudio: p.keepAudio,
            taskId: opts.taskId,
          },
        });
        // 桌面转码已写盘；只回传一个空字节占位（预览/保存由 UI 用 outputPath 处理）。
        return {
          bytes: new Uint8Array(0),
          meta: {
            outFormat: p.container,
            outWidth: r.outWidth,
            outHeight: r.outHeight,
            inputBytes: r.inputBytes ?? task.input.size,
            outputBytes: r.outputBytes ?? 0,
            outputHash: '',
            savingsRatio: (r.inputBytes ?? task.input.size) > 0 && r.outputBytes !== undefined
              ? ((r.inputBytes ?? task.input.size) - r.outputBytes) / (r.inputBytes ?? task.input.size)
              : 0,
            savingsText: `已写入 ${r.outputPath.split(/[\\/]/).pop() ?? '文件'}`,
          },
          outputName: r.outputPath.split(/[\\/]/).pop() ?? 'video',
        };
      }

      throw {
        code: 'UNSUPPORTED_FORMAT',
        message: `当前版本暂不支持 ${task.kind}`,
        retryable: false,
        desktopHint: false,
      } satisfies ToolError;
    } finally {
      opts.signal.removeEventListener('abort', onAbort);
      this.progressHandlers.delete(opts.taskId);
      this.logHandlers.delete(opts.taskId);
    }
  }

  async readImagePreview(ref: InputRef): Promise<ArrayBuffer> {
    if (!ref.path) throw { code: 'INVALID_PARAMS', message: '桌面端需要图片路径', retryable: false, desktopHint: false } satisfies ToolError;
    return invoke('read_output_preview', { path: ref.path });
  }

  /** PDF 探测：桌面读取路径，Rust 只返回元数据。 */
  async probePdf(ref: InputRef, signal?: AbortSignal): Promise<PdfMeta> {
    signal?.throwIfAborted();
    if (!ref.path) throw { code: 'INVALID_PARAMS', message: '桌面端 PDF 探测需要文件路径', retryable: false, desktopHint: false } satisfies ToolError;
    return waitWithAbort(invoke<PdfMeta>('pdf_probe', { inputPath: ref.path }), signal);
  }

  async probePdfWithPreview(ref: InputRef, signal: AbortSignal): Promise<{ meta: PdfMeta; file?: File }> {
    signal.throwIfAborted();
    const response = await waitWithAbort(invoke<ArrayBuffer>('pdf_probe_preview', { inputPath: ref.path }), signal);
    signal.throwIfAborted();
    const trailer = response.byteLength - 4;
    const metadataStart = trailer - new DataView(response).getUint32(trailer, true);
    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(response, metadataStart, trailer - metadataStart))) as PdfMeta;
    const file = metadataStart > 0
      ? new File([new Uint8Array(response, 0, metadataStart)], ref.name, { type: 'application/pdf' })
      : undefined;
    return { meta, file };
  }

  /** 图片探测：桌面读取路径，Rust 只返回元数据。 */
  async probe(ref: InputRef, signal?: AbortSignal): Promise<ImageMeta> {
    signal?.throwIfAborted();
    if (!ref.path) {
      throw {
        code: 'INVALID_PARAMS',
        message: '桌面端图片探测需要文件路径',
        retryable: false,
        desktopHint: false,
      } satisfies ToolError;
    }
    return waitWithAbort(invoke<ImageMeta>('image_probe', { inputPath: ref.path }), signal);
  }

  /** 视频探测：桌面走 ffprobe command（只解元数据） */
  async probeVideo(ref: InputRef, signal?: AbortSignal): Promise<VideoProbeResult> {
    signal?.throwIfAborted();
    if (!ref.path) {
      throw {
        code: 'INVALID_PARAMS',
        message: '桌面端视频探测需要文件路径',
        retryable: false,
        desktopHint: false,
      } satisfies ToolError;
    }
    const r = await waitWithAbort(invoke<{
      codec: string;
      width: number;
      height: number;
      durationSec: number;
      formatName: string;
      hasAudio: boolean;
    }>('video_probe', { args: { inputPath: ref.path } }), signal);
    return {
      codec: r.codec,
      width: r.width,
      height: r.height,
      durationSec: r.durationSec,
      // ffprobe 探测里未取 r_frame_rate；桌面端不以它作为限制判断，置 0 表示未知。
      frameRate: 0,
      hasAudio: r.hasAudio,
      // 桌面走 FFmpeg 可重编码音频，不依赖无损透传。
      audioPassthrough: true,
    };
  }

  cancel(taskId: string): void {
    void invoke('cancel_task', { taskId }).catch(() => undefined);
  }

  async pickFiles(accept: string, multiple: boolean): Promise<InputRef[]> {
    const exts = accept
      .split(',')
      .map((s) => s.trim().replace(/^\./, ''))
      .filter(Boolean);
    const picked = await openDialog({
      multiple,
      filters: exts.length ? [{ name: '支持的文件', extensions: exts }] : undefined,
    });
    if (!picked) return [];
    const paths = Array.isArray(picked) ? picked : [picked];
    return paths.map((p) => ({
      path: p,
      name: p.split(/[\\/]/).pop() ?? p,
      size: 0, // 大小由 Rust 侧探测后回填
    }));
  }

  async readPdf(ref: InputRef): Promise<ArrayBuffer> {
    if (!ref.path) throw { code: 'INVALID_PARAMS', message: 'PDF 预览需要文件路径', retryable: false, desktopHint: false } satisfies ToolError;
    return invoke('pdf_read_preview', { inputPath: ref.path });
  }

  async pickOutputDirectory(): Promise<OutputDirectoryWriter | null> {
    const directory = await openDialog({ directory: true, multiple: false });
    if (!directory) return null;
    const encodedDirectory = encodeURIComponent(directory);
    return async (bytes, name) => invoke<string>('write_output_in_directory', bytes instanceof Blob ? await bytes.arrayBuffer() : bytes, {
      headers: { 'x-output-path': encodedDirectory, 'x-output-name': encodeURIComponent(name) },
    });
  }

  async saveOutput(bytes: OutputData, name: string): Promise<'saved' | 'cancelled'> {
    // 桌面 command（视频等）可能已由 Rust 直接写盘，回传空字节占位；此时不再弹保存框。
    if (outputSize(bytes) === 0) return 'saved';
    const saving = this.pendingSave.then(async (): Promise<'saved' | 'cancelled'> => {
      const target = await saveDialog({ defaultPath: name });
      if (!target) return 'cancelled';
      await invoke('write_output_file', bytes instanceof Blob ? await bytes.arrayBuffer() : bytes, {
        headers: { 'x-output-path': encodeURIComponent(target) },
      });
      return 'saved';
    });
    this.pendingSave = saving.then(() => undefined, () => undefined);
    return saving;
  }

  openLibreOfficeDownload(): Promise<void> {
    return invoke('open_libreoffice_download');
  }

  dispose(): void {
    const registration = this.listenerRegistration;
    this.listenerRegistration = undefined;
    void registration?.then((unlisteners) => {
      for (const unlisten of unlisteners) unlisten();
    }, () => undefined);
    this.progressHandlers.clear();
    this.logHandlers.clear();
  }
}
