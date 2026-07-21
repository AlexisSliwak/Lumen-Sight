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
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => transformKeys(entry, transform));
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
    Object.entries(value).map(([key, entry]) => [
      transform(key),
      transformKeys(entry, transform),
    ]),
  );
}

export function toWire(value: unknown): unknown {
  return transformKeys(value, snakeCase);
}

export function fromWire(value: unknown): unknown {
  return transformKeys(value, camelCase);
}
