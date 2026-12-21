import {existsSync, readFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export interface PackageMetadata {
  readonly name: string;
  readonly version: string;
}

function isPackageMetadata(value: unknown): value is PackageMetadata {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.name === 'string' && typeof record.version === 'string';
}

export function findPackageRoot(moduleUrl = import.meta.url): string {
  let directory = dirname(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < 8; depth += 1) {
    const packagePath = join(directory, 'package.json');
    if (existsSync(packagePath)) {
      try {
        const metadata: unknown = JSON.parse(readFileSync(packagePath, 'utf8'));
        if (
          isPackageMetadata(metadata) &&
          metadata.name === '@lumensight/lumen'
        ) {
          return directory;
        }
      } catch {
        // Continue upward. A package file belonging to a dependency is not the
        // Lumen application root.
      }
    }
    const parent = dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  throw new Error('Unable to locate the Lumen application package.');
}

export function readPackageMetadata(packageRoot: string): PackageMetadata {
  const packagePath = join(packageRoot, 'package.json');
  const metadata: unknown = JSON.parse(readFileSync(packagePath, 'utf8'));
  if (!isPackageMetadata(metadata)) {
    throw new Error(`Invalid package metadata at ${packagePath}.`);
  }
  return metadata;
}

export const packageRoot = resolve(findPackageRoot());
export const packageMetadata = readPackageMetadata(packageRoot);
export const lumenVersion = packageMetadata.version;
