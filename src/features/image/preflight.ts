import type { ImageMeta, ImageProbeResult, InputRef } from '@/backend/types';
import { isToolError } from '@/shared/errors';

const PROBE_CONCURRENCY = 4;

/** Fallback for backends that only expose single-file probing. */
export async function probeIndividually(
  probe: (ref: InputRef) => Promise<unknown>,
  refs: InputRef[],
): Promise<ImageProbeResult[]> {
  const results = new Array<ImageProbeResult>(refs.length);
  let next = 0;
  async function worker() {
    while (next < refs.length) {
      const index = next++;
      try {
        results[index] = { meta: (await probe(refs[index]!)) as ImageMeta };
      } catch (error) {
        results[index] = {
          error: isToolError(error) ? error : {
            code: 'DECODE_FAILED',
            message: '无法读取图片尺寸',
            detail: error instanceof Error ? error.message : String(error),
            retryable: false,
            desktopHint: false,
          },
        };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, refs.length) }, worker));
  return results;
}
