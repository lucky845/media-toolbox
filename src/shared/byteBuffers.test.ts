import { describe, expect, it } from 'vitest';
import { arrayBufferView, transferableBuffer } from './byteBuffers';

describe('output byte buffers', () => {
  it('passes a subview to Blob without copying or including adjacent bytes', async () => {
    const source = new Uint8Array([0, 1, 2, 3]);
    const view = arrayBufferView(source.subarray(1, 3));
    expect(view.buffer).toBe(source.buffer);
    expect(view.byteOffset).toBe(1);
    const blob = new Blob([view]);
    source.fill(255);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
  });

  it('transfers a full owned buffer directly', () => {
    const bytes = new Uint8Array([1, 2]);
    const output = transferableBuffer(bytes);
    expect(output).toBe(bytes.buffer);
    const received = structuredClone(output, { transfer: [output] });
    expect(new Uint8Array(received)).toEqual(new Uint8Array([1, 2]));
    expect(bytes.byteLength).toBe(0);
  });

  it('transfers only the requested range without detaching the original partial buffer', () => {
    const bytes = new Uint8Array([0, 1, 2, 3]);
    const output = transferableBuffer(bytes.subarray(1, 3));
    const received = structuredClone(output, { transfer: [output] });
    expect(new Uint8Array(received)).toEqual(new Uint8Array([1, 2]));
    expect(bytes).toEqual(new Uint8Array([0, 1, 2, 3]));
  });

  it('copies shared bytes into an ordinary buffer for DOM consumers and Worker transfers', () => {
    const shared = new Uint8Array(new SharedArrayBuffer(4));
    shared.set([0, 1, 2, 3]);
    const bytes = shared.subarray(1, 3);
    const view = arrayBufferView(bytes);
    expect(view.buffer).toBeInstanceOf(ArrayBuffer);
    const output = transferableBuffer(bytes);
    shared.fill(255);
    expect(view).toEqual(new Uint8Array([1, 2]));
    expect(structuredClone(output, { transfer: [output] })).toEqual(new Uint8Array([1, 2]).buffer);
  });
});
