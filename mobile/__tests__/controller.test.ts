jest.mock('../specs/NativeLumenPlatform', () => ({
  invoke: jest.fn(),
  onCaptureEvent: jest.fn(),
}));
jest.mock('../src/live', () => ({watch: jest.fn(() => jest.fn())}));
import {Controller} from '../src/controller';
import {Api, ApiError, UnconfirmedChange, type Requester} from '../src/api';
import {Spool} from '../src/spool';
import {edgeKeys} from '../src/pairing';
import {flush, memoryCredentials, nativeFixture, response} from './helpers';
import {watch} from '../src/live';
import {parseHome, type Home, type Runtime} from '../src/models';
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
const managedLight: Runtime['lights'][number] = {
  id: 'fixture', name: 'Desk', entity: 'light.desk', mode: 'external_override', managed: true,
  reported: 'on', desiredOn: false, connected: true, observedAt: null,
  classification: 'indoor', inferred: false, zones: [], reason: 'manual_override',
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
    'cloud',
    'camera/x',
    {enabled: true, expected_config_revision: 7},
  );
});
test('fixture mode binds the reviewed revision and separates acceptance from failed verification', async () => {
  const c = setup();
  const submit = jest.spyOn(c.api, 'mutation').mockResolvedValue({});
  const snapshot = {...runtime, lights: [managedLight]};
  jest.spyOn(c.api, 'runtime').mockResolvedValueOnce(snapshot);
  await c.select(home);
  jest.spyOn(c.api, 'runtime').mockRejectedValueOnce(new Error('private network error'));
  await c.command('mode', 'fixture', {mode: 'forced_on'});
  expect(submit).toHaveBeenCalledWith(home.id, 'mode', 'fixture', {
    mode: 'forced_on', expected_config_revision: 7, expected_override_mode: 'external_override', expected_override_id: null,
  });
  expect(c.getSnapshot().commandStatus).toMatch(/accepted/);
  expect(c.getSnapshot().error).toMatch(/Refresh/);
  expect(c.getSnapshot().error).not.toContain('private');
  expect(c.getSnapshot().runtime).toEqual(snapshot);
  await c.select(null);
  expect(c.getSnapshot().commandStatus).toBeNull();
});

test('a changed override refreshes the light without retrying or confirming the rejected mode', async () => {
  const c = setup();
  const submit = jest.spyOn(c.api, 'mutation').mockRejectedValue(new ApiError(409, 'Refresh.', 'revision_conflict'));
  jest.spyOn(c.api, 'runtime').mockResolvedValueOnce({...runtime, lights: [managedLight]})
    .mockResolvedValueOnce({...runtime, eventSequence: 12, lights: [{...managedLight, mode: 'forced_off'}]});
  await c.select(home);
  await c.command('mode', 'fixture', {mode: 'auto'});
  expect(submit).toHaveBeenCalledTimes(1);
  expect(c.getSnapshot().runtime?.lights[0]?.mode).toBe('forced_off');
  expect(c.getSnapshot().commandStatus).toBeNull();
  expect(c.getSnapshot().error).toMatch(/mode changed.*confirm again/i);
});

test('an unavailable or unmanaged fixture cannot receive a mode change', async () => {
  const c = setup();
  const submit = jest.spyOn(c.api, 'mutation').mockResolvedValue({});
  jest.spyOn(c.api, 'runtime').mockResolvedValueOnce({...runtime, lights: [{...managedLight, managed: false}]});
  await c.select(home);
  for (const id of ['removed', 'fixture']) await c.command('mode', id, {mode: 'forced_on'});
  expect(submit).not.toHaveBeenCalled();
  expect(c.getSnapshot().error).toMatch(/managed light/i);
});

test('direct occupancy corrections reject known incompatible policies and defer missing coverage to the controller', async () => {
  const c = setup();
  const submit = jest.spyOn(c.api, 'mutation').mockResolvedValue({});
  const section = {name:'Hall',count:3,uncertain:false,outdoor:false};
  jest.mocked(c.api.runtime).mockResolvedValue({...runtime,edge:{...runtime.edge,id:'controller'},sections:[
    {...section,id:'covered',coverage:'covered',inferred:true},
    {...section,id:'partial',coverage:'partial',inferred:true},
    {...section,id:'disabled',coverage:'blind',inferred:false},
    {...section,id:'legacy',inferred:false},
    {...section,id:'eligible',coverage:'blind',inferred:true},
  ]});
  await c.select({...home,role:'manager'});
  for (const id of ['covered','partial','disabled']) {
    await c.command('occupancy',id,{count:0});
    expect(c.getSnapshot().error).toMatch(id === 'disabled' ? /portal inference/ : /Only blind sections/);
    expect(c.getSnapshot().commandStatus).toBeNull();
  }
  expect(submit).not.toHaveBeenCalled();
  for (const id of ['legacy','eligible']) {
    await c.command('occupancy',id,{count:0});
    expect(submit).toHaveBeenLastCalledWith(home.id,'occupancy',id,{
      count:0, expected_count:3, expected_world_revision:3, expected_edge_id:'controller',
    });
    expect(c.getSnapshot().error).toBeNull();
  }
  expect(submit).toHaveBeenCalledTimes(2);
  await c.dispose();
});

test('retirement never sends without ownership, a fresh Shadow receipt and an unused fixture', async () => {
  const c = setup();
  const submit = jest.spyOn(c.api, 'mutation').mockResolvedValue({});
  const light = {...managedLight, mode: 'auto' as const, managed: false};
  const ready: Runtime = {...runtime, edge: {...runtime.edge, id:'edge', expiresAt: Date.now() + 60_000},
    lifecycleStatus:'applied', applied:'shadow', appliedRevision:runtime.configRevision, lights:[light]};
  for (const report of [ready, {...ready, appliedRevision: 3}, {...ready, applied:'active' as const},
    {...ready, lights:[{...light, zones:[{id:'zone', name:'Zone'}]}]}, {...ready, lights:[managedLight]},
    {...ready, lights:[{...light, mode:'forced_off' as const}]}, {...ready, edge:{...ready.edge, online:false}}]) {
    jest.mocked(c.api.runtime).mockResolvedValueOnce(report);
    await c.select(report === ready ? {...home, role:'manager'} : home);
    jest.mocked(watch).mock.lastCall?.[3]('Live');
    await c.command('retire', light.id, {});
    expect(submit).not.toHaveBeenCalled();
  }
  await c.dispose();
});

test('a rejected correction keeps a retryable draft while another correction has the same count', async () => {
  const c = setup();
  const section = {id: 'room', name: 'Study', count: 3, uncertain: false, outdoor: false};
  const initial = {...runtime, sections: [section]};
  const id = 'a'.repeat(43);
  const correction = {correctionId: id, sectionId: 'room', requestedCount: 5, worldRevision: 3};
  const queued = {...initial, eventSequence: 12, corrections: [{...correction, status: 'queued' as const}]};
  const rejected = {...queued, eventSequence: 13, corrections: [
    {...correction, status: 'rejected' as const},
    {...correction, correctionId: 'b'.repeat(43), status: 'applied' as const},
  ]};
  jest.mocked(c.api.runtime).mockResolvedValueOnce(initial).mockResolvedValueOnce(queued);
  jest.spyOn(c.api, 'mutation').mockResolvedValue({correction_id: id});
  await c.select(home);
  c.editCount(home.id, section.id, '5');
  await c.command('occupancy', section.id, {count: 5});
  expect(c.getSnapshot().commandStatus).toMatch(/Queued/);
  jest.mocked(watch).mock.lastCall?.[2](rejected);
  expect(c.getSnapshot().commandStatus).toMatch(/rejected.*5/i);
  expect(c.getSnapshot().countEdits.get('room')).toEqual({text: '5'});
  expect(c.getSnapshot().runtime?.sections[0]?.count).toBe(3);
  c.editCount(home.id, section.id, '6');
  jest.mocked(watch).mock.lastCall?.[2]({...rejected, eventSequence: 14});
  expect(c.getSnapshot().countEdits.get('room')).toEqual({text: '6'});
  await c.dispose();
});

test('a correction result before HTTP acceptance survives a failed follow-up without claiming a new observation', async () => {
  const c = setup();
  const section = {id: 'room', name: 'Study', count: 3, uncertain: false, outdoor: false};
  const initial = {...runtime, sections: [section]};
  const correctionId = 'c'.repeat(43);
  jest.mocked(c.api.runtime).mockResolvedValueOnce(initial).mockRejectedValueOnce(new Error('offline'));
  jest.spyOn(c.api, 'mutation').mockImplementation(async () => {
    jest.mocked(watch).mock.lastCall?.[2]({...initial, eventSequence: 12, corrections: [
      {correctionId, sectionId: section.id, worldRevision: 3, requestedCount: 4, status: 'applied'},
    ]});
    return {correction_id: correctionId};
  });
  await c.select(home);
  c.editCount(home.id, section.id, '4');
  await c.command('occupancy', section.id, {count: 4});
  expect(c.getSnapshot().commandStatus).toMatch(/applied.*4/i);
  expect(c.getSnapshot().countEdits.size).toBe(0);
  expect(c.getSnapshot().runtime?.sections[0]?.count).toBe(3);
  expect(c.getSnapshot().needsRefresh).toBe(true);
  await c.dispose();
});

test('a queued correction leaves reported occupancy alone and never includes a configuration revision', async () => {
  const c = setup();
  const submit = jest.spyOn(c.api, 'mutation').mockResolvedValue({});
  const section = {id: 'room', name: 'Room', count: 3, uncertain: false, outdoor: false};
  jest.spyOn(c.api, 'runtime').mockResolvedValue({...runtime, sections: [section]});
  await c.select(home);
  for (const count of [10001, -1, 0.5, '2', Number.NaN]) await c.command('occupancy', section.id, {count});
  await c.command('occupancy', 'missing', {count: 1});
  expect(submit).not.toHaveBeenCalled();
  for (const count of [0, 10000]) {
    await c.command('occupancy', section.id, {count});
    expect(submit).toHaveBeenLastCalledWith(home.id, 'occupancy', section.id, {
      count, expected_count: 3, expected_world_revision: 3,
    });
    expect(c.getSnapshot().commandStatus).toContain('Queued');
    expect(c.getSnapshot().commandStatus).toContain('Room');
    expect(c.getSnapshot().commandStatus).toContain(String(count));
    expect(c.getSnapshot().runtime?.sections[0]?.count).toBe(3);
  }
  submit.mockRejectedValueOnce(new UnconfirmedChange());
  await c.command('occupancy', section.id, {count: 1});
  expect(c.getSnapshot().commandStatus).toBeNull();
  expect(c.getSnapshot().error).toMatch(/confirm/);
});

test('only activation binds both the reviewed world and configuration, including world zero', async () => {
  const c = setup();
  const submit = jest.spyOn(c.api, 'mutation').mockResolvedValue({});
  jest.mocked(c.api.runtime).mockResolvedValue({...runtime, worldRevision: 0});
  await c.select(home);
  await c.command('lifecycle', '', {lifecycle: 'active'});
  expect(submit).toHaveBeenLastCalledWith(home.id, 'lifecycle', '', {
    lifecycle: 'active', expected_config_revision: 7, expected_world_revision: 0,
  });
  await c.command('lifecycle', '', {lifecycle: 'shadow'});
  expect(submit).toHaveBeenLastCalledWith(home.id, 'lifecycle', '', {lifecycle: 'shadow', expected_config_revision: 7});
  await c.dispose();
});

test('a late reply never places an accepted command on another property', async () => {
  const c = setup();
  await c.select(home);
  const reply = deferred<Record<string, unknown>>();
  jest.spyOn(c.api, 'mutation').mockReturnValueOnce(reply.promise);
  const request = c.command('lifecycle', '', {lifecycle: 'shadow'});
  await c.select({...home, id: 'other'});
  reply.resolve({});
  await request;
  expect(c.getSnapshot()).toMatchObject({home: {id: 'other'}, commandStatus: null, error: null});
});

test.each(['refresh', 'live'] as const)('confirmed property loss via %s removes the private view and mapping access', async via => {
  const c = setup();
  const another = {...home, id: 'other'};
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([home, another]);
  await c.login('user', 'test');
  await c.select(home);
  const error = ApiError.response(403, '{"error":{"code":"forbidden"}}');
  if (via === 'refresh') {
    jest.spyOn(c.api, 'runtime').mockRejectedValueOnce(error);
    await c.refresh();
  } else {
    jest.mocked(watch).mock.lastCall?.[4]?.(error);
    await flush();
  }
  expect(c.getSnapshot()).toMatchObject({session: 'ready', home: null, runtime: null, homes: [another]});
  expect(c.getSnapshot().error).toMatch(/access|available/i);
  expect(c.mapping.select).toHaveBeenLastCalledWith(null);
  expect(await c.api.credentials.read('lumen_selected_home_id')).toBeNull();
});

test.each(['forbidden','home_not_found'] as const)('a %s runtime response removes only affected rows and preserves local grants', async code => {
  const c = setup();
  const row = (id:string, household_id:string) => parseHome({id,household_id,name:'Same name',role:'manager',lifecycle:'shadow'});
  const selected = row(home.id,'house-a'), sibling = row('b','house-a'), other = row('c','house-b');
  const keys = await edgeKeys(nativeFixture().native,selected.id);
  await c.api.credentials.write(keys.token,'local-grant');
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([selected,sibling,other]);
  await c.login('user','test');
  await c.select(selected);
  const status = code === 'forbidden' ? 403 : 404;
  jest.mocked(watch).mock.lastCall?.[4]?.(ApiError.response(status,JSON.stringify({error:{code}})));
  await flush();
  expect(c.getSnapshot().homes).toEqual(status === 403 ? [other] : [sibling,other]);
  expect(c.getSnapshot().home).toBeNull();
  expect(c.mapping.select).toHaveBeenLastCalledWith(null);
  expect(await c.api.credentials.read(keys.token)).toBe('local-grant');
  await c.dispose();
});

test('the last validated view survives a temporary outage and generic proxy denial', async () => {
  const c = setup();
  await c.select(home);
  for (const error of [new Error('offline'), new ApiError(503), new ApiError(403), new ApiError(401)]) {
    jest.spyOn(c.api, 'runtime').mockRejectedValueOnce(error);
    await c.refresh();
    expect(c.getSnapshot()).toMatchObject({home, runtime});
    expect(c.mapping.select).toHaveBeenLastCalledWith(home.id);
  }
});

async function recordingManager() {
  const f = nativeFixture(), store = memoryCredentials();
  const manager: Home = {...home, role: 'manager'};
  const keys = await edgeKeys(f.native, manager.id);
  await store.write(keys.endpoint, 'https://edge.test');
  await store.write(keys.token, 'phone-grant');
  const c = new Controller({
    ...f.native,
    async invoke(operation, args) {
      if (operation === 'credentials.read') return store.read(String(args?.key));
      if (operation === 'credentials.write') return store.write(String(args?.key), String(args?.value));
      if (operation === 'credentials.delete') return store.delete(String(args?.key));
      return f.native.invoke(operation, args);
    },
  }, 'https://example.test');
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([manager]);
  const read = jest.spyOn(c.api, 'runtime').mockResolvedValue({...runtime, home: manager});
  await c.login('user', 'test');
  await c.select(manager);
  await c.mapping.setUploadsPaused(manager.id, true);
  await c.capture('start');
  const id = c.mapping.active;
  if (!id) throw new Error('Missing pass');
  const frame = (sequence: number) => f.emit({type: 'frame', capture_id: id, frame_id: 'f' + sequence,
    sequence, rgb_bytes: 'YQ==', timestamp_ns: sequence + 1, metadata: {}});
  frame(0);
  await flush();
  await flush();
  expect(c.mapping.spool.pending).toBe(1);
  return {c, manager, read, frame, id};
}

test('a missing property at readiness closes the view without relying on another read', async () => {
  const {c, read, id} = await recordingManager();
  const show = jest.fn();
  jest.spyOn(c.api, 'readiness').mockRejectedValueOnce(ApiError.response(404, '{"error":{"code":"home_not_found"}}'));
  read.mockRejectedValueOnce(new Error('Timeout'));
  try {
    await c.checkReadiness(show);
    expect(c.getSnapshot()).toMatchObject({session: 'ready', home: null, runtime: null, homes: []});
    expect(await c.api.credentials.read('lumen_selected_home_id')).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    expect(show).not.toHaveBeenCalled();
    expect(c.mapping.available).toBe(false);
    expect(c.mapping.active).toBeNull();
    expect(c.mapping.savedPasses).toMatchObject([{capture_id: id, state: 'interrupted', pending_frames: 1}]);
    expect(await c.mapping.access(home.id)).toEqual({origin: 'https://edge.test', token: 'phone-grant'});
  } finally { await c.dispose(); }
});

test('a readiness role denial fences capture immediately and a timeout cannot restore cached Manager access', async () => {
  const {c, read, manager, frame, id} = await recordingManager();
  const pending = deferred<Runtime>(), show = jest.fn();
  const previous = jest.mocked(watch).mock.lastCall;
  jest.spyOn(c.api, 'readiness').mockRejectedValueOnce(ApiError.response(403, '{"error":{"code":"forbidden"}}'));
  read.mockReturnValueOnce(pending.promise);
  try {
    const checking = c.checkReadiness(show);
    await flush();
    const capturing = c.mapping.capturing(manager.id);
    previous?.[2]({...runtime, home: manager, eventSequence: 12});
    frame(1);
    pending.reject(new Error('Timeout'));
    await checking;
    await flush();
    expect(capturing).toBe(false);
    expect(show).not.toHaveBeenCalled();
    expect(c.getSnapshot()).toMatchObject({
      session: 'ready', home: {role: 'unverified'}, homes: [{role: 'unverified'}], needsRefresh: true,
    });
    expect(c.getSnapshot().error).toContain('Refresh');
    expect(c.mapping.active).toBeNull();
    expect(c.mapping.available).toBe(false);
    expect(c.mapping.savedPasses).toMatchObject([{capture_id: id, state: 'interrupted', pending_frames: 1}]);
    await c.capture('start');
    expect(c.mapping.active).toBeNull();
    expect(await c.mapping.access(manager.id)).toEqual({origin: 'https://edge.test', token: 'phone-grant'});

    // A snapshot without viewer-specific role information cannot restore mapping.
    read.mockResolvedValueOnce({...runtime, eventSequence: 12});
    await c.setForeground(false);
    await c.setForeground(true);
    expect(c.mapping.available).toBe(false);
    await c.refresh(); // The older snapshot still contains a Manager role.
    expect(c.mapping.available).toBe(false);
    await c.select(null);
    read.mockRejectedValueOnce(new Error('Offline'));
    await c.select(manager); // A stale property row still holds its old role.
    expect(c.mapping.available).toBe(false);
    await c.refresh();
    await flush();
    expect(c.mapping.available).toBe(true);
    expect(c.getSnapshot().home?.role).toBe('manager');
    expect(c.mapping.savedPasses).toMatchObject([{capture_id: id, pending_frames: 1}]);
  } finally { await c.dispose(); }
});

test('a coordinator outage or unrecognized readiness route leaves offline capture available', async () => {
  const {c, read, manager, frame} = await recordingManager();
  const check = jest.spyOn(c.api, 'readiness');
  try {
    for (const error of [new Error('Offline'), new ApiError(503), new ApiError(403), new ApiError(404)]) {
      check.mockRejectedValueOnce(error);
      await c.checkReadiness(jest.fn());
      expect(c.mapping.capturing(manager.id)).toBe(true);
    }
    expect(read).toHaveBeenCalledTimes(1);
    frame(1);
    await c.mapping.finish(false);
    expect(c.mapping.savedPasses).toMatchObject([{state: 'finished', pending_frames: 2}]);
    read.mockRejectedValueOnce(new Error('Timeout'));
    await c.refresh();
    await c.capture('start');
    expect(c.mapping.capturing(manager.id)).toBe(true);
  } finally { await c.dispose(); }
});

test.each(['homes', 'account', 'runtime', 'mutation', 'live'] as const)('a revoked session during %s clears private views and stops capture', async via => {
  const c = setup();
  const logout = jest.spyOn(c.api, 'logout').mockResolvedValue(true);
  const error = ApiError.response(401, '{"error":{"code":"invalid_refresh_token"}}');
  jest.spyOn(c.api, 'login').mockResolvedValue(null);
  jest.spyOn(c.api, 'homes').mockResolvedValue([home]);
  if (via === 'homes') jest.spyOn(c.api, 'homes').mockRejectedValueOnce(error);
  if (via === 'mutation') jest.spyOn(c.api, 'runtime').mockResolvedValueOnce({...runtime, lights: [managedLight]});
  await c.login('user', 'test');
  if (via !== 'homes') await c.select(home);
  if (via === 'runtime') {
    jest.spyOn(c.api, 'runtime').mockRejectedValueOnce(error);
    await c.refresh();
  } else if (via === 'account') {
    await c.accountAction(async () => { throw error; }, jest.fn());
  } else if (via === 'mutation') {
    jest.spyOn(c.api, 'mutation').mockRejectedValueOnce(error);
    await c.command('mode', managedLight.id, {mode: 'auto'});
  } else if (via === 'live') {
    jest.mocked(watch).mock.lastCall?.[4]?.(error);
    await flush();
  }
  expect(c.getSnapshot()).toMatchObject({session: 'signedOut', home: null, runtime: null, homes: []});
  expect(c.getSnapshot().error).toMatch(/sign in again/i);
  expect(c.mapping.select).toHaveBeenLastCalledWith(null);
  expect(logout).toHaveBeenCalledWith(true);
});

test('a delayed access failure from a previous property cannot evict a new property', async () => {
  const c = setup();
  await c.select(home);
  const subscription = jest.mocked(watch).mock.lastCall;
  await c.select({...home, id: 'another'});
  subscription?.[4]?.(ApiError.response(403, '{"error":{"code":"forbidden"}}'));
  await flush();
  expect(c.getSnapshot().home?.id).toBe('another');
});

test('a viewer downgrade from a fresh runtime stops mapping and denies writes', async () => {
  const c = setup();
  const submit = jest.spyOn(c.api, 'mutation').mockResolvedValue({});
  await c.select(home);
  jest.spyOn(c.api, 'runtime').mockResolvedValueOnce({...runtime, home: {...home, role: 'viewer'}});
  await c.refresh();
  expect(c.getSnapshot().home?.role).toBe('viewer');
  expect(c.mapping.select).toHaveBeenLastCalledWith(null);
  await c.command('mode', 'fixture', {mode: 'auto'});
  expect(submit).not.toHaveBeenCalled();
});

test('a newer telemetry frame cannot mask a downgrade or grant stale privileges', async () => {
  const c = setup();
  await c.select(home);
  const response = deferred<Runtime>();
  jest.spyOn(c.api, 'runtime').mockReturnValueOnce(response.promise);
  const refresh = c.refresh();
  const latest = {...runtime, eventSequence: 12, configRevision: 8};
  jest.mocked(watch).mock.lastCall?.[2](latest);
  response.resolve({...runtime, home: {...home, role: 'viewer'}});
  await refresh;
  expect(c.getSnapshot()).toMatchObject({home: {role: 'viewer'}, runtime: {eventSequence: 12, configRevision: 8}});
  expect(c.mapping.select).toHaveBeenLastCalledWith(null);
  jest.spyOn(c.api, 'runtime').mockResolvedValueOnce({...runtime, home});
  await c.refresh();
  expect(c.getSnapshot().home?.role).toBe('viewer');
});

test('a retired pairing can be forgotten despite failed mapping recovery and only by a permitted role', async () => {
  const {native} = nativeFixture();
  const store = memoryCredentials({lumen_mobile_ed25519_public_v1: 'identity'});
  const keys = await edgeKeys(native, home.id);
  for (const key of Object.values(keys)) await store.write(key, 'remove');
  const c = new Controller({
    ...native,
    async invoke(name, args) {
      if (name === 'credentials.read') return store.read(String(args?.key));
      if (name === 'credentials.write') return store.write(String(args?.key), String(args?.value));
      if (name === 'credentials.delete') return store.delete(String(args?.key));
      if (name === 'capture.capabilities') throw new Error('Mapping unavailable');
      return native.invoke(name, args);
    },
  }, 'https://example.test');
  jest.spyOn(c.api, 'runtime').mockResolvedValue(runtime);
  await c.select({...home, role: 'viewer'});
  await c.forgetPairing();
  expect(await store.read(keys.token)).toBe('remove');
  await c.select({...home, role: 'manager'});
  expect(c.mapping.available).toBe(false);
  await c.forgetPairing();
  for (const key of Object.values(keys)) expect(await store.read(key)).toBeNull();
  expect(await store.read('lumen_mobile_ed25519_public_v1')).toBe('identity');
  expect(c.mapping.detail).toContain('Local pairing removed');
  await c.dispose();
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

test('a viewer cannot approve, retry, discard or mark mapping data', async () => {
  const c = setup();
  await c.select({...home,role:'viewer'});
  const resolve = jest.spyOn(c.mapping,'resolvePass');
  const mark = jest.spyOn(c.mapping,'mark');
  await c.resolvePass('pass','discard');
  await c.resolvePass('pass','retry');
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

test.each(['native stop', 'journal'] as const)('background %s failure reports the actual camera state and preserves its pass', async stage => {
  const f = nativeFixture();
  let fault = false;
  const c = new Controller({
    subscribe: f.native.subscribe,
    async invoke(op, args) {
      if (op.startsWith('credentials.')) return null;
      if (fault && (stage === 'native stop' ? op === 'capture.stopPass' : op === 'filesystem.write'))
        throw new Error('private error');
      return f.native.invoke(op, args);
    },
  }, 'https://example.test');
  jest.spyOn(c.api,'runtime').mockResolvedValue(runtime);
  jest.spyOn(c.mapping,'access').mockResolvedValue({origin:'https://edge.test',token:'test'});
  jest.spyOn(c.mapping,'sync').mockResolvedValue();
  await c.select(home);
  await c.capture('start');
  const id = c.mapping.active;
  if (!id) throw new Error('Missing camera');
  f.emit({type:'frame', capture_id:id, frame_id:'first', sequence:0, rgb_bytes:'YQ==', timestamp_ns:20, metadata:{}});
  await flush();
  await flush();
  expect(c.mapping.spool.pending).toBe(1);
  fault = true;
  await c.setForeground(false);
  fault = false;
  expect(c.getSnapshot().live).toBe('Paused in background');
  await c.setForeground(true);
  expect(c.mapping.capturing(home.id)).toBe(stage === 'native stop');
  expect(c.mapping.detail).toMatch(stage === 'native stop' ? /close the app/i : /camera stopped/i);
  expect(c.mapping.detail).not.toContain('private error');
  expect(c.mapping.passes(home.id)).toMatchObject([{state: stage === 'native stop' ? 'active' : 'interrupted', pending_frames:1}]);
  await c.dispose();
  const recovered = new Spool(f.native);
  await recovered.open();
  expect(recovered.summaries).toMatchObject([{state:'interrupted',pending_frames:1}]);
});

async function accountController(fetcher: Requester) {
  const native = nativeFixture().native;
  const origin = 'https://example.test';
  const c = new Controller(native, origin);
  const credentials = memoryCredentials({lumen_session_endpoint:origin,lumen_access_token:'test'});
  let issued = 0;
  c.api = new Api(origin,credentials,async () => 'request-' + ++issued,fetcher,native);
  jest.spyOn(c.api,'homes').mockResolvedValue([]);
  await c.initialize();
  expect(c.getSnapshot().session).toBe('ready');
  return c;
}

test('only a retry of the same reviewed world and count reuses an unconfirmed request ID', async () => {
  const keys: string[] = [];
  const c = await accountController(async (_url, init) => {
    keys.push(String(init.headers?.['idempotency-key']));
    throw new Error('Timeout');
  });
  const section = {id: 'room', name: 'Hall', count: 0, uncertain: false, outdoor: false};
  let latest = {...runtime, sections: [section]};
  jest.spyOn(c.api, 'runtime').mockImplementation(async () => latest);
  const accepted = jest.fn();
  const correct = () => c.command('occupancy', section.id, {count: 5}, accepted);
  const activate = () => c.command('lifecycle', '', {lifecycle: 'active'}, accepted);
  try {
    await c.select(home);
    await correct();
    await correct();
    latest = {...latest, eventSequence: 12, sections: [{...section, count: 2}]};
    await c.refresh();
    await correct();
    await activate();
    await activate();
    latest = {...latest, eventSequence: 13, worldRevision: 4};
    await c.refresh();
    await activate();
    await correct();
    expect(keys).toEqual(['request-1', 'request-1', 'request-2', 'request-3', 'request-3', 'request-4', 'request-5']);
    expect(accepted).not.toHaveBeenCalled();
    expect(c.getSnapshot().commandStatus).toBeNull();
    expect(c.getSnapshot().error).toMatch(/confirm/);
  } finally { await c.dispose(); }
});

test.each(['issue', 'accept'] as const)('an undisplayed invitation %s receipt is recovered on deliberate retry only', async action => {
  const pending = deferred<Response>();
  const accepted = jest.fn();
  const keys: string[] = [];
  const reply = action === 'issue'
    ? response({invitation_code:'synthetic',email:'a@example.test',role:'owner',
      household_id:'household',invitation_id:'issued',expires_at:new Date(Date.now()+60000).toISOString()},201)
    : response({household_id:'household',role:'owner'});
  const c = await accountController(async (_url,init) => {
    keys.push(String(init.headers?.['idempotency-key']));
    return keys.length === 1 ? pending.promise : reply;
  });
  const invite = () => c.accountAction(async (api, context) => {
    if (action === 'issue') return api.invite('household','a@example.test','owner',context);
    await api.acceptInvitation('exact-code',context);
    return 'joined';
  }, accepted);
  const first = invite();
  await flush();
  await flush();
  expect(keys).toEqual(['request-1']);
  await c.setForeground(false);
  pending.resolve(reply);
  await first;
  expect(accepted).not.toHaveBeenCalled();
  await c.setForeground(true);
  expect(keys).toEqual(['request-1']);
  await invite();
  expect(keys).toEqual(['request-1','request-1']);
  expect(accepted).toHaveBeenCalledWith(action === 'issue' ? expect.objectContaining({invitationCode:'synthetic'}) : 'joined');
  await invite();
  expect(keys).toEqual(['request-1','request-1','request-2']);
  await c.dispose();
});

test('backgrounded private exports stop paging when their result can no longer be shared', async () => {
  const pending = deferred<Response>();
  const accepted = jest.fn();
  const calls: string[] = [];
  const t = '2026-01-01T00:00:00.000Z';
  const account = {id:'u',email:'a@example.test',created_at:t,review:'sample',households:[],
    sessions:[{id:'me',current:true,client:'mobile',created_at:t,expires_at:t}]};
  const c = await accountController(async url => {
    calls.push(url);
    if (url.endsWith('/account')) return response(account);
    return url.includes('before=') ? response({id:'u',review:'sample',before:null,activity:[]}) : pending.promise;
  });
  const reviewed = await c.api.account();
  const first = c.accountAction((api, context) => api.exportAccount(reviewed,context),accepted);
  await flush();
  await flush();
  expect(calls.at(-1)).toMatch(/export$/);
  await c.setForeground(false);
  await c.setForeground(true);
  pending.resolve(response({id:'u',review:'sample',before:'next',
    activity:Array.from({length:500},() => ({action:'read',occurred_at:t,home_id:null}))}));
  await first;
  await flush();
  expect(calls.some(url => url.includes('before='))).toBe(false);
  expect(accepted).not.toHaveBeenCalled();
  expect(c.getSnapshot()).toMatchObject({busy:false,error:null});
  await c.dispose();
});

test('a private invitation cannot outlive a role downgrade, and a restored Owner can recover the receipt', async () => {
  const pending = deferred<Response>();
  const accepted = jest.fn();
  const keys: string[] = [];
  const reply = response({invitation_code:'synthetic',email:'guest@example.test',role:'owner',
      household_id:'home',invitation_id:'issued',expires_at:new Date(Date.now()+60000).toISOString()},201);
  const c = await accountController(async (_url,init) => {
    keys.push(String(init.headers?.['idempotency-key']));
    return keys.length === 1 ? pending.promise : reply;
  });
  jest.spyOn(c.mapping,'select').mockResolvedValue();
  jest.spyOn(c.api,'runtime').mockResolvedValue(runtime);
  await c.select(home);
  const stream = jest.mocked(watch).mock.lastCall?.[2];
  if (!stream) throw new Error('Missing live callback');
  const send = () => c.accountAction((api, context) => api.invite('home','guest@example.test','owner',context), accepted);
  const first = send();
  await flush();
  await flush();
  expect(keys).toEqual(['request-1']);
  stream({...runtime,eventSequence:12,home:{...home,role:'viewer'}});
  pending.resolve(reply);
  await first;
  expect(accepted).not.toHaveBeenCalled();
  stream({...runtime,eventSequence:13,home});
  await send();
  expect(accepted).toHaveBeenCalledWith(expect.objectContaining({invitationCode:'synthetic',householdId:'home'}));
  expect(keys).toEqual(['request-1','request-1']);
  await c.dispose();
});

test.each(['accepted','ambiguous'] as const)('no second mutation until refresh after a failed %s readback', async receipt => {
  const c = setup();
  const submit = jest.spyOn(c.api,'mutation').mockResolvedValue({});
  await c.select(home);
  if (receipt === 'ambiguous') submit.mockRejectedValueOnce(new UnconfirmedChange());
  jest.mocked(c.api.runtime).mockRejectedValueOnce(new Error('private details'));
  await c.command('lifecycle','',{lifecycle:'active'});
  expect(c.api.runtime).toHaveBeenCalledTimes(2);
  expect(c.getSnapshot().error).toMatch(/Refresh/);
  expect(c.getSnapshot().error).not.toContain('private');
  expect(c.getSnapshot().needsRefresh).toBe(true);
  if (receipt === 'accepted') expect(c.getSnapshot().commandStatus).toContain('accepted');
  else expect(c.getSnapshot().commandStatus).toBeNull();
  jest.mocked(watch).mock.lastCall?.[2]({...runtime,eventSequence:13});
  await c.command('lifecycle','',{lifecycle:'active'});
  expect(submit).toHaveBeenCalledTimes(1);
  expect(c.getSnapshot().needsRefresh).toBe(true);
  await c.refresh();
  expect(c.getSnapshot().needsRefresh).toBe(false);
  await c.command('lifecycle','',{lifecycle:'active'});
  expect(submit).toHaveBeenCalledTimes(2);
  await c.dispose();
});

test.each([true,false])('a lost response checks the latest requested state without inventing a receipt, matching %s', async matches => {
  const c = setup();
  await c.select(home);
  const submit = jest.spyOn(c.api,'mutation').mockRejectedValue(new UnconfirmedChange());
  jest.mocked(c.api.runtime).mockResolvedValueOnce({...runtime,
    lifecycle: matches ? 'active' : 'shadow', applied:'shadow', eventSequence:12, configRevision:8});
  await c.command('lifecycle','',{lifecycle:'active'});
  expect(submit).toHaveBeenCalledTimes(1);
  expect(c.api.runtime).toHaveBeenCalledTimes(2);
  expect(c.getSnapshot().runtime?.eventSequence).toBe(12);
  expect(c.getSnapshot().runtime?.applied).toBe('shadow');
  if (matches) {
    expect(c.getSnapshot().error).toBeNull();
    expect(c.getSnapshot().commandStatus).toMatch(/matches/);
    expect(c.getSnapshot().commandStatus).not.toMatch(/accepted/);
  } else {
    expect(c.getSnapshot().error).toMatch(/confirm/);
    expect(c.getSnapshot().commandStatus).toBeNull();
  }
  await c.dispose();
});

test('credential rejection during an uncertain readback clears the view without repeating the action', async () => {
  const c = setup();
  await c.select(home);
  const submit = jest.spyOn(c.api,'mutation').mockRejectedValue(new UnconfirmedChange());
  jest.mocked(c.api.runtime).mockRejectedValueOnce(new ApiError(403,'Forbidden','forbidden'));
  await c.command('lifecycle','',{lifecycle:'active'});
  expect(submit).toHaveBeenCalledTimes(1);
  expect(c.getSnapshot().home).toBeNull();
  expect(c.getSnapshot().error).toContain('no longer available');
  await c.dispose();
});

test('an old confirmation does not run after a background and foreground round trip', async () => {
  const c = setup();
  await c.select(home);
  const ask = deferred<boolean>();
  const apply = jest.fn(async () => undefined);
  const pending = c.confirm(() => ask.promise, apply);
  await c.setForeground(false);
  await c.setForeground(true);
  ask.resolve(true);
  await pending;
  expect(apply).not.toHaveBeenCalled();
  await c.dispose();
});

test.each([true,false])('a revision conflict refreshes once without replay, latest configuration available %s', async available => {
  const c = setup();
  await c.select(home);
  const submit = jest.spyOn(c.api,'mutation').mockRejectedValue(new ApiError(409,'Refresh this property.','revision_conflict'));
  if (available) jest.mocked(c.api.runtime).mockResolvedValueOnce({...runtime,configRevision:12,eventSequence:22});
  else jest.mocked(c.api.runtime).mockRejectedValueOnce(new Error('private details'));
  await c.command('lifecycle','',{lifecycle:'active'});
  expect(c.api.runtime).toHaveBeenCalledTimes(2);
  expect(c.getSnapshot().needsRefresh).toBe(!available);
  expect(c.getSnapshot().commandStatus).toBeNull();
  expect(c.getSnapshot().error).not.toContain('private');
  if (available) {
    expect(c.getSnapshot().runtime?.configRevision).toBe(12);
    expect(c.getSnapshot().error).toMatch(/review/i);
  } else {
    expect(c.getSnapshot().error).toContain('Refresh');
    await c.command('lifecycle','',{lifecycle:'active'});
  }
  expect(submit).toHaveBeenCalledTimes(1);
  await c.dispose();
});

test('a lost stream pauses remote writes during reconnection, without changing local mapping access', async () => {
  const c = setup();
  await c.select(home);
  const stream = jest.mocked(watch).mock.lastCall;
  const submit = jest.spyOn(c.api,'mutation').mockResolvedValue({});
  const capture = jest.spyOn(c.mapping,'sync').mockResolvedValue();
  stream?.[3]('Live updates paused');
  await c.command('lifecycle','',{lifecycle:'active'});
  expect(submit).not.toHaveBeenCalled();
  await c.capture('sync');
  expect(capture).toHaveBeenCalledTimes(1);
  stream?.[3]('Connecting');
  await c.command('lifecycle','',{lifecycle:'active'});
  expect(submit).not.toHaveBeenCalled();
  stream?.[3]('Live');
  await c.command('lifecycle','',{lifecycle:'active'});
  expect(submit).toHaveBeenCalledTimes(1);
  jest.mocked(watch).mock.lastCall?.[3]('Live updates paused. Retry refresh.');
  await c.refresh();
  await c.command('lifecycle','',{lifecycle:'active'});
  expect(submit).toHaveBeenCalledTimes(2);
  await c.dispose();
});
