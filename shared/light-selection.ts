export interface RetirementReview {
  readonly expectedEdgeId: string;
  readonly expectedEntityId: string;
  readonly expectedConfigRevision: number;
  readonly expectedWorldRevision: number;
}

/** An accepted catalog edit does not confirm the controller has synchronized it. */
export function confirmRetiredSelection(
  value: unknown, homeId: string, lightId: string, entityId: unknown, revision: unknown,
): void {
  if (typeof entityId !== 'string' || !entityId || typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) || revision < 0 || !value || typeof value !== 'object' ||
      !('retired' in value) || value.retired !== true ||
      !('homeId' in value) || value.homeId !== homeId ||
      !('lightId' in value) || value.lightId !== lightId ||
      !('entityId' in value) || value.entityId !== entityId ||
      !('configRevision' in value) || value.configRevision !== revision + 1) {
    throw new Error('Could not confirm which selection was retired. Refresh the property before retrying.');
  }
}
