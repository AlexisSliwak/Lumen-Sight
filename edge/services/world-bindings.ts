import type {ActiveWorldCamera, ActiveWorldConfiguration, ActiveWorldFixture} from '../managed-records.js';

interface CatalogLight {
  readonly id: string;
  readonly entityId: string;
}

/** Native observations name authored records. Physical adapters name catalog rows. */
export class WorldBindings {
  readonly #cameraAliases = new Map<string, ActiveWorldCamera | null>();
  readonly #fixtureIds = new Map<string, ActiveWorldFixture>();
  readonly #entityIds = new Map<string, ActiveWorldFixture | null>();

  constructor(readonly configuration: ActiveWorldConfiguration) {
    for (const camera of configuration.cameras) {
      this.#alias(this.#cameraAliases, camera.id, camera);
      this.#alias(this.#cameraAliases, camera.sourceBindingId, camera);
    }
    for (const fixture of configuration.fixtures) {
      this.#fixtureIds.set(fixture.id, fixture);
      this.#alias(this.#entityIds, fixture.entityBindingId, fixture);
    }
  }

  #alias<T>(map: Map<string, T | null>, id: string, definition: T): void {
    if (!id) return;
    map.set(id, map.has(id) && map.get(id) !== definition ? null : definition);
  }

  camera(cameraId: string): ActiveWorldCamera | null | undefined {
    return this.#cameraAliases.get(cameraId);
  }

  fixture(light: CatalogLight): ActiveWorldFixture | null | undefined {
    const byId = this.#fixtureIds.get(light.id);
    const byEntity = this.#entityIds.get(light.entityId);
    if (byEntity === null || (byId && byEntity && byId !== byEntity)) return null;
    return byId ?? byEntity;
  }

  conflicts(cameras: readonly {readonly id: string}[], lights: readonly CatalogLight[]): string[] {
    const conflicts = new Set<string>();
    const seenCameras = new Set<string>();
    for (const camera of cameras) {
      const definition = this.camera(camera.id);
      if (definition === null || (definition && seenCameras.has(definition.id))) {
        conflicts.add('camera_binding_ambiguous');
      }
      if (definition) seenCameras.add(definition.id);
    }
    const seenFixtures = new Set<string>();
    for (const light of lights) {
      const fixture = this.fixture(light);
      if (fixture === null || (fixture && seenFixtures.has(fixture.id))) {
        conflicts.add('fixture_binding_ambiguous');
      }
      if (fixture) seenFixtures.add(fixture.id);
    }
    return [...conflicts];
  }
}
