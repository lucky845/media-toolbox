import { useState } from 'react';
import { create } from 'zustand';
import { getBackend } from '../lib/backend';
import type { Backend, EncodeOptions, ImageParams, InputRef, Progress, RunOptions, TaskPayload, TaskResult, ToolError } from '../lib/backend/types';
import { fallbackMessage, isToolError } from '../lib/errors';
import { recordTask } from './recent';

export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
type SaveOutcome = Awaited<ReturnType<Backend['saveOutput']>>;
type OutputSaveState = 'saving' | Exclude<SaveOutcome, 'cancelled'>;
type Runner = (task: TaskPayload, options: RunOptions) => Promise<TaskResult>;
type Observer = Partial<Pick<RunOptions, 'signal' | 'onProgress'>> & {
  onQueued?: (id: string) => void;
};

export interface QueueItem {
  id: string;
  task: TaskPayload;
  status: TaskStatus;
  progress: Progress | null;
  progressEstimated: boolean;
  progressBeforeCompletion?: Progress;
  result?: TaskResult;
  outputBytes?: Uint8Array;
  outputName?: string;
  error?: ToolError;
  outputSaveStates?: Readonly<Partial<Record<number, OutputSaveState>>>;
  attempt: number;
}

interface QueueState {
  items: QueueItem[];
  paused: boolean;
  concurrency: number;
  enqueue: (input: InputRef, params: ImageParams, encode: EncodeOptions) => string;
  submit: (task: TaskPayload, observer?: Observer, runner?: Runner) => Promise<TaskResult>;
  cancel: (id: string) => void;
  retry: (id: string) => void;
  saveOutput: (id: string, index: number) => Promise<SaveOutcome>;
  remove: (id: string) => boolean;
  setPaused: (paused: boolean) => void;
  setConcurrency: (concurrency: number) => void;
  clearFinished: (kind?: TaskPayload['kind']) => void;
}

interface Job {
  runner?: Runner;
  observer?: Observer;
  resolve?: (result: TaskResult) => void;
  reject?: (error: ToolError) => void;
  detach?: () => void;
  controller?: AbortController;
  progressTimer?: ReturnType<typeof setInterval>;
}

export const TASK_LABELS: Record<TaskPayload['kind'], string> = {
  'image.process': '图片处理',
  'video.transcode': '视频转码',
  'pdf.render': 'PDF 渲染图片',
  'pdf.merge': 'PDF 合并',
  'pdf.split': 'PDF 拆分',
  'pdf.rotate': 'PDF 旋转',
  'pdf.reorder': 'PDF 页面重排',
  'pdf.encrypt': 'PDF 加密',
  'pdf.decrypt': 'PDF 解密',
  'pdf.extract': 'PDF 提取',
  'office.structure': '文档结构化转换',
  'office.convert': '文档转换',
};

export function taskInputs(task: TaskPayload): InputRef[] {
  return task.kind === 'pdf.merge' ? task.inputs : [task.input];
}

export function isActive(item: QueueItem): boolean {
  return item.status === 'queued' || item.status === 'running';
}

function supportsRetry(task: TaskPayload) {
  return task.kind !== 'pdf.encrypt' && task.kind !== 'pdf.decrypt';
}

export function canRetryItem(item: QueueItem): boolean {
  return supportsRetry(item.task) && (item.status === 'cancelled' || (item.status === 'failed' && item.error?.retryable === true));
}

export function taskOutputs(result?: TaskResult) {
  if (!result) return [];
  // An empty list of native paths does not mean that bytes were saved.
  if (result.savedOutputs?.length) return [];
  return result.outputs ?? [{ name: result.outputName, bytes: result.bytes }];
}

export function hasPendingOutputs(item: QueueItem): boolean {
  return item.status === 'succeeded' && taskOutputs(item.result).some((output, index) => {
    const state = item.outputSaveStates?.[index];
    return output.bytes.length > 0 && state !== 'saved' && state !== 'downloaded';
  });
}

export function canClearItem(item: QueueItem): boolean {
  return !isActive(item) && !hasPendingOutputs(item);
}

const cancelled: ToolError = { code: 'CANCELLED', message: '任务已取消', retryable: true, desktopHint: false };
const ESTIMATE_LIMIT = 90;
const ESTIMATE_DURATION_MS = 12_000;

function storedConcurrency(): number {
  try {
    const value = Number(localStorage.getItem('media-toolbox-queue-concurrency'));
    return value === 2 ? 2 : 1;
  } catch {
    return 1;
  }
}

export const useQueue = create<QueueState>((set, get) => {
  const jobs = new Map<string, Job>();
  let counter = 0;
  const session = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);

  function update(id: string, changes: Partial<QueueItem>) {
    set((state) => ({ items: state.items.map((item) => item.id === id ? { ...item, ...changes } : item) }));
  }

  function stopEstimate(job: Job) {
    clearInterval(job.progressTimer);
    job.progressTimer = undefined;
  }

  function finish(item: QueueItem, outcome: 'succeeded' | 'failed' | 'cancelled', result?: TaskResult, error?: ToolError) {
    const job = jobs.get(item.id);
    if (!job) return;
    stopEstimate(job);
    const current = get().items.find((entry) => entry.id === item.id) ?? item;
    const completedProgress = outcome === 'succeeded'
      ? { done: 100, total: 100, phase: 'finalizing' as const, unit: 'percent' as const }
      : null;
    // Release the slot and detach page callbacks before publishing the terminal state.
    job.detach?.();
    if (outcome === 'succeeded' || !supportsRetry(item.task) || (outcome === 'failed' && error?.retryable !== true)) jobs.delete(item.id);
    else jobs.set(item.id, { runner: job.runner });
    update(item.id, {
      status: outcome,
      progressBeforeCompletion: completedProgress ? current.progress ?? undefined : undefined,
      ...(completedProgress ? { progress: completedProgress } : {}),
      result,
      outputBytes: result?.bytes,
      outputName: result?.outputName,
      error: outcome === 'failed' ? error : undefined,
    });
    if (completedProgress) {
      setTimeout(() => update(item.id, { progressBeforeCompletion: undefined }), 400);
    }
    void recordTask({
      id: item.id,
      createdAt: Date.now(),
      kind: item.task.kind,
      fileNames: taskInputs(item.task).map((input) => input.name),
      params: null,
      paramsHash: '',
      outcome,
      inputBytes: result?.meta.inputBytes,
      outputBytes: result?.meta.outputBytes,
      errorCode: outcome === 'failed' ? error?.code : undefined,
    });
    if (result) job.resolve?.(result);
    if (error) job.reject?.(error);
    pump();
  }

  async function start(item: QueueItem) {
    const job = jobs.get(item.id)!;
    const controller = new AbortController();
    job.controller = controller;
    const startedAt = performance.now();
    let progress: Progress = { done: 0, total: 100, phase: 'decoding', unit: 'percent' };
    update(item.id, { status: 'running', progress, progressEstimated: true });
    job.progressTimer = setInterval(() => {
      if (controller.signal.aborted || jobs.get(item.id) !== job) return;
      const elapsed = Math.min(1, (performance.now() - startedAt) / ESTIMATE_DURATION_MS);
      const done = Math.floor(ESTIMATE_LIMIT * (1 - (1 - elapsed) ** 2));
      if (done !== progress.done) {
        progress = { ...progress, done };
        update(item.id, { progress });
      }
      if (elapsed === 1) stopEstimate(job);
    }, 150);
    const options: RunOptions = {
      taskId: `${item.id}-${item.attempt}`,
      signal: controller.signal,
      onProgress: (reported) => {
        if (controller.signal.aborted || jobs.get(item.id) !== job) return;
        if (reported.done > 0 && reported.done < reported.total) {
          stopEstimate(job);
          progress = reported;
          update(item.id, { progress, progressEstimated: false });
        } else if (reported.phase !== progress.phase) {
          progress = { ...progress, phase: reported.phase };
          update(item.id, { progress });
        }
        job.observer?.onProgress?.(reported);
      },
    };
    try {
      const result = job.runner
        ? await job.runner(item.task, options)
        : await (await getBackend()).run(item.task, options);
      if (controller.signal.aborted) finish(item, 'cancelled', undefined, cancelled);
      else finish(item, 'succeeded', result);
    } catch (cause) {
      const error: ToolError = isToolError(cause) ? cause : {
        code: 'INTERNAL', message: fallbackMessage('INTERNAL'), retryable: true, desktopHint: false,
      };
      if (controller.signal.aborted || error.code === 'CANCELLED') finish(item, 'cancelled', undefined, cancelled);
      else finish(item, 'failed', undefined, error);
    }
  }

  function pump() {
    const { items, paused, concurrency } = get();
    if (paused) return;

    const running = items.filter((item) => item.status === 'running');
    let availableSlots = Math.max(0, concurrency - running.length);
    let runningImages = running.filter((item) => item.task.kind === 'image.process').length;

    for (const item of items.filter((entry) => entry.status === 'queued')) {
      if (availableSlots === 0) break;
      if (item.task.kind === 'image.process' && runningImages >= 1) continue;
      void start(item);
      availableSlots--;
      if (item.task.kind === 'image.process') runningImages++;
    }
  }

  function add(task: TaskPayload, job: Job = {}) {
    const id = `${session}-${++counter}`;
    if (task.kind === 'pdf.encrypt' || task.kind === 'pdf.decrypt') {
      const { password, ...publicTask } = task;
      job.runner = async (_, options) => (await getBackend()).run({ ...publicTask, password }, options);
      task = publicTask;
    }
    const item: QueueItem = { id, task, status: 'queued', progress: null, progressEstimated: false, attempt: 0 };
    const signal = job.observer?.signal;
    const abort = () => get().cancel(id);
    if (signal) {
      signal.addEventListener('abort', abort, { once: true });
      job.detach = () => signal.removeEventListener('abort', abort);
    }
    jobs.set(id, job);
    set((state) => ({ items: [...state.items, item] }));
    job.observer?.onQueued?.(id);
    if (signal?.aborted) abort();
    else pump();
    return id;
  }

  return {
    items: [],
    paused: false,
    concurrency: storedConcurrency(),
    enqueue: (input, params, encode) => add({ kind: 'image.process', input, params, encode }),
    submit: (task, observer, runner) => new Promise((resolve, reject) => {
      add(task, { observer, runner, resolve, reject });
    }),
    cancel: (id) => {
      const item = get().items.find((entry) => entry.id === id);
      if (item?.status === 'queued') finish(item, 'cancelled', undefined, cancelled);
      if (item?.status === 'running') {
        const job = jobs.get(id);
        if (job) {
          stopEstimate(job);
          job.controller?.abort();
        }
      }
    },
    retry: (id) => {
      const item = get().items.find((entry) => entry.id === id);
      if (!item || !canRetryItem(item) || item.attempt >= 3) return;
      jobs.set(id, { runner: jobs.get(id)?.runner });
      update(id, {
        status: 'queued', attempt: item.attempt + 1, progress: null,
        progressEstimated: false, progressBeforeCompletion: undefined, error: undefined,
      });
      pump();
    },
    saveOutput: async (id, index) => {
      const item = get().items.find((entry) => entry.id === id);
      if (!item || item.status !== 'succeeded' || Object.values(item.outputSaveStates ?? {}).includes('saving')) return 'cancelled';
      const output = taskOutputs(item.result)[index];
      if (!output?.bytes.length || item.outputSaveStates?.[index]) return 'cancelled';
      const previous = item.outputSaveStates;
      update(id, { outputSaveStates: { ...previous, [index]: 'saving' } });
      try {
        const outcome = await (await getBackend()).saveOutput(output.bytes, output.name);
        update(id, { outputSaveStates: outcome === 'cancelled' ? previous : { ...previous, [index]: outcome } });
        return outcome;
      } catch (error) {
        update(id, { outputSaveStates: previous });
        throw error;
      }
    },
    remove: (id) => {
      const item = get().items.find((entry) => entry.id === id);
      if (!item || isActive(item) || Object.values(item.outputSaveStates ?? {}).includes('saving')) return false;
      jobs.delete(id);
      set((state) => ({ items: state.items.filter((entry) => entry.id !== id) }));
      return true;
    },
    setPaused: (paused) => {
      set({ paused });
      pump();
    },
    setConcurrency: (concurrency) => {
      const value = Math.max(1, Math.min(2, concurrency));
      try {
        localStorage.setItem('media-toolbox-queue-concurrency', String(value));
      } catch {
        // Queue settings still apply for this session when storage is unavailable.
      }
      set({ concurrency: value });
      pump();
    },
    clearFinished: (kind) => {
      const items = get().items.filter((item) => {
        if (!canClearItem(item) || (kind && item.task.kind !== kind)) return true;
        jobs.delete(item.id);
        return false;
      });
      set({ items });
    },
  };
});

export const submitTask: QueueState['submit'] = (...args) => useQueue.getState().submit(...args);

export function useTaskProgress() {
  const [id, setId] = useState<string | null>(null);
  const item = useQueue((state) => id ? state.items.find((entry) => entry.id === id) : undefined);
  return [item, setId] as const;
}
