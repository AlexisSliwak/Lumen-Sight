// Compiled in memory by verify.cjs. Only this test bundle redirects the
// renderer transport. No account, controller or physical services are used.
import {createRoot} from 'react-dom/client';
import type {Dashboard, RoomPlan, RuntimeSnapshot, SightReport} from '../src/contracts';
import {Room} from '../src/room';

type Trial = 'live' | 'empty' | 'no-eye' | 'legacy' | 'offline' | 'old-sight' | 'stale-plan' | 'lost-feedback' | 'missing-credential' | 'viewer';
declare global {
  interface Window {
    roomProbe: Pick<Dashboard, 'readiness' | 'plan' | 'sight'>;
    tryRoom: (trial: Trial) => void;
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
window.roomProbe = {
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
    const blockers = trial === 'lost-feedback' ? ['managed_fixture_unavailable']
      : trial === 'missing-credential' && onDevice ? ['camera_credentials_unavailable'] : [];
    return {homeId, ...revision, activeLease:true, canActivate:!blockers.length, blockers};
  },
};

const mount = document.createElement('div');
mount.className = 'scroll';
mount.setAttribute('aria-busy', 'false');
document.body.replaceChildren(mount);
const root = createRoot(mount);
window.tryRoom = value => {
  trial = value;
  const snapshot: RuntimeSnapshot = {
    homeId, ...revision, lifecycle:'shadow',
    home:{id:homeId, ...revision, householdId:'test', name:'Studio · test fixture',
      lifecycle:'shadow', appliedLifecycle:'shadow', lifecycleStatus:'applied',
      role:trial === 'viewer' ? 'viewer' : 'owner', createdAt:stamp, updatedAt:stamp},
    edge:{id:'controller', homeId, state:'online', lastSeenAt:stamp, leaseExpiresAt:null, version:null, architecture:null},
    cameras:[{id:'C1', name:'Wall', homeId, state:'online', sourceKind:'rtsp', profile:'manual',
      calibrated:true, eyeCalibrated:true, reprojectionError:0.8, cloudInferenceEnabled:false, inferenceFps:5, lastFrameAt:stamp}],
    lights:fixtureIds.map((id,i) => ({
      id, homeId, entityId:'light.' + id, displayName:i ? 'Reading lamp' : 'Pendant',
      classification:'indoor', zoneIds, inferredOccupancyEligible:false, managed:true,
      desiredOn:true, reportedState:trial === 'lost-feedback' ? 'unknown' : i ? 'off' : 'on',
      connected:trial !== 'lost-feedback', overrideMode:'auto', lastReason:'direct_visibility', observedAt:stamp,
    })),
    zones:zoneIds.map((id,i) => ({id,homeId,name:id,sectionId:'room',active:!i,
      transition:i ? 'off' : 'on',reasons:i ? [] : ['direct_visibility']})),
    occupancy:[],
  };
  const key = trial === 'lost-feedback' || trial === 'offline' ? 'live' : trial;
  root.render(<Room key={key} snapshot={snapshot} connection={trial === 'offline' ? 'reconnecting' : 'live'}
    act={action => {mount.dataset.actionTarget = action.target ?? '';}}/>);
};
window.tryRoom('live');
