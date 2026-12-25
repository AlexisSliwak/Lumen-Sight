import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {EdgeRuntime} from '../runtime.js';
import {EdgeApi, mobileCaptureRouteAllowed} from '../server.js';
import {CaptureSpool} from '../services/capture.js';
import type {DeviceIdentity} from '../services/device-identity.js';
import type {
  MobilePairingAuthority,
  MobileSessionSummary,
} from '../services/mobile-pairing.js';

test('mapping-only mobile tokens cannot reach global or other-home routes', () => {
  assert.equal(
    mobileCaptureRouteAllowed(
      ['api', 'v2', 'homes', 'home-a', 'captures', 'capture-1', 'resume'],
      'home-a',
    ),
    true,
  );
  assert.equal(
    mobileCaptureRouteAllowed(['api', 'v2', 'homes'], 'home-a'),
    false,
  );
  assert.equal(
    mobileCaptureRouteAllowed(
      ['api', 'v2', 'homes', 'home-b', 'captures', 'capture-1', 'resume'],
      'home-a',
    ),
    false,
  );
  assert.equal(
    mobileCaptureRouteAllowed(
      ['api', 'v2', 'homes', 'home-a', 'lifecycle'],
      'home-a',
    ),
    false,
  );
});

test('capture mutations cannot cross the home boundary in their URL', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-capture-auth-'));
  const captures = new CaptureSpool(
    join(directory, 'capture.sqlite'),
    join(directory, 'frames'),
  );
  captures.start('capture-private', 'home-b');
  const api = new EdgeApi({
    runtime: {} as EdgeRuntime,
    captures,
    identity: {} as DeviceIdentity,
    bearerToken: 'edge-admin-token',
    host: '127.0.0.1',
    port: 0,
  });
  const address = await api.listen();
  const origin = `http://${address.host}:${address.port}`;
  const bytes = Buffer.from('private-frame');
  const headers = {
    authorization: 'Bearer edge-admin-token',
    'content-type': 'application/json',
  };
  try {
    const chunk = await fetch(
      `${origin}/api/v2/homes/home-a/captures/capture-private/frames/frame-1/chunks/0`,
      {
        method: 'PUT',
        headers: {
          authorization: headers.authorization,
          'x-frame-sequence': '0',
          'x-chunk-count': '1',
          'x-content-sha256': createHash('sha256').update(bytes).digest('hex'),
        },
        body: bytes,
      },
    );
    assert.equal(chunk.status, 404);

    const complete = await fetch(
      `${origin}/api/v2/homes/home-a/captures/capture-private/frames/frame-1/complete`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sequence: 0,
          chunk_hashes: [createHash('sha256').update(bytes).digest('hex')],
        }),
      },
    );
    assert.equal(complete.status, 404);

    for (const action of ['finish', 'cancel']) {
      const response = await fetch(
        `${origin}/api/v2/homes/home-a/captures/capture-private/${action}`,
        {method: 'POST', headers},
      );
      assert.equal(response.status, 404);
    }
    assert.equal(captures.resume('capture-private').state, 'open');
    assert.deepEqual(captures.resume('capture-private').acknowledged, []);
  } finally {
    await api.close();
    captures.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('a lost finish reply can be recovered after reconstruction without reopening or reprocessing the pass', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-finish-retry-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const open = () => new CaptureSpool(join(directory, 'capture.sqlite'), join(directory, 'frames'));
  let runs = 0;
  for (const first of [true, false]) {
    const captures = open();
    const api = new EdgeApi({
      runtime: {} as EdgeRuntime, identity: {} as DeviceIdentity,
      captures, host: '127.0.0.1', port: 0, bearerToken: 'test-admin',
      captureProcessor: {async finish(_, captureId) {
        runs++;
        captures.purgeCompleted(captureId);
        return {decision: 'pending', worldRevision: 1, qualifiedFrames: 0, voxelCount: 0,
          previewRevision: 0, reasons: [], previewPoints: [], cloudSync: 'not_required'};
      }},
    });
    const address = await api.listen();
    const post = (home: string, action: string, sequence = 1) => fetch(
      `http://${address.host}:${address.port}/api/v2/homes/${home}/captures/pass/${action}`, {
        method: 'POST', headers: {authorization: 'Bearer test-admin', 'content-type': 'application/json'},
        body: JSON.stringify({capture_id: 'pass', final_sequence: sequence}),
      });
    try {
      if (first) {
        captures.start('pass', 'home');
        const data = Buffer.from('temporary mapping frame');
        const sha256 = createHash('sha256').update(data).digest('hex');
        captures.acceptChunk({captureId: 'pass', frameId: 'frame', frameSequence: 0, chunkIndex: 0, data, sha256});
        captures.completeFrame({captureId: 'pass', frameId: 'frame', frameSequence: 0, chunkSha256: [sha256]});
        assert.equal((await post('home', 'finish')).status, 200);
        assert.throws(() => captures.resume('pass'), /unknown capture/i);
      } else {
        assert.equal((await post('other', 'finish')).status, 404);
        const replay = await post('home', 'finish');
        assert.equal(replay.status, 200);
        assert.deepEqual(await replay.json(), {
          capture_id: 'pass', home_id: 'home', state: 'complete', final_sequence: 1, acknowledged: [],
        });
        assert.equal((await post('home', 'finish', 2)).status, 409);
        assert.equal((await post('home', 'cancel')).status, 404);
        assert.equal(captures.start('pass', 'home').state, 'complete');
        assert.throws(() => captures.start('pass', 'other'), /different home/);
        captures.prune(Date.now() + 8 * 24 * 60 * 60 * 1000);
        assert.equal((await post('home', 'finish')).status, 404);
      }
      assert.equal(runs, 1);
    } finally {
      await api.close();
      captures.close();
    }
  }
});

test('local administrators can list and revoke mobile sessions immediately', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-mobile-session-api-'));
  const captures = new CaptureSpool(
    join(directory, 'capture.sqlite'),
    join(directory, 'frames'),
  );
  captures.start('capture-a', 'home-a');
  let revokedAt: number | undefined;
  const session: MobileSessionSummary = {
    sessionId: 'session-a',
    deviceFingerprint: 'a'.repeat(64),
    createdAt: 1_000,
    expiresAt: Date.now() + 60_000,
    active: true,
  };
  const pairing = {
    authorize: (token: string) =>
      token === 'mobile-token' && revokedAt === undefined
        ? 'home-a'
        : undefined,
    sessions: (homeId: string) =>
      homeId === 'home-a'
        ? [{...session, ...(revokedAt === undefined
          ? {}
          : {revokedAt, active: false})}]
        : [],
    revoke: (homeId: string, sessionId: string) => {
      if (homeId !== 'home-a' || sessionId !== session.sessionId) {
        return undefined;
      }
      revokedAt ??= Date.now();
      return {...session, revokedAt, active: false};
    },
  } as unknown as MobilePairingAuthority;
  const api = new EdgeApi({
    runtime: {} as EdgeRuntime,
    captures,
    identity: {} as DeviceIdentity,
    bearerToken: 'edge-admin-token',
    pairing,
    host: '127.0.0.1',
    port: 0,
  });
  const address = await api.listen();
  const origin = `http://${address.host}:${address.port}`;
  try {
    const mobileList = await fetch(
      `${origin}/api/v2/homes/home-a/mobile-sessions`,
      {headers: {authorization: 'Bearer mobile-token'}},
    );
    assert.equal(mobileList.status, 403);

    const before = await fetch(
      `${origin}/api/v2/homes/home-a/mobile-sessions`,
      {headers: {authorization: 'Bearer edge-admin-token'}},
    );
    assert.equal(before.status, 200);
    const listed = await before.json() as {
      sessions: {
        session_id: string;
        device_fingerprint: string;
        expires_at: string;
        active: boolean;
      }[];
    };
    assert.deepEqual(listed.sessions.map((value) => value.session_id), [
      'session-a',
    ]);
    assert.equal(listed.sessions[0]!.device_fingerprint, 'a'.repeat(64));
    assert.equal(listed.sessions[0]!.active, true);
    assert.equal(typeof listed.sessions[0]!.expires_at, 'string');

    const beforeRevoke = await fetch(
      `${origin}/api/v2/homes/home-a/captures/capture-a`,
      {headers: {authorization: 'Bearer mobile-token'}},
    );
    assert.equal(beforeRevoke.status, 200);

    const revoke = await fetch(
      `${origin}/api/v2/homes/home-a/mobile-sessions/session-a`,
      {
        method: 'DELETE',
        headers: {authorization: 'Bearer edge-admin-token'},
      },
    );
    assert.equal(revoke.status, 200);
    assert.equal((await revoke.json() as {active: boolean}).active, false);

    const afterRevoke = await fetch(
      `${origin}/api/v2/homes/home-a/captures/capture-a`,
      {headers: {authorization: 'Bearer mobile-token'}},
    );
    assert.equal(afterRevoke.status, 401);
  } finally {
    await api.close();
    captures.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
