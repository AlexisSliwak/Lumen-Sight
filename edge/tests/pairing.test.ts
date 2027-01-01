import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPublicKey, verify} from 'node:crypto';
import test from 'node:test';
import metadata from '../package.json' with {type: 'json'};
import {DeviceIdentity} from '../services/device-identity.js';
import {
  claimEdge,
  resolveEdgeCloudConfiguration,
} from '../services/pairing.js';
import {SecretStore} from '../services/secret-store.js';

test('one-time pairing proves Ed25519 key possession and persists the claim', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-pairing-'));
  try {
    const secrets = new SecretStore(
      directory,
      Buffer.alloc(32, 7).toString('base64'),
    );
    const identity = await DeviceIdentity.loadOrCreate(secrets);
    let calls = 0;
    const fetchImplementation: typeof fetch = async (input, init) => {
      calls += 1;
      assert.equal(String(input), 'https://control.example/api/v2/edges/claim');
      assert.equal(init?.method, 'POST');
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      assert.equal(body.pairing_code, 'ABCD-1234');
      assert.equal(body.version, metadata.version);
      assert.equal(
        verify(
          null,
          Buffer.from(
            ['lumensight-edge-claim-v2', 'ABCD-1234', metadata.version, 'arm64']
              .join('\0'),
            'utf8',
          ),
          createPublicKey(body.public_key!),
          Buffer.from(body.signature!, 'base64url'),
        ),
        true,
      );
      return new Response(JSON.stringify({
        edge_id: 'edge-1',
        home_id: 'home-1',
        edge_credential: 'opaque-edge-secret',
      }), {
        status: 201,
        headers: {'content-type': 'application/json'},
      });
    };
    const paired = await resolveEdgeCloudConfiguration({
      secrets,
      identity,
      controlPlaneUrl: 'https://control.example',
      pairingCode: 'abcd-1234',
      architecture: 'arm64',
      fetchImplementation,
    });
    assert.deepEqual(paired, {
      edgeId: 'edge-1',
      homeId: 'home-1',
      edgeCredential: 'opaque-edge-secret',
      eventsEndpoint: 'wss://control.example/api/v2/events',
    });
    const restored = await resolveEdgeCloudConfiguration({
      secrets,
      identity,
      controlPlaneUrl: 'https://control.example',
      pairingCode: 'ABCD-1234',
    });
    assert.deepEqual(restored, paired);
    assert.equal(calls, 1);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test('claim response must contain all opaque lease credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-pairing-invalid-'));
  try {
    const secrets = new SecretStore(
      directory,
      Buffer.alloc(32, 9).toString('base64'),
    );
    const identity = await DeviceIdentity.loadOrCreate(secrets);
    await assert.rejects(
      claimEdge({
        controlPlaneUrl: 'http://localhost:8787',
        pairingCode: 'PAIR-0001',
        identity,
        version: '0.9.0',
        architecture: 'x64',
        fetchImplementation: async () =>
          new Response(JSON.stringify({edge_id: 'edge-only'}), {status: 201}),
      }),
      /home_id/u,
    );
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test('production pairing and event transport require TLS', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-pairing-tls-'));
  try {
    const secrets = new SecretStore(
      directory,
      Buffer.alloc(32, 4).toString('base64'),
    );
    const identity = await DeviceIdentity.loadOrCreate(secrets);
    await assert.rejects(
      claimEdge({
        controlPlaneUrl: 'http://control.example',
        pairingCode: 'PAIR-0002',
        identity,
        version: '0.9.0',
        architecture: 'x64',
        allowInsecureTransport: false,
      }),
      /must use HTTPS/u,
    );
    await assert.rejects(
      resolveEdgeCloudConfiguration({
        secrets,
        identity,
        edgeId: 'edge-tls',
        edgeCredential: 'opaque-edge-credential',
        eventsEndpoint: 'ws://control.example/api/v2/events',
        allowInsecureTransport: false,
      }),
      /must use WSS/u,
    );
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test('a managed controller signs the selected home and never stores or reuses another claim', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-pairing-scoped-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const secrets = new SecretStore(directory, Buffer.alloc(32, 11).toString('base64'));
  const identity = await DeviceIdentity.loadOrCreate(secrets);
  const options = {
    secrets, identity, controlPlaneUrl: 'https://control.example',
    version: '1.2.3', architecture: 'arm64', expectedHomeId: 'home-a',
  };
  const keys: string[] = [];
  const request: typeof fetch = async (_input, init) => {
    assert.equal(init?.redirect, 'error');
    assert.ok(init.signal);
    const key = new Headers(init.headers).get('idempotency-key');
    assert.ok(key);
    keys.push(key);
    const body: unknown = JSON.parse(String(init.body));
    assert.ok(body && typeof body === 'object' && 'expected_home_id' in body && 'pairing_code' in body &&
      'signature' in body && typeof body.signature === 'string');
    assert.equal(body.expected_home_id, 'home-a');
    assert.equal(body.pairing_code, 'PAIR-1234');
    const challenge = Buffer.from(['lumensight-edge-claim-v2', 'PAIR-1234', '1.2.3', 'arm64', 'home-a'].join('\0'));
    assert.ok(verify(null, challenge, createPublicKey(identity.publicKey), Buffer.from(body.signature, 'base64url')));
    return Response.json({
      edge_id: 'edge-a', home_id: keys.length === 1 ? 'home-b' : 'home-a', edge_credential: 'synthetic-value',
    }, {status: 201});
  };
  const attempt = {...options, pairingCode: 'pair-1234', fetchImplementation: request};
  await assert.rejects(resolveEdgeCloudConfiguration(attempt), /selected property/u);
  await assert.rejects(resolveEdgeCloudConfiguration(options), /needs a pairing code/u);
  await assert.rejects(resolveEdgeCloudConfiguration({...attempt, expectedHomeId: ' '}), /selected property/u);
  await assert.rejects(resolveEdgeCloudConfiguration({...attempt, expectedHomeId: 'a\0b'}), /selected property/u);
  const paired = await resolveEdgeCloudConfiguration(attempt);
  assert.equal(paired?.homeId, options.expectedHomeId);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  await assert.rejects(resolveEdgeCloudConfiguration({...attempt, expectedHomeId: 'home-b'}), /selected property/u);
  await assert.rejects(resolveEdgeCloudConfiguration({
    ...attempt, expectedHomeId: 'home-b', releasedEdgeId: 'edge-a',
  }), /selected property/u);
  assert.equal(keys.length, 2, 'a restored controller must fail before it claims a second home');
  assert.deepEqual(await resolveEdgeCloudConfiguration(options), paired);
});

test('failed claims bound response sizes and keep provider output out of startup errors', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-pairing-response-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const secrets = new SecretStore(directory, Buffer.alloc(32, 21).toString('base64'));
  const identity = await DeviceIdentity.loadOrCreate(secrets);
  const claim = (response: Response) => claimEdge({
    identity, controlPlaneUrl: 'https://control.example', pairingCode: 'PAIR-1234',
    version: '1.2.3', architecture: 'arm64', fetchImplementation: async () => response,
  });
  await assert.rejects(claimEdge({
    identity, controlPlaneUrl: 'https://example:sensitive-code@control.example', pairingCode: 'PAIR-1234',
    version: '1.2.3', architecture: 'arm64', fetchImplementation: async () => assert.fail('Unexpected request'),
  }), {message: 'Control-plane pairing URL cannot contain credentials.'});
  const failure = Response.json({error: {message: 'sensitive-code'}}, {status: 401});
  await assert.rejects(claim(failure), {message: 'Edge claim failed with HTTP 401. Check the pairing code and property.'});
  assert.equal(failure.bodyUsed, true);
  await assert.rejects(claim(new Response('sensitive-value')), {message: 'Invalid edge claim data.'});
  await assert.rejects(claim(new Response(' '.repeat(64 * 1024 + 1))), /Oversized/u);
  await assert.rejects(claim(Response.json(null)), /Invalid edge claim data/u);
  await assert.rejects(claim(new Response(null)), /Missing edge claim response/u);
});
