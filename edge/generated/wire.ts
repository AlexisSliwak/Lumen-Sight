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

/** Reuse converted field names across calls. Arbitrary dictionary keys share
 * this space, so it is bounded and starts over rather than staying full of them. */
function cachedKeys(convert: (key: string) => string): (key: string) => string {
  const converted = new Map<string, string>();
  return (key) => {
    const known = converted.get(key);
    if (known !== undefined) return known;
    const result = convert(key);
    if (key.length <= 64) {
      if (converted.size >= 256) converted.clear();
      converted.set(key, result);
    }
    return result;
  };
}

const snakeKey = cachedKeys(snakeCase);
const camelKey = cachedKeys(camelCase);

function transformKeys(
  value: unknown,
  transform: (key: string) => string,
  jsonResponse = false,
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => transformKeys(entry, transform, jsonResponse));
  }
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    // Omitted JSON fields must not overwrite an earlier spelling or reserve
    // its output position before a later collision.
    if (jsonResponse && (item === undefined || typeof item === 'function' || typeof item === 'symbol')) continue;
    const converted = transform(key);
    const child = transformKeys(item, transform, jsonResponse);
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
  return transformKeys(value, snakeKey);
}

export function toWireJson(value: unknown): unknown {
  return transformKeys(value, snakeKey, true);
}

export function fromWire(value: unknown): unknown {
  return transformKeys(value, camelKey);
}
