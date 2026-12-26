import type {RuntimeSnapshot} from '../../shared/contracts.js';

const HEALTH_MAX_AGE = 60_000;

function parseTime(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) ? stamp : undefined;
}

/** A quiet socket is not proof of a current writer or inference backend.
 * Return the same object when nothing aged out and the next real deadline
 * instead of polling the coordinator. Never manufacture an event sequence.
 */
export function observeFreshness(
  snapshot: RuntimeSnapshot,
  now: number,
): {snapshot: RuntimeSnapshot; nextAt: number | undefined} {
  const {edge} = snapshot;
  const lease = parseTime(edge.leaseExpiresAt);
  const expired = lease !== undefined && lease <= now;
  const changeEdge = expired && (edge.state === 'online' || edge.online === true);
  let nextAt = lease !== undefined && lease > now && edge.state === 'online' ? lease : undefined;
  let changed = false;
  const cameras = snapshot.cameras.map(camera => {
    if (camera.cloudInferenceActive == null) return camera;
    const health = parseTime(camera.lastHealthAt);
    if (edge.state !== 'online' || lease === undefined || expired || health === undefined ||
        health + HEALTH_MAX_AGE <= now) {
      changed = true;
      return {...camera, cloudInferenceActive: null};
    }
    const deadline = health + HEALTH_MAX_AGE;
    nextAt = nextAt === undefined ? deadline : Math.min(deadline, nextAt);
    return camera;
  });
  if (!changeEdge && !changed) return {snapshot, nextAt};
  return {
    nextAt,
    snapshot: {
      ...snapshot,
      ...(changeEdge ? {
        home: {...snapshot.home, edgeOnline: false},
        edge: {...edge, state: 'offline', online: false},
      } : {}),
      ...(changed ? {cameras} : {}),
    },
  };
}
