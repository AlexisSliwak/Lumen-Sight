// The native lock tests load this module directly before the service build.
import {acquireDirectory} from './directory-lock.ts';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {
  appendFile,
  chmod,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {existsSync} from 'node:fs';
import type {AuthTokens} from '../../shared/contracts.js';

export interface LocalPauseGrant {
  readonly login: string;
  readonly coordinator: string;
  readonly homeId: string;
  readonly householdId: string;
  readonly edgeId: string;
  readonly name: string;
  readonly eventSequence: number;
}

export interface LocalEdgeSessionBinding {
  readonly endpoint: string;
  readonly token: string;
  readonly generation?: string;
  // Absent on older bindings. An explicit denial requires a fresh bind.
  readonly pause?: LocalPauseGrant | null;
}

export interface CliSession {
  readonly endpoint: string;
  readonly authGeneration?: string;
  readonly pendingHomeCreations?: Readonly<Record<string, string>>;
  readonly pendingMutations?: Readonly<Record<string, string>>;
  // Older builds validate the exact digest length of pendingMutations.
  readonly pendingCountReviews?: Readonly<Record<string, string>>;
  readonly tokens?: AuthTokens;
  readonly selectedHomeId?: string;
  readonly localEdges?: Readonly<Record<string, LocalEdgeSessionBinding>>;
  // Only an outstanding bind with this generation can publish a new grant.
  readonly pendingBindings?: Readonly<Record<string, string>>;
}

export interface SessionUpdateOptions {
  readonly resetCorruptMetadata?: boolean;
  readonly denyOnStorageFailure?: readonly string[];
}

function deniedGeneration(generation: string) {
  return createHash('sha256').update(generation).digest('hex');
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

export class UnreadableSessionError extends Error {}
// Only malformed local metadata is recoverable by an explicit logout.
class CorruptSessionMetadataError extends UnreadableSessionError {}

const MAX_PROVIDER_OUTPUT = 8 * 1024 * 1024;
// Native lock verification imports this file directly with Node's type
// stripping, so helper discovery must work before the JS build exists.
function nativeSessionHelper(name: 'lumen_session_dpapi.exe' | 'lumen_session_keychain'): string {
  const top = resolve(import.meta.dirname, '../..');
  const root = basename(top) === 'dist' ? dirname(top) : top;
  const native = process.env.LUMEN_NATIVE_ROOT;
  const locations = native ? [resolve(native)] : basename(root) === 'app'
    ? [join(dirname(root), 'native'), ...(process.platform === 'darwin' ? [join(root, '../../MacOS')] : [])]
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

function validPendingRequests(pending: unknown, scoped = false): boolean {
  const pattern = scoped ? /^[a-f0-9]{128}$/u : /^[a-f0-9]{64}$/u;
  return pending === undefined || (pending !== null && typeof pending === 'object' &&
    !Array.isArray(pending) && Object.keys(pending).length <= 32 &&
    Object.entries(pending).every(([digest, id]) =>
      pattern.test(digest) && typeof id === 'string' && /^[a-f0-9-]{36}$/u.test(id)));
}

function validBinding(homeId: string, value: unknown): value is LocalEdgeSessionBinding {
  if (!homeId || !value || typeof value !== 'object' ||
      !('endpoint' in value) || typeof value.endpoint !== 'string' || !value.endpoint ||
      !('token' in value) || typeof value.token !== 'string' || !value.token ||
      ('generation' in value && (typeof value.generation !== 'string' || !value.generation))) return false;
  if (!('pause' in value) || value.pause === null) return true;
  const grant = value.pause;
  return 'generation' in value && !!grant && typeof grant === 'object' &&
    'login' in grant && typeof grant.login === 'string' && !!grant.login &&
    'coordinator' in grant && typeof grant.coordinator === 'string' && !!grant.coordinator &&
    'homeId' in grant && grant.homeId === homeId &&
    'householdId' in grant && typeof grant.householdId === 'string' && !!grant.householdId &&
    'name' in grant && typeof grant.name === 'string' && !!grant.name.trim() &&
    'edgeId' in grant && typeof grant.edgeId === 'string' && !!grant.edgeId.trim() &&
    'eventSequence' in grant && typeof grant.eventSequence === 'number' &&
    Number.isSafeInteger(grant.eventSequence) && grant.eventSequence >= 0;
}

function isSession(value: unknown): value is CliSession {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const localEdges = record.localEdges;
  const pending = record.pendingBindings;
  return (
    typeof record.endpoint === 'string' &&
    validPendingRequests(record.pendingHomeCreations) && validPendingRequests(record.pendingMutations) &&
    validPendingRequests(record.pendingCountReviews, true) &&
    (record.authGeneration === undefined || typeof record.authGeneration === 'string') &&
    (pending === undefined || (pending !== null && typeof pending === 'object' && !Array.isArray(pending) &&
      Object.entries(pending).every(([homeId, id]) => !!homeId && typeof id === 'string' && /^[a-f0-9-]{36}$/u.test(id)))) &&
    (record.tokens === undefined || isTokens(record.tokens)) &&
    (record.selectedHomeId === undefined ||
      typeof record.selectedHomeId === 'string') &&
    (localEdges === undefined ||
      (typeof localEdges === 'object' &&
        localEdges !== null &&
        !Array.isArray(localEdges) &&
        Object.entries(localEdges).every(([id, binding]) => validBinding(id, binding))))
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
    options: SessionUpdateOptions = {},
  ): Promise<CliSession> {
    return this.#locked(async () => {
      let current: CliSession;
      try {
        current = await this.#load(defaultEndpoint);
      } catch (error) {
        if (!options.resetCorruptMetadata || !(error instanceof CorruptSessionMetadataError)) {
          await this.#recordDenials(options.denyOnStorageFailure);
          throw error;
        }
        current = {endpoint: defaultEndpoint};
      }
      const session = update(current);
      try {
        await this.#save(session);
      } catch (error) {
        await this.#recordDenials(options.denyOnStorageFailure);
        throw error;
      }
      return session;
    });
  }

  // A locked credential provider can still allow reads of the previous
  // session. Preserve only digests of invalidated random generations until
  // the next successful protected write, independent of native token refresh.
  async #recordDenials(generations: readonly string[] | undefined) {
    if (!generations?.length) return;
    const existing = await this.#readDenials();
    const retired = generations.map(deniedGeneration).filter(id => !existing?.has(id));
    if (retired.length) await appendFile(this.#path + '.pause-denials', retired.join('\n') + '\n', {mode: 0o600});
  }

  async #readDenials() {
    try {
      const text = await readFile(this.#path + '.pause-denials', 'utf8');
      return new Set(text.trim().split('\n'));
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
      throw new UnreadableSessionError('Cannot verify local access. Check the desktop session folder.', {cause: error});
    }
  }

  async #applyDenials(session: CliSession): Promise<CliSession> {
    if (!session.localEdges && !session.pendingBindings) return session;
    const retired = await this.#readDenials();
    if (!retired) return session;
    const incomplete = [...retired].some(digest => !/^[a-f0-9]{64}$/u.test(digest));
    const blocked = (id: string) => incomplete || retired.has(deniedGeneration(id));
    const localEdges = {...session.localEdges};
    for (const [homeId, binding] of Object.entries(localEdges)) {
      if (binding.generation && blocked(binding.generation)) localEdges[homeId] = {...binding, pause: null};
    }
    const pendingBindings = {...session.pendingBindings};
    for (const [homeId, id] of Object.entries(pendingBindings)) {
      if (blocked(id)) delete pendingBindings[homeId];
    }
    return {...session, localEdges, pendingBindings};
  }

  async resetUnreadable(defaultEndpoint: string): Promise<void> {
    await this.#locked(async () => {
      try {
        await this.#load(defaultEndpoint);
      } catch (error) {
        if (!(error instanceof UnreadableSessionError)) throw error;
        // A locked provider can look like a missing item. Prove we can
        // store and read a new value before replacing the old reference.
        await this.verifyProtection();
        await this.#save({endpoint: defaultEndpoint, authGeneration: randomUUID()});
        return;
      }
      throw new Error('The session is readable again. Reopen Account before signing out.');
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
      let plaintext: string;
      try {
        plaintext = await this.#protector.unprotect(decoded.reference, decoded.protected_payload);
      } catch (cause) {
        throw new UnreadableSessionError(providerError(this.#protector.protection, cause).message, {cause});
      }
      let session: unknown;
      try {
        session = JSON.parse(plaintext) as unknown;
      } catch (error) {
        throw new UnreadableSessionError(
          'The operating-system credential provider returned a corrupt desktop session.',
          {cause: error},
        );
      }
      if (!isSession(session)) {
        throw new UnreadableSessionError(
          'The operating-system credential provider returned an invalid desktop session.',
        );
      }
      return this.#applyDenials(session);
    }

    if (isSession(decoded)) {
      // One-time migration: provider success is required before the atomic
      // envelope replaces the legacy plaintext file.
      // Legacy plaintext has never established offline Owner authority.
      const migrated = decoded.localEdges ? {...decoded, localEdges: Object.fromEntries(
        Object.entries(decoded.localEdges).map(([id, {endpoint, token}]) => [id, {endpoint, token}]))} : decoded;
      await this.#save(migrated);
      return migrated;
    }
    throw new CorruptSessionMetadataError(
      'The desktop session is invalid; sign out and sign in again.',
    );
  }

  async save(session: CliSession): Promise<void> {
    await this.#locked(async () => this.#save(await this.#applyDenials(session)));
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
      else if (existsSync(this.#path + '.pause-denials')) await unlink(this.#path + '.pause-denials').catch(() => undefined);
    }
  }

  /** A delayed deletion receipt must never sign out a newer login or another server. */
  async clearIfCurrent(expected: Pick<CliSession, 'endpoint' | 'authGeneration'>,
    retired?: readonly string[]): Promise<void> {
    await this.#locked(async () => {
      try {
        const current = await this.#load(expected.endpoint);
        if (current.endpoint !== expected.endpoint || current.authGeneration !== expected.authGeneration) return;
        await this.#save({endpoint: expected.endpoint, authGeneration: randomUUID()});
      } catch (error) {
        await this.#recordDenials(retired);
        throw error;
      }
    });
  }

  async clear(defaultEndpoint: string): Promise<void> {
    await this.save({endpoint: defaultEndpoint, authGeneration: randomUUID()});
  }

  async #locked<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(dirname(this.#path), {recursive: true});
    const release = await acquireDirectory(this.#path + '.lock', 10_000,
      'The desktop session is busy in another process. Retry shortly.');
    try { return await operation(); }
    finally { await release(); }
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
