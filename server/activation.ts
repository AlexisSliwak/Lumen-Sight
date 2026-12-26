import {WorldBindings} from '../edge/services/world-bindings.js';
import type {ActivationReadiness, LightRuntimeState} from '../shared/contracts.js';
import type {ActivationHome} from './store.js';
import type {AuthoredWorldConfiguration} from './world-configuration.js';

function topology(world: AuthoredWorldConfiguration, multipleLights = false) {
  const shared = new Map<readonly string[], Set<string>>();
  return {
    bindings: new WorldBindings(world),
    zones: new Map(world.zones.map((zone) => [zone.id, zone])),
    includesFixture(ids: readonly string[], fixtureId: string) {
      if (!multipleLights || ids.length <= 1) return ids.includes(fixtureId);
      let fixtures = shared.get(ids);
      if (!fixtures) {
        fixtures = new Set(ids);
        shared.set(ids, fixtures);
      }
      return fixtures.has(fixtureId);
    },
    confirmedSections: new Set(world.sections.filter((section) => section.confirmed).map((section) => section.id)),
  };
}

function checkLight(
  light: LightRuntimeState,
  index: ReturnType<typeof topology> | undefined,
  blockers: Set<string>,
) {
  if (!light.managed && !light.zoneIds.length) return;
  if (light.managed && !light.zoneIds.length) blockers.add('managed_light_unassigned');
  if (!index) {
    blockers.add('schema_v3_world_required');
    return;
  }
  const fixture = index.bindings.fixture(light);
  if (!fixture) {
    blockers.add(fixture === null ? 'fixture_binding_ambiguous' : 'authored_fixture_missing');
    return;
  }
  if (fixture.entityBindingId !== light.entityId) blockers.add('fixture_binding_mismatch');
  if (light.managed && !fixture.managed) blockers.add('authored_fixture_unmanaged');
  const assigned = fixture.zoneIds.length > 1 ? new Set(fixture.zoneIds) : undefined;
  if (light.managed) {
    const count = light.zoneIds.length > 1 ? new Set(light.zoneIds).size : light.zoneIds.length;
    if (count !== (assigned?.size ?? fixture.zoneIds.length)) blockers.add('fixture_zone_mapping_mismatch');
  }
  for (const id of light.zoneIds) {
    const zone = index.zones.get(id);
    if (!zone) {
      blockers.add('authored_zone_missing');
      continue;
    }
    if (!zone.confirmed) blockers.add('authored_zone_unconfirmed');
    const linked = assigned?.has(id) ?? fixture.zoneIds.includes(id);
    if (!linked || !index.includesFixture(zone.fixtureIds, fixture.id)) {
      blockers.add('fixture_zone_mapping_mismatch');
    }
    if (!index.confirmedSections.has(zone.sectionId)) blockers.add('zone_section_unconfirmed');
  }
  return fixture.id;
}

export function lightTopologyBlockers(
  world: AuthoredWorldConfiguration | null | undefined,
  light: LightRuntimeState,
): string[] {
  const blockers = new Set<string>();
  checkLight(light, world ? topology(world) : undefined, blockers);
  return [...blockers].sort();
}

function checkWorld(home: ActivationHome, blockers: Set<string>): void {
  const world = home.worldConfiguration;
  if (!world) {
    blockers.add('schema_v3_world_required');
    return;
  }
  const index = topology(world, home.lights.length > 1);
  if (!world.propertyBoundaryConfirmed) blockers.add('property_boundary_unconfirmed');
  if (world.sections.some((section) => !section.confirmed)) blockers.add('section_confirmation_incomplete');
  for (const conflict of index.bindings.conflicts(home.cameras, home.lights)) blockers.add(conflict);

  const calibrated = new Set<string>();
  let hasEyeFit = false;
  for (const camera of home.cameras) {
    const authored = index.bindings.camera(camera.id);
    if (camera.calibrationStatus === 'queued') blockers.add('camera_calibration_pending');
    if (authored?.calibration !== 'calibrated' || !camera.calibrated) {
      blockers.add('camera_calibration_incomplete');
      continue;
    }
    calibrated.add(authored.id);
    if (camera.eyeCalibrated) hasEyeFit = true;
  }
  if (!home.cameras.length || world.cameras.some((camera) => !calibrated.has(camera.id))) {
    blockers.add('camera_calibration_incomplete');
  }
  if (world.zones.length && !hasEyeFit) blockers.add('eye_calibration_required');

  const coverage = new Map<string, boolean>();
  for (const portal of world.portals) {
    const ready = portal.confirmed && portal.expectedCameraIds.length > 0 &&
      portal.expectedCameraIds.every((id) => calibrated.has(id));
    for (const id of [portal.fromSectionId, portal.toSectionId]) {
      coverage.set(id, ready && coverage.get(id) !== false);
    }
  }
  if (world.sections.some((section) =>
    section.occupancyPolicy === 'infer_from_portals' && !coverage.get(section.id))) {
    blockers.add('inferred_section_portal_coverage_incomplete');
  }

  const selected = new Set<string>();
  for (const light of home.lights) {
    if (!light.managed) continue;
    if (!light.connected || (light.reportedState !== 'on' && light.reportedState !== 'off')) {
      blockers.add('managed_fixture_unavailable');
    }
    const fixtureId = checkLight(light, index, blockers);
    if (fixtureId) selected.add(fixtureId);
  }
  if (world.fixtures.some((fixture) => fixture.managed && !selected.has(fixture.id))) {
    blockers.add('managed_fixture_not_selected');
  }
}

/** The same check powers the operator preview, activation and active world replacement. */
export function activationReadiness(
  home: ActivationHome,
  activeLease: boolean,
  replacing = false,
): ActivationReadiness {
  const blockers = new Set<string>();
  if (!activeLease) blockers.add('edge_lease_inactive');
  if (!replacing && (home.summary.lifecycle !== 'shadow' || home.summary.appliedLifecycle !== 'shadow')) {
    blockers.add('shadow_review_required');
  }
  checkWorld(home, blockers);
  return {
    homeId: home.summary.id, worldRevision: home.summary.worldRevision,
    configRevision: home.summary.configRevision, activeLease,
    canActivate: !blockers.size, blockers: [...blockers].sort(),
  };
}
