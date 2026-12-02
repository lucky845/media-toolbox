import { describe, expect, it } from 'vitest';
import type { Capabilities, Limits } from './backend/types';
import type { CapabilitySummary } from './backend/summary';
import { appVersion, buildDiagnostics } from './diagnostics';

describe('appVersion', () => {
  it('returns a non-empty version string (build-time injected or dev fallback)', () => {
    const v = appVersion();
    expect(typeof v).toBe('string');
    expect(v.length).toBeGreaterThan(0);
  });
});

const caps: Capabilities = {
  kind: 'web',
  contractVersion: 1,
  image: {
    formats: ['jpeg', 'png', 'webp', 'avif'],
    avif: true,
    maxPixels: 20_000_000,
    parallel: 1,
    pngOptimize: true,
  },
  video: {
    available: true,
    engines: ['webcodecs'],
    decoders: ['avc1', 'vp9'],
    encoders: ['avc1', 'vp9'],
    hardwareEncoder: false,
    maxBytes: 200 * 1024 * 1024,
    maxDurationSec: 300,
  },
  pdf: { render: true, edit: true, maxPages: 100, maxDpi: 200 },
  office: { wordToPdf: 'structured', pdfToWord: 'structured' },
  cancel: { hard: true },
  fileSystem: { directoryPicker: false, savePicker: false },
  offline: { serviceWorker: true, installed: false },
  env: { userAgentMajor: '131', crossOriginIsolated: false },
};

const limits: Limits = {
  maxPixels: 20_000_000,
  maxBytes: 20 * 1024 * 1024,
  maxBatch: 20,
  maxDurationSec: 300,
  maxPages: 100,
  maxMemoryBytes: 512 * 1024 * 1024,
  maxConcurrent: 1,
  isRestricted: false,
};

const summary: CapabilitySummary = {
  label: '在线版 · 轻量模式',
  tone: '',
  formDescription: '在线版（轻量模式）',
  offlineDescription: '需要网络',
  showBrowserGuidance: true,
};

function run(overrides: Partial<Parameters<typeof buildDiagnostics>[0]> = {}) {
  return buildDiagnostics({
    version: '0.2.8',
    caps,
    limits,
    summary,
    userAgent: 'Mozilla/5.0 Test',
    location: 'https://media-toolbox.lucky845.top/#/help',
    capturedAt: '2026-12-02T18:00:00+08:00',
    ...overrides,
  });
}

describe('buildDiagnostics', () => {
  it('starts with a header carrying version, time, page and user agent', () => {
    const text = run();
    const head = text.split('\n').slice(0, 5);
    expect(head[0]).toBe('media-toolbox 诊断信息（v0.2.8）');
    expect(head[1]).toBe('采集时间: 2026-12-02T18:00:00+08:00');
    expect(head[2]).toBe('页面地址: https://media-toolbox.lucky845.top/#/help');
    expect(head[3]).toBe('用户代理: Mozilla/5.0 Test');
  });

  it('summarizes the web capability set', () => {
    const text = run();
    expect(text).toContain('形态: 在线版（轻量模式）');
    expect(text).toContain('契约版本: v1');
    expect(text).toContain('用户代理主版本: 131');
    expect(text).toContain('跨源隔离: 否');
    expect(text).toContain('图片格式: jpeg, png, webp, avif');
    expect(text).toContain('视频引擎: webcodecs');
    expect(text).toContain('视频编码器: avc1, vp9');
    expect(text).toContain('Office: Word→PDF structured, PDF→Word structured');
  });

  it('includes limits and the wasm version stamps', () => {
    const text = run();
    expect(text).toContain('限制: 图片 20 MP / 20971520 B');
    expect(text).toContain('批量: 20 个 / 视频 300s / PDF 100 页');
    expect(text).toContain('wasm 版本戳:');
    // 测试环境无版本注入，落到未分目录路径。
    expect(text).toContain('image: glue=/wasm/core_image.js wasm=/wasm/core_image_bg.wasm');
    expect(text).toContain('doc: glue=/wasm/core_doc.js wasm=/wasm/core_doc_bg.wasm');
  });

  it('degrades to an explicit unknown when capability probe failed', () => {
    const text = run({ caps: null, limits: null, summary: null });
    expect(text).toContain('形态: 未知（能力探测失败）');
    // wasm 版本戳仍然要输出，它独立于能力探测。
    expect(text).toContain('wasm 版本戳:');
    expect(text).not.toContain('限制:');
  });

  it('substitutes unknown for empty user agent and location', () => {
    const text = run({ userAgent: '', location: '' });
    expect(text).toContain('页面地址: 未知');
    expect(text).toContain('用户代理: 未知');
  });

  it('reports offline description derived from the summary, not raw flags', () => {
    const text = run({
      summary: { ...summary, offlineDescription: '已缓存，可离线使用' },
    });
    expect(text).toContain('离线能力: 已缓存，可离线使用（SW: 支持, 已装: 否）');
  });
});
