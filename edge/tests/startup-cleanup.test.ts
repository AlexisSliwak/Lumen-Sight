import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

for (const failure of ['tls', 'listen', 'token'] as const) {
  test(`edge startup ${failure} failure exits after stopping cloud retries`, {timeout:10000}, async () => {
    const directory = await mkdtemp(join(tmpdir(),'lumen-startup-cleanup-'));
    let connections = 0;
    const occupied = createServer(socket => { connections += 1; socket.destroy(); });
    await new Promise<void>(resolve => occupied.listen(0,'127.0.0.1',resolve));
    const address = occupied.address(); assert.ok(address && typeof address !== 'string');
    const environment: NodeJS.ProcessEnv = {...process.env};
    for (const key of Object.keys(environment)) if (key.startsWith('LUMEN_')) delete environment[key];
    Object.assign(environment,{NODE_ENV:'test',LUMEN_EDGE_SIMULATION:'true',LUMEN_EDGE_DATA_DIR:directory,
      LUMEN_EDGE_SECRET_KEY:Buffer.alloc(32,7).toString('base64'),LUMEN_EDGE_ID:'synthetic-edge',
      LUMEN_EDGE_SESSION_TOKEN:'synthetic-session',LUMEN_CLOUD_EDGE_URL:`ws://127.0.0.1:${address.port}`,
      LUMEN_EDGE_LOCAL_TOKEN:'synthetic-local',LUMEN_EDGE_HOST:'127.0.0.1',LUMEN_EDGE_PORT:String(address.port)});
    if (failure === 'tls') environment.LUMEN_EDGE_TLS_CERT_PATH = join(directory,'missing-cert');
    if (failure === 'token') delete environment.LUMEN_EDGE_LOCAL_TOKEN;
    const child = spawn(process.execPath,[fileURLToPath(new URL('../main.js',import.meta.url))],
      {env:environment,stdio:['ignore','pipe','pipe']});
    let stderr=''; child.stderr.on('data',chunk=>{stderr+=String(chunk);});
    let timedOut=false;
    const timeout=setTimeout(()=>{timedOut=true;child.kill();},4000);
    try {
      const code=await new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
      assert.equal(timedOut,false,stderr);
      assert.equal(code,1,stderr);
      assert.equal(connections,0,'startup failure must not launch cloud transport');
      assert.match(stderr,/LumenSight edge failed/);
      assert.match(stderr,failure==='tls'?/configured together/:failure==='token'?/LUMEN_EDGE_LOCAL_TOKEN/:/EADDRINUSE/);
    } finally {
      clearTimeout(timeout); child.kill();
      await new Promise<void>((resolve,reject)=>occupied.close(error=>error?reject(error):resolve()));
      await rm(directory,{recursive:true,force:true});
    }
  });
}

test('successful edge startup still closes its API and exits on shutdown', {timeout:10000}, async () => {
  const directory=await mkdtemp(join(tmpdir(),'lumen-startup-success-'));
  let ready=false;
  let connected=false;
  const cloud=createServer(socket=>{connected=true;socket.destroy();if(ready) child.kill('SIGTERM');});
  await new Promise<void>(resolve=>cloud.listen(0,'127.0.0.1',resolve));
  const address=cloud.address();assert.ok(address && typeof address!=='string');
  const environment: NodeJS.ProcessEnv={...process.env};
  for(const key of Object.keys(environment)) if(key.startsWith('LUMEN_')) delete environment[key];
  Object.assign(environment,{NODE_ENV:'test',LUMEN_EDGE_SIMULATION:'true',LUMEN_EDGE_DATA_DIR:directory,
    LUMEN_EDGE_SECRET_KEY:Buffer.alloc(32,7).toString('base64'),LUMEN_EDGE_LOCAL_TOKEN:'synthetic-local',
    LUMEN_EDGE_HOST:'127.0.0.1',LUMEN_EDGE_PORT:'0',LUMEN_EDGE_ID:'synthetic-edge',
    LUMEN_EDGE_SESSION_TOKEN:'synthetic-session',LUMEN_CLOUD_EDGE_URL:`ws://127.0.0.1:${address.port}`});
  const child=spawn(process.execPath,[fileURLToPath(new URL('../main.js',import.meta.url))],
    {env:environment,stdio:['ignore','pipe','pipe']});
  let stderr=''; child.stderr.on('data',chunk=>{stderr+=String(chunk);});
  let timedOut=false;
  const timeout=setTimeout(()=>{timedOut=true;child.kill();},4000);
  const closed=new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  child.stdout.on('data',chunk=>{if(String(chunk).includes(' listening on ')){ready=true;if(connected) child.kill('SIGTERM');}});
  try {
    const code=await closed;
    assert.equal(timedOut,false,stderr); assert.equal(ready,true,stderr);assert.equal(connected,true,'successful startup starts cloud transport');
    // Windows terminates the process directly; POSIX exercises the signal handler.
    if(process.platform!=='win32') assert.equal(code,0,stderr);
  } finally {
    clearTimeout(timeout);child.kill();
    await new Promise<void>((resolve,reject)=>cloud.close(error=>error?reject(error):resolve()));
    await rm(directory,{recursive:true,force:true});
  }
});

test('mounted TLS files are validated before a managed pairing code can be consumed', {timeout: 10_000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lumen-startup-pairing-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const cert = join(directory, 'controller.crt');
  const key = join(directory, 'controller.key');
  await writeFile(cert, 'invalid certificate');
  await writeFile(key, 'synthetic private value');
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('LUMEN_')));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../main.js', import.meta.url))], {
    env: {
      ...environment, NODE_ENV: 'test', LUMEN_EDGE_SIMULATION: 'true', LUMEN_EDGE_DATA_DIR: directory,
      LUMEN_EDGE_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'), LUMEN_EDGE_LOCAL_TOKEN: 'synthetic-token',
      LUMEN_EDGE_EXPECTED_HOME_ID: 'home-a', LUMEN_EDGE_PAIRING_CODE: 'synthetic-code',
      LUMEN_EDGE_TLS_CERT_PATH: cert, LUMEN_EDGE_TLS_KEY_PATH: key,
    },
    stdio: ['ignore', 'ignore', 'pipe'], timeout: 5_000,
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(code, 1, stderr);
  assert.match(stderr, /controller TLS certificate and private key/u);
  assert.doesNotMatch(stderr, /synthetic|LUMEN_CONTROL_PLANE_URL/u);
});
