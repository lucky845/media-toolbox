import { useState } from 'react';
import { create } from 'zustand';
import { getBackend } from '@/backend';
import type { Backend, EncodeOptions, ImageParams, InputRef, OutputDirectoryWriter, Progress, RunOptions, TaskPayload, TaskResult, ToolError } from '@/backend/types';
import { fallbackMessage, isToolError } from '@/shared/errors';
import { arrayBufferView, outputSize } from '@/shared/byteBuffers';
import { recordTask } from './recent';

export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
type SaveOutcome = Awaited<ReturnType<Backend['saveOutput']>>;
type SaveOptions = NonNullable<Parameters<Backend['saveOutput']>[2]> & { saveAgain?: boolean; directory?: OutputDirectoryWriter };
type OutputSaveState = 'saving' | Exclude<SaveOutcome, 'cancelled'>;
type Runner = (task: TaskPayload, options: RunOptions) => Promise<TaskResult>;
type SubmitOptions = Partial<Pick<RunOptions, 'signal' | 'onProgress'>> & {
  onQueued?: (id: string) => void;
  outputNamePrefix?: string;
};

export interface QueueItem {
  id: string;
  task: TaskPayload;
  status: TaskStatus;
  progress: Progress | null;
  progressEstimated: boolean;
  progressBeforeCompletion?: Progress;
  result?: TaskResult;
  error?: ToolError;
  outputSaveStates?: Readonly<Partial<Record<number, OutputSaveState>>>;
  outputSavedNames?: Readonly<Partial<Record<number, string>>>;
  attempt: number;
}

interface QueueState {
  items: QueueItem[];
  imagePreview?: { id: string; input: InputRef; blob: Blob };
  paused: boolean;
  concurrency: number;
  enqueue: (input: InputRef, params: ImageParams, encode: EncodeOptions, preview?: boolean) => string;
  submit: (task: TaskPayload, options?: SubmitOptions, runner?: Runner) => Promise<TaskResult>;
  cancel: (id: string) => void;
  retry: (id: string) => void;
  saveOutput: (id: string, index: number, options?: SaveOptions) => Promise<SaveOutcome>;
  remove: (id: string) => boolean;
  setPaused: (paused: boolean) => void;
  setConcurrency: (concurrency: number) => void;
  clearFinished: (kind?: TaskPayload['kind']) => void;
}

interface Job {
  preview?: boolean;
  runner?: Runner;
  observer?: Omit<SubmitOptions, 'outputNamePrefix'>;
  outputNamePrefix?: string;
  resolve?: (result: TaskResult) => void;
  reject?: (error: ToolError) => void;
  detach?: () => void;
  controller?: AbortController;
  estimateTimer?: ReturnType<typeof setInterval>;
  progressUpdateTimer?: ReturnType<typeof setTimeout>;
  pendingProgress?: Progress;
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
  return result.outputs ?? [{ name: result.outputName, bytes: result.outputBlob ?? result.bytes }];
}

export function hasPendingOutputs(item: QueueItem): boolean {
  return item.status === 'succeeded' && taskOutputs(item.result).some((output, index) => {
    const state = item.outputSaveStates?.[index];
    return outputSize(output.bytes) > 0 && state !== 'saved' && state !== 'downloaded';
  });
}

export function pendingOutputRefs(item: QueueItem) {
  if (!hasPendingOutputs(item)) return [];
  return taskOutputs(item.result).flatMap(({ name, bytes }, index) =>
    outputSize(bytes) && !item.outputSaveStates?.[index] ? [{ id: item.id, index, name }] : [],
  );
}

export async function saveOutputBatch(outputs: ReturnType<typeof pendingOutputRefs>, options: SaveOptions) {
  const { saveOutput } = useQueue.getState();
  const errors: string[] = [];
  let saved = 0;
  let downloaded = 0;
  for (const { id, index, name } of outputs) {
    try {
      const outcome = await saveOutput(id, index, options);
      if (outcome === 'saved') saved++;
      if (outcome === 'downloaded') downloaded++;
    } catch (error) {
      const message = isToolError(error) || error instanceof Error ? error.message : fallbackMessage('IO');
      errors.push(`${name}：${message}`);
    }
  }
  return { saved, downloaded, total: outputs.length, errors };
}

export function canClearItem(item: QueueItem): boolean {
  return !isActive(item) && !hasPendingOutputs(item);
}

const cancelled: ToolError = { code: 'CANCELLED', message: '任务已取消', retryable: true, desktopHint: false };
const PROGRESS_UPDATE_MS = 100;
const EMPTY_OUTPUT = new Uint8Array(0);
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
  let pumping = false;
  const session = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);

  function update(id: string, changes: Partial<QueueItem>) {
    set((state) => {
      const index = state.items.findIndex((item) => item.id === id);
      if (index === -1) return state;
      const items = state.items.slice();
      items[index] = { ...items[index]!, ...changes };
      return { items };
    });
  }

  function stopEstimate(job: Job) {
    clearInterval(job.estimateTimer);
    job.estimateTimer = undefined;
  }

  function clearPendingProgress(job: Job) {
    clearTimeout(job.progressUpdateTimer);
    job.progressUpdateTimer = undefined;
    job.pendingProgress = undefined;
  }

  function finish(item: QueueItem, outcome: 'succeeded' | 'failed' | 'cancelled', result?: TaskResult, error?: ToolError) {
    const job = jobs.get(item.id);
    if (!job) return;
    stopEstimate(job);
    const current = get().items.find((entry) => entry.id === item.id) ?? item;
    clearPendingProgress(job);
    const completedProgress = outcome === 'succeeded'
      ? { done: 100, total: 100, phase: 'finalizing' as const, unit: 'percent' as const }
      : null;
    // Release the slot and detach page callbacks before publishing the terminal state.
    job.detach?.();
    if (outcome === 'succeeded' || !supportsRetry(item.task) || (outcome === 'failed' && error?.retryable !== true)) jobs.delete(item.id);
    else jobs.set(item.id, { runner: job.runner, outputNamePrefix: job.outputNamePrefix, preview: job.preview });
    update(item.id, {
      status: outcome,
      progressBeforeCompletion: completedProgress ? current.progress ?? undefined : undefined,
      ...(completedProgress ? { progress: completedProgress } : {}),
      result,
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
    let measured = false;
    let lastProgressUpdate = startedAt;

    function publishProgress(next: Progress) {
      clearPendingProgress(job);
      lastProgressUpdate = performance.now();
      progress = next;
      update(item.id, { progress, progressEstimated: !measured });
    }

    update(item.id, { status: 'running', progress, progressEstimated: true });
    job.estimateTimer = setInterval(() => {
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
      preview: job.preview,
      onProgress: (reported) => {
        if (controller.signal.aborted || jobs.get(item.id) !== job) return;
        if (reported.done > 0 && reported.done < reported.total) {
          const changed = !measured || reported.phase !== progress.phase ||
            reported.total !== progress.total || reported.unit !== progress.unit;
          if (!measured) {
            stopEstimate(job);
            measured = true;
          }
          // Keep the latest value during bursts while publishing phase changes immediately.
          const wait = lastProgressUpdate + PROGRESS_UPDATE_MS - performance.now();
          if (changed || (reported.done !== progress.done && wait <= 0)) {
            publishProgress(reported);
          } else if (reported.done === progress.done) {
            if (job.pendingProgress) clearPendingProgress(job);
          } else {
            job.pendingProgress = reported;
            job.progressUpdateTimer ??= setTimeout(() => {
              if (job.pendingProgress) publishProgress(job.pendingProgress);
            }, wait);
          }
        } else if (reported.phase !== progress.phase) {
          publishProgress({ ...(job.pendingProgress ?? progress), phase: reported.phase });
        }
        job.observer?.onProgress?.(reported);
      },
    };
    try {
      let result = job.runner
        ? await job.runner(item.task, options)
        : await (await getBackend()).run(item.task, options);
      if (controller.signal.aborted) {
        finish(item, 'cancelled', undefined, cancelled);
        return;
      }
      if (item.task.kind === 'image.process' && job.preview !== undefined) {
        const { outFormat } = result.meta;
        const blob = result.bytes.length ? new Blob([arrayBufferView(result.bytes)], {
          type: outFormat === 'ico' ? 'image/x-icon' : `image/${outFormat}`,
        }) : undefined;
        if (job.preview) {
          set({ imagePreview: blob && outFormat !== 'tiff' && outFormat !== 'qoi' ? { id: item.id, input: item.task.input, blob } : undefined });
        }
        result = { ...result, bytes: EMPTY_OUTPUT, outputBlob: result.savedOutputs?.length ? undefined : blob };
      }
      if (item.task.kind === 'pdf.extract' && item.task.what === 'text') {
        const text = result.text ?? new TextDecoder().decode(result.bytes);
        const bytes = result.text === undefined ? result.bytes : new TextEncoder().encode(text);
        const stem = item.task.input.name.replace(/\.pdf$/i, '') || 'document';
        result = { ...result, bytes, text, outputName: `${stem}.txt`, meta: { ...result.meta, outputBytes: bytes.length } };
      }
      if (job.outputNamePrefix && !result.savedOutputs?.length) {
        const prefix = job.outputNamePrefix;
        result = {
          ...result,
          outputName: prefix + result.outputName,
          outputs: result.outputs?.map((output) => ({ ...output, name: prefix + output.name })),
        };
      }
      finish(item, 'succeeded', result);
    } catch (cause) {
      const error: ToolError = isToolError(cause) ? cause : {
        code: 'INTERNAL', message: fallbackMessage('INTERNAL'), retryable: true, desktopHint: false,
      };
      if (controller.signal.aborted || error.code === 'CANCELLED') finish(item, 'cancelled', undefined, cancelled);
      else finish(item, 'failed', undefined, error);
    }
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    try {
      // A runner or a store subscriber can change the queue synchronously during start.
      while (true) {
        const { items, paused, concurrency } = get();
        if (paused) return;

        let runningCount = 0;
        let runningImage = false;
        for (const item of items) {
          if (item.status !== 'running') continue;
          if (++runningCount >= concurrency) return;
          if (item.task.kind === 'image.process') runningImage = true;
        }

        const next = items.find((item) => item.status === 'queued' && (!runningImage || item.task.kind !== 'image.process'));
        if (!next) return;
        void start(next);
      }
    } finally {
      pumping = false;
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
    enqueue: (input, params, encode, preview = true) => add({ kind: 'image.process', input, params, encode }, { preview }),
    submit: (task, { outputNamePrefix, ...observer } = {}, runner) => new Promise((resolve, reject) => {
      add(task, { observer, outputNamePrefix, runner, resolve, reject });
    }),
    cancel: (id) => {
      const item = get().items.find((entry) => entry.id === id);
      if (item?.status === 'queued') finish(item, 'cancelled', undefined, cancelled);
      if (item?.status === 'running') {
        const job = jobs.get(id);
        if (job) {
          stopEstimate(job);
          clearPendingProgress(job);
          job.controller?.abort();
        }
      }
    },
    retry: (id) => {
      const item = get().items.find((entry) => entry.id === id);
      if (!item || !canRetryItem(item) || item.attempt >= 3) return;
      const job = jobs.get(id);
      jobs.set(id, { runner: job?.runner, outputNamePrefix: job?.outputNamePrefix, preview: job?.preview });
      update(id, {
        status: 'queued', attempt: item.attempt + 1, progress: null,
        progressEstimated: false, progressBeforeCompletion: undefined, error: undefined,
      });
      pump();
    },
    saveOutput: async (id, index, { saveAgain, directory, ...options } = {}) => {
      const item = get().items.find((entry) => entry.id === id);
      if (!item || item.status !== 'succeeded' || Object.values(item.outputSaveStates ?? {}).includes('saving')) return 'cancelled';
      const output = taskOutputs(item.result)[index];
      const saved = item.outputSaveStates?.[index];
      if (!saveAgain && (saved === 'saved' || saved === 'downloaded')) return saved;
      if (!output || outputSize(output.bytes) === 0) return 'cancelled';
      const previous = item.outputSaveStates;
      update(id, { outputSaveStates: { ...previous, [index]: 'saving' } });
      try {
        const savedName = directory && await directory(output.bytes, output.name);
        const outcome = directory ? 'saved' : await (await getBackend()).saveOutput(output.bytes, output.name, options);
        const result = item.result;
        const release = outcome !== 'cancelled' && result && !(item.task.kind === 'pdf.extract' && item.task.what === 'text');
        update(id, {
          outputSaveStates: outcome === 'cancelled' ? previous : { ...previous, [index]: outcome },
          ...(outcome !== 'cancelled' ? { outputSavedNames: { ...item.outputSavedNames, [index]: savedName } } : {}),
          ...(release ? { result: {
            ...result,
            ...(index === 0 ? { bytes: EMPTY_OUTPUT, outputBlob: undefined } : {}),
            outputs: result.outputs?.map((entry, position) => position === index ? { name: entry.name, bytes: EMPTY_OUTPUT } : entry),
          } } : {}),
        });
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
      set((state) => ({
        items: state.items.filter((entry) => entry.id !== id),
        imagePreview: state.imagePreview?.id === id ? undefined : state.imagePreview,
      }));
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
      const { items, imagePreview } = get();
      const remaining = items.filter((item) => {
        if (!canClearItem(item) || (kind && item.task.kind !== kind)) return true;
        jobs.delete(item.id);
        return false;
      });
      if (remaining.length !== items.length) set({
        items: remaining,
        imagePreview: remaining.some((item) => item.id === imagePreview?.id) ? imagePreview : undefined,
      });
    },
  };
});

export async function submitTask(task: TaskPayload, options?: SubmitOptions, runner?: Runner) {
  let id!: string;
  const result = await useQueue.getState().submit(task, {
    ...options,
    onQueued: (queuedId) => {
      id = queuedId;
      options?.onQueued?.(queuedId);
    },
  }, runner);
  return { id, result };
}

export function useTaskProgress() {
  const [id, setId] = useState<string | null>(null);
  const item = useQueue((state) => id ? state.items.find((entry) => entry.id === id) : undefined);
  return [item, setId] as const;
}
