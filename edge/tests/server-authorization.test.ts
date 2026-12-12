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

    const hash = createHash('sha256').update(bytes).digest('hex');
    captures.acceptChunk({captureId: 'capture-private', frameId: 'frame-1',
      frameSequence: 0, chunkIndex: 0, chunkCount: 1, sha256: hash, data: bytes});
    const accepted = await fetch(
      `${origin}/api/v2/homes/home-b/captures/capture-private/frames/frame-1/complete`,
      {method: 'POST', headers,
        body: JSON.stringify({sequence: 0, chunk_hashes: [hash]})},
    );
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), {
      home_id: 'home-b', capture_id: 'capture-private', frame_id: 'frame-1',
      frame_sequence: 0, sequence: 0, accepted: true,
      chunk_sha256: [hash], chunk_hashes: [hash],
    });
  } finally {
    await api.close();
    captures.close();
    rmSync(directory, {recursive: true, force: true});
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
