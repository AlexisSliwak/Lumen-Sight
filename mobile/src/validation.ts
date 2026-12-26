export type Json = Record<string, unknown>;
export function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected an object.');
  return value as Json; // Narrowed JSON boundary; fields remain unknown until validated.
}
export function string(value: unknown): string {
  if (typeof value !== 'string' || !value)
    throw new Error('Expected nonempty text.');
  return value;
}
export function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Expected a nonnegative safe integer.');
  return value;
}
export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected a list.');
  return value;
}
export function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Expected a boolean.');
  return value;
}
export function choice<const T extends readonly string[]>(
  value: unknown,
  choices: T,
): T[number] {
  const text = string(value);
  if (!choices.includes(text)) throw new Error('Unknown state.');
  return text as T[number]; // Membership checked above.
}
export function coordinatorEndpoint(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password ||
      url.search || url.hash || /%2f|%5c/i.test(url.pathname) || value.includes("\\"))
    throw new Error('Enter the HTTPS coordinator address without credentials, query or fragment.');
  return url.origin + url.pathname.replace(/\/+$/, '');
}
export function endpoint(value: string): string {
  const url = new URL(value.trim());
  if (
    url.protocol !== 'https:' ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  )
    throw new Error(
      'Enter an HTTPS origin without credentials, path, query, or fragment.',
    );
  return url.origin;
}
export class Serial {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => undefined);
    return next;
  }
}
