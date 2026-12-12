import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {HomeAssistantSupervisor} from '../services/home-assistant-supervisor.js';
import {loadHomeAssistantConfiguration} from '../services/home-assistant-secret.js';
import {SecretStore} from '../services/secret-store.js';

const turn = () => new Promise<void>(resolve => setImmediate(resolve));

for (const action of ['success', 'failure', 'stop'] as const) {
  test(`concurrent HA configuration preserves durable/active order through ${action}`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-ha-config-order-'));
    const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 9).toString('base64'));
    const published = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const actualSet = secrets.set.bind(secrets);
    let saves = 0;
    t.mock.method(secrets, 'set', async (reference: string, plaintext: string) => {
      saves++;
      await actualSet(reference, plaintext);
      if (saves === 1) {
        published.resolve();
        await release.promise;
        if (action === 'failure') throw new Error('Synthetic post-publication failure');
      }
    });
    const created: string[] = [];
    const physical: string[] = [];
    const supervisor = new HomeAssistantSupervisor({secrets, clientFactory: options => {
      created.push(options.baseUrl);
      return Object.assign(new EventEmitter(), {connected: true,
        connect: async () => {}, disconnect: () => {}, lightCandidates: async () => [],
        setLight: async () => { physical.push(options.baseUrl); }});
    }});
    supervisor.start();
    const first = supervisor.configure({baseUrl: 'http://first.local', accessToken: 'first-synthetic-token'});
    const firstResult = first.then(() => undefined, (error: unknown) => error);
    try {
      await published.promise;
      const second = supervisor.configure({baseUrl: 'http://second.local', accessToken: 'second-synthetic-token'});
      const secondResult = second.then(() => undefined, (error: unknown) => error);
      await turn();
      assert.equal(saves, 1, 'later configuration must wait until publication and install settle');
      assert.deepEqual(created, ['http://first.local/']);
      if (action === 'stop') { supervisor.stop(); supervisor.start(); }
      release.resolve();
      const results = await Promise.all([firstResult, secondResult]);
      if (action === 'stop') {
        for (const result of results) assert.match(String(result), /interrupted by shutdown/);
        assert.equal(saves, 1);
        assert.equal(created.length, 1, 'shutdown also fences work queued before it');
        assert.equal(supervisor.status().state, 'unconfigured');
      } else {
        if (action === 'failure') assert.match(String(results[0]), /post-publication failure/);
        else assert.equal(results[0], undefined);
        assert.equal(results[1], undefined, 'a failed predecessor must not poison the configuration queue');
        assert.equal((await loadHomeAssistantConfiguration({secrets}))?.baseUrl, 'http://second.local/');
        await supervisor.setLight('light.example', true);
        assert.deepEqual(physical, ['http://second.local/']);
      }
    } finally {
      release.resolve(); await firstResult; supervisor.stop();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}

for (const started of [false, true]) {
  test(`HA transport lost during durable publication recovers, started=${started}`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'lumen-ha-publication-close-'));
    const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 9).toString('base64'));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const save = secrets.set.bind(secrets);
    t.mock.method(secrets, 'set', async (reference: string, plaintext: string) => {
      await save(reference, plaintext); entered.resolve(); await release.promise;
    });
    class Client extends EventEmitter {
      connected = false;
      async connect() {this.connected = true;}
      disconnect() {this.connected = false; this.emit('disconnected');}
      async lightCandidates() {return [];}
      async setLight() {}
    }
    const clients: Client[] = [];
    const configurations: string[] = [];
    const supervisor = new HomeAssistantSupervisor({secrets,
      reconnectMinimumMs: 1, reconnectMaximumMs: 2,
      clientFactory: options => {
        configurations.push(options.baseUrl);
        const client = new Client(); clients.push(client); return client;
      }});
    if (started) supervisor.start();
    const configured = supervisor.configure({baseUrl: 'http://replacement.local', accessToken: 'synthetic-valid-token'});
    try {
      await entered.promise;
      const candidate = clients[0]; assert.ok(candidate); candidate.disconnect();
      release.resolve();
      const status = await configured;
      assert.equal(status.state, 'degraded'); assert.equal(status.connected, false);
      assert.equal((await loadHomeAssistantConfiguration({secrets}))?.baseUrl, 'http://replacement.local/');
      if (!started) {assert.equal(clients.length, 1); supervisor.start();}
      const deadline = Date.now() + 1000;
      while (supervisor.status().state !== 'online' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.equal(supervisor.status().state, 'online');
      assert.deepEqual(configurations, ['http://replacement.local/', 'http://replacement.local/']);
    } finally {release.resolve(); await configured; supervisor.stop(); rmSync(directory, {recursive: true, force: true});}
  });
}

test('HA commands wait for authenticated subscription readiness', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-ha-subscribe-'));
  const ready = Promise.withResolvers<void>();
  const client = new class extends EventEmitter {
    connected = false;
    commands = 0;
    async connect() {
      this.connected = true;
      await ready.promise;
    }
    disconnect() { this.connected = false; }
    async lightCandidates() { return []; }
    async setLight() { this.commands++; }
  }();
  const supervisor = new HomeAssistantSupervisor({
    secrets: new SecretStore(directory, Buffer.alloc(32, 5).toString('base64')),
    initialConfiguration: {baseUrl: 'http://fixture.invalid', accessToken: 'fixture-credential'},
    clientFactory: () => client,
  });
  try {
    supervisor.start();
    assert.equal(supervisor.status().state, 'connecting');
    assert.equal(supervisor.connected, false);
    await assert.rejects(supervisor.setLight('light.fixture', true), /not ready/u);
    assert.equal(client.commands, 0);
    const online = new Promise<void>(resolve => supervisor.once('connected', resolve));
    ready.resolve();
    await online;
    assert.equal(supervisor.connected, true);
    await supervisor.setLight('light.fixture', true);
    assert.equal(client.commands, 1);
  } finally {
    ready.resolve();
    supervisor.stop();
    rmSync(directory, {recursive: true, force: true});
  }
});
