import {createHash} from 'node:crypto';
import {Buffer} from 'buffer';
import type {Credentials, Platform} from '../src/platform';
import type {Json} from '../src/validation';
export function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw new Error('Promise not initialized');
  };
  let reject: (reason: unknown) => void = () => {
    throw new Error('Promise not initialized');
  };
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return {promise, resolve, reject};
}
export const flush = async () => {
  for (let n = 0; n < 30; n++) await Promise.resolve();
};
export function memoryCredentials(
  initial: Record<string, string> = {},
): Credentials & {values: Map<string, string>} {
  const values = new Map(Object.entries(initial));
  return {
    values,
    read: jest.fn(async (key) => values.get(key) ?? null),
    write: jest.fn(async (key, value) => {
      values.set(key, value);
    }),
    delete: jest.fn(async (key) => {
      values.delete(key);
    }),
  };
}
export function nativeFixture() {
  const files = new Map<string, string>();
  let counter = 0;
  let listener: ((value: unknown) => void) | undefined;
  const native: Platform = {
    invoke: jest.fn(
      async (operation: string, args: Json = {}): Promise<unknown> => {
        if (operation === 'crypto.randomBytes')
          return Buffer.alloc(Number(args.length), ++counter).toString(
            'base64',
          );
        if (operation === 'crypto.sha256')
          return createHash('sha256')
            .update(Buffer.from(String(args.input), 'base64'))
            .digest('hex');
        if (operation === 'crypto.encrypt')
          return Buffer.concat([
            Buffer.from('sealed:'),
            Buffer.from(String(args.input), 'base64'),
          ]).toString('base64');
        if (operation === 'crypto.decrypt')
          return Buffer.from(String(args.input), 'base64')
            .subarray(7)
            .toString('base64');
        if (operation === 'filesystem.mkdir') return null;
        if (operation === 'filesystem.sealedDigest') {
          const encoded = files.get(String(args.path));
          if (!encoded) return null;
          const raw = Buffer.from(encoded, 'base64');
          if (raw.toString('base64') !== encoded) throw new Error('Invalid binary encoding.');
          return createHash('sha256').update(raw).digest('hex');
        }
        if (operation === 'filesystem.read')
          return files.get(String(args.path)) ?? null;
        if (operation === 'filesystem.write') {
          files.set(String(args.path), String(args.data));
          return null;
        }
        if (operation === 'filesystem.delete') {
          files.delete(String(args.path));
          return null;
        }
        if (operation === 'filesystem.list') return [...files.keys()];
        if (operation === 'capture.capabilities')
          return {camera_available: true};
        if (operation === 'capture.requestCameraPermission') return true;
        if (operation.startsWith('capture.')) return null;
        throw new Error(`Unexpected operation ${operation}`);
      },
    ),
    subscribe: jest.fn((value) => {
      listener = value;
      return () => {
        listener = undefined;
      };
    }),
  };
  return {native, files, emit: (value: unknown) => listener?.(value)};
}
export const runtimeWire = (extra: Json = {}) => ({
  home_id: 'home',
  lifecycle: 'shadow',
  world_revision: 1,
  config_revision: 2,
  event_sequence: 3,
  edge: {online: true, state: 'online'},
  cameras: [],
  lights: [],
  occupancy: [],
  ...extra,
});
export function response(value: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(value),
  } as Response; // Minimal injected transport fixture.
}
