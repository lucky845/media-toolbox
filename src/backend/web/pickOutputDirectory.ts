import type { OutputData, OutputDirectoryWriter } from '../types';
import { arrayBufferView } from '@/shared/byteBuffers';

let pendingWrite = Promise.resolve();

function hasName(error: unknown, name: string): boolean {
  return error instanceof DOMException && error.name === name;
}

async function writeUnique(directory: FileSystemDirectoryHandle, bytes: OutputData, name: string): Promise<string> {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  for (let suffix = 0; suffix <= 9999; suffix++) {
    const candidate = suffix === 0 ? name : `${stem}-${suffix}${extension}`;
    try {
      await directory.getFileHandle(candidate);
      continue;
    } catch (error) {
      if (hasName(error, 'TypeMismatchError')) continue;
      if (!hasName(error, 'NotFoundError')) throw error;
    }
    const handle = await directory.getFileHandle(candidate, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(bytes instanceof Blob ? bytes : arrayBufferView(bytes));
      await writable.close();
    } catch (error) {
      await writable.abort().catch(() => undefined);
      throw error;
    }
    return candidate;
  }
  throw new Error('同名文件过多，无法生成唯一文件名');
}

export async function pickWebOutputDirectory(): Promise<OutputDirectoryWriter | null> {
  const browser = window as Window & {
    showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
  };
  if (!browser.showDirectoryPicker) return null;
  let directory: FileSystemDirectoryHandle;
  try {
    directory = await browser.showDirectoryPicker({ mode: 'readwrite' });
  } catch (error) {
    if (hasName(error, 'AbortError')) return null;
    throw error;
  }
  return (bytes, name) => {
    const result = pendingWrite.then(() => writeUnique(directory, bytes, name));
    pendingWrite = result.then(() => undefined, () => undefined);
    return result;
  };
}
