/** Web 轻量视频转码后端（WebCodecs + mp4box.js + mp4-muxer/webm-muxer）。
 *
 * 设计约束（见 docs/ARCHITECTURE.md D6 / docs/OWNERSHIP.md）：
 * 1. 解封装只支持 ISOBMFF（MP4），因为 mp4box.js 只解 MP4；mkv/mov/HEVC 明确引导桌面版。
 * 2. 编码走浏览器原生 VideoEncoder（无硬件编码、无 ffmpeg.wasm 自动下载）；容器为 MP4(H.264) 或 WebM(VP9)。
 * 3. 音频只在「MP4 输出 + 源 AAC(mp4a.40.2) + keepAudio」时以原始码流透传，
 *    其余情况输出无音轨并在 UI 常驻提示；不假装支持 AudioEncoder 重编码。
 * 4. 文件不离开本机；取消时关闭解码器/编码器、停止解封装并抛出 CANCELLED；
 *    所有错误映射为中文 ToolError，需要桌面版的置 desktopHint=true。
 *
 * 性能：解码/编码由浏览器内部线程完成；限制解码积压和编码队列，
 * 每帧结束 close()，避免大量 VideoFrame 常驻内存。
 */

import * as MP4Box from 'mp4box';
import { waitWithAbort } from '@/shared/waitWithAbort';
import { Muxer as Mp4Muxer, ArrayBufferTarget as Mp4Target } from 'mp4-muxer';
import { Muxer as WebmMuxer, ArrayBufferTarget as WebmTarget } from 'webm-muxer';
import { WEB_VIDEO_MAX_BYTES } from './videoCapabilities';
import type {
  ErrorCode,
  InputRef,
  RunOptions,
  TaskResult,
  ToolError,
  VideoProbeResult,
  VideoTranscodeParams,
} from '../types';

function toolError(code: ErrorCode, message: string, detail?: string, desktopHint = false): ToolError {
  return { code, message, detail, retryable: false, desktopHint };
}

function asToolError(e: unknown): ToolError {
  if (e && typeof e === 'object' && 'code' in e && 'message' in e) return e as ToolError;
  return toolError('INTERNAL', '视频转码失败', String(e));
}

interface Mp4Tracks {
  parser: MP4Box.ISOFile;
  movie: MP4Box.Movie;
  video: MP4Box.Track;
  audio?: MP4Box.Track;
}

/** 从 mp4box 的私有 AVC configuration box 拼出 WebCodecs 需要的 avcC 记录。 */
async function avcDescription(mp4: MP4Box.ISOFile, trackId: number, file: File, signal: AbortSignal): Promise<Uint8Array | undefined> {
  // mp4box 的 onReady 里拿到的 Track（movie.videoTracks[0]）是「拍平」的元数据对象，
  // 没有 mdia/minf/stbl/stsd 盒子树；必须从 ISOFile.getTrackById 取原始 track 才能访问 avcC。
  const t = mp4.getTrackById(trackId) as unknown as {
    mdia?: { minf?: { stbl?: { stsd?: { entries?: Array<{ avcC?: { start: number; size: number } }> } } } };
  };
  const box = t.mdia?.minf?.stbl?.stsd?.entries?.[0]?.avcC;
  if (!box || box.size <= 8) return undefined;
  const from = box.start + 8;
  const to = box.start + box.size;
  if (from < 0 || to > file.size || to <= from) return undefined;
  return new Uint8Array(await waitWithAbort(file.slice(from, to).arrayBuffer(), signal));
}

const MP4_PROBE_CHUNK_BYTES = 64 * 1024;
const MP4_PROBE_SCAN_BYTES = 1024 * 1024;
const SAMPLE_WINDOW_BYTES = 512 * 1024;

function validateVideoFile(file: File): void {
  if (file.size > WEB_VIDEO_MAX_BYTES) {
    throw toolError(
      'INPUT_TOO_LARGE',
      '视频超过 200 MB，在线版无法处理',
      `当前 ${(file.size / 1024 / 1024).toFixed(1)} MB。请用桌面版处理大文件。`,
      true,
    );
  }
  if (!/\.mp4$/i.test(file.name) && file.type !== 'video/mp4') {
    throw toolError(
      'UNSUPPORTED_FORMAT',
      '在线版只能读取 MP4 文件',
      'mp4box.js 仅解封装 ISOBMFF；MKV/MOV/HEVC 请用桌面版。',
      true,
    );
  }
}

async function readMp4Tracks(file: File, signal?: AbortSignal): Promise<Mp4Tracks> {
  signal?.throwIfAborted();
  const mp4 = MP4Box.createFile();
  let movie: MP4Box.Movie | undefined;
  let parseError: string | undefined;
  let offset = 0;
  let bytesRead = 0;
  mp4.onReady = (info) => { movie = info; };
  mp4.onError = (_module, message) => { parseError = message; };
  try {
    while (offset < file.size && (!movie || movie.isFragmented) && !parseError) {
      const chunkSize = !movie && bytesRead >= MP4_PROBE_SCAN_BYTES ? MP4_PROBE_SCAN_BYTES : MP4_PROBE_CHUNK_BYTES;
      const end = Math.min(offset + chunkSize, file.size);
      const chunk = await waitWithAbort(file.slice(offset, end).arrayBuffer(), signal) as MP4Box.MP4BoxBuffer;
      signal?.throwIfAborted();
      chunk.fileStart = offset;
      bytesRead += chunk.byteLength;
      const next = mp4.appendBuffer(chunk);
      const mediaBox = mp4.mdats.at(-1);
      const mediaEnd = mediaBox?.start === undefined ? 0 : mediaBox.start + mediaBox.size;
      offset = Math.max(end, next ?? 0, mediaEnd);
    }
    mp4.flush();
    if (movie?.isFragmented) movie = mp4.getInfo();
  } catch (error) {
    signal?.throwIfAborted();
    throw toolError('DECODE_FAILED', 'MP4 解析失败', String(error), true);
  }
  if (parseError) throw toolError('DECODE_FAILED', 'MP4 解析失败', parseError, true);
  if (!movie) {
    throw toolError('DECODE_FAILED', 'MP4 解析失败', '文件缺少完整的视频容器元数据。', true);
  }
  const video = movie.videoTracks[0];
  if (!video) {
    throw toolError('INVALID_PARAMS', '文件里没有视频轨道', '请使用包含 H.264 视频的 MP4。', true);
  }
  if (!/^avc[13]\./i.test(video.codec)) {
    throw toolError(
      'CODEC_UNSUPPORTED',
      `在线版只能转码 H.264(AVC) 视频，当前为 ${video.codec}`,
      'HEVC/AV1/VP9 源请用桌面版 FFmpeg。',
      true,
    );
  }
  return { parser: mp4, movie, video, audio: movie.audioTracks[0] };
}

function readSamples(file: File, signal: AbortSignal) {
  let start = 0;
  let window = new Uint8Array(0);
  return async (sample: MP4Box.Sample): Promise<Uint8Array> => {
    signal.throwIfAborted();
    const end = sample.offset + sample.size;
    if (sample.offset < start || end > start + window.length) {
      start = sample.offset;
      window = new Uint8Array(0);
      const limit = Math.min(file.size, Math.max(end, start + SAMPLE_WINDOW_BYTES));
      window = new Uint8Array(await waitWithAbort(file.slice(start, limit).arrayBuffer(), signal));
      signal.throwIfAborted();
    }
    return window.subarray(sample.offset - start, end - start);
  };
}

function sampleUs(s: MP4Box.Sample): { timestamp: number; duration: number } {
  const scale = s.timescale > 0 ? s.timescale : 1_000_000;
  return {
    timestamp: Math.round((s.cts * 1_000_000) / scale),
    duration: Math.max(1, Math.round((s.duration * 1_000_000) / scale)),
  };
}

const AUDIO_PASSTHROUGH_CODECS = new Set(['mp4a.40.2', 'mp4a.40.5']);

function displayGeometry(video: MP4Box.Track) {
  const width = video.track_width || video.video?.width || 0;
  const height = video.track_height || video.video?.height || 0;
  // The track axes use 16.16 fixed point, and the perspective terms use 2.30.
  const axisUnit = 1 << 16;
  const perspectiveUnit = 1 << 30;
  const [a = axisUnit, b = 0, u = 0, c = 0, d = axisUnit, v = 0, , , w = perspectiveUnit] = video.matrix;
  const swapsAxes = a === 0 && d === 0 && Math.abs(b) === axisUnit && Math.abs(c) === axisUnit;
  const reversesAxis = b === 0 && c === 0 && Math.abs(a) === axisUnit && Math.abs(d) === axisUnit &&
    (a < 0 || d < 0);
  if (u === 0 && v === 0 && w === perspectiveUnit && (swapsAxes || reversesAxis)) {
    return {
      width: swapsAxes ? height : width,
      height: swapsAxes ? width : height,
      axes: { a: a / axisUnit, b: b / axisUnit, c: c / axisUnit, d: d / axisUnit },
    };
  }
  return { width, height };
}

async function probe(file: File, signal?: AbortSignal): Promise<VideoProbeResult> {
  signal?.throwIfAborted();
  validateVideoFile(file);
  const { movie, video, audio } = await readMp4Tracks(file, signal);
  const durationSec = movieDuration(movie);
  const videoSec = trackDuration(video);
  const denom = videoSec > 0 ? videoSec : durationSec;
  const { width, height } = displayGeometry(video);
  return {
    codec: video.codec,
    width,
    height,
    durationSec,
    frameRate: denom > 0 ? Math.round((video.nb_samples / denom) * 100) / 100 : 0,
    hasAudio: Boolean(audio),
    audioCodec: audio?.codec,
    audioPassthrough: Boolean(audio && AUDIO_PASSTHROUGH_CODECS.has(audio.codec)),
  };
}

function trackDuration(track: MP4Box.Track): number {
  return track.timescale > 0 ? (track.duration || track.samples_duration) / track.timescale : 0;
}

function movieDuration(movie: MP4Box.Movie): number {
  return movie.duration > 0 && movie.timescale > 0
    ? movie.duration / movie.timescale
    : Math.max(0, ...movie.tracks.map(trackDuration));
}

/** 选择浏览器实际支持的编码器配置（按兼容性优先）。 */
async function chooseEncoder(container: 'mp4' | 'webm', width: number, height: number, fps: number, bitrate: number, signal: AbortSignal) {
  const candidates = container === 'mp4'
    ? ['avc1.42E01E', 'avc1.4D401F', 'avc1.640028']
    : ['vp09.00.10.08', 'vp8'];
  const failures: string[] = [];
  for (const codec of candidates) {
    signal.throwIfAborted();
    const config: VideoEncoderConfig = {
      codec, width, height, bitrate,
      framerate: fps || 30,
      latencyMode: 'quality',
    };
    try {
      const support = await VideoEncoder.isConfigSupported(config);
      if (support.supported) return { codec, config };
      failures.push(codec);
    } catch {
      failures.push(codec);
    }
  }
  throw toolError(
    'CODEC_UNSUPPORTED',
    container === 'mp4' ? '当前浏览器不支持 H.264 编码' : '当前浏览器不支持 VP9/VP8 编码',
    `尝试过：${failures.join(' / ')}。请换 Chrome/Edge，或用桌面版。`,
    true,
  );
}

interface AnyMuxer {
  addVideoChunk(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata, timestamp?: number): void;
  finalize(): void;
}

function shortHash(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 97) {
    h ^= bytes[i] ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const sleep0 = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** 执行转码：解封装 → 解码 → 可选缩放/降帧 → 编码 → 封装。 */
async function transcode(file: File, params: VideoTranscodeParams, opts: RunOptions): Promise<TaskResult> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(toolError('CANCELLED', '任务已取消'));
  if (opts.signal.aborted) onAbort();
  else opts.signal.addEventListener('abort', onAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(
    toolError('TIMEOUT', '转码超时（120 秒）', '请缩短视频或使用桌面版。', true),
  ), 120_000);
  try {
    return await transcodeVideo(file, params, { ...opts, signal: controller.signal });
  } catch (error) {
    throw asToolError(controller.signal.aborted ? controller.signal.reason : error);
  } finally {
    clearTimeout(timeout);
    opts.signal.removeEventListener('abort', onAbort);
  }
}

async function transcodeVideo(file: File, params: VideoTranscodeParams, opts: RunOptions): Promise<TaskResult> {
  const { signal } = opts;
  signal.throwIfAborted();
  const fileBytes = file.size;
  validateVideoFile(file);
  const decoded = await readMp4Tracks(file, signal);
  signal.throwIfAborted();
  const durationSec = movieDuration(decoded.movie);
  if (durationSec > 300) {
    throw toolError('DURATION_LIMIT', '视频超过 5 分钟，在线版无法处理', `当前 ${durationSec.toFixed(1)} 秒。`, true);
  }

  const { width: srcW, height: srcH, axes } = displayGeometry(decoded.video);
  if (srcW <= 0 || srcH <= 0) throw toolError('DECODE_FAILED', '无法读取视频尺寸');

  const scale = Math.min(100, Math.max(10, Math.round(params.scalePercent)));
  const outW = Math.max(2, Math.round((srcW * scale) / 100 / 2) * 2);
  const outH = Math.max(2, Math.round((srcH * scale) / 100 / 2) * 2);
  const videoSec = trackDuration(decoded.video) || durationSec;
  const srcFps = videoSec > 0 ? decoded.video.nb_samples / videoSec : 30;
  const requestedFps = Math.min(60, Math.max(0, Math.round(params.fps)));
  const targetFps = requestedFps > 0 && requestedFps < srcFps ? requestedFps : 0;
  const outputFps = targetFps || srcFps || 30;
  const bitrateMbps = Math.min(12, Math.max(0.4, params.bitrateMbps));
  const bitrate = Math.round(bitrateMbps * 1_000_000);

  const supportedAudio = params.container === 'mp4' && params.keepAudio && decoded.audio &&
    AUDIO_PASSTHROUGH_CODECS.has(decoded.audio.codec) ? decoded.audio : undefined;
  const readable = ({ offset, size }: MP4Box.Sample) => offset >= 0 && size > 0 && offset + size <= fileBytes;
  const videoSamples = decoded.parser.getTrackSamplesInfo(decoded.video.id).filter(readable);
  const audioSamples = supportedAudio ? decoded.parser.getTrackSamplesInfo(supportedAudio.id).filter(readable) : [];
  const keepAudio = audioSamples.length > 0;
  if (!videoSamples.length) throw toolError('DECODE_FAILED', '视频轨为空', 'MP4 中没有可提取的视频样本。', true);
  const missingVideo = decoded.video.nb_samples - videoSamples.length;
  const missingAudio = (supportedAudio?.nb_samples ?? 0) - audioSamples.length;
  if (missingVideo > 0 || missingAudio > 0) {
    opts.onLog?.({ level: 'warn', message: `容器中的部分样本无法读取（视频缺 ${missingVideo}，音频缺 ${missingAudio}），按可用样本继续。`, at: Date.now() });
  }
  const videoDescription = await avcDescription(decoded.parser, decoded.video.id, file, signal);

  const { codec: encoderCodec, config: encoderConfig } = await waitWithAbort(
    chooseEncoder(params.container, outW, outH, outputFps, bitrate, signal), signal,
  );
  signal.throwIfAborted();
  opts.onLog?.({ level: 'info', message: `编码器：${encoderCodec}，${outW}×${outH}，${bitrateMbps} Mbps`, at: Date.now() });
  if (params.container === 'webm' && decoded.audio) {
    opts.onLog?.({ level: 'warn', message: 'WebM 输出需要 Opus 音轨，在线版不重编码音频，将输出无音轨视频。', at: Date.now() });
  } else if (params.keepAudio && decoded.audio && !keepAudio) {
    opts.onLog?.({ level: 'warn', message: '源音轨格式无法直接透传，将输出无音轨视频。', at: Date.now() });
  }

  const mp4Target = new Mp4Target();
  const webmTarget = new WebmTarget();
  let muxer: AnyMuxer;
  let addAudio: ((chunk: EncodedAudioChunk) => void) | undefined;
  if (params.container === 'mp4') {
    const m = new Mp4Muxer({
      target: mp4Target,
      video: { codec: 'avc', width: outW, height: outH, frameRate: outputFps },
      audio: keepAudio
        ? {
            codec: 'aac',
            numberOfChannels: decoded.audio?.audio?.channel_count ?? 2,
            sampleRate: decoded.audio?.audio?.sample_rate ?? 44100,
          }
        : undefined,
      fastStart: { expectedVideoChunks: videoSamples.length, expectedAudioChunks: audioSamples.length },
      firstTimestampBehavior: 'offset',
    });
    muxer = m;
    if (keepAudio) addAudio = (chunk) => m.addAudioChunk(chunk);
  } else {
    muxer = new WebmMuxer({
      target: webmTarget,
      video: {
        codec: encoderCodec === 'vp8' ? 'V_VP8' : 'V_VP9',
        width: outW,
        height: outH,
        frameRate: outputFps,
      },
      firstTimestampBehavior: 'offset',
    });
  }

  opts.onProgress({ done: 0, total: 1, phase: 'decoding', unit: 'frames' });
  signal.throwIfAborted();

  let decoder: VideoDecoder | undefined;
  let encoder: VideoEncoder | undefined;
  let failure: unknown;
  const frames: VideoFrame[] = [];
  let draining: Promise<void> | undefined;
  const queueLimit = 8;
  const closeCodecs = () => {
    if (decoder && decoder.state !== 'closed') decoder.close();
    if (encoder && encoder.state !== 'closed') encoder.close();
  };
  const disposeFrames = () => {
    for (const frame of frames) frame.close();
    frames.length = 0;
  };
  const fail = (error: unknown) => {
    failure ??= error;
    disposeFrames();
    closeCodecs();
  };
  const checkFailure = () => {
    if (failure) throw failure;
  };
  const onAbort = () => fail(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });

  let firstFrameTime: number | undefined;
  let lastFrameSlot = -1;
  let processedCount = 0;
  let canvasContext: OffscreenCanvasRenderingContext2D | undefined;

  const encodeFrame = (frame: VideoFrame) => {
    let outputFrame: VideoFrame | undefined;
    try {
      firstFrameTime ??= frame.timestamp;
      let timestamp = frame.timestamp;
      let duration = frame.duration ?? undefined;
      if (targetFps) {
        // Pick one frame per output interval relative to the first frame.
        // One microsecond of tolerance handles integer WebCodecs timestamps.
        const slot = Math.floor((timestamp - firstFrameTime + 1) * targetFps / 1_000_000);
        if (slot === lastFrameSlot) return;
        const start = Math.round(slot * 1_000_000 / targetFps);
        timestamp = firstFrameTime + start;
        duration = Math.round((slot + 1) * 1_000_000 / targetFps) - start;
        lastFrameSlot = slot;
      }
      if (axes || frame.displayWidth !== outW || frame.displayHeight !== outH) {
        if (!canvasContext) {
          const ctx = new OffscreenCanvas(outW, outH).getContext('2d', { alpha: false });
          if (!ctx) throw toolError('ENCODE_FAILED', '无法创建 2D 画布');
          if (axes) {
            const { a, b, c, d } = axes;
            // Draw a unit rectangle, translating reversed axes back onto the canvas.
            ctx.setTransform(a * outW, b * outH, c * outW, d * outH,
              a < 0 || c < 0 ? outW : 0, b < 0 || d < 0 ? outH : 0);
          }
          canvasContext = ctx;
        }
        canvasContext.drawImage(frame, 0, 0, axes ? 1 : outW, axes ? 1 : outH);
        outputFrame = new VideoFrame(canvasContext.canvas, { timestamp, duration });
      } else if (targetFps) {
        outputFrame = new VideoFrame(frame, { timestamp, duration });
      }
      encoder!.encode(outputFrame ?? frame);
    } finally {
      outputFrame?.close();
      frame.close();
    }
  };

  // Progress is measured in source samples, not decoded frames: dropping frames
  // for a lower target fps must not make the bar reach 100% early.
  const reportProgress = () => {
    opts.onProgress({
      done: Math.min(processedCount, videoSamples.length),
      total: videoSamples.length,
      phase: 'encoding',
      unit: 'frames',
    });
  };

  const drainFrames = async () => {
    while (frames.length && !failure) {
      if (encoder!.encodeQueueSize >= queueLimit) {
        await sleep0();
      } else {
        encodeFrame(frames.shift()!);
        reportProgress();
      }
    }
  };

  try {
    decoder = new VideoDecoder({
      output: (frame) => {
        if (failure) { frame.close(); return; }
        frames.push(frame);
        draining ??= Promise.resolve().then(drainFrames).catch(fail).finally(() => { draining = undefined; });
      },
      error: (e) => fail(toolError('DECODE_FAILED', '视频解码失败', String(e))),
    });
    decoder.configure({
      codec: decoded.video.codec,
      codedWidth: decoded.video.video?.width || decoded.video.track_width || srcW,
      codedHeight: decoded.video.video?.height || decoded.video.track_height || srcH,
      description: videoDescription,
      hardwareAcceleration: 'no-preference',
    });

    encoder = new VideoEncoder({
      output: (chunk, meta) => {
        if (failure) return;
        try { muxer.addVideoChunk(chunk, meta); } catch (error) { fail(error); }
      },
      error: (e) => fail(toolError('ENCODE_FAILED', '视频编码失败', String(e))),
    });
    encoder.configure(encoderConfig);

    // Limit submitted decode work as well as the decoded backlog. Do not flush
    // between batches: the decoder needs to retain reference/reordered frames.
    const readVideoSample = readSamples(file, signal);
    for (let i = 0; i < videoSamples.length; i += 1) {
      while (!failure && (decoder.decodeQueueSize + frames.length >= queueLimit ||
        encoder.encodeQueueSize >= queueLimit)) await sleep0();
      checkFailure();
      const s = videoSamples[i]!;
      const data = await readVideoSample(s);
      checkFailure();
      const { timestamp, duration } = sampleUs(s);
      decoder.decode(new EncodedVideoChunk({
        type: s.is_sync ? 'key' : 'delta',
        timestamp,
        duration,
        data,
      }));
      processedCount = i + 1;
    }
    const flush = async (codec: VideoDecoder | VideoEncoder) => {
      try { await codec.flush(); } catch (error) { fail(error); }
      checkFailure();
    };
    await flush(decoder);
    await draining;
    checkFailure();
    await flush(encoder);
    // AAC 码流透传：mp4-muxer 会从采样率/声道数生成 AudioSpecificConfig。
    if (keepAudio && addAudio) {
      const readAudioSample = readSamples(file, signal);
      for (const s of audioSamples) {
        const { timestamp, duration } = sampleUs(s);
        addAudio(new EncodedAudioChunk({ type: 'key', timestamp, duration, data: await readAudioSample(s) }));
      }
    }

    opts.onProgress({ done: 1, total: 1, phase: 'finalizing', unit: 'percent' });
    signal.throwIfAborted();
    muxer.finalize();
    const bytes = new Uint8Array(params.container === 'mp4' ? mp4Target.buffer : webmTarget.buffer);
    const ratio = fileBytes > 0 ? (fileBytes - bytes.length) / fileBytes : 0;
    return {
      bytes,
      outputName: `video-${Date.now()}.${params.container}`,
      meta: {
        outFormat: params.container,
        outWidth: outW,
        outHeight: outH,
        inputBytes: fileBytes,
        outputBytes: bytes.length,
        outputHash: shortHash(bytes),
        savingsRatio: ratio,
        savingsText: `${(ratio * 100).toFixed(1)}% ${ratio >= 0 ? '节省' : '增大'}`,
      },
    };
  } finally {
    signal.removeEventListener('abort', onAbort);
    disposeFrames();
    closeCodecs();
    await draining;
  }
}

export interface VideoBackendLike {
  probe(input: InputRef, signal?: AbortSignal): Promise<VideoProbeResult>;
  run(input: InputRef, params: VideoTranscodeParams, opts: RunOptions): Promise<TaskResult>;
}

const singleton: VideoBackendLike = {
  probe: (input, signal) => {
    if (!input.file) throw toolError('IO', '视频探测需要浏览器文件对象');
    return probe(input.file, signal);
  },
  run: (input, params, opts) => {
    if (!input.file) throw toolError('IO', '视频转码需要浏览器文件对象');
    if (opts.signal.aborted) return Promise.reject(toolError('CANCELLED', '任务已取消'));
    return transcode(input.file, params, opts);
  },
};

export function getVideoBackend(): VideoBackendLike {
  return singleton;
}
