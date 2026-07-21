import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {CaptureSpool} from '../services/capture.js';
import {
  RgbOnlyDepthFallback,
  type DecodedRgbFrame,
  type RelativeDepthInference,
  type RelativeInverseDepth,
  type RgbImageDecoder,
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

test('RGB-only captures remain honest and are purged after bounded processing', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-reconstruction-'));
  const captures = new CaptureSpool(
    join(directory, 'captures.sqlite'),
    join(directory, 'captures'),
  );
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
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

test('metric depth metadata is handed to the native reconstruction adapter', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-reconstruction-'));
  const captures = new CaptureSpool(
    join(directory, 'captures.sqlite'),
    join(directory, 'captures'),
  );
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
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
    });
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
    assert.equal(store.pendingWorldCommits().length, 0);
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

test('scaled RGB fallback depth is the only monocular output handed to native reconstruction', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-reconstruction-'));
  const captures = new CaptureSpool(
    join(directory, 'captures.sqlite'),
    join(directory, 'captures'),
  );
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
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
      true,
    );
    const width = 64;
    const height = 48;
    const fallback = new RgbOnlyDepthFallback(
      new ReconstructionRgbDecoder([
        reconstructionTexture(width, height, 0),
        reconstructionTexture(width, height, 4.8),
      ], width, height),
      new ReconstructionRelativeDepth(width, height),
    );
    const adapter = join(directory, 'fake-rgb-reconstruct.mjs');
    writeFileSync(
      adapter,
      `import {readFileSync} from "node:fs";
      const index = process.argv.indexOf("--frames");
      const manifest = readFileSync(process.argv[index + 1], "utf8");
      if (!manifest.includes(" 1 64 48 256 64 48 ")) process.exit(9);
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
    service.setWorld(
      'home-rgb-scaled',
      join(directory, 'home.lumenworld'),
    );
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

class ReconstructionRgbDecoder implements RgbImageDecoder {
  readonly #frames: readonly Uint8Array[];
  readonly #width: number;
  readonly #height: number;
  #index = 0;

  constructor(
    frames: readonly Uint8Array[],
    width: number,
    height: number,
  ) {
    this.#frames = frames;
    this.#width = width;
    this.#height = height;
  }

  async decode(
    _encoded: Uint8Array,
    width: number,
    height: number,
  ): Promise<DecodedRgbFrame> {
    assert.equal(width, this.#width);
    assert.equal(height, this.#height);
    return {width, height, rgb: this.#frames[this.#index++]!};
  }
}

class ReconstructionRelativeDepth implements RelativeDepthInference {
  readonly #width: number;
  readonly #height: number;

  constructor(width: number, height: number) {
    this.#width = width;
    this.#height = height;
  }

  async infer(_frame: DecodedRgbFrame): Promise<RelativeInverseDepth> {
    return {
      kind: 'relative_inverse_depth',
      width: this.#width,
      height: this.#height,
      values: new Float32Array(this.#width * this.#height).fill(1),
    };
  }
}

function reconstructionTexture(
  width: number,
  height: number,
  shift: number,
): Uint8Array {
  const result = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sourceX = x + shift;
      const value = Math.max(
        0,
        Math.min(
          1,
          0.5 +
            0.22 * Math.sin(sourceX * 0.31) +
            0.18 * Math.cos(y * 0.27) +
            0.1 * Math.sin((sourceX + y) * 0.17),
        ),
      );
      const byte = Math.round(value * 255);
      const offset = (y * width + x) * 3;
      result[offset] = byte;
      result[offset + 1] = byte;
      result[offset + 2] = byte;
    }
  }
  return result;
}
