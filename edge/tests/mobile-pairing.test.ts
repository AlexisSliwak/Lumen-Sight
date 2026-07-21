import assert from 'node:assert/strict';
import {
  generateKeyPairSync,
  sign,
} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {DeviceIdentity} from '../services/device-identity.js';
import {
  MOBILE_SESSION_TTL_MS,
  MobilePairingAuthority,
} from '../services/mobile-pairing.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

test('mobile pairing uses a one-time challenge and issues a home-scoped token', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-mobile-pairing-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  try {
    store.upsertHome({
      id: 'home-a',
      name: 'Home A',
      lifecycle: 'shadow',
      worldRevision: 1,
      configRevision: 2,
      eventSequence: 0,
    });
    const secrets = new SecretStore(
      join(directory, 'secrets'),
      Buffer.alloc(32, 4).toString('base64'),
    );
    const identity = await DeviceIdentity.loadOrCreate(secrets);
    const authority = new MobilePairingAuthority(store, identity);
    const created = authority.create(
      'home-a',
      'https://edge.home.example:7341',
      1_000,
    );
    const device = generateKeyPairSync('ed25519');
    const devicePublicKey = device.publicKey
      .export({type: 'spki', format: 'der'})
      .subarray(-32)
      .toString('base64url');
    const challenge = authority.challenge(
      'home-a',
      created.pairingCode,
      devicePublicKey,
      1_100,
    );
    assert.equal(challenge.edgePublicKey.length, 43);
    assert.match(challenge.edgeFingerprint, /^[0-9a-f]{64}$/u);
    const message = [
      'lumensight-mobile-pair-v2',
      challenge.pairingId,
      'home-a',
      challenge.challenge,
    ].join('\0');

    assert.throws(
      () => authority.claim({
        pairingId: challenge.pairingId,
        homeId: 'home-a',
        devicePublicKey,
        signature: Buffer.alloc(64).toString('base64url'),
        now: 1_200,
      }),
      /proof/u,
    );
    const signature = sign(
      null,
      Buffer.from(message, 'utf8'),
      device.privateKey,
    ).toString('base64url');
    const claimed = authority.claim({
      pairingId: challenge.pairingId,
      homeId: 'home-a',
      devicePublicKey,
      signature,
      now: 1_300,
    });
    assert.equal(claimed.endpoint, 'https://edge.home.example:7341');
    assert.equal(claimed.expiresAt, 1_300 + MOBILE_SESSION_TTL_MS);
    assert.equal(authority.authorize(claimed.accessToken, 1_400), 'home-a');
    assert.equal(
      authority.authorize(claimed.accessToken, claimed.expiresAt),
      undefined,
    );
    const sessions = authority.sessions('home-a', 1_400);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.active, true);
    assert.match(sessions[0]!.deviceFingerprint, /^[0-9a-f]{64}$/u);
    assert.equal(sessions[0]!.expiresAt, claimed.expiresAt);
    const revoked = authority.revoke(
      'home-a',
      sessions[0]!.sessionId,
      1_500,
    );
    assert.equal(revoked?.revokedAt, 1_500);
    assert.equal(revoked?.active, false);
    assert.equal(authority.authorize(claimed.accessToken, 1_501), undefined);
    assert.equal(authority.sessions('home-a', 1_501)[0]!.active, false);
    assert.throws(
      () => authority.claim({
        pairingId: challenge.pairingId,
        homeId: 'home-a',
        devicePublicKey,
        signature,
        now: 1_400,
      }),
      /consumed/u,
    );
  } finally {
    store.close();
    await rm(directory, {recursive: true, force: true});
  }
});
