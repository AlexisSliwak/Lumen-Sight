import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';

test('partial disk write failure removes unacknowledged bytes and allows an exact retry', () => {
  // A process-local replacement models partial write then error without filling
  // a real disk or changing fs for concurrent tests.
  const source = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    import {tmpdir} from 'node:os';
    import {join} from 'node:path';
    import {createHash} from 'node:crypto';
    const original=fs.writeFileSync;
    let failing=true;
    fs.writeFileSync=(path,data,options)=>{
      if(failing && String(path).endsWith('.chunk')){
        original(path,data.subarray(0,2),options);throw new Error('injected partial disk write');
      }
      return original(path,data,options);
    };
    syncBuiltinESMExports();
    const {CaptureSpool}=await import(${JSON.stringify(new URL('../services/capture.js', import.meta.url).href)});
    const root=fs.mkdtempSync(join(tmpdir(),'lumen-partial-write-test-'));
    const spool=new CaptureSpool(join(root,'db'),join(root,'frames'),{maxCaptureBytes:4,maxTotalBytes:4});
    try{
      spool.start('capture','home');const data=Buffer.from('1234');
      const input={captureId:'capture',frameId:'frame',frameSequence:0,chunkIndex:0,chunkCount:1,
        data,sha256:createHash('sha256').update(data).digest('hex')};
      assert.throws(()=>spool.acceptChunk(input),/injected partial disk write/);
      assert.deepEqual(spool.resume('capture').acknowledged,[]);
      assert.equal(fs.existsSync(join(root,'frames','capture','frame','000000.chunk')),false);
      failing=false;
      assert.equal(spool.acceptChunk(input).duplicate,false);
      assert.deepEqual(spool.readFrame('capture','frame'),data);
    }finally{spool.close();fs.rmSync(root,{recursive:true,force:true});}
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
});
