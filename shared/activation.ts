import type {ActivationExample} from './contracts.js';

const activationSteps = new Map<string, string>([
  ['edge_lease_inactive', 'Connect the property controller'],
  ['schema_v3_world_required', 'Publish the property model'],
  ['property_boundary_unconfirmed', 'Confirm the property boundary'],
  ['section_confirmation_incomplete', 'Confirm every section'],
  ['zone_section_unconfirmed', 'Confirm the section containing each zone'],
  ['camera_binding_ambiguous', 'Resolve duplicate camera bindings'],
  ['camera_calibration_incomplete', 'Bind and calibrate each camera'],
  ['camera_credentials_unavailable', 'Reconnect the camera locally, then recalibrate it'],
  ['camera_calibration_pending', 'Wait for the camera calibration result'],
  ['eye_calibration_required', 'Calibrate eye height with raised points'],
  ['inferred_section_portal_coverage_incomplete', 'Confirm portal coverage for blind sections'],
  ['fixture_binding_ambiguous', 'Resolve duplicate light bindings'],
  ['fixture_binding_mismatch', 'Match the modeled light to its Home Assistant entity'],
  ['fixture_zone_mapping_mismatch', 'Match the zone assignments in Lights and the model'],
  ['managed_fixture_not_selected', 'Select every managed light in Home Assistant'],
  ['managed_fixture_unavailable', 'Restore device feedback for the managed lights'],
  ['managed_light_unassigned', 'Assign a zone to each managed light'],
  ['authored_fixture_missing', 'Add the missing fixture to the model'],
  ['authored_fixture_unmanaged', 'Confirm fixture management in the model'],
  ['authored_zone_missing', 'Add the missing zone to the model'],
  ['authored_zone_unconfirmed', 'Confirm the assigned zones'],
  ['shadow_review_required', 'Request Shadow and wait for confirmation'],
]);

export function activationStep(code: string) {
  return activationSteps.get(code) ?? code.replaceAll('_', ' ');
}

/** Optional examples are navigation hints. Only blocker codes determine eligibility. */
export function activationExamples(value: unknown, blockers: readonly string[]): ActivationExample[] {
  if (!Array.isArray(value)) return [];
  const byCode = new Map<string, ActivationExample[]>();
  const items: readonly unknown[] = value.slice(0, 72);
  for (const item of items) {
    if (!item || typeof item !== 'object' || !('kind' in item) || !('id' in item) || !('code' in item) ||
        'home_id' in item || 'homeId' in item) continue;
    const {kind, id, code} = item;
    if (kind !== 'camera' && kind !== 'light' && kind !== 'section' &&
        kind !== 'model_camera' && kind !== 'model_fixture') continue;
    if (typeof code !== 'string' || !blockers.includes(code) || typeof id !== 'string' ||
        !id.trim() || id.length > 256 || /[\u0000-\u001f\u007f]/u.test(id)) continue;
    const examples = byCode.get(code) ?? [];
    if (examples.length === 3 || examples.some(other => other.id === id && other.kind === kind)) continue;
    examples.push({code, kind, id});
    byCode.set(code, examples);
  }
  return [...byCode.values()].flat();
}
