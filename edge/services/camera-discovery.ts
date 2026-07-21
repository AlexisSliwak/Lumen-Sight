import {createHash} from 'node:crypto';
import type {DiscoveredCamera} from '../types.js';

export interface CloudCameraDiscovery {
  readonly discoveryId: string;
  readonly name: string;
  readonly manufacturer: string;
  readonly model: string;
  readonly profiles: readonly ('T' | 'S')[];
  readonly hostHint: string;
}

function fingerprint(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeLabel(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return undefined;
  }
  const normalized = decoded
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N} ._()#-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 120);
  return normalized.length > 0 ? normalized : undefined;
}

function scopeLabel(
  scopes: readonly string[],
  segment: 'name' | 'manufacturer' | 'hardware',
): string | undefined {
  const marker = `/${segment}/`;
  for (const scope of scopes) {
    const index = scope.toLowerCase().indexOf(marker);
    if (index >= 0) {
      const result = safeLabel(scope.slice(index + marker.length));
      if (result) return result;
    }
  }
  return undefined;
}

function profileCandidates(scopes: readonly string[]): readonly ('T' | 'S')[] {
  const normalized = scopes.map((scope) => scope.toLowerCase());
  const profiles: ('T' | 'S')[] = [];
  if (normalized.some((scope) => scope.includes('/profile/t'))) {
    profiles.push('T');
  }
  if (
    normalized.some(
      (scope) =>
        scope.includes('/profile/s') ||
        scope.includes('/profile/streaming'),
    )
  ) {
    profiles.push('S');
  }
  // WS-Discovery does not require a device to advertise profile conformance.
  // In that case the authenticated connection flow probes T first, then S.
  return profiles.length > 0 ? profiles : ['T', 'S'];
}

export function sanitizeCameraDiscoveries(
  cameras: readonly DiscoveredCamera[],
): CloudCameraDiscovery[] {
  const sanitized = new Map<string, CloudCameraDiscovery>();
  for (const camera of cameras.slice(0, 256)) {
    const identity =
      camera.endpointReference ||
      [...camera.xaddrs].sort().join('\n');
    if (!identity) continue;
    const digest = fingerprint(identity);
    const discovery: CloudCameraDiscovery = {
      discoveryId: `onvif-${digest.slice(0, 32)}`,
      name:
        scopeLabel(camera.scopes, 'name') ??
        `ONVIF Camera ${digest.slice(0, 8)}`,
      manufacturer:
        scopeLabel(camera.scopes, 'manufacturer') ?? 'ONVIF',
      model:
        scopeLabel(camera.scopes, 'hardware') ?? 'Network Video Transmitter',
      profiles: profileCandidates(camera.scopes),
      hostHint: `device-${digest.slice(0, 12)}`,
    };
    sanitized.set(discovery.discoveryId, discovery);
  }
  return [...sanitized.values()].sort((left, right) =>
    left.discoveryId.localeCompare(right.discoveryId),
  );
}
