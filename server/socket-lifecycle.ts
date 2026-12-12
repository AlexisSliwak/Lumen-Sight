interface ReconnectingSocket {
  readonly readyState: number;
  readonly OPEN: number;
  close(code: number, reason: string): void;
  once(event: 'close', listener: () => void): unknown;
  off(event: 'close', listener: () => void): unknown;
}

/** Rotate live connections while retaining the deadline only for their lifetime. */
export function scheduleSocketReconnect(socket: ReconnectingSocket): void {
  // Authentication/subscription can finish after a peer has disconnected.
  if (socket.readyState !== socket.OPEN) return;
  const cancel = () => clearTimeout(timer);
  const timer = setTimeout(() => {
    socket.off('close', cancel);
    if (socket.readyState === socket.OPEN) {
      socket.close(4000, 'scheduled reconnect');
    }
  }, 12 * 60_000);
  timer.unref();
  socket.once('close', cancel);
}
