const alphabet = new Uint8Array(128);
for (const symbol of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/') {
  alphabet[symbol.charCodeAt(0)] = 1;
}

/**
 * Standard-alphabet Base64 in complete, padded groups. Buffer.from() ignores
 * unknown characters, so uploads need this check before decoding.
 */
export function isPaddedBase64(value: string): boolean {
  const {length} = value;
  if (length % 4 !== 0) return false;
  let end = length;
  if (length > 0 && value.charCodeAt(length - 1) === 61) {
    end -= value.charCodeAt(length - 2) === 61 ? 2 : 1;
  }
  for (let index = 0; index < end; index += 1) {
    // Characters outside ASCII read past the table and are rejected.
    if (alphabet[value.charCodeAt(index)] !== 1) return false;
  }
  return true;
}
