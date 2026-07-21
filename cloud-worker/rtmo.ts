import {Tensor, type OnnxValue} from 'onnxruntime-node';

export const RTMO_INPUT_EXTENT = 640;
export const RTMO_SCORE_THRESHOLD = 0.05;

export interface Detection {
  readonly score: number;
  readonly bounds: readonly [number, number, number, number];
  readonly keypoints: ReadonlyArray<{
    readonly x: number;
    readonly y: number;
    readonly confidence: number;
  }>;
}

/**
 * Mirrors the reviewed MMPose SDK pipeline: BGR planar floats, mean 0,
 * standard deviation 1, and the original 0..255 byte range.
 */
export function prepareRtmoInput(
  rgb: Uint8Array,
  width: number,
  height: number,
): Float32Array {
  const pixels = width * height;
  if (rgb.length !== pixels * 3) {
    throw new Error('RGB frame byte length does not match its dimensions.');
  }
  const result = new Float32Array(pixels * 3);
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const source = pixel * 3;
    result[pixel] = rgb[source + 2] ?? 0;
    result[pixels + pixel] = rgb[source + 1] ?? 0;
    result[pixels * 2 + pixel] = rgb[source] ?? 0;
  }
  return result;
}

export function decodeRtmoOutputs(
  outputs: Readonly<Record<string, OnnxValue>>,
  width: number,
  height: number,
): Detection[] {
  const tensors = Object.values(outputs).filter(
    (value): value is Tensor => value instanceof Tensor,
  );
  const boxes = tensors.find((tensor) =>
    [5, 6].includes(tensor.dims.at(-1) ?? 0),
  );
  const keypoints = tensors.find((tensor) =>
    (tensor.dims.at(-1) === 3 && tensor.dims.length >= 3) ||
    ((tensor.dims.at(-1) ?? 0) >= 9 &&
      (tensor.dims.at(-1) ?? 0) % 3 === 0),
  );
  if (!boxes || !keypoints) {
    throw new Error('Unsupported RTMO output layout.');
  }
  const boxData = Array.from(boxes.data as ArrayLike<number>, Number);
  const pointData = Array.from(keypoints.data as ArrayLike<number>, Number);
  const boxStride = boxes.dims.at(-1) ?? 0;
  const count = Math.floor(boxData.length / boxStride);
  const pointStride = count > 0
    ? Math.floor(pointData.length / count)
    : 0;
  if (pointStride < 3 || pointStride % 3 !== 0) {
    throw new Error('RTMO keypoint output does not contain triples.');
  }
  const detections: Detection[] = [];
  for (let row = 0; row < count; row += 1) {
    const boxOffset = row * boxStride;
    const pointOffset = row * pointStride;
    const score = boxData[boxOffset + 4] ?? 0;
    if (!Number.isFinite(score) || score < RTMO_SCORE_THRESHOLD) continue;
    const points: Detection['keypoints'][number][] = [];
    for (let index = 0; index + 2 < pointStride; index += 3) {
      points.push({
        x: scale(pointData[pointOffset + index] ?? 0, width),
        y: scale(pointData[pointOffset + index + 1] ?? 0, height),
        confidence: pointData[pointOffset + index + 2] ?? 0,
      });
    }
    detections.push({
      score,
      bounds: [
        scale(boxData[boxOffset] ?? 0, width),
        scale(boxData[boxOffset + 1] ?? 0, height),
        scale(boxData[boxOffset + 2] ?? 0, width),
        scale(boxData[boxOffset + 3] ?? 0, height),
      ],
      keypoints: points,
    });
  }
  return detections;
}

function scale(value: number, extent: number): number {
  return value >= 0 && value <= 1 ? value * extent : value;
}
