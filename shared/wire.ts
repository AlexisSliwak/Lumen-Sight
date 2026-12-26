function snakeCase(key: string): string {
  return key.replace(/[A-Z]/gu, (match) => `_${match.toLowerCase()}`);
}

function camelCase(key: string): string {
  return key.replace(/_([a-z])/gu, (_match, letter: string) =>
    letter.toUpperCase(),
  );
}

function transformKeys(
  value: unknown,
  transform: (key: string) => string,
  convertedKeys = new Map<string, string>(),
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => transformKeys(entry, transform, convertedKeys));
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    value instanceof Uint8Array ||
    value instanceof Date
  ) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      let converted = convertedKeys.get(key);
      if (converted === undefined) {
        converted = transform(key);
        // Repeated records share field names; arbitrary dictionary keys must
        // not turn this message-local optimization into an unbounded cache.
        if (convertedKeys.size < 256) convertedKeys.set(key, converted);
      }
      return [converted, transformKeys(entry, transform, convertedKeys)];
    }),
  );
}

export function toWire(value: unknown): unknown {
  return transformKeys(value, snakeCase);
}

export function fromWire(value: unknown): unknown {
  return transformKeys(value, camelCase);
}
