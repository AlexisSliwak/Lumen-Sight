import {get} from 'node:http';
import {workerListener} from './listener.js';

async function workerLivenessFailure(): Promise<string | undefined> {
  const {host, port} = workerListener();
  if (!host.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
    return 'Cloud worker liveness check needs a valid host and port. Check LUMEN_WORKER_HOST and PORT or LUMEN_WORKER_PORT.';
  }
  const hostname = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  // Leave time for Node to start and report a failure within Docker's three seconds.
  const signal = AbortSignal.timeout(2200);
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = get({hostname, port, path: '/health/live', agent: false, signal});
      request.on('error', reject);
      request.once('response', response => {
        response.destroy();
        resolve(response.statusCode);
      });
      // An HTTP 101 bypasses the response event and hands us the socket.
      request.once('upgrade', (response, socket) => {
        socket.destroy();
        resolve(response.statusCode);
      });
    });
    if (status === undefined || status < 200 || status >= 300) {
      return `Cloud worker liveness check returned HTTP ${status ?? 'unknown'}. Check the worker logs.`;
    }
  } catch {
    if (signal.aborted) return 'Cloud worker liveness check timed out. Check worker load and retry.';
    return 'Cloud worker liveness check could not connect. Check that the worker is running on the configured host and port.';
  }
  return undefined;
}

const failure = await workerLivenessFailure();
if (failure) {
  process.stderr.write(`${failure}\n`);
  process.exitCode = 1;
}
