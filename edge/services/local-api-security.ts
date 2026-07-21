export function assertSecureLocalApiBinding(
  host: string,
  tlsConfigured: boolean,
): void {
  const normalized = host.trim().toLowerCase();
  const loopback =
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === 'localhost';
  if (!tlsConfigured && !loopback) {
    throw new Error(
      'The edge API may bind beyond loopback only when TLS is configured.',
    );
  }
}
