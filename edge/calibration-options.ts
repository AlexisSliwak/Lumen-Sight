export type SightPolicy = 'reachable' | 'in_view';
export type CalibrationOptions = {
  readonly sightPolicy?: SightPolicy;
} & (
  | {readonly imageSpace: 'rtmo_640'}
  | {readonly imageSpace: 'source'; readonly imageWidth: number; readonly imageHeight: number}
);

export function parseCalibrationOptions(body: Record<string, unknown>): CalibrationOptions {
  const sightPolicy = body.sight_policy === undefined ? 'reachable' : body.sight_policy;
  if (sightPolicy !== 'reachable' && sightPolicy !== 'in_view') {
    throw new Error('sight_policy must be reachable or in_view.');
  }
  const imageSpace = body.image_space === undefined ? 'rtmo_640' : body.image_space;
  const {image_width: imageWidth, image_height: imageHeight} = body;
  if (imageSpace === 'rtmo_640' && imageWidth === undefined && imageHeight === undefined) {
    return {imageSpace, sightPolicy};
  }
  if (imageSpace === 'source' && validDimension(imageWidth) && validDimension(imageHeight)) {
    return {imageSpace, sightPolicy, imageWidth, imageHeight};
  }
  throw new Error('Use rtmo_640 without dimensions, or source with image_width and image_height from 1 to 16384.');
}

export function validDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 16384;
}
