import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {chooseInferenceProfile} from '../runtime.js';
import {CameraAuthenticationError} from '../services/camera-errors.js';
import {
  onvifResponseFailure,
  parseProbeMatches,
  parseProfiles,
  OnvifClient,
} from '../services/onvif.js';

test('ONVIF bounds stalled and oversized bodies and honors cancellation', async () => {
  let mode = 'stall';
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(200);
    if (mode === 'large') {
      response.end('x'.repeat(4 * 1024 * 1024 + 1));
    } else if (mode === 'healthy') {
      response.end('<XAddr>http://camera/media</XAddr>');
    } else {
      response.write('<Envelope>');
      const timer = setInterval(() => response.write(' '), 10);
      response.once('close', () => clearInterval(timer));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const credentials = {username: 'user', password: 'secret'};
  const client = new OnvifClient(endpoint, credentials);
  try {
    // Only the stalled request should race a short deadline. The size test
    // needs to receive the entire oversized body even on a busy runner.
    const impatient = new OnvifClient(endpoint, credentials, {requestTimeoutMilliseconds: 200});
    await assert.rejects(impatient.mediaEndpoints(), /ONVIF request timed out/);
    mode = 'large';
    await assert.rejects(client.mediaEndpoints(), /accepted size/);
    const controller = new AbortController();
    controller.abort();
    const previous = requests;
    await assert.rejects(client.mediaEndpoints(controller.signal));
    assert.equal(requests, previous);
    mode = 'stall';
    const interrupted = new AbortController();
    const cancellation = setTimeout(() => interrupted.abort(new Error('Capture stopped')), 30);
    try {
      await assert.rejects(client.mediaEndpoints(interrupted.signal));
      assert.equal(interrupted.signal.aborted, true);
    } finally {
      clearTimeout(cancellation);
    }
    mode = 'healthy';
    assert.deepEqual(await client.mediaEndpoints(), ['http://camera/media']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('ONVIF profile fallback remains available after a Profile T fault', async (context) => {
  const actions: string[] = [];
  context.mock.method(globalThis, 'fetch', async (_url: unknown, options?: RequestInit) => {
    const body = String(options?.body);
    if (body.includes('GetCapabilities')) return new Response('<XAddr>http://camera/media</XAddr>');
    if (body.includes('tr2:GetProfiles')) {
      actions.push('T');
      return new Response('<Fault><Text>Unsupported</Text></Fault>');
    }
    actions.push('S');
    return new Response('<Profiles token="legacy"><Name>Legacy</Name></Profiles>');
  });
  const client = new OnvifClient('http://camera/device', {username: 'user', password: 'secret'});
  assert.equal((await client.profiles())[0]?.profile, 'S');
  assert.deepEqual(actions, ['T', 'S']);
});

function fixture(name: string): string {
  return readFileSync(
    new URL(`../../tests/fixtures/${name}`, import.meta.url),
    'utf8',
  );
}

test('ONVIF discovery merges endpoint, addresses, and scopes', () => {
  const xml = fixture('onvif-probe-match.xml');
  assert.deepEqual(parseProbeMatches(xml), [{
    endpointReference: 'urn:uuid:synthetic-camera-1',
    xaddrs: [
      'http://192.0.2.10/onvif/device_service',
    ],
    scopes: [
      'onvif://www.onvif.org/Profile/Streaming',
      'onvif://www.onvif.org/name/Synthetic_Patio',
    ],
  }]);
});

test('recorded ONVIF authentication faults and malformed responses are classified safely', () => {
  const authenticationFailure = onvifResponseFailure(
    401,
    fixture('onvif-auth-failure.xml'),
  );
  assert.ok(authenticationFailure instanceof CameraAuthenticationError);
  assert.equal(
    authenticationFailure.message.includes('synthetic credentials'),
    false,
  );
  const malformed = fixture('onvif-malformed-response.xml');
  assert.deepEqual(parseProbeMatches(malformed), []);
  assert.deepEqual(parseProfiles(malformed, 'T'), []);
});

test('Profile T is selected before Profile S and lowest resolution wins', () => {
  const profiles = [
    ...parseProfiles(`
      <trt:Profiles token="legacy-main"><tt:Name>Main</tt:Name>
        <tt:VideoEncoderConfiguration><tt:Encoding>H264</tt:Encoding>
          <tt:Resolution><tt:Width>1920</tt:Width><tt:Height>1080</tt:Height></tt:Resolution>
        </tt:VideoEncoderConfiguration>
      </trt:Profiles>`, 'S'),
    ...parseProfiles(`
      <tr2:Profiles token="profile-t-main"><tt:Name>Profile T Main</tt:Name>
        <tt:VideoEncoderConfiguration><tt:Encoding>H265</tt:Encoding>
          <tt:Resolution><tt:Width>1920</tt:Width><tt:Height>1080</tt:Height></tt:Resolution>
        </tt:VideoEncoderConfiguration>
      </tr2:Profiles>
      <tr2:Profiles token="profile-t-low"><tt:Name>Profile T Low</tt:Name>
        <tt:VideoEncoderConfiguration><tt:Encoding>H264</tt:Encoding>
          <tt:Resolution><tt:Width>640</tt:Width><tt:Height>360</tt:Height></tt:Resolution>
        </tt:VideoEncoderConfiguration>
      </tr2:Profiles>`, 'T'),
  ];
  assert.equal(chooseInferenceProfile(profiles)?.token, 'profile-t-low');
});

test('Profile S and T stream URI requests use their respective ONVIF schemas', async (t) => {
  const {OnvifClient} = await import('../services/onvif.js');
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options?: RequestInit) => {
    bodies.push(String(options?.body));
    return new Response('<Uri>rtsp://192.0.2.10/live</Uri>', {status: 200});
  });
  const client = new OnvifClient('http://192.0.2.10/onvif/device', {username: 'user', password: 'password'});
  assert.equal(await client.streamUri('http://192.0.2.10/onvif/media', 'profile&one', 'S'), 'rtsp://192.0.2.10/live');
  assert.equal(await client.streamUri('http://192.0.2.10/onvif/media2', 'profile&two', 'T'), 'rtsp://192.0.2.10/live');
  assert.match(bodies[0]!, /<trt:StreamSetup><tt:Stream>RTP-Unicast<\/tt:Stream><tt:Transport><tt:Protocol>RTSP<\/tt:Protocol><\/tt:Transport><\/trt:StreamSetup>/u);
  assert.match(bodies[0]!, /<trt:ProfileToken>profile&amp;one<\/trt:ProfileToken>/u);
  assert.doesNotMatch(bodies[0]!, /<trt:Protocol>/u);
  assert.match(bodies[1]!, /<tr2:Protocol>RTSP<\/tr2:Protocol>/u);
  assert.doesNotMatch(bodies[1]!, /StreamSetup/u);
});
