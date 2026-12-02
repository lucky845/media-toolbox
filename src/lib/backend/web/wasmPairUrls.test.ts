import { afterEach, describe, expect, it, vi } from 'vitest';
import { wasmPairUrls } from './wasmPairUrls';

// 每次跑完都清掉注入的全局，避免测试间互相污染。
afterEach(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (globalThis as any).__MT_WASM_VERSIONS__;
  vi.unstubAllEnvs();
});

describe('wasmPairUrls', () => {
  it('points both glue and binary at the unversioned directory when no versions are injected', () => {
    const { glue, wasm } = wasmPairUrls('image');
    expect(glue).toBe('/wasm/core_image.js');
    expect(wasm).toBe('/wasm/core_image_bg.wasm');
  });

  it('stamps BOTH urls with the SAME version so glue and binary can never drift', () => {
    // v0.2.8 事故：glue 重新生成、wasm 仍是旧二进制 → wasm.savings_text is not a function。
    // 版本戳由构建期对两份文件一起做 sha256 生成，这里验证它们共用同一个目录。
    (globalThis as Record<string, unknown>).__MT_WASM_VERSIONS__ = {
      image: 'aaa111',
      doc: 'bbb222',
    };
    const image = wasmPairUrls('image');
    expect(image.glue).toBe('/wasm/aaa111/core_image.js');
    expect(image.wasm).toBe('/wasm/aaa111/core_image_bg.wasm');
    expect(image.glue.split('/').slice(-2)[0]).toBe(image.wasm.split('/').slice(-2)[0]);

    const doc = wasmPairUrls('doc');
    expect(doc.glue).toBe('/wasm/bbb222/core_doc.js');
    expect(doc.wasm).toBe('/wasm/bbb222/core_doc_bg.wasm');
  });

  it('respects a project-page BASE_URL without double slashes', () => {
    vi.stubEnv('BASE_URL', '/media-toolbox/');
    (globalThis as Record<string, unknown>).__MT_WASM_VERSIONS__ = { image: 'v1', doc: 'v2' };
    const { glue, wasm } = wasmPairUrls('image');
    expect(glue).toBe('/media-toolbox/wasm/v1/core_image.js');
    expect(wasm).toBe('/media-toolbox/wasm/v1/core_image_bg.wasm');
  });
});
