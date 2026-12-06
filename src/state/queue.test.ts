import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Progress, TaskPayload, TaskResult } from '@/backend/types';
import { hasPendingOutputs, submitTask, taskOutputs, useQueue } from './queue';

const { saveOutput } = vi.hoisted(() => ({ saveOutput: vi.fn() }));
vi.mock('@/backend', () => ({ getBackend: async () => ({ saveOutput }) }));

const task: TaskPayload = {
  kind: 'image.process',
  input: { name: 'test.png', size: 1 },
  params: { rotate: 'none', flip: 'none', applyExifOrientation: true, background: { r: 255, g: 255, b: 255, a: 255 } },
  encode: { format: 'png', quality: 100, lossless: false, keepMetadata: false, pngOptimize: false },
};

const result: TaskResult = {
  bytes: new Uint8Array([1]),
  outputName: 'test.png',
  meta: {
    outFormat: 'png', outWidth: 1, outHeight: 1, inputBytes: 1, outputBytes: 1,
    outputHash: '', savingsRatio: 0, savingsText: '0%',
  },
};

const reset = () => {
  const state = useQueue.getState();
  state.setPaused(false);
  for (const item of useQueue.getState().items) {
    state.cancel(item.id);
    state.remove(item.id);
  }
  state.setConcurrency(1);
  saveOutput.mockReset();
};

afterEach(() => {
  reset();
  vi.useRealTimers();
});

describe('task queue recovery', () => {
  it('keeps estimated progress below completion until the task succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    let finish!: (value: TaskResult) => void;
    const gate = new Promise<TaskResult>((resolve) => { finish = resolve; });
    const taskPromise = useQueue.getState().submit(task, undefined, async () => gate);

    await vi.advanceTimersByTimeAsync(12_000);
    expect(useQueue.getState().items[0]).toMatchObject({
      status: 'running',
      progressEstimated: true,
      progress: { done: 90, total: 100 },
    });

    finish(result);
    await taskPromise;
    expect(useQueue.getState().items[0]).toMatchObject({
      status: 'succeeded',
      progress: { done: 100, total: 100 },
      progressBeforeCompletion: { done: 90, total: 100 },
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(useQueue.getState().items[0]?.progressBeforeCompletion).toBeUndefined();
  });

  it('switches to measured progress when a partial value is available', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    let finish!: (value: TaskResult) => void;
    let report!: (progress: Progress) => void;
    const gate = new Promise<TaskResult>((resolve) => { finish = resolve; });
    const taskPromise = useQueue.getState().submit(task, undefined, async (_payload, options) => {
      report = options.onProgress;
      return gate;
    });

    report({ done: 0, total: 100, phase: 'decoding', unit: 'pixels' });
    expect(useQueue.getState().items[0]?.progressEstimated).toBe(true);
    report({ done: 25, total: 100, phase: 'transforming', unit: 'pixels' });
    expect(useQueue.getState().items[0]).toMatchObject({
      progressEstimated: false,
      progress: { done: 25, total: 100 },
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(useQueue.getState().items[0]?.progress?.done).toBe(25);
    finish(result);
    await taskPromise;
  });

  it('publishes the latest measured progress once per interval and updates phases immediately', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    let report!: (progress: Progress) => void;
    let finish!: (value: TaskResult) => void;
    const gate = new Promise<TaskResult>((resolve) => { finish = resolve; });
    const observe = vi.fn();
    const pending = useQueue.getState().submit(task, { onProgress: observe }, async (_, options) => {
      report = options.onProgress;
      return gate;
    });
    const updates = vi.fn();
    const unsubscribe = useQueue.subscribe(updates);
    const progress = () => useQueue.getState().items[0]?.progress;
    try {
      for (let done = 1; done <= 120; done++) {
        report({ done, total: 200, phase: 'encoding', unit: 'frames' });
      }
      expect(observe).toHaveBeenCalledTimes(120);
      expect(updates).toHaveBeenCalledTimes(1);
      expect(progress()?.done).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(updates).toHaveBeenCalledTimes(2);
      expect(progress()?.done).toBe(120);

      report({ done: 180, total: 200, phase: 'encoding', unit: 'frames' });
      report({ done: 200, total: 200, phase: 'finalizing', unit: 'frames' });
      expect(progress()).toMatchObject({ done: 180, phase: 'finalizing' });
      report({ done: 195, total: 200, phase: 'finalizing', unit: 'frames' });
      expect(progress()?.done).toBe(180);
      finish(result);
      await pending;
      expect(useQueue.getState().items[0]).toMatchObject({
        status: 'succeeded', progress: { done: 100, total: 100 }, progressBeforeCompletion: { done: 180, total: 200 },
      });
      const finishUpdates = updates.mock.calls.length;
      await vi.advanceTimersByTimeAsync(100);
      expect(updates).toHaveBeenCalledTimes(finishUpdates);
    } finally {
      unsubscribe();
    }
  });

  it('does not publish delayed progress after cancellation', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    let report!: (progress: Progress) => void;
    let finish!: (value: TaskResult) => void;
    const gate = new Promise<TaskResult>((resolve) => { finish = resolve; });
    const queue = useQueue.getState();
    const pending = queue.submit(task, undefined, async (_, options) => {
      report = options.onProgress;
      return gate;
    });
    const { id } = useQueue.getState().items[0]!;
    report({ done: 1, total: 200, phase: 'encoding', unit: 'frames' });
    report({ done: 100, total: 200, phase: 'encoding', unit: 'frames' });
    queue.cancel(id);
    const items = useQueue.getState().items;
    await vi.advanceTimersByTimeAsync(100);
    expect(useQueue.getState().items).toBe(items);
    finish(result);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('does not notify the queue when a cleared task reaches the end of its animation', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    const queue = useQueue.getState();
    await queue.submit(task, undefined, async () => ({ ...result, savedOutputs: [{ name: 'test.png', path: '/out/test.png', bytes: 1 }] }));
    queue.clearFinished();
    const empty = useQueue.getState();
    queue.clearFinished();
    await vi.advanceTimersByTimeAsync(400);
    expect(useQueue.getState()).toBe(empty);
  });

  it('limits concurrent image jobs while allowing other media to run', async () => {
    useQueue.getState().setConcurrency(2);
    let finishFirst!: (value: TaskResult) => void;
    let finishPdf!: (value: TaskResult) => void;
    const firstGate = new Promise<TaskResult>((resolve) => { finishFirst = resolve; });
    const pdfGate = new Promise<TaskResult>((resolve) => { finishPdf = resolve; });
    const queue = useQueue.getState();
    const first = queue.submit(task, undefined, async () => firstGate);
    const second = queue.submit(task, undefined, async () => result);
    const pdf = queue.submit({ kind: 'pdf.merge', inputs: [] }, undefined, async () => pdfGate);
    const statuses = () => useQueue.getState().items.map((item) => item.status);
    expect(statuses()).toEqual(['running', 'queued', 'running']);
    finishPdf(result);
    await pdf;
    expect(statuses()).toEqual(['running', 'queued', 'succeeded']);
    finishFirst(result);
    await Promise.all([first, second]);
    expect(statuses()).toEqual(['succeeded', 'succeeded', 'succeeded']);
  });

  it('starts each queued task once when an earlier runner throws synchronously', async () => {
    vi.useFakeTimers();
    const queue = useQueue.getState();
    queue.setConcurrency(2);
    queue.setPaused(true);
    const failure = queue.submit(task, undefined, () => { throw new Error('runner failed before returning'); });
    const rejected = expect(failure).rejects.toMatchObject({ code: 'INTERNAL' });
    const pdf: TaskPayload = { kind: 'pdf.merge', inputs: [] };
    const secondRunner = vi.fn(async () => result);
    const thirdRunner = vi.fn(async () => result);
    const second = queue.submit(pdf, undefined, secondRunner);
    const third = queue.submit(pdf, undefined, thirdRunner);

    queue.setPaused(false);
    await Promise.all([rejected, second, third]);
    expect(secondRunner).toHaveBeenCalledOnce();
    expect(thirdRunner).toHaveBeenCalledOnce();
    expect(useQueue.getState().items.map(({ status }) => status)).toEqual(['failed', 'succeeded', 'succeeded']);
  });

  it.each(['pause', 'lower concurrency'])('rechecks the queue if a runner attempts to %s while starting', async (change) => {
    const queue = useQueue.getState();
    queue.setConcurrency(2);
    queue.setPaused(true);
    let finishFirst!: (value: TaskResult) => void;
    const firstGate = new Promise<TaskResult>((resolve) => { finishFirst = resolve; });
    const first = queue.submit(task, undefined, () => {
      if (change === 'pause') queue.setPaused(true);
      else queue.setConcurrency(1);
      return firstGate;
    });
    const second = queue.submit({ kind: 'pdf.merge', inputs: [] }, undefined, async () => result);

    queue.setPaused(false);
    const statusesWhileRunning = useQueue.getState().items.map(({ status }) => status);
    finishFirst(result);
    await first;
    if (change === 'pause') queue.setPaused(false);
    await second;
    expect(statusesWhileRunning).toEqual(['running', 'queued']);
  });

  it('retries a failed task with its runner', async () => {
    let attempts = 0;
    const runner = async () => {
      attempts++;
      if (attempts === 1) throw { code: 'INTERNAL', message: 'failed', retryable: true, desktopHint: false };
      return result;
    };

    const promise = useQueue.getState().submit(task, undefined, runner);
    const item = useQueue.getState().items[0]!;
    await expect(promise).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(useQueue.getState().items[0]?.status).toBe('failed');

    useQueue.getState().retry(item.id);
    await vi.waitFor(() => expect(useQueue.getState().items[0]?.status).toBe('succeeded'));
    expect(attempts).toBe(2);
  });

  it('keeps queued work idle while paused and starts it on resume', async () => {
    useQueue.getState().setPaused(true);
    let started = false;
    useQueue.getState().submit(task, undefined, async () => {
      started = true;
      return result;
    }).catch(() => undefined);

    expect(started).toBe(false);
    expect(useQueue.getState().items[0]?.status).toBe('queued');
    useQueue.getState().setPaused(false);
    await vi.waitFor(() => expect(useQueue.getState().items[0]?.status).toBe('succeeded'));
    expect(started).toBe(true);
  });
});

describe('queue output protection', () => {
  const current = () => useQueue.getState().items[0]!;

  it('protects partially saved outputs, tracks actual outcomes, and clears only after both saves', async () => {
    const queue = useQueue.getState();
    const second = new Blob([new Uint8Array([2])]);
    await queue.submit(task, undefined, async () => ({
      ...result,
      outputs: [{ name: 'same.png', bytes: result.bytes }, { name: 'same.png', bytes: second }],
    }));
    const { id } = current();
    queue.clearFinished(task.kind);
    expect(current().id).toBe(id);

    saveOutput.mockResolvedValueOnce('cancelled').mockResolvedValueOnce('saved').mockResolvedValueOnce('downloaded');
    await expect(queue.saveOutput(id, 0)).resolves.toBe('cancelled');
    expect(current().outputSaveStates).toBeUndefined();
    expect(taskOutputs(current().result)[0]?.bytes).toBe(result.bytes);
    await expect(queue.saveOutput(id, 0)).resolves.toBe('saved');
    expect(current().result?.bytes.length).toBe(0);
    expect(taskOutputs(current().result)).toEqual([{ name: 'same.png', bytes: new Uint8Array(0) }, { name: 'same.png', bytes: second }]);
    await expect(queue.saveOutput(id, 0)).resolves.toBe('saved');
    expect(saveOutput).toHaveBeenCalledTimes(2);
    queue.clearFinished();
    expect(current().outputSaveStates).toEqual({ 0: 'saved' });
    expect(hasPendingOutputs(current())).toBe(true);
    await expect(queue.saveOutput(id, 1)).resolves.toBe('downloaded');
    expect(saveOutput).toHaveBeenLastCalledWith(second, 'same.png', {});
    expect(current().outputSaveStates).toEqual({ 0: 'saved', 1: 'downloaded' });
    queue.clearFinished();
    expect(current()).toBeUndefined();
  });

  it('retains a result on save errors and blocks removal during an in-flight save', async () => {
    const queue = useQueue.getState();
    await queue.submit(task, undefined, async () => result);
    const { id } = current();
    const error = new Error('not written');
    saveOutput.mockRejectedValueOnce(error);
    const saving = queue.saveOutput(id, 0);
    expect(queue.remove(id)).toBe(false);
    queue.clearFinished();
    expect(current().id).toBe(id);
    await expect(saving).rejects.toBe(error);
    expect(hasPendingOutputs(current())).toBe(true);
    expect(queue.remove(id)).toBe(true);
  });

  it('makes desktop PDF text available to both save entry points and preserves successful saves on cancellation', async () => {
    const queue = useQueue.getState();
    const onQueued = vi.fn();
    const { id, result: out } = await submitTask({
      kind: 'pdf.extract', input: { name: 'report.PDF', size: 1 },
      pages: { ranges: [], oddOnly: false, evenOnly: false }, what: 'text',
    }, { onQueued }, async () => ({
      ...result, outputName: 'extracted.txt', bytes: new Uint8Array(), text: '桌面文本', savedOutputs: [],
    }));
    const bytes = new TextEncoder().encode('桌面文本');
    expect(onQueued).toHaveBeenCalledWith(id);
    expect(out.meta.outputBytes).toBe(bytes.length);
    expect(taskOutputs(current().result)).toEqual([{ name: 'report.txt', bytes }]);
    expect(hasPendingOutputs(current())).toBe(true);

    saveOutput.mockResolvedValueOnce('saved').mockResolvedValueOnce('cancelled');
    await expect(queue.saveOutput(id, 0, { directDownload: true })).resolves.toBe('saved');
    expect(saveOutput).toHaveBeenCalledWith(bytes, 'report.txt', { directDownload: true });
    const resave = queue.saveOutput(id, 0, { saveAgain: true });
    queue.clearFinished();
    expect(current().id).toBe(id);
    await expect(resave).resolves.toBe('cancelled');
    expect(current().outputSaveStates).toEqual({ 0: 'saved' });
    queue.clearFinished();
    expect(current()).toBeUndefined();
  });

  it('treats nonempty backend-written paths as saved', async () => {
    const queue = useQueue.getState();
    await queue.submit(task, undefined, async () => ({ ...result, savedOutputs: [{ name: 'test.png', path: '/out/test.png', bytes: 1 }] }));
    expect(hasPendingOutputs(current())).toBe(false);
    queue.clearFinished();
    expect(current()).toBeUndefined();
  });

  it('does not restart tasks with a non-retryable error', async () => {
    const queue = useQueue.getState();
    const runner = vi.fn().mockRejectedValue({ code: 'INTERNAL', message: 'stop', retryable: false, desktopHint: false });
    await expect(queue.submit(task, undefined, runner)).rejects.toMatchObject({ retryable: false });
    queue.retry(current().id);
    expect(current()).toMatchObject({ status: 'failed', attempt: 0 });
    expect(runner).toHaveBeenCalledTimes(1);
  });
});
