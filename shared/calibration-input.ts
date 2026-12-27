// Studio and the editor both submit the same surveyed 640 px marker rows.
function coordinates(line: string) {
  return line.trim().split(/\s*,\s*|\s+/u, 6).map(part => part ? Number(part) : NaN);
}

export function reviewCalibration(points: string, floor: string, forward: string) {
  const rows = points.trim() ? points.trim().split(/\r?\n/u, 257) : [];
  const heights = coordinates(floor);
  const [floorY = NaN] = heights;
  const floorKnown = heights.length === 1 && Number.isFinite(floorY);
  const direction = coordinates(forward);
  const [x = NaN, y = NaN, z = NaN] = direction;
  const forwardWorld: [number, number, number] = [x, y, z];
  const pixels: {x: number; y: number; index: number}[] = [];
  const correspondences: {imageX: number; imageY: number; worldX: number; worldZ: number; worldY?: number}[] = [];
  let raised = 0;
  let problem = rows.length > 256 ? 'Use at most 256 markers.' : '';
  let problemIndex: number | undefined;
  function invalid(index: number, reason: string) {
    if (problem) return;
    problem = 'Marker ' + (index + 1) + ' ' + reason;
    problemIndex = index;
  }
  for (const [index, row] of rows.entries()) {
    if (index >= 256) break;
    const values = coordinates(row);
    const [imageX = NaN, imageY = NaN, worldX = NaN, worldZ = NaN, worldY] = values;
    if (!(imageX >= 0 && imageX <= 640 && imageY >= 0 && imageY <= 640)) {
      invalid(index, 'needs image X and Y between 0 and 640.');
      continue;
    }
    pixels.push({x: imageX, y: imageY, index});
    if ((values.length !== 4 && values.length !== 5) || !values.every(Number.isFinite)) {
      invalid(index, 'needs image X Y, world X Z and an optional height Y.');
      continue;
    }
    if (worldY !== undefined && floorKnown && worldY < floorY) {
      invalid(index, 'is below the floor. Enter its absolute height in metres.');
      continue;
    }
    if (worldY !== undefined && floorKnown && worldY > floorY) raised++;
    correspondences.push({imageX, imageY, worldX, worldZ, ...(worldY === undefined ? {} : {worldY})});
  }
  const ground = correspondences.length - raised;
  if (!floorKnown) problem ||= 'Enter the floor height in metres to check marker heights.';
  if (ground < 4) problem ||= 'Use at least four floor markers.';
  if (raised > 0 && raised < 3) problem ||= 'Use at least three raised markers for eye height, or none for floor only.';
  if (direction.length !== 3 || !direction.every(Number.isFinite) || Math.hypot(...forwardWorld) < 0.001) {
    problem ||= 'Enter the three components of a nonzero camera forward vector.';
  }
  return {problem, problemIndex, rows, pixels, ground, raised, floorKnown, correspondences, floorY, forwardWorld};
}
