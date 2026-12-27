import {X509Certificate} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {get} from 'node:http';
import {get as getSecure} from 'node:https';
import {pathToFileURL} from 'node:url';
import {assertSecureLocalApiBinding} from './services/local-api-security.js';

export function probeHost(bind: string): string {
  switch (bind) {
    case '0.0.0.0': return '127.0.0.1';
    case '::': return '::1';
    default: return bind;
  }
}

async function edgeLivenessFailure(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const host = env.LUMEN_EDGE_HOST ?? '127.0.0.1';
  const port = Number(env.LUMEN_EDGE_PORT ?? 7341);
  const cert = env.LUMEN_EDGE_TLS_CERT_PATH;
  if (!host.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
    return 'Edge liveness check needs a valid host and port. Check LUMEN_EDGE_HOST and LUMEN_EDGE_PORT.';
  }
  try {
    assertSecureLocalApiBinding(host, Boolean(cert));
  } catch {
    return 'Edge liveness check requires TLS outside loopback. Configure a certificate and key or use loopback.';
  }
  const signal = AbortSignal.timeout(2200);
  const timeout = 'Edge liveness check timed out. Check controller load and retry.';
  let ca: Buffer | undefined;
  let leaf: X509Certificate | undefined;
  if (cert) {
    try {
      ca = await readFile(cert, {signal});
      leaf = new X509Certificate(ca);
    } catch {
      if (signal.aborted) return timeout;
      return 'Edge liveness check could not load the TLS certificate. Check the certificate mount, permissions and format.';
    }
  }
  const options = {
    hostname: probeHost(host), port, path: '/health/live', agent: false, signal,
  } as const;
  let negotiatingTls = false;
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      // A wildcard listener can present a LAN name on loopback. Authenticate
      // the actual configured leaf certificate without weakening process TLS.
      const request = leaf ? getSecure({...options, ca, allowPartialTrustChain: true,
        checkServerIdentity: (_host, peer) => peer.raw.equals(leaf.raw)
          ? undefined : new Error('Unexpected edge certificate.'),
      }) : get(options);
      if (leaf) request.once('socket', socket => {
        socket.once('connect', () => { negotiatingTls = true; });
        socket.once('secureConnect', () => { negotiatingTls = false; });
      });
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
    if (status !== 200) {
      return `Edge liveness check returned HTTP ${status ?? 'unknown'}. Check the controller logs.`;
    }
  } catch {
    if (signal.aborted) return timeout;
    if (negotiatingTls) {
      return 'Edge liveness check failed during TLS negotiation. Check that the controller presents the configured, valid certificate.';
    }
    return 'Edge liveness check could not connect. Check that the controller is running on the configured host and port.';
  }
  return undefined;
}

export async function probeEdge(env: NodeJS.ProcessEnv): Promise<void> {
  const failure = await edgeLivenessFailure(env);
  if (failure) throw new Error(failure);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const failure = await edgeLivenessFailure(process.env);
  if (failure) {
    process.stderr.write(`${failure}\n`);
    process.exitCode = 1;
  }
}
