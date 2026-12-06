import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { save } from '@tauri-apps/plugin-dialog';
import { __setBackendForTest, getBackend } from '@/backend';
import type { TaskPayload } from '@/backend/types';
import { DesktopBackend } from './desktopBackend';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn() }));

const listenMock = vi.mocked(listen);
const invokeMock = vi.mocked(invoke);
const saveMock = vi.mocked(save);
const task: TaskPayload = {
  kind: 'video.transcode', input: { name: 'sample.mp4', path: '/test/sample.mp4', size: 1 },
  params: { container: 'mp4', bitrateMbps: 1, scalePercent: 100, fps: 0, keepAudio: true },
};

it('abandons an old native probe and avoids sending one already aborted', async () => {
  const backend = new DesktopBackend();
  const controller = new AbortController();
  let rejectOld!: (reason: Error) => void;
  invokeMock.mockReturnValueOnce(new Promise((_, reject) => { rejectOld = reject; }));
  const previous = expect(backend.probePdf({ name: 'old.pdf', path: '/test/old.pdf', size: 1 }, controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await previous;
  await expect(backend.probePdf({ name: 'skip.pdf', path: '/test/skip.pdf', size: 1 }, controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(invokeMock).toHaveBeenCalledOnce();
  rejectOld(new Error('late native error'));
  invokeMock.mockResolvedValueOnce({ pages: 3 });
  await expect(backend.probePdf({ name: 'new.pdf', path: '/test/new.pdf', size: 1 })).resolves.toEqual({ pages: 3 });
});

beforeEach(() => {
  listenMock.mockReset();
  invokeMock.mockReset();
  saveMock.mockReset();
});

afterEach(() => {
  __setBackendForTest(null);
  vi.unstubAllGlobals();
});

it('creates the PDF preview from the same native response as the metadata', async () => {
  const pdf = new TextEncoder().encode('%PDF-1.7');
  const meta = { pages: 3, bytes: pdf.length, version: '1.7', encrypted: false };
  const json = new TextEncoder().encode(JSON.stringify(meta));
  const framed = new Uint8Array(pdf.length + json.length + 4);
  framed.set(pdf);
  framed.set(json, pdf.length);
  new DataView(framed.buffer).setUint32(pdf.length + json.length, json.length, true);
  invokeMock.mockResolvedValueOnce(framed.buffer);
  const result = await new DesktopBackend().probePdfWithPreview({ name: '文档.pdf', path: '/test/文档.pdf', size: 0 }, new AbortController().signal);
  expect(result.meta).toEqual(meta);
  expect(result.file?.name).toBe('文档.pdf');
  expect(new Uint8Array(await result.file!.arrayBuffer())).toEqual(pdf);
  expect(invokeMock.mock.calls).toEqual([['pdf_probe_preview', { inputPath: '/test/文档.pdf' }]]);
});

it('returns a single desktop backend to simultaneous startup callers', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  const [first, second] = await Promise.all([getBackend(), getBackend()]);
  expect(first).toBeInstanceOf(DesktopBackend);
  expect(second).toBe(first);
});

it('waits for both event listeners before probing capabilities or running a task', async () => {
  const backend = new DesktopBackend();
  let finishLogRegistration!: (unlisten: () => void) => void;
  const logReady = new Promise<() => void>((resolve) => { finishLogRegistration = resolve; });
  const progress = { taskId: 'video-1', done: 1, total: 2, phase: 'encoding', unit: 'percent' };
  const onProgress = vi.fn();
  const onLog = vi.fn();
  const log = { taskId: 'video-1', level: 'info', message: 'transcoding' };
  listenMock.mockResolvedValueOnce(vi.fn()).mockReturnValueOnce(logReady);
  const caps = { video: { maxBytes: -1 } };
  invokeMock.mockImplementation(async (command) => {
    if (command === 'probe_capabilities') return caps;
    if (command !== 'video_transcode') throw new Error(`Unexpected command ${command}`);
    for (const [id, [event, callback]] of listenMock.mock.calls.entries()) {
      callback({ event, id, payload: event === 'task://progress' ? progress : log });
    }
    return { outputPath: '/test/converted.mp4', outWidth: 128, outHeight: 96, outputBytes: 42 };
  });

  const probing = backend.capabilities();
  const limits = backend.limits();
  const running = backend.run(task, { taskId: progress.taskId, signal: new AbortController().signal, onProgress, onLog });
  const operations = Promise.all([probing, limits, running]);
  await Promise.resolve();
  try {
    expect(listenMock.mock.calls.map(([name]) => name)).toEqual(['task://progress', 'task://log']);
    expect(invokeMock).not.toHaveBeenCalled();
  } finally {
    finishLogRegistration(vi.fn());
    await operations;
    backend.dispose();
  }
  expect(invokeMock.mock.calls.filter(([name]) => name === 'probe_capabilities')).toHaveLength(1);
  expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ done: 1, total: 2 }));
  expect(onLog).toHaveBeenCalledWith(expect.objectContaining({ message: 'transcoding' }));
});

it('removes a partial listener registration and retries it on the next request', async () => {
  const backend = new DesktopBackend();
  const stopFirstProgress = vi.fn();
  const stopProgress = vi.fn();
  const stopLog = vi.fn();
  listenMock.mockResolvedValueOnce(stopFirstProgress).mockRejectedValueOnce(new Error('log unavailable'))
    .mockResolvedValueOnce(stopProgress).mockResolvedValueOnce(stopLog);
  invokeMock.mockResolvedValue({ video: { maxBytes: -1 } });

  await expect(backend.capabilities()).rejects.toThrow('log unavailable');
  expect(stopFirstProgress).toHaveBeenCalledOnce();
  expect(invokeMock).not.toHaveBeenCalled();
  await expect(backend.capabilities()).resolves.toMatchObject({ video: { maxBytes: -1 } });
  expect(listenMock.mock.calls.map(([name]) => name)).toEqual([
    'task://progress', 'task://log', 'task://progress', 'task://log',
  ]);
  backend.dispose();
  await Promise.resolve();
  expect(stopFirstProgress).toHaveBeenCalledOnce();
  expect(stopProgress).toHaveBeenCalledOnce();
  expect(stopLog).toHaveBeenCalledOnce();
});

it('serializes native saves and continues after a cancellation and a write failure', async () => {
  const backend = new DesktopBackend();
  let closeDialog!: (path: string | null) => void;
  const dialog = new Promise<string | null>((resolve) => { closeDialog = resolve; });
  let failWrite!: (reason: Error) => void;
  const write = new Promise<void>((_, reject) => { failWrite = reject; });
  const bytes = Uint8Array.of(1, 2, 3);
  const error = new Error('write failed');
  saveMock.mockReturnValueOnce(dialog).mockResolvedValueOnce('/test/second.png')
    .mockResolvedValueOnce('/test/third.png');
  invokeMock.mockReturnValueOnce(write).mockResolvedValueOnce(undefined);

  const first = backend.saveOutput(bytes, 'first.png');
  const second = backend.saveOutput(bytes, 'second.png');
  const third = backend.saveOutput(bytes, 'third.png');
  const results = Promise.allSettled([first, second, third]);
  try {
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalledOnce());
    expect(invokeMock).not.toHaveBeenCalled();
    closeDialog(null);
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledOnce());
    expect(saveMock).toHaveBeenCalledTimes(2);
  } finally {
    closeDialog(null);
    failWrite(error);
    await results;
  }
  expect(await results).toEqual([
    { status: 'fulfilled', value: 'cancelled' },
    { status: 'rejected', reason: error },
    { status: 'fulfilled', value: 'saved' },
  ]);
  expect(saveMock.mock.calls.map(([options]) => options?.defaultPath)).toEqual(['first.png', 'second.png', 'third.png']);
  expect(invokeMock).toHaveBeenLastCalledWith('write_output_file', bytes, {
    headers: { 'x-output-path': '%2Ftest%2Fthird.png' },
  });
});
