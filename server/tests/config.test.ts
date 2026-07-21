import assert from 'node:assert/strict';
import {test} from 'node:test';
import {loadServerConfig} from '../config.js';

const productionBase: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  LUMEN_SIGNING_SECRET: 'production-signing-secret-with-at-least-32-bytes',
  PUBLIC_URL: 'https://control.example.test',
};

test('production configuration requires PostgreSQL, Redis, and complete S3 credentials', () => {
  assert.throws(
    () => loadServerConfig(productionBase),
    /DATABASE_URL.*REDIS_URL.*S3_BUCKET/u,
  );
  assert.throws(
    () =>
      loadServerConfig({
        ...productionBase,
        DATABASE_URL: 'postgresql://control.example.test/lumen',
        REDIS_URL: 'redis://cache.example.test:6379',
        S3_BUCKET: 'private-worlds',
        S3_ACCESS_KEY_ID: 'access-key',
      }),
    /S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY/u,
  );

  const config = loadServerConfig({
    ...productionBase,
    DATABASE_URL: 'postgresql://control.example.test/lumen',
    REDIS_URL: 'redis://cache.example.test:6379',
    S3_BUCKET: 'private-worlds',
    S3_ACCESS_KEY_ID: 'access-key',
    S3_SECRET_ACCESS_KEY: 'secret-key',
  });
  assert.equal(config.environment, 'production');
  assert.equal(config.allowInMemoryDependencies, false);
  assert.equal(config.databaseUrl, 'postgresql://control.example.test/lumen');
  assert.equal(config.redisUrl, 'redis://cache.example.test:6379');
  assert.equal(config.s3?.bucket, 'private-worlds');
});

test('in-memory dependencies require an explicit development or test opt-in', () => {
  assert.throws(
    () =>
      loadServerConfig({
        NODE_ENV: 'test',
        LUMEN_SIGNING_SECRET: 'test-signing-secret',
      }),
    /LUMEN_ALLOW_IN_MEMORY_DEPENDENCIES=true/u,
  );
  const config = loadServerConfig({
    NODE_ENV: 'test',
    LUMEN_SIGNING_SECRET: 'test-signing-secret',
    LUMEN_ALLOW_IN_MEMORY_DEPENDENCIES: 'true',
  });
  assert.equal(config.environment, 'test');
  assert.equal(config.allowInMemoryDependencies, true);
  assert.equal(config.databaseUrl, undefined);
  assert.equal(config.redisUrl, undefined);
  assert.equal(config.s3, undefined);
});

test('production rejects the in-memory dependency escape hatch', () => {
  assert.throws(
    () =>
      loadServerConfig({
        ...productionBase,
        LUMEN_ALLOW_IN_MEMORY_DEPENDENCIES: 'true',
      }),
    /restricted to development and test/u,
  );
});

test('production requires HTTPS and high-entropy application secrets', () => {
  assert.throws(
    () =>
      loadServerConfig({
        ...productionBase,
        LUMEN_SIGNING_SECRET: 'too-short',
      }),
    /at least 32 bytes/u,
  );
  assert.throws(
    () =>
      loadServerConfig({
        ...productionBase,
        PUBLIC_URL: 'http://control.example.test',
      }),
    /PUBLIC_URL must use HTTPS/u,
  );
});
