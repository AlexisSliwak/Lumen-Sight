interface SocketOutput {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount: number;
  close(code: number, reason: string): void;
  send(data: string | Uint8Array, options: {binary?: boolean}): void;
}

export const MAXIMUM_SOCKET_BUFFER_BYTES = 16 * 1024 * 1024;

export function sendSocketPayload(
  socket: SocketOutput,
  data: string | Uint8Array,
  options?: {binary?: boolean},
): boolean {
  if (socket.readyState !== socket.OPEN) return false;
  const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
  if (socket.bufferedAmount + bytes > MAXIMUM_SOCKET_BUFFER_BYTES) {
    socket.close(1013, 'output backlog; reconnect and resync');
    return false;
  }
  socket.send(data, options ?? {});
  return true;
}
