/** Coordinates in metres. Y is elevation. This projection never contains video or person IDs. */
export type Point3 = readonly [number, number, number];

export interface RoomPlan {
  homeId: string;
  worldRevision: number;
  installed: boolean;
  previousDigest: string | null;
  sections: {id: string; floorId: string; name: string; confirmed: boolean; polygon: Point3[]}[];
  zones: {id: string; sectionId: string; confirmed: boolean; min: Point3; max: Point3;
    onDelayMs: number; offDelayMs: number; fixtureIds: string[]}[];
  cameras: {id: string; position: Point3}[];
}

export interface ZoneEvidence {
  zoneId: string;
  state: 'clear' | 'blocked' | 'uncertain' | 'empty' | 'out_of_view';
  policy: 'legacy' | 'reachable' | 'in_view' | 'unknown';
  calibrated: boolean;
  origin: Point3 | null;
  target: Point3 | null;
  reflection: Point3 | null;
  cameraId: string | null;
  blockerId: string | null;
  errorM: number | null;
}

export interface SightReport {
  worldRevision: number;
  ageMs: number | null;
  zones: ZoneEvidence[];
}

const invalid = () => new Error('The controller returned invalid or out-of-date geometry.');
function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return Object.fromEntries(Object.entries(value));
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > 100_000) throw invalid();
  return value;
}
function label(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096) throw invalid();
  return value;
}
function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw invalid();
  return value;
}
function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid();
  return value;
}
function revision(value: unknown): number {
  const result = number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw invalid();
  return result;
}
function point(value: unknown): Point3 {
  const xyz = list(value);
  if (xyz.length !== 3) throw invalid();
  return [number(xyz[0]), number(xyz[1]), number(xyz[2])];
}

export function decodePlan(value: unknown, homeId: string): RoomPlan {
  const data = record(value);
  if (data.homeId !== homeId) throw invalid();
  return {
    homeId, worldRevision: revision(data.worldRevision), installed: flag(data.installed),
    previousDigest: typeof data.previousDigest === 'string' && /^[0-9a-f]{64}$/u.test(data.previousDigest)
      ? data.previousDigest : null,
    sections: list(data.sections).map(item => {
      const s = record(item);
      return {id: label(s.id), name: label(s.name), floorId: label(s.floorId),
        confirmed: flag(s.confirmed), polygon: list(s.polygon).map(point)};
    }),
    zones: list(data.zones).map(item => {
      const z = record(item);
      const min = point(z.min), max = point(z.max);
      if (max[0] < min[0] || max[1] < min[1] || max[2] < min[2]) throw invalid();
      return {id: label(z.id), sectionId: label(z.sectionId), min, max,
        confirmed: flag(z.confirmed), fixtureIds: list(z.fixtureIds).map(label),
        onDelayMs: revision(z.onDelayMs), offDelayMs: revision(z.offDelayMs)};
    }),
    cameras: list(data.cameras).map(item => {
      const c = record(item);
      return {id: label(c.id), position: point(c.position)};
    }),
  };
}

export function decodeSight(value: unknown, homeId: string): SightReport {
  const data = record(value);
  if (data.homeId !== homeId) throw invalid();
  const worldRevision = revision(data.worldRevision);
  const ageMs = data.ageMs == null ? null : number(data.ageMs);
  if (ageMs === null || ageMs > 5000) return {worldRevision, ageMs: null, zones: []};
  if (ageMs < 0) throw invalid();
  const zones = list(data.zones).map((item): ZoneEvidence => {
    const z = record(item);
    const state = z.state;
    if (state !== 'clear' && state !== 'blocked' && state !== 'uncertain' &&
        state !== 'out_of_view' && state !== 'empty') throw invalid();
    const policy = z.policy ?? 'unknown';
    if (policy !== 'legacy' && policy !== 'reachable' && policy !== 'in_view' && policy !== 'unknown') throw invalid();
    const errorM = z.errorM == null ? null : number(z.errorM);
    if (errorM !== null && errorM < 0) throw invalid();
    return {
      zoneId: label(z.zoneId), state, policy, errorM, calibrated: flag(z.calibrated),
      origin: z.origin == null ? null : point(z.origin), target: z.target == null ? null : point(z.target),
      reflection: z.reflection == null ? null : point(z.reflection),
      cameraId: z.cameraId == null ? null : label(z.cameraId),
      blockerId: z.blockerId == null ? null : label(z.blockerId),
    };
  });
  return {worldRevision, ageMs, zones};
}
