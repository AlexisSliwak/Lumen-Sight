import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';

const [probeExecutable] = process.argv.slice(2);
if (!probeExecutable) {
  throw new Error('Expected the editor live transport probe executable.');
}

const homeId = 'native-protobuf-home';
const token = 'native-protobuf-probe-token';
const subprotocol = 'lumen.v2.protobuf';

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

function readyEnvelope(home) {
  const encodedHome = Buffer.from(home, 'utf8');
  const ready = lengthDelimited(1, encodedHome);
  return Buffer.concat([
    lengthDelimited(1, encodedHome),
    lengthDelimited(12, ready),
  ]);
}

function binaryFrame(payload) {
  if (payload.length >= 126) {
    throw new Error('Probe payload unexpectedly exceeded a short frame.');
  }
  return Buffer.concat([Buffer.from([0x82, payload.length]), payload]);
}

let authenticatedUpgrade = false;
const server = createServer();
server.on('upgrade', (request, socket) => {
  const key = request.headers['sec-websocket-key'];
  if (
    request.headers.authorization !== `Bearer ${token}` ||
    request.headers['sec-websocket-protocol'] !== subprotocol ||
    typeof key !== 'string'
  ) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    return;
  }
  authenticatedUpgrade = true;
  const accept = createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      `Sec-WebSocket-Protocol: ${subprotocol}`,
      '',
      '',
    ].join('\r\n'),
  );
  socket.write(binaryFrame(readyEnvelope(homeId)));
  setTimeout(() => socket.destroy(), 250);
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});

try {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Probe server did not expose a TCP address.');
  }
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(
      probeExecutable,
      [`ws://127.0.0.1:${address.port}/events`, token, homeId],
      {stdio: 'inherit'},
    );
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (signal) reject(new Error(`Probe exited with signal ${signal}.`));
      else resolve(code);
    });
  });
  if (exitCode !== 0) {
    throw new Error(`Native editor WebSocket probe exited ${exitCode}.`);
  }
  if (!authenticatedUpgrade) {
    throw new Error('Native editor did not send the protected auth header.');
  }
  console.log('authenticated binary WebSocket integration passed');
} finally {
  await new Promise((resolve) => server.close(resolve));
}
