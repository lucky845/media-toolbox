import { arrayBufferView } from '@/shared/byteBuffers';
import type { OutputData } from '../types';

export function downloadOutput(bytes: OutputData, name: string): 'downloaded' {
  const type = 'application/octet-stream';
  const blob = bytes instanceof Blob ? bytes.slice(0, bytes.size, type) : new Blob([arrayBufferView(bytes)], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return 'downloaded';
}
