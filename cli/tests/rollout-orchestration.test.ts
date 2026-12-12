import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

// Execute the actual orchestrator in a child process. Only Docker is simulated;
// filesystem cleanup and signal handlers run normally in an isolated directory.
async function run(options: {stage?: string; signal?: string; keep?: boolean;
  lateSuccess?: boolean; failure?: string; cleanupFailure?: boolean; previousState?: boolean;
  otherProject?: boolean; project?: string} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lumen-rollout-signals-'));
  try {
    const project = options.project ?? 'lumensight-rollout-e2e';
    const runtime = join('.runtime', 'project-' + project);
    const other = join('.runtime', 'project-other', 'state.key');
    if (options.previousState) {
      await mkdir(join(root, runtime), {recursive: true});
      await writeFile(join(root, runtime, 'previous'), 'earlier debug run');
    }
    if (options.otherProject) {
      await mkdir(join(root, '.runtime', 'project-other'), {recursive: true});
      await writeFile(join(root, other), 'retained debug key');
    }
    await copyFile(new URL('../../../e2e/rollout/orchestrate.mjs', import.meta.url), join(root, 'orchestrate.mjs'));
    await writeFile(join(root, 'probe.mjs'), `
      import childProcess from 'node:child_process';
      import {EventEmitter} from 'node:events';
      import {syncBuiltinESMExports} from 'node:module';
      import {writeFileSync, existsSync} from 'node:fs';
      const options=${JSON.stringify(options)};
      const events=[];let downs=0;let signalled=false;
      childProcess.spawn=(_command,args)=>{
        const stage=args[0]==='info'?'info':args[3];
        const name=stage==='down'?(++downs===1?'initial-down':'cleanup'):stage;
        events.push({kind:'command',name,args});
        const child=new EventEmitter();let exited=false;
        const finish=(code,signal)=>{if(!exited){exited=true;events.push({kind:'exit',name});child.emit('exit',code,signal);}};
        child.kill=()=>{events.push({kind:'kill',name});queueMicrotask(()=>finish(options.lateSuccess?0:null,options.lateSuccess?null:'SIGTERM'));return true;};
        setTimeout(()=>{
          if(name===options.stage&&!signalled){signalled=true;events.push({kind:'signal',name});process.emit(options.signal??'SIGINT');process.emit(options.signal??'SIGINT');}
          setTimeout(()=>finish(options.failure===name?7:options.cleanupFailure&&name==='cleanup'?8:0,null),5);
        },1);
        return child;
      };
      syncBuiltinESMExports();
      const runtime=${JSON.stringify(runtime)};
      process.once('exit',()=>writeFileSync('result.json',JSON.stringify({
        events, runtimeExists:existsSync(runtime), previousState:existsSync(runtime+'/previous'),
        stateKey:existsSync(runtime+'/state.key'), otherKey:existsSync(${JSON.stringify(other)})
      })));
      await import('./orchestrate.mjs');
    `);
    const result = spawnSync(process.execPath, [join(root, 'probe.mjs')], {
      cwd: root, encoding: 'utf8', timeout: 10_000, windowsHide: true,
      env: {...process.env, COMPOSE_PROJECT_NAME: options.project ?? '', LUMEN_E2E_KEEP_STACK: options.keep ? '1' : '0'},
    });
    assert.equal(result.error, undefined);
    const record = JSON.parse(await readFile(join(root, 'result.json'), 'utf8')) as {
      events: {kind: string; name: string; args?: string[]}[]; runtimeExists: boolean; previousState: boolean; stateKey: boolean; otherKey: boolean;
    };
    return {...result, ...record};
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  for (const stage of ['info', 'initial-down', 'build', 'up', 'run', 'cleanup']) {
    test(`rollout ${signal} during ${stage} stops stages and awaits cleanup`, async () => {
      const result = await run({signal, stage});
      assert.equal(result.status, 130, result.stderr);
      assert.doesNotMatch(result.stdout, /E2E passed/);
      assert.equal(result.runtimeExists, false);
      const at = result.events.findIndex(event => event.kind === 'signal');
      assert.ok(at >= 0);
      const laterCommands = result.events.slice(at + 1).filter(event => event.kind === 'command');
      assert.ok(laterCommands.every(event => event.args?.includes('down')));
      assert.equal(laterCommands.length, ['info', 'initial-down', 'cleanup'].includes(stage) ? 0 : 1);
      assert.equal(result.events.filter(event => event.kind === 'kill').length, stage === 'cleanup' ? 0 : 1);
      const last = result.events.at(-1);
      assert.equal(last?.kind, 'exit', 'cleanup child must finish before process exit');
    });
  }
}

test('cancelled rollout cannot resume when interrupted child reports success', async () => {
  const result = await run({stage: 'build', lateSuccess: true});
  assert.equal(result.status, 130);
  assert.doesNotMatch(result.stdout, /E2E passed/);
  assert.equal(result.events.some(event => event.name === 'up'), false);
});

test('KEEP_STACK preserves debug state on cancellation without continuing stages', async () => {
  const result = await run({stage: 'build', keep: true});
  assert.equal(result.status, 130);
  assert.equal(result.runtimeExists, true);
  assert.equal(result.events.some(event => event.name === 'cleanup' || event.name === 'up'), false);
  assert.doesNotMatch(result.stdout, /E2E passed/);
});

test('normal rollout succeeds only after cleanup; command failure never succeeds', async () => {
  const success = await run();
  assert.equal(success.status, 0, success.stderr);
  assert.match(success.stdout, /E2E passed/);
  assert.equal(success.runtimeExists, false);
  assert.deepEqual(success.events.filter(event => event.kind === 'command').map(event => event.name),
    ['info', 'initial-down', 'build', 'up', 'run', 'stop', 'run', 'up', 'run', 'cleanup']);
  const failure = await run({failure: 'build'});
  assert.equal(failure.status, 1);
  assert.doesNotMatch(failure.stdout, /E2E passed/);
  assert.equal(failure.runtimeExists, false);
  assert.equal(failure.events.some(event => event.name === 'up'), false);
});

for (const failure of ['info', 'initial-down']) {
  test('rollout preserves earlier runtime data when ' + failure + ' fails', async () => {
    const result = await run({failure, previousState: true});
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /E2E passed/);
    assert.equal(result.previousState, true);
    assert.deepEqual(result.events.filter(event => event.kind === 'command').map(event => event.name),
      failure === 'info' ? ['info'] : ['info', 'initial-down']);
  });
}

test('failed final teardown retains recovery material and fails the rollout', async () => {
  const result = await run({failure: 'cleanup'});
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /E2E passed/);
  assert.equal(result.stateKey, true);
  assert.equal(result.events.at(-1)?.name, 'cleanup');
});

test('rollout reports phase and cleanup failures together', async () => {
  const result = await run({failure: 'build', cleanupFailure: true});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Docker compose build failed \(7\)/);
  assert.match(result.stderr, /Docker compose down failed \(8\)/);
  assert.equal(result.stateKey, true);
});

test('interrupted rollout reports failed cleanup and preserves its exit status', async () => {
  const result = await run({stage: 'up', cleanupFailure: true});
  assert.equal(result.status, 130);
  assert.match(result.stderr, /Docker compose down failed \(8\)/);
  assert.equal(result.stateKey, true);
});

test('rollout only removes state for its own Compose project', async () => {
  const result = await run({project: 'independent-run_2', otherProject: true});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.runtimeExists, false);
  assert.equal(result.otherKey, true);
});

test('an invalid Compose project name is rejected before invoking Docker', async () => {
  const result = await run({project: 'bad/name', otherProject: true});
  assert.equal(result.status, 1);
  assert.equal(result.events.length, 0);
  assert.equal(result.otherKey, true);
});
