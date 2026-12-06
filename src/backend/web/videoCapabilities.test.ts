import { describe, expect, it } from 'vitest';
import { webVideoEngines } from './videoCapabilities';

describe('webVideoEngines', () => {
  it('reports WebCodecs when both encoder and decoder are present', () => {
    expect(webVideoEngines(true, true)).toEqual(['webcodecs']);
  });

  it('reports nothing when WebCodecs is unavailable', () => {
    // ffmpeg.wasm 尚未接线（docs/ARCHITECTURE.md D6），不能虚假声明为可用。
    expect(webVideoEngines(false, false)).toEqual([]);
    expect(webVideoEngines(true, false)).toEqual([]);
    expect(webVideoEngines(false, true)).toEqual([]);
  });

  it('never claims an unimplemented ffmpeg-wasm engine', () => {
    for (const engines of [
      webVideoEngines(true, true),
      webVideoEngines(true, false),
      webVideoEngines(false, true),
      webVideoEngines(false, false),
    ]) {
      expect(engines).not.toContain('ffmpeg-wasm');
      expect(engines).not.toContain('ffmpeg-sidecar');
    }
  });
});
