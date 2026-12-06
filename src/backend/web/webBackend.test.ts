import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebBackend } from './webBackend';

class FakeWorker extends EventTarget {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = false;
  /** 收到 cancel 消息时是否回送 cancelled；false 模拟已进入流水线、不响应 */
  ackCancel = true;
  initGate: Promise<void> | null = null;
  probeGate: Promise<void> | null = null;
  sent: Array<{ type: string; taskId?: string; inputs?: ArrayBuffer[] }> = [];
  postMessage(message: unknown) {
    const data = message as { type: string; taskId?: string; inputs?: ArrayBuffer[] };
    this.sent.push(data);
    if (data.type === 'init') {
      const reply = () => {
        this.onmessage?.({ data: { type: 'ready', limits: { maxPixels: 20_000_000, maxBytes: 1024, maxBatch: 50, maxDurationSec: 300, maxPages: 100, maxMemoryBytes: 1, maxConcurrent: 2, isRestricted: true }, loadPath: 'test' } } as MessageEvent);
      };
      if (this.initGate) void this.initGate.then(reply);
      else queueMicrotask(reply);
    } else if (data.type === 'cancel' && this.ackCancel) {
      queueMicrotask(() => {
        this.onmessage?.({ data: { type: 'cancelled', taskId: data.taskId } } as MessageEvent);
      });
    } else if (data.type === 'probeBatch') {
      const reply = () => {
        this.onmessage?.({
          data: {
            type: 'probedBatch',
            taskId: data.taskId,
            results: data.inputs!.map((input) => input.byteLength === 2
              ? { error: { code: 'DECODE_FAILED', message: '损坏', retryable: false, desktopHint: false } }
              : { meta: { width: input.byteLength, height: 1, format: 'png', hasAlpha: false, exifOrientation: 1, bytes: input.byteLength, peakMemoryEstimate: 1 } }),
          },
        } as MessageEvent);
      };
      if (this.probeGate) void this.probeGate.then(reply);
      else queueMicrotask(reply);
    }
  }
  terminate() { this.terminated = true; }
}

const originalWorker = globalThis.Worker;
Object.defineProperty(globalThis, 'window', { configurable: true, value: globalThis });
let worker: FakeWorker;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: originalWorker });
});

function backend() {
  worker = new FakeWorker();
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class { constructor() { return worker; } } });
  return new WebBackend();
}

describe('WebBackend worker lifecycle', () => {
  it('discards a replaced image before sending its delayed bytes to the worker', async () => {
    const b = backend();
    const file = new File([new Uint8Array(2)], 'old.png');
    const replacement = new File([new Uint8Array(3)], 'new.png');
    let finishRead!: (value: ArrayBuffer) => void;
    const read = new Promise<ArrayBuffer>((resolve) => { finishRead = resolve; });
    const readFile = vi.spyOn(file, 'arrayBuffer').mockReturnValue(read);
    const controller = new AbortController();
    const stale = expect(b.probe({ file, name: file.name, size: file.size }, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledOnce());
    controller.abort();
    try {
      await stale;
      expect(await b.probe({ file: replacement, name: replacement.name, size: replacement.size })).toMatchObject({ width: 3 });
    } finally {
      finishRead(new ArrayBuffer(2));
      await stale;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(worker.sent.filter((message) => message.type === 'probeBatch')).toHaveLength(1);
    expect(worker.terminated).toBe(false);
  });

  it('probes a batch in one transfer and keeps failed entries in place', async () => {
    const b = backend();
    const files = [1, 2, 3].map((n) => new File([new Uint8Array(n)], `${n}.png`));
    const reads = files.map((file) => vi.spyOn(file, 'arrayBuffer'));

    const results = await b.probeBatch(files.map((file) => ({ name: file.name, size: file.size, file })));

    expect(reads.map((read) => read.mock.calls.length)).toEqual([1, 1, 1]);
    expect(results.map((result) => result.meta?.width ?? result.error?.code)).toEqual([1, 'DECODE_FAILED', 3]);
    const probe = worker.sent.find((message) => message.type === 'probeBatch');
    expect(probe?.inputs).toHaveLength(3);
  });

  it('keeps later probe chunks when one batch read fails', async () => {
    const b = backend();
    const files = Array.from({ length: 9 }, (_, index) => new File([new Uint8Array(index + 1)], `${index}.png`));
    const failed = files[8]!;
    vi.spyOn(failed, 'arrayBuffer').mockRejectedValue(new Error('读取失败'));

    const results = await b.probeBatch(files.map((file) => ({ name: file.name, size: file.size, file })));

    expect(results).toHaveLength(9);
    expect(results.slice(0, 8).map((result) => result.meta?.width ?? result.error?.code)).toEqual([1, 'DECODE_FAILED', 3, 4, 5, 6, 7, 8]);
    expect(results[8]?.error?.code).toBe('IO');
    expect(worker.sent.filter((message) => message.type === 'probeBatch')).toHaveLength(2);
  });

  it('rejects pending probe and task when worker crashes', async () => {
    const b = backend();
    worker.probeGate = new Promise(() => {});
    const probe = b.probe({ name: 'a.png', size: 1, file: new File([new Uint8Array([1])], 'a.png') });
    await vi.waitFor(() => expect(worker.onmessage).not.toBeNull());
    // init ready gets delivered in a microtask; let probe register after init.
    await vi.waitFor(() => expect((b as unknown as { probes: Map<string, unknown> }).probes.size).toBe(1));
    const task = b.run({ kind: 'image.process', input: { name: 'a.png', size: 1, file: new File([new Uint8Array([1])], 'a.png') }, params: {}, encode: {} } as never, { taskId: 'task-1', signal: new AbortController().signal, onProgress: () => {} } as never);
    await vi.waitFor(() => expect((b as unknown as { pending: Map<string, unknown> }).pending.size).toBe(1));
    worker.onerror?.({ message: 'boom' } as ErrorEvent);
    await expect(probe).rejects.toMatchObject({ message: 'Worker 异常退出' });
    await expect(task).rejects.toMatchObject({ message: 'Worker 异常退出' });
    expect((b as unknown as { probes: Map<string, unknown> }).probes.size).toBe(0);
  });

  it('rejects probe and task when disposed', async () => {
    const b = backend();
    worker.probeGate = new Promise(() => {});
    const probe = b.probe({ name: 'a.png', size: 1, file: new File([new Uint8Array([1])], 'a.png') });
    await vi.waitFor(() => expect((b as unknown as { probes: Map<string, unknown> }).probes.size).toBe(1));
    const task = b.run({ kind: 'image.process', input: { name: 'a.png', size: 1, file: new File([new Uint8Array([1])], 'a.png') }, params: {}, encode: {} } as never, { taskId: 'task-1', signal: new AbortController().signal, onProgress: () => {} } as never);
    await vi.waitFor(() => expect((b as unknown as { pending: Map<string, unknown> }).pending.size).toBe(1));
    b.dispose();
    await expect(probe).rejects.toMatchObject({ message: '后端已释放' });
    await expect(task).rejects.toMatchObject({ message: '后端已释放' });
  });
});

describe('WebBackend task cancellation', () => {
  function runImage(b: WebBackend, taskId: string) {
    return b.run(
      { kind: 'image.process', input: { name: 'a.png', size: 1, file: new File([new Uint8Array([1])], 'a.png') }, params: {}, encode: {} } as never,
      { taskId, signal: new AbortController().signal, onProgress: () => {} } as never,
    );
  }
  const pendingOf = (b: WebBackend) => (b as unknown as { pending: Map<string, unknown> }).pending;

  it('cancels before initialization finishes and leaves the shared worker available', async () => {
    const b = backend();
    let finishInit!: () => void;
    worker.initGate = new Promise<void>((resolve) => { finishInit = resolve; });
    const file = new File([new Uint8Array([1])], 'a.png');
    const read = vi.spyOn(file, 'arrayBuffer');
    const controller = new AbortController();
    const rejected = vi.fn();
    const task = b.run(
      { kind: 'image.process', input: { name: file.name, size: file.size, file }, params: {}, encode: {} } as never,
      { taskId: 'cancel-before-ready', signal: controller.signal, onProgress: vi.fn() },
    ).catch(rejected);
    const limits = b.limits();
    controller.abort();

    try {
      await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: 'CANCELLED' })));
    } finally {
      finishInit();
      await task;
      await expect(limits).resolves.toMatchObject({ maxBatch: 50 });
    }
    expect(read).not.toHaveBeenCalled();
    expect(worker.terminated).toBe(false);
    expect(worker.sent.map((message) => message.type)).toEqual(['init']);
  });

  it('soft-cancels a running task and keeps the worker alive', async () => {
    const b = backend();
    worker.ackCancel = true;
    const task = runImage(b, 'task-cancel');
    await vi.waitFor(() => expect(pendingOf(b).size).toBe(1));

    b.cancel('task-cancel');

    await expect(task).rejects.toMatchObject({ code: 'CANCELLED', message: '已取消' });
    // 软取消生效：worker 未被 terminate，仍可复用
    expect(worker.terminated).toBe(false);
    expect(pendingOf(b).size).toBe(0);
  });

  it('falls back to hard cancel when the worker does not acknowledge', async () => {
    const b = backend();
    worker.ackCancel = false;
    const task = runImage(b, 'task-cancel-stalled');
    await vi.waitFor(() => expect(pendingOf(b).size).toBe(1));

    b.cancel('task-cancel-stalled');

    // 宽限期内未回送 cancelled → 回退 terminate 重建
    await expect(task).rejects.toMatchObject({ code: 'CANCELLED', message: '已取消' });
    expect(worker.terminated).toBe(true);
    expect(pendingOf(b).size).toBe(0);
  });
});


describe('WebBackend file saving', () => {
  it('writes only the requested byte range to the file picker without copying it', async () => {
    const write = vi.fn<(bytes: Uint8Array<ArrayBuffer>) => Promise<void>>().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('showSaveFilePicker', async () => ({ createWritable: async () => ({ write, close }) }));
    const source = new Uint8Array([0, 1, 2, 3]);
    await expect(new WebBackend().saveOutput(source.subarray(1, 3), 'result.bin')).resolves.toBe('saved');
    const [written] = write.mock.calls[0]!;
    expect(written).toEqual(new Uint8Array([1, 2]));
    expect(written.buffer).toBe(source.buffer);
    expect(close).toHaveBeenCalledOnce();
  });
});
