import assert from 'node:assert/strict';
import {createPublicKey, verify} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {EdgeRuntime, type HomeAssistantPort} from '../runtime.js';
import {EdgeApi} from '../server.js';
import {CaptureSpool} from '../services/capture.js';
import {DeviceIdentity} from '../services/device-identity.js';
import type {HaLightState} from '../services/home-assistant.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

class CandidateHomeAssistant
  extends EventEmitter
  implements HomeAssistantPort
{
  readonly connected = true;

  async lightCandidates(): Promise<readonly HaLightState[]> {
    return [
      {
        entityId: 'light.entry',
        name: 'Entry',
        reportedState: 'on',
        connected: true,
        observedAt: Date.now(),
      },
    ];
  }

  async setLight(): Promise<void> {}

  disconnect(): void {}
}

test('edge signs Home Assistant candidates and locally fences lease release', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-edge-attestation-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const captures = new CaptureSpool(
    join(directory, 'captures.sqlite'),
    join(directory, 'captures'),
  );
  const secrets = new SecretStore(
    join(directory, 'secrets'),
    Buffer.alloc(32, 9).toString('base64'),
  );
  const identity = await DeviceIdentity.loadOrCreate(secrets);
  const runtime = new EdgeRuntime({
    edgeId: 'edge-attested-1',
    store,
    secrets,
    homeAssistant: new CandidateHomeAssistant(),
  });
  runtime.upsertHome({id: 'home-1', name: 'Property'});
  runtime.setActiveLease(true);
  const api = new EdgeApi({
    runtime,
    captures,
    identity,
    bearerToken: 'edge-admin-token',
    host: '127.0.0.1',
    port: 0,
  });
  const address = await api.listen();
  const origin = `http://${address.host}:${address.port}`;
  const headers = {authorization: 'Bearer edge-admin-token'};
  try {
    const candidatesResponse = await fetch(
      `${origin}/api/v2/homes/home-1/lights/candidates`,
      {headers},
    );
    assert.equal(candidatesResponse.status, 200);
    const candidates = (await candidatesResponse.json()) as {
      lights: Array<{
        entity_id: string;
        reported_state: string;
        selection_attestation: {
          payload: string;
          signature: string;
        };
      }>;
    };
    assert.equal(candidates.lights.length, 1);
    const selected = candidates.lights[0]!;
    assert.equal(selected.entity_id, 'light.entry');
    assert.equal(selected.reported_state, 'on');
    const selectionPayload = Buffer.from(
      selected.selection_attestation.payload,
      'base64url',
    );
    assert.equal(
      verify(
        null,
        selectionPayload,
        createPublicKey(identity.publicKey),
        Buffer.from(selected.selection_attestation.signature, 'base64url'),
      ),
      true,
    );
    assert.deepEqual(
      {
        ...JSON.parse(selectionPayload.toString('utf8')) as Record<
          string,
          unknown
        >,
        expires_at: '<bounded>',
        observed_at: '<observed>',
      },
      {
        version: 1,
        home_id: 'home-1',
        entity_id: 'light.entry',
        name: 'Entry',
        reported_state: 'on',
        connected: true,
        observed_at: '<observed>',
        expires_at: '<bounded>',
      },
    );

    const releaseResponse = await fetch(
      `${origin}/api/v2/homes/home-1/lease/release`,
      {method: 'POST', headers},
    );
    assert.equal(releaseResponse.status, 200);
    const release = (await releaseResponse.json()) as {
      active_lease: boolean;
      release_attestation: {payload: string; signature: string};
    };
    assert.equal(release.active_lease, false);
    assert.equal(runtime.snapshot('home-1').activeLease, false);
    const releasePayload = Buffer.from(
      release.release_attestation.payload,
      'base64url',
    );
    assert.equal(
      verify(
        null,
        releasePayload,
        createPublicKey(identity.publicKey),
        Buffer.from(release.release_attestation.signature, 'base64url'),
      ),
      true,
    );
    const releaseRecord = JSON.parse(
      releasePayload.toString('utf8'),
    ) as Record<string, unknown>;
    assert.equal(releaseRecord.action, 'release');
    assert.equal(releaseRecord.home_id, 'home-1');
    assert.equal(releaseRecord.edge_id, 'edge-attested-1');
  } finally {
    await api.close();
    runtime.stop();
    captures.close();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
