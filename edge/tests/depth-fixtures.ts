import assert from 'node:assert/strict';
import type {
  DecodedRgbFrame, RelativeDepthInference, RelativeInverseDepth, RgbImageDecoder,
} from '../services/depth-anything.js';

export class FixtureDecoder implements RgbImageDecoder {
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

export class ConstantRelativeDepth implements RelativeDepthInference {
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

export function proceduralRgb(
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
