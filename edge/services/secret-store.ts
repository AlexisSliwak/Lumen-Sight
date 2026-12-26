import {createCipheriv, createDecipheriv, randomBytes, randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, openSync, readFileSync} from 'node:fs';
import {mkdir, open, rename, rm} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

interface SecretEnvelope {
  readonly nonce: string;
  readonly ciphertext: string;
  readonly tag: string;
}

// Keep credential reads bounded, including when the local file is damaged.
const maxEnvelopeBytes = 1024 * 1024;
const readFlags = constants.O_RDONLY | constants.O_NONBLOCK;

function checkEnvelopeSize(size: number): void {
  if (size > maxEnvelopeBytes) throw new Error('Local credential exceeds the storage limit.');
}

function decodeKey(value: string): Buffer {
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) {
    throw new Error('LUMEN_EDGE_SECRET_KEY must be a base64-encoded 32-byte key.');
  }
  return key;
}

export class SecretStore {
  readonly #directory: string;
  readonly #key: Buffer;

  constructor(directory: string, encodedKey: string) {
    this.#directory = resolve(directory);
    this.#key = decodeKey(encodedKey);
  }

  async set(reference: string, plaintext: string): Promise<void> {
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(reference)) {
      throw new Error('Secret references may contain only letters, digits, dot, underscore, and dash.');
    }
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const envelope: SecretEnvelope = {
      nonce: nonce.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
    };
    const encoded = JSON.stringify(envelope);
    checkEnvelopeSize(Buffer.byteLength(encoded));
    const path = this.#path(reference);
    await mkdir(this.#directory, {recursive: true, mode: 0o700});
    const temporary = `${path}.tmp-${randomUUID()}`;
    try {
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(encoded);
        await file.sync();
      } finally {
        await file.close();
      }
      // Publish only a complete encrypted envelope; a failed rotation preserves
      // the prior credential, including when another reader is starting up.
      for (let attempt = 0; ; attempt += 1) {
        try {
          await rename(temporary, path);
          break;
        } catch (error) {
          // Windows may briefly deny replacing a file opened by a reader.
          // Keep the old file intact and retry only these transient locks.
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform !== 'win32' || attempt >= 10 ||
              !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error;
          await delay(10 * (attempt + 1));
        }
      }
    } finally {
      await rm(temporary, {force: true});
    }
  }

  async get(reference: string): Promise<string> {
    const file = await open(this.#path(reference), readFlags);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error('Invalid local credential file.');
      checkEnvelopeSize(info.size);
      return this.#decrypt(await file.readFile('utf8'));
    } finally {
      await file.close();
    }
  }

  /** Only for the synchronous catalog check at readiness or activation, never a frame read. */
  readForActivation(reference: string): string {
    const file = openSync(this.#path(reference), readFlags);
    try {
      const info = fstatSync(file);
      if (!info.isFile()) throw new Error('Invalid local credential file.');
      checkEnvelopeSize(info.size);
      return this.#decrypt(readFileSync(file, 'utf8'));
    } finally {
      closeSync(file);
    }
  }

  #path(reference: string): string {
    const path = resolve(this.#directory, `${reference}.secret`);
    if (dirname(path) !== this.#directory) {
      throw new Error('Secret path escaped the configured directory.');
    }
    return path;
  }

  #decrypt(data: string): string {
    const envelope: unknown = JSON.parse(data);
    if (!envelope || typeof envelope !== 'object' ||
        !('nonce' in envelope) || typeof envelope.nonce !== 'string' ||
        !('ciphertext' in envelope) || typeof envelope.ciphertext !== 'string' ||
        !('tag' in envelope) || typeof envelope.tag !== 'string') {
      throw new Error('Invalid local secret envelope.');
    }
    const nonce = Buffer.from(envelope.nonce, 'base64');
    if (nonce.length !== 12) throw new Error('Invalid local secret envelope.');
    const decipher = createDecipheriv('aes-256-gcm', this.#key, nonce, {authTagLength: 16});
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  }

  async remove(reference: string): Promise<void> {
    if (!/^[a-zA-Z0-9._-]{1,128}$/u.test(reference)) {
      throw new Error('Secret reference is invalid.');
    }
    await rm(this.#path(reference), {force: true});
  }
}
