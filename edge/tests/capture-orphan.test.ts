import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {CaptureSpool} from '../services/capture.js';

const options = {maxCaptureBytes: 8, maxTotalBytes: 8};
const data = Buffer.from('kept');
const input = {captureId: 'capture', frameId: 'kept', frameSequence: 0,
  chunkIndex: 0, chunkCount: 1, data, sha256: createHash('sha256').update(data).digest('hex')};

test('restart removes a chunk written before process exit but preserves acknowledged payloads', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-unindexed-crash-'));
  const database = join(root, 'db'), frames = join(root, 'frames');
  const initial = new CaptureSpool(database, frames, options);
  initial.start('capture', 'home'); initial.acceptChunk(input); initial.close();
  try {
    const source = `
      import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
      import {createHash} from 'node:crypto';
      const original=fs.writeFileSync;
      fs.writeFileSync=(path,data,options)=>{original(path,data,options);if(String(path).endsWith('.chunk'))process.exit(73);};
      syncBuiltinESMExports();
      const {CaptureSpool}=await import(${JSON.stringify(new URL('../services/capture.js', import.meta.url).href)});
      const spool=new CaptureSpool(${JSON.stringify(database)},${JSON.stringify(frames)},${JSON.stringify(options)});
      const data=Buffer.from('lost');spool.acceptChunk({captureId:'capture',frameId:'orphan',frameSequence:1,
        chunkIndex:0,chunkCount:1,data,sha256:createHash('sha256').update(data).digest('hex')});
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], {encoding: 'utf8'});
    assert.equal(child.status, 73, child.stderr);
    const orphan = join(frames, 'capture', 'orphan', '000000.chunk');
    assert.equal(existsSync(orphan), true);
    for (let retry = 0; retry < 2; retry++) {
      const spool = new CaptureSpool(database, frames, options);
      try {
        assert.equal(existsSync(orphan), false);
        assert.deepEqual(spool.readFrame('capture', 'kept'), data);
        assert.equal(spool.acceptChunk(input).duplicate, true);
        if (retry === 0) spool.acceptChunk({...input, frameId: 'next', frameSequence: 1});
        assert.throws(() => spool.acceptChunk({...input, frameId: 'full', frameSequence: 2}), /byte quota/u);
      } finally { spool.close(); }
    }
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('startup reconciliation preserves unrelated names, legacy roots and directory links', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumen-unindexed-layout-'));
  const database = join(root, 'db'), frames = join(root, 'frames');
  const spool = new CaptureSpool(database, frames, options);
  spool.start('capture', 'home'); spool.acceptChunk(input); spool.close();
  try {
    const directory = join(frames, 'capture', 'kept');
    const kept = ['notes.txt', '1.chunk', '0000001.chunk', '9007199254740992.chunk'];
    for (const name of kept) writeFileSync(join(directory, name), name);
    const orphan = join(directory, '000001.chunk'); writeFileSync(orphan, 'orphan');
    const legacy = join(frames, 'capture.expired-1-1', 'old');
    mkdirSync(legacy, {recursive: true}); writeFileSync(join(legacy, '000000.chunk'), 'legacy');
    const outside = join(root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, '000000.chunk'), 'outside');
    // Windows junctions need no symlink privilege and Dirent still reports a link.
    symlinkSync(outside, join(frames, 'capture', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const reopened = new CaptureSpool(database, frames, options);
    try {
      assert.equal(existsSync(orphan), false);
      for (const name of kept) assert.equal(readFileSync(join(directory, name), 'utf8'), name);
      assert.equal(readFileSync(join(legacy, '000000.chunk'), 'utf8'), 'legacy');
      assert.equal(readFileSync(join(outside, '000000.chunk'), 'utf8'), 'outside');
      assert.deepEqual(reopened.readFrame('capture', 'kept'), data);
    } finally { reopened.close(); }
  } finally { rmSync(root, {recursive: true, force: true}); }
});
