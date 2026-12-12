jest.mock('../specs/NativeLumenPlatform', () => ({
  __esModule: true,
  default: {},
}));
import {Api, ApiError, nativeRequest, request} from '../src/api';
import {platform} from '../src/platform';
import {
  deferred,
  flush,
  memoryCredentials,
  response,
  runtimeWire,
} from './helpers';
const initial = {
  lumen_session_endpoint: 'https://control.test',
  lumen_access_token: 'old',
  lumen_refresh_token: 'refresh',
};
test('endpoint mismatch refuses stored tokens without a network call', async () => {
  const fetcher = jest.fn();
  const api = new Api(
    'https://other.test',
    memoryCredentials(initial),
    async () => 'key',
    fetcher,
  );
  expect(await api.restore()).toBe(false);
  await expect(api.homes()).rejects.toBeInstanceOf(ApiError);
  expect(fetcher).not.toHaveBeenCalled();
});
test('mutation refresh retries preserve home scope and idempotency key', async () => {
  const fetcher = jest
    .fn()
    .mockResolvedValueOnce(response({}, 401))
    .mockResolvedValueOnce(
      response({access_token: 'new', refresh_token: 'new-refresh'}),
    )
    .mockResolvedValueOnce(response({ok: true}));
  const api = new Api(
    'https://control.test/',
    memoryCredentials(initial),
    async () => 'same-key',
    fetcher,
  );
  await api.mutation('a/b', 'POST', 'lights/x/override', {mode: 'auto'});
  expect(fetcher.mock.calls[0]?.[0]).toContain('/homes/a%2Fb/');
  for (const index of [0, 2])
    expect(fetcher.mock.calls[index]?.[1].headers).toMatchObject({
      'x-lumen-home-id': 'a/b',
      'idempotency-key': 'same-key',
    });
  expect(fetcher.mock.calls[2]?.[1].headers.authorization).toBe('Bearer new');
});
test('concurrent refresh shares one rotation', async () => {
  const pending = deferred<Response>();
  const fetcher = jest.fn(() => pending.promise);
  const api = new Api(
    'https://control.test',
    memoryCredentials(initial),
    async () => 'key',
    fetcher,
  );
  const a = api.token(true, 'old'),
    b = api.token(true, 'old');
  await flush();
  expect(fetcher).toHaveBeenCalledTimes(1);
  pending.resolve(response({access_token: 'new', refresh_token: 'next'}));
  await expect(Promise.all([a, b])).resolves.toEqual(['new', 'new']);
});
test('failed endpoint commit never authorizes a partial token write', async () => {
  const credentials = memoryCredentials();
  credentials.write = jest.fn(async (key, value) => {
    if (key === 'lumen_refresh_token') throw new Error('storage full');
    credentials.values.set(key, value);
  });
  const api = new Api(
    'https://control.test',
    credentials,
    async () => 'key',
    jest.fn(async () =>
      response({access_token: 'access', refresh_token: 'refresh'}),
    ),
  );
  await expect(api.login(' a@b ', 'secret')).rejects.toThrow('storage full');
  expect(await api.restore()).toBe(false);
});
test('logout invalidates a pending login and clears endpoint-bound account state', async () => {
  const pending = deferred<Response>();
  const credentials = memoryCredentials(initial);
  const fetcher = jest
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(response({}));
  const api = new Api(
    'https://control.test',
    credentials,
    async () => 'key',
    fetcher,
  );
  const login = api.login('a', 'b');
  const rejected = expect(login).rejects.toThrow('cancelled');
  await api.logout();
  pending.resolve(response({access_token: 'late', refresh_token: 'late'}));
  await rejected;
  expect(credentials.values.size).toBe(0);
});

test.each([
  'lumen_session_endpoint',
  'lumen_access_token',
  'lumen_refresh_token',
  'lumen_selected_home_id',
])('logout attempts every account deletion after %s fails and can retry', async (failedKey) => {
  const credentials = memoryCredentials({...initial, lumen_selected_home_id: 'home'});
  let fail = true;
  credentials.delete = jest.fn(async (key) => {
    if (fail && key === failedKey) throw new Error('storage unavailable');
    credentials.values.delete(key);
  });
  const fetcher = jest.fn(async () => { throw new Error('offline'); });
  const api = new Api('https://control.test', credentials, async () => 'key', fetcher);
  await expect(api.logout()).rejects.toThrow('could not be fully removed');
  expect(credentials.delete).toHaveBeenCalledTimes(4);
  expect([...credentials.values.keys()]).toEqual([failedKey]);
  expect(await api.restore()).toBe(false);
  fail = false;
  await expect(api.logout()).resolves.toBe(true);
  expect(credentials.values.size).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('offline logout clears local credentials and reports only remote uncertainty', async () => {
  const credentials = memoryCredentials(initial);
  const api = new Api('https://control.test', credentials, async () => 'key',
    jest.fn(async () => { throw new Error('offline'); }));
  await expect(api.logout()).resolves.toBe(false);
  expect(credentials.values.size).toBe(0);
});

test('logout without a stored session still cleans account keys without remote calls', async () => {
  const credentials = memoryCredentials({lumen_selected_home_id: 'home'}), fetcher = jest.fn();
  const api = new Api('https://control.test', credentials, async () => 'key', fetcher);
  await expect(api.logout()).resolves.toBe(true);
  expect(credentials.values.size).toBe(0);
  expect(fetcher).not.toHaveBeenCalled();
});
test('runtime rejects another home', async () => {
  const api = new Api(
    'https://control.test',
    memoryCredentials(initial),
    async () => 'key',
    jest.fn(async () => response(runtimeWire())),
  );
  await expect(api.runtime('other')).rejects.toThrow('another property');
});
test('deadline rejects a body that ignores abort and signals native cancellation', async () => {
  jest.useFakeTimers();
  const body = deferred<string>();
  let signal: AbortSignal | null | undefined;
  const promise = request(
    'https://control.test',
    {},
    jest.fn(async (_, init) => {
      signal = init?.signal;
      return {ok: true, status: 200, text: () => body.promise} as Response;
    }),
    10,
  );
  const rejection = expect(promise).rejects.toThrow('timed out');
  await flush();
  jest.advanceTimersByTime(10);
  await rejection;
  expect(signal?.aborted).toBe(true);
  body.resolve('{}');
  jest.useRealTimers();
});
test.each([null, [], 'text'])(
  'rejects non-object response %p',
  async (value) => {
    await expect(
      request(
        'https://control.test',
        {},
        jest.fn(async () => response(value)),
      ),
    ).rejects.toThrow();
  },
);
test('production requests use the bounded native transport and base64 wire contract', async () => {
  const invoke = jest
    .spyOn(platform, 'invoke')
    .mockResolvedValue({status: 200, body: 'eyJvayI6dHJ1ZX0='});
  await expect(
    request(
      'https://control.test',
      {method: 'POST', body: '{}'},
      nativeRequest,
      25,
    ),
  ).resolves.toEqual({ok: true});
  expect(invoke).toHaveBeenCalledWith('http.request', {
    url: 'https://control.test',
    method: 'POST',
    headers: {},
    body: 'e30=',
    timeout_ms: 25,
    maximum_response_bytes: 8 * 1024 * 1024,
  });
  invoke.mockRestore();
});

test('a self-hosted HTTPS prefix is preserved across sign-in and session refresh', async () => {
  const credentials = memoryCredentials();
  const fetcher = jest.fn()
    .mockResolvedValueOnce(response({access_token:'one',refresh_token:'two'}))
    .mockResolvedValueOnce(response({access_token:'rotated',refresh_token:'fresh'}));
  const api = new Api('https://local.test:8443/my/home/', credentials, async () => 'key', fetcher);
  await api.login('person','test');
  expect(await api.token(true)).toBe('rotated');
  expect(fetcher.mock.calls.map(args => args[0])).toEqual([
    'https://local.test:8443/my/home/api/v2/auth/login',
    'https://local.test:8443/my/home/api/v2/auth/refresh',
  ]);
  expect(await new Api('https://local.test:8443/other',credentials,async () => 'key',fetcher).restore()).toBe(false);
});
test.each([
  'http://control.test','https://user:secret@control.test','https://control.test/path?token=secret',
  'https://control.test/#fragment','https://control.test/base%2Fother','https://control.test/base%5cother',
  'https://control.test\\alternate',
])('the coordinator refuses ambiguous or unsafe address %p', origin => {
  expect(() => new Api(origin,memoryCredentials(),async () => 'key')).toThrow();
});

test.each(['edge','hosted'])('safe %s remediation preserves recognized activation blockers only', source => {
  const blockers = ['edge_lease_inactive','camera_calibration_pending','edge_lease_inactive',
    'camera_credentials_unavailable','raw secret','constructor','toString','__proto__'];
  const details = source === 'edge' ? {blockers} : {details:{blockers}};
  const error = ApiError.response(409,JSON.stringify({error:{
    code:'activation_not_ready',message:'private detail',...details,
  }}));
  expect(error.status).toBe(409);
  expect(error.message).toContain('paired controller');
  expect(error.message).toContain('pending calibration');
  expect(error.message).toContain('Reconnect the camera');
  expect(error.message.split('\n')).toHaveLength(3);
  expect(error.message).not.toMatch(/private detail|raw secret|constructor|toString|__proto__/);
});

test.each([
  ['invalid_mobile_pairing','new Pair a phone code'],
  ['invalid_mobile_proof','fingerprint'],
  ['capture_expired','expired on the controller'],
  ['revision_conflict','Refresh this property'],
  ['shadow_required','Switch to Shadow'],
] as const)('projects an allowlisted remedy for %s', (code, remedy) => {
  const error = ApiError.response(409,JSON.stringify({error:{code,message:'secret'}}));
  expect(error.message).toContain(remedy);
  expect(error.message).not.toContain('secret');
});

test('an invalid invitation never refreshes the signed-in user’s credentials', async () => {
  const fetcher = jest.fn().mockResolvedValue(response({error: {code: 'invalid_invitation'}}, 401));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'key', fetcher);
  await expect(api.acceptInvitation('expired')).rejects.toThrow('new invitation');
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await api.restore()).toBe(true);
});

test('account transport validates the coordinator response before export or sign-out', async () => {
  const date = '2026-01-12T13:15:00Z';
  const overview = {
    id: 'me', created_at: date, email: 'person@example.test', households: [], review: 'individual',
    sessions: [{id: 'current', client: 'mobile', current: true, created_at: date, expires_at: date,
      refresh_hash: 'should-never-appear'}],
  };
  const credentials = memoryCredentials({...initial, lumen_preferences: 'keep'});
  const fetcher = jest.fn()
    .mockResolvedValueOnce(response(overview))
    .mockResolvedValueOnce(response({...overview, sessions: [...overview.sessions,
      {id: 'second', client: 'desktop', current: false, created_at: date, expires_at: date}]}))
    .mockResolvedValueOnce(response({id: 'me', review: 'individual', before: null, activity: []}))
    .mockResolvedValueOnce(response({...overview, review: 'another-session'}))
    .mockResolvedValueOnce(response({revoked: false}))
    .mockResolvedValueOnce(response({deleted: false}))
    .mockResolvedValueOnce(response({deleted: true}));
  const api = new Api('https://control.test', credentials, async () => 'account-key', fetcher);
  const account = await api.account();
  const archive = await api.exportAccount(account);
  expect(archive).toContain('person@example.test');
  expect(archive).not.toContain('should-never-appear');
  expect(archive).toContain('desktop');
  expect(fetcher.mock.calls[2]?.[0]).toBe('https://control.test/api/v2/auth/export');
  await expect(api.exportAccount(account)).rejects.toThrow('account changed');
  await expect(api.revokeSession('other')).rejects.toThrow('not confirmed');
  await expect(api.deleteAccount('individual', 'person', 'password', 'code')).rejects.toThrow('not confirmed');
  expect(await api.restore()).toBe(true);
  await api.deleteAccount('individual', 'person', 'password', 'code');
  await api.logout(true);
  expect(fetcher).toHaveBeenCalledTimes(7);
  expect(await api.restore()).toBe(false);
  expect(await credentials.read('lumen_preferences')).toBe('keep');
});
