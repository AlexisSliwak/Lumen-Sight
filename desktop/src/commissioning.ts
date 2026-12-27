import type {reviewCalibration} from '../../shared/calibration-input';

export function classificationReview(location: string, inference: string) {
  if (inference === 'Yes' && location !== 'outdoor_property') {
    return {invalid:true, detail:'Inferred outdoor occupancy requires an outdoor fixture. Choose an outdoor location or set permission to No.'};
  }
  return {invalid:false, detail:inference === 'Yes'
    ? 'In Auto, a managed fixture can respond to inferred outdoor occupancy in its assigned zones.'
    : 'Inferred outdoor occupancy cannot request this light. Direct visibility and manual overrides are independent.'};
}

export const coordinateFields = [
  ['imageX', 'Image X'], ['imageY', 'Image Y'],
  ['worldX', 'World X'], ['worldZ', 'World Z'], ['worldY', 'World Y'],
] as const;

export type Coordinates = Record<typeof coordinateFields[number][0], string>;

// Keep the original number spelling and separators for corrections to pasted surveys.
const separator = /(\s*,\s*|\s+)/u;

export function markerCoordinates(row = ''): Coordinates {
  const parts = row.trim().split(separator, 8);
  const [imageX = '', , imageY = '', , worldX = '', , worldZ = ''] = parts;
  // Leave extra tokens in the height field so applying a row cannot silently drop them.
  return {imageX, imageY, worldX, worldZ, worldY:row.trim().slice(parts.join('').length)};
}

export function markerIssue(marker: Coordinates, floor: number | undefined) {
  for (const [field, label] of coordinateFields) {
    const text = marker[field].trim();
    if (!text && field === 'worldY') continue;
    const value = Number(text);
    if (!text || !Number.isFinite(value)) return {field, message:'Enter one number for ' + label + '.'};
    if ((field === 'imageX' || field === 'imageY') && (value < 0 || value > 640)) {
      return {field, message:label + ' must be between 0 and 640 px.'};
    }
    if (field === 'worldY' && floor !== undefined && value < floor) {
      return {field, message:'World Y must be at or above the floor (' + floor + ' m).'};
    }
  }
  return undefined;
}

export function markerLine(marker: Coordinates, original = '') {
  const row = original.trim();
  const parts = row.split(separator, 9);
  const values = coordinateFields.map(([key]) => marker[key].trim());
  if (!values[4]) values.pop();
  const line = values.map((value, index) => (index ? parts[2 * index - 1] ?? parts[1] ?? ' ' : '') + value).join('');
  return row ? original.replace(row, () => line) : line;
}

// The shared parser ignores blank margins. The textarea keeps them, including indentation.
export function markerStart(text: string, index: number) {
  let start = text.length - text.trimStart().length;
  for (let i = 0; i < index; i++) start = text.indexOf('\n', start) + 1;
  return start;
}

export function changeMarker(text: string, rows: readonly string[], index: number, line?: string) {
  if (rows.length > 256 || index < 0 || index > rows.length) return text;
  if (index === rows.length) {
    if (rows.length === 256 || line === undefined) return text;
    if (!rows.length) return text + line;
    const newline = text.indexOf('\n', text.trimEnd().length);
    if (newline < 0) return text + '\n' + line;
    const rest = text.slice(newline + 1);
    return text.slice(0, newline + 1) + line + (rest ? '\n' + rest : '');
  }
  const row = rows[index];
  if (row === undefined) return text;
  const start = markerStart(text, index);
  if (line !== undefined) return text.slice(0, start) + line + text.slice(start + row.length);
  const before = start ? text.lastIndexOf('\n', start - 1) : -1;
  const after = text.indexOf('\n', start);
  return after < 0 ? text.slice(0, Math.max(0, before)) : text.slice(0, before + 1) + text.slice(after + 1);
}

export function duplicateMarker({correspondences, rows, floorY, floorKnown}: ReturnType<typeof reviewCalibration>) {
  // The shared review skips invalid rows. Wait until every position has an unambiguous row number.
  if (correspondences.length !== rows.length) return;
  const pixels = new Map<string, number>();
  const positions = new Map<string, number>();
  for (const [index, point] of correspondences.entries()) {
    const pixel = [point.imageX, point.imageY].join(',');
    const position = [point.worldX, point.worldZ, point.worldY ?? (floorKnown ? floorY : 'floor')].join(',');
    const samePixel = pixels.get(pixel);
    if (samePixel !== undefined) return {index, other:samePixel, kind:'pixel'};
    const samePosition = positions.get(position);
    if (samePosition !== undefined) return {index, other:samePosition, kind:'world position'};
    pixels.set(pixel, index);
    positions.set(position, index);
  }
  return undefined;
}
