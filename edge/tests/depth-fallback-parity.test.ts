import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {RgbOnlyDepthFallback, type RgbFallbackFrame} from '../services/depth-anything.js';

// Complete result digests from the pre-cache implementation: fitted scales,
// errors, Float32 depth pixels, frame order and quality-rejection reasons.
const cases = [
  ['color', '36c18fffa7ed5912b1e815b62340c6a9da8fdc6ec589be14e59d275b717a57a8'], ['noise', 'a252d1b8581a1cf1137a349fd7759d9b07b5e86340dbec3f77b1706925a24fd4'], ['flat', '0cee9d06553788deedb11e74dd56bb02bc716e92eb3574c0fcfaa67bafeff0c1'], ['near-threshold', '0cee9d06553788deedb11e74dd56bb02bc716e92eb3574c0fcfaa67bafeff0c1'],
  ['stationary', 'a0f87b5b55344feeb4210b9607a0daa5f4952b6e64ff3e59ac969726bc9811f4'], ['repeated', 'cbabe5b3ef048d8b46f09d673c06af3f1cf871a6601716596fc1262a2f50c47d'], ['invalid-pose', '73ec83bc291307f8becfa3aeb50e4e49c24994366e2ea33469ca06e8c0e67d63'],
  ['nonfinite-depth', '822ff6a7eecf1a26b41431702320f4c855c39024b539ea35db8e9d6e3f222e5a'], ['malformed-depth', '3fccaa3ec400faeda8a7cc5ae8e3bbd8fc560a627639bec4010ed80e4c47f006'], ['malformed-rgb', '3fccaa3ec400faeda8a7cc5ae8e3bbd8fc560a627639bec4010ed80e4c47f006'],
  ['inference-failure', '3fccaa3ec400faeda8a7cc5ae8e3bbd8fc560a627639bec4010ed80e4c47f006'],
] as const;

for (const [name, expected] of cases) {
  test(`RGB fallback retains complete quality result for ${name}`, async () => {
    const width = 64, height = 48;
    const frames: RgbFallbackFrame[] = Array.from({length: 8}, (_, index) => ({
      frameId: `frame-${index}`, frameSequence: index, timestampNs: index + 1,
      width, height, encodedRgb: Uint8Array.of(index), poseConfidence: 1,
      transformColumnMajor: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0,
        name === 'stationary' ? 0 : (name === 'repeated' ? Math.floor(index / 2) : index) * 0.2, 0, 0, 1],
      intrinsicsColumnMajor: [48, 0, 0, 0, 48, 0, 32, 24, 1],
    }));
    if (name === 'invalid-pose') {
      frames.splice(0, frames.length, ...frames.map(frame => ({...frame,
        transformColumnMajor: [...frame.transformColumnMajor.slice(0, 15), Number.NaN]})));
    }
    const fallback = new RgbOnlyDepthFallback({decode: async encoded => {
      const sequence = encoded[0] ?? 0;
      const index = name === 'repeated' ? Math.floor(sequence / 2) : sequence;
      const rgb = new Uint8Array(width * height * 3 - (name === 'malformed-rgb' ? 1 : 0));
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const shifted = x + index * 4.8;
        for (let channel = 0; channel < 3; channel++) {
          const texture = Math.sin(shifted * 0.31 + channel * 0.1) * 0.22 +
            Math.cos(y * 0.27 + channel * 0.3) * 0.18 + Math.sin((shifted + y) * 0.17) * 0.1;
          rgb[(y * width + x) * 3 + channel] = name === 'flat' ? 128 : name === 'noise'
            ? ((x * 109 + y * 179 + channel * 67 + index * 71) >>> 0) % 256
            : Math.max(0, Math.min(255, Math.round(255 * (0.5 + texture * (name === 'near-threshold' ? 0.16 : 1)))));
        }
      }
      return {width, height, rgb};
    }}, {infer: async () => {
      if (name === 'inference-failure') throw new Error('Fixture model failure');
      const values = new Float32Array(width * height).fill(1);
      if (name === 'nonfinite-depth') for (let index = 0; index < values.length; index += 17) values[index] = NaN;
      return {kind: 'relative_inverse_depth', width: name === 'malformed-depth' ? 0 : width, height, values};
    }});
    const result = await fallback.reconstruct(frames);
    const digest = createHash('sha256').update(JSON.stringify(result)).digest('hex');
    assert.equal(digest, expected);
  });
}
