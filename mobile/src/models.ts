import { boolean, choice, integer, list, object, string } from "./validation";
import type { ActivationReason, ZoneTransition } from "../../shared/contracts";
import { cameraIssue } from "../../shared/camera-health";
import { autoReturns, isOverrideUntil } from "../../shared/light-overrides";
import { parseOccupancyCorrections } from "../../shared/occupancy";
import { fromWire } from "../../shared/wire";
function observed(value: unknown): number | null {
  if (value === undefined || value === null || value === 0) return null;
  const timestamp = typeof value === "string" ? Date.parse(value) : value;
  if (
    typeof timestamp !== "number" ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0 ||
    timestamp > 8_640_000_000_000_000
  )
    throw new Error("Invalid observation time.");
  return timestamp;
}
const modes = ["draft", "shadow", "active", "degraded"] as const;
function receipt(v: Record<string, unknown>) {
  return {
    ...(v.applied_lifecycle == null ? {} : { applied: choice(v.applied_lifecycle, modes) }),
    ...(v.applied_config_revision == null ? {} : { appliedRevision: integer(v.applied_config_revision) }),
    ...(v.lifecycle_status == null ? {} : {
      lifecycleStatus: choice(v.lifecycle_status, ["unconfirmed", "queued", "applied", "rejected"]),
    }),
    ...(typeof v.lifecycle_error === "string" && /^[a-z0-9_]{1,80}$/.test(v.lifecycle_error)
      ? { lifecycleError: v.lifecycle_error } : {}),
  };
}
function scoped(item: unknown, home: string) {
  const value = object(item);
  if (value.home_id !== undefined && value.home_id !== home)
    throw new Error("Runtime data belongs to another property.");
  return value;
}
type AssignedZone = {id?: string; name: string} & (
  {transition: ZoneTransition; reasons: ActivationReason[]} | {transition?: undefined}
);

function zoneReports(value: unknown, home: string, knownNames?: ReadonlyMap<string, string>) {
  const reports = new Map<string, AssignedZone>();
  let names: Map<string, string> | undefined;
  for (const item of list(value ?? [])) {
    const zone = scoped(item, home);
    const id = string(zone.id ?? zone.zone_id);
    if (reports.has(id)) throw new Error("Duplicate zone report.");
    const name = zone.name == null ? knownNames?.get(id) ?? id : string(zone.name);
    if (zone.name != null) (names ??= new Map<string, string>()).set(id, name);
    reports.set(id, {
      id, name,
      transition: choice(zone.transition, ["off", "turning_on", "on", "pending_off"]),
      reasons: list(zone.reasons ?? []).map(reason =>
        choice(reason, ["direct_visibility", "blind_occupancy", "manual_override"])),
    });
  }
  return {reports, names: names ?? knownNames};
}

function assignedZones(light: Record<string, unknown>, zones: ReturnType<typeof zoneReports>): AssignedZone[] {
  // Older responses can contain display names alone. A name is never proof of an ID match.
  if (light.zone_ids == null) return list(light.zone_names ?? []).map(name => ({name: string(name)}));
  return list(light.zone_ids).map(value => {
    const id = string(value);
    return zones.reports.get(id) ?? {id, name: zones.names?.get(id) ?? id};
  });
}
export type Home = ReturnType<typeof parseHome>;
export type Runtime = ReturnType<typeof parseRuntime>;
export function parseHome(value: unknown) {
  const v = object(value);
  return {
    id: string(v.home_id ?? v.id),
    ...(v.household_id == null ? {} : {householdId: string(v.household_id)}),
    name: string(v.name),
    role: choice(v.role, ["owner", "manager", "viewer"]),
    lifecycle: choice(v.lifecycle, modes),
    ...receipt(v),
    edgeOnline: v.edge_online === true,
  };
}
export function parseRuntime(value: unknown, knownNames?: ReadonlyMap<string, string>) {
  const v = object(value),
    homeId = string(v.home_id),
    home = v.home === undefined ? undefined : parseHome(v.home),
    edge = scoped(v.edge, homeId);
  if (home && home.id !== homeId)
    throw new Error("Runtime summary belongs to another property.");
  const zones = zoneReports(v.zones, homeId, knownNames);
  const edgeId = edge.id ?? edge.edge_id;
  const corrections = parseOccupancyCorrections(fromWire(v.occupancy_corrections));
  const pairingExpiresAt = observed(edge.pairing_expires_at);
  return {
    homeId,
    ...(corrections.length ? {corrections} : {}),
    // Keep current reports even when no fixture references the zone. Cached names alone are not readings.
    ...(zones.reports.size ? {zoneReports: zones.reports} : {}),
    ...(zones.names && {zoneNames: zones.names}),
    ...(home ? {home} : {}),
    lifecycle: choice(v.lifecycle, modes),
    ...receipt(v),
    worldRevision: integer(v.world_revision),
    configRevision: integer(v.config_revision),
    eventSequence: integer(v.event_sequence),
    edge: {
      ...(edgeId == null || edgeId === "" ? {} : {id: string(edgeId)}),
      online: boolean(edge.online ?? edge.connected),
      state: string(edge.state ?? edge.diagnostic ?? "unknown"),
      observedAt: observed(edge.last_seen ?? edge.last_seen_at ?? edge.observed_at_unix_ms),
      ...(edge.lease_expires_at == null ? {} : { expiresAt: observed(edge.lease_expires_at) }),
      ...(pairingExpiresAt === null ? {} : { pairingExpiresAt }),
    },
    cameras: list(v.cameras).map((item) => {
      const c = scoped(item, homeId);
      const processing = c.cloud_inference_active ?? c.cloud_fallback_active;
      const state = choice(c.state ?? c.connection, [
        "discovering", "connecting", "online", "degraded", "offline", "auth_error",
      ]);
      const healthIssue = state === "online" ? null : cameraIssue(c.health_issue);
      return {
        id: string(c.camera_id ?? c.id),
        name: string(c.name),
        state,
        ...(healthIssue && {healthIssue}),
        calibrated: boolean(c.calibrated),
        observedAt: observed(c.last_frame_at),
        ...(c.last_frame_at == null ? {} : { frameStale: false }),
        ...(c.last_health_at == null ? {} : { healthAt: observed(c.last_health_at) }),
        ...(c.eye_calibrated == null ? {} : { eyeCalibrated: boolean(c.eye_calibrated) }),
        ...(c.calibration_status == null ? {} : {
          calibration: choice(c.calibration_status, ["queued", "applied", "rejected"]),
        }),
        ...(typeof c.calibration_error === "string" && /^[a-z0-9_]{1,80}$/.test(c.calibration_error)
          ? { calibrationError: c.calibration_error } : {}),
        cloudEnabled: boolean(
          c.cloud_fallback_enabled ?? c.cloud_inference_enabled,
        ),
        cloudActive: processing == null ? null : boolean(processing),
      };
    }),
    lights: list(v.lights).map((item) => {
      const l = scoped(item, homeId);
      if (l.override_until != null && !isOverrideUntil(l.override_until)) throw new Error("Invalid override end.");
      return {
        ...(l.override_id != null && {overrideId: string(l.override_id)}),
        ...(l.override_until != null && {overrideUntil: l.override_until}),
        ...(l.wall_switch_return != null && {wallSwitchReturn: choice(l.wall_switch_return, autoReturns)}),
        id: string(l.light_id ?? l.fixture_id ?? l.id),
        name: string(l.display_name ?? l.name),
        observedAt: observed(l.observed_at ?? l.observed_at_unix_ms),
        ...(l.managed == null ? {} : { managed: boolean(l.managed) }),
        ...(l.entity_id ? { entity: string(l.entity_id) } : {}),
        reported: choice(l.reported ?? l.reported_state, [
          "on",
          "off",
          "unknown",
          "unavailable",
        ]),
        desiredOn: boolean(l.desired_on),
        connected: boolean(l.connected),
        mode: choice(l.mode ?? l.override_mode, [
          "auto",
          "forced_on",
          "forced_off",
          "external_override",
        ]),
        classification: choice(
          l.classification ?? (l.outside ? "outdoor_property" : "indoor"),
          ["indoor", "outdoor_property"],
        ),
        inferred: boolean(l.inferred_occupancy_eligible),
        zones: assignedZones(l, zones),
        reason: typeof l.last_reason === "string" && l.last_reason ? l.last_reason : "none",
      };
    }),
    sections: list(v.occupancy).map((item) => {
      const s = scoped(item, homeId);
      const count = integer(s.count);
      const uncertainCount = s.uncertain_count == null ? undefined : integer(s.uncertain_count);
      if (uncertainCount !== undefined && uncertainCount > count)
        throw new Error("Uncertain count exceeds occupancy.");
      return {
        id: string(s.section_id),
        name: string(s.name),
        count,
        ...(uncertainCount === undefined ? {} : { uncertainCount }),
        ...(s.coverage_uncertain == null ? {} : { coverageUncertain: boolean(s.coverage_uncertain) }),
        ...(s.coverage == null ? {} : { coverage: choice(s.coverage, ["covered", "partial", "blind"]) }),
        ...(s.inferred_occupancy_enabled == null ? {} : { inferred: boolean(s.inferred_occupancy_enabled) }),
        uncertain: s.uncertain === true || s.confidence === "uncertain",
        outdoor: s.outdoor === true || s.classification === "outdoor_property",
      };
    }),
  };
}

/** Age observations without advancing protocol counters or claiming a new event. */
export function observeFreshness(runtime: Runtime, now: number): {runtime: Runtime; nextAt?: number} {
  const { edge } = runtime;
  const expiry = edge.expiresAt ?? (edge.observedAt == null ? null : edge.observedAt + 60_000);
  const stale = expiry !== null && (expiry <= now || expiry > now + 120_000);
  const contact = edge.online || edge.state === "degraded";
  const disconnected = stale && contact;
  const pairing = edge.state === "pairing" ? edge.pairingExpiresAt : undefined;
  const offerExpired = pairing !== undefined && pairing <= now;
  let nextAt = expiry !== null && !stale && contact ? expiry : undefined;
  if (pairing !== undefined && !offerExpired) nextAt = pairing;
  let changed = false;
  const cameras = runtime.cameras.map(camera => {
    const frame = camera.observedAt;
    const frameStale = frame !== null && (stale || !contact || frame + 60_000 <= now || frame > now + 60_000);
    if (frame !== null && !frameStale) nextAt = Math.min(nextAt ?? Infinity, frame + 60_000);
    const health = camera.healthAt;
    let cloudActive = camera.cloudActive;
    if (cloudActive !== null) {
      if (stale || !contact || edge.expiresAt == null || health == null ||
          health + 60_000 <= now || health > now + 60_000) {
        cloudActive = null;
      } else nextAt = Math.min(nextAt ?? Infinity, health + 60_000);
    }
    if (cloudActive === camera.cloudActive && frameStale === (camera.frameStale ?? false)) return camera;
    changed = true;
    return {...camera, cloudActive, frameStale};
  });
  if (!disconnected && !changed && !offerExpired) return {runtime, nextAt};
  const status = {...edge};
  delete status.pairingExpiresAt;
  return {runtime: {
    ...runtime,
    ...(disconnected || offerExpired ? {edge: {...status, online: false, state: offerExpired ? "unpaired" : "expired"}} : {}),
    ...(changed ? {cameras} : {}),
  }, nextAt};
}
