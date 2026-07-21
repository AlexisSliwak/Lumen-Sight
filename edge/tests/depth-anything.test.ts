import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {
  DEPTH_ANYTHING_INPUT_SIZE,
  DEPTH_ANYTHING_V2_SMALL_BYTES,
  DEPTH_ANYTHING_V2_SMALL_SHA256,
  decodeDepthAnythingOutput,
  FfmpegJpegDecoder,
  prepareDepthAnythingInput,
  RgbOnlyDepthFallback,
  verifyDepthAnythingArtifact,
  type DecodedRgbFrame,
  type RelativeDepthInference,
  type RelativeInverseDepth,
  type RgbFallbackFrame,
  type RgbImageDecoder,
} from '../services/depth-anything.js';

test('model manifest pins the reviewed Depth Anything V2 Small release', () => {
  const manifest = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL('../../../models/manifest.json', import.meta.url),
      ),
      'utf8',
    ),
  ) as {
    readonly models: ReadonlyArray<Readonly<Record<string, unknown>>>;
  };
  const record = manifest.models.find(
    (model) => model.id === 'depth-anything-v2-small',
  );
  assert.ok(record);
  assert.equal(record.file, 'depth_anything_v2_vits.onnx');
  assert.equal(record.byte_size, DEPTH_ANYTHING_V2_SMALL_BYTES);
  assert.equal(record.sha256, DEPTH_ANYTHING_V2_SMALL_SHA256);
  assert.equal(record.license, 'Apache-2.0');
  assert.equal(
    record.source_release,
    'https://github.com/fabio-sim/Depth-Anything-ONNX/releases/tag/v2.0.0',
  );
});

test('Depth Anything artifact verification checks size before pinned hash', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-depth-model-'));
  const path = join(directory, 'depth.onnx');
  const content = Buffer.from('reviewed-fixture-artifact');
  writeFileSync(path, content);
  const hash = createHash('sha256').update(content).digest('hex');
  try {
    assert.equal(
      await verifyDepthAnythingArtifact(path, hash, content.length),
      hash,
    );
    await assert.rejects(
      verifyDepthAnythingArtifact(path, hash, content.length + 1),
      /artifact size mismatch/iu,
    );
    await assert.rejects(
      verifyDepthAnythingArtifact(path, '0'.repeat(64), content.length),
      /SHA-256 mismatch/iu,
    );
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('Depth Anything preprocessing is bounded and ImageNet-normalized', () => {
  const rgb = new Uint8Array(16 * 16 * 3);
  for (let index = 0; index < rgb.length; index += 3) {
    rgb[index] = 255;
    rgb[index + 1] = 0;
    rgb[index + 2] = 0;
  }
  const input = prepareDepthAnythingInput({
    width: 16,
    height: 16,
    rgb,
  });
  const pixels = DEPTH_ANYTHING_INPUT_SIZE ** 2;
  assert.equal(input.length, pixels * 3);
  assert.ok(Math.abs(input[0]! - (1 - 0.485) / 0.229) < 1e-5);
  assert.ok(Math.abs(input[pixels]! - (0 - 0.456) / 0.224) < 1e-5);
  assert.throws(
    () => prepareDepthAnythingInput({
      width: 16,
      height: 16,
      rgb: rgb.subarray(1),
    }),
    /byte length/iu,
  );
  assert.throws(
    () => prepareDepthAnythingInput({
      width: 8192,
      height: 8192,
      rgb: new Uint8Array(),
    }),
    /dimensions exceed/iu,
  );
});

test('Depth Anything output stays relative and rejects malformed maps', () => {
  const size = DEPTH_ANYTHING_INPUT_SIZE;
  const values = new Float32Array(size * size);
  for (let index = 0; index < values.length; index += 1) {
    values[index] = 1 + (index % size) / size;
  }
  const output = decodeDepthAnythingOutput({
    depth: {
      dims: [1, size, size],
      data: values,
    },
  });
  assert.equal(output.kind, 'relative_inverse_depth');
  assert.equal(output.values.length, size * size);
  assert.throws(
    () => decodeDepthAnythingOutput({
      depth: {
        dims: [1, size, size],
        data: new Float32Array(size * size).fill(1),
      },
    }),
    /degenerate/iu,
  );
  assert.throws(
    () => decodeDepthAnythingOutput({
      depth: {
        dims: [1, size + 1, size],
        data: new Float32Array(1),
      },
    }),
    /exactly 1x518x518/iu,
  );
});

test('FFmpeg mapping decode is byte-bounded before and after the adapter', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-depth-decoder-'));
  const adapter = join(directory, 'fake-ffmpeg.mjs');
  writeFileSync(
    adapter,
    `const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => {
      const input = Buffer.concat(chunks);
      const size = input[0] === 9 ? 16 * 16 * 3 + 1 : 16 * 16 * 3;
      process.stdout.write(Buffer.alloc(size, 7));
    });`,
  );
  const decoder = new FfmpegJpegDecoder(process.execPath, [adapter]);
  try {
    const decoded = await decoder.decode(Uint8Array.of(1), 16, 16);
    assert.equal(decoded.rgb.length, 16 * 16 * 3);
    assert.equal(decoded.rgb[0], 7);
    await assert.rejects(
      decoder.decode(Uint8Array.of(9), 16, 16),
      /could not decode/iu,
    );
    await assert.rejects(
      decoder.decode(new Uint8Array(), 16, 16),
      /byte bound/iu,
    );
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('RGB fallback recovers metric scale only from translated consistent views', async () => {
  const width = 64;
  const height = 48;
  const focal = 48;
  const baseline = 0.2;
  const expectedDepth = 2;
  const shift = focal * baseline / expectedDepth;
  const first = proceduralRgb(width, height, 0);
  const second = proceduralRgb(width, height, shift);
  const decoder = new FixtureDecoder([first, second], width, height);
  const inference = new ConstantRelativeDepth(width, height);
  const fallback = new RgbOnlyDepthFallback(decoder, inference);
  const result = await fallback.reconstruct([
    mappingFrame('first', 0, 0, width, height),
    mappingFrame('second', 1, baseline, width, height),
  ]);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.frames.length, 2);
  for (const frame of result.frames) {
    assert.ok(
      frame.scaleMeters > 1.6 && frame.scaleMeters < 2.5,
      `expected recovered scale near ${expectedDepth}, got ${frame.scaleMeters}`,
    );
    assert.ok(frame.photometricError < 0.08);
    assert.equal(frame.depthMeters.length, width * height);
    assert.ok(Math.abs(frame.depthMeters[0]! - frame.scaleMeters) < 1e-5);
  }
});

test('RGB fallback reports pose, baseline, photometric, and scale gate failures', async () => {
  const width = 64;
  const height = 48;
  const texture = proceduralRgb(width, height, 0);
  const poseDecoder = new FixtureDecoder([texture, texture], width, height);
  const inference = new ConstantRelativeDepth(width, height);
  const poseFallback = new RgbOnlyDepthFallback(poseDecoder, inference);
  const lowConfidence = {
    ...mappingFrame('low', 0, 0, width, height),
    poseConfidence: 0.2,
  };
  const poseResult = await poseFallback.reconstruct([
    lowConfidence,
    mappingFrame('other', 1, 0.2, width, height),
  ]);
  assert.deepEqual(poseResult.reasons, ['rgb_pose_quality_insufficient']);

  const baselineDecoder = new FixtureDecoder(
    [texture, texture],
    width,
    height,
  );
  const baselineFallback = new RgbOnlyDepthFallback(
    baselineDecoder,
    inference,
  );
  const baselineResult = await baselineFallback.reconstruct([
    mappingFrame('first', 0, 0, width, height),
    mappingFrame('second', 1, 0.05, width, height),
  ]);
  assert.deepEqual(
    baselineResult.reasons,
    ['rgb_multiview_baseline_insufficient'],
  );

  const flat = new Uint8Array(width * height * 3).fill(128);
  const photometricFallback = new RgbOnlyDepthFallback(
    new FixtureDecoder([flat, flat], width, height),
    inference,
  );
  const photometricResult = await photometricFallback.reconstruct([
    mappingFrame('first', 0, 0, width, height),
    mappingFrame('second', 1, 0.2, width, height),
  ]);
  assert.deepEqual(
    photometricResult.reasons,
    ['rgb_photometric_consistency_failed'],
  );

  const scaleFallback = new RgbOnlyDepthFallback(
    new FixtureDecoder([texture, texture], width, height),
    inference,
  );
  const scaleResult = await scaleFallback.reconstruct([
    mappingFrame('first', 0, 0, width, height),
    mappingFrame('second', 1, 0.2, width, height),
  ]);
  assert.deepEqual(
    scaleResult.reasons,
    ['rgb_multiview_scale_quality_failed'],
  );
});

class FixtureDecoder implements RgbImageDecoder {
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
    const rgb = this.#frames[this.#index++];
    assert.ok(rgb);
    return {width, height, rgb};
  }
}

class ConstantRelativeDepth implements RelativeDepthInference {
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

function mappingFrame(
  frameId: string,
  frameSequence: number,
  cameraX: number,
  width: number,
  height: number,
): RgbFallbackFrame {
  return {
    frameId,
    frameSequence,
    timestampNs: frameSequence + 1,
    width,
    height,
    encodedRgb: Uint8Array.of(frameSequence),
    poseConfidence: 1,
    transformColumnMajor: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      cameraX, 0, 0, 1,
    ],
    intrinsicsColumnMajor: [
      48, 0, 0,
      0, 48, 0,
      width / 2, height / 2, 1,
    ],
  };
}

function proceduralRgb(
  width: number,
  height: number,
  sourceShift: number,
): Uint8Array {
  const result = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sourceX = x + sourceShift;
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
