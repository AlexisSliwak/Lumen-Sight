import {ActivationIssues} from '../edge/services/activation-issues.js';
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
  blockers: ActivationIssues,
) {
  if (!light.managed && !light.zoneIds.length) return;
  const flag = (code: string) => blockers.add(code, 'light', light.id);
  if (light.managed && !light.zoneIds.length) flag('managed_light_unassigned');
  if (!index) {
    blockers.add('schema_v3_world_required');
    return;
  }
  const fixture = index.bindings.fixture(light);
  if (!fixture) {
    flag(fixture === null ? 'fixture_binding_ambiguous' : 'authored_fixture_missing');
    return;
  }
  if (fixture.entityBindingId !== light.entityId) flag('fixture_binding_mismatch');
  if (light.managed && !fixture.managed) flag('authored_fixture_unmanaged');
  const assigned = fixture.zoneIds.length > 1 ? new Set(fixture.zoneIds) : undefined;
  if (light.managed) {
    const count = light.zoneIds.length > 1 ? new Set(light.zoneIds).size : light.zoneIds.length;
    if (count !== (assigned?.size ?? fixture.zoneIds.length)) flag('fixture_zone_mapping_mismatch');
  }
  for (const id of light.zoneIds) {
    const zone = index.zones.get(id);
    if (!zone) {
      flag('authored_zone_missing');
      continue;
    }
    if (!zone.confirmed) flag('authored_zone_unconfirmed');
    const linked = assigned?.has(id) ?? fixture.zoneIds.includes(id);
    if (!linked || !index.includesFixture(zone.fixtureIds, fixture.id)) {
      flag('fixture_zone_mapping_mismatch');
    }
    if (!index.confirmedSections.has(zone.sectionId)) flag('zone_section_unconfirmed');
  }
  return fixture.id;
}

export function lightTopologyBlockers(
  world: AuthoredWorldConfiguration | null | undefined,
  light: LightRuntimeState,
): string[] {
  const blockers = new ActivationIssues();
  checkLight(light, world ? topology(world) : undefined, blockers);
  return blockers.report().blockers;
}

function checkWorld(home: ActivationHome, blockers: ActivationIssues): void {
  const world = home.worldConfiguration;
  if (!world) {
    blockers.add('schema_v3_world_required');
    return;
  }
  const index = topology(world, home.lights.length > 1);
  const calibrated = new Map<string, string>();
  let hasEyeFit = false;
  for (const camera of home.cameras) {
    const authored = index.bindings.camera(camera.id);
    if (camera.calibrationStatus === 'queued') blockers.add('camera_calibration_pending', 'camera', camera.id);
    if (authored?.calibration !== 'calibrated' || !camera.calibrated) {
      blockers.add('camera_calibration_incomplete', 'camera', camera.id);
      continue;
    }
    calibrated.set(authored.id, camera.id);
    if (camera.eyeCalibrated) hasEyeFit = true;
  }
  index.bindings.checkCatalog(home.cameras, home.lights, blockers);
  blockers.checkWorld(world, calibrated, hasEyeFit);

  const selected = new Set<string>();
  for (const light of home.lights) {
    if (!light.managed) continue;
    if (!light.connected || (light.reportedState !== 'on' && light.reportedState !== 'off')) {
      blockers.add('managed_fixture_unavailable', 'light', light.id);
    }
    const fixtureId = checkLight(light, index, blockers);
    if (fixtureId) selected.add(fixtureId);
  }
  for (const fixture of world.fixtures) {
    if (fixture.managed && !selected.has(fixture.id)) {
      blockers.add('managed_fixture_not_selected', 'model_fixture', fixture.id);
    }
  }
}

/** The same check powers the operator preview, activation and active world replacement. */
export function activationReadiness(
  home: ActivationHome,
  activeLease: boolean,
  replacing = false,
): ActivationReadiness {
  const blockers = new ActivationIssues();
  if (!activeLease) blockers.add('edge_lease_inactive');
  if (!replacing && (home.summary.lifecycle !== 'shadow' || home.summary.appliedLifecycle !== 'shadow')) {
    blockers.add('shadow_review_required');
  }
  checkWorld(home, blockers);
  const report = blockers.report();
  return {
    homeId: home.summary.id, worldRevision: home.summary.worldRevision,
    configRevision: home.summary.configRevision, activeLease,
    canActivate: !report.blockers.length, ...report,
  };
}
