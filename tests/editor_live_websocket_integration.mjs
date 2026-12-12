import {openQuietStream} from './editor_live_websocket_fixture.mjs';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';

const [probeExecutable] = process.argv.slice(2);
if (!probeExecutable) {
  throw new Error('Expected the editor live transport probe executable.');
}

const homeId = 'native-protobuf-home';
const token = 'native-protobuf-probe-token';
const subprotocol = 'lumen.v2.protobuf';

let authenticatedUpgrade = false;
let stalledUpgrade;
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
  if (request.url === '/stall') {
    stalledUpgrade = socket;
    return;
  }
  openQuietStream(socket, key, homeId, 0);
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
  const cancelledCode = await new Promise((resolve, reject) => {
    const child = spawn(probeExecutable,
      [`ws://127.0.0.1:${address.port}/stall`, token, '--cancel-connect'],
      {stdio: 'inherit', windowsHide: true});
    child.once('error', reject);
    child.once('exit', resolve);
  });
  if (cancelledCode !== 0 || !stalledUpgrade) {
    throw new Error('Native WebSocket upgrade cancellation failed.');
  }
  console.log('authenticated binary WebSocket integration passed');
} finally {
  stalledUpgrade?.destroy();
  await new Promise((resolve) => server.close(resolve));
}
