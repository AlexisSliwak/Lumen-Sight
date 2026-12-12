// Run the production Node cryptography stack in its own process, as deployed.
import {randomBytes} from 'node:crypto';
import {createControlPlane} from '../../dist/server/app.js';

if (!process.send) throw new Error('The studio fixture needs a parent IPC channel.');
const api = await createControlPlane({config: {
  host:'127.0.0.1', port:0, publicUrl:'http://127.0.0.1:8787',
  environment:'test', allowInMemoryDependencies:true, signingSecret:randomBytes(32).toString('hex'),
}});
process.once('disconnect', () => void api.close());
process.send(await api.listen({host:'127.0.0.1',port:0}));
