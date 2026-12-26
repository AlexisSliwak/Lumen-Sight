export const MAX_MANAGED_RECORDS = 100_000;

export type PlanPoint = readonly [number, number, number];

export interface ActiveWorldSection {
  readonly name?: string;
  readonly floorId?: string;
  readonly polygon?: readonly PlanPoint[];
  readonly id: string;
  readonly coverage: string;
  readonly occupancyPolicy: string;
  readonly confirmed: boolean;
}

export interface ActiveWorldPortal {
  readonly id: string;
  readonly fromSectionId: string;
  readonly toSectionId: string;
  readonly confirmed: boolean;
  readonly expectedCameraIds: readonly string[];
}

export interface ActiveWorldCamera {
  readonly position?: PlanPoint;
  readonly id: string;
  readonly sourceBindingId: string;
  readonly calibration: string;
}

export interface ActiveWorldZone {
  readonly min?: PlanPoint;
  readonly max?: PlanPoint;
  readonly onDelayMs?: number;
  readonly offDelayMs?: number;
  readonly id: string;
  readonly sectionId: string;
  readonly confirmed: boolean;
  readonly fixtureIds: readonly string[];
}

export interface ActiveWorldFixture {
  readonly id: string;
  readonly entityBindingId: string;
  readonly location: string;
  readonly managed: boolean;
  readonly zoneIds: readonly string[];
}

export interface ActiveWorldConfiguration {
  readonly schemaVersion: 3;
  readonly propertyBoundaryConfirmed: boolean;
  readonly sections: readonly ActiveWorldSection[];
  readonly portals: readonly ActiveWorldPortal[];
  readonly cameras: readonly ActiveWorldCamera[];
  readonly zones: readonly ActiveWorldZone[];
  readonly fixtures: readonly ActiveWorldFixture[];
}

export function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  let active = false;
  for (const character of line) {
    if (quoted) {
      active = true;
      if (escaped) {
        current += character;
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        quoted = false;
      } else {
        current += character;
      }
    } else if (character === '"') {
      quoted = true;
      active = true;
    } else if (/\s/u.test(character)) {
      if (active) {
        tokens.push(current);
        current = '';
        active = false;
      }
    } else {
      current += character;
      active = true;
    }
  }
  if (quoted || escaped) throw new Error('Unterminated quoted field.');
  if (active) tokens.push(current);
  return tokens;
}

export function parseBoolean(value: string | undefined): boolean {
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  throw new Error('Invalid boolean field.');
}

export function variableValues(
  tokens: readonly string[],
  countIndex: number,
  width: number,
): string[] {
  const countText = tokens[countIndex];
  if (!countText || !/^\d+$/u.test(countText)) {
    throw new Error('Invalid record count.');
  }
  const count = Number(countText);
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > MAX_MANAGED_RECORDS ||
    tokens.length !== countIndex + 1 + count * width
  ) {
    throw new Error('Managed record count does not match its values.');
  }
  return tokens.slice(countIndex + 1);
}

export function requireLength(tokens: readonly string[], minimum: number): void {
  if (tokens.length < minimum) throw new Error('Truncated managed record.');
}

export function requiredToken(tokens: readonly string[], index: number): string {
  const value = tokens[index];
  if (value === undefined) throw new Error('Truncated managed record.');
  return value;
}

export function unique(values: Set<string>, id: string, kind: string): void {
  if (values.has(id)) throw new Error(`Duplicate ${kind} record.`);
  values.add(id);
}

export function fnv1a64(value: Uint8Array): string {
  let high = 0xcbf29ce4;
  let low = 0x84222325;
  // FNV prime = 435 + 256 * 2^32. The low product is below 2^41,
  // so its integer carry is exact in a JS number; imul retains high bits mod 2^32.
  for (const byte of value) {
    const mixed = (low ^ byte) >>> 0;
    const product = mixed * 435;
    high = (Math.imul(high, 435) + mixed * 256 + Math.floor(product / 0x100000000)) >>> 0;
    low = product >>> 0;
  }
  return high.toString(16).padStart(8, '0') + low.toString(16).padStart(8, '0');
}
