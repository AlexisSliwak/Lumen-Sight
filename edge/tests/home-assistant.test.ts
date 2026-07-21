import assert from 'node:assert/strict';
import {once} from 'node:events';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {
  WebSocketServer,
  type WebSocket,
} from 'ws';
import {EdgeRuntime} from '../runtime.js';
import {EdgeApi} from '../server.js';
import {CaptureSpool} from '../services/capture.js';
import type {DeviceIdentity} from '../services/device-identity.js';
import {
  HomeAssistantAuthenticationError,
  HomeAssistantClient,
  type HaState,
} from '../services/home-assistant.js';
import {
  loadHomeAssistantConfiguration,
} from '../services/home-assistant-secret.js';
import {HomeAssistantSupervisor} from '../services/home-assistant-supervisor.js';
import {SecretStore} from '../services/secret-store.js';
import {EdgeStore} from '../services/store.js';

interface SessionFixture {
  readonly malformed_message?: string;
  readonly accepted_token: string;
  readonly states?: readonly HaState[];
  readonly external_event?: Readonly<Record<string, unknown>>;
  readonly service_error?: {
    readonly code: string;
    readonly message: string;
  };
  readonly disconnect_after_first_subscription?: boolean;
}

function fixture<T>(name: string): T {
  return JSON.parse(
    readFileSync(
      new URL(`../../tests/fixtures/${name}`, import.meta.url),
      'utf8',
    ),
  ) as T;
}

async function syntheticHomeAssistant(recording: SessionFixture): Promise<{
  readonly baseUrl: string;
  readonly connections: () => number;
  readonly broadcastExternal: () => void;
  readonly close: () => Promise<void>;
}> {
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  const subscriptions = new Map<WebSocket, number>();
  let connections = 0;
  server.on('connection', (socket) => {
    connections += 1;
    const connectionNumber = connections;
    socket.on('message', (bytes) => {
      const message = JSON.parse(bytes.toString()) as {
        readonly id?: number;
        readonly type: string;
        readonly access_token?: string;
      };
      if (message.type === 'auth') {
        socket.send(JSON.stringify(
          message.access_token === recording.accepted_token
            ? {type: 'auth_ok', ha_version: 'synthetic-2026.7'}
            : {type: 'auth_invalid', message: 'synthetic rejection'},
        ));
        return;
      }
      if (message.type === 'subscribe_events') {
        const id = message.id ?? 0;
        subscriptions.set(socket, id);
        socket.send(JSON.stringify({
          id,
          type: 'result',
          success: true,
          result: null,
        }));
        if (
          recording.disconnect_after_first_subscription &&
          connectionNumber === 1
        ) {
          setTimeout(() => socket.close(1012, 'synthetic restart'), 5);
        }
        return;
      }
      if (message.type === 'get_states') {
        socket.send(JSON.stringify({
          id: message.id,
          type: 'result',
          success: true,
          result: recording.states ?? [],
        }));
        return;
      }
      if (message.type === 'call_service') {
        socket.send(JSON.stringify({
          id: message.id,
          type: 'result',
          success: recording.service_error === undefined,
          ...(recording.service_error
            ? {error: recording.service_error}
            : {result: null}),
        }));
      }
    });
    if (recording.malformed_message) {
      socket.send(recording.malformed_message);
    }
    socket.send(JSON.stringify({type: 'auth_required', ha_version: 'synthetic'}));
  });
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || !address) {
    throw new Error('Synthetic Home Assistant did not bind.');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    connections: () => connections,
    broadcastExternal: () => {
      if (!recording.external_event) {
        throw new Error('Recording has no external event.');
      }
      for (const [socket, id] of subscriptions) {
        if (socket.readyState !== socket.OPEN) continue;
        socket.send(JSON.stringify({
          id,
          type: 'event',
          event: recording.external_event,
        }));
      }
    },
    close: async () => {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 1_500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for fixture state.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('recorded HA messages cover malformed input, unavailable state, service failure, and external override', async () => {
  const recording = fixture<SessionFixture>('home-assistant-session.json');
  const server = await syntheticHomeAssistant(recording);
  const directory = mkdtempSync(join(tmpdir(), 'lumen-ha-session-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const secrets = new SecretStore(
    join(directory, 'secrets'),
    Buffer.alloc(32, 17).toString('base64'),
  );
  const client = new HomeAssistantClient({
    baseUrl: server.baseUrl,
    accessToken: recording.accepted_token,
    handshakeTimeoutMs: 500,
    requestTimeoutMs: 500,
  });
  const runtime = new EdgeRuntime({
    edgeId: 'edge-ha',
    store,
    secrets,
    homeAssistant: client,
  });
  runtime.upsertHome({id: 'home-1', name: 'Home', lifecycle: 'shadow'});
  store.upsertLight({
    homeId: 'home-1',
    id: 'light-kitchen',
    name: 'Kitchen',
    entityId: 'light.kitchen',
    zoneIds: [],
    outside: false,
    allowInferredOccupancy: false,
    managed: true,
    desiredOn: false,
    reportedState: 'off',
    overrideMode: 'auto',
    connected: true,
    lastReason: 'initialized_from_home_assistant',
    observedAt: 1,
  });
  const diagnostics: string[] = [];
  client.on('diagnostic', (message: string) => diagnostics.push(message));
  try {
    await client.connect();
    assert.deepEqual(
      (await client.lightCandidates()).map((state) => ({
        entityId: state.entityId,
        reportedState: state.reportedState,
        connected: state.connected,
      })),
      [
        {entityId: 'light.garage', reportedState: 'unavailable', connected: false},
        {entityId: 'light.kitchen', reportedState: 'off', connected: true},
      ],
    );
    assert.deepEqual(diagnostics, ['Home Assistant returned malformed JSON.']);
    await assert.rejects(
      client.setLight('light.kitchen', true),
      /Synthetic Home Assistant service failure/u,
    );

    server.broadcastExternal();
    await waitFor(
      () =>
        runtime.snapshot('home-1').lights[0]?.overrideMode ===
        'external_override',
    );
    const light = runtime.snapshot('home-1').lights[0];
    assert.equal(light?.reportedState, 'on');
    assert.equal(light?.desiredOn, true);
    assert.equal(light?.lastReason, 'external_override');
  } finally {
    runtime.stop();
    store.close();
    await server.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('recorded HA authentication failure is typed and never echoes the token', async () => {
  const recording = fixture<{
    accepted_token: string;
    rejected_token: string;
  }>('home-assistant-auth-failure.json');
  const server = await syntheticHomeAssistant(recording);
  const client = new HomeAssistantClient({
    baseUrl: server.baseUrl,
    accessToken: recording.rejected_token,
    handshakeTimeoutMs: 500,
  });
  try {
    await assert.rejects(
      client.connect(),
      (error: unknown) => {
        assert.ok(error instanceof HomeAssistantAuthenticationError);
        assert.doesNotMatch(error.message, new RegExp(recording.rejected_token, 'u'));
        return true;
      },
    );
  } finally {
    client.disconnect();
    await server.close();
  }
});

test('HA supervisor reconnects with exponential backoff and validates before encrypted persistence', async () => {
  const reconnectRecording = fixture<SessionFixture>(
    'home-assistant-reconnect.json',
  );
  const reconnectServer = await syntheticHomeAssistant(reconnectRecording);
  const directory = mkdtempSync(join(tmpdir(), 'lumen-ha-supervisor-'));
  const secrets = new SecretStore(
    join(directory, 'secrets'),
    Buffer.alloc(32, 18).toString('base64'),
  );
  const supervisor = new HomeAssistantSupervisor({
    secrets,
    initialConfiguration: {
      baseUrl: reconnectServer.baseUrl,
      accessToken: reconnectRecording.accepted_token,
    },
    reconnectMinimumMs: 5,
    reconnectMaximumMs: 20,
  });
  const diagnostics: string[] = [];
  supervisor.on('diagnostic', (message: string) => diagnostics.push(message));
  supervisor.start();
  try {
    await waitFor(
      () =>
        reconnectServer.connections() >= 2 &&
        supervisor.status().state === 'online',
    );
    assert.equal(supervisor.status().connected, true);
    assert.equal(
      diagnostics.some((message) =>
        message.includes(reconnectRecording.accepted_token),
      ),
      false,
    );

    const sessionRecording = fixture<SessionFixture>(
      'home-assistant-session.json',
    );
    const validationServer = await syntheticHomeAssistant(sessionRecording);
    try {
      const status = await supervisor.configure({
        baseUrl: validationServer.baseUrl,
        accessToken: sessionRecording.accepted_token,
      });
      assert.equal(status.state, 'online');
      assert.deepEqual(
        await loadHomeAssistantConfiguration({secrets}),
        {
          baseUrl: `${validationServer.baseUrl}/`,
          accessToken: sessionRecording.accepted_token,
        },
      );
      const encrypted = readFileSync(
        join(directory, 'secrets', 'home-assistant-connection.secret'),
        'utf8',
      );
      assert.doesNotMatch(
        encrypted,
        new RegExp(sessionRecording.accepted_token, 'u'),
      );

      await assert.rejects(
        supervisor.configure({
          baseUrl: validationServer.baseUrl,
          accessToken: 'synthetic-invalid-token',
        }),
        HomeAssistantAuthenticationError,
      );
      assert.equal(supervisor.status().state, 'online');
      assert.equal(
        (await loadHomeAssistantConfiguration({secrets}))?.accessToken,
        sessionRecording.accepted_token,
      );
    } finally {
      await validationServer.close();
    }
  } finally {
    supervisor.stop();
    await reconnectServer.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('home-scoped local edge API validates HA stdin payloads and returns only redacted status', async () => {
  const recording = fixture<SessionFixture>('home-assistant-session.json');
  const homeAssistantServer = await syntheticHomeAssistant(recording);
  const directory = mkdtempSync(join(tmpdir(), 'lumen-ha-local-api-'));
  const store = new EdgeStore(join(directory, 'edge.sqlite'));
  const secrets = new SecretStore(
    join(directory, 'secrets'),
    Buffer.alloc(32, 19).toString('base64'),
  );
  const supervisor = new HomeAssistantSupervisor({secrets});
  const runtime = new EdgeRuntime({
    edgeId: 'edge-ha-api',
    store,
    secrets,
    homeAssistant: supervisor,
  });
  runtime.upsertHome({id: 'home-1', name: 'Home', lifecycle: 'draft'});
  const captures = new CaptureSpool(
    join(directory, 'captures.sqlite'),
    join(directory, 'captures'),
  );
  const api = new EdgeApi({
    runtime,
    captures,
    identity: {} as DeviceIdentity,
    homeAssistant: supervisor,
    bearerToken: 'local-edge-admin-token',
    host: '127.0.0.1',
    port: 0,
  });
  const address = await api.listen();
  const endpoint =
    `http://${address.host}:${address.port}/api/v2/homes/home-1/home-assistant`;
  supervisor.start();
  const headers = {
    authorization: 'Bearer local-edge-admin-token',
    'content-type': 'application/json',
  };
  try {
    const missingIdempotency = await fetch(endpoint, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        base_url: homeAssistantServer.baseUrl,
        access_token: recording.accepted_token,
      }),
    });
    assert.equal(missingIdempotency.status, 400);

    const configured = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        ...headers,
        'idempotency-key': 'configure-ha-0001',
      },
      body: JSON.stringify({
        base_url: homeAssistantServer.baseUrl,
        access_token: recording.accepted_token,
      }),
    });
    assert.equal(configured.status, 200);
    const configuredText = await configured.text();
    assert.doesNotMatch(
      configuredText,
      new RegExp(recording.accepted_token, 'u'),
    );
    assert.doesNotMatch(configuredText, /127\.0\.0\.1/u);
    assert.deepEqual(JSON.parse(configuredText), {
      configured: true,
      connected: true,
      state: 'online',
      reconnect_attempt: 0,
    });

    const status = await fetch(endpoint, {
      headers: {authorization: 'Bearer local-edge-admin-token'},
    });
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), {
      configured: true,
      connected: true,
      state: 'online',
      reconnect_attempt: 0,
    });
  } finally {
    runtime.stop();
    await api.close();
    captures.close();
    store.close();
    await homeAssistantServer.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
