// Generated from shared/wire.ts by pnpm run protocol:generate.
function snakeCase(key: string): string {
  return key.replace(/[A-Z]/gu, (match) => `_${match.toLowerCase()}`);
}

function camelCase(key: string): string {
  return key.replace(/_([a-z])/gu, (_match, letter: string) =>
    letter.toUpperCase(),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null &&
    !(value instanceof Uint8Array) && !(value instanceof Date);
}

function transformKeys(
  value: unknown,
  transform: (key: string) => string,
  jsonResponse = false,
  convertedKeys = new Map<string, string>(),
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => transformKeys(entry, transform, jsonResponse, convertedKeys));
  }
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    // Omitted JSON fields must not overwrite an earlier spelling or reserve
    // its output position before a later collision.
    if (jsonResponse && (item === undefined || typeof item === 'function' || typeof item === 'symbol')) continue;
    let converted = convertedKeys.get(key);
    if (converted === undefined) {
      converted = transform(key);
      // Bound arbitrary dictionary keys while reusing repeated record fields.
      if (convertedKeys.size < 256) convertedKeys.set(key, converted);
    }
    const child = transformKeys(item, transform, jsonResponse, convertedKeys);
    if (converted === '__proto__') {
      // Preserve an own data field without invoking the inherited setter.
      Object.defineProperty(result, converted, {
        value: child, enumerable: true, writable: true, configurable: true,
      });
    } else {
      result[converted] = child;
    }
  }
  return result;
}

export function toWire(value: unknown): unknown {
  return transformKeys(value, snakeCase);
}

export function toWireJson(value: unknown): unknown {
  return transformKeys(value, snakeCase, true);
}

export function fromWire(value: unknown): unknown {
  return transformKeys(value, camelCase);
}
