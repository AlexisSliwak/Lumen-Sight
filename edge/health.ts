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

export async function probeEdge(env: NodeJS.ProcessEnv): Promise<void> {
  const host = env.LUMEN_EDGE_HOST ?? '127.0.0.1';
  const port = Number(env.LUMEN_EDGE_PORT ?? 7341);
  const cert = env.LUMEN_EDGE_TLS_CERT_PATH;
  assertSecureLocalApiBinding(host, Boolean(cert));
  const options = {
    hostname: probeHost(host), port, path: '/health/live', agent: false,
    signal: AbortSignal.timeout(2200),
  } as const;
  const ca = cert ? await readFile(cert) : undefined;
  const leaf = ca ? new X509Certificate(ca) : undefined;
  await new Promise<void>((resolve, reject) => {
    // A wildcard listener can present a LAN name on loopback. Authenticate
    // the actual configured leaf certificate without weakening process TLS.
    const request = leaf ? getSecure({...options, ca, allowPartialTrustChain: true,
      checkServerIdentity: (_host, peer) => peer.raw.equals(leaf.raw)
        ? undefined : new Error('Unexpected edge certificate.'),
    }) : get(options);
    request.on('error', reject);
    request.on('response', response => {
      response.resume();
      if (response.statusCode === 200) resolve();
      else reject(new Error('Edge liveness check failed.'));
    });
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await probeEdge(process.env).catch(() => { process.exitCode = 1; });
}
