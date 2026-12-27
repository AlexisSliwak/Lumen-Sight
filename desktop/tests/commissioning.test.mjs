import assert from 'node:assert/strict';
import {test} from 'node:test';
import {reviewCalibration} from '../../shared/calibration-input.ts';
import {
  changeMarker, classificationReview, duplicateMarker, markerCoordinates, markerIssue, markerLine, markerStart,
} from '../src/commissioning.ts';

const survey = ' \n  12 34 0 1 \n\t110,  125 , 0.75, -1.25,\t3  \n25 24 2 1\n';
const rows = reviewCalibration(survey, '2', '1 0 0').rows;

test('coordinate corrections preserve mixed separators, precision and the surrounding survey', () => {
  const marker = markerCoordinates(rows[1]);
  assert.deepEqual(marker, {imageX:'110', imageY:'125', worldX:'0.75', worldZ:'-1.25', worldY:'3'});
  assert.equal(markerLine(marker, rows[1]), rows[1]);
  assert.equal(markerStart(survey, 0), survey.indexOf('12 34'));
  assert.equal(markerStart(survey, 1), survey.indexOf('\t110'));
  const replacement = markerLine({...marker, worldY:'3.750'}, rows[1]);
  assert.equal(changeMarker(survey, rows, 1, replacement), survey.replace('\t3  ', '\t3.750  '));
  assert.equal(markerLine({...marker, worldY:''}, rows[1]), '\t110,  125 , 0.75, -1.25  ');
  assert.equal(markerLine({...markerCoordinates(rows[0]), worldY:'2'}, rows[0]), '12 34 0 1 2 ');
  const comma = '12, 34, 0, 1';
  assert.equal(markerLine({...markerCoordinates(comma), worldY:'2'}, comma), comma + ', 2');
});

test('every point in a full survey can be edited independently, including the first and last rows', () => {
  const lines = Array.from({length:256}, (_, i) => '\t' + [i, 640 - i, i / 4, -i].join(i % 2 ? ',\t' : '  ') + ' ');
  const text = ' \n' + lines.join('\n') + '\n\n';
  const {rows} = reviewCalibration(text, '0', '1 0 0');
  for (const [index, row] of rows.entries()) {
    const point = markerCoordinates(row);
    assert.equal(markerIssue(point, 0), undefined);
    assert.equal(markerLine(point, row), row);
    const revised = markerLine({...point, imageY:'300.5'}, row);
    const expected = lines.with(index, lines[index].replace(String(640 - index), '300.5'));
    assert.equal(changeMarker(text, rows, index, revised), ' \n' + expected.join('\n') + '\n\n');
  }
});

test('adding and removing a marker preserves the other lines, including blank margins', () => {
  assert.equal(changeMarker('', [], 0, '1 2 3 4'), '1 2 3 4');
  assert.equal(changeMarker(survey, rows, 3, '1 2 3 4'), survey + '1 2 3 4');
  const next = changeMarker(survey + ' \n', rows, 3, '1 2 3 4');
  assert.deepEqual(reviewCalibration(next, '2', '1 0 0').rows, [...rows, '1 2 3 4']);
  assert.equal(changeMarker(survey, rows, 0), survey.replace('  12 34 0 1 \n', ''));
  assert.equal(changeMarker(survey, rows, 1), survey.replace(rows[1] + '\n', ''));
  assert.equal(changeMarker(survey, rows, 2), survey.replace('25 24 2 1\n', ''));
  assert.equal(changeMarker('1 2 3 4', ['1 2 3 4'], 0), '');
  assert.equal(changeMarker(survey, rows, -1), survey);
  assert.equal(changeMarker(survey, rows, 4, '1 2 3 4'), survey);
  const full = Array(256).fill('1 2 3 4');
  const text = full.join('\n');
  assert.equal(changeMarker(text, full, 256, '5 6 7 8'), text);
  assert.equal(changeMarker(text, full, 255, '5 6 7 8'), text.replace(/1 2 3 4$/u, '5 6 7 8'));
  const tooMany = [...full, 'extra'];
  assert.equal(changeMarker(tooMany.join('\n'), tooMany, 1), tooMany.join('\n'));
});

test('guided entry validates each coordinate independently and never guesses a missing number', () => {
  const valid = markerCoordinates('0, 640, -1.25, +2.0');
  assert.equal(markerIssue(valid, 2), undefined);
  assert.equal(markerLine(valid), '0 640 -1.25 +2.0');
  for (const [field, input] of [['imageX','-0.001'], ['imageY','640.0001'], ['worldX',''],
    ['worldZ','  '], ['worldY','1.999'], ['worldY','Infinity'], ['worldX','0 1'], ['worldY','3,4']]) {
    assert.equal(markerIssue({...valid, [field]:input}, 2)?.field, field);
  }
  assert.equal(markerIssue({...valid, worldY:'2'}, 2), undefined);
  assert.equal(markerIssue({...valid, worldY:'-2'}, undefined), undefined);
  assert.equal(markerIssue(markerCoordinates('1,2,,4,5'), 0)?.field, 'worldX');
  assert.equal(markerIssue(markerCoordinates('1 2 3 4 5 6'), 0)?.field, 'worldY');
});

test('repeated pixels or positions are advisory, height aware and indexed by the original row', () => {
  const duplicate = text => duplicateMarker(reviewCalibration(text, '2', '1 0 0'));
  assert.deepEqual(duplicate('0 2 3 4\n-0 2.0 1 2'), {index:1, other:0, kind:'pixel'});
  assert.deepEqual(duplicate('0 2 3 4\n1 1 2 3\n4 5 3 4 2'), {index:2, other:0, kind:'world position'});
  assert.equal(duplicate('0 2 3 4\n1 1 3 4 3'), undefined, 'a raised marker above a ground marker is distinct');
  assert.equal(duplicate('broken\n0 1 2 3\n0 1 2 3'), undefined, 'the first malformed row takes priority');
});

test('outdoor inference requires an explicit matching location and permission', () => {
  for (const kind of ['indoor', 'outdoor_property']) {
    const disabled = classificationReview(kind, 'No');
    assert.equal(disabled.invalid, false);
    assert.match(disabled.detail, /cannot request this light/);
  }
  const conflict = classificationReview('indoor', 'Yes');
  assert.equal(conflict.invalid, true);
  assert.match(conflict.detail, /requires an outdoor fixture/);
  const enabled = classificationReview('outdoor_property', 'Yes');
  assert.equal(enabled.invalid, false);
  assert.match(enabled.detail, /In Auto/);
});
