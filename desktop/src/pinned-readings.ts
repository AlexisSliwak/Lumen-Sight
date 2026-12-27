import type {RuntimeSnapshot} from './contracts';
import type {Reading} from '../../shared/live-status.ts';

export const pinLimit = 24;
export const allReadings = {issues:false, query:'', pinnedOnly:false, pins:new Set<string>(), returnTo:''};

// Types can share IDs, and a fixture can later be rebound to another Home Assistant entity.
function key(group: string, id: string | undefined, entity?: string) {
  const kind = group === 'lights' ? 'fixture' : group === 'cameras' ? 'camera' : group === 'occupancy' ? 'section' : 'zone';
  return kind + ' · ' + id + (entity ? ' · ' + entity : '');
}

export function readingKey(item: Reading) {
  return key(item.open?.key ?? 'zones', item.open?.target ?? item.zoneId, item.entityId);
}

export function togglePin(view: typeof allReadings, key: string) {
  const pins = new Set(view.pins);
  if (!pins.delete(key)) {
    if (pins.size >= pinLimit) return view;
    pins.add(key);
  }
  return {...view, pins, pinnedOnly:view.pinnedOnly && pins.size > 0};
}

export function scopeReadings(snapshot: RuntimeSnapshot, pins: ReadonlySet<string>) {
  const missing = new Set(pins);
  function include(home: string, group: string, id: string, entity?: string) {
    if (home !== snapshot.homeId || home !== snapshot.home.id) return false;
    if (missing.size) missing.delete(key(group, id, entity));
    return true;
  }
  const rows = {
    cameras:snapshot.cameras.filter(c => include(c.homeId, 'cameras', c.id)),
    occupancy:snapshot.occupancy.filter(s => include(s.homeId, 'occupancy', s.sectionId)),
    lights:snapshot.lights.filter(l => include(l.homeId, 'lights', l.id, l.entityId)),
    zones:snapshot.zones.filter(z => include(z.homeId, 'zones', z.id)),
  };
  return {rows, missing};
}
