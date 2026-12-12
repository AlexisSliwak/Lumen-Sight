jest.mock('../specs/NativeLumenPlatform', () => ({
  invoke: jest.fn(),
  onCaptureEvent: jest.fn(),
}));
jest.mock('../src/live', () => ({watch: jest.fn(() => jest.fn())}));
import {Controller} from '../src/controller';
import {watch} from '../src/live';
import type {Home, Runtime} from '../src/models';
import type {Platform} from '../src/platform';
const home: Home = {
  id: 'home-a',
  name: 'A',
  role: 'owner',
  lifecycle: 'shadow',
  edgeOnline: true,
};
const runtime: Runtime = {
  homeId: 'home-a',
  lifecycle: 'shadow',
  worldRevision: 3,
  configRevision: 7,
  eventSequence: 11,
  edge: {online: true, state: 'online', observedAt: null},
  cameras: [],
  lights: [],
  sections: [],
};
function setup() {
  const values = new Map<string, string>();
  const native: Platform = {
    subscribe: () => () => undefined,
    async invoke(operation, args) {
      if (operation === 'credentials.read')
        return values.get(String(args?.key)) ?? null;
      if (operation === 'credentials.write') {
        values.set(String(args?.key), String(args?.value));
        return null;
      }
      if (operation === 'credentials.delete') {
        values.delete(String(args?.key));
        return null;
      }
      return null;
    },
  };
  const c = new Controller(native, 'https://example.test');
  jest.spyOn(c.mapping, 'select').mockResolvedValue();
  jest
    .spyOn(c.api, 'runtime')
    .mockImplementation(async (id) => ({...runtime, homeId: id}));
  return c;
}
test('property changes fence late runtime responses', async () => {
  const c = setup();
  let resolve: ((value: Runtime) => void) | undefined;
  jest.spyOn(c.api, 'runtime').mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const first = c.select(home);
  while (!resolve) await Promise.resolve();
  await c.select({...home, id: 'home-b'});
  resolve(runtime);
  await first;
  expect(c.getSnapshot().runtime?.homeId).toBe('home-b');
});
test('mapping recovery failure preserves operator runtime access', async () => {
  const c = setup();
  jest
    .spyOn(c.mapping, 'select')
    .mockRejectedValue(new Error('Corrupt journal'));
  await c.select(home);
  expect(c.getSnapshot().runtime).toEqual(runtime);
  expect(c.mapping.detail).toContain('preserved');
});
test('viewer cannot mutate and manager cannot enable automation', async () => {
  const c = setup(),
    mutation = jest.spyOn(c.api, 'mutation').mockResolvedValue({});
  await c.select({...home, role: 'viewer'});
  await c.command('mode', 'fixture', {mode: 'forced_on'});
  await c.select({...home, role: 'manager'});
  await c.command('lifecycle', '', {lifecycle: 'active'});
  expect(mutation).not.toHaveBeenCalled();
});
test('configuration uses config revision and refreshes after accepted command', async () => {
  const c = setup(),
    mutation = jest.spyOn(c.api, 'mutation').mockResolvedValue({});
  await c.select(home);
  await c.command('cloud', 'camera/x', {enabled: true});
  expect(mutation).toHaveBeenCalledWith(
    'home-a',
    'POST',
    'cameras/camera%2Fx/cloud-inference',
    {enabled: true, expected_config_revision: 7},
  );
});
test('logout clears credentials even when mapping shutdown fails', async () => {
  const c = setup();
  jest.spyOn(c.mapping, 'select').mockRejectedValue(new Error('stop failed'));
  const logout = jest.spyOn(c.api, 'logout').mockResolvedValue(true);
  await c.logout();
  expect(logout).toHaveBeenCalledTimes(1);
  expect(c.getSnapshot().session).toBe('signedOut');
  expect(c.getSnapshot().runtime).toBeNull();
});

test.each(['account', 'mapping'] as const)('incomplete %s sign-out blocks login until explicit cleanup retry succeeds', async (failure) => {
  const c = setup();
  const logout = jest.spyOn(c.api, 'logout').mockResolvedValue(true);
  const select = jest.spyOn(c.mapping, 'select').mockResolvedValue();
  if (failure === 'account') logout.mockRejectedValueOnce(new Error('storage failure'));
  else select.mockRejectedValueOnce(new Error('camera stop failure'));
  const login = jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([]);
  await c.logout();
  expect(c.getSnapshot()).toMatchObject({session: 'signedOut', busy: false, signOutPending: true});
  expect(c.getSnapshot().error).toContain('Retry sign out');
  await c.login('user', 'password');
  await c.select(home);
  expect(login).not.toHaveBeenCalled();
  expect(c.getSnapshot().home).toBeNull();
  await c.logout();
  expect(c.getSnapshot()).toMatchObject({signOutPending: false, error: null});
  await c.login('user', 'password');
  expect(login).toHaveBeenCalledTimes(1);
});

test('unconfirmed remote sign-out does not block sign-in after local cleanup succeeds', async () => {
  const c = setup();
  jest.spyOn(c.api, 'logout').mockResolvedValue(false);
  await c.logout();
  expect(c.getSnapshot()).toMatchObject({session: 'signedOut', signOutPending: false});
  expect(c.getSnapshot().error).toContain('Signed out on this device');
});
test('cancel is available while a capture start remains pending', async () => {
  const c = setup();
  await c.select(home);
  let done: (() => void) | undefined;
  jest.spyOn(c.mapping, 'start').mockImplementation(
    () =>
      new Promise((resolve) => {
        done = resolve;
      }),
  );
  const cancel = jest.spyOn(c.mapping, 'cancel').mockResolvedValue();
  const start = c.capture('start');
  await c.capture('cancel');
  expect(cancel).toHaveBeenCalledTimes(1);
  done?.();
  await start;
});
function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw new Error('Deferred not initialized');
  };
  let reject: (reason: unknown) => void = () => {
    throw new Error('Deferred not initialized');
  };
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return {promise, resolve, reject};
}

test.each([null, 'late-challenge'])(
  'logout fences delayed login result %s and owns busy until shutdown',
  async (challenge) => {
    const c = setup(),
      login = deferred<string | null>(),
      shutdown = deferred<void>();
    jest.spyOn(c.api, 'login').mockReturnValue(login.promise);
    const homes = jest.spyOn(c.api, 'homes').mockResolvedValue([home]);
    jest.spyOn(c.mapping, 'select').mockReturnValue(shutdown.promise);
    const logout = jest.spyOn(c.api, 'logout').mockResolvedValue(true);
    const signingIn = c.login('user@example.test', 'test');
    const signingOut = c.logout();
    expect(logout).toHaveBeenCalledTimes(1);
    login.resolve(challenge);
    await signingIn;
    expect(c.getSnapshot()).toMatchObject({
      session: 'signedOut',
      busy: true,
      home: null,
      homes: [],
    });
    expect(homes).not.toHaveBeenCalled();
    shutdown.resolve();
    await signingOut;
    expect(c.getSnapshot().busy).toBe(false);
  },
);
test('logout fences delayed TOTP and repeated logout shares shutdown', async () => {
  const c = setup();
  jest.spyOn(c.api, 'login').mockResolvedValue('challenge');
  await c.login('user', 'test');
  const verification = deferred<void>(),
    shutdown = deferred<void>();
  jest.spyOn(c.api, 'totp').mockReturnValue(verification.promise);
  jest.spyOn(c.mapping, 'select').mockReturnValue(shutdown.promise);
  const logout = jest.spyOn(c.api, 'logout').mockResolvedValue(true);
  const totp = c.totp('123456'),
    first = c.logout(),
    second = c.logout();
  expect(first).toBe(second);
  expect(logout).toHaveBeenCalledTimes(1);
  verification.resolve();
  await totp;
  expect(c.getSnapshot().session).toBe('signedOut');
  shutdown.resolve();
  await first;
});
test('confirmation cannot act on another home or replaced mapping pass', async () => {
  const c = setup();
  await c.select(home);
  const decision = deferred<boolean>(),
    action = jest.fn(async () => undefined);
  const pending = c.confirm(() => decision.promise, action);
  await c.select({...home, id: 'home-b'});
  decision.resolve(true);
  await pending;
  expect(action).not.toHaveBeenCalled();
  c.mapping.active = 'first';
  const deletion = deferred<boolean>(),
    deleting = c.confirm(() => deletion.promise, action, true);
  c.mapping.active = 'second';
  deletion.resolve(true);
  await deleting;
  expect(action).not.toHaveBeenCalled();
  await c.confirm(async () => true, action);
  expect(action).toHaveBeenCalledTimes(1);
});
test('background stops mapping and rejects new capture starts', async () => {
  const c = setup();
  await c.select(home);
  const finish = jest.spyOn(c.mapping, 'finish').mockResolvedValue(),
    start = jest.spyOn(c.mapping, 'start').mockResolvedValue();
  await c.setForeground(false);
  await c.capture('start');
  expect(finish).toHaveBeenCalledWith(false);
  expect(start).not.toHaveBeenCalled();
  expect(c.getSnapshot().error).toContain('Return to the app');
});
test('late restoration and home catalog cannot repopulate signed-out state', async () => {
  const c = setup(),
    restored = deferred<boolean>();
  jest.spyOn(c.api, 'restore').mockReturnValue(restored.promise);
  jest.spyOn(c.api, 'logout').mockResolvedValue(true);
  const homes = jest.spyOn(c.api, 'homes').mockResolvedValue([home]);
  const initializing = c.initialize();
  await c.logout();
  restored.resolve(true);
  await initializing;
  expect(c.getSnapshot().session).toBe('signedOut');
  expect(homes).not.toHaveBeenCalled();
  const catalog = deferred<Home[]>();
  homes.mockReturnValue(catalog.promise);
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  const login = c.login('user', 'test');
  while (!homes.mock.calls.length) await Promise.resolve();
  await c.logout();
  catalog.resolve([home]);
  await login;
  expect(c.getSnapshot()).toMatchObject({
    session: 'signedOut',
    homes: [],
    home: null,
    runtime: null,
  });
});
test('only owner enables inferred outdoor occupancy, manager may disable it', async () => {
  const c = setup(),
    mutation = jest.spyOn(c.api, 'mutation').mockResolvedValue({});
  await c.select({...home, role: 'manager'});
  await c.command('classification', 'outside', {
    classification: 'outdoor_property',
    inferred_occupancy_eligible: true,
  });
  expect(mutation).not.toHaveBeenCalled();
  expect(c.getSnapshot().error).toContain('Only the Owner');
  await c.command('classification', 'outside', {
    classification: 'outdoor_property',
    inferred_occupancy_eligible: false,
  });
  expect(mutation).toHaveBeenCalledTimes(1);
  await c.select(home);
  await c.command('classification', 'outside', {
    classification: 'outdoor_property',
    inferred_occupancy_eligible: true,
  });
  expect(mutation).toHaveBeenCalledTimes(2);
});

test.each([false, true])('foreground refresh resumes after upload settles (failure %s)', async (failure) => {
  const c = setup(), upload = deferred<void>();
  await c.select(home);
  const before = jest.mocked(watch).mock.calls.length;
  jest.spyOn(c.mapping, 'sync').mockReturnValue(upload.promise);
  jest.spyOn(c.mapping, 'finish').mockResolvedValue();
  const syncing = c.capture('sync');
  await c.setForeground(false);
  await c.setForeground(true);
  if (failure) upload.reject(new Error('Edge offline'));
  else upload.resolve();
  await syncing;
  for (let i = 0; i < 30; i++) await Promise.resolve();
  expect(jest.mocked(watch).mock.calls.length).toBe(before + 1);
});

test.each(['background', 'logout', 'dispose'] as const)(
  'pending foreground refresh does not survive %s', async (action) => {
    const c = setup(), upload = deferred<void>();
    await c.select(home);
    const before = jest.mocked(watch).mock.calls.length;
    jest.spyOn(c.mapping, 'sync').mockReturnValue(upload.promise);
    jest.spyOn(c.mapping, 'finish').mockResolvedValue();
    jest.spyOn(c.mapping, 'dispose').mockResolvedValue();
    jest.spyOn(c.api, 'logout').mockResolvedValue(true);
    const syncing = c.capture('sync');
    await c.setForeground(false);
    await c.setForeground(true);
    if (action === 'background') await c.setForeground(false);
    else await c[action]();
    upload.resolve();
    await syncing;
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(jest.mocked(watch).mock.calls.length).toBe(before);
  },
);

test('foreground while signed out does not make authenticated requests', async () => {
  const c = setup();
  jest.spyOn(c.api, 'restore').mockResolvedValue(false);
  jest.spyOn(c.mapping, 'finish').mockResolvedValue();
  const homes = jest.spyOn(c.api, 'homes');
  await c.initialize();
  await c.setForeground(false);
  await c.setForeground(true);
  expect(homes).not.toHaveBeenCalled();
  expect(c.getSnapshot().error).toBeNull();
});

test('late background cleanup cannot replace foreground live status', async () => {
  const c = setup(), cleanup = deferred<void>();
  await c.select(home);
  jest.spyOn(c.mapping, 'finish').mockReturnValue(cleanup.promise);
  const background = c.setForeground(false);
  await c.setForeground(true);
  const calls = jest.mocked(watch).mock.calls;
  calls[calls.length - 1]?.[3]('Live');
  cleanup.resolve();
  await background;
  expect(c.getSnapshot().live).toBe('Live');
});

test('refresh resumes the stream from the latest displayed snapshot during a live race', async () => {
  const c = setup(), http = deferred<Runtime>();
  await c.select(home);
  const subscription = jest.mocked(watch).mock.lastCall;
  if (!subscription) throw new Error('Missing subscription');
  jest.spyOn(c.api, 'runtime').mockReturnValueOnce(http.promise);
  const refreshing = c.refresh();
  const latest = {...runtime, eventSequence: runtime.eventSequence + 1};
  subscription[2](latest);
  http.resolve(runtime);
  await refreshing;
  expect(c.getSnapshot().runtime).toEqual(latest);
  expect(jest.mocked(watch).mock.lastCall?.[1]).toEqual(latest);
});

test('Viewer selection and role downgrade keep runtime access without authorizing background capture uploads', async () => {
  const c = setup();
  const viewer: Home = {...home, role: 'viewer'};
  await c.select(viewer);
  expect(c.mapping.select).toHaveBeenLastCalledWith(null);
  await c.select(home);
  expect(c.mapping.select).toHaveBeenLastCalledWith(home.id);
  await c.select(viewer);
  expect(c.mapping.select).toHaveBeenLastCalledWith(null);
  expect(c.getSnapshot().home?.role).toBe('viewer');
  expect(c.getSnapshot().runtime?.homeId).toBe(home.id);
});

test.each([
  ['a new configuration', {configRevision: 8},false],
  ['a new world', {worldRevision: 4},false],
  ['telemetry alone', {},true],
] as const)('a confirmation reviews the same target after %s', async (_name, changes, allowed) => {
  const c = setup();
  await c.select(home);
  const choice = deferred<boolean>();
  const action = jest.fn(async () => undefined);
  const confirmation = c.confirm(() => choice.promise, action);
  jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:12,...changes});
  choice.resolve(true);
  await confirmation;
  expect(action).toHaveBeenCalledTimes(allowed ? 1 : 0);
  if (!allowed) expect(c.getSnapshot().error).toContain('confirm again');
  await c.dispose();
});

test('a changed camera or permission invalidates its open confirmation even without a revision change', async () => {
  const c = setup();
  const camera:Runtime['cameras'][number] = {id:'entry',name:'Entry',state:'online',
    observedAt:null,calibrated:true,cloudEnabled:false,cloudActive:null};
  jest.mocked(c.api.runtime).mockResolvedValueOnce({...runtime,cameras:[camera]});
  await c.select(home);
  const choice = deferred<boolean>();
  const action = jest.fn(async () => undefined);
  const confirmation = c.confirm(() => choice.promise,action,false,
    current => current?.cameras.some(item => item.id === camera.id && !item.cloudEnabled) === true);
  jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:12,cameras:[{...camera,cloudEnabled:true}]});
  choice.resolve(true);
  await confirmation;
  expect(action).not.toHaveBeenCalled();
  expect(c.getSnapshot().error).toContain('confirm again');
  await c.dispose();
});

test('lease and cloud activity expire independently on an idle socket without advancing events', async () => {
  jest.useFakeTimers();
  const c = setup();
  try {
    const now = Date.now();
    const camera:Runtime['cameras'][number] = {id:'entry',name:'Entry',state:'online',healthAt:now-59_990,
      observedAt:now-80_000,calibrated:true,cloudEnabled:true,cloudActive:true};
    jest.mocked(c.api.runtime).mockResolvedValueOnce({...runtime,applied:'active',lifecycleStatus:'queued',
      edge:{...runtime.edge,observedAt:now,expiresAt:now+100},cameras:[camera]});
    await c.select(home);
    jest.advanceTimersByTime(9);
    expect(c.getSnapshot().runtime?.cameras[0]?.cloudActive).toBe(true);
    jest.advanceTimersByTime(1);
    expect(c.getSnapshot().runtime?.cameras[0]).toMatchObject({cloudActive:null,cloudEnabled:true,observedAt:now-80_000});
    jest.advanceTimersByTime(89);
    expect(c.getSnapshot().runtime?.edge.online).toBe(true);
    jest.advanceTimersByTime(1);
    expect(c.getSnapshot().runtime).toMatchObject({eventSequence:11,configRevision:7,worldRevision:3,
      lifecycle:'shadow',applied:'active',lifecycleStatus:'queued',edge:{online:false,state:'expired'}});
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    await c.dispose();
    jest.useRealTimers();
  }
});

test('foreground invalidates stale contact before a failed refresh can leave it online', async () => {
  jest.useFakeTimers();
  const c = setup();
  try {
    const now = Date.now();
    jest.mocked(c.api.runtime).mockResolvedValueOnce({...runtime,edge:{...runtime.edge,expiresAt:now+60_000}})
      .mockRejectedValueOnce(new Error('offline'));
    await c.select(home);
    await c.setForeground(false);
    expect(jest.getTimerCount()).toBe(0);
    jest.setSystemTime(now + 120_000);
    await c.setForeground(true);
    expect(c.getSnapshot().runtime?.edge).toMatchObject({online:false,state:'expired'});
    expect(c.getSnapshot().error).toContain('offline');
  } finally {
    await c.dispose();
    jest.useRealTimers();
  }
});

test('only signed-out operators can change coordinators, retaining the original journal owner', async () => {
  const c = setup();
  await c.initialize();
  const origin = 'https://example.test';
  const next = 'https://other.test:8443/lighting';
  await c.changeCoordinator(next + '/');
  expect(c.api.origin).toBe(next);
  expect(c.mapping.coordinator).toBe(next);
  expect(await c.api.credentials.read('lumen_coordinator')).toBe(next);
  expect(await c.api.credentials.read('lumen_original_coordinator')).toBe(origin);
  jest.spyOn(c.api,'login').mockResolvedValue(null);
  jest.spyOn(c.api,'homes').mockResolvedValue([]);
  await c.login('user','test');
  await c.changeCoordinator(origin);
  expect(c.api.origin).toBe(next);
  expect(c.getSnapshot().error).toContain('Sign out');
  await c.logout();
  await c.changeCoordinator(origin);
  expect(c.api.origin).toBe(origin);
  expect(c.mapping.coordinator).toBeUndefined();
  await c.dispose();
});

test('changing the built-in URL on update never adopts the old coordinator’s pairing scope', async () => {
  const c = setup();
  await c.api.credentials.write('lumen_original_coordinator','https://old.test');
  await c.initialize();
  expect(c.mapping.coordinator).toBe('https://example.test');
  await c.changeCoordinator('https://old.test');
  expect(c.mapping.coordinator).toBeUndefined();
  await c.dispose();
});

test('a viewer cannot approve, discard or mark mapping data', async () => {
  const c = setup();
  await c.select({...home,role:'viewer'});
  const resolve = jest.spyOn(c.mapping,'resolvePass');
  const mark = jest.spyOn(c.mapping,'mark');
  await c.resolvePass('pass','discard');
  await c.resolvePass('pass','apply','a'.repeat(64));
  await c.mark([0,1,0],runtime.worldRevision);
  expect(resolve).not.toHaveBeenCalled();
  expect(mark).not.toHaveBeenCalled();
  await c.dispose();
});

test('a decoded frame can become stale while its camera health and permission are still fresh', async () => {
  jest.useFakeTimers();
  const c = setup();
  try {
    const now = Date.now();
    jest.mocked(c.api.runtime).mockResolvedValueOnce({...runtime,
      edge:{...runtime.edge,observedAt:now,expiresAt:now+60_000},
      cameras:[{id:'cam',name:'Camera',state:'online',healthAt:now,
        observedAt:now-59_990,calibrated:true,cloudEnabled:true,cloudActive:false}]});
    await c.select(home);
    jest.advanceTimersByTime(10);
    expect(c.getSnapshot().runtime?.cameras[0]).toMatchObject({
      frameStale:true,cloudActive:false,cloudEnabled:true,healthAt:now,observedAt:now-59_990,
    });
    expect(c.getSnapshot().runtime?.edge.online).toBe(true);
  } finally {
    await c.dispose();
    jest.useRealTimers();
  }
});

test.each(['background', 'logout'])('private account results cannot cross a %s boundary', async action => {
  const c = setup(), pending = deferred<string>(), show = jest.fn();
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([]);
  await c.login('person', 'password');
  const task = c.accountAction(() => pending.promise, show);
  if (action === 'background') {
    await c.setForeground(false);
    await c.setForeground(true);
  } else {
    await c.logout();
  }
  pending.resolve('sensitive');
  await task;
  expect(show).not.toHaveBeenCalled();
  await c.dispose();
});

test('deletion cannot interrupt capture and only clears the phone after coordinator confirmation', async () => {
  const c = setup();
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([]);
  await c.login('person', 'password');
  const remove = jest.spyOn(c.api, 'deleteAccount')
    .mockRejectedValueOnce(new Error('Confirmation failed')).mockResolvedValue();
  const cleanup = jest.spyOn(c.api, 'logout').mockResolvedValue(true);
  const submit = () => c.deleteAccount('review', 'person', 'password', 'proof');
  c.mapping.active = 'survey';
  await submit();
  expect(remove).not.toHaveBeenCalled();
  c.mapping.active = null;
  await submit();
  expect(c.getSnapshot().session).toBe('ready');
  expect(cleanup).not.toHaveBeenCalled();
  await submit();
  expect(cleanup).toHaveBeenCalledWith(true);
  expect(c.getSnapshot().session).toBe('signedOut');
  await c.dispose();
});
