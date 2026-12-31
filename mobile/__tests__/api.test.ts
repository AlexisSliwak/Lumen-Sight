jest.mock('../specs/NativeLumenPlatform', () => ({
  __esModule: true,
  default: {},
}));
import {Api, ApiError, nativeRequest, request, type Requester} from '../src/api';
import {platform} from '../src/platform';
import {
  deferred,
  flush,
  memoryCredentials,
  nativeFixture,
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
    .mockResolvedValueOnce(response({home_id: 'a/b', id: 'x', override_mode: 'auto'}));
  const api = new Api(
    'https://control.test/',
    memoryCredentials(initial),
    async () => 'same-key',
    fetcher,
    nativeFixture().native,
  );
  await api.mutation('a/b', 'mode', 'x', {mode: 'auto', expected_config_revision: 8});
  expect(fetcher.mock.calls[0]?.[0]).toContain('/homes/a%2Fb/lights/x/mode');
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
    method: 'PATCH', body: '{"mode":"auto","expected_config_revision":8}',
  });
  for (const index of [0, 2])
    expect(fetcher.mock.calls[index]?.[1].headers).toMatchObject({
      'x-lumen-home-id': 'a/b',
      'idempotency-key': 'same-key',
    });
  expect(fetcher.mock.calls[2]?.[1].headers.authorization).toBe('Bearer new');
});

test.each([true, false, undefined])('bodyless logout requires a positive receipt (%s)', async loggedOut => {
  const credentials = memoryCredentials(initial);
  const fetcher = jest.fn().mockResolvedValue(response({logged_out: loggedOut}));
  const api = new Api('https://control.test', credentials, async () => 'key', fetcher);
  expect(await api.logout()).toBe(loggedOut === true);
  const [url, options] = fetcher.mock.calls[0] ?? [];
  expect(url).toBe('https://control.test/api/v2/auth/logout');
  expect(options.method).toBe('POST');
  expect(options.headers.authorization).toBe('Bearer old');
  expect(options.headers).not.toHaveProperty('content-type');
  expect(options).not.toHaveProperty('body');
  expect(credentials.values.size).toBe(0);
});

test('ambiguous occupancy corrections retry the same reviewed request through an invalid receipt', async () => {
  let issued = 0;
  const receipt = {home_id: 'home', section_id: 'room/a', requested_count: 7, request_id: 'request-1', status: 'queued'};
  const fetcher = jest.fn()
    .mockRejectedValueOnce(new Error('private transport details'))
    .mockResolvedValueOnce(response({...receipt, request_id: 'other'}, 202))
    .mockResolvedValueOnce(response(receipt, 202))
    .mockResolvedValueOnce(response({...receipt, request_id: 'request-2'}, 202));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'request-' + ++issued, fetcher, nativeFixture().native);
  const correct = () => api.mutation('home', 'occupancy', 'room/a', {count: 7});
  await expect(correct()).rejects.toThrow(/confirm/);
  await expect(correct()).rejects.toThrow(/confirm/);
  await correct();
  await correct();
  expect(fetcher.mock.calls.map(([, init]) => init.headers['idempotency-key'])).toEqual(['request-1', 'request-1', 'request-1', 'request-2']);
  expect(fetcher.mock.calls[0]?.[0]).toContain('/homes/home/occupancy/room%2Fa/reconcile');
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({method: 'POST', body: '{"count":7}',
    headers: {'content-type': 'application/json', 'x-lumen-home-id': 'home'}});
});

test('retirement checks the entity and revision and retries only the identical selection', async () => {
  let issued = 0;
  const review = {expected_config_revision: 4, expected_world_revision: 2, expected_edge_id: 'writer',
    expected_entity_id: 'light.desk'};
  const receipt = {home_id: 'home', light_id: 'fixture', entity_id: 'light.desk', retired: true, config_revision: 5};
  const fetcher = jest.fn()
    .mockResolvedValueOnce(response({...receipt, entity_id: 'light.other'}))
    .mockResolvedValueOnce(response({...receipt, config_revision: 4}))
    .mockResolvedValueOnce(response(receipt))
    .mockResolvedValueOnce(response({...receipt, light_id: 'next'}));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'request-' + ++issued, fetcher, nativeFixture().native);
  const retire = (id = 'fixture') => api.mutation('home', 'retire', id, review);
  await expect(retire()).rejects.toThrow(/confirm/);
  await expect(retire()).rejects.toThrow(/confirm/);
  await expect(retire()).resolves.toEqual(receipt);
  await retire('next');
  expect(fetcher.mock.calls.map(([, init]) => init.headers['idempotency-key'])).toEqual(['request-1', 'request-1', 'request-1', 'request-2']);
  expect(fetcher.mock.calls[0]?.[0]).toMatch(/\/homes\/home\/lights\/fixture\/retire$/);
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({method:'POST', body: JSON.stringify(review)});
});

test('an unresolved write cannot leak keys across property, intent, revision or session', async () => {
  let issued = 0;
  const fetcher = jest.fn().mockRejectedValue(new Error('offline'));
  const credentials = memoryCredentials(initial);
  const api = new Api('https://control.test', credentials, async () => 'request-' + ++issued, fetcher, nativeFixture().native);
  const set = (home: string, mode: string, revision: number) =>
    api.mutation(home, 'mode', 'x', {mode, expected_config_revision: revision});
  await expect(set('a', 'auto', 1)).rejects.toThrow();
  await expect(set('a', 'auto', 1)).rejects.toThrow();
  await expect(set('a', 'forced_on', 1)).rejects.toThrow();
  await expect(set('a', 'forced_on', 2)).rejects.toThrow();
  await expect(set('b', 'forced_on', 2)).rejects.toThrow();
  await api.logout(true);
  for (const [key, value] of Object.entries(initial)) await credentials.write(key, value);
  await expect(set('b', 'forced_on', 2)).rejects.toThrow();
  expect(fetcher.mock.calls.map(([, init]) => init.headers['idempotency-key'])).toEqual(['request-1', 'request-1', 'request-2', 'request-3', 'request-4', 'request-5']);
});

test('a role change has its own retry key and late receipts cannot renew, misdirect or extend an invitation', async () => {
  const credentials = memoryCredentials(initial);
  let issued = 0;
  const fetcher = jest.fn().mockRejectedValue(new Error('offline'));
  const restart = () => new Api('https://control.test',credentials,async () => 'request-' + ++issued,fetcher,nativeFixture().native);
  const send = (role:'viewer'|'manager') => restart().invite('same/house',' User@Example.test ',role);
  const offer = {role:'manager',email:'user@example.test',invitation_code:'private',invitation_id:'id',
    household_id:'same/house',expires_at:new Date(Date.now()+60000).toISOString()};
  await expect(send('viewer')).rejects.toThrow(/confirm/);
  await expect(send('manager')).rejects.toThrow(/confirm/);
  await expect(send('viewer')).rejects.toThrow(/confirm/);
  expect(credentials.values.get('lumen_pending_requests_v1')).not.toMatch(/user|same|viewer|manager|private/i);
  for (const bad of [{role:'viewer'},{email:'other@example.test'},{household_id:'other'},{expires_at:'invalid'}]) {
    fetcher.mockResolvedValueOnce(response({...offer,...bad}));
    await expect(send('manager')).rejects.toThrow(/confirm/);
  }
  fetcher.mockResolvedValueOnce(response({...offer,expires_at:new Date(Date.now()).toISOString()}));
  await expect(send('manager')).rejects.toMatchObject({status:410,code:'invitation_removed'});
  fetcher.mockResolvedValueOnce(response(offer));
  await expect(send('manager')).resolves.toMatchObject({invitationCode:'private',expiresAt:offer.expires_at});
  expect(fetcher.mock.calls.map(([, init]) => init.headers['idempotency-key'])).toEqual([
    'request-1','request-2','request-1','request-2','request-2','request-2','request-2','request-2','request-3',
  ]);
  expect(fetcher.mock.calls[1]?.[0]).toContain('/households/same%2Fhouse/invitations');
  expect(JSON.parse(fetcher.mock.calls[1]?.[1].body)).toEqual({email:'user@example.test',role:'manager'});
});

test('household access changes retry the exact review and validate membership and invitation receipts independently', async () => {
  let issued = 0;
  const credentials = memoryCredentials(initial);
  const fetcher = jest.fn()
    .mockRejectedValueOnce(new Error('lost reply'))
    .mockResolvedValueOnce(response({household_id:'a/b',user_id:'wrong',removed:true}))
    .mockResolvedValueOnce(response({household_id:'a/b',user_id:'one',removed:true}))
    .mockResolvedValueOnce(response({household_id:'a/b',invitation_id:'wrong',withdrawn:true}))
    .mockResolvedValueOnce(response({household_id:'a/b',invitation_id:'x/y',withdrawn:true}))
    .mockResolvedValueOnce(response({error:{code:'household_changed'}},409))
    .mockResolvedValueOnce(response({household_id:'a/b',user_id:'one',removed:true}));
  const restart = () => new Api('https://control.test',credentials,async () => 'request-' + ++issued,fetcher,nativeFixture().native);
  const remove = (review:string) => restart().removeMember('a/b','one',review);
  const withdraw = () => restart().withdrawInvitation('a/b','x/y','private-review');
  await expect(remove('private-review')).rejects.toThrow(/confirm/);
  expect(credentials.values.get('lumen_pending_requests_v1')).not.toContain('private-review');
  await expect(remove('private-review')).rejects.toThrow(/confirm/);
  await remove('private-review');
  await expect(withdraw()).rejects.toThrow(/confirm/);
  await withdraw();
  await expect(remove('expired')).rejects.toThrow('Refresh access');
  await remove('fresh');
  expect(fetcher.mock.calls.map(([,init]) => init.headers['idempotency-key'])).toEqual([
    'request-1','request-1','request-1','request-2','request-2','request-3','request-4']);
  expect(fetcher.mock.calls[0]?.[0]).toContain('/households/a%2Fb/members/one/remove');
  expect(fetcher.mock.calls[3]?.[0]).toContain('/households/a%2Fb/invitations/x%2Fy/withdraw');
  expect(credentials.values.has('lumen_pending_requests_v1')).toBe(false);
});

test('invitation creation and acceptance reuse the receipt key after connection loss', async () => {
  let issued = 0;
  const credentials = memoryCredentials(initial);
  const fetcher = jest.fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(response({invitation_code: 'fresh', email: 'one@example.test', role: 'owner',
      household_id: 'a', invitation_id: 'issued', expires_at: new Date(Date.now()+60000).toISOString()}))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(response({household_id: 'a', role: 'owner'}));
  const api = new Api('https://control.test', credentials, async () => 'request-' + ++issued, fetcher, nativeFixture().native);
  await expect(api.invite('a', 'one@example.test', 'owner')).rejects.toThrow(/confirm/);
  await expect(api.invite('a', 'one@example.test', 'owner')).resolves.toMatchObject({invitationCode:'fresh',role:'owner'});
  await expect(api.acceptInvitation('invitation-secret')).rejects.toThrow(/confirm/);
  await expect(api.acceptInvitation('invitation-secret')).resolves.toEqual({householdId:'a',role:'owner'});
  expect(fetcher.mock.calls.map(([, init]) => init.headers['idempotency-key'])).toEqual(['request-1', 'request-1', 'request-2', 'request-2']);
  expect(credentials.values).toEqual(new Map(Object.entries(initial)));
});

test('a retired invitation can be recreated only after a deliberate new attempt', async () => {
  let issued = 0;
  const fetcher = jest.fn()
    .mockRejectedValueOnce(new Error('lost reply'))
    .mockResolvedValueOnce(response({error: {code: 'invitation_removed'}}, 410))
    .mockResolvedValueOnce(response({invitation_code: 'new', email: 'one@example.test', role: 'owner',
      household_id: 'a', invitation_id: 'issued', expires_at: new Date(Date.now()+60000).toISOString()}));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'request-' + ++issued, fetcher, nativeFixture().native);
  const invite = () => api.invite('a', 'one@example.test', 'owner');
  await expect(invite()).rejects.toThrow(/confirm/);
  await expect(invite()).rejects.toThrow(/removed/);
  expect(fetcher).toHaveBeenCalledTimes(2);
  await expect(invite()).resolves.toMatchObject({invitationCode:'new',role:'owner'});
  expect(fetcher.mock.calls.map(([, init]) => init.headers['idempotency-key'])).toEqual(['request-1', 'request-1', 'request-2']);
});

test('interrupted invitations and corrections survive process restart without retaining form data', async () => {
  const credentials = memoryCredentials(initial);
  const key = 'lumen_pending_requests_v1';
  let issued = 0;
  const fetcher = jest.fn().mockRejectedValue(new Error('offline'));
  const restart = () => new Api('https://control.test', credentials, async () => 'request-' + ++issued, fetcher, nativeFixture().native);
  const revise = (section: string, count: number) => restart().mutation('home', 'occupancy', section, {count});
  await expect(restart().acceptInvitation('invitation-code')).rejects.toThrow(/confirm/);
  await expect(revise('private-section-3', 3)).rejects.toThrow(/confirm/);
  await expect(revise('private-section-4', 4)).rejects.toThrow(/confirm/);
  const pending = credentials.values.get(key);
  expect(pending).toContain('request-1');
  expect(pending).not.toMatch(/invitation-code|private-section|control.test|count|Bearer/);
  fetcher.mockResolvedValueOnce(response({household_id: 'household', role: 'owner'}))
    .mockResolvedValueOnce(response({home_id: 'home', section_id: 'private-section-3', request_id: 'request-2',
      requested_count: 3, status: 'queued'}, 202))
    .mockResolvedValueOnce(response({home_id: 'home', section_id: 'private-section-4', request_id: 'request-3',
      requested_count: 4, status: 'queued'}, 202));
  await restart().acceptInvitation('invitation-code');
  await revise('private-section-3', 3);
  await revise('private-section-4', 4);
  expect(fetcher.mock.calls.map(([, init]) => init.headers['idempotency-key'])).toEqual([
    'request-1', 'request-2', 'request-3', 'request-1', 'request-2', 'request-3',
  ]);
  expect(credentials.values.has(key)).toBe(false);
});

test('new sign-in drops unresolved keys while token rotation preserves them', async () => {
  const credentials = memoryCredentials(initial);
  let issued = 0;
  const fetcher = jest.fn().mockRejectedValue(new Error('offline'));
  const api = new Api('https://control.test', credentials, async () => 'request-' + ++issued, fetcher, nativeFixture().native);
  const issue = () => api.invite('household', 'a@example.test', 'owner');
  await expect(issue()).rejects.toThrow(/confirm/);
  fetcher.mockResolvedValueOnce(response({access_token: 'rotated', refresh_token: 'fresh'}));
  await api.token(true);
  await expect(issue()).rejects.toThrow(/confirm/);
  fetcher.mockResolvedValueOnce(response({access_token: 'different', refresh_token: 'another'}));
  await api.login('another@example.test', 'test');
  await expect(issue()).rejects.toThrow(/confirm/);
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/invitations'))
    .map(([, init]) => init.headers['idempotency-key'])).toEqual(['request-1', 'request-1', 'request-2']);
});

test('unsafe pending records and full storage cannot cause an untracked write', async () => {
  const fetcher = jest.fn();
  const credentials = memoryCredentials(initial);
  const api = new Api('https://control.test', credentials, async () => 'test-key', fetcher, nativeFixture().native);
  const issue = () => api.invite('a', 'one@example.test', 'owner');
  const key = 'lumen_pending_requests_v1';
  for (const value of ['bad JSON', '{"secret":"bad"}', '[]',
    JSON.stringify(Object.fromEntries(Array.from({length: 32}, (_, n) => [n.toString(16).padStart(64, '0'), 'test-key-' + n])))]) {
    credentials.values.set(key, value);
    await expect(issue()).rejects.toThrow(/requests/);
    expect(credentials.values.get(key)).toBe(value);
  }
  credentials.values.delete(key);
  jest.spyOn(credentials, 'write').mockRejectedValueOnce(new Error('private storage error'));
  await expect(issue()).rejects.toThrow(/saved|storage/);
  expect(fetcher).not.toHaveBeenCalled();
});

test.each(['mode', 'occupancy'] as const)('two lost replies cannot replay the first %s decision after a reversal', async kind => {
  const credentials = memoryCredentials(initial);
  let issued = 0;
  const applied = new Set<string>();
  const fetcher = jest.fn<ReturnType<Requester>, Parameters<Requester>>(
    async (_url, options) => {
      const key = options.headers?.['idempotency-key'];
      if (!key) throw new Error('Key required');
      applied.add(key);
      if (applied.size < 3) throw new Error('Lost response');
      return kind === 'mode'
        ? response({home_id: 'home', id: 'target', override_mode: 'forced_on'})
        : response({home_id: 'home', section_id: 'target', status: 'queued', requested_count: 7, request_id: key}, 202);
    });
  const send = (on: boolean) =>
    new Api('https://control.test', credentials, async () => 'request-' + ++issued, fetcher, nativeFixture().native)
      .mutation('home', kind, 'target', kind === 'mode'
        ? {mode: on ? 'forced_on' : 'forced_off', expected_config_revision: 8}
        : {count: on ? 7 : 0});
  await expect(send(true)).rejects.toThrow(/confirm/);
  await expect(send(false)).rejects.toThrow(/confirm/);
  await expect(send(false)).rejects.toThrow(/confirm/);
  await send(true);
  expect(fetcher.mock.calls.map(([, options]) => options.headers?.['idempotency-key']))
    .toEqual(['request-1', 'request-2', 'request-2', 'request-3']);
  expect(credentials.values).toEqual(new Map(Object.entries(initial)));
});

test('a definite refusal leaves the last uncertain count retryable', async () => {
  const credentials = memoryCredentials(initial);
  let issued = 0;
  const fetcher = jest.fn()
    .mockRejectedValueOnce(new Error('lost reply'))
    .mockResolvedValueOnce(response({error: {code: 'invalid_count'}}, 400))
    .mockResolvedValueOnce(response({home_id: 'home', section_id: 'room', request_id: 'request-1',
      requested_count: 7, status: 'queued'}, 202));
  const send = (count: number) =>
    new Api('https://control.test', credentials, async () => 'request-' + ++issued, fetcher, nativeFixture().native)
      .mutation('home', 'occupancy', 'room', {count});
  await expect(send(7)).rejects.toThrow(/confirm/);
  await expect(send(4)).rejects.toMatchObject({status: 400});
  await send(7);
  expect(fetcher.mock.calls.map(([, options]) => options.headers['idempotency-key']))
    .toEqual(['request-1', 'request-2', 'request-1']);
  expect(credentials.values).toEqual(new Map(Object.entries(initial)));
});

test('an old light receipt cannot clear the latest reservation for the same value', async () => {
  let issued = 0;
  const replying = deferred<Response>(), started = deferred<void>();
  const on = {home_id: 'home', id: 'lamp', override_mode: 'forced_on'};
  const fetcher = jest.fn()
    .mockImplementationOnce(() => { started.resolve(); return replying.promise; })
    .mockRejectedValueOnce(new Error('lost reply'))
    .mockRejectedValueOnce(new Error('lost reply'))
    .mockResolvedValueOnce(response(on));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'request-' + ++issued, fetcher, nativeFixture().native);
  const send = (mode: string) => api.mutation('home', 'mode', 'lamp', {mode, expected_config_revision: 8});
  const original = send('forced_on');
  await started.promise;
  await expect(send('forced_off')).rejects.toThrow(/confirm/);
  await expect(send('forced_on')).rejects.toThrow(/confirm/);
  replying.resolve(response(on));
  await original;
  await send('forced_on');
  expect(fetcher.mock.calls.map(([, options]) => options.headers['idempotency-key']))
    .toEqual(['request-1', 'request-2', 'request-3', 'request-3']);
});

test('a confirmed reversal supersedes a lost receipt for the same light only', async () => {
  const credentials = memoryCredentials(initial);
  let issued = 0;
  const fetcher = jest.fn()
    .mockRejectedValueOnce(new Error('lost'))
    .mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValueOnce(response({home_id: 'home', id: 'a', override_mode: 'forced_off'}))
    .mockResolvedValueOnce(response({home_id: 'home', id: 'a', override_mode: 'forced_on'}))
    .mockResolvedValueOnce(response({home_id: 'home', id: 'b', override_mode: 'forced_on'}));
  const send = (id: string, mode: string) =>
    new Api('https://control.test', credentials, async () => 'request-' + ++issued, fetcher, nativeFixture().native)
      .mutation('home', 'mode', id, {mode, expected_config_revision: 8});
  await expect(send('a', 'forced_on')).rejects.toThrow(/confirm/);
  await expect(send('b', 'forced_on')).rejects.toThrow(/confirm/);
  await send('a', 'forced_off');
  await send('a', 'forced_on');
  await send('b', 'forced_on');
  expect(fetcher.mock.calls.map(([, init]) => init.headers['idempotency-key'])).toEqual([
    'request-1', 'request-2', 'request-3', 'request-4', 'request-2',
  ]);
});

test('a confirmed write remains recoverable when secure cleanup fails', async () => {
  const credentials = memoryCredentials(initial);
  let issued = 0;
  const fetcher = jest.fn().mockResolvedValue(response({invitation_code: 'fresh', email: 'a@example.test', role: 'owner',
      household_id: 'family', invitation_id: 'issued', expires_at: new Date(Date.now()+60000).toISOString()}));
  const issue = () => new Api('https://control.test', credentials, async () => 'request-' + ++issued, fetcher, nativeFixture().native)
    .invite('family', 'a@example.test', 'owner');
  jest.spyOn(credentials, 'delete').mockRejectedValueOnce(new Error('private'));
  await expect(issue()).rejects.toThrow(/coordinator accepted/);
  await expect(issue()).resolves.toMatchObject({invitationCode:'fresh',role:'owner'});
  expect(fetcher.mock.calls.map(([, init]) => init.headers['idempotency-key'])).toEqual(['request-1', 'request-1']);
});

test('a delayed reservation cannot send across logout or leave its request key behind', async () => {
  const credentials = memoryCredentials(initial);
  const fetcher = jest.fn();
  const entered = deferred<void>(), key = deferred<string>();
  const api = new Api('https://control.test', credentials, () => { entered.resolve(); return key.promise; }, fetcher, nativeFixture().native);
  const sending = api.invite('a', 'a@example.test', 'owner');
  const cancelled = expect(sending).rejects.toMatchObject({status: 401});
  await entered.promise;
  const leaving = api.logout(true);
  key.resolve('previous-key');
  await Promise.all([leaving, cancelled]);
  expect(fetcher).not.toHaveBeenCalled();
  expect(credentials.values.size).toBe(0);
});

test.each([
  ['mode', 'POST', 'lights/cam%2F1/hold', {mode:'forced_on',return_to_auto:'15m'},
    {home_id:'home',id:'cam/1',override_mode:'forced_on',override_id:'hold',override_until:1_800_000_000_000}],
  ['wallSwitch', 'POST', 'lights/cam%2F1/wall-switch', {return_to_auto:'manual'},
    {home_id:'home',id:'cam/1',wall_switch_return:'manual'}],
  ['cloud', 'POST', 'cameras/cam%2F1/cloud-inference', {enabled: false}, {home_id: 'home', id: 'cam/1', cloud_inference_enabled: false}],
  ['classification', 'PATCH', 'lights/cam%2F1/classification',
    {classification: 'indoor', inferred_occupancy_eligible: false},
    {home_id: 'home', id: 'cam/1', classification: 'indoor', inferred_occupancy_eligible: false}],
  ['lifecycle', 'POST', 'lifecycle', {lifecycle: 'shadow'}, {id: 'home', lifecycle: 'shadow'}],
] as const)('%s requires a receipt for the selected target', async (kind, method, suffix, body, expected) => {
  const fetcher = jest.fn()
    .mockResolvedValueOnce(response({...expected, id: 'other'}))
    .mockResolvedValueOnce(response(expected));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'test-key', fetcher, nativeFixture().native);
  const send = () => api.mutation('home', kind, 'cam/1', {...body, expected_config_revision: 8});
  await expect(send()).rejects.toThrow(/confirm/);
  await send();
  expect(fetcher.mock.calls[1]?.[0]).toBe('https://control.test/api/v2/homes/home/' + suffix);
  expect(fetcher.mock.calls[1]?.[1].method).toBe(method);
});

test('a hold receipt cannot substitute an indefinite force or an empty-room condition for a deadline', async () => {
  const lamp = {id:'lamp', home_id:'home', override_mode:'forced_off', override_id:'reviewed'};
  const fetcher = jest.fn().mockResolvedValueOnce(response(lamp))
    .mockResolvedValueOnce(response({...lamp,override_until:'when_empty'}))
    .mockResolvedValueOnce(response({...lamp,override_until:1_800_000_000_000}));
  let issued = 0;
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'request-' + ++issued, fetcher, nativeFixture().native);
  const send = () => api.mutation('home','mode','lamp',{mode:'forced_off',return_to_auto:'15m'});
  await expect(send()).rejects.toThrow(/confirm/);
  await expect(send()).rejects.toThrow(/confirm/);
  await send();
  expect(issued).toBe(1);
});

test('a timed force and an indefinite force reverse each other without reusing the old request', async () => {
  let issued = 0;
  const fetcher = jest.fn().mockRejectedValue(new Error('offline'));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'request-' + ++issued, fetcher, nativeFixture().native);
  for (const policy of ['1h', '1h', undefined, '1h']) {
    await expect(api.mutation('home', 'mode', 'lamp', {mode:'forced_on',return_to_auto:policy})).rejects.toThrow();
  }
  expect(fetcher.mock.calls.map(([, init]) => init.headers['idempotency-key'])).toEqual(['request-1','request-1','request-2','request-3']);
});

test('Resume all validates both the property and reviewed count before retiring the key', async () => {
  const fetcher = jest.fn().mockResolvedValueOnce(response({home_id:'foreign',resumed:1}))
    .mockResolvedValueOnce(response({home_id:'home',resumed:2})).mockResolvedValueOnce(response({home_id:'home',resumed:1}));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'test-key', fetcher, nativeFixture().native);
  const send = () => api.mutation('home','resumeAll','',{expected_overrides:[{id:'lamp',mode:'forced_on'}]});
  await expect(send()).rejects.toThrow(/confirm/);
  await expect(send()).rejects.toThrow(/confirm/);
  await send();
  expect(fetcher.mock.calls[2]?.[0]).toContain('/homes/home/lights/resume-all');
  expect(fetcher.mock.calls[2]?.[1].method).toBe('POST');
});

test('a rejected session does not attempt to refresh a revoked credential', async () => {
  const fetcher = jest.fn().mockResolvedValue(response({error: {code: 'session_revoked'}}, 401));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'key', fetcher);
  await expect(api.homes()).rejects.toMatchObject({code: 'session_revoked'});
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('runtime binds the coordinator role and rejects a nested summary for another property', async () => {
  const home = {id: 'home', name: 'A', lifecycle: 'draft', role: 'viewer'};
  const fetcher = jest.fn()
    .mockResolvedValueOnce(response(runtimeWire({home})))
    .mockResolvedValueOnce(response(runtimeWire({home: {...home, id: 'another'}})));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'key', fetcher);
  await expect(api.runtime('home')).resolves.toMatchObject({home: {id: 'home', role: 'viewer'}});
  await expect(api.runtime('home')).rejects.toThrow(/another property/);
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
  'lumen_pending_requests_v1',
])('logout attempts every account deletion after %s fails and can retry', async (failedKey) => {
  const credentials = memoryCredentials({...initial, lumen_selected_home_id: 'home', lumen_pending_requests_v1: '{}'});
  let fail = true;
  credentials.delete = jest.fn(async (key) => {
    if (fail && key === failedKey) throw new Error('storage unavailable');
    credentials.values.delete(key);
  });
  const fetcher = jest.fn(async () => { throw new Error('offline'); });
  const api = new Api('https://control.test', credentials, async () => 'key', fetcher);
  await expect(api.logout()).rejects.toThrow('could not be fully removed');
  expect(credentials.delete).toHaveBeenCalledTimes(5);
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
    request_id: expect.stringMatching(/^[1-9][0-9]{0,15}$/),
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

test('readiness is a scoped GET and links only bounded references for matching blockers', async () => {
  const payload = {home_id:'a/b',world_revision:3,config_revision:7,active_lease:true,can_activate:false,
    blockers:['camera_calibration_pending','camera_calibration_pending','private server detail'],
    affected:[
      {code:'camera_calibration_pending',kind:'camera',id:'entry'},
      {code:'camera_calibration_pending',kind:'camera',id:'entry'},
      {code:'camera_calibration_pending',kind:'camera',id:'wrong',home_id:'other'},
      {code:'managed_light_unassigned',kind:'light',id:'desk'},
      {code:'private server detail',kind:'camera',id:'private target'},
      ...['cam2','cam3','cam4'].map(id => ({code:'camera_calibration_pending',kind:'camera',id})),
      {code:'camera_calibration_pending',kind:'model_camera',id:'unbound'},
    ]};
  const fetcher = jest.fn().mockResolvedValue(response(payload));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'key', fetcher);
  const report = await api.readiness('a/b');
  expect(fetcher.mock.calls[0]?.[0]).toBe('https://control.test/api/v2/homes/a%2Fb/readiness');
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({method:'GET',headers:{'x-lumen-home-id':'a/b'}});
  expect(report).toMatchObject({homeId:'a/b',worldRevision:3,configRevision:7,issues:[
    {step:expect.stringMatching(/pending calibration/),affected:['entry','cam2','cam3'].map(id => ({kind:'camera',id}))},
    {step:expect.stringMatching(/Studio/),affected:[]},
  ]});
  expect(JSON.stringify(report)).not.toMatch(/private|unbound|wrong|desk|cam4/);
});

test('readiness requires a consistent lease, blocker list, revision and property', async () => {
  const valid = {home_id:'a',world_revision:3,config_revision:7,active_lease:true,can_activate:true,blockers:[]};
  const fetcher = jest.fn().mockResolvedValue(response(valid));
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'key', fetcher);
  for (const invalid of [{home_id:'wrong'}, {world_revision:-1}, {config_revision:'7'}, {can_activate:1},
    {active_lease:null}, {blockers:'bad'}, {blockers:[null]}]) {
    fetcher.mockResolvedValueOnce(response({...valid,...invalid}));
    await expect(api.readiness('a')).rejects.toThrow();
  }
  for (const blocked of [{active_lease:false},{can_activate:false},{blockers:['unknown']},{blockers:['managed_fixture_unavailable']}]) {
    fetcher.mockResolvedValueOnce(response({...valid,...blocked}));
    expect((await api.readiness('a')).issues.length).toBeGreaterThan(0);
  }
  expect((await api.readiness('a')).issues).toEqual([]);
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
  const api = new Api('https://control.test', memoryCredentials(initial), async () => 'test-key', fetcher, nativeFixture().native);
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

const replacementWire = {
  replacement_id: 'ae5d7052-cffa-4018-89f2-159c897ac103',
  totp_secret: 'A'.repeat(32),
  recovery_codes: Array.from({length: 8}, (_, i) => 'ABCDE-12345-ABCDE-1234' + i),
  expires_at: new Date(Date.now() + 600000).toISOString(),
};
const proof = {
  replacementId: replacementWire.replacement_id,
  password: ' keep spaces ',
  code: ' abcde-12345-abcde-1234f ',
  newCode: ' 001234 ',
};
function replacementFixture() {
  const credentials = memoryCredentials(initial);
  const fetcher = jest.fn();
  const api = new Api('https://control.test', credentials, async () => 'request-key', fetcher);
  const action = {current: jest.fn(() => true)};
  return {credentials, fetcher, api, action};
}

test('authenticator setup, cancellation and proof use the signed-in session and never persist secrets', async () => {
  const {credentials, fetcher, api, action} = replacementFixture();
  fetcher.mockResolvedValueOnce(response(replacementWire))
    .mockResolvedValueOnce(response({cancelled:true}))
    .mockResolvedValueOnce(response({replaced:true}));
  const setup = await api.prepareAuthenticatorReplacement(action);
  expect(setup).toEqual({
    replacementId: proof.replacementId, totpSecret: replacementWire.totp_secret,
    recoveryCodes: replacementWire.recovery_codes, expiresAt: replacementWire.expires_at,
  });
  await expect(api.cancelAuthenticatorReplacement(proof.replacementId, action)).resolves.toBe(true);
  await expect(api.replaceAuthenticator(proof, action)).resolves.toBe('replaced');
  const url = 'https://control.test/api/v2/auth/totp/';
  expect(fetcher.mock.calls.map(([path, {method, body}]) => [path, method, JSON.parse(body)])).toEqual([
    [url + 'replacement', 'POST', {}],
    [url + 'replacement', 'DELETE', {replacement_id: proof.replacementId}],
    [url + 'replace', 'POST', {
      replacement_id: proof.replacementId, password: proof.password,
      code: 'ABCDE-12345-ABCDE-1234F', new_code: '001234',
    }],
  ]);
  for (const [, options] of fetcher.mock.calls) expect(options.headers.authorization).toBe('Bearer old');
  expect(credentials.write).not.toHaveBeenCalled();
});

test.each([
  [403, 'confirmation_failed'], [403, 'invalid_new_totp'], [409, 'replacement_changed'],
  [401, 'session_revoked'], [401, 'unauthorized'], [429, 'rate_limited'],
] as const)('authenticator rejection %i %s does not refresh, replay or check a rejected proof', async (status, code) => {
  const {fetcher, api, action} = replacementFixture();
  fetcher.mockResolvedValue(response({error:{code,message:proof.password}},status));
  await expect(api.replaceAuthenticator(proof,action)).rejects.toMatchObject({status, code});
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test.each(['replaced','pending','unavailable'] as const)('authenticator lost response checks status once (%s) without replaying proof', async status => {
  const {credentials, fetcher, api, action} = replacementFixture();
  fetcher.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(response({status}));
  await expect(api.replaceAuthenticator(proof,action)).resolves.toBe(status);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenLastCalledWith('https://control.test/api/v2/auth/totp/replacement/status',
    expect.objectContaining({method:'POST',body:JSON.stringify({replacement_id:proof.replacementId})}));
  expect(credentials.write).not.toHaveBeenCalled();
});

test('authenticator invalid replies, refused cancellation and interrupted status never claim success or disclose secrets', async () => {
  const {fetcher, api, action} = replacementFixture();
  fetcher.mockResolvedValueOnce(response({...replacementWire, recovery_codes:[]}))
    .mockRejectedValueOnce(new Error(replacementWire.totp_secret))
    .mockResolvedValueOnce(response({cancelled:false})).mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValueOnce(response({replaced:false})).mockResolvedValueOnce(response({status:true}))
    .mockResolvedValueOnce(response({},503)).mockRejectedValueOnce(new Error(proof.password))
    .mockResolvedValueOnce(response({error:{code:'session_revoked'}},401));
  for (let i = 0; i < 2; i++) await expect(api.prepareAuthenticatorReplacement(action)).rejects.toThrow(/prepare/i);
  for (let i = 0; i < 2; i++) await expect(api.cancelAuthenticatorReplacement(proof.replacementId, action)).resolves.toBe(false);
  for (let i = 0; i < 2; i++) await expect(api.replaceAuthenticator(proof,action)).resolves.toBe('unavailable');
  await expect(api.authenticatorReplacementStatus(proof.replacementId,action)).rejects.toMatchObject({sessionRejected:true});
  expect(fetcher).toHaveBeenCalledTimes(9);
});

test('authenticator proof or recovery cannot follow a changed sign-in or backgrounded view', async () => {
  const {fetcher, api, action} = replacementFixture();
  fetcher.mockImplementationOnce(async () => {
    action.current.mockReturnValue(false);
    throw new Error('lost response');
  });
  await expect(api.replaceAuthenticator(proof, action)).resolves.toBe('unavailable');
  await expect(api.prepareAuthenticatorReplacement(action)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('authenticator setup and proof ask for manual account refresh on an expired token without ending the session', async () => {
  const {api, action, fetcher, credentials} = replacementFixture();
  fetcher.mockResolvedValue(response({error:{code:'unauthorized'}},401));
  await expect(api.prepareAuthenticatorReplacement(action)).rejects.toThrow(/Refresh account/);
  await expect(api.replaceAuthenticator(proof,action)).rejects.toThrow(/Refresh account/);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(credentials.delete).not.toHaveBeenCalled();
  expect(credentials.write).not.toHaveBeenCalled();
});

test('native uploads send the exact canonical binary bytes while text stays UTF-8', async () => {
  const invoke = jest.spyOn(platform, 'invoke').mockResolvedValue({status: 200, body: 'e30='});
  try {
    for (const base64 of ['AA==', 'AP8=', 'AQID', 'AAABAg==']) {
      const response = await nativeRequest('https://edge.test', {method: 'PUT', body: {base64}});
      expect(await response.text()).toBe('{}');
      expect(invoke).toHaveBeenLastCalledWith('http.request', expect.objectContaining({body: base64}));
    }
    await nativeRequest('https://edge.test', {body: 'AA=='});
    expect(invoke).toHaveBeenLastCalledWith('http.request', expect.objectContaining({body: 'QUE9PQ=='}));
    await nativeRequest('https://edge.test', {body: Uint8Array.of(0, 255)});
    expect(invoke).toHaveBeenLastCalledWith('http.request', expect.objectContaining({body: 'AP8='}));
    for (const base64 of ['YR==', 'bad!', 'YQ==\n']) {
      const abort = new AbortController();
      await expect(nativeRequest('https://edge.test', {body: {base64}, signal: abort.signal}))
        .rejects.toThrow('Invalid binary encoding.');
      abort.abort();
    }
    expect(invoke).toHaveBeenCalledTimes(6);
  } finally { invoke.mockRestore(); }
});

test('a native abort uses only its opaque handle and never cancels another or a completed request', async () => {
  const slow = deferred<unknown>();
  const abort = new AbortController(), other = new AbortController();
  const invoke = jest.spyOn(platform,'invoke').mockImplementation(async (op, args) => {
    if (op === 'http.cancel') return null;
    if (args?.url === 'https://a.test') return slow.promise;
    return {status:200,body:''};
  });
  try {
    const pending = nativeRequest('https://a.test',{signal:abort.signal,headers:{authorization:'Bearer synthetic'}});
    await nativeRequest('https://b.test',{signal:other.signal});
    const first = invoke.mock.calls[0]?.[1]?.request_id;
    expect(first).toMatch(/^[1-9][0-9]{0,15}$/);
    expect(invoke.mock.calls[1]?.[1]?.request_id).not.toEqual(first);
    other.abort();
    expect(invoke).toHaveBeenCalledTimes(2);
    abort.abort();
    expect(invoke.mock.calls[2]).toEqual(['http.cancel',{request_id:first}]);
    slow.resolve({status:200,body:''});
    await expect(pending).rejects.toThrow(/cancel/i);
    await expect(nativeRequest('https://a.test',{signal:abort.signal})).rejects.toThrow(/cancel/i);
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally { invoke.mockRestore(); }
});

test('a native deadline signals exactly the stalled request and does not leak a rejected cancellation', async () => {
  const slow = deferred<unknown>();
  const invoke = jest.spyOn(platform,'invoke').mockImplementation(async op => {
    if (op === 'http.cancel') throw new Error('Already stopped');
    return slow.promise;
  });
  jest.useFakeTimers();
  try {
    const pending = request('https://a.test',{},nativeRequest,25);
    const failed = expect(pending).rejects.toThrow('timed out');
    await jest.advanceTimersByTimeAsync(25);
    await failed;
    expect(invoke.mock.calls[1]).toEqual(['http.cancel',{request_id:invoke.mock.calls[0]?.[1]?.request_id}]);
    slow.resolve({status:200,body:''});
    await flush();
  } finally { invoke.mockRestore(); jest.useRealTimers(); }
});

test.each(['network','body','syntax'] as const)('request errors cannot expose private transport or response text, %s', async issue => {
  const secret = 'private diagnostic details';
  const send: Requester = async () => {
    if (issue === 'network') throw new Error(secret);
    return {status:200,ok:true,text:async () => {
      if (issue === 'body') throw new Error(secret);
      return secret;
    }};
  };
  const result = request('https://example.test',{},send);
  await expect(result).rejects.not.toThrow(secret);
  await expect(result).rejects.toThrow(/connection|response/i);
});
