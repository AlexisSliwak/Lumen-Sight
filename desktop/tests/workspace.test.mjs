import assert from 'node:assert/strict';
import {test} from 'node:test';
import {reviewCalibration} from '../../shared/calibration-input.ts';
import {exportStatus, liveGroups} from '../../shared/live-status.ts';

test('live searches combine status, name and ID without exposing other snapshot fields', () => {
  const camera = {id:'porch', name:'East entry', state:'degraded', calibrated:true, source:'private-host'};
  const lamp = {id:'west', entityId:'light.desk', displayName:'Office lamp', connected:true,
    desiredOn:true, reportedState:'off', overrideMode:'auto'};
  const snapshot = {
    edge:{state:'online'}, cameras:[camera],
    lights:[{...lamp, id:'east', entityId:'light.desk2', reportedState:'on'}, lamp],
    occupancy:[{sectionId:'north', name:'Covered patio', count:0, confidence:'uncertain'}],
    zones:[{id:'desk-volume', name:'Work surface', transition:'pending_off', reasons:['direct_visibility']}],
  };
  const find = (query, issues = false) => liveGroups(snapshot, issues, query);
  const filtered = find('  LAMP   light.desk  OFF  ', true);
  assert.equal(filtered.count, 3, 'total flagged readings do not depend on the text query');
  assert.equal(filtered.rows.length, 1);
  assert.match(filtered.rows[0].title, /1 of 2/);
  assert.equal(filtered.rows[0].readings[0].open.target, 'west');
  assert.equal(find('feed porch').rows[0].readings[0].name, 'East entry');
  assert.equal(find('uncertain north').rows[0].readings[0].name, 'Covered patio');
  assert.equal(find('direct desk-volume').rows[0].readings[0].zoneId, 'desk-volume');
  assert.deepEqual(find('desk-volume', true).rows, []);
  assert.deepEqual(find('private-host').rows, []);
  assert.deepEqual(find('    '), liveGroups(snapshot, false));
  assert.doesNotMatch(exportStatus(snapshot), /private-host|light\.desk|desk-volume/);
  assert.deepEqual(snapshot.lights.map(l => l.id), ['east','west']);
});

test('Issues only retains floor-only fits, pending calibration and online cameras with no frame', () => {
  const camera = {name:'Entrance', state:'online', calibrated:true, eyeCalibrated:true, lastFrameAt:'2026-01-01T00:00:00Z'};
  const snapshot = {lights:[], zones:[], occupancy:[], cameras:[
    {...camera, id:'ready'}, {...camera, id:'floor', eyeCalibrated:false},
    {...camera, id:'pending', calibrationStatus:'queued'}, {...camera, id:'absent', lastFrameAt:null},
  ]};
  const flagged = liveGroups(snapshot, true);
  assert.equal(flagged.count, 3);
  assert.deepEqual(flagged.rows[0].readings.map(r => [r.open.target, r.issue]), [
    ['floor','Needs eye height'], ['pending','Awaiting calibration'], ['absent','No frame reported'],
  ]);
  assert.equal(flagged.rows[0].readings[0].values[1], 'Floor only');
  assert.equal(flagged.rows[0].readings[1].values[1], 'Ready · queued');
});

test('a section can have uncertain coverage even when its count is confirmed', () => {
  const section = {sectionId:'patio', name:'Patio', count:1, confidence:'confirmed', coverageUncertain:true};
  const snapshot = {lights:[], zones:[], cameras:[], occupancy:[section]};
  const readings = liveGroups(snapshot, true, 'coverage').rows[0].readings;
  assert.equal(readings[0].issue, 'Check coverage');
  assert.deepEqual(readings[0].values, ['1', 'confirmed']);
  section.coverageUncertain = false;
  assert.deepEqual(liveGroups(snapshot, true).rows, []);
});

test('an unknown eye height or rejected replacement never looks like a successful eye-height fit', () => {
  const camera = {state:'online', calibrated:true, lastFrameAt:'2026-01-01T00:00:00Z'};
  const snapshot = {lights:[], zones:[], occupancy:[], cameras:[
    {...camera, id:'unknown', name:'Hall', eyeCalibrated:null},
    {...camera, id:'retained', name:'Patio', eyeCalibrated:false, calibrationStatus:'rejected'},
  ]};
  const {count, rows} = liveGroups(snapshot, true);
  assert.equal(count, 2);
  assert.deepEqual(rows[0].readings.map(r => r.values[1]), ['Eye height unconfirmed', 'Floor only · rejected']);
});

const floor = '0 0 0 0\r\n640, 0, 1, 0, 2\r\n0\t640\t0\t1\r\n640 640 1 1 2';
const raised = '10 20 0 0 2.5\n20 30 0 1 3\n30 40 1 0 4';
const check = (points, height = '2', forward = '1, 0, -1') => reviewCalibration(points, height, forward);

test('calibration preview uses absolute world height and accepts floor-only or complete marker sets', () => {
  const ground = check(floor);
  assert.equal(ground.problem, '');
  assert.deepEqual([ground.ground, ground.raised], [4, 0]);
  const complete = check(floor + '\n' + raised);
  assert.equal(complete.problem, '');
  assert.deepEqual([complete.ground, complete.raised], [4, 3]);
  assert.deepEqual(complete.forwardWorld, [1, 0, -1]);
  assert.deepEqual(complete.correspondences[0], {imageX:0, imageY:0, worldX:0, worldZ:0});
  assert.deepEqual(complete.correspondences[4], {imageX:10, imageY:20, worldX:0, worldZ:0, worldY:2.5});
  assert.equal(check(Array(64).fill(floor).join('\n')).problem, '');
  assert.match(check(Array(65).fill(floor).join('\n')).problem, /256/);
});

test('calibration feedback identifies the first bad row and respects height and vector boundaries', () => {
  assert.match(check('1 2 3 4').problem, /four floor/);
  assert.match(check(floor + '\n10 20 1 2 2.1').problem, /three raised/);
  assert.match(check(floor + '\n10 20 1 2 1.9').problem, /Marker 5.*below/);
  for (const line of ['-1 0 1 1', '0 641 1 1', 'Infinity 0 1 1', '0 NaN 1 1']) {
    assert.match(check(floor + '\n' + line).problem, /Marker 5.*640/);
  }
  for (const line of ['0 0', '10 10 2', '10 10 NaN 3', '1,2,,4', '1 2 3 4 5 6']) {
    assert.match(check(floor + '\n' + line).problem, /Marker 5.*world/);
  }
  assert.deepEqual(check('100 200').pixels, [{x:100, y:200, index:0}], 'a new click can be drawn before its row is complete');
  for (const value of ['', '2 3', 'NaN']) assert.match(check(floor, value).problem, /floor height/);
  for (const value of ['', '0 0 0', '0.0009 0 0', '0 0 1 4', '1 NaN 0']) {
    assert.match(check(floor, '2', value).problem, /forward/);
  }
  assert.equal(check(floor, '2', '0.001 0 0').problem, '');
});
