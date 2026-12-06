import { describe, expect, it, vi } from 'vitest';
import type { ImageMeta, InputRef } from '@/backend/types';
import { probeIndividually } from './preflight';

function ref(name: string): InputRef {
  return { name, size: 1, file: new File([name], name) };
}

function meta(width: number): ImageMeta {
  return {
    width,
    height: 1,
    format: 'png',
    hasAlpha: false,
    exifOrientation: 1,
    bytes: width,
    peakMemoryEstimate: 1,
  };
}

describe('individual image preflight fallback', () => {
  it('keeps failed files in place and limits concurrent reads', async () => {
    const refs = Array.from({ length: 9 }, (_, index) => ref(`${index}.png`));
    let active = 0;
    let peak = 0;
    const probes = refs.map((_, index) => vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      if (index === 3) throw { code: 'DECODE_FAILED', message: '损坏' };
      return meta(index + 1);
    }));

    const results = await probeIndividually((input) => probes[Number(input.name.split('.')[0])]!(), refs);

    expect(peak).toBe(4);
    expect(results.map((result) => result.meta?.width ?? result.error?.code)).toEqual([
      1, 2, 3, 'DECODE_FAILED', 5, 6, 7, 8, 9,
    ]);
    expect(probes.every((probe) => probe.mock.calls.length === 1)).toBe(true);
  });
});
