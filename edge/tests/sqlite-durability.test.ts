import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test, {type TestContext} from 'node:test';
import {CaptureSpool} from '../services/capture.js';
import {EdgeStore} from '../services/store.js';

function directory(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), 'lumen-durability-'));
  t.after(() => rmSync(path, {recursive: true, force: true}));
  return path;
}

/** Record the statements that decide when SQLite waits for the disk. */
function observe(t: TestContext) {
  const statements: string[] = [];
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    const words = sql.replaceAll(/\s+/gu, ' ').trim();
    if (/^(?:PRAGMA synchronous|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/u.test(words)) statements.push(words);
  });
  return (operation: () => void): string[] => {
    statements.length = 0;
    operation();
    return [...statements];
  };
}

function pragma(database: DatabaseSync, name: string): unknown {
  return Object.values(database.prepare(`PRAGMA ${name}`).get() ?? {})[0];
}

function openStore(t: TestContext): EdgeStore {
  const store = new EdgeStore(join(directory(t), 'edge.sqlite'));
  store.upsertHome({id: 'home', name: 'Home', lifecycle: 'shadow', worldRevision: 0, configRevision: 0, eventSequence: 0});
  return store;
}

const FULL = 'PRAGMA synchronous=FULL';
const NORMAL = 'PRAGMA synchronous=NORMAL';

/** A rejected or late full sync would leave the last commit only in memory. */
function assertFenced(statements: readonly string[], message: string): void {
  assert.deepEqual(statements.slice(-2), [FULL, NORMAL], message);
  assert.equal(statements.filter(statement => statement === FULL).length, 1, `${message}: one sync`);
}

test('both databases use WAL with NORMAL syncs, a lock timeout and foreign keys', t => {
  const root = directory(t);
  const opened: DatabaseSync[] = [];
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (!opened.includes(this)) opened.push(this);
    exec.call(this, sql);
  });
  const store = new EdgeStore(join(root, 'edge.sqlite'));
  const spool = new CaptureSpool(join(root, 'capture.sqlite'), join(root, 'frames'));
  try {
    assert.equal(opened.length, 2);
    for (const database of opened) {
      assert.equal(pragma(database, 'journal_mode'), 'wal');
      assert.equal(pragma(database, 'synchronous'), 1);
      assert.equal(pragma(database, 'busy_timeout'), 5000);
      assert.equal(pragma(database, 'foreign_keys'), 1);
    }
    store.flushDurable();
    assert.equal(opened[0] && pragma(opened[0], 'synchronous'), 1, 'the fence restores NORMAL syncs');
  } finally {
    store.close();
    spool.close();
  }
});

test('authority, pairing, command and world records wait for the disk; runtime updates do not', t => {
  const during = observe(t);
  const store = openStore(t);
  try {
    assertFenced(during(() => store.acceptPairing('edge-1', 'home')), 'pairing');
    assertFenced(during(() => store.recordCommand('command', 'home', {ok: true})), 'command receipt');
    assertFenced(during(() => store.enqueueWorldCommit({
      homeId: 'home', baseRevision: 0, worldRevision: 1, archivePath: 'world.lumenworld',
    })), 'world commit');
    const hour = 3_600_000;
    const now = Date.now();
    store.createMobilePairing({id: 'pairing', homeId: 'home', codeHash: 'code', challenge: 'challenge',
      endpoint: 'https://edge.local', expiresAt: now + hour});
    assert.ok(store.bindMobilePairing('home', 'code', 'device', now));
    assertFenced(during(() => assert.ok(store.consumeMobilePairing({pairingId: 'pairing', homeId: 'home',
      devicePublicKey: 'device', sessionId: 'session', tokenHash: 'token', now, expiresAt: now + hour}))), 'phone grant');
    assertFenced(during(() => assert.ok(store.revokeMobileSession('home', 'session', now))), 'phone revocation');
    assertFenced(during(() => store.releaseAuthority('edge-1')), 'authority release');

    const frame = during(() => store.transaction(() => {
      store.appendEvent('home', 'occupancy.changed', {sectionId: 'section'});
      store.saveCoreCheckpoint('home', '{}', now);
    }));
    assert.ok(frame.includes('COMMIT'));
    assert.equal(frame.includes(FULL), false, 'a controller tick never waits for the disk');
    assert.deepEqual(during(() => { store.pendingEvents(); store.activeLease(); }), []);
  } finally {
    store.close();
  }
});

test('a fence inside nested transactions follows the outermost commit and dies with a rollback', t => {
  const during = observe(t);
  const store = openStore(t);
  try {
    const nested = during(() => store.transaction(() => {
      store.transaction(() => store.recordCommand('first', 'home', 1));
      store.recordCommand('second', 'home', 2);
    }));
    assertFenced(nested, 'nested commands');
    assert.ok(nested.indexOf('COMMIT') < nested.indexOf(FULL));

    const rejected = during(() => assert.throws(() => store.transaction(() => {
      store.recordCommand('third', 'home', 3);
      throw new Error('rejected');
    }), /rejected/u));
    assert.equal(rejected.includes(FULL), false);
    assert.equal(store.commandResult('third'), undefined);
    assert.equal(during(() => store.transaction(() => { store.appendEvent('home', 'kind', {}); })).includes(FULL), false,
      'a rolled back fence never leaks into the next transaction');
    assert.notEqual(store.commandResult('second'), undefined);
  } finally {
    store.close();
  }
});

function chunk(captureId: string, frameSequence: number, options: {size?: number; chunkIndex?: number; chunkCount?: number} = {}) {
  const chunkIndex = options.chunkIndex ?? 0;
  const data = Buffer.alloc(options.size ?? 4, frameSequence * 16 + chunkIndex + 1);
  return {captureId, frameId: `frame-${frameSequence}`, frameSequence, chunkIndex,
    chunkCount: options.chunkCount ?? 1, data, sha256: createHash('sha256').update(data).digest('hex')};
}

test('completing a frame is one atomic commit; sealing and cleanup sync earlier frames', t => {
  const during = observe(t);
  const root = directory(t);
  const path = join(root, 'capture.sqlite');
  const spool = new CaptureSpool(path, join(root, 'frames'));
  const other = new DatabaseSync(path);
  try {
    spool.start('capture', 'home', 1_000);
    const first = chunk('capture', 0);
    spool.acceptChunk(first, 1_001);
    const complete = {captureId: 'capture', frameId: first.frameId, frameSequence: 0,
      chunkSha256: [first.sha256], metadata: {pose_confidence: 1}};
    other.exec(`CREATE TRIGGER fail_touch BEFORE UPDATE OF updated_at ON capture_sessions
      BEGIN SELECT RAISE(ABORT, 'injected completion failure'); END;`);
    assert.throws(() => spool.completeFrame(complete, 1_002), /injected completion failure/u);
    other.exec('DROP TRIGGER fail_touch');
    const row = () => other.prepare('SELECT metadata_finalized AS done FROM capture_frames').get();
    assert.equal(row()?.done, 0, 'the metadata rolls back with the timestamp');
    assert.deepEqual(during(() => spool.completeFrame(complete, 1_002)), ['BEGIN IMMEDIATE', 'COMMIT']);
    assert.equal(row()?.done, 1);
    assert.throws(() => spool.completeFrame({...complete, chunkSha256: ['0'.repeat(64)]}, 1_003));
    assert.equal(spool.completeFrame(complete, 1_003).accepted, true, 'a rejected retry closes its transaction');

    assertFenced(during(() => spool.finish('capture', 1_004)), 'seal');
    const purge = during(() => spool.purgeCompleted('capture', 1_005));
    const synced = purge.indexOf(FULL);
    assert.ok(synced >= 0 && purge.indexOf('COMMIT', synced) < purge.indexOf(NORMAL, synced),
      'the cleanup record is on disk before files are removed');
  } finally {
    other.close();
    spool.close();
  }
});

test('throttled uploads still expire captures and enforce every quota on time', t => {
  const root = directory(t);
  const spool = new CaptureSpool(join(root, 'capture.sqlite'), join(root, 'frames'),
    {maxCaptureBytes: 8, maxTotalBytes: 12, retentionMs: 1_000});
  const prune = t.mock.method(spool, 'prune');
  try {
    spool.start('old', 'home', 10_000);
    spool.acceptChunk(chunk('old', 0), 10_000);
    spool.start('live', 'home', 10_900);
    prune.mock.resetCalls();
    spool.acceptChunk(chunk('live', 0), 10_901);
    assert.equal(prune.mock.callCount(), 0, 'a burst does not rescan every session');

    assert.throws(() => spool.acceptChunk(chunk('live', 1, {size: 6}), 10_950), /Capture byte quota/u);
    // Two bytes too many in total. Only an expired capture can make room.
    spool.start('next', 'home', 10_950);
    prune.mock.resetCalls();
    assert.throws(() => spool.acceptChunk(chunk('next', 0, {size: 6}), 10_960), /total byte quota/u);
    assert.equal(prune.mock.callCount(), 1, 'a full spool checks for expired captures at once');
    assert.equal(spool.acceptChunk(chunk('next', 0, {size: 6}), 11_001).duplicate, false);
    assert.throws(() => spool.session('old'), /Unknown capture/u);
    assert.equal(spool.session('live').state, 'open');

    // An expired session refuses its own late chunk within the same interval.
    prune.mock.resetCalls();
    assert.throws(() => spool.acceptChunk(chunk('live', 1, {size: 1}), 11_950), /Unknown capture|expired/u);
    assert.throws(() => spool.session('live'), /Unknown capture/u);
    assert.equal(spool.session('next').state, 'open');

    // Both the interval and a clock that moved backwards trigger a new scan.
    prune.mock.resetCalls();
    assert.throws(() => spool.acceptChunk(chunk('next', 1, {size: 1}), 17_000), /Unknown capture|expired/u);
    assert.ok(prune.mock.callCount() >= 1);
    spool.start('rewound', 'home', 5_000);
    prune.mock.resetCalls();
    spool.acceptChunk(chunk('rewound', 0), 4_999);
    assert.equal(prune.mock.callCount(), 1);
  } finally {
    spool.close();
  }
});
