const TAR_BLOCK_BYTES = 512;
const MAX_MANAGED_RECORDS = 100_000;

export interface AuthoredSection {
  readonly id: string;
  readonly coverage: string;
  readonly occupancyPolicy: string;
  readonly confirmed: boolean;
}

export interface AuthoredPortal {
  readonly id: string;
  readonly fromSectionId: string;
  readonly toSectionId: string;
  readonly confirmed: boolean;
  readonly expectedCameraIds: readonly string[];
}

export interface AuthoredCamera {
  readonly id: string;
  readonly sourceBindingId: string;
  readonly calibration: string;
}

export interface AuthoredLightZone {
  readonly id: string;
  readonly sectionId: string;
  readonly confirmed: boolean;
  readonly fixtureIds: readonly string[];
}

export interface AuthoredLightFixture {
  readonly id: string;
  readonly entityBindingId: string;
  readonly location: string;
  readonly managed: boolean;
  readonly zoneIds: readonly string[];
}

export interface AuthoredWorldConfiguration {
  readonly schemaVersion: 3;
  readonly propertyBoundaryConfirmed: boolean;
  readonly sections: readonly AuthoredSection[];
  readonly portals: readonly AuthoredPortal[];
  readonly cameras: readonly AuthoredCamera[];
  readonly zones: readonly AuthoredLightZone[];
  readonly fixtures: readonly AuthoredLightFixture[];
}

export class InvalidWorldConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidWorldConfigurationError';
  }
}

/**
 * Reads only the bounded schema-v3 records needed by the control plane to
 * validate activation and fixture assignment. The native edge remains the
 * full world validator and deterministic runtime authority.
 */
export function inspectWorldConfiguration(
  bundle: Uint8Array,
): AuthoredWorldConfiguration {
  const files = tarFiles(bundle, new Set(['manifest.json', 'managed.lmc']));
  const manifestBytes = files.get('manifest.json');
  const managedBytes = files.get('managed.lmc');
  if (!manifestBytes || !managedBytes) {
    throw new InvalidWorldConfigurationError(
      'The world bundle is missing manifest.json or managed.lmc.',
    );
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8')) as unknown;
  } catch {
    throw new InvalidWorldConfigurationError('The world manifest is invalid.');
  }
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    (manifest as Record<string, unknown>).schema_version !== 3
  ) {
    throw new InvalidWorldConfigurationError(
      'Activation requires a schema-v3 world.',
    );
  }
  const checksums = (manifest as Record<string, unknown>).checksums;
  const expectedChecksum =
    checksums && typeof checksums === 'object' && !Array.isArray(checksums)
      ? (checksums as Record<string, unknown>)['managed.lmc']
      : undefined;
  if (
    typeof expectedChecksum !== 'string' ||
    !/^[a-f0-9]{16}$/u.test(expectedChecksum) ||
    fnv1a64(managedBytes) !== expectedChecksum
  ) {
    throw new InvalidWorldConfigurationError(
      'The managed world records failed checksum validation.',
    );
  }
  return parseManagedRecords(managedBytes.toString('utf8'));
}

function parseManagedRecords(text: string): AuthoredWorldConfiguration {
  let propertyBoundaryConfirmed = false;
  let propertyRecords = 0;
  const sections: AuthoredSection[] = [];
  const portals: AuthoredPortal[] = [];
  const cameras: AuthoredCamera[] = [];
  const zones: AuthoredLightZone[] = [];
  const fixtures: AuthoredLightFixture[] = [];
  const ids = {
    section: new Set<string>(),
    portal: new Set<string>(),
    camera: new Set<string>(),
    zone: new Set<string>(),
    fixture: new Set<string>(),
  };
  const lines = text.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (lines.length > MAX_MANAGED_RECORDS) {
    throw new InvalidWorldConfigurationError(
      'The managed world record limit was exceeded.',
    );
  }
  for (const [index, line] of lines.entries()) {
    const tokens = tokenize(line);
    const kind = tokens[0];
    try {
      switch (kind) {
      case 'property':
        requireLength(tokens, 6);
        propertyRecords += 1;
        if (propertyRecords !== 1) {
          throw new Error('Duplicate property boundary.');
        }
        propertyBoundaryConfirmed = parseBoolean(tokens[1]);
        validateVariableRecord(tokens, 5, 3);
        break;
      case 'section': {
        requireLength(tokens, 12);
        unique(ids.section, requiredToken(tokens, 1), 'section');
        validateVariableRecord(tokens, 11, 3);
        sections.push({
          id: requiredToken(tokens, 1),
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
        const expectedCameraIds = variableValues(tokens, 11, 1);
        portals.push({
          id,
          fromSectionId: requiredToken(tokens, 2),
          toSectionId: requiredToken(tokens, 3),
          confirmed: parseBoolean(tokens[10]),
          expectedCameraIds,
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
        throw new Error(`Unknown managed record kind: ${kind ?? '(missing)'}.`);
      }
    } catch (error) {
      throw new InvalidWorldConfigurationError(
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

function tarFiles(
  input: Uint8Array,
  requested: ReadonlySet<string>,
): ReadonlyMap<string, Buffer> {
  const bundle = Buffer.from(input);
  const result = new Map<string, Buffer>();
  let offset = 0;
  let entries = 0;
  while (offset + TAR_BLOCK_BYTES <= bundle.byteLength) {
    const header = bundle.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (header.every((value) => value === 0)) break;
    entries += 1;
    if (entries > MAX_MANAGED_RECORDS) {
      throw new InvalidWorldConfigurationError(
        'The world archive entry limit was exceeded.',
      );
    }
    const checksumText = nulText(header.subarray(148, 156)).trim();
    const expectedHeaderChecksum = Number.parseInt(checksumText, 8);
    let actualHeaderChecksum = 0;
    for (let index = 0; index < header.byteLength; index += 1) {
      actualHeaderChecksum +=
        index >= 148 && index < 156 ? 0x20 : header[index]!;
    }
    if (
      !/^[0-7]+$/u.test(checksumText) ||
      expectedHeaderChecksum !== actualHeaderChecksum
    ) {
      throw new InvalidWorldConfigurationError(
        'The world archive header checksum is invalid.',
      );
    }
    const name = nulText(header.subarray(0, 100));
    const prefix = nulText(header.subarray(345, 500));
    const path = prefix ? `${prefix}/${name}` : name;
    const sizeText = nulText(header.subarray(124, 136)).trim();
    if (!/^[0-7]+$/u.test(sizeText)) {
      throw new InvalidWorldConfigurationError(
        'The world archive contains an invalid entry size.',
      );
    }
    const size = Number.parseInt(sizeText, 8);
    const start = offset + TAR_BLOCK_BYTES;
    const end = start + size;
    if (!Number.isSafeInteger(size) || size < 0 || end > bundle.byteLength) {
      throw new InvalidWorldConfigurationError(
        'The world archive is truncated.',
      );
    }
    const type = header[156];
    if ((type === 0 || type === 0x30) && requested.has(path)) {
      if (result.has(path)) {
        throw new InvalidWorldConfigurationError(
          `The world archive contains duplicate ${path} records.`,
        );
      }
      result.set(path, Buffer.from(bundle.subarray(start, end)));
    }
    offset =
      start + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
  }
  return result;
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
      continue;
    }
    if (character === '"') {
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

function validateVariableRecord(
  tokens: readonly string[],
  countIndex: number,
  width: number,
): void {
  variableValues(tokens, countIndex, width);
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

function nulText(value: Uint8Array): string {
  const end = value.indexOf(0);
  return Buffer.from(end < 0 ? value : value.subarray(0, end)).toString('utf8');
}

function fnv1a64(value: Uint8Array): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of value) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}
