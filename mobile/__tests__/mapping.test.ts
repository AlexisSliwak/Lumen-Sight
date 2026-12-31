jest.mock('../specs/NativeLumenPlatform', () => ({
  __esModule: true,
  default: {},
}));
import {Buffer} from 'buffer';
import {Mapping} from '../src/mapping';
import {completionDetail, readPreview} from '../src/mapping-contract';
import type {PassSummary} from '../src/spool';
import {edgeKeys} from '../src/pairing';
import {nativeRequest, type Requester} from '../src/api';
import {platform} from '../src/platform';
import {
  deferred,
  flush,
  memoryCredentials,
  nativeFixture,
  response,
} from './helpers';
function uploadResponse(url: string) {
  return url.endsWith('/start')
    ? {home_id: 'home', capture_id: url.split('/').at(-2), state: 'open', next_sequence: 0}
    : {};
}
async function setup() {
  const f = nativeFixture(),
    credentials = memoryCredentials();
  const keys = await edgeKeys(f.native, 'home');
  await credentials.write(keys.endpoint, 'https://edge.test');
  await credentials.write(keys.token, 'edge-token');
  const fetcher = jest.fn<ReturnType<Requester>, Parameters<Requester>>(
    async () => response({}, 503),
  );
  const mapping = new Mapping(f.native, credentials, jest.fn(), fetcher);
  await mapping.select('home');
  await flush();
  return {...f, credentials, fetcher, mapping};
}
const event = (id: string, sequence = 0) => ({
  type: 'frame',
  capture_id: id,
  frame_id: `frame${sequence}`,
  sequence,
  rgb_bytes: Buffer.from([1, 2, 3]).toString('base64'),
  depth_bytes: '',
  timestamp_ns: 123,
  metadata: {metric_depth: false, pose_confidence: 0},
});

test.each(['capabilities', 'journal'])('disposal during %s initialization cannot retain a native listener', async (stage) => {
  const f = nativeFixture(), original = f.native.invoke, pending = deferred<unknown>();
  const notify = jest.fn();
  f.native.invoke = async (op, args) => {
    if ((stage === 'capabilities' && op === 'capture.capabilities') ||
        (stage === 'journal' && op === 'filesystem.read')) return pending.promise;
    return original(op, args);
  };
  const mapping = new Mapping(f.native, memoryCredentials(), notify, jest.fn());
  const selecting = mapping.select('home');
  await flush();
  await mapping.dispose();
  pending.resolve(stage === 'capabilities' ? {camera_available: true} : null);
  await selecting;
  const before = notify.mock.calls.length;
  f.emit({type: 'status', state: 'capturing', detail: 'Late native event'});
  expect(notify).toHaveBeenCalledTimes(before);
  expect(f.native.subscribe).not.toHaveBeenCalled();
});

test('disposed mapping cannot initialize or select another home', async () => {
  const f = nativeFixture();
  const mapping = new Mapping(f.native, memoryCredentials(), jest.fn(), jest.fn());
  await mapping.dispose();
  await mapping.initialize();
  await mapping.select('home');
  await expect(mapping.start('home')).rejects.toThrow();
  expect(f.native.subscribe).not.toHaveBeenCalled();
  expect(f.native.invoke).not.toHaveBeenCalled();
});

test('normal mapping disposal removes its listener exactly once', async () => {
  const f = nativeFixture(), unsubscribe = jest.fn();
  f.native.subscribe = jest.fn(() => unsubscribe);
  const mapping = new Mapping(f.native, memoryCredentials(), jest.fn(), jest.fn());
  await mapping.initialize();
  await mapping.dispose();
  await mapping.dispose();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});
test('persists startup frames before native start completes', async () => {
  const f = await setup(),
    original = f.native.invoke,
    ready = deferred<unknown>();
  f.native.invoke = async (op, args) => {
    if (op === 'capture.startPass') {
      f.emit(event(String(args?.capture_id)));
      return ready.promise;
    }
    return original(op, args);
  };
  const start = f.mapping.start('home');
  await flush();
  await flush();
  expect(f.mapping.spool.pending).toBe(1);
  ready.resolve(null);
  await start;
  await f.mapping.finish(false);
  expect(f.mapping.active).toBeNull();
  expect(f.mapping.spool.passes[0]?.state).toBe('finished');
  expect(f.mapping.spool.pending).toBe(1);
});
test('cancel during native startup deletes the captured pass', async () => {
  const f = await setup(),
    original = f.native.invoke,
    ready = deferred<unknown>();
  f.native.invoke = async (op, args) => {
    if (op === 'capture.startPass') return ready.promise;
    if (op === 'capture.cancelPass') ready.reject(new Error('cancelled'));
    return original(op, args);
  };
  const start = f.mapping.start('home'),
    rejected = expect(start).rejects.toThrow('cancelled');
  await flush();
  await f.mapping.cancel();
  await rejected;
  expect(f.mapping.active).toBeNull();
  expect(f.mapping.spool.passes).toEqual([]);
});
test('finish interrupts a pending native startup', async () => {
  const f = await setup(),
    original = f.native.invoke,
    ready = deferred<unknown>();
  f.native.invoke = async (op, args) => {
    if (op === 'capture.startPass') {
      f.emit(event(String(args?.capture_id)));
      return ready.promise;
    }
    if (op === 'capture.stopPass') ready.reject(new Error('stopped'));
    return original(op, args);
  };
  const start = f.mapping.start('home'),
    rejected = expect(start).rejects.toThrow('stopped');
  await flush();
  await f.mapping.finish(false);
  await rejected;
  expect(f.mapping.active).toBeNull();
  expect(f.mapping.spool.passes[0]?.state).toBe('finished');
});
test('finish fences startup while camera permission is still pending', async () => {
  const f = await setup(),
    original = f.native.invoke,
    permission = deferred<unknown>();
  const invoke = jest.fn(async (op: string, args?: Record<string, unknown>) =>
    op === 'capture.requestCameraPermission'
      ? permission.promise
      : original(op, args),
  );
  f.native.invoke = invoke;
  const start = f.mapping.start('home'),
    rejected = expect(start).rejects.toThrow('changed');
  await flush();
  const finished = f.mapping.finish(false);
  permission.resolve(true);
  await rejected;
  await finished;
  expect(invoke).not.toHaveBeenCalledWith(
    'capture.startPass',
    expect.anything(),
  );
  expect(f.mapping.spool.passes).toEqual([]);
});
test('late frames from another pass never enter storage', async () => {
  const f = await setup();
  await f.mapping.start('home');
  f.emit(event('old-pass'));
  await flush();
  expect(f.mapping.spool.pending).toBe(0);
  await f.mapping.finish(false);
  f.emit(event('old-pass'));
  await flush();
  expect(f.mapping.spool.pending).toBe(0);
});
test('missing edge pairing blocks native camera startup', async () => {
  const f = await setup();
  await f.credentials.delete((await edgeKeys(f.native, 'home')).token);
  await expect(f.mapping.start('home')).rejects.toThrow();
  expect(f.native.invoke).not.toHaveBeenCalledWith(
    'capture.startPass',
    expect.anything(),
  );
});
test.each([[401, 'unauthorized'], [403, 'mobile_scope_denied']] as const)(
  'an explicit local rejection (%s) blocks the camera across restart and keeps saved frames',
  async (status, code) => {
    const f = await setup();
    const pass = await f.mapping.spool.start('home');
    await f.mapping.spool.append(pass.capture_id, 'pending', 0, Uint8Array.of(1), {});
    await f.mapping.spool.finish(pass.capture_id);
    f.fetcher.mockResolvedValue(response({error: {code}}, status));
    await f.mapping.checkCapabilities('home');
    await expect(f.mapping.start('home')).rejects.toThrow(/pair this phone again/i);
    await f.mapping.sync();
    expect(f.mapping.statusDetail).toMatch(/pair this phone again/i);
    expect(f.mapping.pairingRejected).toBe(true);
    await f.mapping.dispose();
    const restart = new Mapping(f.native, f.credentials, jest.fn(), f.fetcher);
    await restart.select('home');
    await restart.sync();
    await expect(restart.start('home')).rejects.toThrow(/pair this phone again/i);
    expect(restart.passes('home')).toMatchObject([{capture_id: pass.capture_id, pending_frames: 1}]);
    expect(f.native.invoke).not.toHaveBeenCalledWith('capture.startPass', expect.anything());
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    expect(await f.credentials.read((await edgeKeys(f.native, 'home')).token)).toBe('edge-token');
    await restart.dispose();
  },
);

test('a rejected upload stops native recording and keeps the encrypted pass for a new pairing', async () => {
  const f = await setup();
  const entered = deferred<void>(), denied = deferred<Response>();
  f.fetcher.mockImplementationOnce(async () => { entered.resolve(); return denied.promise; });
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  await entered.promise;
  f.emit(event(id));
  await flush();
  denied.resolve(response({error: {code: 'unauthorized'}}, 401));
  await f.mapping.sync();
  await flush();
  expect(f.mapping.active).toBeNull();
  expect(f.mapping.pairingRejected).toBe(true);
  expect(f.mapping.passes('home')).toMatchObject([{capture_id: id, pending_frames: 1}]);
  expect(f.native.invoke).toHaveBeenCalledWith('capture.stopPass');
  await f.mapping.sync();
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  const keys = await edgeKeys(f.native, 'home');
  await f.mapping.replacePairing('home', async () => {
    await f.credentials.write(keys.token, 'replacement');
    await f.credentials.write(keys.expiry, new Date(Date.now() + 60_000).toISOString());
  });
  expect(f.mapping.pairingRejected).toBe(false);
  await f.mapping.sync();
  expect(f.fetcher.mock.calls[1]?.[1].headers).toMatchObject({authorization: 'Bearer replacement'});
  await f.mapping.dispose();
});

test.each([401, 403, 503])('a gateway error (%s) leaves offline mapping available', async status => {
  const f = await setup();
  f.fetcher.mockResolvedValue(response({}, status));
  await f.mapping.checkCapabilities('home');
  await f.mapping.start('home');
  await f.mapping.sync();
  expect(f.mapping.active).toBeTruthy();
  expect(f.mapping.pairingRejected).toBe(false);
  await f.mapping.dispose();
});

test.each(['first', 'last'] as const)('a denial arriving %s survives another controller check on the same grant', async order => {
  const f = await setup();
  const denied = deferred<Response>(), offline = deferred<Response>();
  f.fetcher.mockReturnValueOnce(denied.promise).mockReturnValueOnce(offline.promise);
  const original = f.mapping.checkCapabilities('home');
  await flush();
  const next = f.mapping.checkCapabilities('home');
  await flush();
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  if (order === 'last') {
    offline.reject(new Error('no connection'));
    await next;
  }
  denied.resolve(response({error: {code: 'unauthorized'}}, 401));
  await original;
  if (order === 'first') offline.reject(new Error('no connection'));
  await next;
  expect(f.mapping.statusDetail).toMatch(/pair this phone again/i);
  await expect(f.mapping.start('home')).rejects.toThrow(/pair this phone again/i);
  expect(f.native.invoke).not.toHaveBeenCalledWith('capture.startPass', expect.anything());
  await f.mapping.dispose();
});

test('a late denial after switching properties retires only the original grant', async () => {
  const f = await setup();
  const denied = deferred<Response>();
  f.fetcher.mockReturnValueOnce(denied.promise);
  const original = f.mapping.checkCapabilities('home');
  await flush();
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  const other = await edgeKeys(f.native, 'other');
  await f.credentials.write(other.endpoint, 'https://another.test');
  await f.credentials.write(other.token, 'different');
  await f.mapping.select('other');
  denied.resolve(response({error: {code: 'mobile_scope_denied'}}, 403));
  await original;
  expect(f.mapping.statusDetail).toBe('');
  await expect(f.mapping.access('other')).resolves.toMatchObject({token: 'different'});
  await f.mapping.select('home');
  await expect(f.mapping.start('home')).rejects.toThrow(/pair this phone again/i);
  expect(f.native.invoke).not.toHaveBeenCalledWith('capture.startPass', expect.anything());
  await f.mapping.dispose();
});

test('a late controller rejection cannot disable a replacement pairing', async () => {
  const f = await setup();
  const denied = deferred<Response>();
  f.fetcher.mockReturnValueOnce(denied.promise);
  const checking = f.mapping.checkCapabilities('home');
  await flush();
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  const keys = await edgeKeys(f.native, 'home');
  await f.mapping.replacePairing('home', () => f.credentials.write(keys.token, 'fresh'));
  denied.resolve(response({error: {code: 'unauthorized'}}, 401));
  await checking;
  await expect(f.mapping.access('home')).resolves.toMatchObject({token: 'fresh'});
  expect(f.mapping.pairingRejected).toBe(false);
  await f.mapping.dispose();
});

test('a failed rejection marker still blocks capture and explains how to retire the pairing', async () => {
  const f = await setup();
  jest.spyOn(f.credentials, 'write').mockRejectedValueOnce(new Error('locked'));
  f.fetcher.mockResolvedValueOnce(response({error: {code: 'unauthorized'}}, 401));
  await f.mapping.checkCapabilities('home');
  await expect(f.mapping.start('home')).rejects.toThrow(/pair this phone again/i);
  expect(f.mapping.statusDetail).toContain('Forget this pairing');
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  await f.mapping.dispose();
});
test('invalid frame sequence stops capture without advancing durable sequence', async () => {
  const f = await setup();
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('missing active');
  f.emit({...event(id), sequence: 9});
  await flush();
  await flush();
  expect(f.mapping.spool.pending).toBe(0);
  expect(f.mapping.spool.passes).toEqual([]);
  expect(f.fetcher.mock.calls.some(([url]) => url.endsWith('/finish'))).toBe(false);
  expect(f.mapping.active).toBeNull();
});
test('home switch preserves pending frames scoped to their original home', async () => {
  const f = await setup();
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('missing');
  f.emit(event(id));
  await flush();
  await f.mapping.select('other');
  expect(f.mapping.spool.passes[0]).toMatchObject({home_id: 'home', state: 'interrupted'});
  expect(f.mapping.spool.pending).toBe(1);
  expect(
    f.fetcher.mock.calls.every((call) => call[0].includes('/homes/home/')),
  ).toBe(true);
});
test('upload packs real bytes and deletes only after exact local edge ACK', async () => {
  const f = await setup();
  f.fetcher.mockImplementation(async (url, options) => {
    if (url.endsWith('/complete')) {
      const body: unknown = JSON.parse(String(options.body));
      return response({...Object(body), home_id: 'home', accepted: true});
    }
    if (url.endsWith('/finish')) {
      return response({...JSON.parse(String(options.body)), home_id: 'home', state: 'complete'});
    }
    return response(uploadResponse(url));
  });
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('missing');
  f.emit(event(id));
  await flush();
  await f.mapping.finish();
  expect(f.mapping.spool.pending).toBe(0);
  expect(f.mapping.spool.passes).toEqual([]);
  const chunk = f.fetcher.mock.calls.find((call) =>
    call[0].includes('/chunks/'),
  );
  const sent = chunk?.[1].body;
  if (!sent || typeof sent === 'string' || !('base64' in sent)) throw new Error('Missing binary frame');
  expect(Uint8Array.from(Buffer.from(sent.base64, 'base64'))).toEqual(
    new Uint8Array([0, 0, 0, 3, 0, 0, 0, 0, 1, 2, 3]),
  );
  expect(
    f.fetcher.mock.calls.every((call) =>
      call[0].startsWith('https://edge.test/'),
    ),
  ).toBe(true);
});

// The real controller requires at least one frame before it can issue a completion.
async function withAcknowledgedFrame(mapping: Mapping) {
  await mapping.start('home');
  await mapping.sync();
  const id = mapping.active;
  if (!id) throw new Error('Missing pass');
  await acknowledgeTestFrame(mapping, id);
}
async function acknowledgeTestFrame(mapping: Mapping, id: string) {
  await mapping.spool.append(id, 'test-frame', 0, Uint8Array.of(1), {});
  const frame = mapping.spool.nextFrame(id);
  if (!frame) throw new Error('Missing frame');
  const pass = {home_id:'home',capture_id:id};
  await mapping.spool.acknowledge(pass, frame, {
    ...pass, accepted:true,frame_id:frame.frame_id,sequence:0,
    chunk_hashes:frame.chunks.map(chunk => chunk.plain_sha256),
  });
}

test('retry resumes an already uploaded pass after reconstruction failed before its receipt', async () => {
  const f = await setup();
  let finishes = 0;
  let available = false;
  f.fetcher.mockImplementation(async (url, options) => {
    const body = JSON.parse(String(options.body));
    if (url.endsWith('/finish')) {
      finishes++;
      if (!available) return response({}, 503);
      return response({...body, home_id: 'home', state: 'complete',
        reconstruction: {decision: 'pending', reasons: ['more_depth_required']}});
    }
    return response({...body, home_id: 'home', next_sequence: body.acknowledged_frames, state: finishes ? 'complete' : 'open'});
  });
  await withAcknowledgedFrame(f.mapping);
  const id = f.mapping.active;
  await f.mapping.finish();
  expect(f.mapping.spool.summaries).toEqual([expect.objectContaining({capture_id: id, state: 'finished', pending_frames: 0})]);
  expect(f.mapping.detail).toContain('Upload paused');
  const attempts = finishes;
  available = true;
  await f.mapping.sync();
  expect(finishes).toBe(attempts + 1);
  expect(f.mapping.spool.summaries).toEqual([]);
  expect(f.mapping.detail).toContain('more_depth_required');
  expect(jest.mocked(f.native.invoke).mock.calls.filter(([op]) => op === 'capture.startPass')).toHaveLength(1);
});

test.each([
  [['insufficient_frames','insufficient_evidence_span','unstable_pose'],/30 qualified frames spanning at least 3 seconds.*track/i],
  [['confidence_below_threshold'],/tracking/i],
  [['rgb_pose_quality_insufficient'],/pose tracking/i],
  [['rgb_multiview_baseline_insufficient'],/viewpoint|move/i],
  [['rgb_multiview_scale_quality_failed'],/viewpoint|overlap/i],
  [['rgb_photometric_consistency_failed'],/lighting/i],
  [['rgb_depth_inference_failed'],/controller/i],
  [['metric_depth_unavailable'],/metric depth/i],
] as const)('a terminal quality result %j gives actionable advice for the next pass', (reasons,advice) => {
  const detail = completionDetail({reconstruction:{decision:'pending',reasons}});
  expect(detail).toMatch(/World unchanged.*new pass/i);
  expect(detail).toMatch(advice);
  for (const reason of reasons) expect(detail).not.toContain(reason);
});

test('unknown controller details stay private even when mixed with known quality failures', () => {
  const detail = completionDetail({reconstruction:{decision:'reject',
    reasons:['not a public reason','insufficient_frames','insufficient_evidence_span']}});
  expect(detail).not.toContain('not a public reason');
  expect(detail.match(/30 qualified frames/g)).toHaveLength(1);
});

test.each([
  ['commit', [], 'World updated to revision 4. Cloud synchronization queued.'],
  ['pending', ['rgb_pose_quality_insufficient'], 'World unchanged. Start a new pass. Use a phone with pose tracking and wait for a steady pose before moving.'],
  ['reject', ['protected_geometry'], 'World unchanged. Mapping rejected: protected_geometry.'],
] as const)('shows the edge reconstruction %s outcome after finishing', async (decision, reasons, detail) => {
  const f = await setup();
  f.fetcher.mockImplementation(async (url, options) => response(url.endsWith('/finish') ? {
    ...JSON.parse(String(options.body)), home_id: 'home', state: 'complete',
    reconstruction: {decision, reasons, world_revision: 4, cloud_sync: 'queued'},
  } : uploadResponse(url)));
  await withAcknowledgedFrame(f.mapping);
  await f.mapping.finish();
  expect(f.mapping.detail).toBe(detail);
  expect(f.mapping.spool.summaries).toEqual([]);
});

test.each([
  {home_id: 'other'}, {capture_id: 'other'}, {state: 'open'},
  {reconstruction: {decision: 'unknown', reasons: []}},
  {reconstruction: {decision: 'commit', reasons: [], world_revision: -1, cloud_sync: 'complete'}},
])('retains the finished pass for retry after an invalid completion %p', async (invalid) => {
  const f = await setup();
  f.fetcher.mockImplementation(async (url, options) => response(url.endsWith('/finish') ? {
    ...JSON.parse(String(options.body)), home_id: 'home', state: 'complete', ...invalid,
  } : uploadResponse(url)));
  await withAcknowledgedFrame(f.mapping);
  await f.mapping.finish();
  expect(f.mapping.spool.summaries).toHaveLength(1);
  expect(f.mapping.detail).toContain('Upload paused');
  f.fetcher.mockImplementation(async (url, options) => response(url.endsWith('/finish') ? {
    ...JSON.parse(String(options.body)), home_id: 'home', state: 'complete',
  } : {...uploadResponse(url),next_sequence:1}));
  await f.mapping.sync();
  expect(f.mapping.spool.summaries).toEqual([]);
  expect(f.mapping.detail).toBe('Pass uploaded. The edge did not report a reconstruction result.');
});

test('a completion from a previous property cannot replace the current mapping status', async () => {
  const f = await setup(), completed = deferred<Response>(), finishing = deferred<void>();
  f.fetcher.mockImplementation(async (url) => {
    if (url.endsWith('/finish')) { finishing.resolve(); return completed.promise; }
    return response(uploadResponse(url));
  });
  await withAcknowledgedFrame(f.mapping);
  const id = f.mapping.active;
  const finish = f.mapping.finish();
  await finishing.promise;
  const select = f.mapping.select('other');
  f.mapping.detail = 'Other property';
  completed.resolve(response({home_id: 'home', capture_id: id, state: 'complete', final_sequence: 1,
    reconstruction: {decision: 'pending', reasons: ['insufficient_depth']}}));
  await Promise.all([finish, select]);
  expect(f.mapping.detail).toBe('Other property');
  expect(f.mapping.spool.summaries).toEqual([]);
});

test('a failed upload from a previous property cannot replace the current mapping status', async () => {
  const f = await setup(), completed = deferred<Response>(), finishing = deferred<void>();
  f.fetcher.mockImplementation(async (url) => {
    if (url.endsWith('/finish')) { finishing.resolve(); return completed.promise; }
    return response(uploadResponse(url));
  });
  await withAcknowledgedFrame(f.mapping);
  const finish = f.mapping.finish();
  await finishing.promise;
  const select = f.mapping.select('other');
  f.mapping.detail = 'Other property';
  completed.reject(new Error('Old edge unavailable'));
  await Promise.all([finish, select]);
  expect(f.mapping.detail).toBe('Other property');
  expect(f.mapping.spool.summaries).toHaveLength(1);
});

test.each(['failed', 'error'])('terminal camera %s finishes the matching pass and preserves pending frames', async (state) => {
  const f = await setup();
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('missing');
  f.emit(event(id));
  await flush();
  f.emit({type: 'status', state, capture_id: id});
  await flush();
  await flush();
  expect(f.mapping.active).toBeNull();
  expect(f.mapping.spool.passes[0]).toMatchObject({state: 'finished', next_sequence: 1});
  expect(f.mapping.spool.pending).toBe(1);
  expect(f.mapping.detail).toContain('camera became unavailable');
  await f.mapping.start('home');
  expect(f.mapping.active).not.toBe(id);
  await f.mapping.finish(false);
});

test('late or unscoped terminal camera events cannot stop another pass', async () => {
  const f = await setup();
  await f.mapping.start('home');
  await f.mapping.sync();
  const id = f.mapping.active;
  const detail = f.mapping.detail;
  f.emit({type: 'status', state: 'failed', capture_id: 'old'});
  f.emit({type: 'status', state: 'failed'});
  await flush();
  expect(f.mapping.active).toBe(id);
  expect(f.mapping.detail).toBe(detail);
  await f.mapping.finish(false);
});

test('terminal camera failure interrupts native startup without leaving an active pass', async () => {
  const f = await setup(), original = f.native.invoke, ready = deferred<unknown>();
  f.native.invoke = async (op, args) => {
    if (op === 'capture.startPass') {
      f.emit(event(String(args?.capture_id)));
      return ready.promise;
    }
    if (op === 'capture.stopPass') ready.reject(new Error('camera unavailable'));
    return original(op, args);
  };
  const start = f.mapping.start('home');
  const rejected = expect(start).rejects.toThrow('camera unavailable');
  await flush();
  await flush();
  expect(f.mapping.spool.pending).toBe(1);
  f.emit({type: 'status', state: 'failed', capture_id: f.mapping.active});
  await rejected;
  await flush();
  await flush();
  expect(f.mapping.active).toBeNull();
  expect(f.mapping.spool.passes[0]?.state).toBe('finished');
});

test('delayed failure shutdown cannot stop a later pass or overwrite its status', async () => {
  const f = await setup(), original = f.native.invoke, stopped = deferred<unknown>();
  await f.mapping.start('home');
  await f.mapping.sync();
  let delayStop = true;
  f.native.invoke = async (op, args) => {
    if (op === 'capture.stopPass' && delayStop) {
      delayStop = false;
      return stopped.promise;
    }
    return original(op, args);
  };
  f.emit({type: 'status', state: 'failed', capture_id: f.mapping.active});
  await flush();
  let finished = false;
  const finish = f.mapping.finish(false).then(() => { finished = true; });
  await flush();
  expect(finished).toBe(false);
  stopped.resolve(null);
  await finish;
  await f.mapping.start('home');
  await f.mapping.sync();
  const id = f.mapping.active, detail = f.mapping.detail;
  await flush();
  expect(f.mapping.active).toBe(id);
  expect(f.mapping.detail).toBe(detail);
  await f.mapping.finish(false);
});

test('delayed camera diagnostics cannot replace another pass or property status', async () => {
  const f = await setup();
  await f.mapping.start('home');
  const oldId = f.mapping.active;
  const delayed = () => f.emit({type: 'status', state: 'degraded',
    capture_id: oldId, detail: 'Old camera encoding failed'});
  await f.mapping.finish(false);
  await f.mapping.start('home');
  await f.mapping.sync();
  const detail = f.mapping.detail;
  delayed();
  expect(f.mapping.detail).toBe(detail);
  f.emit({type: 'status', state: 'degraded', capture_id: f.mapping.active,
    detail: 'Current camera needs more light'});
  expect(f.mapping.detail).toBe('Current camera needs more light');
  await f.mapping.select('another-home');
  await f.mapping.sync();
  const selectedDetail = f.mapping.detail;
  delayed();
  expect(f.mapping.detail).toBe(selectedDetail);
  expect(f.mapping.active).toBeNull();
  f.emit({type: 'status', state: 'preparing', detail: 'Camera setup guidance'});
  expect(f.mapping.detail).toBe('Camera setup guidance');
  await f.mapping.dispose();
});

test('terminal failure while capabilities are pending cannot report capture startup success', async () => {
  const f = await setup(), original = f.native.invoke, capabilities = deferred<unknown>();
  f.native.invoke = async (op, args) =>
    op === 'capture.capabilities' ? capabilities.promise : original(op, args);
  const start = f.mapping.start('home');
  const rejected = expect(start).rejects.toThrow('changed');
  await flush();
  f.emit({type: 'status', state: 'failed', capture_id: f.mapping.active});
  capabilities.resolve({camera_available: true});
  await rejected;
  await flush();
  await flush();
  expect(f.mapping.active).toBeNull();
  expect(f.mapping.detail).not.toBe('Capturing real device frames');
});
test.each(['frame', 'pass', 'home'] as const)(
  'keeps both encrypted frames when completion acknowledges another %s and drains on matching retry',
  async (scope) => {
    const {mapping, fetcher, files} = await setup();
    const first = await mapping.spool.start('home');
    const other = scope === 'frame' ? first :
      await mapping.spool.start(scope === 'home' ? 'another-home' : 'home');
    const otherSequence = scope === 'frame' ? 1 : 0;
    const otherFrame = scope === 'frame' ? 'second' : 'first';
    // Across passes, even the frame ID, sequence and payload hash can coincide.
    const bytes = Uint8Array.of(1);
    await mapping.spool.append(first.capture_id, 'first', 0, bytes, {});
    await mapping.spool.append(other.capture_id, otherFrame, otherSequence, bytes, {});
    await mapping.spool.finish(first.capture_id);
    await mapping.spool.finish(other.capture_id);
    const before = new Map(files);
    let mismatch = true;
    fetcher.mockImplementation(async (url, options) => {
      if (url.endsWith('/complete')) {
        const body = JSON.parse(String(options.body));
        return response({
          ...body, accepted: true, home_id: mismatch ? other.home_id : first.home_id,
          ...(mismatch ? {capture_id: other.capture_id, frame_id: otherFrame, sequence: otherSequence} : {}),
        });
      }
      if (url.endsWith('/finish'))
        return response({...JSON.parse(String(options.body)), home_id: first.home_id, state: 'complete'});
      return response(uploadResponse(url));
    });
    await mapping.sync();
    expect(mapping.spool.pending).toBe(2);
    expect(files).toEqual(before);
    expect(mapping.detail).toContain('Upload paused');
    mismatch = false;
    await mapping.sync();
    expect(mapping.spool.pending).toBe(scope === 'home' ? 1 : 0);
    expect(mapping.spool.summaries.map(p => p.home_id)).toEqual(scope === 'home' ? ['another-home'] : []);
    await mapping.dispose();
  },
);

test.each([400, 409])('a capture rejected with %i cannot starve another pass after restart', async (status) => {
  const f = await setup();
  const first = await f.mapping.spool.start('home');
  const second = await f.mapping.spool.start('home');
  for (const pass of [first, second]) {
    await f.mapping.spool.append(pass.capture_id, 'frame', 0, Uint8Array.of(1), {});
    await f.mapping.spool.finish(pass.capture_id);
  }
  await f.mapping.dispose();
  let rejectFirst = true;
  f.fetcher.mockImplementation(async (url, options) => {
    if (rejectFirst && url.includes(first.capture_id)) return response({}, status);
    if (url.endsWith('/complete'))
      return response({...JSON.parse(String(options.body)), accepted: true, home_id: 'home'});
    if (url.endsWith('/finish'))
      return response({...JSON.parse(String(options.body)), state: 'complete', home_id: 'home'});
    return response(uploadResponse(url));
  });
  const restored = new Mapping(f.native, f.credentials, jest.fn(), f.fetcher);
  await restored.select('home');
  await restored.sync();
  expect(restored.spool.summaries).toMatchObject([{capture_id: first.capture_id, pending_frames: 1}]);
  expect(restored.detail).toContain('rejected');
  rejectFirst = false;
  await restored.sync();
  expect(restored.spool.summaries).toEqual([]);
  await restored.dispose();
});

test('saved upload remedies stay with their pass, and retrying one does not replay its siblings', async () => {
  const {mapping, fetcher, files} = await setup();
  const first = await mapping.spool.start('home'), second = await mapping.spool.start('home');
  await mapping.spool.append(first.capture_id, 'frame', 0, Uint8Array.of(5), {});
  await mapping.spool.finish(first.capture_id);
  await acknowledgeTestFrame(mapping, second.capture_id);
  await mapping.spool.finish(second.capture_id);
  const initial = new Map(files);
  fetcher.mockResolvedValueOnce(response({error:{code:'capture_expired',message:'private endpoint'}},410))
    .mockResolvedValueOnce(response({error:{code:'capture_gap',message:'private details'}},409));
  await mapping.sync();
  expect(mapping.uploadProblems.get(first.capture_id)).toContain('expired');
  expect(mapping.uploadProblems.get(second.capture_id)).toContain('Check the world in Studio');
  expect(mapping.detail).toMatch(/rejected 2 capture passes/);
  expect(mapping.detail).not.toMatch(/expired|private|missing earlier frames/);
  expect(files).toEqual(initial);
  fetcher.mockClear();
  fetcher.mockImplementation(async (url, options) => {
    if (url.endsWith('/finish')) return response({...JSON.parse(String(options.body)),home_id:'home',state:'complete'});
    return response({},500);
  });
  await mapping.resolvePass('home', second.capture_id, 'retry');
  expect(fetcher.mock.calls.map(([url]) => url.split('/').slice(-2))).toEqual([[second.capture_id,'finish']]);
  expect(mapping.uploadProblems.has(second.capture_id)).toBe(false);
  expect(mapping.uploadProblems.get(first.capture_id)).toContain('expired');
  expect(mapping.savedPasses).toMatchObject([{capture_id:first.capture_id,pending_frames:1}]);
  const remaining = mapping.savedPasses[0];
  if (!remaining) throw new Error('Missing saved pass');
  await mapping.discardSavedPass(remaining);
  expect(mapping.uploadProblems.size).toBe(0);
  await mapping.dispose();
});

test.each([404, 409])('a finish refusal (%i) directly after the last ACK explains that the final result is unknown', async status => {
  const {mapping,fetcher} = await setup();
  const pass = await mapping.spool.start('home');
  await mapping.spool.append(pass.capture_id, 'frame', 0, Uint8Array.of(5), {});
  await mapping.spool.finish(pass.capture_id);
  fetcher.mockImplementation(async (url,options) => {
    if (url.endsWith('/complete')) return response({...JSON.parse(String(options.body)),accepted:true,home_id:'home'});
    if (url.endsWith('/finish')) return response({error:{code:status === 404 ? 'not_found' : 'capture_gap'}},status);
    return response(uploadResponse(url));
  });
  await mapping.resolvePass('home',pass.capture_id,'retry');
  expect(mapping.savedPasses).toMatchObject([{pending_frames:0,next_sequence:1,state:'finished'}]);
  expect(mapping.uploadProblems.get(pass.capture_id)).toContain('Check the world in Studio');
  expect(mapping.detail).not.toContain('missing earlier frames');
  await mapping.replacePairing('home',async () => undefined);
  expect(mapping.uploadProblems.size).toBe(0);
  expect(mapping.savedPasses).toHaveLength(1);
  await mapping.dispose();
});

async function finishAfterBackgrounding() {
  const {mapping,fetcher,emit} = await setup();
  const sending = deferred<void>(), acknowledge = deferred<void>();
  const finishing = deferred<void>(), receipt = deferred<Response>();
  fetcher.mockImplementation(async (url,options) => {
    if (url.endsWith('/complete')) {
      sending.resolve();
      await acknowledge.promise;
      return response({...JSON.parse(String(options.body)),accepted:true,home_id:'home'});
    }
    if (url.endsWith('/finish')) {
      finishing.resolve();
      return receipt.promise;
    }
    return response(uploadResponse(url));
  });
  await mapping.start('home');
  await mapping.sync();
  const id = mapping.active;
  if (!id) throw new Error('Missing active pass');
  emit(event(id));
  await sending.promise;
  const uploading = mapping.sync();
  await mapping.background();
  expect(mapping.savedPasses).toMatchObject([{capture_id:id,state:'finished',pending_frames:1}]);
  acknowledge.resolve();
  await finishing.promise;
  expect(mapping.savedPasses).toMatchObject([{capture_id:id,state:'finished',pending_frames:0}]);
  return {mapping,fetcher,id,receipt,uploading};
}

test.each([404,409])('a late frame ACK after backgrounding keeps the failed finish (%i) visible until receipt-only retry', async status => {
  const {mapping,fetcher,id,receipt,uploading} = await finishAfterBackgrounding();
  receipt.resolve(response({},status));
  await uploading;
  expect(mapping.uploadProblems.get(id)).toContain('Check the world in Studio');
  expect(mapping.savedPasses).toMatchObject([{capture_id:id,state:'finished',pending_frames:0}]);
  fetcher.mockClear();
  fetcher.mockResolvedValueOnce(response({home_id:'home',capture_id:id,state:'complete',final_sequence:1}));
  await mapping.resolvePass('home',id,'retry');
  expect(fetcher.mock.calls.map(([url]) => url.split('/').slice(-2))).toEqual([[id,'finish']]);
  expect(mapping.uploadProblems.size).toBe(0);
  expect(mapping.savedPasses).toEqual([]);
  await mapping.dispose();
});

test.each(['other',null])('a failed background finish cannot surface after the selected property becomes %s', async home => {
  const {mapping,receipt,uploading,id} = await finishAfterBackgrounding();
  const leaving = mapping.select(home);
  receipt.resolve(response({error:{code:'capture_gap'}},409));
  await Promise.all([uploading,leaving]);
  expect(mapping.uploadProblems.size).toBe(0);
  expect(mapping.detail).toBe('');
  expect(mapping.savedPasses).toMatchObject([{capture_id:id,home_id:'home',state:'finished',pending_frames:0}]);
  await mapping.dispose();
});

test('per-pass retry preserves interruption, scope, pauses and preview approval', async () => {
  const {mapping, fetcher} = await setup();
  const finished = await mapping.spool.start('home');
  const interrupted = await mapping.spool.start('home');
  const foreign = await mapping.spool.start('home','https://second.test');
  for (const pass of [finished,interrupted,foreign]) {
    await mapping.spool.append(pass.capture_id, 'frame', 0, Uint8Array.of(5), {});
    await mapping.spool.finish(pass.capture_id,pass === interrupted ? 'interrupted' : 'finished');
  }
  await mapping.setUploadsPaused('home',true);
  await expect(mapping.resolvePass('home',finished.capture_id,'retry')).rejects.toThrow(/resume uploads/i);
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(response({},503));
  await mapping.setUploadsPaused('home',false);
  expect(mapping.uploadProblems.get(finished.capture_id)).toContain('temporarily unavailable');
  fetcher.mockClear();
  for (const id of [foreign.capture_id,interrupted.capture_id,'no-such-pass'])
    await expect(mapping.resolvePass('home',id,'retry')).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockImplementation(async (url, options) => {
    if (url.endsWith('/complete')) return response({...JSON.parse(String(options.body)),accepted:true,home_id:'home'});
    if (url.endsWith('/finish')) return response({...JSON.parse(String(options.body)),home_id:'home',state:'review',
      reconstruction:{decision:'pending',world_revision:0,review_digest:'b'.repeat(64),qualified_frames:1,voxel_count:1,
        preview_points:[[0,0,0]]}});
    return response(uploadResponse(url));
  });
  await mapping.resolvePass('home',finished.capture_id,'retry');
  expect(fetcher.mock.calls.every(([url]) => url.includes('/' + finished.capture_id + '/'))).toBe(true);
  expect(fetcher.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['start','0','complete','finish']);
  expect(mapping.previews.has(finished.capture_id)).toBe(true);
  expect(mapping.uploadProblems.size).toBe(0);
  await expect(mapping.resolvePass('home',finished.capture_id,'retry')).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(mapping.spool.pending).toBe(2);
  await mapping.dispose();
});

test('an old saved pass failure cannot replace or populate another property’s upload status', async () => {
  const {mapping,fetcher} = await setup();
  const pass = await mapping.spool.start('home');
  await mapping.spool.append(pass.capture_id, 'frame', 0, Uint8Array.of(7), {});
  await mapping.spool.finish(pass.capture_id);
  const pending = deferred<Response>(), started = deferred<void>();
  fetcher.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
  const retry = mapping.resolvePass('home', pass.capture_id, 'retry');
  await started.promise;
  const leaving = mapping.select('other');
  pending.resolve(response({error:{code:'capture_expired'}}, 410));
  await Promise.all([retry,leaving]);
  expect(mapping.uploadProblems.size).toBe(0);
  expect(mapping.detail).toBe('');
  expect(mapping.spool.pending).toBe(1);
  await mapping.dispose();
});

test.each([401, 403, 429, 503])('a shared failure with %i pauses the batch after the first request', async (status) => {
  const f = await setup();
  for (let i = 0; i < 2; i++) {
    const pass = await f.mapping.spool.start('home');
    await f.mapping.spool.append(pass.capture_id, 'frame', 0, Uint8Array.of(1), {});
    await f.mapping.spool.finish(pass.capture_id);
  }
  f.fetcher.mockImplementation(async () => response({}, status));
  await f.mapping.sync();
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  expect(f.mapping.spool.summaries).toHaveLength(2);
  expect(f.mapping.detail).toContain('Upload paused');
  await f.mapping.dispose();
});

test('only decrypts the chunk being sent and retries all chunks after a failed PUT', async () => {
  const f = await setup();
  const pass = await f.mapping.spool.start('home');
  const chunkSize = 512 * 1024;
  const payload = new Uint8Array(chunkSize * 2 + 1);
  payload[0] = 1; payload[chunkSize] = 2; payload[2 * chunkSize] = 3;
  await f.mapping.spool.append(pass.capture_id, 'frame', 0, payload, {});
  await f.mapping.spool.finish(pass.capture_id);

  const order: string[] = [];
  const original = f.native.invoke;
  f.native.invoke = async (op, args) => {
    if (op === 'crypto.decrypt') order.push('decrypt');
    return original(op, args);
  };
  let offline = true;
  f.fetcher.mockImplementation(async (url, options) => {
    if (options.method === 'PUT') {
      order.push('put-' + url.split('/').pop());
      if (offline) return response({}, 503);
    }
    if (url.endsWith('/complete'))
      return response({...JSON.parse(String(options.body)), accepted: true, home_id: 'home'});
    if (url.endsWith('/finish'))
      return response({...JSON.parse(String(options.body)), state: 'complete', home_id: 'home'});
    return response(uploadResponse(url));
  });
  await f.mapping.sync();
  expect(order).toEqual(['decrypt', 'put-0']);
  expect(f.mapping.spool.pending).toBe(1);
  offline = false;
  order.length = 0;
  await f.mapping.sync();
  expect(order).toEqual(['decrypt', 'put-0', 'decrypt', 'put-1', 'decrypt', 'put-2']);
  expect(f.mapping.spool.summaries).toEqual([]);
  await f.mapping.dispose();
});

test('replays finish after losing the response and restarting without sending acknowledged bytes again', async () => {
  const f = await setup();
  const pass = await f.mapping.spool.start('home');
  await f.mapping.spool.append(pass.capture_id, 'frame', 0, Uint8Array.of(1), {});
  await f.mapping.spool.finish(pass.capture_id);
  const receipt = {home_id: 'home', capture_id: pass.capture_id, state: 'complete',
    next_sequence: 1, final_sequence: 1};
  let committed = false;
  f.fetcher.mockImplementation(async (url, options) => {
    if (url.endsWith('/complete'))
      return response({...JSON.parse(String(options.body)), accepted: true, home_id: 'home'});
    if (url.endsWith('/finish')) {
      if (committed) return response(receipt);
      committed = true;
      throw new Error('response lost');
    }
    return response(committed ? receipt : uploadResponse(url));
  });
  await f.mapping.sync();
  expect(f.mapping.spool.summaries).toMatchObject([{capture_id: pass.capture_id, state: 'finished', pending_frames: 0}]);
  await f.mapping.dispose();
  f.fetcher.mockClear();
  const restored = new Mapping(f.native, f.credentials, jest.fn(), f.fetcher);
  await restored.select('home');
  await restored.sync();
  expect(restored.spool.summaries).toEqual([]);
  expect(f.fetcher.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['finish']);
  expect(JSON.parse(String(f.fetcher.mock.calls[0]?.[1].body))).toEqual({
    capture_id: pass.capture_id, final_sequence: 1, review: true,
  });
  await restored.dispose();
});

test.each(['credentials', 'chunk response'] as const)('read-only selection fences an upload awaiting %s', async (stage) => {
  const f = await setup();
  const pass = await f.mapping.spool.start('home');
  await f.mapping.spool.append(pass.capture_id, 'frame', 0, Uint8Array.of(1), {});
  await f.mapping.spool.finish(pass.capture_id);
  const waiting = deferred<void>(), resume = deferred<void>();
  if (stage === 'credentials') {
    const original = f.mapping.access.bind(f.mapping);
    jest.spyOn(f.mapping, 'access').mockImplementationOnce(async (home) => {
      waiting.resolve();
      await resume.promise;
      return original(home);
    });
  }
  f.fetcher.mockImplementation(async (url, options) => {
    if (stage === 'chunk response' && options.method === 'PUT') {
      waiting.resolve();
      await resume.promise;
    }
    return response(uploadResponse(url));
  });
  const uploading = f.mapping.sync();
  await waiting.promise;
  const deselected = f.mapping.select(null);
  resume.resolve();
  await Promise.all([deselected, uploading]);
  expect(f.fetcher.mock.calls.map(([url]) => url.split('/').pop())).toEqual(
    stage === 'credentials' ? [] : ['start', '0'],
  );
  expect(f.mapping.spool.summaries).toMatchObject([{capture_id: pass.capture_id, pending_frames: 1}]);
  await f.mapping.dispose();
});

test('full and partial chunks reach native HTTP unchanged with their verified digests', async () => {
  const f = await setup();
  const size = 512 * 1024;
  const data = Buffer.alloc(size + 5, 0xa5);
  const pass = await f.mapping.spool.start('home');
  await f.mapping.spool.append(pass.capture_id, 'frame', 0, data, {});
  await f.mapping.spool.finish(pass.capture_id);
  const frame = f.mapping.spool.nextFrame(pass.capture_id);
  if (!frame) throw new Error('Missing frame');
  const invoke = jest.spyOn(platform, 'invoke').mockImplementation(async (operation, args) => {
    if (operation !== 'http.request') throw new Error('Unexpected bridge call');
    const url = String(args?.url);
    let reply: unknown = uploadResponse(url);
    if (url.endsWith('/complete') || url.endsWith('/finish')) {
      const request: unknown = JSON.parse(Buffer.from(String(args?.body), 'base64').toString('utf8'));
      reply = {...Object(request), home_id: 'home',
        ...(url.endsWith('/complete') ? {accepted: true} : {state: 'complete'})};
    }
    return {status: 200, body: Buffer.from(JSON.stringify(reply)).toString('base64')};
  });
  try {
    f.fetcher.mockImplementation(nativeRequest);
    await f.mapping.sync();
    const chunks = invoke.mock.calls.filter(([, args]) => args?.method === 'PUT');
    expect(chunks).toHaveLength(2);
    for (const [index, descriptor] of frame.chunks.entries()) {
      expect(chunks[index]?.[1]).toMatchObject({
        body: data.subarray(index * size, (index + 1) * size).toString('base64'),
        headers: {'x-lumen-chunk-sha256': descriptor.plain_sha256},
      });
    }
    expect(f.mapping.spool.pending).toBe(0);
  } finally {
    invoke.mockRestore();
    await f.mapping.dispose();
  }
});

test('a chunk corrupted after the previous PUT is reported and cannot complete the frame', async () => {
  const f = await setup();
  const pass = await f.mapping.spool.start('home');
  await f.mapping.spool.append(pass.capture_id, 'frame', 0, new Uint8Array(512 * 1024 + 1), {});
  await f.mapping.spool.finish(pass.capture_id);
  const frame = f.mapping.spool.nextFrame(pass.capture_id);
  if (!frame?.chunks[1]) throw new Error('Missing second chunk');
  const path = 'capture-spool/' + frame.chunks[1].file;
  f.fetcher.mockImplementation(async (url) => {
    if (url.endsWith('/chunks/0')) f.files.set(path, Buffer.from('corrupt').toString('base64'));
    return response(uploadResponse(url));
  });
  await f.mapping.sync();
  expect(f.fetcher.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['start', '0']);
  expect(f.mapping.detail).toContain('integrity check');
  expect(f.mapping.spool.pending).toBe(1);
  expect(f.files.has(path)).toBe(true);
  await f.mapping.dispose();
});

test('cancelling another property while a camera is still stopping cannot erase the old pass', async () => {
  const f = await setup();
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  f.emit(event(id));
  await flush();
  const stopping = deferred<void>(), stopped = deferred<void>();
  const original = f.native.invoke;
  f.native.invoke = jest.fn(async (op, args) => {
    if (op === 'capture.stopPass') {
      stopping.resolve();
      await stopped.promise;
    }
    return original(op, args);
  });
  const selecting = f.mapping.select('other');
  await stopping.promise;
  expect(f.mapping.capturing('other')).toBe(false);
  await f.mapping.cancel('other');
  stopped.resolve();
  await selecting;
  expect(f.native.invoke).not.toHaveBeenCalledWith('capture.cancelPass');
  expect(f.fetcher.mock.calls.some(([url]) => url.endsWith('/cancel'))).toBe(false);
  expect(f.mapping.passes('home')).toMatchObject([{capture_id:id, pending_frames:1, state:'interrupted'}]);
  expect(f.mapping.passes('other')).toEqual([]);
});

test('a selection change during a delayed edge cancellation fences local deletion', async () => {
  const f = await setup();
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  f.emit(event(id));
  await flush();
  const request = deferred<void>(), answer = deferred<Response>();
  f.fetcher.mockImplementation(async url => {
    if (url.endsWith('/cancel')) {
      request.resolve();
      return answer.promise;
    }
    return response({},503);
  });
  const cancelling = f.mapping.cancel('home');
  await request.promise;
  const selecting = f.mapping.select('other');
  answer.resolve(response({home_id:'home', capture_id:id, state:'cancelled'}));
  await Promise.all([cancelling, selecting]);
  expect(f.mapping.passes('home')).toMatchObject([{capture_id:id, pending_frames:1, state:'interrupted'}]);
  expect(f.mapping.active).toBeNull();
});

test('the same home identifier on another coordinator cannot recover, upload or discard a private pass', async () => {
  const f = await setup();
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  f.emit(event(id));
  await flush();
  await f.mapping.dispose();
  const fetcher = jest.fn();
  const other = new Mapping(f.native, f.credentials, jest.fn(), fetcher, 'https://other.test/path');
  await other.select('home');
  await other.sync();
  expect(other.passes('home')).toEqual([]);
  expect(other.spool.pending).toBe(1);
  await expect(other.start('home')).rejects.toThrow('Pair the local edge');
  await expect(other.resolvePass('home',id,'discard')).rejects.toThrow('changed');
  expect(other.spool.pending).toBe(1);
  expect(fetcher).not.toHaveBeenCalled();
  await other.dispose();
  const restored = new Mapping(f.native, f.credentials, jest.fn(), f.fetcher);
  await restored.select('home');
  expect(restored.passes('home')).toMatchObject([{capture_id:id,pending_frames:1}]);
  await restored.dispose();
});

test.each([
  [410,'capture_expired','expired on the controller'],
  [409,'capture_gap','missing earlier frames'],
  [401,'expired','Pair this phone again'],
  [503,'unavailable','temporarily unavailable'],
] as const)('preserves an encrypted tail on %s and explains recovery', async (status,code,detail) => {
  const f = await setup();
  f.fetcher.mockImplementation(async (url, options) => {
    if (url.endsWith('/complete')) return response({
      ...JSON.parse(String(options.body)),home_id:'home',accepted:true,
    });
    return response(uploadResponse(url));
  });
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  f.emit(event(id));
  await flush();
  await f.mapping.sync();
  expect(f.mapping.spool.pending).toBe(0);
  f.fetcher.mockResolvedValue(response({},503));
  f.emit(event(id,1));
  await flush();
  await f.mapping.finish(false);
  await f.mapping.dispose();
  f.fetcher.mockClear();
  f.fetcher.mockResolvedValue(response({error:{code,message:'private diagnostic'}},status));
  const resumed = new Mapping(f.native,f.credentials,jest.fn(), f.fetcher);
  await resumed.select('home');
  await resumed.sync();
  expect(resumed.passes('home')).toMatchObject([{pending_frames:1,next_sequence:2}]);
  expect(f.fetcher.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['start']);
  expect(JSON.parse(String(f.fetcher.mock.calls[0]?.[1].body))).toEqual({
    capture_id:id,first_sequence:0,acknowledged_frames:1,
  });
  expect(resumed.detail).toContain(detail);
  expect(resumed.detail).not.toContain('private diagnostic');
  await resumed.dispose();
});

test.each([
  {home_id:'other'}, {capture_id:'other'}, {next_sequence:3}, {next_sequence:undefined},
  {state:'cancelled'}, {state:'complete'}, {frame_count:4}, {next_sequence:1,frame_count:0},
])('refuses an unrelated or unverifiable start checkpoint %p before sending bytes', async invalid => {
  const f = await setup();
  f.fetcher.mockImplementation(async url => response({...uploadResponse(url), ...invalid}));
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  f.emit(event(id));
  await flush();
  await f.mapping.finish();
  expect(f.fetcher.mock.calls.every(([url]) => url.endsWith('/start'))).toBe(true);
  expect(f.mapping.spool.pending).toBe(1);
});

test('lost finalization ACK replays exactly one frame and requires all hashes again', async () => {
  const f = await setup();
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  f.emit(event(id));
  await flush();
  await f.mapping.finish(false);
  let valid = false;
  const frameIds: string[] = [];
  f.fetcher.mockImplementation(async (url, options) => {
    if (url.endsWith('/start')) return response({...uploadResponse(url),next_sequence:1});
    if (url.includes('/chunks/')) return response({});
    const body = JSON.parse(String(options.body));
    if (url.endsWith('/complete')) {
      frameIds.push(body.frame_id);
      return response({...body, home_id:'home', accepted:true,
        chunk_hashes:valid ? body.chunk_hashes : ['0'.repeat(64)]});
    }
    return response({...body,home_id:'home',state:'complete'});
  });
  await f.mapping.sync();
  expect(f.mapping.spool.pending).toBe(1);
  valid = true;
  await f.mapping.sync();
  expect(frameIds).toEqual(['frame0','frame0']);
  expect(f.mapping.spool.pending).toBe(0);
  expect(f.mapping.passes('home')).toEqual([]);
});

test('a survey mark belongs to the next steady frame and cannot be advanced by lost tracking', async () => {
  const f = await setup();
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  const marker = {world_revision:3, position_m:[1,2,3] as [number,number,number]};
  const tracked = (n:number) => ({...event(id,n),metadata:{
    pose_confidence:1,pose_transform_column_major:[1,0,0,0,0,1,0,0,0,0,1,0,n,0,0,1],
  }});
  expect(() => f.mapping.mark('home',marker)).toThrow('steady');
  f.emit(tracked(0));
  await flush();
  expect(f.mapping.tracked).toBe(true);
  expect(() => f.mapping.mark('other',marker)).toThrow('steady');
  f.mapping.mark('home',marker);
  expect(() => f.mapping.mark('home',marker)).toThrow('steady');
  f.emit(event(id,1));
  await flush();
  expect(f.mapping.surveyCount).toBe(0);
  expect(f.mapping.surveyWaiting).toBe(false);
  f.emit(tracked(2));
  await flush();
  f.emit(tracked(3));
  f.mapping.mark('home',marker);
  f.emit(tracked(4));
  await f.mapping.finish(false);
  expect(f.mapping.surveyCount).toBe(1);
  expect(f.mapping.spool.passes[0]?.frames.map(frame => frame.metadata.survey_anchor))
    .toEqual([undefined,undefined,undefined,undefined,marker]);
});

test('a stale capability reply cannot replace the next property’s mapping instructions', async () => {
  const f = await setup();
  const reply = {home_id:'home', world_revision:3, rgb_depth_fallback:true,
    registration_required:true,active_lease:false};
  f.fetcher.mockResolvedValueOnce(response(reply));
  await f.mapping.checkCapabilities('home');
  expect(f.mapping.status).toEqual({worldRevision:3,fallback:true,registrationRequired:true,activeLease:false});
  const pending = deferred<Response>();
  f.fetcher.mockReturnValueOnce(pending.promise);
  const query = f.mapping.checkCapabilities('home');
  await flush();
  await f.mapping.select('other');
  pending.resolve(response(reply));
  await query;
  expect(f.mapping.status).toBeNull();
  expect(f.mapping.statusDetail).toBe('');
});

test.each(['apply','discard'] as const)('review waits for explicit %s and survives reconnect', async action => {
  const f = await setup();
  let digest = 'a'.repeat(64);
  const approved: string[] = [];
  f.fetcher.mockImplementation(async (url, options) => {
    if (url.includes('/chunks/')) return response({});
    const body = JSON.parse(String(options.body));
    const identity = {capture_id:body.capture_id,home_id:'home'};
    if (url.endsWith('/start')) return response({...identity,state:body.acknowledged_frames > 0 ? 'complete' : 'open',
      next_sequence:body.acknowledged_frames});
    if (url.endsWith('/complete')) return response({...body,...identity,accepted:true});
    if (url.endsWith('/discard')) return response({...identity,state:'discarded'});
    if (!body.review) throw new Error('Missing review');
    if (body.review_digest) approved.push(body.review_digest);
    return response({...identity,final_sequence:body.final_sequence,
      ...(body.review_digest === digest ? {state:'complete',reconstruction:{
        decision:'commit',reasons:[],world_revision:4,cloud_sync:'queued',
      }} : {state:'review',reconstruction:{
        decision:'pending',world_revision:3,review_digest:digest,qualified_frames:1,voxel_count:3,
        registration_error_m:0.01,preview_points:[[1,2,3],[2,2,4]],
      }})});
  });
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  f.emit(event(id));
  await f.mapping.finish();
  const first = digest;
  expect(f.mapping.previews.get(id)).toMatchObject({digest,base:3,frames:1,voxels:3,errorM:0.01,
    points:[[1,2,3],[2,2,4]]});
  expect(approved).toEqual([]);
  await f.mapping.select(null);
  expect(f.mapping.previews.size).toBe(0);
  await f.mapping.select('home');
  await f.mapping.sync();
  expect(f.mapping.previews.get(id)?.digest).toBe(first);
  digest = 'b'.repeat(64);
  await f.mapping.resolvePass('home',id,'apply',first);
  expect(f.mapping.previews.get(id)?.digest).toBe(digest);
  await expect(f.mapping.resolvePass('home', id, action, first)).rejects.toThrow('changed');
  expect(f.mapping.passes('home')).toHaveLength(1);
  await f.mapping.resolvePass('home',id,action,digest);
  expect(approved).toEqual(action === 'apply' ? [first,digest] : [first]);
  expect(f.mapping.passes('home')).toEqual([]);
  expect(f.mapping.detail).toContain(action === 'apply' ? 'revision 4' : 'discarded');
});

async function emitNextFrame(f: Awaited<ReturnType<typeof setup>>, id: string, sequence: number) {
  await jest.advanceTimersByTimeAsync(200);
  f.emit(event(id, sequence));
  await jest.advanceTimersByTimeAsync(0);
}

test.each([503, 409])('a minute of fast %i responses preserves every frame and permits immediate manual retry', async status => {
  jest.useFakeTimers();
  try {
    const f = await setup();
    f.fetcher.mockImplementation(async () => response({}, status));
    await f.mapping.start('home');
    const id = f.mapping.active;
    if (!id) throw new Error('Missing pass');
    await flush();
    for (let sequence = 0; sequence < 300; sequence++) {
      await emitNextFrame(f, id, sequence);
      if (!sequence) expect(f.fetcher).toHaveBeenCalledTimes(2);
    }
    expect(f.mapping.spool.pending).toBe(300);
    expect(f.fetcher).toHaveBeenCalledTimes(10);
    expect(f.fetcher.mock.calls.every(([url]) => url.endsWith('/start'))).toBe(true);

    const received: number[] = [];
    f.fetcher.mockImplementation(async (url, options) => {
      if (url.endsWith('/complete')) {
        const body = JSON.parse(String(options.body));
        received.push(body.sequence);
        return response({...body, home_id: 'home', accepted: true});
      }
      return response(uploadResponse(url));
    });
    await f.mapping.sync();
    expect(received).toEqual(Array.from({length: 300}, (_, index) => index));
    expect(f.mapping.spool.pending).toBe(0);
    await f.mapping.dispose();
  } finally {
    jest.useRealTimers();
  }
});

test('a fresh start receipt cannot hide repeated chunk failures, and a durable frame restores quick retries', async () => {
  jest.useFakeTimers();
  try {
    const f = await setup();
    let chunks = 0, accepted = 0;
    f.fetcher.mockImplementation(async (url, options) => {
      if (url.endsWith('/start')) return response({...uploadResponse(url), next_sequence: accepted});
      if (url.includes('/chunks/')) return response({}, ++chunks === 3 ? 200 : 503);
      accepted++;
      return response({...JSON.parse(String(options.body)), home_id: 'home', accepted: true});
    });
    await f.mapping.start('home');
    const id = f.mapping.active;
    if (!id) throw new Error('Missing pass');
    for (let sequence = 0; sequence < 6; sequence++) await emitNextFrame(f, id, sequence);
    expect(chunks).toBe(2);
    // After one second, frame 0 succeeds, then frame 1 fails in the same upload.
    await emitNextFrame(f, id, 6);
    expect(chunks).toBe(4);
    expect(f.mapping.spool.nextFrame(id)?.sequence).toBe(1);
    await emitNextFrame(f, id, 7);
    expect(chunks).toBe(5);
    expect(f.mapping.spool.pending).toBe(7);
    await f.mapping.dispose();
  } finally {
    jest.useRealTimers();
  }
});

test('a delayed active upload never delays finishing, starting a new pass or cancelling it', async () => {
  jest.useFakeTimers();
  try {
    const f = await setup();
    await f.mapping.start('home');
    const first = f.mapping.active;
    if (!first) throw new Error('Missing pass');
    await emitNextFrame(f, first, 0);
    await f.mapping.finish();
    expect(f.fetcher).toHaveBeenCalledTimes(3);
    await f.mapping.start('home');
    const second = f.mapping.active;
    if (!second) throw new Error('Missing pass');
    await flush();
    expect(f.fetcher.mock.calls.at(-1)?.[0]).toContain('/' + second + '/start');
    await emitNextFrame(f, second, 0);
    await f.mapping.cancel();
    expect(f.fetcher.mock.calls.at(-1)?.[0]).toContain('/' + second + '/cancel');
    expect(f.mapping.passes('home')).toMatchObject([{capture_id: first, pending_frames: 1}]);
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(f.fetcher).toHaveBeenCalledTimes(6);
    await f.mapping.dispose();
  } finally {
    jest.useRealTimers();
  }
});

async function streamFrames(count: number, overlap = false) {
  let waiting = deferred<void>(), release = deferred<void>();
  const f = await setup();
  const previous = await f.mapping.spool.start('home');
  await acknowledgeTestFrame(f.mapping, previous.capture_id);
  await f.mapping.spool.finish(previous.capture_id);
  let starts = 0, previousFinishes = 0, wireBytes = 0, finalized = 0, finishes = 0;
  f.fetcher.mockImplementation(async (url, options) => {
    if (url.includes('/chunks/')) return response({});
    const body = JSON.parse(String(options.body));
    if (body.capture_id === previous.capture_id && url.endsWith('/finish')) {
      previousFinishes++;
      return response({error:{code:'capture_gap'}},409);
    }
    if (url.endsWith('/start')) {
      const checkpoint = {...uploadResponse(url), next_sequence:finalized, frame_count:finalized};
      starts++;
      wireBytes += Buffer.byteLength(JSON.stringify(checkpoint));
      return response(checkpoint);
    }
    if (url.endsWith('/complete')) {
      if (overlap && finalized % 4 === 0) {
        waiting.resolve();
        await release.promise;
      }
      finalized++;
      return response({...body,home_id:'home',accepted:true});
    }
    finishes++;
    return response({...body,home_id:'home',state:'complete'});
  });
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  for (let sequence = 0; sequence < count; sequence++) {
    f.emit(event(id,sequence));
    await flush();
    if (overlap && sequence % 4 === 0) await waiting.promise;
    if (!overlap || sequence % 4 === 3 || sequence === count - 1) {
      release.resolve();
      await f.mapping.sync('active');
      waiting = deferred<void>();
      release = deferred<void>();
    }
  }
  await f.mapping.finish();
  expect(f.mapping.passes('home')).toMatchObject([{capture_id:previous.capture_id}]);
  await f.mapping.dispose();
  return {count,starts,previousFinishes,wireBytes,finalized,finishes};
}

test.each([false, true])('a continuous upload opens one session despite rejected siblings, overlap %s', async overlap => {
  const result = await streamFrames(150, overlap);
  expect(result).toMatchObject({starts:1, previousFinishes:1, finalized:150, finishes:1});
  expect(result.wireBytes).toBeLessThan(256);
});

test.each([
  {review_digest:'bad'}, {decision:'commit'}, {qualified_frames:0}, {qualified_frames:3},
  {voxel_count:0}, {registration_error_m:undefined}, {registration_error_m:0.1001},
  {preview_points:[]}, {preview_points:[[1,2]]}, {preview_points:[[1,2,Number.MAX_VALUE]]},
  {preview_points:Array.from({length:513}, () => [0,0,0])},
])('rejects an unverifiable candidate before making approval available %#', invalid => {
  const pass: PassSummary = {home_id:'home',capture_id:'pass',state:'finished',
    next_sequence:2,pending_frames:0,created_at:new Date().toISOString()};
  expect(() => readPreview(pass,{reconstruction:{decision:'pending',review_digest:'a'.repeat(64),
    world_revision:1,qualified_frames:2,voxel_count:5,registration_error_m:0.01,
    preview_points:[[0,1,2]],...invalid}})).toThrow();
});

test('re-pairing drains the previous connection before any part of a frame can move to a new controller', async () => {
  const f = await setup();
  const pass = await f.mapping.spool.start('home');
  await f.mapping.spool.append(pass.capture_id,'pending',0,Uint8Array.of(1),{});
  await f.mapping.spool.finish(pass.capture_id);
  const entered = deferred<void>(), release = deferred<Response>();
  f.fetcher.mockImplementationOnce(async () => {
    entered.resolve();
    return release.promise;
  });
  const syncing = f.mapping.sync();
  await entered.promise;
  const replacing = jest.fn(async (current:()=>boolean) => {
    expect(current()).toBe(true);
    const keys = await edgeKeys(f.native,'home');
    await f.credentials.write(keys.endpoint,'https://replacement.test');
    await f.credentials.write(keys.token,'replacement');
  });
  const pairing = f.mapping.replacePairing('home',replacing);
  await flush();
  expect(replacing).not.toHaveBeenCalled();
  expect(f.mapping.available).toBe(false);
  release.resolve(response({home_id:'home',capture_id:pass.capture_id,state:'open',next_sequence:0}));
  await Promise.all([syncing,pairing]);
  expect(replacing).toHaveBeenCalledTimes(1);
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  expect(f.mapping.spool.pending).toBe(1);
  await f.mapping.sync();
  expect(f.fetcher.mock.calls[1]?.[0]).toBe(
    'https://replacement.test/api/v2/homes/home/captures/' + pass.capture_id + '/start');
  expect(f.fetcher.mock.calls[1]?.[1].headers).toMatchObject({authorization:'Bearer replacement'});
});

test.each(['startup', 'finish', 'restart'])('an empty pass after %s cannot enqueue an empty upload', async stage => {
  const f = await setup();
  if (stage === 'startup') {
    const old = f.native.invoke;
    f.native.invoke = async (op,args) => {
      if (op === 'capture.startPass') throw new Error('camera unavailable');
      return old(op,args);
    };
    await expect(f.mapping.start('home')).rejects.toThrow('camera unavailable');
  } else if (stage === 'finish') {
    await f.mapping.start('home');
    await f.mapping.finish();
    expect(f.mapping.detail).toMatch(/no frames/i);
  } else await f.mapping.spool.start('home');
  if (stage !== 'restart') {
    expect(f.mapping.passes('home')).toEqual([]);
    await f.mapping.sync();
  }
  expect(f.fetcher.mock.calls.some(([url]) => url.endsWith('/finish'))).toBe(false);
  await f.mapping.dispose();
  f.fetcher.mockClear();
  const recovered = new Mapping(f.native, f.credentials, jest.fn(), f.fetcher);
  await recovered.select('home');
  await recovered.sync();
  expect(f.fetcher).not.toHaveBeenCalled();
  expect(recovered.passes('home')).toEqual([]);
  await recovered.dispose();
});

test.each(['journal', 'ciphertext'] as const)('a failed cancellation %s write keeps the stopped camera separate from cleanup', async phase => {
  const f = await setup();
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  f.emit(event(id));
  await flush();
  await f.mapping.sync();
  const old = f.native.invoke;
  f.native.invoke = async (op,args) => {
    if (phase === 'ciphertext' && op === 'filesystem.delete' && String(args?.path).endsWith('.sealed'))
      throw new Error('cleanup failed');
    if (phase === 'journal' && op === 'filesystem.write' && args?.path === 'capture-spool/spool.json')
      throw new Error('storage full');
    return old(op,args);
  };
  if (phase === 'journal') {
    await expect(f.mapping.cancel('home')).rejects.toThrow(/not deleted/);
    expect(f.mapping.passes('home')).toMatchObject([{state:'interrupted', pending_frames:1}]);
  } else {
    await f.mapping.cancel('home');
    expect(f.mapping.detail).toMatch(/reopen/i);
    expect(f.mapping.passes('home')).toEqual([]);
  }
  expect(f.mapping.capturing('home')).toBe(false);
  expect(f.mapping.canForgetPairing).toBe(true);
  expect([...f.files.keys()].some(file => file.endsWith('.sealed'))).toBe(true);
  await f.mapping.cancel('home');
  expect(f.mapping.active).toBeNull();
  f.native.invoke = old;
  await f.mapping.dispose();
  const restored = new Mapping(f.native, f.credentials, jest.fn(), f.fetcher);
  await restored.select('home');
  await restored.sync();
  expect(restored.spool.pending).toBe(phase === 'journal' ? 1 : 0);
  expect([...f.files.keys()].some(file => file.endsWith('.sealed'))).toBe(phase === 'journal');
  if (phase === 'journal') {
    await restored.resolvePass('home', id, 'discard');
    expect(restored.spool.pending).toBe(0);
  }
  await restored.dispose();
});

test('restart cleanup of empty passes respects home and coordinator ownership', async () => {
  const f = await setup();
  await f.mapping.spool.start('home');
  const otherHome = await f.mapping.spool.start('other');
  const otherController = await f.mapping.spool.start('home', 'https://other.test');
  await f.mapping.dispose();
  const recovery = new Mapping(f.native,f.credentials,jest.fn(),f.fetcher);
  await recovery.select('home');
  await recovery.sync();
  expect(recovery.spool.summaries.map(p => p.capture_id)).toEqual([otherHome.capture_id,otherController.capture_id]);
  expect(f.fetcher).not.toHaveBeenCalled();
  await recovery.dispose();
});

test('an unconfirmed native cancellation preserves the pass and can be retried', async () => {
  const f = await setup();
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  f.emit(event(id));
  await flush();
  await f.mapping.sync();
  const original = f.native.invoke;
  f.native.invoke = async (op, args) => {
    if (op === 'capture.cancelPass') throw new Error('camera busy');
    return original(op,args);
  };
  await expect(f.mapping.cancel()).rejects.toThrow('camera busy');
  expect(f.mapping.capturing('home')).toBe(true);
  expect(f.mapping.detail).toMatch(/retry|close the app/i);
  expect(f.mapping.spool.pending).toBe(1);
  f.native.invoke = original;
  await f.mapping.cancel();
  expect(f.mapping.capturing('home')).toBe(false);
  expect(f.mapping.spool.summaries).toHaveLength(0);
  await f.mapping.dispose();
});

test('a final frame delivered while storage drains is committed before the stopped pass closes', async () => {
  const f = await setup();
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  const entered = deferred<void>(), resume = deferred<void>(), original = f.native.invoke;
  f.native.invoke = async (op, args) => {
    if (op === 'crypto.encrypt') {
      entered.resolve();
      await resume.promise;
    }
    return original(op,args);
  };
  f.emit(event(id));
  await entered.promise;
  const finish = f.mapping.finish(false);
  await flush();
  f.emit(event(id,1));
  resume.resolve();
  await finish;
  expect(f.mapping.active).toBeNull();
  expect(f.mapping.passes('home')).toMatchObject([{state:'finished',pending_frames:2,next_sequence:2}]);
  await f.mapping.dispose();
});

test('discarding a saved pass reports deferred encrypted-file cleanup after the journal commits', async () => {
  const f = await setup();
  const pass = await f.mapping.spool.start('home');
  await f.mapping.spool.append(pass.capture_id,'frame',0,Uint8Array.of(1),{});
  await f.mapping.spool.finish(pass.capture_id);
  const original = f.native.invoke;
  f.native.invoke = async (op,args) => {
    if (op === 'filesystem.delete' && String(args?.path).endsWith('.sealed')) throw new Error('private');
    return original(op,args);
  };
  await f.mapping.resolvePass('home',pass.capture_id,'discard');
  expect(f.mapping.detail).toMatch(/reopen/i);
  expect(f.mapping.detail).not.toContain('private');
  expect(f.mapping.passes('home')).toHaveLength(0);
  f.native.invoke = original;
  await f.mapping.dispose();
});

test('interrupted passes wait for an explicit decision and recover only their original property', async () => {
  const f = await setup();
  const interrupted = await f.mapping.spool.start('home');
  const other = await f.mapping.spool.start('elsewhere');
  const second = await f.mapping.spool.start('home');
  for (const pass of [interrupted, other, second])
    await f.mapping.spool.append(pass.capture_id, 'original-frame', 0, Uint8Array.of(77), {});
  await f.mapping.spool.finish(second.capture_id);
  await f.mapping.dispose();
  f.fetcher.mockImplementation(async (url, options) => {
    if (url.endsWith('/complete')) return response({...JSON.parse(String(options.body)), home_id:'home', accepted:true});
    if (url.endsWith('/finish')) return response({...JSON.parse(String(options.body)), home_id:'home', state:'complete'});
    return response(uploadResponse(url));
  });

  const restored = new Mapping(f.native, f.credentials, jest.fn(), f.fetcher);
  await restored.select('home');
  await restored.sync();
  expect(f.fetcher.mock.calls.every(([url]) => url.includes('/' + second.capture_id + '/'))).toBe(true);
  expect(restored.passes('home')).toMatchObject([{capture_id:interrupted.capture_id,state:'interrupted',pending_frames:1}]);
  expect(restored.spool.pending).toBe(2);
  await expect(restored.resolvePass('home',other.capture_id,'finish')).rejects.toThrow('changed');
  f.fetcher.mockClear();
  await restored.setUploadsPaused('home', true);
  await expect(restored.resolvePass('home',interrupted.capture_id,'finish')).rejects.toThrow('Resume uploads');
  expect(restored.uploadsPaused).toBe(true);
  await restored.setUploadsPaused('home', false);
  expect(f.fetcher).not.toHaveBeenCalled();
  await restored.resolvePass('home',interrupted.capture_id,'finish');
  expect(f.fetcher.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['start','0','complete','finish']);
  expect(f.fetcher.mock.calls.every(([url]) => url.includes('/' + interrupted.capture_id + '/'))).toBe(true);
  expect(f.fetcher.mock.calls[1]?.[0]).toContain('/frames/original-frame/');
  expect(restored.spool.summaries).toMatchObject([{capture_id:other.capture_id,state:'interrupted',pending_frames:1}]);
  expect(f.native.invoke).not.toHaveBeenCalledWith('capture.startPass',expect.anything());
  await restored.dispose();
});

test('pausing an in-flight upload preserves acknowledgements, stops later requests and survives finish', async () => {
  const f = await setup();
  const pending = deferred<Response>(), entered = deferred<void>();
  f.fetcher.mockImplementation(async (url, options) => {
    if (url.endsWith('/chunks/0')) {
      entered.resolve();
      return pending.promise;
    }
    if (url.endsWith('/complete')) return response({...JSON.parse(String(options.body)), home_id:'home', accepted:true});
    if (url.endsWith('/finish')) return response({...JSON.parse(String(options.body)), home_id:'home', state:'complete'});
    return response(uploadResponse(url));
  });
  await f.mapping.start('home');
  const id = f.mapping.active;
  if (!id) throw new Error('Missing pass');
  await f.mapping.sync();
  f.emit(event(id));
  await entered.promise;
  await f.mapping.setUploadsPaused('home', true);
  f.emit(event(id, 1));
  pending.resolve(response({}));
  await f.mapping.finish();
  await f.mapping.sync();
  expect(f.mapping.uploadsPaused).toBe(true);
  expect(f.fetcher.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['start','0']);
  expect(f.mapping.passes('home')).toMatchObject([{state:'finished',pending_frames:2}]);
  await f.mapping.setUploadsPaused('other',false);
  expect(f.mapping.uploadsPaused).toBe(true);
  await f.mapping.setUploadsPaused('home',false);
  expect(f.mapping.uploadsPaused).toBe(false);
  expect(f.mapping.passes('home')).toEqual([]);
  expect(f.fetcher.mock.calls.filter(([url]) => url.endsWith('/complete'))).toHaveLength(2);
  await f.mapping.dispose();
});

test('signed-out storage review opens once without camera or transport and only discards the reviewed copy', async () => {
  const f = await setup();
  const first = await f.mapping.spool.start('home');
  const second = await f.mapping.spool.start('home', 'https://other.test/path');
  for (const pass of [first, second])
    await f.mapping.spool.append(pass.capture_id, 'first', 0, Uint8Array.of(3), {});
  await f.mapping.spool.finish(second.capture_id);
  await f.mapping.dispose();
  jest.mocked(f.native.invoke).mockClear();
  jest.mocked(f.native.subscribe).mockClear();
  const credentials = memoryCredentials();
  const restored = new Mapping(f.native,credentials,jest.fn(),f.fetcher);
  await Promise.all([restored.loadSavedPasses(), restored.loadSavedPasses()]);
  const [a,b] = restored.savedPasses;
  if (!a || !b) throw new Error('Expected two passes');
  expect(a.state).toBe('interrupted');
  expect(b.state).toBe('finished');
  expect(jest.mocked(f.native.invoke).mock.calls.filter(([op]) => op === 'filesystem.list')).toHaveLength(1);
  for (const stale of [{...a, coordinator:b.coordinator}, {...a, created_at:b.created_at+'x'},
      {...a,pending_frames:0}, {...a,home_id:'other'}, {...a,state:b.state}, {...a,next_sequence:2}])
    await expect(restored.discardSavedPass(stale)).rejects.toThrow(/changed/);
  expect(restored.spool.pending).toBe(2);
  await restored.discardSavedPass(b);
  expect(restored.savedPasses).toEqual([a]);
  await expect(restored.discardSavedPass(b)).rejects.toThrow(/changed/);
  expect([...f.files.keys()].filter(key => key.endsWith('.sealed'))).toHaveLength(1);
  expect(jest.mocked(f.native.invoke).mock.calls.some(([op]) => op.startsWith('capture.') || op === 'crypto.decrypt')).toBe(false);
  expect(f.native.subscribe).not.toHaveBeenCalled();
  expect(credentials.read).not.toHaveBeenCalled();
  expect(f.fetcher).not.toHaveBeenCalled();
  await restored.dispose();
});

test('a lost finish rejected by the controller leaves that receipt pending and does not starve a later pass', async () => {
  const f = await setup();
  const first = await f.mapping.spool.start('home');
  const second = await f.mapping.spool.start('home');
  for (const pass of [first,second]) {
    await acknowledgeTestFrame(f.mapping,pass.capture_id);
    await f.mapping.spool.finish(pass.capture_id);
  }
  f.fetcher.mockImplementation(async (url, options) => {
    if (url.includes(first.capture_id)) return response({error:{code:'capture_gap'}},409);
    return response({...JSON.parse(String(options.body)), home_id:'home', state:'complete'});
  });
  await f.mapping.sync();
  expect(f.fetcher.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['finish','finish']);
  expect(f.mapping.passes('home')).toMatchObject([{capture_id:first.capture_id, pending_frames:0}]);
  expect(f.mapping.detail).toMatch(/rejected 1 capture pass/);
  await f.mapping.dispose();
});

test('pausing while credentials are loading cannot start a new request or lose a pending frame', async () => {
  const f = await setup();
  const pass = await f.mapping.spool.start('home');
  await f.mapping.spool.append(pass.capture_id,'first',0,Uint8Array.of(3),{});
  await f.mapping.spool.finish(pass.capture_id);
  const access = deferred<{origin:string; token:string}>();
  const acquiring = jest.spyOn(f.mapping,'access').mockReturnValueOnce(access.promise);
  const sending = f.mapping.sync();
  await flush();
  expect(acquiring).toHaveBeenCalled();
  await f.mapping.setUploadsPaused('home',true);
  access.resolve({origin:'https://edge.test',token:'synthetic'});
  await sending;
  expect(f.fetcher).not.toHaveBeenCalled();
  expect(f.mapping.passes('home')).toMatchObject([{capture_id:pass.capture_id, pending_frames:1}]);
  await f.mapping.select('other');
  expect(f.mapping.uploadsPaused).toBe(false);
  await f.mapping.dispose();
});

test('local discard is fenced by capture and current upload work, even for another saved property', async () => {
  const f = await setup();
  const pass = await f.mapping.spool.start('other');
  await f.mapping.spool.append(pass.capture_id, 'temp', 0, Uint8Array.of(33), {});
  await f.mapping.spool.finish(pass.capture_id);
  const [saved] = f.mapping.savedPasses;
  if (!saved) throw new Error('Missing pass');
  await f.mapping.start('home');
  await expect(f.mapping.discardSavedPass(saved)).rejects.toThrow(/Wait/);
  await f.mapping.finish(false);
  await f.mapping.sync();
  await expect(f.mapping.discardSavedPass(saved, () => false)).rejects.toThrow();
  expect(f.mapping.savedPasses).toEqual([saved]);
  await f.mapping.discardSavedPass(saved);
  expect(f.mapping.savedPasses).toEqual([]);
  expect(f.fetcher.mock.calls.some(([url]) => url.includes('/other/'))).toBe(false);
  await f.mapping.dispose();
});

test.each([false,true])('camera access failure gives a specific recovery without creating an empty pass, hardware available %s', async hardware => {
  const f = await setup();
  f.mapping.capabilities = {camera_available: hardware};
  const invoke = jest.mocked(f.native.invoke);
  const original = invoke.getMockImplementation();
  if (!original) throw new Error('Missing platform fixture.');
  invoke.mockImplementation(async (op,args) => op === 'capture.requestCameraPermission' ? false : original(op,args));
  try {
    await expect(f.mapping.start('home')).rejects.toThrow(hardware ? /phone.*settings/i : /no camera/i);
    expect(invoke.mock.calls.filter(([op]) => op === 'capture.requestCameraPermission')).toHaveLength(hardware ? 1 : 0);
    expect(invoke.mock.calls.some(([op]) => op === 'capture.startPass')).toBe(false);
    expect(f.mapping.spool.summaries).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  } finally { await f.mapping.dispose(); }
});
