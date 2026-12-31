import {createHash} from 'node:crypto';
import type {CameraCalibration} from './calibration.js';
import type {EdgeCamera} from '../types.js';
import {OnvifClient} from './onvif.js';
import {CameraBindingError} from './camera-errors.js';
import type {SecretStore} from './secret-store.js';

interface CameraSecret {
  readonly endpoint?: string;
  readonly stream_uri?: string;
  readonly username?: string;
  readonly password?: string;
}

const MAX_FINGERPRINT_CACHE = 256;
const fingerprintCache = new Map<string, string>();

export function sourceFingerprint(camera: EdgeCamera): string {
  const key = JSON.stringify([
    camera.homeId, camera.id, camera.sourceKind, camera.secretRef, camera.profileToken ?? '',
  ]);
  const cached = fingerprintCache.get(key);
  if (cached !== undefined) return cached;
  const digest = createHash('sha256').update(key).digest('hex');
  if (fingerprintCache.size >= MAX_FINGERPRINT_CACHE) {
    const oldest = fingerprintCache.keys().next().value;
    if (oldest !== undefined) fingerprintCache.delete(oldest);
  }
  fingerprintCache.set(key, digest);
  return digest;
}

export function currentCalibration(
  camera: EdgeCamera,
  fit: CameraCalibration | undefined,
): fit is CameraCalibration {
  return paired(camera) && camera.calibrated && Boolean(camera.calibrationId) &&
    fit !== undefined && fit.calibrationId === camera.calibrationId &&
    fit.sourceFingerprint === sourceFingerprint(camera) &&
    Number.isFinite(fit.reprojectionErrorPixels) && fit.reprojectionErrorPixels >= 0 &&
    fit.reprojectionErrorPixels <= 3;
}

export function paired(camera: EdgeCamera): boolean {
  return camera.secretRef.length > 0 && !camera.secretRef.startsWith('unpaired-');
}

function parseCameraSecret(camera: EdgeCamera, text: string): CameraSecret | undefined {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object') return;
  const username = 'username' in value && typeof value.username === 'string' ? value.username : undefined;
  const password = 'password' in value && typeof value.password === 'string' ? value.password : undefined;
  if (camera.sourceKind === 'rtsp' && 'stream_uri' in value &&
      typeof value.stream_uri === 'string' && ['rtsp:', 'rtsps:'].includes(new URL(value.stream_uri).protocol)) {
    return {stream_uri: value.stream_uri, ...(username ? {username} : {}),
      ...(password !== undefined ? {password} : {})};
  }
  if (camera.sourceKind === 'onvif' && 'endpoint' in value && typeof value.endpoint === 'string' &&
      ['http:', 'https:'].includes(new URL(value.endpoint).protocol) &&
      username && password !== undefined && camera.profileToken) {
    return {endpoint: value.endpoint, username, password};
  }
  return undefined;
}

/** Check the exact source generation in the catalog transaction without contacting a camera. */
export function cameraCredentialsAvailable(camera: EdgeCamera, secrets: SecretStore): boolean {
  try {
    return paired(camera) && Boolean(parseCameraSecret(camera, secrets.readForActivation(camera.secretRef)));
  } catch {
    return false;
  }
}

/** A local source binding attests credentials, independently of current network reachability. */
export async function cameraSecret(camera: EdgeCamera, secrets: SecretStore): Promise<CameraSecret> {
  if (!paired(camera)) throw new CameraBindingError('Pair the camera source locally before calibration.');
  try {
    const secret = parseCameraSecret(camera, await secrets.get(camera.secretRef));
    if (secret) return secret;
  } catch {
    // File paths, query strings and encrypted credential details are private to this edge.
  }
  throw new CameraBindingError('Camera credentials are unavailable. Pair the camera source locally.');
}

export async function cameraStreamUri(
  camera: EdgeCamera,
  secrets: SecretStore,
  signal: AbortSignal,
): Promise<string> {
  const secret = await cameraSecret(camera, secrets);
  signal.throwIfAborted();
  let address = secret.stream_uri;
  if (secret.endpoint && secret.username && secret.password !== undefined) {
    const client = new OnvifClient(secret.endpoint, {
      username: secret.username,
      password: secret.password,
    });
    const profiles = await client.profiles(signal);
    const profile = profiles.find((value) => value.token === camera.profileToken);
    if (!profile) throw new Error('Configured ONVIF profile is no longer available.');
    address = await client.streamUri(profile.mediaEndpoint, profile.token, profile.profile, signal);
  }
  if (!address) throw new Error('No camera stream is configured.');
  const url = new URL(address);
  if (secret.username && !url.username) url.username = secret.username;
  if (secret.password && !url.password) url.password = secret.password;
  return url.toString();
}
