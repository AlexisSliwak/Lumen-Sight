import {LiveEnvelope, type RuntimeSnapshot} from './generated/lumen_v2';
import {parseRuntime, type Runtime} from './models';
import {overrideDetails} from '../../shared/light-overrides';
import {integer} from './validation';
import {ApiError, type Api} from './api';
const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;
interface BinarySocket extends WebSocket {
  binaryType: 'arraybuffer' | 'blob';
  readonly protocol: string;
}
function binarySocket(url: string, token: string, home: string): BinarySocket {
  // RN implements these standard WebSocket properties at runtime but omits them
  // from its current declaration. This adapter is the only assertion boundary.
  return new WebSocket(url, ['lumen.v2.protobuf'], {
    headers: {
      authorization: `Bearer ${token}`,
      'x-lumen-home-id': home,
      'x-lumen-api-version': '2',
    },
  }) as BinarySocket;
}
export function fromProto(v: RuntimeSnapshot, home: string, current?: Runtime): Runtime {
  if (
    v.homeId !== home ||
    !v.edge ||
    [v.edge, ...v.cameras, ...v.lights, ...v.occupancy, ...v.zones].some(
      (x) => x.homeId !== home,
    )
  )
    throw new Error('Invalid runtime home scope.');
  if (
    v.occupancy.some(
      (o) =>
        ![1, 2].includes(o.confidence) || ![1, 2].includes(o.classification),
    )
  )
    throw new Error('Invalid occupancy state.');
  const lifecycles = ['invalid', 'draft', 'shadow', 'active', 'degraded'];
  if (v.appliedLifecycle !== undefined && !lifecycles[v.appliedLifecycle])
    throw new Error('Invalid applied lifecycle.');
  // Binary reports omit zone names. Only reuse HTTP labels at the exact property revisions.
  const names = current?.homeId === home && current.worldRevision === v.worldRevision &&
    current.configRevision === v.configRevision ? current.zoneNames : undefined;
  return parseRuntime({
    home_id: home,
    lifecycle: lifecycles[v.lifecycle],
    applied_lifecycle: v.appliedLifecycle === undefined ? undefined : lifecycles[v.appliedLifecycle],
    applied_config_revision: v.appliedConfigRevision,
    lifecycle_status: v.lifecycleStatus,
    lifecycle_error: v.lifecycleError,
    world_revision: v.worldRevision,
    config_revision: v.configRevision,
    event_sequence: v.eventSequence,
    edge: {
      id: v.edge.edgeId,
      observed_at_unix_ms: v.edge.observedAtUnixMs,
      lease_expires_at: v.edge.leaseExpiresAtUnixMs,
      pairing_expires_at: v.edge.pairingExpiresAtUnixMs,
      online: v.edge.connected,
      state: v.edge.diagnostic || (v.edge.connected ? 'online' : 'offline'),
    },
    cameras: v.cameras.map((c) => ({
      id: c.cameraId,
      name: c.name,
      last_health_at: c.observedAtUnixMs,
      health_issue: c.diagnostic,
      last_frame_at: c.lastFrameAtUnixMs,
      eye_calibrated: c.eyeCalibrated,
      calibration_status: c.calibrationStatus,
      calibration_error: c.calibrationError,
      state: [
        'invalid',
        'discovering',
        'connecting',
        'online',
        'degraded',
        'offline',
        'auth_error',
      ][c.connection],
      calibrated: c.calibrated,
      cloud_inference_enabled: c.cloudInferenceEnabled,
      cloud_inference_active: c.cloudInferenceActive,
    })),
    zones: v.zones.map(z => ({
      id: z.zoneId,
      transition: ['invalid', 'off', 'turning_on', 'on', 'pending_off'][z.transition],
      reasons: z.activationReasons,
    })),
    lights: v.lights.map((l) => {
      const details = overrideDetails(l);
      return {
        override_id: details.overrideId,
        override_until: details.overrideUntil,
        wall_switch_return: details.wallSwitchReturn,
        id: l.lightId,
        name: l.name,
        observed_at_unix_ms: l.observedAtUnixMs,
        reported: ['invalid', 'off', 'on', 'unknown', 'unavailable'][l.reported],
        desired_on: l.desiredOn,
        connected: l.connected,
        managed: l.managed,
        entity_id: l.entityId,
        mode: ['invalid', 'auto', 'forced_on', 'forced_off', 'external_override'][
          l.overrideMode
        ],
        outside: l.outside,
        inferred_occupancy_eligible: l.inferredOccupancyEligible,
        zone_ids: l.zoneIds,
        last_reason: l.lastReason,
      };
    }),
    occupancy_corrections: v.occupancyCorrections,
    occupancy: v.occupancy.map((s) => ({
      section_id: s.sectionId,
      name: s.name,
      count: s.count,
      uncertain_count: s.uncertainCount,
      coverage_uncertain: s.coverageUncertain,
      coverage: s.coverage,
      inferred_occupancy_enabled: s.inferredOccupancyEnabled,
      uncertain: s.confidence !== 1,
      outdoor: s.classification === 2,
    })),
  }, names);
}
export function acceptFrame(data: unknown, current: Runtime): Runtime | null {
  if (!(data instanceof ArrayBuffer) && !(data instanceof Uint8Array))
    throw new Error('Expected binary live data.');
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length > 8 * 1024 * 1024) throw new Error('Live frame too large.');
  const envelope = LiveEnvelope.decode(bytes),
    payload = envelope.payload;
  if (envelope.homeId !== current.homeId || !payload)
    throw new Error('Invalid live envelope.');
  integer(envelope.sequence);
  if (payload.$case === 'ready') {
    if (payload.value.homeId !== current.homeId)
      throw new Error('Invalid ready scope.');
    return null;
  }
  if (payload.$case === 'resyncRequired') throw new Error('Snapshot required.');
  const event = payload.$case === 'runtimeEvent' ? payload.value : undefined;
  if (
    event &&
    (event.homeId !== current.homeId || event.sequence !== envelope.sequence)
  )
    throw new Error('Invalid event identity.');
  if (envelope.sequence < current.eventSequence ||
      (envelope.sequence === current.eventSequence && event)) return null;
  if (
    event &&
    (event.sequence !== current.eventSequence + 1 ||
      event.payload?.$case !== 'snapshot')
  )
    throw new Error('Live gap.');
  const wire =
    payload.$case === 'runtimeSnapshot'
      ? payload.value
      : event?.payload?.$case === 'snapshot'
        ? event.payload.value
        : undefined;
  if (!wire) throw new Error('Snapshot required.');
  const snapshot = fromProto(wire, current.homeId, current);
  if (
    snapshot.eventSequence !== envelope.sequence ||
    snapshot.worldRevision < current.worldRevision ||
    snapshot.configRevision < current.configRevision ||
    (event &&
      (event.worldRevision !== snapshot.worldRevision ||
        event.configRevision !== snapshot.configRevision))
  )
    throw new Error('Regressing or inconsistent revisions.');
  // Reconnect can refresh a lease at the same event cursor. Do not replay
  // configuration or light state under a duplicate event identity.
  if (envelope.sequence === current.eventSequence) {
    if (snapshot.worldRevision !== current.worldRevision || snapshot.configRevision !== current.configRevision)
      throw new Error('Configuration changed without a new event.');
    if (current.edge.state === 'pairing' && snapshot.edge.state === 'unpaired' &&
        !current.edge.id && !snapshot.edge.id && !snapshot.edge.online) return {...current, edge: snapshot.edge};
    if ((snapshot.edge.expiresAt ?? 0) <= (current.edge.expiresAt ?? 0)) return null;
    return {...current, edge: snapshot.edge};
  }
  return snapshot;
}
export function watch(
  api: Api,
  initial: Runtime,
  update: (value: Runtime) => void,
  status: (value: string) => void,
  denied?: (error: ApiError) => void,
): () => void {
  let stopped = false,
    current = initial,
    socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined,
    age: ReturnType<typeof setTimeout> | undefined;
  let recovering = false,
    needsSnapshot = false;
  let retryDelay = FIRST_RETRY_MS;
  let liveSince: number | undefined;
  const detach = () => {
    clearTimeout(age);
    socket = undefined;
    // A refused subscription can close immediately after opening. A quiet
    // home can also be healthy without delivering new events.
    if (liveSince !== undefined && performance.now() - liveSince >= MAX_RETRY_MS)
      retryDelay = FIRST_RETRY_MS;
    liveSince = undefined;
  };
  const close = () => {
    const old = socket;
    detach();
    if (old) {
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      old.onclose = null;
      old.close();
    }
  };
  const reconnect = (expired?: string) => {
    clearTimeout(retry);
    if (stopped) return;
    retry = setTimeout(() => {
      void connect(expired);
    }, retryDelay);
    retryDelay = Math.min(MAX_RETRY_MS, retryDelay * 2);
  };
  const rejected = (error: unknown, property = false) => {
    if (!(error instanceof ApiError) ||
        !(error.sessionRejected || (property && error.propertyRejected))) return false;
    stopped = true;
    status(error.sessionRejected ? 'Sign in again.' : 'Access to this property was revoked.');
    denied?.(error);
    return true;
  };
  async function resync() {
    if (recovering || stopped) return;
    const retryingHttp = needsSnapshot;
    if (!retryingHttp) status('Live updates paused');
    needsSnapshot = true;
    recovering = true;
    clearTimeout(retry);
    close();
    try {
      const value = await api.runtime(initial.homeId);
      if (!stopped) {
        if (
          value.homeId !== current.homeId ||
          value.eventSequence < current.eventSequence ||
          value.worldRevision < current.worldRevision ||
          value.configRevision < current.configRevision
        )
          throw new Error('Regressing recovery snapshot.');
        if (retryingHttp || value.eventSequence > current.eventSequence) retryDelay = FIRST_RETRY_MS;
        current = value;
        needsSnapshot = false;
        update(value);
      }
    } catch (error) {
      if (!stopped && !rejected(error, true)) status('Live updates paused. Retry refresh.');
    } finally {
      recovering = false;
      reconnect();
    }
  }
  async function connect(expired?: string) {
    if (stopped || recovering) return;
    if (needsSnapshot) {
      await resync();
      return;
    }
    try {
      const token = expired ? await api.token(true, expired) : await api.token();
      if (stopped) return;
      close();
      status('Connecting');
      const url =
        api.origin.replace(/^https:/, 'wss:') +
        `/api/v2/homes/${encodeURIComponent(initial.homeId)}/events?after_sequence=${current.eventSequence}`;
      const ws = binarySocket(url, token, initial.homeId);
      socket = ws;
      ws.binaryType = 'arraybuffer';
      age = setTimeout(() => {
        if (socket !== ws) return;
        retryDelay = FIRST_RETRY_MS;
        ws.close();
      }, 705_000);
      ws.onopen = () => {
        if (stopped || socket !== ws) return;
        if (ws.protocol !== 'lumen.v2.protobuf') {
          void resync();
          return;
        }
        liveSince = performance.now();
        status('Live');
      };
      ws.onmessage = (event) => {
        if (stopped || recovering || ws !== socket) return;
        try {
          const next = acceptFrame(event.data, current);
          if (next) {
            retryDelay = FIRST_RETRY_MS;
            current = next;
            update(next);
          }
        } catch {
          void resync();
        }
      };
      ws.onerror = () => {
        if (socket === ws) ws.close();
      };
      ws.onclose = (event) => {
        if (stopped || socket !== ws) return;
        detach();
        status('Live updates paused');
        if (event.code === 4403) {
          // The home stream also uses 4403 for expired access tokens. HTTP
          // distinguishes revoked access and refreshes a valid session on 401.
          void resync();
          return;
        }
        if (event.code === 4401) {
          void api
            .token(true, token)
            .then(() => reconnect())
            .catch((error: unknown) => {
              if (!stopped && !rejected(error)) reconnect(token);
            });
        } else reconnect();
      };
    } catch (error) {
      if (!stopped && !rejected(error)) {
        status('Live updates paused');
        reconnect(expired);
      }
    }
  }
  void connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    close();
  };
}
