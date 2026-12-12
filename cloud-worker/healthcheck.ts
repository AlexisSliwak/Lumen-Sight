import {get} from 'node:http';
import {workerListener} from './listener.js';

const {host, port} = workerListener();
const hostname = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
get({hostname, port, path: '/health/live'}, (response) => {
  response.resume();
  const status = response.statusCode ?? 0;
  if (status < 200 || status >= 300) process.exitCode = 1;
}).on('error', () => { process.exitCode = 1; });
