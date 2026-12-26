import {createControlPlane} from '../../dist/server/app.js';
import {ControlRepository, MemoryStatePersistence} from '../../dist/server/store.js';
import {generateTotp} from '../../dist/server/security.js';
import {registerOwner} from '../../dist/server/tests/control-fixtures.js';

// Run the compiled coordinator outside the React Native test runtime. Inject
// requests in memory so the fixture never opens a port or uses a live database.
const app = await createControlPlane({
  repository: new ControlRepository(new MemoryStatePersistence()),
  config: {
    host: '127.0.0.1', port: 0, publicUrl: 'https://phone.test', environment: 'test',
    signingSecret: 'only-in-the-disposable-phone-integration-test', allowInMemoryDependencies: true,
  },
});
try {
  const owner = await registerOwner(app);
  process.on('message', async request => {
    const reply = await app.inject(request);
    process.send({status: reply.statusCode, body: reply.body});
  });
  process.send({code: generateTotp(owner.totpSecret), recovery: owner.recoveryCode});
  await new Promise(resolve => process.once('disconnect', resolve));
} finally {
  await app.close();
}
