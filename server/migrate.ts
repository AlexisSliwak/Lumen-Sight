#!/usr/bin/env node

import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Pool} from 'pg';
import {runMigrations} from './migration-runner.js';
import {databasePoolConfig} from './database.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required.');

const environment = process.env.NODE_ENV ?? 'development';
if (environment !== 'development' && environment !== 'test' && environment !== 'production') {
  throw new Error('NODE_ENV must be development, test, or production.');
}
const pool = new Pool(databasePoolConfig(databaseUrl, environment));
const directory = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
try {
  await runMigrations(pool, directory);
} finally {
  await pool.end();
}
