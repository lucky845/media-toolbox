import { describe, expect, it } from 'vitest';
import { buildParams, defaultForm, describeParams, formatDuration } from './videoForm';

describe('video form defaults', () => {
  it('defaults to MP4 at 2 Mbps, original size, source fps, audio kept', () => {
    expect(defaultForm()).toEqual({
      container: 'mp4',
      bitrateMbps: 2,
      scalePercent: 100,
      fps: 0,
      keepAudio: true,
    });
  });
});

describe('buildParams', () => {
  it('passes through all five fields verbatim (features layer adds no defaults)', () => {
    const form = {
      container: 'webm' as const,
      bitrateMbps: 4.5,
      scalePercent: 75,
      fps: 30,
      keepAudio: false,
    };
    expect(buildParams(form)).toEqual({
      container: 'webm',
      bitrateMbps: 4.5,
      scalePercent: 75,
      fps: 30,
      keepAudio: false,
    });
  });
});

describe('describeParams', () => {
  it('describes MP4/H.264 with source fps and original size', () => {
    expect(describeParams(defaultForm())).toBe(
      'MP4/H.264 · 2 Mbps · 原始尺寸 · 源帧率 · 尝试保留音轨',
    );
  });

  it('describes WebM/VP9 with explicit fps, scale and no audio', () => {
    const form = {
      container: 'webm' as const,
      bitrateMbps: 1,
      scalePercent: 50,
      fps: 24,
      keepAudio: false,
    };
    expect(describeParams(form)).toBe('WEBM/VP9 · 1 Mbps · 50% · 24 fps · 无音轨');
  });
});

describe('formatDuration', () => {
  it('shows a dash for invalid, zero or negative input', () => {
    expect(formatDuration(0)).toBe('—');
    expect(formatDuration(-3)).toBe('—');
    expect(formatDuration(Number.NaN)).toBe('—');
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('—');
  });

  it('formats sub-minute durations with seconds only', () => {
    expect(formatDuration(5)).toBe('5 秒');
    expect(formatDuration(45.4)).toBe('45 秒');
    expect(formatDuration(59.6)).toBe('60 秒');
  });

  it('formats minute-plus durations with zero-padded seconds', () => {
    expect(formatDuration(60)).toBe('1分00秒');
    expect(formatDuration(61)).toBe('1分01秒');
    expect(formatDuration(125)).toBe('2分05秒');
    expect(formatDuration(3600)).toBe('60分00秒');
  });
});
