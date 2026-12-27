// Compiled in memory by verify.cjs. Only this test bundle redirects the
// renderer transport. No account, controller or physical services are used.
import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import type {Dashboard, Feed, RoomPlan, RuntimeSnapshot, SightReport} from '../src/contracts';
import {defaults} from '../../shared/preferences';
import {Room, type RoomSelection} from '../src/room';

type Trial = 'live' | 'remapped' | 'swapped' | 'forced' | 'empty' | 'no-eye' | 'legacy' | 'offline' | 'old-sight' | 'stale-plan' |
  'lost-feedback' | 'missing-lamp' | 'missing-pendant' | 'stale-check' | 'missing-credential' | 'viewer';
declare global {
  interface Window {
    roomProbe: Pick<Dashboard, 'readiness' | 'plan' | 'sight' | 'watch' | 'request' | 'pause' | 'settings' | 'watchSettings'>;
    openOfflineRoom: () => Promise<void>;
    syncPause: (confirmed: boolean) => void;
    removeLamp: () => void;
    tryRoom: (trial: Trial, change?: (room: RuntimeSnapshot) => Partial<RuntimeSnapshot>) => void;
    roomChecks: number;
  }
}

const homeId = 'test-property';
const stamp = '2026-01-12T15:00:00.000Z';
const revision = {worldRevision: 3, configRevision: 7, eventSequence: 9};
const zoneIds = ['Desk', 'Table'];
const fixtureIds = ['pendant', 'lamp'];
const plan: RoomPlan = {
  homeId, worldRevision: 3, installed: true, previousDigest: null,
  sections: [{id:'room', name:'Studio', floorId:'ground', confirmed:true,
    polygon:[[0,0,0],[9,0,0],[9,0,5],[0,0,5]]}],
  cameras: [{id:'C1', position:[0,2,2]}],
  zones: zoneIds.map((id,i) => ({
    id, sectionId:'room', confirmed:true, fixtureIds, onDelayMs:100, offDelayMs:2500,
    min:[6,0.7,1+2*i], max:[8,1.2,2+2*i],
  })),
};
let trial: Trial = 'live';
window.roomChecks = 0;
let stream: ((event: Feed) => void) | undefined;
let paused = false;
let firstPause = true;
let reviewedNewRevision = false;
function active(): RuntimeSnapshot {
  const previous = roomSnapshot();
  return {...previous, lifecycle:'active', home:{...previous.home, lifecycle:'active',
    appliedLifecycle:'active', appliedConfigRevision:revision.configRevision}};
}
window.roomProbe = {
  watchSettings() { return () => {}; },
  async settings() {
    return {value: defaults, askForUpdates: false, automaticDownloads: false, ready: false, phase: 'idle', progress: 0, info: null, warning: '', status: '',
      checkedAt: null, failure: false, notification: ''};
  },
  watch(listener) { stream = listener; return () => { stream = undefined; }; },
  async request({key, home, target}) {
    const room = active();
    const page = {home:homeId, title:'Studio', signedIn:true, role:room.home.role,
      revision:room.configRevision, endpoint:'https://test.invalid', homeName:room.home.name, navigation:[]};
    const state = {version:'0.9.0', page, snapshot:room};
    if (key === 'start') return {...state, connection:'stopped',
      page:{...page, home:'', rows:[{title:page.homeName, actions:[{key:'select', label:'Open', target:homeId}]}]}};
    if (key === 'select') return {...state, connection:'reconnecting'};
    if (key === 'cameras' || key === 'occupancy') {
      if (home !== homeId || target !== (key === 'cameras' ? 'C1' : 'room')) throw new Error('Invalid result');
      return {...state, connection:'reconnecting', page:{...page,
        rows:[{id:'other', title:'Other item'}, {id:target, title:key === 'cameras' ? 'Wall' : 'Reading area'}]}};
    }
    return {...state, connection:'reconnecting', localPause:paused ? 10 : null,
      page:{...page, failed:true, description:'Coordinator unavailable'}};
  },
  async pause(home, expected, edgeId) {
    if (home !== homeId || edgeId !== 'controller' || expected !== (reviewedNewRevision ? 9 : revision.configRevision)) {
      throw new Error('Wrong property, writer or revision');
    }
    if (firstPause) { firstPause = false; throw new Error('Local pause was not confirmed.'); }
    if (!reviewedNewRevision) { reviewedNewRevision = true; return {retryRevision: 9}; }
    paused = true;
    return {snapshot:active(), localPause:10};
  },
  async plan() { return {...plan, worldRevision:trial === 'stale-plan' ? 2 : 3}; },
  async sight(): Promise<SightReport> {
    if (trial === 'empty' || trial === 'no-eye') {
      // Existing controllers return a default zero even without a measured eye.
      return {worldRevision:3, ageMs:12, zones:zoneIds.map(zoneId => ({
        zoneId, state:trial === 'empty' ? 'empty' : 'uncertain', policy:'unknown',
        cameraId:null, origin:null, target:null, reflection:null, blockerId:null,
        calibrated:false, errorM:0,
      }))};
    }
    return {worldRevision:3, ageMs:trial === 'old-sight' ? 5100 : 12, zones: zoneIds.map((zoneId,i) => ({
      zoneId, state:i ? 'blocked' : 'clear', policy:trial === 'legacy' ? 'legacy' : 'reachable', calibrated:true,
      cameraId:'C1', origin:[1.3,1.62,2.5], target:[7,1,1.5+2*i], reflection:null,
      blockerId:i ? 'Partition' : null, errorM:trial === 'legacy' ? 0 : 0.03,
    }))};
  },
  async readiness(_homeId, onDevice) {
    ++window.roomChecks;
    const missing = trial === 'missing-lamp' || trial === 'missing-pendant' || trial === 'stale-check';
    const blockers = trial === 'lost-feedback' || missing ? ['managed_fixture_unavailable']
      : trial === 'missing-credential' && onDevice ? ['camera_credentials_unavailable'] : [];
    return {homeId, ...revision, activeLease:true, canActivate:!blockers.length, blockers,
      ...(trial === 'stale-check' ? {configRevision:6} : {}),
      ...(missing ? {affected:[{code:'managed_fixture_unavailable', kind:'light',
        id:trial === 'missing-pendant' ? 'pendant' : 'lamp'}]} : {}),
      ...(trial === 'missing-credential' && onDevice ? {affected:[
        {code:'camera_credentials_unavailable', kind:'camera', id:'C1'}]} : {}),
    };
  },
};

const mount = document.createElement('div');
mount.className = 'scroll';
mount.setAttribute('aria-busy', 'false');
document.body.replaceChildren(mount);
const root = createRoot(mount);
function roomSnapshot(): RuntimeSnapshot {
  return {
    homeId, ...revision, lifecycle:'shadow',
    home:{id:homeId, ...revision, householdId:'test', name:'Studio · test fixture',
      lifecycle:'shadow', appliedLifecycle:'shadow', lifecycleStatus:'applied',
      role:trial === 'viewer' ? 'viewer' : 'owner', createdAt:stamp, updatedAt:stamp},
    edge:{id:'controller', homeId, state:'online', lastSeenAt:stamp, leaseExpiresAt:null, version:null, architecture:null},
    cameras:[{id:'C1', name:'Wall', homeId, state:'online', sourceKind:'rtsp', profile:'manual',
      calibrated:true, eyeCalibrated:true, reprojectionError:0.8, cloudInferenceEnabled:false, inferenceFps:5, lastFrameAt:stamp}],
    lights:fixtureIds.map((id,i) => ({
      id, homeId, entityId:'light.' + id, displayName:i ? 'Reading lamp' : 'Pendant',
      classification:'indoor', zoneIds:trial === 'remapped' && id === 'lamp' ? ['Desk'] : zoneIds,
      inferredOccupancyEligible:false, managed:true,
      desiredOn:trial !== 'forced' || !i, reportedState:trial === 'lost-feedback' || trial === 'missing-' + id ? 'unknown'
        : trial === 'swapped' ? i ? 'on' : 'off' : i ? 'off' : 'on',
      connected:trial !== 'lost-feedback', overrideMode:trial === 'forced' && i ? 'forced_off' : 'auto',
      lastReason:'direct_visibility', observedAt:stamp,
    })),
    zones:zoneIds.map((id,i) => ({id,homeId,name:id,sectionId:'room',active:!i,
      transition:i ? 'off' : 'on',reasons:i ? [] : ['direct_visibility']})),
    occupancy:[{homeId, sectionId:'room', name:'Reading area', count:0, updatedAt:stamp,
      kind:'indoor', classification:'indoor', confidence:'confirmed', inferredOccupancyEnabled:false}],
  };
}

function TestRoom({snapshot, offline}: {snapshot: RuntimeSnapshot; offline: boolean}) {
  const [selection, selectObject] = useState<RoomSelection>();
  return <Room snapshot={snapshot} selection={selection} selectObject={selectObject}
    connection={offline ? 'reconnecting' : 'live'}
    act={action => {mount.dataset.actionKey = action.key; mount.dataset.actionTarget = action.target ?? '';}}/>;
}

window.tryRoom = (value, change) => {
  trial = value;
  const snapshot = roomSnapshot();
  const key = ['remapped','swapped','forced','lost-feedback','offline','missing-lamp','missing-pendant'].includes(trial) ? 'live' : trial;
  root.render(<TestRoom key={key} snapshot={{...snapshot, ...change?.(snapshot)}} offline={trial === 'offline'}/>);
};
window.tryRoom('live');

window.openOfflineRoom = async () => {
  root.unmount();
  trial = 'live';
  const app = document.createElement('div');
  app.id = 'app';
  document.body.replaceChildren(app);
  await import('../src/renderer');
};
window.removeLamp = () => {
  const snapshot = active();
  stream?.({type: 'snapshot', home: homeId, localPause: null, snapshot: {...snapshot, lights:snapshot.lights.slice(0,1)}});
};
window.syncPause = confirmed => {
  stream?.({type:'state', home:homeId, state:'live'});
  const prior = active();
  const snapshot: RuntimeSnapshot = confirmed ? {
    ...prior, eventSequence:11, configRevision:10, lifecycle:'shadow',
    home:{...prior.home, eventSequence:11, configRevision:10, lifecycle:'shadow',
      appliedLifecycle:'shadow', appliedConfigRevision:10},
  } : {...prior, eventSequence:10};
  stream?.({type:'snapshot', home:homeId, snapshot, localPause:confirmed ? null : 10});
};
