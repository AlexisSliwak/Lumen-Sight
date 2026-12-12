import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import filesystem from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {create as createTar} from 'tar';
import {EdgeRuntime} from '../runtime.js';
import {EdgeApi} from '../server.js';
import {materializeActiveWorld, prepareActiveWorld} from '../services/active-world.js';
import {AuthoredWorldService} from '../services/authored-world.js';
import {CaptureSpool} from '../services/capture.js';
import type {DeviceIdentity} from '../services/device-identity.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';
import {WorldCache} from '../services/world-cache.js';

test('an authored world database failure restores files and never switches the serving runtime', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-authored-world-rollback-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const runtime = new EdgeRuntime({edgeId: 'edge-1', store,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 4).toString('base64'))});
  try {
    runtime.upsertHome({id: 'home-1', name: 'Home'});
    runtime.setActiveLease(true);
    store.upsertZone({homeId: 'home-1', id: 'obsolete', active: true, transition: 'on', reasons: []});
    store.setWorldDigest('home-1', '0'.repeat(64));
    const source = join(directory, 'original');
    const candidate = join(directory, 'candidate');
    mkdirSync(source);
    mkdirSync(candidate);
    writeFileSync(join(source, 'marker'), 'original');
    writeFileSync(join(candidate, 'marker'), 'candidate');
    const active = await materializeActiveWorld(directory, 'home-1', source);
    let serving = 'original';
    const service = new AuthoredWorldService({
      root: join(directory, 'outbox'), store, runtime,
      cache: {installContent: async () => candidate} as unknown as WorldCache,
      onWorldInstalled: async (homeId, path) => {
        const prepared = await prepareActiveWorld(directory, homeId, path);
        return {
          configuration: {schemaVersion: 3, propertyBoundaryConfirmed: false,
            sections: [], zones: [], fixtures: [], cameras: [], portals: []},
          rollback: () => prepared.rollback(),
          commit: async () => {
            assert.equal(store.home(homeId)?.worldRevision, 1);
            assert.equal(store.pendingWorldCommits(homeId).length, 1);
            serving = 'candidate';
            await prepared.commit();
          },
        };
      },
      flushPending: async () => {},
    });
    const recordCommand = store.recordCommand.bind(store);
    store.recordCommand = () => { throw new Error('Synthetic SQLite write failure'); };
    const input = {homeId: 'home-1', content: Buffer.from('candidate bundle'),
      expectedWorldRevision: 0, idempotencyKey: 'world-rollback-key'};
    const write = t.mock.method(filesystem, 'writeFile', async (path: string) => {
      writeFileSync(path, 'partial archive');
      throw new Error('Synthetic partial write');
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(service.commit(input), /Synthetic partial write/u);
    } finally {
      write.mock.restore();
      syncBuiltinESMExports();
    }
    const homeKey = createHash('sha256').update('home-1').digest('hex');
    assert.deepEqual(readdirSync(join(directory, 'outbox', homeKey)), []);
    assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'original');
    await assert.rejects(service.commit(input), /Synthetic SQLite write failure/u);
    assert.equal(serving, 'original');
    assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'original');
    assert.equal(runtime.snapshot('home-1').home.worldRevision, 0);
    assert.equal(store.worldDigest('home-1'), '0'.repeat(64));
    assert.deepEqual(store.pendingWorldCommits(), []);
    assert.equal(store.zones('home-1').length, 1);

    store.recordCommand = recordCommand;
    const prune = store.pruneWorldRuntime.bind(store);
    store.pruneWorldRuntime = (...args) => {prune(...args); throw new Error('Synthetic prune failure');};
    await assert.rejects(service.commit(input), /Synthetic prune failure/u);
    assert.equal(serving, 'original');
    assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'original');
    assert.equal(store.home('home-1')?.worldRevision, 0);
    assert.deepEqual(store.pendingWorldCommits(), []);
    assert.equal(store.zones('home-1').length, 1);
    store.pruneWorldRuntime = prune;
    assert.equal((await service.commit(input)).worldRevision, 1);
    assert.deepEqual(store.zones('home-1'), []);
    assert.equal(serving, 'candidate');
    assert.equal(readFileSync(join(active, 'marker'), 'utf8'), 'candidate');
  } finally {
    runtime.stop();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('world writers share a home queue and authored receipts are scoped to their home', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-serialization-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const runtime = new EdgeRuntime({edgeId: 'edge-1', store,
    secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 4).toString('base64'))});
  for (const id of ['home-1', 'home-2']) runtime.upsertHome({id, name: id});
  runtime.setActiveLease(true);
  const installed: string[] = [];
  const cache = {installContent: async () => directory} as unknown as WorldCache;
  let unlock!: () => void;
  let announce!: () => void;
  const gate = new Promise<void>((resolve) => { unlock = resolve; });
  const entered = new Promise<void>((resolve) => { announce = resolve; });
  const options = {
    root: join(directory, 'outbox'), store, runtime, cache,
    onWorldInstalled: async (homeId: string) => {
      installed.push(homeId);
      if (homeId === 'home-1') { announce(); await gate; }
    },
    flushPending: async () => {},
  };
  const firstService = new AuthoredWorldService(options);
  const secondService = new AuthoredWorldService(options);
  const input = {homeId: 'home-1', content: Buffer.from('synthetic bundle'),
    expectedWorldRevision: 0, idempotencyKey: 'shared-key-0001'};
  try {
    const first = firstService.commit(input);
    await entered;
    const competing = assert.rejects(secondService.commit({...input, idempotencyKey: 'competing-key-0002'}), /revision conflict/iu);
    const otherHome = await secondService.commit({...input, homeId: 'home-2'});
    assert.equal(otherHome.worldRevision, 1);
    assert.equal(runtime.snapshot('home-2').home.worldRevision, 1);
    unlock();
    await first;
    await competing;
    assert.deepEqual(installed, ['home-1', 'home-2']);
    assert.equal((await secondService.commit({...input, homeId: 'home-2'})).worldRevision, 1);
    assert.equal(store.pendingWorldCommits().length, 2);
  } finally {
    unlock();
    runtime.stop();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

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

    const metadata = await fetch(
      `${origin}/api/v2/homes/home-world-1/world`,
      {method: 'HEAD', headers: {authorization: 'Bearer edge-admin-token'}},
    );
    assert.equal(metadata.status, 200);
    assert.equal(metadata.headers.get('etag'), `"${digest}"`);
    assert.equal(metadata.headers.get('x-lumen-world-revision'), '4');
    assert.equal(await metadata.text(), '');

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

    writeFileSync(join(source, 'manifest.json'), JSON.stringify({schema_version: 3, name: 'Revision five'}));
    await createTar({cwd: source, file: archive, portable: true, noMtime: true}, ['manifest.json']);
    const next = await worlds.commit({homeId: 'home-world-1', expectedWorldRevision: 4,
      content: readFileSync(archive), idempotencyKey: 'new-revision-five'});
    assert.notEqual(next.digest, digest);
    assert.equal(worlds.metadata('home-world-1').previousDigest, digest);
    const restore = (previous: string, revision: number, key: string) => fetch(
      `${origin}/api/v2/homes/home-world-1/world`, {method: 'PUT',
        headers: {...headers, 'idempotency-key': key},
        body: JSON.stringify({previous_digest: previous, expected_world_revision: revision})});
    assert.equal((await restore(digest, 4, 'stale-restore')).status, 409);
    assert.equal((await restore(next.digest, 5, 'other-restore')).status, 400);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await restore(digest, 5, 'recover-revision-four');
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), {digest, world_revision: 6, cloud_sync: 'queued'});
    }
    assert.equal(store.pendingWorldCommits('home-world-1').length, 3);
    assert.equal(worlds.metadata('home-world-1').previousDigest, next.digest);
    assert.deepEqual(Buffer.from((await worlds.current('home-world-1')).content), content);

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

for (const stage of ['before', 'during', 'regranted', 'queued'] as const) {
  test(`lease release ${stage} authored preparation cannot publish a world`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-authored-lease-'));
    const store = new EdgeStore(join(directory, 'edge.sqlite'));
    const runtime = new EdgeRuntime({edgeId: 'edge-1', store,
      secrets: new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 4).toString('base64'))});
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let rolledBack = false;
    let committed = false;
    let renew = false;
    try {
      runtime.upsertHome({id: 'home-1', name: 'Home'});
      runtime.setActiveLease(stage !== 'before');
      const service = new AuthoredWorldService({root: join(directory, 'outbox'), store, runtime,
        cache: {installContent: async () => directory} as unknown as WorldCache,
        onWorldInstalled: async () => {
          entered.resolve();
          await gate.promise;
          if (renew) runtime.setActiveLease(true);
          return {commit: async () => { committed = true; }, rollback: async () => { rolledBack = true; }};
        }, flushPending: async () => {}});
      const queue = stage === 'queued' ? store.serializeWorldMutation('home-1', async () => {
        entered.resolve();
        await gate.promise;
      }) : undefined;
      const input = {homeId: 'home-1', expectedWorldRevision: 0,
        content: Buffer.from('candidate'), idempotencyKey: 'released-world-command'};
      const operation = service.commit(input);
      const rejection = assert.rejects(operation, /no longer holds the active lease/u);
      if (stage !== 'before') {
        await entered.promise;
        runtime.setActiveLease(false);
        if (stage !== 'during') runtime.setActiveLease(true);
        gate.resolve();
      }
      await queue;
      await rejection;
      assert.equal(committed, false);
      assert.equal(rolledBack, stage === 'during' || stage === 'regranted');
      assert.equal(store.home('home-1')?.worldRevision, 0);
      assert.deepEqual(store.pendingWorldCommits(), []);
      if (stage === 'queued' || stage === 'regranted') {
        // Repeated ready/renew messages for the current owner preserve live work.
        renew = true;
        assert.equal((await service.commit(input)).worldRevision, 1);
        assert.equal(committed, true);
      }
    } finally {
      gate.resolve();
      runtime.stop(); store.close();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}
