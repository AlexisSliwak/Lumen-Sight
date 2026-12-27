import type {ActiveWorldConfiguration} from '../managed-records.js';

const examplesPerCode = 3;

export interface ActivationExample {
  code: string;
  kind: 'camera' | 'light' | 'section' | 'model_camera' | 'model_fixture';
  id: string;
}

/** Report a few places to start without serializing the entire property or any bindings. */
export class ActivationIssues {
  readonly #codes = new Set<string>();
  readonly #examples = new Map<string, ActivationExample[]>();

  add(code: string, kind?: ActivationExample['kind'], id?: string): void {
    this.#codes.add(code);
    if (!kind || !id || id.length > 256 || /[\u0000-\u001f\u007f]/u.test(id)) return;
    const examples = this.#examples.get(code) ?? [];
    if (examples.length === examplesPerCode || examples.some(item => item.kind === kind && item.id === id)) return;
    examples.push({code, kind, id});
    this.#examples.set(code, examples);
  }

  report() {
    const blockers = [...this.#codes].sort();
    const affected = blockers.flatMap(code => this.#examples.get(code) ?? []).slice(0, 72);
    return affected.length ? {blockers, affected} : {blockers};
  }

  checkWorld(world: ActiveWorldConfiguration, calibrated: ReadonlyMap<string, string>, hasEyeFit: boolean): void {
    // Portals refer to model IDs. A repair opens the corresponding catalog camera.
    if (world.zones.length && !hasEyeFit) {
      const code = 'eye_calibration_required';
      this.add(code);
      for (const id of calibrated.values()) {
        this.add(code, 'camera', id);
        if (this.#examples.get(code)?.length === examplesPerCode) break;
      }
    }
    if (!world.propertyBoundaryConfirmed) this.add('property_boundary_unconfirmed');
    const inferred = new Map<string, boolean | undefined>();
    for (const section of world.sections) {
      if (!section.confirmed) this.add('section_confirmation_incomplete', 'section', section.id);
      if (section.occupancyPolicy === 'infer_from_portals') inferred.set(section.id, undefined);
    }
    if (!inferred.size) return;
    // At least one portal must be present, and every incident portal must be covered.
    for (const portal of world.portals) {
      const {fromSectionId, toSectionId, expectedCameraIds} = portal;
      if (!inferred.has(fromSectionId) && !inferred.has(toSectionId)) continue;
      const ready = portal.confirmed && expectedCameraIds.length > 0 && expectedCameraIds.every(id => calibrated.has(id));
      for (const id of [fromSectionId, toSectionId]) {
        if (inferred.has(id) && inferred.get(id) !== false) inferred.set(id, ready);
      }
    }
    for (const [id, covered] of inferred) {
      if (!covered) this.add('inferred_section_portal_coverage_incomplete', 'section', id);
    }
  }
}
