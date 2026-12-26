import {Buffer} from 'buffer';
import {request, nativeRequest, type Requester} from './api';
import {
  decode,
  encode,
  hash,
  utf8,
  type Credentials,
  type Platform,
} from './platform';
import {endpoint, object, string, Serial} from './validation';
// Pairing and background uploads share this credential owner. Keep endpoint/token
// reads together with local replacement commits; never hold it across network I/O.
const accessChanges = new WeakMap<Credentials, Serial>();
function accessSerial(credentials: Credentials): Serial {
  let serial = accessChanges.get(credentials);
  if (!serial) {
    serial = new Serial();
    accessChanges.set(credentials, serial);
  }
  return serial;
}
export class PairingRequired extends Error {}
export class PairingRejected extends PairingRequired {
  constructor() { super('The controller rejected this pairing. Pair this phone again.'); }
}
const pubKey = 'lumen_mobile_ed25519_public_v1';

export async function readEdgeAccess(
  native: Platform,
  credentials: Credentials,
  home: string,
  coordinator?: string,
): Promise<{origin: string; token: string}> {
  const keys = await edgeKeys(native, home, coordinator);
  return accessSerial(credentials).run(async () => {
    const address = await credentials.read(keys.endpoint);
    const token = await credentials.read(keys.token);
    if (!address || !token) {
      throw new PairingRequired('Pair the local edge first. Ask an Owner for a Pair a phone code.');
    }
    const expires = await credentials.read(keys.expiry);
    if (expires === 'rejected') throw new PairingRejected();
    if (expires && (!Number.isFinite(Date.parse(expires)) || Date.parse(expires) <= Date.now())) {
      throw new PairingRequired('Phone pairing expired. Ask an Owner for a fresh Pair a phone code.');
    }
    return {origin: endpoint(address), token};
  });
}
export async function rejectPairing(
  native: Platform, credentials: Credentials, home: string, token: string,
  onRejected: () => void, coordinator?: string,
): Promise<void> {
  const keys = await edgeKeys(native, home, coordinator);
  await accessSerial(credentials).run(async () => {
    // A rejected grant has no remaining lifetime. Re-pairing replaces this
    // marker along with the token. A late response cannot reject a new grant.
    if (await credentials.read(keys.token) !== token) return;
    onRejected();
    await credentials.write(keys.expiry, 'rejected');
  });
}
export async function edgeKeys(native: Platform, home: string, coordinator?: string) {
  const scope = coordinator ? JSON.stringify([coordinator, home]) : home;
  const key = (await hash(native, utf8(scope))).slice(0, 32);
  return {
    endpoint: `lumen_edge_${key}_endpoint`,
    token: `lumen_edge_${key}_token`,
    expiry: `lumen_edge_${key}_expiry`,
  };
}
export async function forgetPairing(
  native: Platform, credentials: Credentials, home: string, current: () => boolean, coordinator?: string,
): Promise<void> {
  const keys = await edgeKeys(native, home, coordinator);
  await accessSerial(credentials).run(async () => {
    if (!current()) throw new Error('Pairing removal cancelled.');
    // Finish this scoped deletion even if the operator leaves after it starts.
    let failed = 0;
    for (const key of [keys.endpoint, keys.token, keys.expiry]) {
      // Keep the expiry if both credentials survived a storage failure.
      if (failed === 2) break;
      try { await credentials.delete(key); }
      catch { ++failed; }
    }
    if (failed) throw new Error('Pairing removal is incomplete. Unlock this phone and retry.');
  });
}
const url64 = (bytes: Uint8Array) =>
  encode(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
function wire(value: unknown, length: number): Uint8Array {
  const text = string(value);
  if (text.length !== Math.ceil(length * 4 / 3)) throw new Error('Invalid pairing identity.');
  const bytes = Buffer.from(text.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  if (bytes.length !== length || url64(bytes) !== text)
    throw new Error('Invalid pairing identity.');
  return bytes;
}
export async function phoneFingerprint(native: Platform, credentials: Credentials): Promise<string | null> {
  const key = await credentials.read(pubKey);
  if (!key) return null;
  wire(key, 32);
  // Paired phones hashes the canonical base64url text, not the decoded bytes.
  return hash(native, utf8(key));
}
export async function pair(
  native: Platform,
  credentials: Credentials,
  home: string,
  address: string,
  code: string,
  confirm: (fingerprint: string) => Promise<boolean>,
  current: () => boolean,
  fetcher: Requester = nativeRequest,
  coordinator?: string,
): Promise<void> {
  const origin = endpoint(address),
    normalized = code.trim().toUpperCase();
  if (!/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/.test(normalized))
    throw new Error('Enter the one-time pairing code from the desktop app.');
  const privKey = 'lumen_mobile_ed25519_private_seed_v1';
  let priv = await credentials.read(privKey),
    pub = await credentials.read(pubKey);
  // A terminated first-time setup can leave only one credential committed.
  // No claim can have used that incomplete identity, so replace both halves.
  if (priv === null || pub === null) {
    const identity = object(await native.invoke('crypto.generateEd25519'));
    priv = url64(decode(identity.private_key));
    pub = url64(decode(identity.public_key));
    wire(priv, 32);
    wire(pub, 32);
    try {
      await credentials.write(privKey, priv);
      await credentials.write(pubKey, pub);
    } catch (e) {
      await credentials.delete(privKey);
      await credentials.delete(pubKey);
      throw e;
    }
  }
  const seed = wire(priv, 32);
  wire(pub, 32);
  const post = (path: string, body: object) =>
    request(
      origin + '/api/v2/mobile-pairings/' + path,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-lumen-api-version': '2',
        },
        body: JSON.stringify(body),
      },
      fetcher,
    );
  const challenge = await post('challenge', {
    home_id: home,
    pairing_code: normalized,
    device_public_key: pub,
  });
  const pairingId = string(challenge.pairing_id),
    nonce = string(challenge.challenge),
    fingerprint = string(challenge.edge_fingerprint),
    expiry = Date.parse(string(challenge.expires_at));
  wire(nonce, 32);
  if (
    !Number.isFinite(expiry) ||
    expiry <= Date.now() ||
    (await hash(native, wire(challenge.edge_public_key, 32))) !== fingerprint
  )
    throw new Error('Invalid or expired pairing challenge.');
  if (
    !current() ||
    !(await confirm(fingerprint)) ||
    !current() ||
    expiry <= Date.now()
  )
    throw new Error('Pairing cancelled or expired.');
  const signature = decode(
    await native.invoke('crypto.signEd25519', {
      private_key: encode(seed),
      input: encode(
        utf8(`lumensight-mobile-pair-v2\0${pairingId}\0${home}\0${nonce}`),
      ),
    }),
  );
  if (signature.length !== 64) throw new Error('Invalid signature.');
  if (!current() || expiry <= Date.now())
    throw new Error('Pairing cancelled or expired.');
  const claim = await post('claim', {
    pairing_id: pairingId,
    home_id: home,
    device_public_key: pub,
    signature: url64(signature),
  });
  if (
    endpoint(string(claim.endpoint)) !== origin ||
    claim.edge_fingerprint !== fingerprint ||
    !current()
  )
    throw new Error('Pairing identity or selected property changed.');
  const expires = claim.expires_at === undefined ? undefined : string(claim.expires_at);
  if (expires && (!Number.isFinite(Date.parse(expires)) || Date.parse(expires) <= Date.now()))
    throw new Error('Invalid or expired phone session. Request a new pairing code.');
  const token = string(claim.access_token),
    keys = await edgeKeys(native, home, coordinator);
  await accessSerial(credentials).run(async () => {
    if (!current()) throw new Error('Pairing cancelled.');
    try {
      await credentials.delete(keys.endpoint);
      await credentials.write(keys.token, token);
      if (expires) await credentials.write(keys.expiry, expires);
      else await credentials.delete(keys.expiry);
      if (!current()) throw new Error('Pairing cancelled.');
      await credentials.write(keys.endpoint, origin);
      if (!current()) throw new Error('Pairing cancelled.');
    } catch (e) {
      await credentials.delete(keys.endpoint);
      await credentials.delete(keys.token);
      await credentials.delete(keys.expiry);
      throw e;
    }
  });
}
