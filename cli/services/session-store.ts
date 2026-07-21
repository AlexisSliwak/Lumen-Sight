import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  rename,
  writeFile,
} from 'node:fs/promises';
import {dirname} from 'node:path';
import type {AuthTokens} from '../../shared/contracts.js';

export interface LocalEdgeSessionBinding {
  readonly endpoint: string;
  readonly token: string;
}

export interface CliSession {
  readonly endpoint: string;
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
}

interface ProtectedSessionEnvelope {
  readonly version: 2;
  readonly protection: SessionProtection;
  readonly reference: string;
  readonly protected_payload?: string;
}

const MAX_PROVIDER_OUTPUT = 8 * 1024 * 1024;
const MACOS_KEYCHAIN_SERVICE = 'io.lumensight.lumen.cli-session';
const POWERSHELL_PROTECT = [
  'Add-Type -AssemblyName System.Security',
  "$ErrorActionPreference='Stop'",
  '$plain=[Console]::In.ReadToEnd()',
  '$bytes=[Text.Encoding]::UTF8.GetBytes($plain)',
  '$sealed=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($sealed))',
].join(';');
const POWERSHELL_UNPROTECT = [
  'Add-Type -AssemblyName System.Security',
  "$ErrorActionPreference='Stop'",
  '$encoded=[Console]::In.ReadToEnd()',
  '$sealed=[Convert]::FromBase64String($encoded)',
  '$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($sealed,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))',
].join(';');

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

function isSession(value: unknown): value is CliSession {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const localEdges = record.localEdges;
  return (
    typeof record.endpoint === 'string' &&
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
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(executable, [...arguments_], {
      windowsHide: true,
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
      resolve(Buffer.concat(stdout).toString('utf8'));
    });
    child.stdin.on('error', () => {
      fail('The session could not be piped to the credential provider.');
    });
    child.stdin.end(input, 'utf8');
  });
}

function providerError(protection: SessionProtection, cause: unknown): Error {
  const detail =
    protection === 'windows-dpapi-current-user'
      ? 'Windows DPAPI CurrentUser is unavailable. Sign in to an interactive Windows profile and retry.'
      : protection === 'macos-keychain'
        ? 'macOS Keychain is unavailable or locked. Unlock the login keychain and retry.'
        : 'Secret Service is unavailable. Install secret-tool/libsecret and unlock a desktop keyring, then retry.';
  return new Error(`Secure CLI session storage failed. ${detail}`, {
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
        `No secure CLI session provider is available for ${platform}.`,
      );
    }
  }

  async protect(
    reference: string,
    plaintext: string,
  ): Promise<string | undefined> {
    try {
      if (this.protection === 'windows-dpapi-current-user') {
        const sealed = (
          await secretCommand(
            'powershell.exe',
            [
              '-NoLogo',
              '-NoProfile',
              '-NonInteractive',
              '-ExecutionPolicy',
              'Bypass',
              '-Command',
              POWERSHELL_PROTECT,
            ],
            plaintext,
          )
        ).trim();
        if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(sealed)) {
          throw new Error('DPAPI returned an invalid protected payload.');
        }
        return sealed;
      }
      if (this.protection === 'macos-keychain') {
        // With -w and no argv value, security prompts for the secret twice.
        // Both copies travel through the child's stdin pipe.
        await secretCommand(
          '/usr/bin/security',
          [
            'add-generic-password',
            '-U',
            '-a',
            reference,
            '-s',
            MACOS_KEYCHAIN_SERVICE,
            '-w',
          ],
          `${plaintext}\n${plaintext}\n`,
        );
        return undefined;
      }
      await secretCommand(
        'secret-tool',
        [
          'store',
          '--label=LumenSight CLI session',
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
        return await secretCommand(
          'powershell.exe',
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            POWERSHELL_UNPROTECT,
          ],
          protectedPayload,
        );
      }
      if (protectedPayload !== undefined) {
        throw new Error('External secret references may not embed a payload.');
      }
      if (this.protection === 'macos-keychain') {
        return (
          await secretCommand(
            '/usr/bin/security',
            [
              'find-generic-password',
              '-a',
              reference,
              '-s',
              MACOS_KEYCHAIN_SERVICE,
              '-w',
            ],
            '',
          )
        ).trimEnd();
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
}

export function createPlatformSessionProtector(): SessionProtector {
  return new PlatformSessionProtector();
}

export class SessionStore {
  readonly #path: string;
  readonly #protector: SessionProtector;
  #reference?: string;

  constructor(
    path: string,
    protector: SessionProtector = createPlatformSessionProtector(),
  ) {
    this.#path = path;
    this.#protector = protector;
  }

  async load(defaultEndpoint: string): Promise<CliSession> {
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
      throw new Error('The protected CLI session could not be read.', {
        cause: error,
      });
    }

    let decoded: unknown;
    try {
      decoded = JSON.parse(text) as unknown;
    } catch (error) {
      throw new Error(
        'The protected CLI session metadata is corrupt; run lumen logout and login again.',
        {cause: error},
      );
    }

    if (isEnvelope(decoded)) {
      if (decoded.protection !== this.#protector.protection) {
        throw new Error(
          `This CLI session is protected by ${decoded.protection}, but this platform requires ${this.#protector.protection}. Sign in again on this device.`,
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
          'The operating-system credential provider returned a corrupt CLI session.',
          {cause: error},
        );
      }
      if (!isSession(session)) {
        throw new Error(
          'The operating-system credential provider returned an invalid CLI session.',
        );
      }
      this.#reference = decoded.reference;
      return session;
    }

    if (isSession(decoded)) {
      // One-time migration: provider success is required before the atomic
      // envelope replaces the legacy plaintext file.
      await this.save(decoded);
      return decoded;
    }
    throw new Error(
      'The CLI session is invalid; run lumen logout and login again.',
    );
  }

  async save(session: CliSession): Promise<void> {
    if (!isSession(session)) {
      throw new Error('Refusing to persist an invalid CLI session.');
    }
    const reference = this.#reference ?? (await this.#existingReference()) ??
      randomUUID();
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

    await mkdir(dirname(this.#path), {recursive: true});
    const temporary = `${this.#path}.${process.pid}.${randomUUID()}.tmp`;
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
    } catch (error) {
      throw new Error(
        'Could not atomically replace the protected CLI session metadata.',
        {cause: error},
      );
    }
    this.#reference = reference;
  }

  async clear(defaultEndpoint: string): Promise<void> {
    await this.save({endpoint: defaultEndpoint});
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
