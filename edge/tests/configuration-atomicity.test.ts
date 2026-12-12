import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {EdgeRuntime} from '../runtime.js';
import {EdgeStore} from '../services/store.js';
import {SecretStore} from '../services/secret-store.js';

for (const operation of ['calibrate', 'remove', 'consent', 'light'] as const) {
  for (const failure of ['catalog', 'revision', 'event', 'receipt'] as const) {
    test(`${operation} rolls back ${failure} failure and replays an exact retry after reopen`, async t => {
      const directory = mkdtempSync(join(tmpdir(), 'lumen-configuration-atomic-'));
      const path = join(directory, 'db');
      let store = new EdgeStore(path);
      const secrets = new SecretStore(join(directory, 'secrets'), Buffer.alloc(32, 5).toString('base64'));
      let runtime = new EdgeRuntime({edgeId: 'edge', store, secrets});
      const request = () => {
        if (operation === 'calibrate') return runtime.calibrateCamera('home', 'camera', [
          {imageX:0,imageY:0,worldX:0,worldZ:0}, {imageX:100,imageY:0,worldX:1,worldZ:0},
          {imageX:0,imageY:100,worldX:0,worldZ:1}, {imageX:100,imageY:100,worldX:1,worldZ:1},
        ], 0, [0,0,1], 'atomic-command', 0);
        if (operation === 'remove') return runtime.removeCamera('home', 'camera', 'atomic-command', 0);
        if (operation === 'consent') return runtime.setCameraCloudFallback('home', 'camera', true, 'atomic-command', 0);
        return runtime.updateLight('home', 'light', {outside: true}, 'atomic-command', 0);
      };
      try {
        runtime.upsertHome({id:'home',name:'Home'});
        await secrets.set('synthetic', JSON.stringify({stream_uri: 'rtsp://camera/live'}));
        store.upsertCamera({homeId:'home',id:'camera',name:'Camera',sourceKind:'rtsp',sourceAddress:'rtsp://camera',
          secretRef:'synthetic',state:'offline',calibrated:false,cloudFallbackAllowed:false,
          cloudFallbackActive:false,sampleFps:5,observedAt:0});
        store.upsertLight({homeId:'home',id:'light',name:'Light',entityId:'light.fixture',zoneIds:[],outside:false,
          allowInferredOccupancy:false,managed:false,desiredOn:false,reportedState:'off',overrideMode:'auto',
          connected:true,lastReason:'none',observedAt:0});
        const snapshot = () => ({home:store.home('home'),camera:store.camera('home','camera'),
          calibration:store.calibration('home','camera'),light:store.light('home','light'),events:store.pendingEvents()});
        const before = snapshot();
        const method = failure === 'receipt' ? 'recordCommand' : failure === 'event' ? 'appendEvent' :
          failure === 'revision' ? 'upsertHome' : operation === 'calibrate' ? 'upsertCamera' :
          operation === 'remove' ? 'removeCamera' : operation === 'consent' ? 'upsertCamera' : 'upsertLight';
        const mocked = t.mock.method(store, method, () => { throw new Error('Injected statement failure'); });
        await assert.rejects(request(), /Injected statement failure/);
        mocked.mock.restore();
        assert.deepEqual(snapshot(), before);
        assert.equal(store.commandResult('atomic-command'), undefined);
        const record = store.recordCommand.bind(store);
        let writes = 0;
        t.mock.method(store, 'recordCommand', (...args: Parameters<EdgeStore['recordCommand']>) => {
          if (++writes > 1) throw new Error('Persistence unavailable after commit');
          record(...args);
        });
        const result = await request();
        const after = snapshot();
        assert.equal(after.home?.configRevision, 1);
        assert.deepEqual(await request(), result);
        assert.deepEqual(snapshot(), after);
        runtime.stop(); store.close();
        store = new EdgeStore(path); runtime = new EdgeRuntime({edgeId:'edge',store,secrets});
        assert.deepEqual(await request(), result);
        assert.deepEqual(snapshot(), after);
      } finally { runtime.stop(); store.close(); rmSync(directory,{recursive:true,force:true}); }
    });
  }
}
