import type {OccupancyReconciliationReceipt, SectionOccupancy} from './contracts.js';

/** A queue receipt confirms this request only. The controller still owns the observed count. */
export function parseOccupancyReceipt(
  value: unknown, homeId: string, sectionId: string, requestId: string, requestedCount: number,
): OccupancyReconciliationReceipt {
  if (!value || typeof value !== 'object' ||
      !('homeId' in value) || value.homeId !== homeId ||
      !('sectionId' in value) || value.sectionId !== sectionId ||
      !('requestId' in value) || value.requestId !== requestId ||
      !('requestedCount' in value) || value.requestedCount !== requestedCount ||
      !('status' in value) || value.status !== 'queued') {
    throw new Error('Could not confirm this occupancy correction. Refresh the section before retrying.');
  }
  return {homeId, sectionId, requestId, requestedCount, status: 'queued'};
}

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
