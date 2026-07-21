#!/usr/bin/env node

import {createControlPlane} from './app.js';
import {loadServerConfig} from './config.js';

const config = loadServerConfig();
const app = await createControlPlane({config, logger: true});

const stop = async () => {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  await app.close();
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  await app.listen({host: config.host, port: config.port});
} catch (error) {
  app.log.error(error);
  await app.close();
  process.exitCode = 1;
}
