import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebBackend } from './webBackend';

class FakeWorker extends EventTarget {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = false;
  /** 收到 cancel 消息时是否回送 cancelled；false 模拟已进入流水线、不响应 */
  ackCancel = true;
  postMessage(message: unknown) {
    const data = message as { type: string; taskId?: string };
    if (data.type === 'init') {
      queueMicrotask(() => {
        this.onmessage?.({ data: { type: 'ready', limits: { maxPixels: 20_000_000, maxBytes: 1024, maxBatch: 50, maxDurationSec: 300, maxPages: 100, maxMemoryBytes: 1, maxConcurrent: 2, isRestricted: true }, loadPath: 'test' } } as MessageEvent);
      });
    } else if (data.type === 'cancel' && this.ackCancel) {
      queueMicrotask(() => {
        this.onmessage?.({ data: { type: 'cancelled', taskId: data.taskId } } as MessageEvent);
      });
    }
  }
  terminate() { this.terminated = true; }
}

const originalWorker = globalThis.Worker;
Object.defineProperty(globalThis, 'window', { configurable: true, value: globalThis });
let worker: FakeWorker;

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: originalWorker });
});

function backend() {
  worker = new FakeWorker();
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class { constructor() { return worker; } } });
  return new WebBackend();
}

describe('WebBackend worker lifecycle', () => {
  it('rejects pending probe and task when worker crashes', async () => {
    const b = backend();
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
