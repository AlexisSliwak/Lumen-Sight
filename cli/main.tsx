#!/usr/bin/env node

import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runCli} from './application.js';

function isMainModule(): boolean {
  const invoked = process.argv[1];
  return invoked !== undefined && resolve(invoked) === resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
