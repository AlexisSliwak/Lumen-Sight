export const MAXIMUM_HTTP_RESPONSE_BYTES = 8 * 1024 * 1024;

export class TransportError extends Error {}

/** One deadline includes headers and the complete decoded response body. */
export async function fetchBoundedText(
  fetchImplementation: typeof fetch,
  url: string,
  options: RequestInit,
  timeoutMilliseconds: number,
): Promise<{response: Response; text: string}> {
  const {response, bytes} = await fetchBoundedBytes(fetchImplementation, url, options, timeoutMilliseconds);
  return {response, text: bytes.toString('utf8')};
}

export async function fetchBoundedBytes(
  fetchImplementation: typeof fetch,
  url: string,
  options: RequestInit,
  timeoutMilliseconds: number,
  limit = MAXIMUM_HTTP_RESPONSE_BYTES,
): Promise<{response: Response; bytes: Buffer}> {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timeoutError = new TransportError(options.method && options.method !== 'GET'
    ? 'The request timed out. Check the current state before submitting again.'
    : 'The request timed out. Check your connection and retry.');
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const abort = () => {
    void reader?.cancel(signal.reason).catch(() => {});
    deadline.reject(signal.reason);
  };
  signal.addEventListener('abort', abort, {once: true});
  const timer = setTimeout(() => controller.abort(timeoutError), timeoutMilliseconds);
  const read = async () => {
    // A redirect can replay secret JSON bodies even when fetch strips bearer headers.
    const response = await fetchImplementation(url, {...options, redirect: 'error', signal});
    if (signal.aborted) {
      void response.body?.cancel(signal.reason).catch(() => {});
      signal.throwIfAborted();
    }
    if (!response.body) return {response, bytes: Buffer.alloc(0)};
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > limit) {
          void reader.cancel().catch(() => {});
          throw new Error('The response is too large.');
        }
        chunks.push(chunk.value);
      }
      return {response, bytes: Buffer.concat(chunks, size)};
    } finally {
      reader.releaseLock();
    }
  };
  try {
    return await Promise.race([read(), deadline.promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
