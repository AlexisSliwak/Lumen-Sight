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
  const ephemeral = createPublicKey({
    key: Buffer.from(frame.ephemeral_public_key, 'base64'),
    type: 'spki',
    format: 'der',
  });
  if (ephemeral.asymmetricKeyType !== 'x25519') {
    throw new Error('Frame ephemeral key is not X25519.');
  }
  const shared = diffieHellman({privateKey, publicKey: ephemeral});
  const salt = Buffer.from(frame.salt, 'base64');
  const key = Buffer.from(hkdfSync('sha256', shared, salt, 'lumensight-frame-v2', 32));
  const nonce = Buffer.from(frame.nonce, 'base64');
  const tag = Buffer.from(frame.tag, 'base64');
  const ciphertext = Buffer.from(frame.ciphertext, 'base64');
  const aad = Buffer.from(
    `${frame.home_id}\0${frame.camera_id}\0${frame.frame_sequence}`,
    'utf8',
  );
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
  } finally {
    shared.fill(0);
    salt.fill(0);
    key.fill(0);
    nonce.fill(0);
    tag.fill(0);
    ciphertext.fill(0);
    aad.fill(0);
  }
}
