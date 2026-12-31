import assert from 'node:assert/strict';
import test from 'node:test';
import {Pool} from 'pg';
import {createClient, type RedisClientType} from 'redis';
import {createControlPlane} from '../app.js';
import {
  ControlRepository, MemoryEventBus, MemoryRateLimiter, MemorySnapshotStore,
  MemoryStatePersistence, PostgresStatePersistence, RedisEventBus, RedisRateLimiter,
} from '../store.js';

test('idle PostgreSQL and Redis connection errors are handled without process exceptions', async (context) => {
  const pool = new Pool();
  const publisher: RedisClientType = createClient();
  const subscriber: RedisClientType = createClient();
  const limiterClient: RedisClientType = createClient();
  context.mock.method(publisher, 'duplicate', () => subscriber);
  const errors: Error[] = [];
  const onError = (error: Error) => { errors.push(error); };
  const postgres = new PostgresStatePersistence('postgresql://unused', {pool, onError});
  const events = new RedisEventBus('redis://unused', {client: publisher, onError});
  const limiter = new RedisRateLimiter('redis://unused', {client: limiterClient, onError});
  try {
    for (const connection of [pool, publisher, subscriber, limiterClient]) {
      assert.doesNotThrow(() => connection.emit('error', new Error('connection lost')));
    }
    assert.equal(errors.length, 4);
    const reasons: (string | undefined)[] = [];
    const stop = events.onAccessChange(reason => reasons.push(reason));
    subscriber.emit('ready');
    stop();
    subscriber.emit('ready');
    assert.deepEqual(reasons, ['reconnected']);
    assert.equal(await events.ready(), false);
    assert.equal(await limiter.ready(), false);
  } finally {
    await Promise.all([postgres.close(), events.close(), limiter.close()]);
  }
});

test('failed startup closes every dependency including a late successful initializer', async (context) => {
  const persistence = new MemoryStatePersistence();
  const repository = new ControlRepository(persistence);
  const events = new MemoryEventBus();
  const snapshots = new MemorySnapshotStore();
  const limiter = new MemoryRateLimiter();
  let finishLate!: () => void;
  const late = new Promise<void>((resolve) => { finishLate = resolve; });
  let lateInitialized = false;
  context.mock.method(events, 'initialize', async () => {
    await late;
    lateInitialized = true;
  });
  context.mock.method(snapshots, 'initialize', async () => { throw new Error('snapshot store unavailable'); });
  const closes = [repository, events, snapshots, limiter].map((dependency) =>
    context.mock.method(dependency, 'close', async () => {
      if (dependency === events) finishLate();
    }),
  );
  await assert.rejects(createControlPlane({
    config: {
      host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1',
      signingSecret: 'test-signing-secret-with-at-least-32-bytes',
      environment: 'test', allowInMemoryDependencies: true,
    },
    repository, eventBus: events, snapshots, rateLimiter: limiter,
  }), /snapshot store unavailable/u);
  await late;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(lateInitialized, true);
  for (const close of closes) assert.ok(close.mock.callCount() >= 1);
  assert.equal(closes[1]!.mock.callCount(), 2, 'a late success gets a final cleanup pass');
});
