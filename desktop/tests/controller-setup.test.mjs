import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  bindController, controllerEnvironment, controllerTarget, launchController, prepareController, privateUrl,
} from '../src/controller-setup.ts';
import {localCommand, privateServices} from '../src/service-model.ts';

const vault = {EDGE_KEY: Buffer.alloc(32, 7).toString('base64'), EDGE_TOKEN: 'synthetic-vault-token'};
const origin = 'https://control.example/office';
const endpoint = 'https://controller.example:7341';
const pending = {...prepareController(vault, 'home-a', origin, 'setup needed').settings, ENDPOINT: endpoint};
const environment = controllerEnvironment(pending);
const reject = async () => assert.fail('Unexpected operation');

test('managed controller targets allow the private stack and trusted HTTPS coordinators', () => {
  for (const local of ['127.0.0.1', 'localhost']) {
    assert.equal(controllerTarget('home-a', `http://${local}:8787`), privateUrl);
  }
  assert.equal(controllerTarget('home-a', origin + '/'), origin);
  for (const value of ['http://control.example', 'https://user@control.example', origin + '?key=test', origin + '#x']) {
    assert.throws(() => controllerTarget('home-a', value));
  }
  for (const home of ['', '  ', 'trailing ', 'a\0b']) assert.throws(() => controllerTarget(home, origin));
});

test('a failed launch leaves recoverable keys without committing an unverified property', async () => {
  let saved;
  await assert.rejects(launchController(pending, 'home-a', origin, {
    save: async data => { saved = structuredClone(data); },
    start: async () => {
      assert.deepEqual(controllerEnvironment(saved), environment);
      throw new Error('Image unavailable');
    },
    bind: reject,
  }), /Image unavailable/u);
  assert.equal(saved.HOME, undefined);
  assert.equal(saved.PENDING_HOME, 'home-a');
  assert.equal(saved.EDGE_KEY, vault.EDGE_KEY);
  assert.equal(saved.EDGE_TOKEN, vault.EDGE_TOKEN);
  assert.equal(environment.STUDIO_EXPECTED_HOME, 'home-a');
  assert.equal(Buffer.from(environment.STUDIO_EDGE_KEY, 'base64').length, 32);
  assert.notEqual(environment.STUDIO_EDGE_KEY, vault.EDGE_KEY);
  assert.notEqual(environment.STUDIO_EDGE_TOKEN, vault.EDGE_TOKEN);
  assert.deepEqual(controllerEnvironment(vault), {}, 'never send unused key material to Compose');
  await assert.rejects(launchController(pending, 'home-a', origin, {
    save: async () => { throw new Error('Locked keyring'); }, start: reject, bind: reject,
  }), /Locked keyring/u);
});

test('an expired or malformed pairing deadline prevents both staging and launch', async t => {
  t.mock.method(Date, 'now', () => 1000);
  const existing = {...vault, HOME: 'home-a', CONTROL: origin, ENDPOINT: endpoint};
  for (const data of [pending, existing]) {
    for (const deadline of [999, 1000, 1000.5, NaN, Infinity, '2000', null]) {
      await assert.rejects(launchController(data, 'home-a', origin, {
        save: reject, start: reject, bind: reject,
      }, deadline), /pairing code.*expir/iu);
    }
  }
});

test('the pairing deadline is checked again after saving pending keys, only until launch', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const writes = [];
  await assert.rejects(launchController(pending, 'home-a', origin, {
    save: async data => { writes.push(data); now++; }, start: reject, bind: reject,
  }, 1001), /pairing code.*expir/iu);
  assert.deepEqual(writes, [pending]);

  const steps = [];
  await launchController(pending, 'home-a', origin, {
    save: async data => { steps.push(data.HOME ? 'confirmed' : 'pending'); },
    start: async () => { steps.push('start'); now++; },
    bind: async () => { steps.push('bind'); },
  }, 1002);
  assert.deepEqual(steps, ['pending', 'start', 'bind', 'confirmed']);
});

test('switching an unfinished setup requires a stopped controller and isolates both property and coordinator', () => {
  for (const status of ['running', 'restarting', 'paused', 'unknown']) {
    assert.throws(() => prepareController(pending, 'home-b', origin, status), /Stop/u);
  }
  for (const [home, control] of [['home-b', origin], ['home-a', 'https://other.example']]) {
    const switched = prepareController(pending, home, control, 'exited');
    assert.equal(switched.switching, true);
    const replacement = controllerEnvironment(switched.settings);
    assert.equal(replacement.STUDIO_EXPECTED_HOME, home);
    for (const key of ['STUDIO_EDGE_KEY', 'STUDIO_EDGE_TOKEN', 'STUDIO_EDGE_SUFFIX']) {
      assert.notEqual(replacement[key], environment[key]);
    }
    assert.deepEqual(controllerEnvironment(prepareController(switched.settings, 'home-a', origin, 'exited').settings),
      environment, 'switching back must recover the original keys and volume');
  }
  assert.throws(() => controllerEnvironment({...pending, CONTROL: 'https://other.example'}), /Restore/u);
  assert.throws(() => controllerEnvironment({...pending, EDGE_SCOPE: ''}), /Restore/u);
});

test('only a verified local binding promotes pending setup and permits recovery after sign-out', async () => {
  const writes = [];
  const save = async data => { writes.push(structuredClone(data)); };
  await assert.rejects(launchController(pending, 'home-a', origin, {
    save, start: async () => {}, bind: async () => { throw new Error('provider output'); },
  }), /Reconnect this computer/u);
  assert.deepEqual(writes, [pending]);
  const bind = async (address, token) => {
    assert.equal(address, endpoint);
    assert.equal(token, environment.STUDIO_EDGE_TOKEN);
  };
  await assert.rejects(bindController(writes[0], 'home-b', origin, reject), /Set up/u);
  await assert.rejects(bindController(writes[0], 'home-a', 'https://other.example', reject), /Set up/u);
  await assert.rejects(bindController(undefined, 'home-a', origin, reject), /Set up/u);
  const confirmed = await bindController(writes[0], 'home-a', origin, bind);
  assert.equal(confirmed.HOME, 'home-a');
  assert.equal(confirmed.PENDING_HOME, undefined);
  assert.deepEqual(controllerEnvironment(confirmed), environment);
  assert.equal(await bindController(confirmed, 'home-a', origin, bind), confirmed);
  assert.throws(() => prepareController(confirmed, 'home-b', origin, 'exited'), /separate installation/u);
  assert.throws(() => prepareController(confirmed, 'home-a', 'https://other.example', 'exited'), /separate installation/u);
  await launchController(pending, 'home-a', origin, {save, start: async () => {}, bind});
  assert.deepEqual(writes.slice(1), [pending, confirmed]);
});

test('existing installations retain their volume, credentials and last working paths on a failed update', async () => {
  const existing = {...vault, HOME: 'home-a', CONTROL: origin, ENDPOINT: endpoint};
  const {settings} = prepareController(existing, 'home-a', origin, 'running');
  assert.deepEqual(controllerEnvironment(settings), {
    STUDIO_EXPECTED_HOME: existing.HOME, STUDIO_EDGE_SUFFIX: '',
    STUDIO_EDGE_KEY: vault.EDGE_KEY, STUDIO_EDGE_TOKEN: vault.EDGE_TOKEN,
  });
  await assert.rejects(launchController({...settings, ENDPOINT: 'https://new.example:7341'}, 'home-a', origin, {
    start: async () => { throw new Error('Pull failed'); }, save: reject, bind: reject,
  }), /Pull failed/u);
  assert.equal(await bindController(existing, 'home-a', origin, async (address, token) => {
    assert.equal(address, endpoint);
    assert.equal(token, vault.EDGE_TOKEN);
  }), existing);
});

test('pending controls allow a clean start without replaying a pairing code', () => {
  const controller = state => privateServices(JSON.stringify(state ? [
    {ID: 'one', Service: 'edge', State: state},
  ] : []), 'machine/engine', 'pending', false).components.find(c => c.id === 'edge');
  assert.deepEqual(controller().operations, []);
  assert.deepEqual(controller('running').operations, ['stop']);
  assert.deepEqual(controller('restarting').operations, ['stop']);
  assert.deepEqual(controller('exited').operations, ['start']);
  assert.match(controller('exited').name, /setup incomplete/u);
  assert.equal(localCommand('edge', 'start', false)[0], 'up');
  assert.equal(environment.STUDIO_CODE, undefined);
});
