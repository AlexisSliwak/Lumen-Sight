import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defaults} from '../../shared/preferences.ts';
import {activityNote, recordActivity} from '../src/application-updates.ts';

const release = {state:'available', version:'1.0.0', channel:'stable', notes:'private release text'};
const idle = {value:defaults, phase:'idle', info:null, ready:false, checkedAt:null, failure:false, status:''};
const offer = {...idle, info:release, checkedAt:20};
const empty = {entries:[]};

test('one check followed by an installer download records two results, never individual progress updates', () => {
  const checking = recordActivity(empty, {...idle, phase:'checking'}, 10);
  assert.equal(recordActivity(checking, {...offer, phase:'checking'}, 20), checking);
  const checked = recordActivity(checking, offer, 21);
  assert.equal(recordActivity(checked, offer, 22), checked);
  const downloading = recordActivity(checked, {...offer, phase:'downloading'}, 23);
  for (const progress of [0, 1, 50, 99, 100]) {
    assert.equal(recordActivity(downloading, {...offer, phase:'downloading', progress}, 24), downloading);
  }
  const done = recordActivity(downloading, {...offer, ready:true}, 25);
  assert.deepEqual(done.entries, [
    {at:25, result:'verified', channel:'stable', version:'1.0.0'},
    {at:20, result:'available', channel:'stable', version:'1.0.0'},
  ]);
  assert.equal(recordActivity(done, {...offer, phase:'verifying'}, 26), done);
  assert.equal(recordActivity(done, {...offer, phase:'installing', status:'/private/folder'}, 27), done);
  assert.equal(recordActivity(done, {...idle, ready:true, status:'Saved for later'}, 28), done);
});

test('a stopped or failed retry cannot borrow a previous check result, timestamp or release notes', () => {
  const checking = recordActivity(empty, {...offer, phase:'checking'}, 30);
  const stopped = recordActivity(checking, offer, 31);
  assert.deepEqual(stopped.entries, [{at:31, result:'checkStopped', channel:'stable'}]);
  const failure = {...offer, failure:true, status:'private error', warning:'private warning'};
  const failed = recordActivity(checking, failure, 32);
  assert.deepEqual(failed.entries, [{at:32, result:'checkFailed', channel:'stable'}]);
  for (const result of ['current', 'ahead', 'blocked', 'available']) {
    const retried = recordActivity(recordActivity(failed, {...offer, phase:'checking'}, 33),
      {...offer, checkedAt:34, info:{...release, state:result}}, 35);
    assert.deepEqual(retried.entries[0], {at:34, result, channel:'stable', version:'1.0.0'});
    assert.equal(retried.entries[1], failed.entries[0]);
    assert.doesNotMatch(JSON.stringify(retried), /private/);
  }
});

test('a channel change attributes an interrupted transfer to the original channel and never reports installation', () => {
  const downloading = recordActivity(empty, {...offer, phase:'downloading'}, 40);
  const failed = recordActivity(downloading, {...offer, failure:true, status:'/home/secret'}, 41);
  assert.deepEqual(failed.entries, [{at:41, result:'downloadFailed', channel:'stable', version:'1.0.0'}]);
  const switched = {...idle, value:{...defaults, channel:'nightly'}};
  const inFlight = recordActivity(downloading, {...switched, phase:'downloading'}, 42);
  const next = recordActivity(inFlight, {...switched, phase:'verifying'}, 43);
  assert.deepEqual(next.entries, [{at:43, result:'downloadStopped', channel:'stable', version:'1.0.0'}]);
  assert.equal(recordActivity(next, {...switched, ready:true}, 44), next);
  const note = activityNote([...next.entries, ...failed.entries]);
  assert.match(note, /Download stopped · Stable v1\.0\.0/);
  assert.match(note, /Download failed · Stable v1\.0\.0/);
  assert.doesNotMatch(note, /secret|private|41|43|installed/i);
});

test('activity stays bounded and clearing the displayed rows leaves a pending operation intact', () => {
  let log = empty;
  for (let i = 1; i <= 10; ++i) {
    log = recordActivity(log, {...idle, phase:'checking'}, i);
    log = recordActivity(log, {...offer, checkedAt:i}, i);
  }
  assert.deepEqual(log.entries.map(entry => entry.at), [10,9,8,7,6,5]);
  const pending = recordActivity(log, {...offer, phase:'downloading'}, 30);
  const cleared = {...pending, entries:[]};
  const done = recordActivity(cleared, {...offer, ready:true}, 31);
  assert.deepEqual(done.entries.map(entry => entry.result), ['verified']);
});
