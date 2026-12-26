import assert from 'node:assert/strict';
import {
  createCipheriv,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import test from 'node:test';
import {decryptFrame} from '../frame-crypto.js';

test('application-encrypted RGB is decryptable only by the worker key', () => {
  const worker = generateKeyPairSync('x25519');
  const ephemeral = generateKeyPairSync('x25519');
  const shared = diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: worker.publicKey,
  });
  const salt = randomBytes(16);
  const key = Buffer.from(hkdfSync('sha256', shared, salt, 'lumensight-frame-v2', 32));
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(['home-1', 'camera-1', '7'].join('\0'), 'utf8'));
  const plaintext = Buffer.from('rgb-pixels');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const envelope = {
    home_id: 'home-1',
    camera_id: 'camera-1',
    frame_sequence: 7,
    ephemeral_public_key: ephemeral.publicKey
      .export({type: 'spki', format: 'der'})
      .toString('base64'),
    salt: salt.toString('base64'),
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
  assert.deepEqual(decryptFrame(envelope, worker.privateKey), plaintext);
  const truncatedTag = Buffer.from(envelope.tag, 'base64').subarray(0, 4).toString('base64');
  assert.throws(() => decryptFrame({...envelope, tag: truncatedTag}, worker.privateKey), /invalid size/u);
  assert.throws(() => decryptFrame({...envelope, nonce: 'AA=='}, worker.privateKey), /invalid size/u);
  assert.throws(() => decryptFrame({...envelope, camera_id: 'camera-2'}, worker.privateKey));
  assert.throws(() => decryptFrame({...envelope, frame_sequence: -1}, worker.privateKey), /identity is invalid/u);
  const wrongWorker = generateKeyPairSync('x25519');
  assert.throws(() => decryptFrame(envelope, wrongWorker.privateKey));
});
