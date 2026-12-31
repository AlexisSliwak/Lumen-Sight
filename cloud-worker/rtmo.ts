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
  result: Float32Array = new Float32Array(width * height * 3),
): Float32Array {
  const pixels = width * height;
  if (rgb.length !== pixels * 3 || result.length !== rgb.length) {
    throw new Error('RGB frame byte length does not match its dimensions.');
  }
  const plane1 = pixels;
  const plane2 = pixels * 2;
  const limit4 = pixels - (pixels & 3);
  let pixel = 0;
  let source = 0;
  for (; pixel < limit4; pixel += 4, source += 12) {
    result[pixel] = rgb[source + 2]!;
    result[plane1 + pixel] = rgb[source + 1]!;
    result[plane2 + pixel] = rgb[source]!;
    result[pixel + 1] = rgb[source + 5]!;
    result[plane1 + pixel + 1] = rgb[source + 4]!;
    result[plane2 + pixel + 1] = rgb[source + 3]!;
    result[pixel + 2] = rgb[source + 8]!;
    result[plane1 + pixel + 2] = rgb[source + 7]!;
    result[plane2 + pixel + 2] = rgb[source + 6]!;
    result[pixel + 3] = rgb[source + 11]!;
    result[plane1 + pixel + 3] = rgb[source + 10]!;
    result[plane2 + pixel + 3] = rgb[source + 9]!;
  }
  for (; pixel < pixels; pixel += 1, source += 3) {
    result[pixel] = rgb[source + 2]!;
    result[plane1 + pixel] = rgb[source + 1]!;
    result[plane2 + pixel] = rgb[source]!;
  }
  return result;
}

/** The pinned SDK emits input-image pixels; never infer units from a value. */
export function decodeRtmoOutputs(
  outputs: Readonly<Record<string, OnnxValue>>,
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
  // Filter scores before materializing keypoints; keep tensor buffers in place.
  const boxData = boxes.data;
  const pointData = keypoints.data;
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
    const score = Number(boxData[boxOffset + 4]);
    if (!Number.isFinite(score) || score < RTMO_SCORE_THRESHOLD) continue;
    const points: Detection['keypoints'][number][] = [];
    for (let index = 0; index + 2 < pointStride; index += 3) {
      points.push({
        x: Number(pointData[pointOffset + index]),
        y: Number(pointData[pointOffset + index + 1]),
        confidence: Number(pointData[pointOffset + index + 2]),
      });
    }
    detections.push({
      score,
      bounds: [
        Number(boxData[boxOffset]),
        Number(boxData[boxOffset + 1]),
        Number(boxData[boxOffset + 2]),
        Number(boxData[boxOffset + 3]),
      ],
      keypoints: points,
    });
  }
  return detections;
}
