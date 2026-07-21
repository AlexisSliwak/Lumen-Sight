import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';

const MAX_MANAGED_RECORDS = 100_000;

export interface ActiveWorldSection {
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
  readonly id: string;
  readonly sourceBindingId: string;
  readonly calibration: string;
}

export interface ActiveWorldZone {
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

/**
 * Loads the activation-relevant records from a world already extracted and
 * fully validated by the native core oracle.
 */
export async function loadActiveWorldConfiguration(
  directory: string,
): Promise<ActiveWorldConfiguration> {
  const [manifestText, managed] = await Promise.all([
    readFile(resolve(directory, 'manifest.json'), 'utf8'),
    readFile(resolve(directory, 'managed.lmc')),
  ]);
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText) as unknown;
  } catch {
    throw new Error('The active world manifest is invalid.');
  }
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    (manifest as Record<string, unknown>).schema_version !== 3
  ) {
    throw new Error('Automation activation requires a schema-v3 world.');
  }
  const checksums = (manifest as Record<string, unknown>).checksums;
  const expected =
    checksums && typeof checksums === 'object' && !Array.isArray(checksums)
      ? (checksums as Record<string, unknown>)['managed.lmc']
      : undefined;
  if (
    typeof expected !== 'string' ||
    !/^[a-f0-9]{16}$/u.test(expected) ||
    fnv1a64(managed) !== expected
  ) {
    throw new Error('The active managed world records failed checksum validation.');
  }
  return parseManagedRecords(managed.toString('utf8'));
}

function parseManagedRecords(text: string): ActiveWorldConfiguration {
  let propertyBoundaryConfirmed = false;
  let propertyRecords = 0;
  const sections: ActiveWorldSection[] = [];
  const portals: ActiveWorldPortal[] = [];
  const cameras: ActiveWorldCamera[] = [];
  const zones: ActiveWorldZone[] = [];
  const fixtures: ActiveWorldFixture[] = [];
  const ids = {
    section: new Set<string>(),
    portal: new Set<string>(),
    camera: new Set<string>(),
    zone: new Set<string>(),
    fixture: new Set<string>(),
  };
  const lines = text.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (lines.length > MAX_MANAGED_RECORDS) {
    throw new Error('The managed world record limit was exceeded.');
  }
  for (const [index, line] of lines.entries()) {
    const tokens = tokenize(line);
    try {
      switch (tokens[0]) {
      case 'property':
        requireLength(tokens, 6);
        propertyRecords += 1;
        if (propertyRecords !== 1) throw new Error('Duplicate property boundary.');
        propertyBoundaryConfirmed = parseBoolean(tokens[1]);
        variableValues(tokens, 5, 3);
        break;
      case 'section': {
        requireLength(tokens, 12);
        const id = requiredToken(tokens, 1);
        unique(ids.section, id, 'section');
        variableValues(tokens, 11, 3);
        sections.push({
          id,
          coverage: requiredToken(tokens, 6),
          occupancyPolicy: requiredToken(tokens, 7),
          confirmed: parseBoolean(tokens[9]),
        });
        break;
      }
      case 'portal': {
        requireLength(tokens, 12);
        const id = requiredToken(tokens, 1);
        unique(ids.portal, id, 'portal');
        portals.push({
          id,
          fromSectionId: requiredToken(tokens, 2),
          toSectionId: requiredToken(tokens, 3),
          confirmed: parseBoolean(tokens[10]),
          expectedCameraIds: variableValues(tokens, 11, 1),
        });
        break;
      }
      case 'camera': {
        requireLength(tokens, 24);
        const id = requiredToken(tokens, 1);
        unique(ids.camera, id, 'camera');
        variableValues(tokens, 23, 1);
        cameras.push({
          id,
          sourceBindingId: requiredToken(tokens, 14),
          calibration: requiredToken(tokens, 15),
        });
        break;
      }
      case 'zone': {
        requireLength(tokens, 14);
        const id = requiredToken(tokens, 1);
        unique(ids.zone, id, 'zone');
        zones.push({
          id,
          sectionId: requiredToken(tokens, 11),
          confirmed: parseBoolean(tokens[12]),
          fixtureIds: variableValues(tokens, 13, 1),
        });
        break;
      }
      case 'fixture': {
        requireLength(tokens, 9);
        const id = requiredToken(tokens, 1);
        unique(ids.fixture, id, 'fixture');
        fixtures.push({
          id,
          entityBindingId: requiredToken(tokens, 3),
          location: requiredToken(tokens, 4),
          managed: parseBoolean(tokens[6]),
          zoneIds: variableValues(tokens, 8, 1),
        });
        break;
      }
      default:
        throw new Error(
          `Unknown managed record kind: ${tokens[0] ?? '(missing)'}.`,
        );
      }
    } catch (error) {
      throw new Error(
        `managed.lmc:${index + 1}: ${
          error instanceof Error ? error.message : 'Invalid record.'
        }`,
      );
    }
  }
  return {
    schemaVersion: 3,
    propertyBoundaryConfirmed,
    sections,
    portals,
    cameras,
    zones,
    fixtures,
  };
}

function tokenize(line: string): string[] {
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

function parseBoolean(value: string | undefined): boolean {
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  throw new Error('Invalid boolean field.');
}

function variableValues(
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

function requireLength(tokens: readonly string[], minimum: number): void {
  if (tokens.length < minimum) throw new Error('Truncated managed record.');
}

function requiredToken(tokens: readonly string[], index: number): string {
  const value = tokens[index];
  if (value === undefined) throw new Error('Truncated managed record.');
  return value;
}

function unique(values: Set<string>, id: string, kind: string): void {
  if (values.has(id)) throw new Error(`Duplicate ${kind} record.`);
  values.add(id);
}

function fnv1a64(value: Uint8Array): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of value) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}
