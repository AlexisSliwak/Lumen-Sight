import WebSocket from 'ws';

/** Callers attach protocol/error listeners before waiting for the handshake. */
export async function waitForSocketOpen(socket: WebSocket, timeoutMilliseconds = 10_000): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return;
  if (socket.readyState !== WebSocket.CONNECTING) throw new Error('The rollout socket closed before opening.');
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('open', opened);
      socket.off('error', failed);
      socket.off('close', closed);
    };
    const opened = () => { cleanup(); resolve(); };
    const failed = (error: Error) => { cleanup(); reject(error); };
    const closed = () => failed(new Error('The rollout socket closed before opening.'));
    const timer = setTimeout(() => failed(new Error('Timed out connecting a rollout socket.')), timeoutMilliseconds);
    socket.once('open', opened);
    socket.once('error', failed);
    socket.once('close', closed);
  });
}

export async function closeSocket(socket: WebSocket, reason: string, timeoutMilliseconds = 1_000): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      socket.off('close', done);
      resolve();
    };
    const timer = setTimeout(() => { socket.terminate(); done(); }, timeoutMilliseconds);
    socket.once('close', done);
    socket.close(1000, reason);
  });
}
