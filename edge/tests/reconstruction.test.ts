import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {ConstantRelativeDepth, FixtureDecoder, proceduralRgb} from './depth-fixtures.js';
import {materializeActiveWorld, prepareActiveWorld} from '../services/active-world.js';
import {CaptureSpool} from '../services/capture.js';
import {
  type RgbFallbackFrame,
  RgbOnlyDepthFallback,
} from '../services/depth-anything.js';
import {MappingReconstructionService} from '../services/reconstruction.js';
import {EdgeStore} from '../services/store.js';
import {WorldCache} from '../services/world-cache.js';

function storeFrame(
  captures: CaptureSpool,
  captureId: string,
  frameId: string,
  payload: Buffer,
  metadata: Readonly<Record<string, unknown>>,
  frameSequence = 0,
  finish = true,
): void {
  const hash = createHash('sha256').update(payload).digest('hex');
  captures.acceptChunk({
    captureId,
    frameId,
    frameSequence,
    chunkIndex: 0,
    chunkCount: 1,
    sha256: hash,
    data: payload,
  });
  captures.completeFrame({
    captureId,
    frameId,
    frameSequence,
    chunkSha256: [hash],
    metadata,
  });
  if (finish) captures.finish(captureId);
}

function survey(captures: CaptureSpool, captureId: string, start: number, revision: number): void {
  for (const [index, position] of [[0, 0, 0], [1, 0, 0], [0, 0, 1]].entries()) {
    storeFrame(captures, captureId, `marker-${index}`, Buffer.alloc(8), {
      metric_depth: false, pose_confidence: 1,
      survey_anchor: {world_revision: revision, position_m: position},
      pose_transform_column_major: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...position, 1],
    }, start + index, index === 2);
  }
}

test('Android depth crop calibration reaches native input and unsupported maps are rejected', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-depth-crop-'));
  const captures = new CaptureSpool(join(directory, 'captures.sqlite'), join(directory, 'captures'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  store.setActiveLease(true);
  try {
    store.upsertHome({id: 'home-crop', name: 'Crop', lifecycle: 'draft',
      worldRevision: 0, configRevision: 0, eventSequence: 0});
    const adapter = join(directory, 'inspect-depth.mjs');
    writeFileSync(adapter, `
      import {readFileSync} from 'node:fs';
      const file = process.argv[process.argv.indexOf('--frames') + 1];
      const values = readFileSync(file, 'utf8').trim().split(/\\s+/).map(Number);
      const sx = values[4] / values[7], sy = values[5] / values[8];
      process.stdout.write(JSON.stringify({decision: 'pending', world_revision: 0,
        qualified_frames: 1, voxel_count: 0, preview_revision: 0, reasons: [],
        preview_points: [[values[9] * sx, values[10] * sy, values[11] * sx],
          [values[12] * sy, 0, 0]]}));
    `);
    const service = new MappingReconstructionService({executable: process.execPath,
      executableArguments: [adapter], workingDirectory: join(directory, 'work'), captures, store});
    mkdirSync(join(directory, 'world'));
    service.setWorld('home-crop', join(directory, 'world'));
    const depth = Buffer.alloc(320 * 240 * 4);
    const payload = Buffer.alloc(8 + depth.length);
    payload.writeUInt32BE(depth.length, 4);
    depth.copy(payload, 8);
    const metadata = {metric_depth: true, depth_format: 'float32_meters',
      depth_width: 320, depth_height: 240, depth_bytes_per_row: 1280,
      depth_bytes: depth.length, width: 640, height: 480, timestamp_ns: 1,
      pose_confidence: 1,
      pose_transform_column_major: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      intrinsics_column_major: [640, 0, 0, 0, 480, 0, 300, 200, 1]};
    captures.start('capture-crop', 'home-crop');
    storeFrame(captures, 'capture-crop', 'frame-crop', payload, {...metadata,
      depth_uv_to_rgb_pixels: [80, 60, 560, 60, 560, 420, 80, 420]});
    const result = await service.finish('home-crop', 'capture-crop');
    const actual = result.previewPoints.flat();
    const expected = [1280 / 3, 320, 440 / 3, 280 / 3, 0, 0];
    assert.equal(actual.length, expected.length);
    for (const [index, value] of expected.entries()) {
      assert.ok(Math.abs(Number(actual[index]) - value) < 1e-6);
    }
    captures.start('capture-shear', 'home-crop');
    storeFrame(captures, 'capture-shear', 'frame-shear', payload, {...metadata,
      depth_uv_to_rgb_pixels: [80, 60, 560, 80, 560, 420, 80, 420]});
    await assert.rejects(service.finish('home-crop', 'capture-shear'), /axis-aligned crop/u);
    assert.equal(store.home('home-crop')?.worldRevision, 0);
  } finally {
    captures.close();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('an older cloud acknowledgement cannot replace the current local world digest', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-world-outbox-'));
  const captures = new CaptureSpool(join(directory, 'captures.sqlite'), join(directory, 'captures'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  store.setActiveLease(true);
  const cloud = Object.assign(new EventEmitter(), {
    connected: true,
    uploadWorld: async (_homeId: string, baseRevision: number, content: Uint8Array) => {
      if (baseRevision === 1) throw new Error('Synthetic connection loss');
      return {worldRevision: 1, digest: createHash('sha256').update(content).digest('hex')};
    },
  });
  try {
    store.upsertHome({id: 'home-queued', name: 'Home', lifecycle: 'draft',
      worldRevision: 2, configRevision: 0, eventSequence: 0});
    store.setWorldDigest('home-queued', '2'.repeat(64));
    for (const revision of [1, 2]) {
      const archivePath = join(directory, `world-${revision}.tar`);
      writeFileSync(archivePath, `world-${revision}`);
      store.enqueueWorldCommit({homeId: 'home-queued', baseRevision: revision - 1,
        worldRevision: revision, archivePath});
    }
    const service = new MappingReconstructionService({
      executable: 'must-not-run', workingDirectory: join(directory, 'work'),
      captures, store, cloud,
    });
    await assert.rejects(service.flushPending(), /Synthetic connection loss/u);
    assert.equal(store.worldDigest('home-queued'), '2'.repeat(64));
    assert.equal(store.home('home-queued')?.worldRevision, 2);
    assert.deepEqual(store.pendingWorldCommits().map((item) => item.worldRevision), [2]);
  } finally {
    captures.close();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

for (const failFirst of [false, true]) {
  test(`world outbox drains commits queued during upload and preserves retries (${failFirst})`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-world-drain-'));
    const captures = new CaptureSpool(join(directory, 'captures.sqlite'), join(directory, 'captures'));
    const store = new EdgeStore(join(directory, 'edge.sqlite'));
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const uploads: number[] = [];
    let first = true;
    const cloud = Object.assign(new EventEmitter(), {
      connected: true,
      uploadWorld: async (_homeId: string, baseRevision: number, content: Uint8Array) => {
        uploads.push(baseRevision + 1);
        if (first) {
          first = false;
          entered.resolve();
          await gate.promise;
          if (failFirst) throw new Error('Synthetic upload failure');
        }
        return {worldRevision: baseRevision + 1, digest: createHash('sha256').update(content).digest('hex')};
      },
    });
    try {
      store.upsertHome({id: 'home-drain', name: 'Home', lifecycle: 'draft',
        worldRevision: 2, configRevision: 0, eventSequence: 0});
      const enqueue = (revision: number): void => {
        const archivePath = join(directory, `world-${revision}.tar`);
        writeFileSync(archivePath, `world-${revision}`);
        store.enqueueWorldCommit({homeId: 'home-drain', baseRevision: revision - 1,
          worldRevision: revision, archivePath});
      };
      enqueue(1);
      const service = new MappingReconstructionService({executable: 'must-not-run',
        workingDirectory: join(directory, 'work'), captures, store, cloud});
      const draining = service.flushPending();
      const failed = failFirst ? assert.rejects(draining, /Synthetic upload failure/u) : undefined;
      await entered.promise;
      enqueue(2);
      await service.flushPending();
      gate.resolve();
      if (failed) {
        await failed;
        assert.deepEqual(store.pendingWorldCommits().map((commit) => commit.worldRevision), [1, 2]);
        assert.equal(readFileSync(join(directory, 'world-1.tar'), 'utf8'), 'world-1');
        await service.flushPending();
      } else await draining;
      assert.deepEqual(uploads, failFirst ? [1, 1, 2] : [1, 2]);
      assert.deepEqual(store.pendingWorldCommits(), []);
      assert.equal(store.worldDigest('home-drain'), createHash('sha256').update('world-2').digest('hex'));
      await service.flushPending();
      assert.equal(uploads.length, failFirst ? 3 : 2);
    } finally {
      gate.resolve();
      captures.close();
      store.close();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}

test('RGB-only captures remain honest and are purged after bounded processing', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-reconstruction-'));
  const captures = new CaptureSpool(
    join(directory, 'captures.sqlite'),
    join(directory, 'captures'),
  );
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  store.setActiveLease(true);
  try {
    store.upsertHome({
      id: 'home-rgb',
      name: 'RGB Home',
      lifecycle: 'draft',
      worldRevision: 0,
      configRevision: 0,
      eventSequence: 0,
    });
    captures.start('capture-rgb', 'home-rgb');
    const rgb = Buffer.from('jpeg');
    const payload = Buffer.alloc(8 + rgb.length);
    payload.writeUInt32BE(rgb.length, 0);
    payload.writeUInt32BE(0, 4);
    rgb.copy(payload, 8);
    storeFrame(captures, 'capture-rgb', 'frame-rgb', payload, {
      metric_depth: false,
      depth_bytes: 0,
      timestamp_ns: 1,
    });
    const service = new MappingReconstructionService({
      executable: 'must-not-run',
      workingDirectory: join(directory, 'work'),
      captures,
      store,
    });
    service.setWorld('home-rgb', join(directory, 'home.lumenworld'));
    const result = await service.finish('home-rgb', 'capture-rgb');
    assert.equal(result.decision, 'pending');
    assert.deepEqual(result.reasons, ['metric_depth_unavailable']);
    assert.equal(result.cloudSync, 'not_required');
    assert.throws(
      () => captures.resume('capture-rgb'),
      /unknown capture/iu,
    );
  } finally {
    captures.close();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('metric depth commits locally and remains queued if its connected cloud upload fails', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-reconstruction-'));
  const captures = new CaptureSpool(
    join(directory, 'captures.sqlite'),
    join(directory, 'captures'),
  );
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  store.setActiveLease(true);
  try {
    store.upsertHome({
      id: 'home-depth',
      name: 'Depth Home',
      lifecycle: 'draft',
      worldRevision: 4,
      configRevision: 0,
      eventSequence: 0,
    });
    captures.start('capture-depth', 'home-depth');
    const depth = Buffer.alloc(4);
    depth.writeFloatLE(2.0, 0);
    const payload = Buffer.alloc(8 + depth.length);
    payload.writeUInt32BE(0, 0);
    payload.writeUInt32BE(depth.length, 4);
    depth.copy(payload, 8);
    storeFrame(captures, 'capture-depth', 'frame-depth', payload, {
      metric_depth: true,
      depth_format: 'float32_meters',
      depth_width: 1,
      depth_height: 1,
      depth_bytes_per_row: 4,
      depth_bytes: 4,
      width: 1,
      height: 1,
      timestamp_ns: 100,
      pose_confidence: 1,
      pose_transform_column_major: [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ],
      intrinsics_column_major: [
        1, 0, 0,
        0, 1, 0,
        0, 0, 1,
      ],
    }, 0, false);
    survey(captures, 'capture-depth', 1, 4);
    const adapter = join(directory, 'fake-reconstruct.mjs');
    writeFileSync(
      adapter,
      `process.stdout.write(JSON.stringify({
        decision: "commit",
        world_revision: 5,
        qualified_frames: 1,
        voxel_count: 3,
        preview_revision: 2,
        reasons: [],
        preview_points: [[0, 0, 2]]
      }) + "\\n");`,
      {mode: 0o700},
    );
    chmodSync(adapter, 0o700);
    let installedRevision = 0;
    const worldPath = join(directory, 'home.lumenworld');
    mkdirSync(worldPath);
    writeFileSync(
      join(worldPath, 'manifest.json'),
      '{"schema_version":3}',
    );
    const worldCache = new WorldCache(join(directory, 'world-cache'), {
      fetchWorld: async () => {
        throw new Error('Cloud download should not be used.');
      },
    });
    const service = new MappingReconstructionService({
      executable: process.execPath,
      executableArguments: [adapter],
      workingDirectory: join(directory, 'work'),
      captures,
      store,
      worldCache,
      cloud: Object.assign(new EventEmitter(), {
        connected: true,
        uploadWorld: async () => { throw new Error('Synthetic connection loss'); },
      }),
      onWorldUpdated: (_homeId, _path, revision) => {
        installedRevision = revision;
      },
    });
    service.setWorld('home-depth', worldPath);
    const result = await service.finish('home-depth', 'capture-depth');
    assert.equal(result.decision, 'commit');
    assert.equal(result.worldRevision, 5);
    assert.equal(result.voxelCount, 3);
    assert.deepEqual(result.previewPoints, [[0, 0, 2]]);
    assert.equal(installedRevision, 5);
    assert.equal(store.pendingWorldCommits().length, 1);
    assert.equal(result.cloudSync, 'queued');
    assert.equal(store.home('home-depth')?.worldRevision, 5);
    const digest = store.worldDigest('home-depth');
    assert.match(digest ?? '', /^[a-f0-9]{64}$/u);
    assert.ok(await worldCache.bundle(digest!));
    assert.throws(
      () => captures.resume('capture-depth'),
      /unknown capture/iu,
    );
  } finally {
    captures.close();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

for (const failureStage of ['activation', 'database', 'prune', 'validation', 'capacity', 'quota_race'] as const) {
test(`a reconstruction ${failureStage} failure preserves the serving world, files, revision, and digest`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-reconstruction-reject-'));
  const captures = new CaptureSpool(join(directory, 'captures.sqlite'), join(directory, 'captures'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  store.setActiveLease(true);
  try {
    store.upsertHome({id: 'home-1', name: 'Home', lifecycle: 'draft',
      worldRevision: 0, configRevision: 0, eventSequence: 0});
    store.setWorldDigest('home-1', '0'.repeat(64));
    captures.start('capture-1', 'home-1');
    const payload = Buffer.alloc(12);
    payload.writeUInt32BE(4, 4);
    payload.writeFloatLE(2, 8);
    storeFrame(captures, 'capture-1', 'frame-1', payload, {
      ...rgbMetadata(1, 0), metric_depth: true, depth_format: 'float32_meters',
      depth_width: 1, depth_height: 1, depth_bytes_per_row: 4, depth_bytes: 4,
    });
    const source = join(directory, 'original.lumenworld');
    mkdirSync(source);
    writeFileSync(join(source, 'manifest.json'), '{"schema_version":3}');
    writeFileSync(join(source, 'marker'), 'original');
    const world = await materializeActiveWorld(directory, 'home-1', source);
    const adapter = join(directory, 'reject-candidate.mjs');
    writeFileSync(adapter, `
      import {writeFileSync} from 'node:fs';
      import {join} from 'node:path';
      const world = process.argv[process.argv.indexOf('--world') + 1];
      writeFileSync(join(world, 'marker'), 'candidate');
      process.stdout.write(JSON.stringify({decision:'commit', world_revision:1,
        qualified_frames:1, voxel_count:1, preview_revision:1, reasons:[], preview_points:[]}));
    `);
    let serving = 'original';
    store.upsertZone({homeId: 'home-1', id: 'obsolete', active: true, transition: 'on', reasons: []});
    let capacityChecks = 0;
    if (failureStage === 'capacity' || failureStage === 'quota_race') {
      const capacity = store.assertWorldCapacity.bind(store);
      store.assertWorldCapacity = bytes => {
        capacity(bytes);
        ++capacityChecks;
        if (capacityChecks === (failureStage === 'capacity' ? 1 : 2))
          throw new Error(`Synthetic ${failureStage} rejection`);
      };
    }
    if (failureStage === 'prune') {
      const prune = store.pruneWorldRuntime.bind(store);
      store.pruneWorldRuntime = (...args) => {prune(...args); throw new Error('Synthetic prune rejection');};
    }
    if (failureStage === 'database') {
      store.setWorldDigest = () => { throw new Error('Synthetic database rejection'); };
    }
    const service = new MappingReconstructionService({
      executable: process.execPath, executableArguments: [adapter],
      workingDirectory: join(directory, 'work'), captures, store,
      worldCache: new WorldCache(join(directory, 'cache'), {fetchWorld: async () => { throw new Error('Unexpected download'); }}),
      cloud: Object.assign(new EventEmitter(), {connected: false,
        uploadWorld: async () => { throw new Error('Unexpected upload'); }}),
      onWorldUpdated: async (homeId, candidatePath) => {
        assert.notEqual(candidatePath, world);
        assert.equal(readFileSync(join(candidatePath, 'marker'), 'utf8'), 'candidate');
        assert.notEqual(failureStage, 'capacity', 'preflight quota rejection must precede installation');
        if (failureStage === 'activation') throw new Error('Synthetic activation rejection');
        const prepared = await prepareActiveWorld(directory, homeId, candidatePath);
        return {
          configuration: {schemaVersion: 3, propertyBoundaryConfirmed: false,
            sections: [], zones: [], fixtures: [], cameras: [], portals: []},
          validate: () => {
            if (failureStage === 'validation') throw new Error('Synthetic validation rejection');
          },
          rollback: () => prepared.rollback(),
          commit: async () => { serving = 'candidate'; await prepared.commit(); },
        };
      },
    });
    service.setWorld('home-1', world);
    await assert.rejects(service.finish('home-1', 'capture-1'), new RegExp(`Synthetic ${failureStage} rejection`, 'u'));
    assert.equal(serving, 'original');
    assert.equal(readFileSync(join(world, 'marker'), 'utf8'), 'original');
    assert.equal(store.home('home-1')?.worldRevision, 0);
    assert.equal(store.worldDigest('home-1'), '0'.repeat(64));
    assert.deepEqual(store.pendingWorldCommits(), []);
    assert.equal(store.zones('home-1').length, 1);
    assert.deepEqual(readdirSync(join(directory, 'work', 'world-outbox', 'home-1')), []);
    assert.equal(captures.resume('capture-1').state, 'complete');
  } finally {
    captures.close();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
}

for (const layout of ['original', 'offset view', 'truncated', 'wrong type']) {
test(`scaled RGB fallback depth handed to native reconstruction (${layout})`, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-reconstruction-'));
  const captures = new CaptureSpool(
    join(directory, 'captures.sqlite'),
    join(directory, 'captures'),
  );
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  store.setActiveLease(true);
  try {
    store.upsertHome({
      id: 'home-rgb-scaled',
      name: 'RGB Scaled Home',
      lifecycle: 'draft',
      worldRevision: 2,
      configRevision: 0,
      eventSequence: 0,
    });
    captures.start('capture-rgb-scaled', 'home-rgb-scaled');
    const firstPayload = rgbPayload(Buffer.from('jpeg-first'));
    const secondPayload = rgbPayload(Buffer.from('jpeg-second'));
    storeFrame(
      captures,
      'capture-rgb-scaled',
      'frame-first',
      firstPayload,
      rgbMetadata(1, 0),
      0,
      false,
    );
    storeFrame(
      captures,
      'capture-rgb-scaled',
      'frame-second',
      secondPayload,
      rgbMetadata(2, 0.2),
      1,
      false,
    );
    survey(captures, 'capture-rgb-scaled', 2, 2);
    const width = 64;
    const height = 48;
    const fallback = new RgbOnlyDepthFallback(
      new FixtureDecoder([
        proceduralRgb(width, height, 0),
        proceduralRgb(width, height, 4.8),
      ], width, height),
      new ConstantRelativeDepth(width, height),
    );
    if (layout !== 'original') {
      const generate = fallback.reconstruct.bind(fallback);
      t.mock.method(fallback, 'reconstruct', async (input: readonly RgbFallbackFrame[]) => {
        const result = await generate(input);
        return {...result, frames: result.frames.map(frame => {
          const padded = new Float32Array(frame.depthMeters.length + 2).fill(-99);
          const depthMeters = padded.subarray(1, -1);
          depthMeters.set(frame.depthMeters);
          depthMeters.set([1.25, -0, Number.NaN]);
          if (layout === 'wrong type') return {...frame, depthMeters: new Float64Array(depthMeters)};
          return {...frame, depthMeters: layout === 'truncated' ? depthMeters.subarray(1) : depthMeters};
        })};
      });
    }
    const adapter = join(directory, 'fake-rgb-reconstruct.mjs');
    writeFileSync(
      adapter,
      `import {readFileSync} from "node:fs";
      const index = process.argv.indexOf("--frames");
      const manifest = readFileSync(process.argv[index + 1], "utf8");
      if (!manifest.includes(" 1 64 48 256 64 48 ")) process.exit(9);
      if (${layout === 'offset view'}) {
        for (const line of manifest.trim().split("\\n")) {
          const bytes = readFileSync(JSON.parse(line.slice(line.indexOf('"'))));
          if (bytes.length !== 64 * 48 * 4 || bytes.readFloatLE(0) !== 1.25 ||
              !Object.is(bytes.readFloatLE(4), -0) || !Number.isNaN(bytes.readFloatLE(8))) process.exit(10);
        }
      }
      process.stdout.write(JSON.stringify({
        decision: "commit",
        world_revision: 3,
        qualified_frames: 2,
        voxel_count: 8,
        preview_revision: 3,
        reasons: [],
        preview_points: [[0, 0, 2]]
      }) + "\\n");`,
      {mode: 0o700},
    );
    chmodSync(adapter, 0o700);
    const service = new MappingReconstructionService({
      executable: process.execPath,
      executableArguments: [adapter],
      workingDirectory: join(directory, 'work'),
      captures,
      store,
      rgbDepthFallback: fallback,
    });
    mkdirSync(join(directory, 'home.lumenworld'));
    service.setWorld(
      'home-rgb-scaled',
      join(directory, 'home.lumenworld'),
    );
    if (layout === 'truncated' || layout === 'wrong type') {
      await assert.rejects(service.finish('home-rgb-scaled', 'capture-rgb-scaled'),
        layout === 'truncated' ? /depth sample count/u : /Float32Array/u);
      assert.equal(store.home('home-rgb-scaled')?.worldRevision, 2);
      return;
    }
    const result = await service.finish(
      'home-rgb-scaled',
      'capture-rgb-scaled',
    );
    assert.equal(result.decision, 'commit');
    assert.equal(result.qualifiedFrames, 2);
    assert.deepEqual(result.reasons, []);
  } finally {
    captures.close();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
}

function rgbPayload(rgb: Buffer): Buffer {
  const payload = Buffer.alloc(8 + rgb.length);
  payload.writeUInt32BE(rgb.length, 0);
  payload.writeUInt32BE(0, 4);
  rgb.copy(payload, 8);
  return payload;
}

function rgbMetadata(
  timestampNs: number,
  cameraX: number,
): Readonly<Record<string, unknown>> {
  return {
    metric_depth: false,
    depth_format: 'none',
    rgb_format: 'jpeg',
    width: 64,
    height: 48,
    depth_bytes: 0,
    timestamp_ns: timestampNs,
    pose_confidence: 1,
    pose_transform_column_major: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      cameraX, 0, 0, 1,
    ],
    intrinsics_column_major: [
      48, 0, 0,
      0, 48, 0,
      32, 24, 1,
    ],
  };
}

for (const stage of ['before', 'native', 'prepare', 'regranted', 'queued'] as const) {
  test(`lease release ${stage} reconstruction cannot replace the authored world`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-mapping-lease-'));
    const captures = new CaptureSpool(join(directory, 'captures.sqlite'), join(directory, 'captures'));
    const store = new EdgeStore(join(directory, 'edge.sqlite'));
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let committed = false;
    let rolledBack = false;
    try {
      store.upsertHome({id: 'home-1', name: 'Home', lifecycle: 'draft', worldRevision: 0, configRevision: 0, eventSequence: 0});
      store.setActiveLease(stage !== 'before');
      const source = join(directory, 'world');
      mkdirSync(source);
      writeFileSync(join(source, 'marker'), 'original');
      captures.start('capture-1', 'home-1');
      const payload = Buffer.alloc(12);
      payload.writeUInt32BE(4, 4); payload.writeFloatLE(2, 8);
      storeFrame(captures, 'capture-1', 'frame-1', payload, {...rgbMetadata(1, 0),
        metric_depth: true, depth_format: 'float32_meters', depth_width: 1,
        depth_height: 1, depth_bytes_per_row: 4, depth_bytes: 4});
      const adapter = join(directory, 'native.mjs');
      writeFileSync(adapter, `
        import {writeFileSync} from 'node:fs';
        import {join} from 'node:path';
        const path = process.argv[process.argv.indexOf('--world') + 1];
        writeFileSync(join(path, 'marker'), 'candidate');
        process.stdout.write(JSON.stringify({decision:'commit',world_revision:1,
          qualified_frames:1,voxel_count:1,preview_revision:1,reasons:[],preview_points:[]}));
      `);
      const readFrame = captures.readFrame.bind(captures);
      if (stage === 'native') captures.readFrame = (captureId, frameId) => {
        store.setActiveLease(false);
        return readFrame(captureId, frameId);
      };
      const preparing = stage === 'prepare' || stage === 'regranted';
      const service = new MappingReconstructionService({executable: process.execPath,
        executableArguments: [adapter], workingDirectory: join(directory, 'work'), captures, store,
        ...(preparing ? {onWorldUpdated: async (_home: string, candidate: string) => {
          const prepared = await prepareActiveWorld(directory, 'home-1', candidate);
          entered.resolve(); await gate.promise;
          return {commit: async () => { committed = true; await prepared.commit(); },
            rollback: async () => { rolledBack = true; await prepared.rollback(); }};
        }} : {})});
      service.setWorld('home-1', source);
      const queue = stage === 'queued' ? store.serializeWorldMutation('home-1', async () => {
        entered.resolve();
        await gate.promise;
      }) : undefined;
      const operation = service.finish('home-1', 'capture-1');
      const rejected = assert.rejects(operation, /no longer holds the active lease/u);
      if (preparing || queue) {
        await entered.promise;
        store.setActiveLease(false);
        if (stage !== 'prepare') store.setActiveLease(true);
        gate.resolve();
      }
      await queue;
      await rejected;
      assert.equal(readFileSync(join(source, 'marker'), 'utf8'), 'original');
      assert.equal(store.home('home-1')?.worldRevision, 0);
      assert.deepEqual(store.pendingWorldCommits(), []);
      assert.equal(captures.resume('capture-1').state, 'complete');
      assert.equal(committed, false);
      assert.equal(rolledBack, preparing);
      if (stage === 'queued' || stage === 'regranted') {
        assert.equal((await service.finish('home-1', 'capture-1')).decision, 'commit');
        assert.equal(store.home('home-1')?.worldRevision, 1);
      }
    } finally {
      gate.resolve(); captures.close(); store.close();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}

test('a mismatched archive digest retains the exact outbox payload and serving digest', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-bad-receipt-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const captures = new CaptureSpool(join(directory, 'capture.sqlite'), join(directory, 'frames'));
  try {
    store.upsertHome({id: 'home', name: 'Home', lifecycle: 'draft',
      worldRevision: 1, configRevision: 0, eventSequence: 0});
    const archivePath = join(directory, 'world.tar');
    const archive = Buffer.from('an archive');
    const digest = createHash('sha256').update(archive).digest('hex');
    writeFileSync(archivePath, archive);
    store.setWorldDigest('home', digest);
    const queued = store.enqueueWorldCommit({homeId: 'home', baseRevision: 0, worldRevision: 1,
      archivePath, archiveBytes: archive.byteLength, archiveDigest: digest});
    assert.equal(queued.archiveDigest, digest);
    assert.equal(queued.archiveBytes, archive.byteLength);
    assert.deepEqual(store.pendingWorldCommits('home'), [queued]);
    let bad = true, attempts = 0;
    const cloud = Object.assign(new EventEmitter(), {
      connected: true,
      uploadWorld: async () => {
        ++attempts;
        return {worldRevision: 1, digest: bad ? 'f'.repeat(64) : digest};
      },
    });
    const service = new MappingReconstructionService({executable: 'unused',
      workingDirectory: directory, captures, store, cloud});
    writeFileSync(archivePath, archive.subarray(1));
    await assert.rejects(service.flushPending(), /size/u);
    writeFileSync(archivePath, Buffer.alloc(archive.length, 1));
    await assert.rejects(service.flushPending(), /digest/u);
    assert.equal(attempts, 0);
    assert.deepEqual(store.pendingWorldCommits(), [queued]);
    writeFileSync(archivePath, archive);
    await assert.rejects(service.flushPending(), /digest/u);
    assert.equal(attempts, 1);
    assert.deepEqual(readFileSync(archivePath), archive);
    assert.equal(store.pendingWorldCommits().length, 1);
    assert.equal(store.worldDigest('home'), digest);
    bad = false;
    await service.flushPending();
    assert.deepEqual(store.pendingWorldCommits(), []);
  } finally {
    captures.close();
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
