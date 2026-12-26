import {
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  type KeyObject,
} from 'node:crypto';

export interface EncryptedFrameEnvelope {
  readonly home_id: string;
  readonly camera_id: string;
  readonly frame_sequence: number;
  readonly ephemeral_public_key: string;
  readonly salt: string;
  readonly nonce: string;
  readonly tag: string;
  readonly ciphertext: string;
}

export function decryptFrame(
  frame: EncryptedFrameEnvelope,
  privateKey: KeyObject,
): Buffer {
  if (
    typeof frame.home_id !== 'string' || !frame.home_id || frame.home_id.includes('\0') ||
    typeof frame.camera_id !== 'string' || !frame.camera_id || frame.camera_id.includes('\0') ||
    !Number.isSafeInteger(frame.frame_sequence) || frame.frame_sequence < 0
  ) {
    throw new Error('Encrypted frame identity is invalid.');
  }
  const ephemeral = createPublicKey({
    key: Buffer.from(frame.ephemeral_public_key, 'base64'),
    type: 'spki',
    format: 'der',
  });
  if (ephemeral.asymmetricKeyType !== 'x25519') {
    throw new Error('Frame ephemeral key is not X25519.');
  }
  const salt = Buffer.from(frame.salt, 'base64');
  const nonce = Buffer.from(frame.nonce, 'base64');
  const tag = Buffer.from(frame.tag, 'base64');
  if (salt.length !== 16 || nonce.length !== 12 || tag.length !== 16) {
    throw new Error('Encrypted frame salt, nonce, or authentication tag has an invalid size.');
  }
  const ciphertext = Buffer.from(frame.ciphertext, 'base64');
  const aad = Buffer.from(
    `${frame.home_id}\0${frame.camera_id}\0${frame.frame_sequence}`,
    'utf8',
  );
  const shared = diffieHellman({privateKey, publicKey: ephemeral});
  let key: Buffer | undefined;
  let plaintext: Buffer | undefined;
  try {
    key = Buffer.from(hkdfSync('sha256', shared, salt, 'lumensight-frame-v2', 32));
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, {authTagLength: 16});
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    plaintext = decipher.update(ciphertext);
    // AES-GCM emits the full plaintext in update, but it is usable only after final authenticates it.
    decipher.final();
    const authenticated = plaintext;
    plaintext = undefined; // The request handler now owns and wipes these bytes.
    return authenticated;
  } finally {
    shared.fill(0);
    salt.fill(0);
    key?.fill(0);
    plaintext?.fill(0);
    nonce.fill(0);
    tag.fill(0);
    ciphertext.fill(0);
    aad.fill(0);
  }
}
