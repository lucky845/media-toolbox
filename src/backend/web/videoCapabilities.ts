export const WEB_VIDEO_MAX_BYTES = 200 * 1024 * 1024;

/** 供 capabilities() 使用：探测本浏览器实际支持的编解码器（不打开文件）。 */
export async function videoCodecSupport(): Promise<{ decoders: string[]; encoders: string[] }> {
  const check = async (api: 'VideoDecoder' | 'VideoEncoder', codec: string) => {
    if (!(api in globalThis)) return false;
    try {
      const ctor = (globalThis as unknown as Record<string, {
        isConfigSupported: (c: Record<string, unknown>) => Promise<{ supported: boolean }>;
      }>)[api]!;
      return (await ctor.isConfigSupported({
        codec,
        width: 640,
        height: 360,
        ...(api === 'VideoEncoder' ? { bitrate: 800_000, framerate: 30 } : {}),
      })).supported;
    } catch {
      return false;
    }
  };
  const decodeCandidates = ['avc1.42E01E', 'avc1.4D401F', 'avc1.640028', 'vp09.00.10.08', 'vp8', 'av01.0.04M.08'];
  const encodeCandidates = ['avc1.42E01E', 'avc1.4D401F', 'avc1.640028', 'vp09.00.10.08', 'vp8'];
  const decoders = (await Promise.all(decodeCandidates.map(async (c) => (await check('VideoDecoder', c)) ? c : null)))
    .filter((c): c is string => c !== null);
  const encoders = (await Promise.all(encodeCandidates.map(async (c) => (await check('VideoEncoder', c)) ? c : null)))
    .filter((c): c is string => c !== null);
  return { decoders, encoders };
}

/**
 * 本环境**真实可用**的视频引擎（纯函数，供 capabilities() 使用）。
 *
 * 契约里预留了 `ffmpeg-wasm` 枚举，但它尚未接线（见 docs/ARCHITECTURE.md D6 与
 * docs/CAPABILITIES.md：计划中、需用户手动点击下载，当前未实现）。能力探测必须只报
 * 跑得通的引擎——否则诊断信息会把一个不存在的引擎报成「可用」，用户会误以为支持。
 * 因此这里只声明已实现的 WebCodecs。
 */
export function webVideoEngines(videoEncoder: boolean, videoDecoder: boolean): ('webcodecs')[] {
  return videoEncoder && videoDecoder ? ['webcodecs'] : [];
}
