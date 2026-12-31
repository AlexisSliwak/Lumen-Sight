import type {OccupancyCorrection, OccupancyReconciliationReceipt, SectionOccupancy} from './contracts.js';

export const correctionHistoryLimit = 32;

function validCorrectionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
}

/** Both JSON and Protobuf carry coordinator results in acceptance order. */
export function parseOccupancyCorrections(value: unknown): OccupancyCorrection[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > correctionHistoryLimit) {
    throw new Error('Invalid occupancy correction history.');
  }
  const ids = new Set<string>();
  return value.map((row: unknown) => {
    if (!row || typeof row !== 'object' || !('correctionId' in row) ||
        !validCorrectionId(row.correctionId) || ids.has(row.correctionId) ||
        !('sectionId' in row) || typeof row.sectionId !== 'string' || !row.sectionId.trim() ||
        !('worldRevision' in row) || typeof row.worldRevision !== 'number' ||
        !Number.isSafeInteger(row.worldRevision) || row.worldRevision < 0 ||
        !('requestedCount' in row) || typeof row.requestedCount !== 'number' ||
        !Number.isSafeInteger(row.requestedCount) || row.requestedCount < 0 || row.requestedCount > 10_000 ||
        !('status' in row) || (row.status !== 'queued' && row.status !== 'applied' &&
          row.status !== 'rejected' && row.status !== 'unconfirmed')) {
      throw new Error('Invalid occupancy correction result.');
    }
    ids.add(row.correctionId);
    return {correctionId: row.correctionId, sectionId: row.sectionId, worldRevision: row.worldRevision,
      requestedCount: row.requestedCount, status: row.status};
  });
}

export function correctionDescription({requestedCount, status}: OccupancyCorrection): string {
  switch (status) {
    case 'queued': return `Correction to ${requestedCount} queued. Waiting for the controller.`;
    case 'applied': return `Controller applied the correction to ${requestedCount}. The reported count can change independently.`;
    case 'rejected': return `Controller rejected the correction to ${requestedCount}. Review the current count before retrying.`;
    case 'unconfirmed': return `Could not confirm the correction to ${requestedCount}. Refresh and review the current count.`;
  }
}

/** Accept a written headcount, never decimal, exponential or signed input. */
export function parseOccupancyCount(text: string): number | undefined {
  const digits = text.trim();
  if (!/^[0-9]+$/u.test(digits)) return undefined;
  const count = Number(digits);
  return count <= 10_000 ? count : undefined;
}

/** Older reports lack authored coverage and may substitute false for an absent policy. */
export function occupancyCorrectionProblem(
  coverage: SectionOccupancy['coverage'], inferred: boolean | undefined,
): string | undefined {
  if (coverage === 'covered' || coverage === 'partial') return 'Only blind sections support count corrections.';
  if (coverage === 'blind' && inferred === false) return 'Count corrections require portal inference in this section.';
  return undefined;
}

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
  const receipt = {homeId, sectionId, requestId, requestedCount, status: 'queued' as const};
  if (!('correctionId' in value)) return receipt;
  if (!validCorrectionId(value.correctionId)) throw new Error('Invalid occupancy correction identity.');
  return {...receipt, correctionId: value.correctionId};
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
