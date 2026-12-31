// Generated from shared/light-overrides.ts by pnpm run protocol:generate.
export const autoReturns = ['manual', '15m', '1h', '4h', 'when_empty'] as const;
export type AutoReturn = typeof autoReturns[number];
export type OverrideUntil = number | 'when_empty';

export interface OverrideDetails {
  /** A new identity for every hold, including a replacement in the same mode. */
  readonly overrideId?: string;
  /** An absolute Unix millisecond deadline survives disconnection and restart. */
  readonly overrideUntil?: OverrideUntil;
  readonly wallSwitchReturn?: AutoReturn;
}

export interface ReviewedOverride {
  readonly id: string;
  readonly mode: 'forced_on' | 'forced_off' | 'external_override';
  readonly overrideId?: string;
}

type ReviewLight = {
  id: string;
  overrideId?: string;
} & ({overrideMode: 'auto' | ReviewedOverride['mode']} | {mode: 'auto' | ReviewedOverride['mode']});

export function reviewedOverrides(lights: readonly ReviewLight[]): ReviewedOverride[] {
  return lights.flatMap(light => {
    const mode = 'overrideMode' in light ? light.overrideMode : light.mode;
    return mode === 'auto' ? [] : [{id: light.id, mode, ...(light.overrideId && {overrideId: light.overrideId})}];
  });
}

export function sameOverrides(review: unknown, current: readonly ReviewedOverride[]): boolean {
  if (!Array.isArray(review) || review.length !== current.length) return false;
  const remaining = new Map(current.map(item => [item.id, item]));
  const entries: readonly unknown[] = review;
  for (const item of entries) {
    if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string' ||
        !('mode' in item)) return false;
    const light = remaining.get(item.id);
    if (!light || item.mode !== light.mode ||
        ('overrideId' in item ? item.overrideId : undefined) !== light.overrideId) return false;
    remaining.delete(item.id);
  }
  return remaining.size === 0;
}

export const returnLabels: Record<AutoReturn, string> = {
  manual: 'Until I resume Auto',
  '15m': '15 minutes',
  '1h': '1 hour',
  '4h': '4 hours',
  when_empty: 'Until rooms are empty',
};

export function returnChoices(managed: boolean, assigned: boolean) {
  return autoReturns.filter(policy => policy !== 'when_empty' || (managed && assigned));
}

export function isAutoReturn(value: unknown): value is AutoReturn {
  return autoReturns.some(option => value === option);
}

export function isOverrideUntil(value: unknown): value is OverrideUntil {
  return value === 'when_empty' || (typeof value === 'number' && Number.isSafeInteger(value) &&
    value > 0 && value <= 8_640_000_000_000_000);
}

export function matchesLightMode(
  light: {overrideMode: unknown; overrideId?: unknown; overrideUntil?: unknown},
  mode: unknown, policy?: unknown,
): boolean {
  if (light.overrideMode !== mode) return false;
  if (mode === 'auto') return light.overrideId === undefined && light.overrideUntil === undefined;
  if (mode !== 'forced_on' && mode !== 'forced_off') return false;
  if (policy === undefined || policy === 'manual') return light.overrideUntil === undefined;
  return isAutoReturn(policy) && typeof light.overrideId === 'string' && !!light.overrideId &&
    isOverrideUntil(light.overrideUntil) && (light.overrideUntil === 'when_empty') === (policy === 'when_empty');
}

export function holdTiming(policy: AutoReturn, now: number): Pick<OverrideDetails, 'overrideUntil'> {
  if (policy === 'manual') return {};
  if (policy === 'when_empty') return {overrideUntil: policy};
  const minutes = {'15m': 15, '1h': 60, '4h': 240};
  return {overrideUntil: now + minutes[policy] * 60_000};
}

export function returnDescription(until: OverrideUntil | undefined) {
  if (until === 'when_empty') return 'Auto when all assigned rooms are confirmed empty';
  return until === undefined ? returnLabels.manual : 'Auto scheduled for ' + new Date(until).toLocaleString();
}

export function overrideWireFields(light: OverrideDetails) {
  return {
    overrideId: light.overrideId,
    overrideExpiresAtUnixMs: typeof light.overrideUntil === 'number' ? light.overrideUntil : undefined,
    overrideUntilEmpty: light.overrideUntil === 'when_empty' ? true : undefined,
    wallSwitchReturn: light.wallSwitchReturn,
  };
}

export function overrideDetails(light: {
  overrideId?: string | undefined;
  overrideExpiresAtUnixMs?: number | undefined;
  overrideUntilEmpty?: boolean | undefined;
  wallSwitchReturn?: string | undefined;
}): OverrideDetails {
  const until = light.overrideUntilEmpty ? 'when_empty' : light.overrideExpiresAtUnixMs;
  if ((light.overrideUntilEmpty && light.overrideExpiresAtUnixMs !== undefined) ||
      (until !== undefined && !isOverrideUntil(until)) ||
      (light.wallSwitchReturn !== undefined && !isAutoReturn(light.wallSwitchReturn))) {
    throw new Error('Invalid light override settings.');
  }
  return {
    ...(light.overrideId && {overrideId: light.overrideId}),
    ...(until !== undefined && {overrideUntil: until}),
    ...(light.wallSwitchReturn && {wallSwitchReturn: light.wallSwitchReturn}),
  };
}
