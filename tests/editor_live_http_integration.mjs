import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';

const [probe] = process.argv.slice(2);
if (!probe) throw new Error('Expected the editor live transport probe executable.');

const reads = [];
let child;
const server = createServer(async (request, response) => {
  reads.push(`${request.method} ${request.url}`);
  if (request.headers.authorization !== 'Bearer editor-read-fixture') {
    response.writeHead(401).end();
    return;
  }
  if (request.method === 'POST' || request.method === 'PUT') {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const put = request.method === 'PUT';
    assert.equal(request.headers['content-type'], 'application/json');
    assert.equal(request.headers['idempotency-key'], put ? 'same-key' : undefined);
    const expected = put ? {data: 'z'.repeat(1_100_000)} : {renew: true};
    const received = Buffer.concat(chunks).toString('utf8');
    assert.ok(received === JSON.stringify(expected), 'the JSON transfer changed in flight');
  }
  switch (request.url) {
    case '/renew':
      response.writeHead(200).end('ok');
      break;
    case '/save':
      response.writeHead(409).end('conflict');
      break;
    case '/body':
      response.setHeader('etag', '"world"');
      response.write('a\0');
      response.end('bc');
      break;
    case '/metadata':
      response.writeHead(200, {etag: '"writer"', 'content-length': 9999}).end();
      break;
    case '/partial':
      response.writeHead(206, {'content-range': 'bytes 0-3/8'}).end('part');
      break;
    case '/unauthorized':
      response.writeHead(401).end('ignore');
      break;
    case '/redirect':
      response.writeHead(302, {location: '/unexpected'}).end('ignore');
      break;
    case '/unavailable':
      response.writeHead(503).end('ignore');
      break;
    case '/incomplete':
      response.writeHead(200, {'content-length': 19, connection: 'close'}).end('part');
      break;
    case '/timeout':
      break;
    case '/stall':
      // Confirm that a real request is pending before asking the reader to cancel.
      child.stdin.write('x');
      break;
    default:
      response.writeHead(404).end();
  }
});
server.listen(0, '127.0.0.1');
try {
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback port.');
  child = spawn(probe, ['--http-reads', `http://127.0.0.1:${address.port}`],
    {stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true});
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.deepEqual(reads, [
    'GET /body', 'GET /body', 'GET /body', 'HEAD /metadata', 'HEAD /metadata',
    'GET /partial', 'GET /redirect', 'GET /incomplete', 'GET /unauthorized',
    'GET /unavailable', 'POST /renew', 'PUT /save', 'PUT /redirect', 'POST /renew',
    'GET /timeout', 'GET /stall', 'PUT /stall',
  ]);
} finally {
  server.closeAllConnections();
  server.close();
}
