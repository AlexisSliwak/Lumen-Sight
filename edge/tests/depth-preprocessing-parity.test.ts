import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {
  DEPTH_ANYTHING_INPUT_SIZE, prepareDepthAnythingInput, RgbOnlyDepthFallback,
  type RgbFallbackFrame,
} from '../services/depth-anything.js';

const size = DEPTH_ANYTHING_INPUT_SIZE;
const pixels = size * size;

// The reviewed implementation: every output pixel sums its sixteen taps in
// row and column order with double precision. Production must round equally.
function cubicWeight(value: number): number {
  const absolute = Math.abs(value);
  if (absolute <= 1) return 1.25 * absolute ** 3 - 2.25 * absolute ** 2 + 1;
  if (absolute < 2) return -0.75 * absolute ** 3 + 3.75 * absolute ** 2 - 6 * absolute + 3;
  return 0;
}

function taps(extent: number) {
  return Array.from({length: size}, (_, index) => {
    const coordinate = ((index + 0.5) * extent) / size - 0.5;
    const base = Math.floor(coordinate);
    return Array.from({length: 4}, (_tap, offset) => ({
      index: Math.max(0, Math.min(extent - 1, base + offset - 1)),
      weight: cubicWeight(coordinate - (base + offset - 1)),
    }));
  });
}

function reference(width: number, height: number, rgb: Uint8Array): Float32Array {
  const result = new Float32Array(pixels * 3);
  const horizontal = taps(width);
  for (const [y, rows] of taps(height).entries()) {
    for (const [x, columns] of horizontal.entries()) {
      const sums = [0, 0, 0];
      let total = 0;
      for (const row of rows) for (const column of columns) {
        const weight = row.weight * column.weight;
        const source = (row.index * width + column.index) * 3;
        for (let channel = 0; channel < 3; channel += 1) {
          sums[channel] = (sums[channel] ?? 0) + (rgb[source + channel] ?? 0) * weight;
        }
        total += weight;
      }
      for (const [channel, [mean, deviation]] of ([[0.485, 0.229], [0.456, 0.224], [0.406, 0.225]] as const).entries()) {
        const level = Math.max(0, Math.min(255, (sums[channel] ?? 0) / total));
        result[channel * pixels + y * size + x] = (level / 255 - mean) / deviation;
      }
    }
  }
  return result;
}

/** Repeatable pixels: flat areas, hard edges that overshoot, and noise. */
function image(width: number, height: number, seed: number): Uint8Array {
  let state = seed;
  return Uint8Array.from({length: width * height * 3}, (_, index) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const row = Math.floor(index / (width * 3));
    if (row % 7 < 2) return 255;
    if (row % 7 < 4) return state >>> 31 ? 255 : 0;
    return state >>> 24;
  });
}

function assertSameBits(actual: Float32Array, expected: Float32Array, message: string): void {
  const digest = (values: Float32Array) => createHash('sha256')
    .update(new Uint8Array(values.buffer, values.byteOffset, values.byteLength)).digest('hex');
  assert.equal(digest(actual), digest(expected), message);
}

test('preprocessing rounds every pixel like the reviewed sum, in any order of geometries', () => {
  // The first and last sizes repeat so that cached taps are reused after others.
  const geometries = [[640, 360], [518, 518], [518, 300], [259, 1036], [77, 518], [16, 23], [640, 360]] as const;
  for (const [index, [width, height]] of geometries.entries()) {
    const rgb = image(width, height, 7 + index);
    assertSameBits(prepareDepthAnythingInput({width, height, rgb}), reference(width, height, rgb), `${width}x${height}`);
  }
});

test('the unscaled path maps every byte level to the reviewed Float32 value', () => {
  const rgb = new Uint8Array(pixels * 3);
  for (let index = 0; index < pixels; index += 1) rgb.fill(index % 256, index * 3, index * 3 + 3);
  const input = prepareDepthAnythingInput({width: size, height: size, rgb});
  assertSameBits(input, reference(size, size, rgb), 'all levels');
  for (let level = 0; level < 256; level += 1) {
    assert.equal(input[level], Math.fround((level / 255 - 0.485) / 0.229));
    assert.equal(input[pixels + level], Math.fround((level / 255 - 0.456) / 0.224));
    assert.equal(input[2 * pixels + level], Math.fround((level / 255 - 0.406) / 0.225));
  }
});

// Digests of complete results from the implementation before precomputation.
const poses = [
  ['rotated', '8e124d96e1446f50ff9d1f331ca31af65aeaf51a3161f4bcb96f5d1f08a9e97f'],
  ['sloped-depth', 'da9d41327c597f25eced979286d968fd83a933a242a6dc153ce7044f304c7eb1'],
  ['cropped', '7265201c77022eb37936d4bf348551e40ec0509628c1633b9e26772fb544bd70'],
] as const;

for (const [name, expected] of poses) {
  test(`fitted scales and depth stay identical for ${name} cameras`, async () => {
    const width = 96;
    const height = 72;
    const frames: RgbFallbackFrame[] = Array.from({length: 6}, (_, index) => {
      const angle = name === 'rotated' ? index * 0.013 : 0;
      const tilt = name === 'rotated' ? index * -0.007 : 0;
      const [c, s, d, e] = [Math.cos(angle), Math.sin(angle), Math.cos(tilt), Math.sin(tilt)];
      return {frameId: `frame-${index}`, frameSequence: index, timestampNs: index + 1,
        width, height, encodedRgb: Uint8Array.of(index), poseConfidence: 1,
        transformColumnMajor: [c, 0, -s, 0, s * e, d, c * e, 0, s * d, -e, c * d, 0,
          index * 0.11, index * 0.013, index * -0.017, 1],
        intrinsicsColumnMajor: [70.5, 0, 0, 0, 69.25, 0, name === 'cropped' ? 31.75 : 47.5, 36.25, 1]};
    });
    const fallback = new RgbOnlyDepthFallback({decode: async encoded => {
      const shift = (encoded[0] ?? 0) * 3.4;
      const rgb = new Uint8Array(width * height * 3);
      for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) for (let channel = 0; channel < 3; channel += 1) {
        const value = 0.5 + 0.22 * Math.sin((x + shift) * 0.31 + channel) + 0.18 * Math.cos(y * 0.27) +
          0.1 * Math.sin((x + shift + y) * 0.17);
        rgb[(y * width + x) * 3 + channel] = Math.round(255 * Math.max(0, Math.min(1, value)));
      }
      return {width, height, rgb};
    }}, {infer: async () => ({kind: 'relative_inverse_depth', width, height,
      values: Float32Array.from({length: width * height}, (_, index) =>
        name === 'sloped-depth' ? 1 + (index % width) / 900 + Math.floor(index / width) / 700 : 1)})});
    const result = await fallback.reconstruct(frames);
    assert.equal(createHash('sha256').update(JSON.stringify(result)).digest('hex'), expected);
  });
}
