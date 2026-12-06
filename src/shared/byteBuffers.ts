/** DOM byte consumers require an ArrayBuffer-backed view. Preserve the view's byte range. */
export function arrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const { buffer, byteOffset, byteLength } = bytes;
  return buffer instanceof ArrayBuffer ? new Uint8Array(buffer, byteOffset, byteLength) : new Uint8Array(bytes);
}

/** Transfer an owned output buffer without sending bytes outside the result's view. */
export function transferableBuffer(bytes: Uint8Array): ArrayBuffer {
  const { buffer, byteOffset, byteLength } = bytes;
  return buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength
    ? buffer
    : new Uint8Array(bytes).buffer;
}

export function outputSize(data: Uint8Array | Blob): number {
  return data instanceof Blob ? data.size : data.length;
}
