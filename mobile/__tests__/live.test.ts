jest.mock('../specs/NativeLumenPlatform', () => ({
  __esModule: true,
  default: {},
}));
import {acceptFrame, fromProto, watch} from '../src/live';
import {LiveEnvelope, RuntimeSnapshot} from '../src/generated/lumen_v2';
import {observeFreshness, parseRuntime} from '../src/models';
import {Api, ApiError} from '../src/api';
import {deferred, flush, memoryCredentials, response, runtimeWire} from './helpers';
const current = () => parseRuntime(runtimeWire());
const snapshot = (sequence = 4) =>
  RuntimeSnapshot.fromPartial({
    homeId: 'home',
    worldRevision: 1,
    configRevision: 2,
    eventSequence: sequence,
    lifecycle: 2,
    edge: {homeId: 'home', connected: true},
  });
const frame = (sequence = 4) =>
  LiveEnvelope.encode(
    LiveEnvelope.fromPartial({
      homeId: 'home',
      sequence,
      payload: {$case: 'runtimeSnapshot', value: snapshot(sequence)},
    }),
  ).finish();
test('binary correction history retains outcomes independently from section readings', () => {
  const wire = snapshot();
  const result = {correctionId: 'a'.repeat(43), requestedCount: 5, sectionId: 'hall',
    worldRevision: 1, status: 'rejected'};
  const parsed = fromProto({...wire, occupancyCorrections: [result]}, 'home');
  expect(parsed.corrections).toEqual([result]);
  expect(parsed.sections).toEqual([]);
  for (const change of [{status: 'done'}, {requestedCount: 10001}, {sectionId: ''}, {correctionId: 'bad'}]) {
    expect(() => fromProto({...wire, occupancyCorrections: [{...result, ...change}]}, 'home')).toThrow(/correction/);
  }
  expect(() => fromProto({...wire, occupancyCorrections: [result, result]}, 'home')).toThrow(/correction/);
});

test('pairing ages without events and an equal-cursor reconnect can confirm an expired offer', () => {
  const now = Date.now();
  const wire = snapshot();
  const edge = {homeId: 'home', diagnostic: 'pairing', connected: false, pairingExpiresAtUnixMs: now + 5000};
  const pending = fromProto(RuntimeSnapshot.fromPartial({...wire, edge}), 'home');
  expect(observeFreshness(pending, now + 4999)).toEqual({runtime: pending, nextAt: now + 5000});
  const expired = observeFreshness(pending, now + 5000);
  expect(expired.runtime.edge.state).toBe('unpaired');
  expect(expired.runtime.edge.pairingExpiresAt).toBeUndefined();
  expect(expired.runtime.eventSequence).toBe(pending.eventSequence);
  expect(expired.nextAt).toBeUndefined();
  const refresh = LiveEnvelope.encode(LiveEnvelope.fromPartial({
    homeId: 'home', sequence: wire.eventSequence, payload: {$case: 'runtimeSnapshot', value: {
      ...wire, edge: {homeId: 'home', connected: false, diagnostic: 'unpaired'},
    }},
  })).finish();
  expect(acceptFrame(refresh, pending)?.edge.state).toBe('unpaired');
});

test('valid binary snapshot advances with distinct revision counters', () => {
  expect(acceptFrame(frame(), current())).toMatchObject({
    eventSequence: 4,
    worldRevision: 1,
    configRevision: 2,
  });
});
test('binary snapshots retain the paired writer for count review', () => {
  const edge = (edgeId:string) => fromProto(RuntimeSnapshot.fromPartial({
    ...snapshot(), edge:{homeId:'home', connected:true, edgeId},
  }), 'home').edge;
  expect(edge('writer')).toMatchObject({id:'writer'});
  expect(edge('')).not.toHaveProperty('id');
});
test('binary snapshots carry a hold identity and a single release condition without inferring expiry', () => {
  const read = (extra: {overrideUntilEmpty?: boolean; overrideExpiresAtUnixMs?: number; wallSwitchReturn?: string}) => {
    const wire = RuntimeSnapshot.fromPartial({...snapshot(), lights:[{
      homeId:'home', lightId:'desk', name:'Desk', overrideMode:2, reported:1,
      overrideId:'held', wallSwitchReturn:'manual', ...extra,
    }]});
    return fromProto(RuntimeSnapshot.decode(RuntimeSnapshot.encode(wire).finish()), 'home').lights[0];
  };
  expect(read({overrideExpiresAtUnixMs:1000})).toMatchObject({overrideId:'held', overrideUntil:1000,
    mode:'forced_on', reported:'off',wallSwitchReturn:'manual'});
  expect(read({overrideUntilEmpty:true,wallSwitchReturn:'15m'})).toMatchObject({
    overrideUntil:'when_empty',wallSwitchReturn:'15m'});
  expect(read({})).not.toHaveProperty('overrideUntil');
  expect(() => read({overrideUntilEmpty:true,overrideExpiresAtUnixMs:123})).toThrow();
  expect(() => read({wallSwitchReturn:'never'})).toThrow();
});

test('binary snapshots expose all four assigned zone transitions without inventing missing readings', () => {
  const value = RuntimeSnapshot.fromPartial({
    ...snapshot(),
    zones: [1, 2, 3, 4].map((transition, index) => ({
      homeId: 'home', zoneId: 'z' + index, transition, activationReasons: ['direct_visibility'],
    })),
    lights: [{homeId: 'home', lightId: 'desk', name: 'Lamp', overrideMode: 1, reported: 2,
      zoneIds: ['z0', 'z1', 'z2', 'z3', 'missing']}],
  });
  const light = fromProto(value, 'home').lights[0];
  expect(light?.zones).toEqual([
    ...['off', 'turning_on', 'on', 'pending_off'].map((transition, index) => ({
      id: 'z' + index, name: 'z' + index, transition, reasons: ['direct_visibility'],
    })),
    {id: 'missing', name: 'missing'},
  ]);
  const zone = value.zones[0];
  if (!zone) throw new Error('Missing zone');
  expect(() => fromProto({...value, zones: [{...zone, transition: 0}]}, 'home')).toThrow();
  expect(() => fromProto({...value, zones: [{...zone, homeId: 'other'}]}, 'home')).toThrow();
});
test('live camera diagnostics accept only known codes on non-online reports', () => {
  const report = (diagnostic:string, connection = 4) => fromProto(RuntimeSnapshot.fromPartial({
    ...snapshot(), cameras:[{homeId:'home', cameraId:'cam', name:'Hall', connection, diagnostic}],
  }), 'home').cameras[0];
  expect(report('processing_busy')?.healthIssue).toBe('processing_busy');
  expect(report('inference_failed')?.healthIssue).toBe('inference_failed');
  for (const value of ['', 'constructor', 'unknown', 'rtsp://private.invalid']) {
    const camera = report(value);
    expect(camera?.healthIssue).toBeUndefined();
    if (value) expect(JSON.stringify(camera)).not.toContain(value);
  }
  expect(report('processing_busy', 3)?.healthIssue).toBeUndefined();
});
test('duplicates cannot regress accepted state', () => {
  expect(acceptFrame(frame(3), current())).toBeNull();
});
test('live zone search labels survive only at the same revisions without reusing a reading', () => {
  const initial = parseRuntime(runtimeWire({zones: [
    {id: 'z', name: 'Coffee table', transition: 'on', reasons: ['direct_visibility']},
    {id: 'spare', name: 'Reading nook', transition: 'off'},
  ]}));
  expect(initial.zoneReports?.get('spare')).toMatchObject({name: 'Reading nook', transition: 'off'});
  function update(sequence: number, worldRevision = 1, configRevision = 2, observed = true) {
    const value = RuntimeSnapshot.fromPartial({
      ...snapshot(sequence), worldRevision, configRevision,
      zones: observed ? [{homeId: 'home', zoneId: 'z', transition: 1}] : [],
      lights: [{homeId: 'home', lightId: 'desk', name: 'Lamp', overrideMode: 1, reported: 2, zoneIds: ['z']}],
    });
    return LiveEnvelope.encode(LiveEnvelope.fromPartial({
      homeId: 'home', sequence, payload: {$case: 'runtimeSnapshot', value},
    })).finish();
  }
  const next = acceptFrame(update(4), initial);
  if (!next) throw new Error('Missing live snapshot');
  expect(next.lights[0]?.zones).toEqual([{id: 'z', name: 'Coffee table', transition: 'off', reasons: []}]);
  expect(next.zoneReports?.has('spare')).toBe(false);
  expect(acceptFrame(update(5, 1, 2, false), next)?.zoneReports?.get('z')).toBeUndefined();
  const unassigned = fromProto(RuntimeSnapshot.fromPartial({
    ...snapshot(5), zones:[{homeId:'home',zoneId:'spare',transition:3}],
  }), 'home', next);
  expect(unassigned.lights).toEqual([]);
  expect(unassigned.zoneReports?.get('spare')).toEqual({
    id: 'spare', name: 'Reading nook', transition:'on', reasons:[],
  });
  expect(acceptFrame(update(5, 1, 2, false), next)?.lights[0]?.zones)
    .toEqual([{id: 'z', name: 'Coffee table'}]);
  expect(acceptFrame(update(5, 2), next)?.lights[0]?.zones[0]?.name).toBe('z');
  expect(acceptFrame(update(5, 1, 3), next)?.lights[0]?.zones[0]?.name).toBe('z');
  expect(fromProto(snapshot(), 'home', {...initial, homeId: 'other'}).zoneNames).toBeUndefined();
});
test('home mismatch and invalid enums fail closed', () => {
  expect(() => fromProto({...snapshot(), homeId: 'other'}, 'home')).toThrow();
  expect(() =>
    fromProto(
      {
        ...snapshot(),
        occupancy: [
          {
            homeId: 'home',
            sectionId: 's',
            name: 'Section',
            count: 1,
            confidence: 0,
            classification: 0,
            lastEvidenceMonotonicMs: 0,
            outdoorExpiryMonotonicMs: 0,
            inferredOccupancyEnabled: false,
          },
        ],
      },
      'home',
    ),
  ).toThrow();
});
test('incremental sequence gap requires resync', () => {
  const value = LiveEnvelope.fromPartial({
    homeId: 'home',
    sequence: 5,
    payload: {
      $case: 'runtimeEvent',
      value: {
        homeId: 'home',
        sequence: 5,
        worldRevision: 1,
        configRevision: 2,
        payload: {$case: 'snapshot', value: snapshot(5)},
      },
    },
  });
  expect(() =>
    acceptFrame(LiveEnvelope.encode(value).finish(), current()),
  ).toThrow('gap');
});
test('mismatched snapshot counters fail', () => {
  const value = LiveEnvelope.fromPartial({
    homeId: 'home',
    sequence: 5,
    payload: {$case: 'runtimeSnapshot', value: snapshot(4)},
  });
  expect(() =>
    acceptFrame(LiveEnvelope.encode(value).finish(), current()),
  ).toThrow('inconsistent');
});
test.each(['text', null, new Uint8Array([255])])(
  'malformed frame %p requires recovery',
  (data) => expect(() => acceptFrame(data, current())).toThrow(),
);
class Socket {
  static instances: Socket[] = [];
  protocol = 'lumen.v2.protobuf';
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: {data: unknown}) => void) | null = null;
  onclose: ((event: {code: number}) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    Socket.instances.push(this);
  }
  close() {
    this.onclose?.({code: 1000});
  }
}
// The fake implements only the events and properties used by watch. Calling
// the native constructor here would open a connection outside the fixture.
const TestSocket = Socket as unknown as typeof WebSocket;

test('short-lived connections back off for an hour and recover on progress or a steady subscription', async () => {
  jest.useFakeTimers();
  const original = global.WebSocket;
  global.WebSocket = TestSocket;
  Socket.instances = [];
  const api = new Api('https://control.test', memoryCredentials(), async () => 'id');
  const token = jest.spyOn(api, 'token').mockResolvedValue('token');
  const stop = watch(api, current(), jest.fn(), jest.fn());
  const advance = async (ms: number) => {
    jest.advanceTimersByTime(ms);
    await flush();
  };
  try {
    await flush();
    Socket.instances[0]?.onclose?.({code: 1011});
    await advance(1999);
    expect(token).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(token).toHaveBeenCalledTimes(2);
    let closed = 1;
    for (let second = 2; second < 3600; second += 2) {
      const ws = Socket.instances[closed];
      if (ws) {
        ws.onopen?.();
        ws.onclose?.({code: 1011});
        closed++;
      }
      await advance(2000);
    }
    expect(token).toHaveBeenCalledTimes(124);
    const restored = Socket.instances.at(-1);
    restored?.onopen?.();
    restored?.onmessage?.({data: frame(8)});
    restored?.onclose?.({code: 4401});
    await flush();
    expect(token).toHaveBeenLastCalledWith(true, 'token');
    await advance(2000);
    expect(Socket.instances).toHaveLength(125);
    expect(Socket.instances.at(-1)?.url).toContain('after_sequence=8');
    const idle = Socket.instances.at(-1);
    idle?.onopen?.();
    await advance(30_000);
    idle?.onclose?.({code: 1011});
    await advance(2000);
    expect(Socket.instances).toHaveLength(126);
    Socket.instances.at(-1)?.onopen?.();
    await advance(705_000);
    await advance(2000);
    expect(Socket.instances).toHaveLength(127);
    Socket.instances.at(-1)?.onclose?.({code: 1011});
    stop();
    await advance(800_000);
    expect(Socket.instances).toHaveLength(127);
  } finally {
    stop();
    global.WebSocket = original;
    jest.useRealTimers();
  }
});

test('failed HTTP recovery waits for a valid baseline before reconnecting', async () => {
  jest.useFakeTimers();
  const original = global.WebSocket;
  global.WebSocket = TestSocket;
  Socket.instances = [];
  const api = new Api('https://control.test', memoryCredentials(), async () => 'id');
  jest.spyOn(api, 'token').mockResolvedValue('token');
  const runtime = jest.spyOn(api, 'runtime').mockRejectedValue(new ApiError(503));
  const stop = watch(api, current(), jest.fn(), jest.fn());
  try {
    await flush();
    Socket.instances[0]?.onclose?.({code: 4403});
    await flush();
    for (let second = 0; second < 58; second += 2) {
      jest.advanceTimersByTime(2000);
      await flush();
    }
    expect(runtime).toHaveBeenCalledTimes(5);
    expect(Socket.instances).toHaveLength(1);
    runtime.mockResolvedValue(current());
    jest.advanceTimersByTime(2000);
    await flush();
    jest.advanceTimersByTime(2000);
    await flush();
    expect(Socket.instances[1]?.url).toContain('after_sequence=3');
  } finally {
    stop();
    global.WebSocket = original;
    jest.useRealTimers();
  }
});

test('resync blocks reconnect until HTTP baseline commits; dispose ignores late result', async () => {
  jest.useFakeTimers();
  const original = global.WebSocket;
  global.WebSocket = TestSocket;
  Socket.instances = [];
  const api = new Api(
    'https://control.test',
    memoryCredentials(),
    async () => 'id',
  );
  jest.spyOn(api, 'token').mockResolvedValue('token');
  const recovery = deferred<ReturnType<typeof current>>();
  jest.spyOn(api, 'runtime').mockReturnValue(recovery.promise);
  const update = jest.fn(),
    status = jest.fn();
  const stop = watch(api, current(), update, status);
  await flush();
  Socket.instances[0]?.onmessage?.({data: 'invalid'});
  await flush();
  jest.advanceTimersByTime(4000);
  await flush();
  expect(Socket.instances).toHaveLength(1);
  recovery.resolve({...current(), eventSequence: 8});
  await flush();
  jest.advanceTimersByTime(2000);
  await flush();
  expect(Socket.instances).toHaveLength(2);
  expect(Socket.instances[1]?.url).toContain('after_sequence=8');
  stop();
  jest.advanceTimersByTime(800000);
  expect(Socket.instances).toHaveLength(2);
  global.WebSocket = original;
  jest.useRealTimers();
});

test.each([undefined, 403, 404, 401, 503])(
  '4403 checks HTTP authorization before deciding recovery (%s)',
  async (failure) => {
    jest.useFakeTimers();
    const original = global.WebSocket;
    global.WebSocket = TestSocket;
    Socket.instances = [];
    try {
      const api = new Api('https://control.test', memoryCredentials(), async () => 'id');
      jest.spyOn(api, 'token').mockResolvedValue('token');
      const probe = jest.spyOn(api, 'runtime');
      if (failure === undefined) probe.mockResolvedValue({...current(), eventSequence: 8});
      else probe.mockRejectedValue(ApiError.response(failure, JSON.stringify({error: {
        code: failure === 401 ? 'invalid_refresh_token' : failure === 403 ? 'forbidden' : 'home_not_found',
      }})));
      const update = jest.fn(), status = jest.fn(), denied = jest.fn();
      const stop = watch(api, current(), update, status, denied);
      await flush();
      Socket.instances[0]?.onclose?.({code: 4403});
      await flush();
      expect(probe).toHaveBeenCalledWith('home');
      jest.advanceTimersByTime(2000);
      await flush();
      if (failure === undefined) {
        expect(denied).not.toHaveBeenCalled();
        expect(Socket.instances).toHaveLength(2);
        expect(Socket.instances[1]?.url).toContain('after_sequence=8');
      } else if (failure === 503) {
        expect(denied).not.toHaveBeenCalled();
        expect(probe).toHaveBeenCalledTimes(2);
        expect(Socket.instances).toHaveLength(1);
      } else {
        expect(denied).toHaveBeenCalledWith(expect.objectContaining({status: failure}));
        expect(Socket.instances).toHaveLength(1);
        expect(status).toHaveBeenLastCalledWith(
          failure === 401 ? 'Sign in again.' : 'Access to this property was revoked.',
        );
      }
      stop();
    } finally {
      global.WebSocket = original;
      jest.useRealTimers();
    }
  },
);

test.each([false, true])('token refresh recovers from a network loss and stops on explicit rejection (%s)', async rejected => {
  jest.useFakeTimers();
  const original = global.WebSocket;
  global.WebSocket = TestSocket;
  Socket.instances = [];
  let stop: (() => void) | undefined;
  try {
    const api = new Api('https://control.test', memoryCredentials(), async () => 'id');
    const error = rejected ? ApiError.response(401, '{"error":{"code":"invalid_refresh_token"}}') : new Error('offline');
    jest.spyOn(api, 'token').mockResolvedValueOnce('token').mockRejectedValueOnce(error).mockResolvedValue('new');
    const status = jest.fn(), denied = jest.fn();
    stop = watch(api, current(), jest.fn(), status, denied);
    await flush();
    Socket.instances[0]?.onclose?.({code: 4401});
    await flush();
    expect(status).toHaveBeenLastCalledWith(rejected ? 'Sign in again.' : 'Live updates paused');
    jest.advanceTimersByTime(2000);
    await flush();
    expect(Socket.instances).toHaveLength(rejected ? 1 : 2);
    if (rejected) expect(denied).toHaveBeenCalledWith(error);
    else expect(denied).not.toHaveBeenCalled();
  } finally {
    stop?.();
    global.WebSocket = original;
    jest.useRealTimers();
  }
});

test('expired stream token refreshes through HTTP and reconnects with new token', async () => {
  jest.useFakeTimers();
  const original = global.WebSocket;
  global.WebSocket = TestSocket;
  Socket.instances = [];
  let stop: (() => void) | undefined;
  try {
    const fetcher = jest.fn()
      .mockResolvedValueOnce(response({}, 401))
      .mockResolvedValueOnce(response({access_token: 'new', refresh_token: 'next'}))
      .mockResolvedValueOnce(response(runtimeWire({event_sequence: 8})));
    const api = new Api('https://control.test', memoryCredentials({
      lumen_session_endpoint: 'https://control.test',
      lumen_access_token: 'old',
      lumen_refresh_token: 'refresh',
    }), async () => 'id', fetcher);
    const update = jest.fn();
    stop = watch(api, current(), update, jest.fn());
    await flush();
    Socket.instances[0]?.onclose?.({code: 4403});
    for (let i = 0; i < 5; i++) await flush();
    expect(fetcher.mock.calls[1]?.[0]).toContain('/auth/refresh');
    expect(fetcher.mock.calls[2]?.[1].headers.authorization).toBe('Bearer new');
    expect(update).toHaveBeenCalledWith(expect.objectContaining({eventSequence: 8}));
    jest.advanceTimersByTime(2000);
    await flush();
    expect(Socket.instances).toHaveLength(2);
    expect(Socket.instances[1]?.url).toContain('after_sequence=8');
  } finally {
    stop?.();
    global.WebSocket = original;
    jest.useRealTimers();
  }
});

test('stopping during authorization recovery ignores the late snapshot', async () => {
  jest.useFakeTimers();
  const original = global.WebSocket;
  global.WebSocket = TestSocket;
  Socket.instances = [];
  try {
    const api = new Api('https://control.test', memoryCredentials(), async () => 'id');
    jest.spyOn(api, 'token').mockResolvedValue('token');
    const pending = deferred<ReturnType<typeof current>>();
    jest.spyOn(api, 'runtime').mockReturnValue(pending.promise);
    const update = jest.fn(), status = jest.fn();
    const stop = watch(api, current(), update, status);
    await flush();
    Socket.instances[0]?.onclose?.({code: 4403});
    await flush();
    stop();
    const statusCount = status.mock.calls.length;
    pending.resolve({...current(), eventSequence: 8});
    await flush();
    jest.advanceTimersByTime(4000);
    await flush();
    expect(update).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledTimes(statusCount);
    expect(Socket.instances).toHaveLength(1);
  } finally {
    global.WebSocket = original;
    jest.useRealTimers();
  }
});

test('binary snapshots preserve applied mode, health, cloud consent, uncertainty and cleared light causes', () => {
  const message = RuntimeSnapshot.fromPartial({
    ...snapshot(),appliedLifecycle:3,appliedConfigRevision:1,lifecycleStatus:'queued',
    cameras:[{homeId:'home',cameraId:'camera',name:'Patio',connection:3,
      observedAtUnixMs:21234,lastFrameAtUnixMs:1234,cloudInferenceEnabled:true,
      cloudInferenceActive:false,eyeCalibrated:true,calibrationStatus:'applied'}],
    occupancy:[{homeId:'home',sectionId:'entry',name:'Entry',count:3,
      confidence:2,classification:1,uncertainCount:0,coverageUncertain:true,
      coverage:'blind',inferredOccupancyEnabled:false}],
    lights:[{homeId:'home',lightId:'lamp',name:'Lamp',reported:1,overrideMode:1,
      connected:true,lastReason:'',managed:true,entityId:'light.lamp'}],
  });
  const encoded = LiveEnvelope.encode(LiveEnvelope.fromPartial({
    homeId:'home',sequence:4,payload:{$case:'runtimeSnapshot',value:message},
  })).finish();
  const initial = fromProto(message,'home');
  const light = initial.lights[0];
  if (!light) throw new Error('Missing fixture');
  expect(acceptFrame(encoded,{...current(),lights:[{...light,reason:'sightline'}]})).toMatchObject({
    lifecycle:'shadow',applied:'active',appliedRevision:1,lifecycleStatus:'queued',
    cameras:[{healthAt:21234,observedAt:1234,cloudEnabled:true,cloudActive:false,eyeCalibrated:true}],
    sections:[{uncertain:true,uncertainCount:0,count:3,coverageUncertain:true,coverage:'blind',inferred:false}],
    lights:[{reason:'none',entity:'light.lamp',managed:true}],
  });
});

test('binary calibration reports keep absent, floor-only and confirmed eye fits distinct', () => {
  const message = RuntimeSnapshot.fromPartial({
    ...snapshot(),
    cameras: [undefined, false, true].map((eyeCalibrated, index) => ({
      homeId: 'home', cameraId: 'camera-' + index, name: 'Camera', connection: 3, calibrated: true,
      eyeCalibrated, calibrationStatus: index === 2 ? 'queued' : 'applied', lastFrameAtUnixMs: 1234,
    })),
  });
  const encoded = LiveEnvelope.encode(LiveEnvelope.fromPartial({
    homeId: 'home', sequence: 4, payload: {$case: 'runtimeSnapshot', value: message},
  })).finish();
  const cameras = acceptFrame(encoded, current())?.cameras;
  expect(cameras?.map(camera => camera.eyeCalibrated)).toEqual([undefined, false, true]);
  expect(cameras?.[2]?.calibration).toBe('queued');
});

test('a full snapshot may renew an unchanged cursor’s lease without replaying device state', () => {
  const baseline = current();
  const wire = RuntimeSnapshot.fromPartial({...snapshot(3),lifecycle:3,
    edge:{homeId:'home',connected:true,observedAtUnixMs:1000,leaseExpiresAtUnixMs:61000}});
  const encoded = LiveEnvelope.encode(LiveEnvelope.fromPartial({
    homeId:'home',sequence:3,payload:{$case:'runtimeSnapshot',value:wire},
  })).finish();
  const renewed = acceptFrame(encoded,baseline);
  expect(renewed).toMatchObject({lifecycle:'shadow',eventSequence:3,edge:{expiresAt:61000}});
  if (!renewed) throw new Error('Missing renewal');
  expect(acceptFrame(encoded,renewed)).toBeNull();
});
