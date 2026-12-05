// 文档 Backend：第二个 Worker（core_doc 分包）。
//
// 为什么和 WebBackend 分开：两个 wasm 包（image / doc）互不依赖，
// 分开加载让「只用图片」的用户不下载 doc 包（307 KB vs 531 KB）。
// features/ 不感知这个差异 —— 它通过 lib/backend/index.ts 的 getDocBackend() 使用。
//
// 当前支持：PDF 旋转 / 拆分 / 提取（wasm）；
// Word↔PDF 结构化转换：由前端 mammoth/pdf-lib/docx 完成（Phase 4 后续接入），
// 这里先返回核心提示与结构化文本，UI 常驻保真度声明。

import { wasmPairUrls } from './wasmPairUrls';
import { PROTOCOL_VERSION, type DocWorkerPayload, type FromWorker, type ToWorker } from './workers/protocol';
import type {
  Backend,
  Capabilities,
  InputRef,
  Limits,
  PdfMeta,
  RunOptions,
  TaskPayload,
  TaskResult,
  ToolError,
} from '../types';

function wasmUrls(): { glue: string; wasm: string } {
  return wasmPairUrls('doc');
}

const CANCELLED: ToolError = {
  code: 'CANCELLED', message: '已取消', retryable: false, desktopHint: false,
};

function workerError(code: 'INTERNAL' | 'WASM_LOAD_FAILED', message: string, cause?: unknown): ToolError {
  return {
    code,
    message: cause instanceof Error && cause.message ? `${message}：${cause.message}` : message,
    retryable: true,
    desktopHint: false,
  };
}

async function waitForPreparation<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(CANCELLED);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

interface Pending {
  resolve: (r: TaskResult) => void;
  reject: (e: ToolError) => void;
  onProgress: RunOptions['onProgress'];
  onLog?: RunOptions['onLog'];
  outputName: string;
  cleanup: () => void;
}

// Keep the Web PDF merge limits aligned with media_ports::Limits::WEB.
const DOC_LIMITS: Limits = {
  maxPixels: -1,
  maxBytes: 20 * 1024 * 1024,
  maxBatch: 50,
  maxDurationSec: -1,
  maxPages: 100,
  maxMemoryBytes: 0,
  maxConcurrent: 1,
  isRestricted: true,
};

function checkPdfBytes(bytes: number): void {
  if (bytes > DOC_LIMITS.maxBytes) {
    throw {
      code: 'INPUT_TOO_LARGE',
      message: 'PDF 输入总大小超过在线版上限（20 MiB）',
      retryable: false,
      desktopHint: true,
    } satisfies ToolError;
  }
}

function preflightPdfMerge(refs: InputRef[]): File[] {
  if (refs.length < 2 || refs.length > DOC_LIMITS.maxBatch) {
    throw {
      code: 'INVALID_PARAMS',
      message: refs.length < 2
        ? '合并至少需要 2 个 PDF'
        : `合并最多支持 ${DOC_LIMITS.maxBatch} 个 PDF（当前 ${refs.length} 个）`,
      retryable: false,
      desktopHint: refs.length >= 2,
    } satisfies ToolError;
  }

  let total = 0;
  return refs.map(({ file, name }) => {
    if (!file) {
      throw { code: 'IO', message: `无法读取文件内容：${name}`, retryable: false, desktopHint: false } satisfies ToolError;
    }
    total += file.size;
    checkPdfBytes(total);
    return file;
  });
}

export class DocBackend implements Backend {
  readonly kind = 'web' as const;

  private worker: Worker | null = null;
  private ready = false;
  private initPromise: Promise<void> | null = null;
  private pending = new Map<string, Pending>();
  private probes = new Map<string, { resolve: (meta: unknown) => void; reject: (error: unknown) => void }>();

  private rejectInit: ((error: ToolError) => void) | null = null;

  private init(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.initPromise) return this.initPromise;

    let worker: Worker;
    try {
      worker = new Worker(new URL('./workers/doc.worker.ts', import.meta.url), {
        type: 'module',
        name: 'media-doc',
      });
    } catch (error) {
      return Promise.reject(workerError('WASM_LOAD_FAILED', '无法启动文档模块', error));
    }
    this.worker = worker;

    const fail = (message: string) => {
      if (this.worker !== worker) return;
      this.resetWorker(workerError(this.ready ? 'INTERNAL' : 'WASM_LOAD_FAILED', message));
    };
    const initialization = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => fail('文档模块加载超时'), 30_000);
      this.rejectInit = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      worker.onmessage = (event: MessageEvent<FromWorker>) => {
        if (this.worker !== worker) return;
        const message = event.data;
        if (message.type === 'ready') {
          clearTimeout(timer);
          this.ready = true;
          this.rejectInit = null;
          this.initPromise = null;
          resolve();
        } else if (!this.ready && message.type === 'error' && message.taskId === 'init') {
          this.resetWorker(message.error);
        } else {
          this.onMessage(message);
        }
      };
    });
    this.initPromise = initialization;
    worker.onerror = (event) => fail(event.message || '文档 Worker 发生错误');
    worker.onmessageerror = () => fail('无法读取文档 Worker 的消息');
    try {
      const { glue, wasm } = wasmUrls();
      worker.postMessage({ v: PROTOCOL_VERSION, type: 'init', glueUrl: glue, wasmUrl: wasm } satisfies ToWorker);
    } catch (error) {
      this.resetWorker(workerError('WASM_LOAD_FAILED', '无法初始化文档模块', error));
    }
    return initialization;
  }

  private resetWorker(error: ToolError): void {
    const worker = this.worker;
    this.worker = null;
    this.ready = false;
    this.initPromise = null;
    this.rejectInit?.(error);
    this.rejectInit = null;
    worker?.terminate();
    for (const probe of this.probes.values()) probe.reject(error);
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
  }

  private onMessage(m: FromWorker): void {
    switch (m.type) {
      case 'probed': {
        this.probes.get(m.taskId)?.resolve(m.meta);
        return;
      }
      case 'progress':
        return;
      case 'log': {
        const p = this.pending.get(m.taskId);
        if (m.message.startsWith('outputName=') && p) {
          p.outputName = m.message.slice('outputName='.length);
        }
        p?.onLog?.({ level: m.level, message: m.message, at: Date.now() });
        return;
      }
      case 'done': {
        const p = this.pending.get(m.taskId);
        if (!p) return;
        p.cleanup();
        p.resolve({
          bytes: new Uint8Array(m.output),
          meta: m.meta,
          outputName: p.outputName,
          outputs: m.outputs?.map(({ name, output }) => ({ name, bytes: new Uint8Array(output) })),
        });
        return;
      }
      case 'error':
      case 'cancelled': {
        const error: ToolError = m.type === 'cancelled'
          ? CANCELLED
          : m.error;
        const probe = this.probes.get(m.taskId);
        if (probe) {
          probe.reject(error);
          return;
        }
        const p = this.pending.get(m.taskId);
        if (!p) return;
        p.cleanup();
        p.reject(error);
        return;
      }
    }
  }

  async capabilities(): Promise<Capabilities> {
    await this.init();
    return {
      kind: 'web',
      contractVersion: 1,
      image: { formats: [], avif: false, maxPixels: -1, parallel: 1, pngOptimize: false },
      video: { available: false, engines: [], decoders: [], encoders: [], hardwareEncoder: false, maxBytes: -1, maxDurationSec: -1 },
      pdf: { render: true, edit: true, maxPages: 100, maxDpi: 200 },
      office: { wordToPdf: 'structured', pdfToWord: 'structured' },
      cancel: { hard: false },
      fileSystem: { directoryPicker: false, savePicker: false },
      offline: { serviceWorker: false, installed: false },
      env: { userAgentMajor: '', crossOriginIsolated: false },
    };
  }

  async limits(): Promise<Limits> {
    await this.init();
    return DOC_LIMITS;
  }

  /** 探测 PDF 元信息（只读，不修改文件） */
  async probePdf(ref: InputRef): Promise<PdfMeta> {
    if (ref.file) checkPdfBytes(ref.file.size);
    await this.init();
    const w = this.worker;
    const buf = ref.file ? await ref.file.arrayBuffer() : new ArrayBuffer(0);
    if (!w || this.worker !== w) throw workerError('INTERNAL', '读取文件期间文档 Worker 已停止');
    const taskId = `probe-${Math.random().toString(36).slice(2, 10)}`;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.probes.delete(taskId);
      };
      const probe = {
        resolve: (meta: unknown) => { cleanup(); resolve(meta as PdfMeta); },
        reject: (error: unknown) => { cleanup(); reject(error); },
      };
      const timer = setTimeout(() => {
        probe.reject({ code: 'TIMEOUT', message: 'PDF 探测超时', retryable: true, desktopHint: false });
      }, 30_000);
      this.probes.set(taskId, probe);
      try {
        w.postMessage({ v: PROTOCOL_VERSION, type: 'probe', taskId, input: buf, inputName: ref.name } as ToWorker, [buf]);
      } catch (e) {
        probe.reject(e);
      }
    });
  }

  async probe(ref: InputRef): Promise<unknown> {
    return this.probePdf(ref);
  }

  async run(task: TaskPayload, opts: RunOptions): Promise<TaskResult> {
    if (opts.signal.aborted) throw CANCELLED;
    let files: File[];
    let payload: DocWorkerPayload;
    if (task.kind === 'pdf.merge') {
      files = preflightPdfMerge(task.inputs);
      payload = { kind: 'pdf.merge' };
    } else {
      const { input, ...operation } = task;
      if (!input.file) {
        throw { code: 'IO', message: '无法读取文件内容', retryable: false, desktopHint: false } satisfies ToolError;
      }
      checkPdfBytes(input.file.size);
      files = [input.file];
      payload = operation;
    }

    await waitForPreparation(this.init(), opts.signal);
    if (opts.signal.aborted) throw CANCELLED;
    const w = this.worker;
    const buffers = await waitForPreparation(
      Promise.all(files.map((file) => file.arrayBuffer())), opts.signal,
    );
    if (opts.signal.aborted) throw CANCELLED;
    if (!w || this.worker !== w) throw workerError('INTERNAL', '读取文件期间文档 Worker 已停止');

    return new Promise<TaskResult>((resolve, reject) => {
      const onAbort = () => this.cancel(opts.taskId);
      const cleanup = () => {
        opts.signal.removeEventListener('abort', onAbort);
        this.pending.delete(opts.taskId);
      };
      const p: Pending = {
        resolve,
        reject,
        onProgress: opts.onProgress,
        onLog: opts.onLog,
        outputName: 'output.pdf',
        cleanup,
      };
      this.pending.set(opts.taskId, p);

      opts.signal.addEventListener('abort', onAbort, { once: true });

      const msg: ToWorker = {
        v: PROTOCOL_VERSION,
        type: 'runDoc',
        taskId: opts.taskId,
        inputs: buffers,
        payload,
      };
      try {
        w.postMessage(msg, buffers);
      } catch (error) {
        cleanup();
        reject(workerError('INTERNAL', '无法发送文档任务', error));
      }
    });
  }

  cancel(taskId: string): void {
    const pending = this.pending.get(taskId);
    if (!pending) return;
    pending.cleanup();
    pending.reject(CANCELLED);
    this.resetWorker(workerError('INTERNAL', '其他任务取消后文档 Worker 已停止，请重试'));
  }

  async pickFiles(accept: string, multiple: boolean): Promise<InputRef[]> {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = accept;
      input.multiple = multiple;
      input.style.display = 'none';
      document.body.appendChild(input);
      let done = false;
      const finish = (refs: InputRef[]) => {
        if (done) return;
        done = true;
        input.remove();
        resolve(refs);
      };
      input.onchange = () => {
        finish(Array.from(input.files ?? []).map((f) => ({ file: f, name: f.name, size: f.size })));
      };
      window.addEventListener('focus', () => {
        setTimeout(() => {
          if (!done && (!input.files || input.files.length === 0)) finish([]);
        }, 300);
      }, { once: true });
      input.click();
    });
  }

  async saveOutput(bytes: Uint8Array, name: string): Promise<'downloaded' | 'saved' | 'cancelled'> {
    const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return 'downloaded';
  }

  dispose(): void {
    this.resetWorker(CANCELLED);
  }
}

let singleton: DocBackend | null = null;
export function getDocBackend(): DocBackend {
  if (!singleton) singleton = new DocBackend();
  return singleton;
}
