import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {ConstantRelativeDepth, FixtureDecoder, proceduralRgb} from './depth-fixtures.js';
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
  type RgbFallbackFrame,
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

test('Depth Anything preprocessing preserves exact reference tensors across sampling geometries', () => {
  // SHA-256 of the complete little-endian Float32 tensors from the original
  // reviewed cubic implementation, using deterministic project-owned RGB.
  const cases = [
    [16, 16, '452cb1ee5109329fde49b00bca8bc58f453aad3d627fc75fd82aed4f63d90f7c'],
    [16, 1024, 'a2bcdc7dc62767ac2d7a22fc128c91b2295429036465ab7484dfa949a27a5cd6'],
    [1024, 16, '6d5c0724c6574fbd32bc3a71ff370f4913bfa848c3ec2d22e1ae2e11e48214d1'],
    [518, 518, '6b21e2082e876ed494298705e2ce554f5420637eee1b72adf97b973ca1e561fb'],
    [640, 480, 'a53dd96124aaf30db4b1649398875a911bcc501e0833300c3ab5071d5d5424b3'],
    [1920, 1080, 'aa666bfd03fc77bf692bf3d420ac23520b7db93c79a890091eecf87ce783035d'],
    [4032, 3024, '0e7ec4953fd320a85995f9eda45fbead422f8c3524961cb8868cdeca7ba148b2'],
  ] as const;
  for (const [width, height, expected] of cases) {
    const rgb = new Uint8Array(width * height * 3);
    for (let index = 0; index < rgb.length; index += 1) {
      rgb[index] = (index * 37 + (index >>> 7)) % 256;
    }
    const tensor = prepareDepthAnythingInput({width, height, rgb});
    const bytes = Buffer.alloc(tensor.byteLength);
    for (let index = 0; index < tensor.length; index += 1) {
      bytes.writeFloatLE(tensor[index]!, index * 4);
    }
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, `${width}x${height}`);
  }
  assert.throws(() => prepareDepthAnythingInput({width: 1, height: 1, rgb: new Uint8Array(3)}),
    /dimensions exceed/u, 'one-pixel inputs remain outside the supported mapping bound');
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

test('FFmpeg input pipe failure rejects decode without crashing the edge process', () => {
  const moduleUrl = new URL('../services/depth-anything.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {FfmpegJpegDecoder} from ${JSON.stringify(moduleUrl)};
    try {
      await new FfmpegJpegDecoder(process.execPath, ['-e', 'process.exit(1)', '--'])
        .decode(new Uint8Array(16 * 1024 * 1024), 16, 16);
      process.exitCode = 2;
    } catch (error) {
      if (!/could not decode/.test(error.message)) throw error;
      process.stdout.write('contained');
    }
  `], {encoding:'utf8',timeout:10000,windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout,'contained');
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

test('stationary RGB fallback preserves failure precedence and stops once two frames validate', async () => {
  const width = 64, height = 48;
  const frames = Array.from({length: 8}, (_, i) => mappingFrame(String(i), i, i * 0.01, width, height));
  const rgb = proceduralRgb(width, height, 0);
  for (const failures of [0, 2, 7, 8]) {
    let attempts = 0;
    const model = new ConstantRelativeDepth(width, height);
    const fallback = new RgbOnlyDepthFallback({decode: async () => ({width, height, rgb})}, {
      infer: async (frame) => {
        if (attempts++ < failures) throw new Error('Fixture model unavailable');
        return await model.infer(frame);
      },
    });
    const output = await fallback.reconstruct(frames);
    assert.deepEqual(output, {frames: [], reasons: [
      failures > 6 ? 'rgb_depth_inference_failed' : 'rgb_multiview_baseline_insufficient',
    ]});
    assert.equal(attempts, Math.min(frames.length, failures + 2));
  }
});

test('a late translated camera remains eligible at both baseline boundaries', async () => {
  const width = 64, height = 48;
  for (const baseline of [0.15, 3]) {
    const frames = Array.from({length: 8}, (_, i) =>
      mappingFrame(String(i), i, i === 7 ? baseline : 0, width, height));
    let attempts = 0;
    const rgb = new Uint8Array(width * height * 3);
    const model = new ConstantRelativeDepth(width, height);
    const fallback = new RgbOnlyDepthFallback({decode: async () => ({width, height, rgb})}, {
      infer: async (frame) => {attempts++; return await model.infer(frame);},
    });
    const output = await fallback.reconstruct(frames);
    assert.deepEqual(output, {frames: [], reasons: ['rgb_photometric_consistency_failed']});
    assert.equal(attempts, frames.length);
  }
});

test('invalid camera poses cannot turn a stationary capture into a translated pair', async () => {
  const width = 64, height = 48;
  const frame = mappingFrame('stationary', 0, 0, width, height);
  const frames = [frame, {...frame, frameId: 'other', frameSequence: 1}];
  for (const value of [NaN, 0]) {
    const translated = mappingFrame('broken', 2, 0.2, width, height);
    const transform = [...translated.transformColumnMajor];
    transform[0] = value;
    const rgb = new Uint8Array(width * height * 3);
    const fallback = new RgbOnlyDepthFallback({decode: async () => ({width, height, rgb})},
      new ConstantRelativeDepth(width, height));
    const broken = {...translated, transformColumnMajor: transform};
    assert.deepEqual(await fallback.reconstruct([...frames, broken]),
      {frames: [], reasons: ['rgb_multiview_baseline_insufficient']});
    assert.deepEqual(await fallback.reconstruct([frame, broken]),
      {frames: [], reasons: ['rgb_pose_quality_insufficient']});
  }
});
