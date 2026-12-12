import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {CaptureSpool} from '../services/capture.js';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-frame-assembly-'));
  const path = join(directory, 'db');
  const spool = new CaptureSpool(path, join(directory, 'frames'));
  spool.start('capture', 'home');
  const parts = [Buffer.from('first'), Buffer.alloc(512 * 1024, 73), Buffer.from('last')];
  for (const index of [2, 0, 1]) {
    const data = parts.at(index);
    if (!data) throw new Error('Missing fixture chunk.');
    spool.acceptChunk({captureId: 'capture', frameId: 'frame', frameSequence: 0,
      chunkIndex: index, chunkCount: parts.length, data,
      sha256: createHash('sha256').update(data).digest('hex')});
  }
  return {directory, path, spool, parts,
    file: join(directory, 'frames', 'capture', 'frame', '000001.chunk'),
    dispose: () => {spool.close(); rmSync(directory, {recursive: true, force: true});}};
}

test('frame assembly preserves chunk order and exact payload across restart', () => {
  const value = fixture();
  try {
    assert.deepEqual(value.spool.readFrame('capture', 'frame'), Buffer.concat(value.parts));
    const reopened = new CaptureSpool(value.path, join(value.directory, 'frames'));
    try { assert.deepEqual(reopened.readFrame('capture', 'frame'), Buffer.concat(value.parts)); }
    finally { reopened.close(); }
  } finally { value.dispose(); }
});

for (const damage of ['missing', 'truncated', 'grown', 'same-size damage', 'invalid-size', 'unsafe-total'] as const) {
  test(`frame assembly rejects ${damage} chunks without returning partial data`, () => {
    const value = fixture();
    try {
      if (damage === 'missing') rmSync(value.file);
      else if (damage === 'truncated') truncateSync(value.file, 2);
      else if (damage === 'grown') appendFileSync(value.file, 'extra');
      else if (damage === 'same-size damage') writeFileSync(value.file, Buffer.alloc(value.parts[1]!.length, 42));
      else {
        const db = new DatabaseSync(value.path);
        try { db.prepare('UPDATE capture_chunks SET size=? WHERE chunk_index=1').run(
          damage === 'invalid-size' ? -1 : Number.MAX_SAFE_INTEGER); }
        finally { db.close(); }
      }
      assert.throws(() => value.spool.readFrame('capture', 'frame'), /ENOENT|byte count|chunk size|checksum/iu);
    } finally { value.dispose(); }
  });
}

test('short reads are completed and mid-read truncation closes the descriptor', () => {
  const value = fixture();
  try {
    // Isolate builtin replacement so concurrent tests retain native fs.
    const source = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import {syncBuiltinESMExports} from 'node:module';
      const originalRead=fs.readSync, originalClose=fs.closeSync;
      let stop=false, calls=0, closed=0;
      fs.readSync=(fd,buffer,offset,length,position)=>{
        calls++; return stop ? 0 : originalRead(fd,buffer,offset,Math.min(length,4096),position);
      };
      fs.closeSync=(fd)=>{closed++;return originalClose(fd);};
      syncBuiltinESMExports();
      const {CaptureSpool}=await import(${JSON.stringify(new URL('../services/capture.js', import.meta.url).href)});
      const spool=new CaptureSpool(${JSON.stringify(value.path)},${JSON.stringify(join(value.directory, 'frames'))});
      try {
        calls=0; closed=0;
        assert.equal(spool.readFrame('capture','frame').length,524297);
        assert.ok(calls>3); assert.equal(closed,3);
        stop=true; assert.throws(()=>spool.readFrame('capture','frame'),/truncated/);
        assert.equal(closed,4);
      }finally{spool.close();}
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
  } finally { value.dispose(); }
});
