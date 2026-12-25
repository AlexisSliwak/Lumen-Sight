import {createControlPlane} from '../../dist/server/app.js';
import {ControlRepository, MemoryStatePersistence} from '../../dist/server/store.js';
import {generateTotp} from '../../dist/server/security.js';
import {registerOwner} from '../../dist/server/tests/control-fixtures.js';

// Use only the in-memory test repository. Closing the test pipe tears down the listener.
const app = await createControlPlane({
  repository: new ControlRepository(new MemoryStatePersistence()),
  config: {
    host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1', environment: 'test',
    signingSecret: 'only-in-the-disposable-phone-integration-test', allowInMemoryDependencies: true,
  },
});
try {
  const owner = await registerOwner(app);
  const endpoint = await app.listen({host: '127.0.0.1', port: 0});
  process.stdout.write(JSON.stringify({
    endpoint, code: generateTotp(owner.totpSecret), recovery: owner.recoveryCode,
  }) + '\n');
  for await (const _ of process.stdin) break;
} finally {
  await app.close();
}
