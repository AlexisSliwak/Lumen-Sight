import {createControlPlane} from '../../dist/server/app.js';
import {ControlRepository, MemoryStatePersistence} from '../../dist/server/store.js';
import {generateTotp} from '../../dist/server/security.js';
import {authenticated, registerOwner} from '../../dist/server/tests/control-fixtures.js';

// Run the compiled coordinator outside the React Native test runtime. Inject
// requests in memory so the fixture never opens a port or uses a live database.
const repository = new ControlRepository(new MemoryStatePersistence());
const app = await createControlPlane({
  repository,
  config: {
    host: '127.0.0.1', port: 0, publicUrl: 'https://phone.test', environment: 'test',
    signingSecret: 'only-in-the-disposable-phone-integration-test', allowInMemoryDependencies: true,
  },
});
try {
  const owner = await registerOwner(app);
  const created = await app.inject({
    method: 'POST', url: '/api/v2/homes', headers: authenticated(owner.accessToken, 'phone-readiness'),
    payload: {name: 'Phone test property'},
  });
  if (created.statusCode !== 201) throw new Error('Could not create the test property.');
  process.on('message', async request => {
    if (request.kind === 'guest') {
      const guest = await registerOwner(app, request.email);
      process.send({code: generateTotp(guest.totpSecret)});
      return;
    }
    if (request.kind === 'observation') {
      // Keep the reported hall and its published policy consistent as the controller changes.
      await repository.mutate(state => {
        state.homes = state.homes.map(home => ({
          ...home,
          summary: {...home.summary, worldRevision: request.worldRevision, eventSequence: home.summary.eventSequence + 1},
          edge: {...home.edge, id: request.edgeId, state: 'offline'},
          worldConfiguration: {...home.worldConfiguration, sections: [{
            id:'hall', name:'Hall', coverage:'blind', confirmed:true, occupancyPolicy:'infer_from_portals',
          }]},
          occupancy: [{homeId: home.summary.id, sectionId: 'hall', name: 'Hall', kind: 'indoor', classification: 'indoor',
            coverage:'blind', count: request.count, confidence: 'confirmed', inferredOccupancyEnabled: true, updatedAt: '2026-01-01T00:00:00Z'}],
        }));
      });
      process.send({observed: true});
      return;
    }
    const reply = await app.inject(request);
    process.send({status: reply.statusCode, body: reply.body});
  });
  process.send({code: generateTotp(owner.totpSecret), recovery: owner.recoveryCode});
  await new Promise(resolve => process.once('disconnect', resolve));
} finally {
  await app.close();
}
