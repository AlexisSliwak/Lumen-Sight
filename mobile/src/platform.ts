import {Buffer} from 'buffer';
import Native from '../specs/NativeLumenPlatform';
import {object, string, type Json} from './validation';
export interface Platform {
  invoke(operation: string, args?: Json): Promise<unknown>;
  subscribe(listener: (value: unknown) => void): () => void;
}
export const platform: Platform = {
  async invoke(operation, args = {}) {
    return JSON.parse(
      await Native.invoke(operation, JSON.stringify(args)),
    ) as unknown;
  },
  subscribe(listener) {
    const sub = Native.onCaptureEvent((value) => {
      const event = object(JSON.parse(value) as unknown);
      try {
        listener(event);
      } finally {
        if (event.type === 'frame' && typeof event.capture_id === 'string' &&
            typeof event.frame_id === 'string') {
          // Receipt releases the native delivery slot; durable edge acceptance
          // remains the separate prerequisite for deleting encrypted frames.
          void platform.invoke('capture.acknowledgeFrame', {
            capture_id: event.capture_id, frame_id: event.frame_id,
          }).catch(() => listener({
            type: 'status', state: 'error', capture_id: event.capture_id,
            detail: 'Native frame delivery could not be acknowledged. Start a new pass.',
          }));
        }
      }
    });
    return () => sub.remove();
  },
};
export const encode = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString('base64');
const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
export const checkedBase64 = (value: unknown): string => {
  if (typeof value !== 'string' || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value))
    throw new Error('Invalid binary encoding.');
  const padding = value.indexOf('=');
  if (padding !== -1) {
    const count = value.length - padding;
    // Canonical Base64 zeroes the unused bits in its final sextet.
    if (count > 2 || (count === 2 && value[padding + 1] !== '=') ||
        (base64Alphabet.indexOf(value.charAt(padding - 1)) & (count === 2 ? 15 : 3)) !== 0)
      throw new Error('Invalid binary encoding.');
  }
  return value;
};
export function decodeWithEncoding(value: unknown): {encoded: string; bytes: Uint8Array} {
  const encoded = checkedBase64(value);
  const bytes = Buffer.from(encoded, 'base64');
  return {
    encoded,
    bytes: bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? new Uint8Array(bytes.buffer)
      : Uint8Array.from(bytes),
  };
}
export const decode = (value: unknown): Uint8Array => {
  return decodeWithEncoding(value).bytes;
};
export const utf8 = (text: string): Uint8Array => Buffer.from(text, 'utf8');
export interface Credentials {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}
export function credentialsFor(native: Platform): Credentials {
  return {
    async read(key) {
      const value = await native.invoke('credentials.read', {key});
      return value === null ? null : string(value);
    },
    async write(key, value) {
      await native.invoke('credentials.write', {key, value});
    },
    async delete(key) {
      await native.invoke('credentials.delete', {key});
    },
  };
}
export async function randomId(native: Platform): Promise<string> {
  const bytes = decode(await native.invoke('crypto.randomBytes', {length: 16}));
  if (bytes.length !== 16) throw new Error('Invalid random identity.');
  return Buffer.from(bytes).toString('hex');
}
export async function hash(
  native: Platform,
  bytes: Uint8Array,
): Promise<string> {
  return hashEncoded(native, encode(bytes));
}
// Input is the canonical Base64 already sent to or checked at the native boundary.
export async function hashEncoded(native: Platform, input: string): Promise<string> {
  const value = string(await native.invoke('crypto.sha256', {input}));
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid SHA-256 digest.');
  return value;
}
