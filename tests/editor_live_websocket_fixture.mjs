import {createHash} from 'node:crypto';

function varint(value) {
  const bytes = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
    if (remaining !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0);
  return Buffer.from(bytes);
}

function lengthDelimited(field, payload) {
  return Buffer.concat([
    varint((field << 3) | 2),
    varint(payload.length),
    payload,
  ]);
}

function readyEnvelope(home, sequence) {
  const encodedHome = Buffer.from(home, 'utf8');
  const fields = Buffer.concat([lengthDelimited(1, encodedHome), varint(2 << 3), varint(sequence)]);
  return Buffer.concat([
    fields,
    lengthDelimited(12, fields),
  ]);
}

function binaryFrame(payload) {
  if (payload.length >= 126) {
    throw new Error('Probe payload unexpectedly exceeded a short frame.');
  }
  return Buffer.concat([Buffer.from([0x82, payload.length]), payload]);
}

export function openQuietStream(socket, key, homeId, sequence) {
  const accept = createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      `Sec-WebSocket-Protocol: lumen.v2.protobuf`,
      '',
      '',
    ].join('\r\n'),
  );
  socket.write(binaryFrame(readyEnvelope(homeId, sequence)));
}
