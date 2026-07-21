import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPublicKey, verify} from 'node:crypto';
import test from 'node:test';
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
      assert.equal(
        verify(
          null,
          Buffer.from(
            ['lumensight-edge-claim-v2', 'ABCD-1234', '0.9.0', 'arm64']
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
      version: '0.9.0',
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
