jest.mock('../specs/NativeLumenPlatform', () => ({
  __esModule: true,
  default: {},
}));
// Metro resolves the npm buffer package. Use Node's independent codec only for fixtures.
jest.mock('buffer', () => jest.requireActual('buffer/index.js'));
const {Buffer} = jest.requireActual<typeof import('node:buffer')>('node:buffer');
import {createHash} from 'node:crypto';
import {pair, edgeKeys, forgetPairing, phoneFingerprint} from '../src/pairing';
import {hash} from '../src/platform';
import {Mapping} from '../src/mapping';
import {nativeFixture, memoryCredentials, response, deferred, flush} from './helpers';
async function setup() {
  const f = nativeFixture();
  const original = f.native.invoke;
  f.native.invoke = jest.fn(async (op, args) => {
    if (op === 'crypto.generateEd25519')
      return {
        private_key: Buffer.alloc(32, 1).toString('base64'),
        public_key: Buffer.alloc(32, 2).toString('base64'),
      };
    if (op === 'crypto.signEd25519')
      return Buffer.alloc(64, 3).toString('base64');
    return original(op, args);
  });
  const fingerprint = await hash(f.native, Buffer.alloc(32, 4));
  const challenge = {
    pairing_id: 'pair',
    challenge: Buffer.alloc(32, 5).toString('base64url'),
    edge_public_key: Buffer.alloc(32, 4).toString('base64url'),
    edge_fingerprint: fingerprint,
    expires_at: new Date(Date.now() + 60000).toISOString(),
  };
  const credentials = memoryCredentials();
  const fetcher = jest
    .fn()
    .mockResolvedValueOnce(response(challenge))
    .mockResolvedValueOnce(
      response({
        endpoint: 'https://edge.test',
        edge_fingerprint: fingerprint,
        access_token: 'edge-token',
      }),
    );
  return {...f, credentials, fetcher, challenge, fingerprint};
}
test('forget removes only this property and coordinator, retaining the device identity and other keys', async () => {
  const f = await setup();
  const target = await edgeKeys(f.native, 'home', 'https://one.test');
  const neighbours = [await edgeKeys(f.native, 'home'), await edgeKeys(f.native, 'other', 'https://one.test')];
  await f.credentials.write('lumen_mobile_ed25519_private_seed_v1', 'device');
  for (const keys of neighbours) for (const key of Object.values(keys)) await f.credentials.write(key, 'keep');
  const retained = new Map(f.credentials.values);
  for (const key of Object.values(target)) await f.credentials.write(key, 'forget');
  const remove = (current = true) => forgetPairing(f.native, f.credentials, 'home', () => current, 'https://one.test');
  await expect(remove(false)).rejects.toThrow(/cancelled/);
  expect(f.credentials.delete).not.toHaveBeenCalled();
  await remove();
  expect(f.credentials.values).toEqual(retained);
  await remove();
  expect(f.credentials.values).toEqual(retained);
});

test('the phone fingerprint matches the controller’s digest of the encoded public key', async () => {
  const f = await setup();
  expect(await phoneFingerprint(f.native, f.credentials)).toBeNull();
  const encoded = Buffer.alloc(32, 255).toString('base64url');
  const key = 'lumen_mobile_ed25519_public_v1';
  await f.credentials.write(key, encoded);
  const fingerprint = createHash('sha256').update(encoded, 'utf8').digest('hex');
  expect(await phoneFingerprint(f.native, f.credentials)).toBe(fingerprint);
  expect(f.credentials.read).not.toHaveBeenCalledWith('lumen_mobile_ed25519_private_seed_v1');
  await f.credentials.write(key, 'malformed');
  await expect(phoneFingerprint(f.native, f.credentials)).rejects.toThrow(/identity/i);
});

test.each(['endpoint', 'token', 'expiry'] as const)('forget can retry incomplete removal of %s', async failed => {
  const f = await setup();
  const keys = await edgeKeys(f.native, 'home');
  for (const key of Object.values(keys)) await f.credentials.write(key, 'remove');
  let blocked = true;
  f.credentials.delete = jest.fn(async key => {
    if (blocked && key === keys[failed]) throw new Error('private storage message');
    f.credentials.values.delete(key);
  });
  const remove = () => forgetPairing(f.native, f.credentials, 'home', () => true);
  await expect(remove()).rejects.toThrow(/retry/i);
  expect([...f.credentials.values.keys()]).toEqual([keys[failed]]);
  blocked = false;
  await remove();
  expect(f.credentials.values.size).toBe(0);
});

test('re-pairing cannot mix a previous endpoint with the replacement token', async () => {
  const f = await setup();
  const keys = await edgeKeys(f.native, 'home');
  await f.credentials.write(keys.endpoint, 'https://previous.test');
  await f.credentials.write(keys.token, 'previous-token');
  const captured = deferred<void>(), release = deferred<void>();
  const read = f.credentials.read;
  let pause = true;
  f.credentials.read = async (key) => {
    const value = await read(key);
    if (key === keys.endpoint && pause) {
      pause = false;
      captured.resolve();
      await release.promise;
    }
    return value;
  };
  const mapping = new Mapping(f.native, f.credentials, jest.fn(), f.fetcher);
  const access = mapping.access('home');
  await captured.promise;
  const repairing = pair(f.native, f.credentials, 'home', 'https://edge.test',
    '2345-6789', async () => true, () => true, f.fetcher);
  await flush();
  release.resolve();
  expect(await access).toEqual({origin: 'https://previous.test', token: 'previous-token'});
  await repairing;
  expect(await mapping.access('home')).toEqual({origin: 'https://edge.test', token: 'edge-token'});
});
test.each(['success', 'write failure', 'cancelled'] as const)(
  'background access waits for pairing commit or cleanup: %s', async (outcome) => {
    const f = await setup();
    const keys = await edgeKeys(f.native, 'home');
    const otherKeys = await edgeKeys(f.native, 'other');
    await f.credentials.write(keys.endpoint, 'https://previous.test');
    await f.credentials.write(keys.token, 'previous-token');
    await f.credentials.write(otherKeys.endpoint, 'https://other.test');
    await f.credentials.write(otherKeys.token, 'other-token');
    const entered = deferred<void>(), release = deferred<void>();
    const write = f.credentials.write;
    let current = true;
    f.credentials.write = async (key, value) => {
      await write(key, value);
      if (key === keys.token) {
        entered.resolve();
        await release.promise;
        if (outcome === 'write failure') throw new Error('storage failed');
        if (outcome === 'cancelled') current = false;
      }
    };
    const repairing = pair(f.native, f.credentials, 'home', 'https://edge.test',
      '2345-6789', async () => true, () => current, f.fetcher);
    // Attach rejection handling before allowing the injected failure to run.
    const result = repairing.then(() => null, (error: unknown) => error);
    await entered.promise;
    const mapping = new Mapping(f.native, f.credentials, jest.fn(), f.fetcher);
    let settled = false;
    const access = mapping.access('home').then(
      (value) => { settled = true; return value; },
      (error: unknown) => { settled = true; return error; },
    );
    await flush();
    expect(settled).toBe(false);
    release.resolve();
    if (outcome === 'success') {
      expect(await result).toBeNull();
      expect(await access).toEqual({origin: 'https://edge.test', token: 'edge-token'});
    } else {
      expect(await result).toBeInstanceOf(Error);
      expect(await access).toBeInstanceOf(Error);
      expect(await f.credentials.read(keys.endpoint)).toBeNull();
      expect(await f.credentials.read(keys.token)).toBeNull();
    }
    expect(await mapping.access('other')).toEqual({origin: 'https://other.test', token: 'other-token'});
  },
);
test('confirmation precedes claim and persists scoped endpoint last', async () => {
  const f = await setup();
  const confirm = jest.fn(async () => {
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    return true;
  });
  await pair(
    f.native,
    f.credentials,
    'home',
    'https://edge.test/',
    '2345-6789',
    confirm,
    () => true,
    f.fetcher,
  );
  const keys = await edgeKeys(f.native, 'home');
  expect(await f.credentials.read(keys.token)).toBe('edge-token');
  expect(await f.credentials.read(keys.endpoint)).toBe('https://edge.test');
  expect(confirm).toHaveBeenCalledWith(f.fingerprint);
  expect(f.native.invoke).toHaveBeenCalledWith(
    'crypto.signEd25519',
    expect.objectContaining({
      input: Buffer.from(
        `lumensight-mobile-pair-v2\0pair\0home\0${f.challenge.challenge}`,
      ).toString('base64'),
    }),
  );
});
test('declined fingerprint leaves code unclaimed and no edge token', async () => {
  const f = await setup();
  await expect(
    pair(
      f.native,
      f.credentials,
      'home',
      'https://edge.test',
      '2345-6789',
      async () => false,
      () => true,
      f.fetcher,
    ),
  ).rejects.toThrow('cancelled');
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  expect(
    await f.credentials.read((await edgeKeys(f.native, 'home')).token),
  ).toBeNull();
});
test('rejects tampered public identity before confirmation', async () => {
  const f = await setup();
  f.fetcher
    .mockReset()
    .mockResolvedValue(
      response({...f.challenge, edge_fingerprint: '0'.repeat(64)}),
    );
  const confirm = jest.fn();
  await expect(
    pair(
      f.native,
      f.credentials,
      'home',
      'https://edge.test',
      '2345-6789',
      confirm,
      () => true,
      f.fetcher,
    ),
  ).rejects.toThrow('challenge');
  expect(confirm).not.toHaveBeenCalled();
});
test('rejects substituted claim endpoint', async () => {
  const f = await setup();
  f.fetcher
    .mockReset()
    .mockResolvedValueOnce(response(f.challenge))
    .mockResolvedValueOnce(
      response({
        endpoint: 'https://evil.test',
        edge_fingerprint: f.fingerprint,
        access_token: 'token',
      }),
    );
  await expect(
    pair(
      f.native,
      f.credentials,
      'home',
      'https://edge.test',
      '2345-6789',
      async () => true,
      () => true,
      f.fetcher,
    ),
  ).rejects.toThrow('identity');
  expect(
    await f.credentials.read((await edgeKeys(f.native, 'home')).token),
  ).toBeNull();
});
test('expired confirmation cannot claim', async () => {
  const f = await setup();
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now);
  await expect(
    pair(
      f.native,
      f.credentials,
      'home',
      'https://edge.test',
      '2345-6789',
      async () => {
        jest.spyOn(Date, 'now').mockReturnValue(now + 120000);
        return true;
      },
      () => true,
      f.fetcher,
    ),
  ).rejects.toThrow('expired');
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  jest.restoreAllMocks();
});
test.each(['token', 'endpoint'] as const)('cancelled %s storage clears endpoint and token together', async (phase) => {
  const f = await setup();
  let current = true;
  const write = f.credentials.write;
  const keys = await edgeKeys(f.native, 'home');
  f.credentials.write = async (key, value) => {
    await write(key, value);
    if (key === keys[phase]) current = false;
  };
  await expect(
    pair(
      f.native,
      f.credentials,
      'home',
      'https://edge.test',
      '2345-6789',
      async () => true,
      () => current,
      f.fetcher,
    ),
  ).rejects.toThrow('cancelled');
  expect(await f.credentials.read(keys.token)).toBeNull();
  expect(await f.credentials.read(keys.endpoint)).toBeNull();
});
test('invalid HTTPS origin makes no requests', async () => {
  const f = await setup();
  await expect(
    pair(
      f.native,
      f.credentials,
      'home',
      'http://edge.test',
      '2345-6789',
      async () => true,
      () => true,
      f.fetcher,
    ),
  ).rejects.toThrow('HTTPS');
  expect(f.fetcher).not.toHaveBeenCalled();
});
test('home change during native signing cannot consume the pairing code', async () => {
  const f = await setup(),
    original = f.native.invoke;
  let current = true;
  f.native.invoke = async (op, args) => {
    const result = await original(op, args);
    if (op === 'crypto.signEd25519') current = false;
    return result;
  };
  await expect(
    pair(
      f.native,
      f.credentials,
      'home',
      'https://edge.test',
      '2345-6789',
      async () => true,
      () => current,
      f.fetcher,
    ),
  ).rejects.toThrow('cancelled');
  expect(f.fetcher).toHaveBeenCalledTimes(1);
});

test.each(['private_seed', 'public'])(
  'recovers interrupted identity creation with only %s committed',
  async (part) => {
    const f = await setup();
    await f.credentials.write(`lumen_mobile_ed25519_${part}_v1`,
      Buffer.alloc(32, 9).toString('base64url'));
    await pair(f.native, f.credentials, 'home', 'https://edge.test',
      '2345-6789', async () => true, () => true, f.fetcher);
    expect(f.native.invoke).toHaveBeenCalledWith('crypto.generateEd25519');
    expect(await f.credentials.read('lumen_mobile_ed25519_private_seed_v1'))
      .toBe(Buffer.alloc(32, 1).toString('base64url'));
    expect(await f.credentials.read('lumen_mobile_ed25519_public_v1'))
      .toBe(Buffer.alloc(32, 2).toString('base64url'));
    expect(await f.credentials.read((await edgeKeys(f.native, 'home')).token))
      .toBe('edge-token');
  },
);

test('reuses a complete durable identity without generating a replacement', async () => {
  const f = await setup();
  await f.credentials.write('lumen_mobile_ed25519_private_seed_v1',
    Buffer.alloc(32, 7).toString('base64url'));
  await f.credentials.write('lumen_mobile_ed25519_public_v1',
    Buffer.alloc(32, 8).toString('base64url'));
  await pair(f.native, f.credentials, 'home', 'https://edge.test',
    '2345-6789', async () => true, () => true, f.fetcher);
  expect(f.native.invoke).not.toHaveBeenCalledWith('crypto.generateEd25519');
  expect(f.native.invoke).toHaveBeenCalledWith('crypto.signEd25519',
    expect.objectContaining({private_key: Buffer.alloc(32, 7).toString('base64')}));
});

test('failed identity recovery clears partial identity and preserves existing edge pairing', async () => {
  const f = await setup();
  const keys = await edgeKeys(f.native, 'home');
  await f.credentials.write(keys.endpoint, 'https://existing.test');
  await f.credentials.write(keys.token, 'existing-token');
  await f.credentials.write('lumen_mobile_ed25519_private_seed_v1',
    Buffer.alloc(32, 9).toString('base64url'));
  const write = f.credentials.write;
  f.credentials.write = async (key, value) => {
    if (key === 'lumen_mobile_ed25519_public_v1') throw new Error('storage failed');
    await write(key, value);
  };
  await expect(pair(f.native, f.credentials, 'home', 'https://edge.test',
    '2345-6789', async () => true, () => true, f.fetcher)).rejects.toThrow('storage failed');
  expect(f.fetcher).not.toHaveBeenCalled();
  expect(await f.credentials.read('lumen_mobile_ed25519_private_seed_v1')).toBeNull();
  expect(await f.credentials.read('lumen_mobile_ed25519_public_v1')).toBeNull();
  expect(await f.credentials.read(keys.endpoint)).toBe('https://existing.test');
  expect(await f.credentials.read(keys.token)).toBe('existing-token');
});

test('the mobile codec preserves URL alphabet keys and signatures across the native bridge', async () => {
  const f = await setup(), invoke = f.native.invoke;
  const key = Buffer.from(Array.from({length: 32}, (_, index) => index % 2 ? 255 : 251));
  const signature = Buffer.concat([key, key]);
  const expectedKey = key.toString('base64url');
  const expectedSignature = signature.toString('base64url');
  expect(expectedKey).toMatch(/-/);
  expect(expectedKey).toMatch(/_/);
  f.native.invoke = async (operation, args) => {
    if (operation === 'crypto.generateEd25519')
      return {private_key: key.toString('base64'), public_key: key.toString('base64')};
    if (operation === 'crypto.signEd25519') {
      expect(args?.private_key).toBe(key.toString('base64'));
      return signature.toString('base64');
    }
    return invoke(operation, args);
  };
  await pair(f.native, f.credentials, 'home', 'https://edge.test',
    '2345-6789', async () => true, () => true, f.fetcher);
  expect(JSON.parse(f.fetcher.mock.calls[1]?.[1].body)).toMatchObject({
    device_public_key: expectedKey,
    signature: expectedSignature,
  });
  expect(await f.credentials.read('lumen_mobile_ed25519_private_seed_v1')).toBe(expectedKey);
});

test.each([
  'A'.repeat(42) + 'B', 'A'.repeat(42) + '=', 'A'.repeat(44),
  '/'.repeat(42) + '8', '+'.repeat(42) + '8', ' '.repeat(42) + 'A',
])('rejects a noncanonical stored pairing identity before sending a challenge', async (invalid) => {
  const f = await setup();
  await f.credentials.write('lumen_mobile_ed25519_private_seed_v1', invalid);
  await f.credentials.write('lumen_mobile_ed25519_public_v1', Buffer.alloc(32).toString('base64url'));
  await expect(pair(f.native, f.credentials, 'home', 'https://edge.test',
    '2345-6789', async () => true, () => true, f.fetcher)).rejects.toThrow('Invalid pairing identity');
  expect(f.fetcher).not.toHaveBeenCalled();
});

test('phone grant expiry survives restart without trying the expired token', async () => {
  jest.useFakeTimers();
  try {
    const f = await setup();
    const expires = new Date(Date.now() + 100).toISOString();
    const fetcher = jest.fn().mockResolvedValueOnce(response(f.challenge))
      .mockResolvedValueOnce(response({endpoint:'https://edge.test',edge_fingerprint:f.fingerprint,
        access_token:'fresh-token',expires_at:expires}));
    await pair(f.native,f.credentials,'home','https://edge.test','2345-6789',async () => true,
      () => true,fetcher,'https://owner.test');
    const keys = await edgeKeys(f.native,'home','https://owner.test');
    expect(await f.credentials.read(keys.expiry)).toBe(expires);
    const reconnect = () => new Mapping(f.native,f.credentials,jest.fn(),fetcher,'https://owner.test');
    expect(await reconnect().access('home')).toEqual({origin:'https://edge.test',token:'fresh-token'});
    jest.advanceTimersByTime(100);
    await expect(reconnect().access('home')).rejects.toThrow('pairing expired');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await f.credentials.read(keys.expiry)).toBe(expires);
  } finally {
    jest.useRealTimers();
  }
});
