import type {Action, RuntimeSnapshot, WorkspacePage} from './contracts';
import {matchWords} from '../../shared/live-status.ts';

type ObjectLink = {kind: 'light' | 'zone' | 'camera' | 'section'; home: string; id: string; entity?: string};
export type Destination = {kind: 'view'; action: Action} | ObjectLink;
export const categories = {all:'All', view:'Views', property:'Properties', light:'Lights', zone:'Zones', camera:'Cameras', section:'Sections'};
export type Category = keyof typeof categories;
type Result = {
  label: string; detail: string; iconKey: string; destination: Destination;
  category: Category; identifiers: string[];
};

export function destinations(items: Action[], page?: WorkspacePage, snapshot?: RuntimeSnapshot): Result[] {
  const list = items.map((action): Result => ({
    label:action.label, detail:'', iconKey:action.key, destination:{kind:'view', action}, category:'view', identifiers:[],
  }));
  if (!page?.signedIn) return list;
  if (!page.home) {
    for (const row of page.rows ?? []) {
      const action = row.actions?.find(a => a.key === 'select' && a.target);
      if (action?.target) list.push({label:row.title, detail:'Property · ' + action.target, iconKey:'homes',
        destination:{kind:'view', action}, category:'property', identifiers:[action.target]});
    }
    return list;
  }
  if (snapshot?.homeId !== page.home || snapshot.home.id !== page.home) return list;
  const add = (kind: ObjectLink['kind'], home: string, id: string, label: string, iconKey: string, title: string, entity?: string) => {
    if (home !== page.home) return;
    const identifiers = entity && entity !== id ? [entity, id] : [id];
    list.push({label, detail:[title, ...identifiers].join(' · '), iconKey,
      destination:{kind, home, id, ...(entity ? {entity} : {})}, category:kind, identifiers});
  };
  for (const l of snapshot.lights) add('light', l.homeId, l.id, l.displayName, 'lights', 'Fixture', l.entityId);
  for (const z of snapshot.zones) add('zone', z.homeId, z.id, z.name, 'overview', 'Zone');
  for (const c of snapshot.cameras) add('camera', c.homeId, c.id, c.name, 'cameras', 'Camera');
  for (const s of snapshot.occupancy) add('section', s.homeId, s.sectionId, s.name, 'occupancy', 'Section');
  return list;
}

// Search the entire catalogue before paging. Keep ties in the order the operator saw on open.
export function searchDestinations(items: Result[], query: string, category: Category) {
  const term = query.trim().toLowerCase();
  const matches = matchWords(term);
  const exactIds: Result[] = [], exactNames: Result[] = [], prefixes: Result[] = [], rest: Result[] = [];
  for (const item of items) {
    if (category !== 'all' && category !== item.category) continue;
    if (!term) { rest.push(item); continue; }
    const name = item.label.toLowerCase();
    if (item.identifiers.some(id => id.toLowerCase() === term)) exactIds.push(item);
    else if (name === term) exactNames.push(item);
    else if (name.startsWith(term)) prefixes.push(item);
    else if (matches(item.label + ' ' + item.detail)) rest.push(item);
  }
  return [...exactIds, ...exactNames, ...prefixes, ...rest];
}
