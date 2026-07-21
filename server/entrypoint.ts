#!/usr/bin/env node

import {loadServerConfig} from './config.js';

const config = loadServerConfig();
if (config.databaseUrl) {
  await import('./migrate.js');
}
await import('./main.js');
