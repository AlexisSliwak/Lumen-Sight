import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {create as createTar} from 'tar';
import {EdgeRuntime} from '../runtime.js';
import {EdgeApi} from '../server.js';
import {AuthoredWorldService} from '../services/authored-world.js';
import {CaptureSpool} from '../services/capture.js';
import type {DeviceIdentity} from '../services/device-identity.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';
import {WorldCache} from '../services/world-cache.js';

test('authored worlds commit through the active edge and remain readable offline', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-authored-world-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const captures = new CaptureSpool(
    join(directory, 'captures.sqlite'),
    join(directory, 'captures'),
  );
  const secrets = new SecretStore(
    join(directory, 'secrets'),
    Buffer.alloc(32, 4).toString('base64'),
  );
  const runtime = new EdgeRuntime({
    edgeId: 'edge-world-1',
    store,
    secrets,
  });
  runtime.upsertHome({
    id: 'home-world-1',
    name: 'Property',
    worldRevision: 3,
  });
  runtime.setActiveLease(true);
  const source = join(directory, 'source');
  mkdirSync(source, {recursive: true});
  writeFileSync(
    join(source, 'manifest.json'),
    JSON.stringify({schema_version: 3}),
  );
  const archive = join(directory, 'world.tar');
  await createTar(
    {
      cwd: source,
      file: archive,
      portable: true,
      noMtime: true,
      gzip: false,
    },
    ['manifest.json'],
  );
  const content = readFileSync(archive);
  const digest = createHash('sha256').update(content).digest('hex');
  const cache = new WorldCache(join(directory, 'worlds'), {
    fetchWorld: async () => {
      throw new Error('The cloud is intentionally unavailable.');
    },
  });
  let installedPath = '';
  const worlds = new AuthoredWorldService({
    root: join(directory, 'outbox'),
    runtime,
    store,
    cache,
    onWorldInstalled: async (_homeId, path) => {
      installedPath = path;
    },
    flushPending: async () => {},
  });
  const api = new EdgeApi({
    runtime,
    captures,
    identity: {} as DeviceIdentity,
    bearerToken: 'edge-admin-token',
    worlds,
    host: '127.0.0.1',
    port: 0,
  });
  const address = await api.listen();
  const origin = `http://${address.host}:${address.port}`;
  const headers = {
    authorization: 'Bearer edge-admin-token',
    'content-type': 'application/json',
    'idempotency-key': 'editor-world-home-world-1-3',
  };
  const payload = JSON.stringify({
    content_base64: content.toString('base64'),
    expected_world_revision: 3,
  });
  try {
    const commit = await fetch(
      `${origin}/api/v2/homes/home-world-1/world`,
      {method: 'PUT', headers, body: payload},
    );
    const commitBody = await commit.json();
    assert.equal(commit.status, 200, JSON.stringify(commitBody));
    assert.deepEqual(commitBody, {
      digest,
      world_revision: 4,
      cloud_sync: 'queued',
    });
    assert.equal(runtime.snapshot('home-world-1').home.worldRevision, 4);
    assert.equal(store.worldDigest('home-world-1'), digest);
    assert.equal(store.pendingWorldCommits('home-world-1').length, 1);
    assert.equal(installedPath, join(directory, 'worlds', digest));

    const replay = await fetch(
      `${origin}/api/v2/homes/home-world-1/world`,
      {method: 'PUT', headers, body: payload},
    );
    assert.equal(replay.status, 200);
    assert.equal(
      (await replay.json() as {world_revision: number}).world_revision,
      4,
    );
    assert.equal(store.pendingWorldCommits('home-world-1').length, 1);

    const download = await fetch(
      `${origin}/api/v2/homes/home-world-1/world`,
      {headers: {authorization: 'Bearer edge-admin-token'}},
    );
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('etag'), `"${digest}"`);
    assert.equal(download.headers.get('x-lumen-world-revision'), '4');
    assert.deepEqual(
      Buffer.from(await download.arrayBuffer()),
      content,
    );

    const stale = await fetch(
      `${origin}/api/v2/homes/home-world-1/world`,
      {
        method: 'PUT',
        headers: {
          ...headers,
          'idempotency-key': 'editor-world-home-world-1-stale',
        },
        body: payload,
      },
    );
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), {
      error: {
        code: 'revision_conflict',
        message: 'World revision conflict: expected 3, current 4.',
        expected_world_revision: 3,
        current_world_revision: 4,
      },
    });

    runtime.setActiveLease(false);
    const released = await fetch(
      `${origin}/api/v2/homes/home-world-1/world`,
      {
        method: 'PUT',
        headers: {
          ...headers,
          'idempotency-key': 'editor-world-home-world-1-released',
        },
        body: JSON.stringify({
          content_base64: content.toString('base64'),
          expected_world_revision: 4,
        }),
      },
    );
    assert.equal(released.status, 409);
    assert.equal(
      (await released.json() as {error: {code: string}}).error.code,
      'inactive_edge_lease',
    );
  } finally {
    await api.close();
    runtime.stop();
    captures.close();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
