import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';

type Handler = (request: IncomingMessage, response: ServerResponse, deadline: AbortSignal) => Promise<void>;

export function createWorkerServer(handle: Handler, graceMs = 5_000) {
  const deadline = new AbortController();
  const pending = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  const server = createServer((request, response) => {
    if (closing) {
      // An existing client may pipeline another request while we wind down.
      response.writeHead(503, {connection: 'close', 'cache-control': 'no-store'}).end();
      return;
    }
    const task = handle(request, response, deadline.signal);
    pending.add(task);
    void task.then(
      () => pending.delete(task),
      () => {
        pending.delete(task);
        response.destroy();
      },
    );
  });

  async function drain(): Promise<void> {
    const timer = setTimeout(() => {
      deadline.abort();
      server.closeAllConnections();
    }, graceMs);
    try {
      await new Promise<void>(resolve => server.close(() => resolve()));
      // A disconnected client can leave a native run in flight. Its buffers
      // must be cleared before releasing the shared ONNX session.
      await Promise.allSettled(pending);
    } finally {
      clearTimeout(timer);
    }
  }

  return {server, close: () => closing ??= drain()};
}
