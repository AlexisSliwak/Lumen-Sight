import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {existsSync} from 'node:fs';
import type {AuthTokens} from '../../shared/contracts.js';

export interface LocalEdgeSessionBinding {
  readonly endpoint: string;
  readonly token: string;
}

export interface CliSession {
  readonly endpoint: string;
  readonly authGeneration?: string;
  readonly pendingHomeCreations?: Readonly<Record<string, string>>;
  readonly pendingMutations?: Readonly<Record<string, string>>;
  readonly tokens?: AuthTokens;
  readonly selectedHomeId?: string;
  readonly localEdges?: Readonly<Record<string, LocalEdgeSessionBinding>>;
}

export type SessionProtection =
  | 'windows-dpapi-current-user'
  | 'macos-keychain'
  | 'linux-secret-service';

export interface SessionProtector {
  readonly protection: SessionProtection;
  protect(reference: string, plaintext: string): Promise<string | undefined>;
  unprotect(reference: string, protectedPayload?: string): Promise<string>;
  delete?(reference: string): Promise<void>;
}

interface ProtectedSessionEnvelope {
  readonly version: 2;
  readonly protection: SessionProtection;
  readonly reference: string;
  readonly protected_payload?: string;
}

/** Only malformed local metadata is recoverable by an explicit logout. */
class CorruptSessionMetadataError extends Error {}

const MAX_PROVIDER_OUTPUT = 8 * 1024 * 1024;
// Native lock verification imports this file directly with Node's type
// stripping, so helper discovery must work before the JS build exists.
function nativeSessionHelper(name: 'lumen_session_dpapi.exe' | 'lumen_session_keychain'): string {
  const top = resolve(import.meta.dirname, '../..');
  const root = basename(top) === 'dist' ? dirname(top) : top;
  const native = process.env.LUMEN_NATIVE_ROOT;
  const locations = native ? [resolve(native)] : basename(root) === 'app'
    ? [join(dirname(root), 'native')]
    : [join(root, 'native'), join(root, 'build/managed/release'), join(root, 'build/managed/debug')];
  for (const location of locations) {
    for (const folder of ['', 'Release', 'Debug']) {
      const file = join(location, folder, name);
      if (existsSync(file)) return file;
    }
  }
  throw new Error(`Session helper missing: ${name}`);
}

function isTokens(value: unknown): value is AuthTokens {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.accessToken === 'string' &&
    typeof record.accessTokenExpiresAt === 'string' &&
    typeof record.refreshToken === 'string' &&
    typeof record.refreshTokenExpiresAt === 'string'
  );
}

function validPendingRequests(pending: unknown): boolean {
  return pending === undefined || (pending !== null && typeof pending === 'object' &&
    !Array.isArray(pending) && Object.keys(pending).length <= 32 &&
    Object.entries(pending).every(([digest, id]) =>
      /^[a-f0-9]{64}$/u.test(digest) && typeof id === 'string' && /^[a-f0-9-]{36}$/u.test(id)));
}

function isSession(value: unknown): value is CliSession {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const localEdges = record.localEdges;
  return (
    typeof record.endpoint === 'string' &&
    validPendingRequests(record.pendingHomeCreations) && validPendingRequests(record.pendingMutations) &&
    (record.authGeneration === undefined || typeof record.authGeneration === 'string') &&
    (record.tokens === undefined || isTokens(record.tokens)) &&
    (record.selectedHomeId === undefined ||
      typeof record.selectedHomeId === 'string') &&
    (localEdges === undefined ||
      (typeof localEdges === 'object' &&
        localEdges !== null &&
        Object.entries(localEdges).every(
          ([homeId, binding]) =>
            homeId.length > 0 &&
            typeof binding === 'object' &&
            binding !== null &&
            typeof (binding as Record<string, unknown>).endpoint === 'string' &&
            ((binding as Record<string, unknown>).endpoint as string).length >
              0 &&
            typeof (binding as Record<string, unknown>).token === 'string' &&
            ((binding as Record<string, unknown>).token as string).length > 0,
        )))
  );
}

function isProtection(value: unknown): value is SessionProtection {
  return (
    value === 'windows-dpapi-current-user' ||
    value === 'macos-keychain' ||
    value === 'linux-secret-service'
  );
}

function isEnvelope(value: unknown): value is ProtectedSessionEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === 2 &&
    isProtection(record.protection) &&
    typeof record.reference === 'string' &&
    /^[0-9a-f-]{16,128}$/iu.test(record.reference) &&
    (record.protected_payload === undefined ||
      (typeof record.protected_payload === 'string' &&
        record.protected_payload.length > 0))
  );
}

async function secretCommand(
  executable: string,
  arguments_: readonly string[],
  input: string,
): Promise<string> {
  return (await providerBytes(executable, arguments_, Buffer.from(input))).toString('utf8');
}

async function providerBytes(
  executable: string,
  arguments_: readonly string[],
  input: Buffer,
): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(executable, [...arguments_], {
      windowsHide: true,
      timeout: 15_000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    const fail = (message: string): void => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(message));
    };
    child.on('error', () => {
      fail('The operating-system credential provider could not be started.');
    });
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_PROVIDER_OUTPUT) {
        fail('The operating-system credential provider returned too much data.');
        return;
      }
      stdout.push(chunk);
    });
    // Drain diagnostics but never include them in errors: provider diagnostics
    // can echo secret material on some versions.
    child.stderr.resume();
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(
          new Error(
            'The operating-system credential provider rejected the session.',
          ),
        );
        return;
      }
      resolve(Buffer.concat(stdout));
    });
    child.stdin.on('error', () => {
      fail('The session could not be piped to the credential provider.');
    });
    child.stdin.end(input);
  });
}

function providerError(protection: SessionProtection, cause: unknown): Error {
  const detail =
    protection === 'windows-dpapi-current-user'
      ? 'Windows DPAPI CurrentUser is unavailable. Sign in to an interactive Windows profile and retry.'
      : protection === 'macos-keychain'
        ? 'macOS Keychain is unavailable or locked. Unlock the login keychain and retry.'
        : 'Secret Service is unavailable. Install secret-tool/libsecret and unlock a desktop keyring, then retry.';
  return new Error(`Secure session storage failed. ${detail}`, {
    cause,
  });
}

class PlatformSessionProtector implements SessionProtector {
  readonly protection: SessionProtection;

  constructor(platform: NodeJS.Platform = process.platform) {
    if (platform === 'win32') {
      this.protection = 'windows-dpapi-current-user';
    } else if (platform === 'darwin') {
      this.protection = 'macos-keychain';
    } else if (platform === 'linux') {
      this.protection = 'linux-secret-service';
    } else {
      throw new Error(
        `No secure desktop session provider is available for ${platform}.`,
      );
    }
  }

  async protect(
    reference: string,
    plaintext: string,
  ): Promise<string | undefined> {
    try {
      if (this.protection === 'windows-dpapi-current-user') {
        const bytes = await providerBytes(
          nativeSessionHelper('lumen_session_dpapi.exe'), ['protect'], Buffer.from(plaintext),
        );
        if (!bytes.length) throw new Error('DPAPI returned no protected payload.');
        const sealed = bytes.toString('base64');
        return sealed;
      }
      if (this.protection === 'macos-keychain') {
        await secretCommand(
          nativeSessionHelper('lumen_session_keychain'), ['store', reference], plaintext,
        );
        return undefined;
      }
      await secretCommand(
        'secret-tool',
        [
          'store',
          '--label=LumenSight desktop session',
          'application',
          'lumensight',
          'kind',
          'cli-session',
          'reference',
          reference,
        ],
        plaintext,
      );
      return undefined;
    } catch (error) {
      throw providerError(this.protection, error);
    }
  }

  async unprotect(
    reference: string,
    protectedPayload?: string,
  ): Promise<string> {
    try {
      if (this.protection === 'windows-dpapi-current-user') {
        if (
          protectedPayload === undefined ||
          !/^[A-Za-z0-9+/]+={0,2}$/u.test(protectedPayload)
        ) {
          throw new Error('The DPAPI envelope has no protected payload.');
        }
        const bytes = await providerBytes(
          nativeSessionHelper('lumen_session_dpapi.exe'), ['unprotect'], Buffer.from(protectedPayload, 'base64'),
        );
        return bytes.toString('utf8');
      }
      if (protectedPayload !== undefined) {
        throw new Error('External secret references may not embed a payload.');
      }
      if (this.protection === 'macos-keychain') {
        return await secretCommand(
          nativeSessionHelper('lumen_session_keychain'), ['lookup', reference], '',
        );
      }
      return (
        await secretCommand(
          'secret-tool',
          [
            'lookup',
            'application',
            'lumensight',
            'kind',
            'cli-session',
            'reference',
            reference,
          ],
          '',
        )
      ).trimEnd();
    } catch (error) {
      throw providerError(this.protection, error);
    }
  }

  async delete(reference: string): Promise<void> {
    if (this.protection === 'windows-dpapi-current-user') return;
    if (this.protection === 'macos-keychain') {
      await secretCommand(
        nativeSessionHelper('lumen_session_keychain'), ['delete', reference], '',
      );
    } else {
      await secretCommand('secret-tool', ['clear', 'application', 'lumensight', 'kind', 'cli-session', 'reference', reference], '');
    }
  }
}

export function createPlatformSessionProtector(): SessionProtector {
  return new PlatformSessionProtector();
}

/** A disposable value tests an actual unlocked store without editing the user's session. */
export async function verifySessionProtection(protector: SessionProtector): Promise<void> {
  const reference = `check-${randomUUID()}`;
  // A short password can survive providers that silently truncate real sessions.
  const challenge = randomUUID().repeat(32);
  const sealed = await protector.protect(reference, challenge);
  try {
    if (await protector.unprotect(reference, sealed) !== challenge) {
      throw new Error('The operating-system credential provider failed the round trip.');
    }
  } finally {
    await protector.delete?.(reference);
  }
}

export class SessionStore {
  readonly #path: string;
  readonly #protector: SessionProtector;

  constructor(
    path: string,
    protector: SessionProtector = createPlatformSessionProtector(),
  ) {
    this.#path = path;
    this.#protector = protector;
  }

  async load(defaultEndpoint: string): Promise<CliSession> {
    return this.#locked(() => this.#load(defaultEndpoint));
  }

  async verifyProtection(): Promise<void> {
    await verifySessionProtection(this.#protector);
  }

  async update(
    defaultEndpoint: string,
    update: (session: CliSession) => CliSession,
    options: {readonly resetCorruptMetadata?: boolean} = {},
  ): Promise<CliSession> {
    return this.#locked(async () => {
      let current: CliSession;
      try {
        current = await this.#load(defaultEndpoint);
      } catch (error) {
        if (!options.resetCorruptMetadata || !(error instanceof CorruptSessionMetadataError)) throw error;
        current = {endpoint: defaultEndpoint};
      }
      const session = update(current);
      await this.#save(session);
      return session;
    });
  }

  async #load(defaultEndpoint: string): Promise<CliSession> {
    let text: string;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return {endpoint: defaultEndpoint};
      }
      throw new Error('The protected desktop session could not be read.', {
        cause: error,
      });
    }

    let decoded: unknown;
    try {
      decoded = JSON.parse(text) as unknown;
    } catch (error) {
      throw new CorruptSessionMetadataError(
        'The protected desktop session metadata is corrupt; sign out and sign in again.',
        {cause: error},
      );
    }

    if (isEnvelope(decoded)) {
      if (decoded.protection !== this.#protector.protection) {
        throw new Error(
          `This desktop session is protected by ${decoded.protection}, but this platform requires ${this.#protector.protection}. Sign in again on this device.`,
        );
      }
      const plaintext = await this.#protector.unprotect(
        decoded.reference,
        decoded.protected_payload,
      );
      let session: unknown;
      try {
        session = JSON.parse(plaintext) as unknown;
      } catch (error) {
        throw new Error(
          'The operating-system credential provider returned a corrupt desktop session.',
          {cause: error},
        );
      }
      if (!isSession(session)) {
        throw new Error(
          'The operating-system credential provider returned an invalid desktop session.',
        );
      }
      return session;
    }

    if (isSession(decoded)) {
      // One-time migration: provider success is required before the atomic
      // envelope replaces the legacy plaintext file.
      await this.#save(decoded);
      return decoded;
    }
    throw new CorruptSessionMetadataError(
      'The desktop session is invalid; sign out and sign in again.',
    );
  }

  async save(session: CliSession): Promise<void> {
    await this.#locked(() => this.#save(session));
  }

  async #save(session: CliSession): Promise<void> {
    if (!isSession(session)) {
      throw new Error('Refusing to persist an invalid desktop session.');
    }
    // DPAPI seals the value inside the file. There is no external credential
    // to look up and retire after replacing that file.
    const previousReference = this.#protector.protection === 'windows-dpapi-current-user'
      ? undefined
      : await this.#existingReference();
    const reference = randomUUID();
    const temporary = `${this.#path}.${process.pid}.${randomUUID()}.tmp`;
    let published = false;
    try {
      const protectedPayload = await this.#protector.protect(
        reference,
        JSON.stringify(session),
      );
      if (
        this.#protector.protection === 'windows-dpapi-current-user' &&
        protectedPayload === undefined
      ) {
        throw new Error('Windows DPAPI did not return protected session data.');
      }
      if (
        this.#protector.protection !== 'windows-dpapi-current-user' &&
        protectedPayload !== undefined
      ) {
        throw new Error(
          'External credential providers may not place secrets in metadata.',
        );
      }
      const envelope: ProtectedSessionEnvelope = {
        version: 2,
        protection: this.#protector.protection,
        reference,
        ...(protectedPayload === undefined
          ? {}
          : {protected_payload: protectedPayload}),
      };

      await writeFile(temporary, `${JSON.stringify(envelope, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      try {
        await chmod(temporary, 0o600);
      } catch {
        // Windows DPAPI protects the payload cryptographically; the profile ACL
        // remains an additional metadata boundary where POSIX modes do not exist.
      }
      try {
        await rename(temporary, this.#path);
        published = true;
      } catch (error) {
        throw new Error(
          'Could not atomically replace the protected desktop session metadata.',
          {cause: error},
        );
      }
    } finally {
      // References are immutable: a provider subprocess orphaned by a crash
      // can only write its own unreachable candidate, never the current one.
      const obsolete = published ? previousReference : reference;
      if (obsolete) await this.#protector.delete?.(obsolete).catch(() => undefined);
      if (!published) await unlink(temporary).catch(() => undefined);
    }
  }

  /** A delayed deletion receipt must never sign out a newer login or another server. */
  async clearIfCurrent(expected: Pick<CliSession, 'endpoint' | 'authGeneration'>): Promise<void> {
    await this.#locked(async () => {
      const current = await this.#load(expected.endpoint);
      if (current.endpoint !== expected.endpoint || current.authGeneration !== expected.authGeneration) return;
      await this.#save({endpoint: expected.endpoint, authGeneration: randomUUID()});
    });
  }

  async clear(defaultEndpoint: string): Promise<void> {
    await this.save({endpoint: defaultEndpoint, authGeneration: randomUUID()});
  }

  async #locked<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(dirname(this.#path), {recursive: true});
    const lock = `${this.#path}.lock`;
    const marker = `owner-${process.pid}-${randomUUID()}`;
    const staging = `${lock}-${marker}.tmp`;
    await mkdir(staging, {mode: 0o700});
    const deadline = performance.now() + 10_000;
    let acquired = false;
    try {
      await writeFile(join(staging, marker), '', {mode: 0o600});
      while (!acquired) {
        // Renaming over a live directory can stall the current owner on
        // Windows. Inspection is a hint. Only atomic rename grants ownership.
        if (!(await sessionLockBusy(lock))) {
          try {
            await rename(staging, lock);
            acquired = true;
            break;
          } catch (error) {
            const code = errnoCode(error);
            if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && !lockSharingViolation(code)) throw error;
          }
        }
        if (performance.now() >= deadline) {
          throw new Error('The desktop session is busy in another process. Retry shortly.');
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return await operation();
    } finally {
      const directory = acquired ? lock : staging;
      // Only the contender that removes its unique marker may remove the
      // directory. Never recursively remove a lock another writer may own.
      try {
        await removeLockEntry(() => unlink(join(directory, marker)));
        await removeLockEntry(() => rmdir(directory));
      } catch (error) {
        if (!acquired && errnoCode(error) === 'ENOENT') await removeLockEntry(() => rmdir(staging));
        else if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errnoCode(error) ?? '')) throw error;
      }
    }
  }

  async #existingReference(): Promise<string | undefined> {
    try {
      const value: unknown = JSON.parse(
        await readFile(this.#path, 'utf8'),
      ) as unknown;
      if (
        isEnvelope(value) &&
        value.protection === this.#protector.protection
      ) {
        return value.reference;
      }
    } catch {
      // The normal save path will replace corrupt or legacy metadata only
      // after the provider has accepted the new protected payload.
    }
    return undefined;
  }
}

function lockSharingViolation(code: string | undefined): boolean {
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

// Windows can keep an empty directory busy while another process inspects
// it. Retry only the unique marker or a non-recursive rmdir. The session
// transaction may already have committed and must never run a second time.
async function removeLockEntry(remove: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; ++attempt) {
    try {
      await remove();
      return;
    } catch (error) {
      if (!lockSharingViolation(errnoCode(error)) || attempt >= 3) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

async function sessionLockBusy(lock: string): Promise<boolean> {
  try {
    const entries = await readdir(lock);
    if (entries.length === 0) {
      await rmdir(lock);
      return false;
    }
    if (entries.length !== 1) return true;
    const marker = entries[0];
    const match = marker && /^owner-([1-9][0-9]*)-[0-9a-f-]{36}$/u.exec(marker);
    if (!match) return true;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (errnoCode(error) !== 'ESRCH') return true;
    }
    await unlink(join(lock, marker));
    await rmdir(lock);
    return false;
  } catch (error) {
    // A competing owner can release or replace the directory during any
    // inspection. The acquisition loop owns the deadline and retries.
    const code = errnoCode(error);
    if (code === 'ENOENT') return false;
    if (code === 'ENOTEMPTY' || code === 'EEXIST' || lockSharingViolation(code)) return true;
    throw error;
  }
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
}
