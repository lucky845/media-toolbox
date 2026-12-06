import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunOptions, TaskPayload } from '../types';
import { DocBackend } from './docBackend';
import { PROTOCOL_VERSION, type FromWorker, type ToWorker } from './workers/protocol';

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminate = vi.fn();
  postMessage = vi.fn<(message: ToWorker, transfer?: Transferable[]) => void>();

  constructor() {
    FakeWorker.instances.push(this);
  }

  emit(message: FromWorker) {
    this.onmessage?.({ data: message } as MessageEvent<FromWorker>);
  }

  ready() {
    this.emit({
      v: PROTOCOL_VERSION, type: 'ready', contractVersion: 1,
      version: 'test', limits: {} as Extract<FromWorker, { type: 'ready' }>['limits'], loadPath: 'test',
    });
  }
}

const input = { name: 'sample.pdf', size: 3, file: new File(['pdf'], 'sample.pdf') };
const task: TaskPayload = { kind: 'pdf.merge', inputs: [input, input] };
const options = (taskId: string, signal = new AbortController().signal): RunOptions => ({
  taskId,
  signal,
  onProgress: vi.fn(),
});

function workerAt(index = 0): FakeWorker {
  const worker = FakeWorker.instances[index];
  if (!worker) throw new Error(`Expected worker at index ${index}`);
  return worker;
}

const posted = (worker: FakeWorker, type: ToWorker['type']) =>
  worker.postMessage.mock.calls.filter(([message]) => message.type === type);

describe('DocBackend worker lifecycle', () => {
  let backend: DocBackend;

  beforeEach(() => {
    FakeWorker.instances = [];
    vi.stubGlobal('Worker', FakeWorker);
    backend = new DocBackend();
  });

  afterEach(() => {
    backend.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shares initialization and retries on a new worker after timeout', async () => {
    vi.useFakeTimers();
    const first = expect(backend.limits()).rejects.toMatchObject({ code: 'WASM_LOAD_FAILED', retryable: true });
    const second = expect(backend.capabilities()).rejects.toMatchObject({ code: 'WASM_LOAD_FAILED' });
    const old = workerAt();
    expect(posted(old, 'init')).toHaveLength(1);
    const staleHandler = old.onmessage;

    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all([first, second]);
    expect(old.terminate).toHaveBeenCalledOnce();

    const retry = backend.limits();
    const fresh = workerAt(1);
    const ready = vi.fn();
    void retry.then(ready);
    staleHandler?.({ data: { v: PROTOCOL_VERSION, type: 'ready' } } as MessageEvent<FromWorker>);
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).not.toHaveBeenCalled();
    fresh.ready();
    await expect(retry).resolves.toMatchObject({ maxPages: 100 });
  });

  it('rejects all requests on the terminated worker and ignores cancellation of unknown tasks', async () => {
    const controller = new AbortController();
    const run = backend.run(task, options('first', controller.signal));
    const sibling = backend.run(task, options('second'));
    const probe = backend.probePdf(input);
    const worker = workerAt();
    worker.ready();
    await vi.waitFor(() => {
      expect(posted(worker, 'runDoc')).toHaveLength(2);
      expect(posted(worker, 'probe')).toHaveLength(1);
    });
    backend.cancel('unknown');
    expect(worker.terminate).not.toHaveBeenCalled();

    const results = Promise.all([
      expect(run).rejects.toMatchObject({ code: 'CANCELLED' }),
      expect(sibling).rejects.toMatchObject({ code: 'INTERNAL', retryable: true }),
      expect(probe).rejects.toMatchObject({ code: 'INTERNAL', retryable: true }),
    ]);
    controller.abort();
    await results;
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('rejects a running job on worker crash and starts a fresh worker on retry', async () => {
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const result = expect(backend.run(task, options('crash', controller.signal))).rejects.toMatchObject({
      code: 'INTERNAL', message: 'worker crashed', retryable: true,
    });
    const worker = workerAt();
    worker.ready();
    await vi.waitFor(() => expect(posted(worker, 'runDoc')).toHaveLength(1));
    worker.onerror?.({ message: 'worker crashed' } as ErrorEvent);
    await result;
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(worker.terminate).toHaveBeenCalledOnce();

    const retry = backend.limits();
    workerAt(1).ready();
    await expect(retry).resolves.toMatchObject({ maxPages: 100 });
  });

  it('does not send a task cancelled while the worker is initializing', async () => {
    const controller = new AbortController();
    const run = backend.run(task, options('aborted', controller.signal));
    const worker = workerAt();
    const cancelled = expect(run).rejects.toMatchObject({ code: 'CANCELLED' });
    const limits = backend.limits();
    controller.abort();
    await cancelled;
    expect(posted(worker, 'runDoc')).toHaveLength(0);
    expect(worker.terminate).not.toHaveBeenCalled();

    worker.ready();
    await expect(limits).resolves.toMatchObject({ maxPages: 100 });
  }, 1000);

  it('cleans up an abandoned PDF probe without cancelling a sibling probe', async () => {
    const controller = new AbortController();
    const stale = expect(backend.probePdf(input, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const worker = workerAt();
    worker.ready();
    await vi.waitFor(() => expect(posted(worker, 'probe')).toHaveLength(1));
    const metadata = { pages: 2 };
    const current = expect(backend.probePdf(input)).resolves.toEqual(metadata);
    await vi.waitFor(() => expect(posted(worker, 'probe')).toHaveLength(2));
    const [old, fresh] = posted(worker, 'probe').map(([message]) => message as Extract<ToWorker, { type: 'probe' }>);
    controller.abort();
    await stale;
    expect(backend['probes'].has(old!.taskId)).toBe(false);
    worker.emit({ v: PROTOCOL_VERSION, type: 'probed', taskId: fresh!.taskId, meta: metadata } as unknown as FromWorker);
    await current;
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it('returns cancellation before a file read finishes', async () => {
    const controller = new AbortController();
    const file = new File(['pdf'], 'slow.pdf');
    let finishReading!: (buffer: ArrayBuffer) => void;
    const read = new Promise<ArrayBuffer>((resolve) => { finishReading = resolve; });
    const readFile = vi.spyOn(file, 'arrayBuffer').mockReturnValue(read);
    const slowTask: TaskPayload = { kind: 'pdf.merge', inputs: [input, { ...input, file }] };
    const cancelled = expect(backend.run(slowTask, options('reading', controller.signal)))
      .rejects.toMatchObject({ code: 'CANCELLED' });
    const worker = workerAt();
    worker.ready();
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledOnce());

    controller.abort();
    await cancelled;
    finishReading(new ArrayBuffer(3));
    await backend.limits();
    expect(posted(worker, 'runDoc')).toHaveLength(0);
    expect(worker.terminate).not.toHaveBeenCalled();
  }, 1000);
});
