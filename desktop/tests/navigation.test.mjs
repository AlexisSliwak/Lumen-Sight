import assert from 'node:assert/strict';
import {test} from 'node:test';
import {exportStatus, liveGroups} from '../../shared/live-status.ts';
import {destinations, searchDestinations} from '../src/destinations.ts';
import {allReadings, pinLimit, readingKey, scopeReadings, togglePin} from '../src/pinned-readings.ts';

const page = {signedIn:true, home:'north'};
const views = [{key:'lights', label:'Lights'}, {key:'cameras', label:'Cameras'}];
const fixture = {homeId:'north', id:'abc', displayName:'Kitchen', entityId:'light.stove', reportedState:'off',
  connected:true, desiredOn:true, overrideMode:'auto'};
const sample = {
  homeId:'north', home:{id:'north'}, edge:{state:'online'}, lights:[fixture],
  cameras:[{homeId:'north', id:'abc', name:'Kitchen', state:'offline', calibrated:true}],
  zones:[{homeId:'north', id:'abc', name:'Table', transition:'on', reasons:[]}],
  occupancy:[{homeId:'north', sectionId:'abc', name:'Kitchen', count:1, confidence:'high'}],
};

test('search ranks exact IDs then names then prefixes across the entire inventory', () => {
  const partial = Array.from({length:10000}, (_, i) =>
    ({...fixture, displayName:'ABC lamp ' + i, id:'abc-' + i, entityId:'light.stove' + i}));
  const items = destinations(views, page, {...sample, lights:[...partial,
    {...fixture, id:'cupboard', displayName:'ABC', entityId:'light.cupboard'}, fixture]});
  const matches = searchDestinations(items, '  ABC ', 'light');
  assert.equal(matches.length, 10002);
  assert.deepEqual(matches.slice(0, 4).map(r => r.label), ['Kitchen','ABC','ABC lamp 0','ABC lamp 1']);
  assert.equal(searchDestinations(items, 'Light.stove', 'all')[0].label, 'Kitchen');
  assert.deepEqual(searchDestinations(items, 'KITchen   fixture stove', 'all').map(r => r.label), ['Kitchen']);
  assert.deepEqual(searchDestinations(items, '', 'view').map(r => r.label), ['Lights','Cameras']);
  assert.equal(searchDestinations(items, 'kitchen', 'zone').length, 0);
  assert.deepEqual(searchDestinations(items, 'abc', 'section')[0].destination, {kind:'section', home:'north', id:'abc'});
});

test('only property selection actions and objects in the signed-in property become destinations', () => {
  const rows = [
    {title:'Studio', actions:[{key:'select', target:'west', label:'Open'}]},
    {title:'Secret', actions:[{key:'inviteOwner', target:'east', label:'Invite'}]},
  ];
  const homes = destinations(views, {...page, home:'', rows}, sample);
  assert.deepEqual(homes.map(r => r.label), ['Lights','Cameras','Studio']);
  assert.equal(searchDestinations(homes, 'west', 'property')[0].destination.action.target, 'west');
  for (const state of [{...page, signedIn:false}, {...page, home:'south'}, undefined]) {
    assert.equal(destinations(views, state, sample).length, views.length);
  }
  assert.equal(destinations(views, page, {...sample, home:{id:'other'}}).length, views.length);
  const mixed = {...sample, lights:[{...fixture, homeId:'other'}]};
  assert.equal(searchDestinations(destinations(views, page, mixed), '', 'light').length, 0);
});

test('pins distinguish object types and replacement fixtures without carrying readings forward', () => {
  const keys = liveGroups(sample, false).rows.map(r => readingKey(r.readings[0]));
  assert.equal(new Set(keys).size, 4);
  const pinned = togglePin(allReadings, keys[2]);
  const include = item => pinned.pins.has(readingKey(item));
  const visible = liveGroups(sample, true, 'kitchen', include);
  assert.equal(visible.count, 2, 'the property issue total is independent of the view');
  assert.deepEqual(visible.rows.map(r => r.readings[0].issue), ['Mismatch']);
  assert.equal(liveGroups(sample, false, 'not a match', include).rows.length, 0);
  assert.equal(JSON.parse(exportStatus(sample)).groups.length, 4);
  for (const light of [{...fixture, homeId:'other'}, {...fixture, entityId:'light.replacement'}]) {
    const {rows, missing} = scopeReadings({...sample, lights:[light]}, pinned.pins);
    assert.deepEqual([...missing], [keys[2]]);
    assert.equal(liveGroups(rows, false, '', include).rows.length, 0);
  }
  const restored = scopeReadings({...sample, lights:[{...fixture, reportedState:'on', displayName:'Hob'}]}, pinned.pins);
  assert.equal(restored.missing.size, 0);
  const current = liveGroups(restored.rows, false, '', include).rows[0].readings[0];
  assert.equal(current.name, 'Hob');
  assert.equal(current.issue, '');
  assert.equal(liveGroups(restored.rows, true, '', include).rows.length, 0);
});

test('a full set of pins stays bounded and clearing the last pin releases the filter', () => {
  let view = allReadings;
  for (let i=0; i<pinLimit; i++) view = togglePin(view, 'fixture-' + i);
  assert.equal(togglePin(view, 'extra'), view);
  assert.equal(view.pins.size, pinLimit);
  const filtered = {...view, pinnedOnly:true, query:'lamp'};
  const cleared = [...view.pins].reduce(togglePin, filtered);
  assert.deepEqual(cleared, {...allReadings, query:'lamp'});
  assert.equal(allReadings.pins.size, 0);
});
