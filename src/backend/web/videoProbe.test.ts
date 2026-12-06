import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getVideoBackend } from './videoBackend';
import { WEB_VIDEO_MAX_BYTES } from './videoCapabilities';

const fixture = readFileSync(new URL('../../../tests/fixtures/sample.mp4', import.meta.url));

function topLevelBox(tag: string): number {
  for (let offset = 0; offset + 8 <= fixture.length; offset += fixture.readUInt32BE(offset)) {
    if (fixture.toString('ascii', offset + 4, offset + 8) === tag) return offset;
  }
  throw new Error(`Missing ${tag} in the MP4 fixture`);
}

function probe(file: File) {
  return getVideoBackend().probe({ file, name: file.name, size: file.size });
}

afterEach(() => vi.restoreAllMocks());

describe('Web video metadata reads', () => {
  it.each(['front', 'tail'])('skips media payload with metadata at the %s', async (location) => {
    const mdat = topLevelBox('mdat');
    const moov = topLevelBox('moov');
    const headerAndMedia = Buffer.from(fixture.subarray(0, moov));
    const padding = new Uint8Array(2 * 1024 * 1024);
    headerAndMedia.writeUInt32BE(headerAndMedia.readUInt32BE(mdat) + padding.length, mdat);
    const metadata = new Uint8Array(fixture.subarray(moov));
    const body = new Uint8Array(headerAndMedia);
    const parts = location === 'front'
      ? [body.subarray(0, mdat), metadata, body.subarray(mdat), padding]
      : [body, padding, metadata];
    const file = new File(parts, `${location}.mp4`, { type: 'video/mp4' });
    // Moving moov only tests metadata; the sample offsets are not used by the probe.
    const fullRead = vi.spyOn(file, 'arrayBuffer');
    const slice = vi.spyOn(file, 'slice');
    const expected = await probe(new File([new Uint8Array(fixture)], 'sample.mp4'));
    expect(await probe(file)).toEqual(expected);
    expect(fullRead).not.toHaveBeenCalled();
    const readBytes = slice.mock.calls.reduce((sum, [from = 0, to = 0]) => sum + to - from, 0);
    expect(readBytes).toBeLessThanOrEqual(128 * 1024);
    if (location === 'tail') expect(slice.mock.calls.some(([offset]) => (offset ?? 0) > padding.length)).toBe(true);
  });

  it('rejects an oversized file before reading its contents', async () => {
    const file = new File([], 'large.mp4');
    Object.defineProperty(file, 'size', { value: WEB_VIDEO_MAX_BYTES + 1 });
    const fullRead = vi.spyOn(file, 'arrayBuffer');
    const slice = vi.spyOn(file, 'slice');
    await expect(probe(file)).rejects.toMatchObject({ code: 'INPUT_TOO_LARGE', desktopHint: true });
    expect(fullRead).not.toHaveBeenCalled();
    expect(slice).not.toHaveBeenCalled();
  });

  it('reports an incomplete MP4 as a decode error', async () => {
    const ftyp = new Uint8Array(fixture.subarray(0, fixture.readUInt32BE(0)));
    await expect(probe(new File([ftyp], 'broken.mp4'))).rejects.toMatchObject({ code: 'DECODE_FAILED' });
  });
});
