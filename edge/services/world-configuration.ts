import {lstat, readFile} from 'node:fs/promises';
import {resolve} from 'node:path';

import {
  MAX_MANAGED_RECORDS,
  type PlanPoint,
  fnv1a64,
  parseBoolean,
  requiredToken,
  requireLength,
  tokenize,
  unique,
  variableValues,
  type ActiveWorldSection,
  type ActiveWorldPortal,
  type ActiveWorldCamera,
  type ActiveWorldZone,
  type ActiveWorldFixture,
  type ActiveWorldConfiguration,
} from '../managed-records.js';

export type {
  ActiveWorldSection,
  ActiveWorldPortal,
  ActiveWorldCamera,
  ActiveWorldZone,
  ActiveWorldFixture,
  ActiveWorldConfiguration,
};

function coordinate(tokens: readonly string[], index: number): number {
  const raw = requiredToken(tokens, index);
  const value = Number(raw);
  if (!raw.trim() || !Number.isFinite(value)) throw new Error('Expected a finite measurement.');
  return value;
}

function point(tokens: readonly string[], index: number): PlanPoint {
  return [coordinate(tokens, index), coordinate(tokens, index + 1), coordinate(tokens, index + 2)];
}

/**
 * Loads the activation-relevant records from a world already extracted and
 * fully validated by the native core oracle.
 */
export async function loadActiveWorldConfiguration(
  directory: string,
): Promise<ActiveWorldConfiguration> {
  try {
    await lstat(resolve(directory, '.save-journal'));
    throw new Error('The active world has an unfinished save journal; recover it with the native loader.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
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
        const polygon = variableValues(tokens, 11, 3);
        sections.push({
          name: requiredToken(tokens, 2),
          floorId: requiredToken(tokens, 8),
          polygon: Array.from({length: polygon.length / 3}, (_, i) => point(polygon, i * 3)),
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
          position: point(tokens, 2),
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
          min: point(tokens, 2),
          max: point(tokens, 5),
          onDelayMs: coordinate(tokens, 9),
          offDelayMs: coordinate(tokens, 10),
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
