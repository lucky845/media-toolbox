import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PdfRenderParams } from '../types';
import { PdfRenderBackend } from './pdfRenderBackend';

function renderPdf(params: Partial<PdfRenderParams>, convertToBlob: (options: ImageEncodeOptions) => Promise<Blob>) {
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(public width: number, public height: number) {}

    getContext() {
      return { drawImage: vi.fn(), fillRect: vi.fn() };
    }

    convertToBlob(options: ImageEncodeOptions) {
      return convertToBlob(options);
    }
  });
  const renderer = new PdfRenderBackend(new File([], 'sample.pdf'));
  renderer['documentPromise'] = Promise.resolve({
    numPages: 2,
    getPage: async () => ({
      getViewport: ({ scale }) => ({ width: 10 * scale, height: 10 * scale }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
      cleanup: vi.fn(),
    }),
  });
  return renderer.render({
    dpi: 72, pages: [], format: 'webp', quality: 0.8, background: '#ffffff', longImage: false, ...params,
  }, { taskId: 'test', signal: new AbortController().signal, onProgress: vi.fn() });
}

afterEach(() => vi.unstubAllGlobals());

describe('PDF image export formats', () => {
  it('names each page by its own encoding and describes the first output in the result metadata', async () => {
    const png = [137, 80, 78, 71];
    const jpeg = [255, 216, 255];
    const encode = vi.fn<(options: ImageEncodeOptions) => Promise<Blob>>()
      .mockResolvedValueOnce(new Blob([new Uint8Array(png)], { type: 'image/png' }))
      .mockResolvedValueOnce(new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }));

    const result = await renderPdf({ format: 'jpeg' }, encode);

    expect(encode).toHaveBeenCalledTimes(2);
    expect(result.outputName).toBe('page-001.png');
    expect(result.meta.outFormat).toBe('png');
    expect(result.outputs?.map(({ name }) => name)).toEqual(['page-001.png', 'page-002.jpg']);
    const blobs = result.outputs?.map(({ bytes }) => bytes);
    expect(blobs?.every((blob) => blob instanceof Blob)).toBe(true);
    const encoded = await Promise.all((blobs ?? []).map(async (blob) => new Uint8Array(await (blob as Blob).arrayBuffer())));
    expect(encoded).toEqual([new Uint8Array(png), new Uint8Array(jpeg)]);
    expect(result.bytes.length).toBe(0);
  });

  it('names a long image as PNG when the requested encoder rejects', async () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const encode = vi.fn<(options: ImageEncodeOptions) => Promise<Blob>>()
      .mockRejectedValueOnce(new Error('WebP not supported'))
      .mockResolvedValueOnce(new Blob([png], { type: 'image/png' }));

    const result = await renderPdf({ longImage: true }, encode);

    expect(encode.mock.calls).toEqual([[{ type: 'image/webp', quality: 0.8 }], [{ type: 'image/png' }]]);
    expect(result.outputName).toBe('pages-1-2-long.png');
    expect(result.meta.outFormat).toBe('png');
    expect(new Uint8Array(await result.outputBlob!.arrayBuffer())).toEqual(png);
  });
});
