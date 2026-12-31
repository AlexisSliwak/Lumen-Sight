import type {RuntimeEvent, RuntimeSnapshot} from '../shared/contracts.js';
import {encodeLiveRuntimeEvent, encodeLiveSnapshot} from '../shared/protocol-v2.js';
import type {RuntimeHomeRecord} from './store.js';

interface EncodedFrame {
  readonly snapshot: RuntimeSnapshot;
  eventPayload?: Uint8Array;
  snapshotPayload?: Uint8Array;
}

// The binary contract omits viewer-specific home metadata. Device health,
// leases and pairing offers can expire without changing the stored home.
function sameEvidence(prior: RuntimeSnapshot, current: RuntimeSnapshot): boolean {
  return prior.homeId === current.homeId && prior.eventSequence === current.eventSequence &&
    prior.worldRevision === current.worldRevision && prior.configRevision === current.configRevision &&
    prior.lights === current.lights && prior.zones === current.zones && prior.occupancy === current.occupancy &&
    prior.occupancyCorrections === current.occupancyCorrections &&
    prior.edge.state === current.edge.state && prior.edge.pairingExpiresAt === current.edge.pairingExpiresAt &&
    prior.cameras.length === current.cameras.length &&
    current.cameras.every((camera, i) =>
      camera.cloudInferenceActive === prior.cameras[i]?.cloudInferenceActive);
}

/** Both buses deliver one event object to local listeners. Each socket must
 * authorize and re-evaluate time-sensitive evidence before entering here.
 * The repository detaches the returned bytes for the individual socket. */
export class LiveFrames {
  // Neither a slow socket's queued events nor a long-lived home should
  // retain old property snapshots or all previously encoded messages.
  readonly #frames = new WeakMap<RuntimeHomeRecord, WeakMap<RuntimeEvent, EncodedFrame>>();

  encode(home: RuntimeHomeRecord, event: RuntimeEvent, snapshot: RuntimeSnapshot, cursor: number) {
    const mismatch = snapshot.eventSequence !== event.sequence ||
      snapshot.worldRevision !== event.worldRevision || snapshot.configRevision !== event.configRevision;
    const resync = event.sequence !== cursor + 1 ? 'event_sequence_gap'
      : mismatch ? 'event_snapshot_mismatch' : undefined;
    let frames = this.#frames.get(home);
    if (!frames && Object.isFrozen(home)) {
      frames = new WeakMap();
      this.#frames.set(home, frames);
    }
    let frame = frames?.get(event);
    if (!frame || !sameEvidence(frame.snapshot, snapshot)) {
      frame = {snapshot};
      frames?.set(event, frame);
    }
    const payload = resync
      ? frame.snapshotPayload ??= encodeLiveSnapshot(snapshot)
      : frame.eventPayload ??= encodeLiveRuntimeEvent(event, snapshot);
    return {sequence: snapshot.eventSequence, resync, payload};
  }
}
