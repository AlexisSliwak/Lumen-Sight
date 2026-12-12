import type {SectionOccupancy} from './contracts.js';

interface Detail {
  uncertainCount?: unknown;
  coverageUncertain?: unknown;
  coverage?: unknown;
  inferredOccupancyEnabled?: unknown;
}

/** Old controllers only sent a single aggregate confidence bit. Never turn it
 * into a count or let the old indoor/outdoor default rewrite an authored policy. */
export function occupancyDetails(
  value: Detail, count: number, confirmed: boolean, prior?: SectionOccupancy,
): Pick<SectionOccupancy, 'uncertainCount' | 'coverageUncertain' | 'coverage' | 'inferredOccupancyEnabled'> {
  const {uncertainCount, coverageUncertain, coverage} = value;
  const validCoverage = coverage === 'covered' || coverage === 'partial' || coverage === 'blind';
  const authored = validCoverage ? coverage : prior?.coverage;
  if ((uncertainCount !== undefined && (typeof uncertainCount !== 'number' ||
       !Number.isSafeInteger(uncertainCount) || uncertainCount < 0 || uncertainCount > count)) ||
      (coverageUncertain !== undefined && typeof coverageUncertain !== 'boolean') ||
      (confirmed && (uncertainCount || coverageUncertain))) {
    throw new Error('Inconsistent section uncertainty.');
  }
  return {
    ...(typeof uncertainCount === 'number' ? {uncertainCount} : {}),
    ...(typeof coverageUncertain === 'boolean' ? {coverageUncertain} : {}),
    ...(authored ? {coverage: authored} : {}),
    inferredOccupancyEnabled: validCoverage && typeof value.inferredOccupancyEnabled === 'boolean'
      ? value.inferredOccupancyEnabled : prior?.inferredOccupancyEnabled ?? value.inferredOccupancyEnabled === true,
  };
}
