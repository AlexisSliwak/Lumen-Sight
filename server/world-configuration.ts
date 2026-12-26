import {
  MAX_MANAGED_RECORDS,
  fnv1a64,
  parseBoolean,
  requiredToken,
  requireLength,
  tokenize,
  unique,
  variableValues,
  type ActiveWorldSection as AuthoredSection,
  type ActiveWorldPortal as AuthoredPortal,
  type ActiveWorldCamera as AuthoredCamera,
  type ActiveWorldZone as AuthoredLightZone,
  type ActiveWorldFixture as AuthoredLightFixture,
  type ActiveWorldConfiguration as AuthoredWorldConfiguration,
} from '../edge/managed-records.js';

export type {
  AuthoredSection,
  AuthoredPortal,
  AuthoredCamera,
  AuthoredLightZone,
  AuthoredLightFixture,
  AuthoredWorldConfiguration,
};

const TAR_BLOCK_BYTES = 512;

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
        variableValues(tokens, 5, 3);
        break;
      case 'section': {
        requireLength(tokens, 12);
        unique(ids.section, requiredToken(tokens, 1), 'section');
        variableValues(tokens, 11, 3);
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
  // Parsing is synchronous and returns only strings and records. Ordinary
  // uploads can be read in place, including slices of pooled Node buffers.
  const bundle = input.buffer instanceof ArrayBuffer
    ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
    : Buffer.from(input);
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
    if (path.replaceAll('\\', '/').split('/').includes('.save-journal')) {
      throw new InvalidWorldConfigurationError(
        'The world archive contains an interrupted save; recover it before uploading.',
      );
    }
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
      result.set(path, bundle.subarray(start, end));
    }
    offset =
      start + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
  }
  return result;
}

function nulText(value: Uint8Array): string {
  const end = value.indexOf(0);
  return Buffer.from(end < 0 ? value : value.subarray(0, end)).toString('utf8');
}
