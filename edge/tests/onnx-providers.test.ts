import assert from 'node:assert/strict';
import test from 'node:test';
import {Tensor, type InferenceSession} from 'onnxruntime-node';
import {executionProviderOrder, OnnxSession, type OnnxRuntime} from '../services/onnx-providers.js';
import {InputPool} from '../services/input-pool.js';

const feeds = {input: new Tensor('float32', new Float32Array(1), [1])};
type Behaviour = 'missing' | 'broken' | 'working';

/** Each provider opens or runs as configured, with no native runtime or GPU. */
function runtime(behaviour: Readonly<Record<string, Behaviour>>) {
  const log: string[] = [];
  const options: InferenceSession.SessionOptions[] = [];
  const current = {...behaviour};
  const value: OnnxRuntime = {InferenceSession: {create: async (_path, requested) => {
    const provider = String(requested.executionProviders?.[0]);
    options.push(requested);
    log.push(`open ${provider}`);
    if ((current[provider] ?? 'missing') === 'missing') throw new Error('no available backend found');
    return {
      inputNames: [provider],
      run: async () => {
        log.push(`run ${provider}`);
        if (current[provider] === 'broken') throw new Error(`${provider} device lost`);
        return {};
      },
      release: async () => { log.push(`release ${provider}`); },
    };
  }}};
  return {value, log, options, current};
}

test('provider order is limited to the platform and always ends with the CPU', () => {
  const order = (platform: NodeJS.Platform, preferred?: string[], override = '') =>
    executionProviderOrder(preferred, override, platform);
  assert.deepEqual(order('win32'), ['dml', 'cuda', 'cpu']);
  assert.deepEqual(order('linux'), ['cuda', 'cpu']);
  assert.deepEqual(order('darwin'), ['coreml', 'cpu']);
  assert.deepEqual(order('freebsd'), ['cpu']);
  assert.deepEqual(order('win32', ['cuda', 'DirectML', 'dml', 'cpu']), ['cuda', 'dml', 'cpu']);
  assert.deepEqual(order('win32', []), ['cpu']);
  assert.deepEqual(order('win32', ['cpu', 'directml']), ['cpu'], 'nothing after the CPU is reachable');
  assert.deepEqual(order('win32', ['directml'], ' CUDA , cpu '), ['cuda', 'cpu']);
  assert.deepEqual(order('linux', ['cuda'], 'cpu'), ['cpu'], 'an operator can force the CPU');
  assert.deepEqual(order('linux', ['cuda'], '  '), ['cuda', 'cpu']);
  for (const unknown of ['tensorrt', 'cuda,,cpu', 'constructor', '__proto__']) {
    assert.throws(() => order('linux', undefined, unknown), /Unknown ONNX execution provider/u);
  }
});

test('missing GPU providers fall back in order without keeping their options', async () => {
  const {value, log, options} = runtime({cpu: 'working'});
  const session = await OnnxSession.create(value, 'model.onnx', {intraOpNumThreads: 4}, ['dml', 'cuda', 'cpu']);
  assert.equal(session.provider, 'cpu');
  assert.deepEqual(session.inputNames, ['cpu']);
  assert.deepEqual(log, ['open dml', 'open cuda', 'open cpu']);
  assert.deepEqual(options.at(-1), {intraOpNumThreads: 4, executionProviders: ['cpu']});
  assert.equal(options[0]?.enableMemPattern, false);
  assert.equal(options[0]?.executionMode, 'sequential');
  await session.warmUp(feeds);
  assert.equal(log.length, 3, 'the CPU needs no warm-up run');
  await session.run(feeds);
  await session.release();
  assert.deepEqual(log.slice(3), ['run cpu', 'release cpu']);
});

test('the fastest working provider is used and a failed CPU session still reports its error', async () => {
  const working = runtime({cuda: 'working', cpu: 'working'});
  const session = await OnnxSession.create(working.value, 'model.onnx', {}, ['cuda', 'cpu']);
  assert.equal(session.provider, 'cuda');
  await session.warmUp(feeds);
  assert.deepEqual(working.log, ['open cuda', 'run cuda']);
  await assert.rejects(OnnxSession.create(runtime({}).value, 'model.onnx', {}, ['cuda', 'cpu']), /no available backend/u);
  const broken = runtime({cpu: 'broken'});
  const cpu = await OnnxSession.create(broken.value, 'model.onnx', {}, ['cpu']);
  for (let run = 0; run < 5; run += 1) await assert.rejects(cpu.run(feeds), /cpu device lost/u);
  assert.deepEqual(broken.log.filter(entry => entry.startsWith('open')), ['open cpu'], 'the CPU is never reopened');
});

test('a provider that opens but cannot run is replaced during warm-up', async () => {
  const {value, log} = runtime({dml: 'broken', cpu: 'working'});
  const session = await OnnxSession.create(value, 'model.onnx', {}, ['dml', 'cpu']);
  await session.warmUp(feeds);
  assert.equal(session.provider, 'cpu');
  assert.deepEqual(log, ['open dml', 'run dml', 'open cpu', 'release dml']);
});

test('a lost GPU moves to the CPU after repeated failures, once for concurrent frames', async () => {
  const {value, log, current} = runtime({cuda: 'working', cpu: 'working'});
  const session = await OnnxSession.create(value, 'model.onnx', {}, ['cuda', 'cpu']);
  current.cuda = 'broken';
  await assert.rejects(session.run(feeds), /device lost/u);
  await assert.rejects(session.run(feeds), /device lost/u);
  current.cuda = 'working';
  await session.run(feeds);
  assert.equal(session.provider, 'cuda', 'isolated failures keep the fast session');
  current.cuda = 'broken';
  const results = await Promise.allSettled(Array.from({length: 5}, () => session.run(feeds)));
  assert.equal(results.filter(result => result.status === 'rejected').length, 2);
  assert.equal(session.provider, 'cpu');
  assert.equal(log.filter(entry => entry === 'open cpu').length, 1);
  assert.equal(log.filter(entry => entry === 'release cuda').length, 1);
  await session.run(feeds);
  assert.equal(log.at(-1), 'run cpu');
});

test('pooled inputs are zeroed on release, never shared and bounded', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const pool = new InputPool(8);
  const inputs = [pool.acquire(), pool.acquire(), pool.acquire()];
  assert.equal(new Set(inputs).size, 3);
  for (const input of inputs) input.fill(7);
  for (const input of inputs) pool.release(input);
  for (const input of inputs) assert.deepEqual(input, new Float32Array(8), 'released pixels are erased');
  const reused = [pool.acquire(), pool.acquire(), pool.acquire()];
  assert.equal(new Set(reused).size, 3);
  assert.equal(reused.filter(input => inputs.includes(input)).length, 2, 'only two buffers stay idle');
  for (const input of reused) pool.release(input);
  t.mock.timers.tick(30_000);
  assert.equal(reused.includes(pool.acquire()), false, 'idle buffers are dropped');
});
