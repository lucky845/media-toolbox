export async function waitWithAbort<T>(work: PromiseLike<T>, signal?: AbortSignal, reason?: unknown): Promise<T> {
  if (!signal) return work;
  let onAbort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(reason ?? signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([interrupted, work]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
