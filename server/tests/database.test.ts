import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Client} from 'pg';
import {databasePoolConfig} from '../database.js';

const databaseUrl = 'postgresql://example.test/lumen';

test('production verifies PostgreSQL certificates unless the URL explicitly overrides TLS', () => {
  const config = databasePoolConfig(databaseUrl, 'production');
  const client = new Client(config);
  assert.deepEqual(client.ssl, {rejectUnauthorized: true});
  assert.equal(config.connectionTimeoutMillis, 10_000);
  assert.equal(databasePoolConfig(databaseUrl, 'test').ssl, undefined);
  assert.equal(databasePoolConfig(databaseUrl, 'development').ssl, undefined);
});

test('explicit PostgreSQL URL TLS modes retain pg precedence', () => {
  for (const [query, expected] of [
    ['sslmode=verify-full', {}],
    ['sslmode=no-verify', {rejectUnauthorized: false}],
    ['sslmode=disable', false],
    ['ssl=0', false],
  ] as const) {
    const client = new Client(databasePoolConfig(`${databaseUrl}?${query}`, 'production'));
    assert.deepEqual(client.ssl, expected, query);
  }
});

test('verify-full loads a mounted custom CA without disabling certificate or hostname validation', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'lumen-database-ca-'));
  context.after(() => rm(root, {recursive: true, force: true}));
  const certificatePath = join(root, 'private root.pem');
  // This fixture verifies pg's file loading and option precedence; no socket or
  // TLS handshake is opened and no live database credentials are required.
  const certificate = 'test custom CA contents';
  await writeFile(certificatePath, certificate);
  const url = new URL(databaseUrl);
  url.searchParams.set('sslmode', 'verify-full');
  url.searchParams.set('sslrootcert', certificatePath);
  const client = new Client(databasePoolConfig(url.toString(), 'production'));
  assert.deepEqual(client.ssl, {ca: certificate});
});
