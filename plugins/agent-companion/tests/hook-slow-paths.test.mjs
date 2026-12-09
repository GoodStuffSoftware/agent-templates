// 0.36.6: the slow hook paths that timed out at 5 s. Each change keeps its hook output; these tests pin that and the new bound.
//   - advisory-b: the name index (SendMessage), the ids-scoped name lookups (TaskStop, long-run summary)
//   - scheduledRuns: the unattended check reads only recently touched session records
// Synthetic fixtures only.

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeFixture, runHook } from './helpers.mjs';
import { agentNames, agentNameIndex, NAME_INDEX_DIR } from '../hooks/lib/advisory-b.mjs';
import { scheduledRuns } from '../scripts/lib/routine-model-drift.mjs';
import { unattendedReason, oldRecordsFile, SCHEDULED_RECORD_MTIME_SLACK_MS } from '../scripts/lib/usage/surface.mjs';

const SID = 'lead-sess-slow';

function run(event, payload) {
  return runHook('hooks/advisory-b.mjs', payload, { args: ['--event', event] });
}
const ctx = (r) => (r.json?.hookSpecificOutput?.additionalContext || '').replace(/\n?\[agent-companion\] capacity:[^\n]*/, '');

function layout(fx) {
  const proj = join(fx.dir, '.claude', 'projects', 'slug');
  const transcript = join(proj, `${SID}.jsonl`);
  const subDir = join(proj, SID, 'subagents');
  mkdirSync(subDir, { recursive: true });
  writeFileSync(transcript, '{}\n');
  return { transcript, subDir };
}
const sidecar = (subDir, id, nm) => writeFileSync(join(subDir, `agent-${id}.meta.json`), JSON.stringify(nm === null ? { agentType: 'x' } : { name: nm, agentType: 'x' }));
const start = (id) => run('worker-start', { session_id: SID, agent_id: id, agent_type: 'general-purpose' });
const stop = (id) => run('worker-stop', { session_id: SID, agent_id: id, agent_type: 'general-purpose' });
const ledgerRows = (fx) => readFileSync(join(fx.stateDir, 'state', 'worker-ledger', `${SID}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const indexFile = (fx) => join(fx.stateDir, 'state', NAME_INDEX_DIR, `${SID}.json`);

describe('agentNameIndex', () => {
  test('returns what a full agentNames scan returns, and reads a sidecar only once', () => {
    const fx = makeFixture();
    try {
      const { transcript, subDir } = layout(fx);
      sidecar(subDir, 'aaa', 'alpha');
      sidecar(subDir, 'bbb', 'beta');
      sidecar(subDir, 'ccc', null); // no name
      const first = agentNameIndex(transcript, SID);
      assert.equal(first.complete, true);
      assert.deepEqual([...first.names].sort(), [...agentNames(transcript, SID)].sort());
      assert.deepEqual([...first.names].sort(), [['aaa', 'alpha'], ['bbb', 'beta']]);
      // A cached sidecar is not read again: rewrite one on disk, the index still has the name it first read.
      sidecar(subDir, 'aaa', 'renamed-later');
      assert.equal(agentNameIndex(transcript, SID).names.get('aaa'), 'alpha');
      // A new sidecar is picked up; a removed one drops out.
      sidecar(subDir, 'ddd', 'delta');
      rmSync(join(subDir, 'agent-bbb.meta.json'));
      const again = agentNameIndex(transcript, SID);
      assert.deepEqual([...again.names].sort(), [['aaa', 'alpha'], ['ddd', 'delta']]);
    } finally { fx.cleanup(); }
  });

  test('a half-written sidecar is not cached and is read again once it is whole', () => {
    const fx = makeFixture();
    try {
      const { transcript, subDir } = layout(fx);
      writeFileSync(join(subDir, 'agent-eee.meta.json'), '{ "name": "ep');
      assert.equal(agentNameIndex(transcript, SID).names.size, 0);
      sidecar(subDir, 'eee', 'epsilon');
      assert.equal(agentNameIndex(transcript, SID).names.get('eee'), 'epsilon');
    } finally { fx.cleanup(); }
  });

  test('past its time budget it saves what it read, reports incomplete, and the next call finishes', () => {
    const fx = makeFixture();
    try {
      const { transcript, subDir } = layout(fx);
      for (const [id, nm] of [['a1', 'one'], ['a2', 'two'], ['a3', 'three'], ['a4', 'four']]) sidecar(subDir, id, nm);
      let c = 0;
      const clock = () => (++c <= 3 ? 0 : 99); // the deadline call and two reads pass, then the budget is spent
      const part = agentNameIndex(transcript, SID, { maxMs: 10, now: clock });
      assert.equal(part.complete, false);
      assert.equal(part.names.size, 2);
      assert.equal(Object.keys(JSON.parse(readFileSync(indexFile(fx), 'utf8'))).length, 2);
      const done = agentNameIndex(transcript, SID);
      assert.equal(done.complete, true);
      assert.equal(done.names.size, 4);
    } finally { fx.cleanup(); }
  });

  test('no transcript path: empty and complete, no state written', () => {
    const fx = makeFixture();
    try {
      const r = agentNameIndex(null, SID);
      assert.equal(r.names.size, 0);
      assert.equal(r.complete, true);
      assert.equal(existsSync(indexFile(fx)), false);
    } finally { fx.cleanup(); }
  });
});

describe('SendMessage peer note keeps its output with the name index', () => {
  const send = (transcript, to) => ctx(run('send', { session_id: SID, transcript_path: transcript, tool_name: 'SendMessage', tool_input: { to } }));

  test('warns once for a stranger, names the running workers, and builds the index', () => {
    const fx = makeFixture();
    try {
      const { transcript, subDir } = layout(fx);
      sidecar(subDir, 'a1', 'worker-one');
      start('a1');
      const c = send(transcript, 'peer-session');
      assert.match(c, /another session \("peer-session"\)/);
      assert.match(c, /worker-one/);
      assert.equal(existsSync(indexFile(fx)), true);
      assert.equal(send(transcript, 'peer-session'), '', 'second send to the same target is silent');
    } finally { fx.cleanup(); }
  });

  test('silent for a stopped worker, a sidecar the ledger never saw, and an agent id', () => {
    const fx = makeFixture();
    try {
      const { transcript, subDir } = layout(fx);
      sidecar(subDir, 'a1', 'running-one');
      sidecar(subDir, 'a2', 'finished-one');
      sidecar(subDir, 'a3', 'unledgered-one'); // spawned before the ledger existed: a sidecar and no ledger row
      start('a1');
      start('a2');
      stop('a2');
      assert.equal(send(transcript, 'finished-one'), '');
      assert.equal(send(transcript, 'unledgered-one'), '');
      assert.equal(send(transcript, 'running-one'), '');
      assert.equal(send(transcript, 'a2'), '');
      assert.match(send(transcript, 'some-stranger'), /another session/);
    } finally { fx.cleanup(); }
  });

  test('a worker spawned after the index was built is still recognised by name', () => {
    const fx = makeFixture();
    try {
      const { transcript, subDir } = layout(fx);
      sidecar(subDir, 'a1', 'first');
      start('a1');
      assert.match(send(transcript, 'stranger-1'), /another session/);
      sidecar(subDir, 'a2', 'second');
      start('a2');
      assert.equal(send(transcript, 'second'), '', 'new sidecar is read on the next call');
    } finally { fx.cleanup(); }
  });
});

describe('TaskStop by name reads only running workers', () => {
  const ts = (transcript, given, resp = {}) => run('task-stop', { session_id: SID, transcript_path: transcript, tool_name: 'TaskStop', tool_input: { task_id: given }, tool_response: resp });

  test('a name resolves to the running worker that has it', () => {
    const fx = makeFixture();
    try {
      const { transcript, subDir } = layout(fx);
      sidecar(subDir, 'a1', 'builder');
      sidecar(subDir, 'a2', 'other');
      start('a1');
      start('a2');
      ts(transcript, 'builder');
      const rows = ledgerRows(fx);
      assert.equal(rows.length, 3);
      assert.equal(rows[2].ev, 'stop');
      assert.equal(rows[2].agent_id, 'a1');
    } finally { fx.cleanup(); }
  });

  test('a stopped worker with the same name is skipped; of two running ones the lower id is stopped', () => {
    const fx = makeFixture();
    try {
      const { transcript, subDir } = layout(fx);
      for (const id of ['a0', 'a2', 'a3']) sidecar(subDir, id, 'dup');
      start('a0');
      stop('a0');
      start('a3');
      start('a2');
      ts(transcript, 'dup');
      const last = ledgerRows(fx).pop();
      assert.equal(last.ev, 'stop');
      assert.equal(last.agent_id, 'a2');
    } finally { fx.cleanup(); }
  });

  test('an id given directly needs no sidecar; an unknown name writes nothing', () => {
    const fx = makeFixture();
    try {
      const { transcript } = layout(fx);
      start('a1');
      ts(transcript, 'no-such-name');
      assert.equal(ledgerRows(fx).length, 1);
      ts(transcript, 'a1', { task_id: 'a1' });
      assert.equal(ledgerRows(fx).pop().ev, 'stop');
    } finally { fx.cleanup(); }
  });
});

describe('scheduledRuns mtime slack (unattended check)', () => {
  function store() {
    const root = mkdtempSync(join(tmpdir(), 'ac-sched-'));
    const dir = join(root, 'acct', 'org');
    mkdirSync(dir, { recursive: true });
    return { root, dir };
  }
  const rec = (dir, name, o, mtimeAgoMs) => {
    const f = join(dir, name);
    writeFileSync(f, JSON.stringify({ sessionId: name, scheduledTaskId: 'task-1', cwd: 'C:/proj/routine', ...o }));
    const t = new Date(Date.now() - mtimeAgoMs);
    utimesSync(f, t, t);
  };

  test('a record created in the window is found with the short slack, as with the default slack', () => {
    const { root, dir } = store();
    try {
      rec(dir, 'local_fresh.json', { createdAt: Date.now() - 30000 }, 20000);
      rec(dir, 'local_ancient.json', { createdAt: Date.now() - 6 * 3600000 }, 6 * 3600000);
      const now = Date.now();
      const short = scheduledRuns(root, now, 180000, { mtimeSlackMs: SCHEDULED_RECORD_MTIME_SLACK_MS });
      const dflt = scheduledRuns(root, now, 180000);
      assert.deepEqual(short, dflt);
      assert.equal(short.length, 1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('the short slack skips a file untouched for longer than the window; the default slack still reads it', () => {
    const { root, dir } = store();
    try {
      rec(dir, 'local_stale.json', { createdAt: Date.now() - 30000 }, 10 * 60000); // contradicts the write-at-creation rule: only the slack tells
      const now = Date.now();
      assert.equal(scheduledRuns(root, now, 180000, { mtimeSlackMs: 60000 }).length, 0);
      assert.equal(scheduledRuns(root, now, 180000).length, 1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('unattendedReason still reports a scheduled run created for this cwd', () => {
    const { root, dir } = store();
    try {
      rec(dir, 'local_fresh.json', { createdAt: Date.now() - 20000 }, 10000);
      const env = { AGENT_COMPANION_SESSIONS_DIR: root };
      assert.match(unattendedReason({ env, payload: { cwd: 'C:/proj/routine' }, root: join(root, 'state') }), /session record/);
      assert.equal(unattendedReason({ env, payload: { cwd: 'C:/proj/elsewhere' }, root: join(root, 'state') }), null);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('knownOld skips the listed files and report lists what was found old; the verdict is the same as without them', () => {
    const { root, dir } = store();
    try {
      rec(dir, 'local_fresh.json', { createdAt: Date.now() - 30000 }, 20000);
      rec(dir, 'local_old1.json', { createdAt: Date.now() - 6 * 3600000 }, 6 * 3600000);
      rec(dir, 'local_old2.json', { createdAt: Date.now() - 7 * 3600000 }, 7 * 3600000);
      const now = Date.now();
      const opts = { mtimeSlackMs: 60000 };
      const cold = {};
      const first = scheduledRuns(root, now, 180000, { ...opts, report: cold });
      assert.equal(first.length, 1);
      assert.deepEqual(cold.newlyOld.map((f) => f.split(/[\\/]/).pop()).sort(), ['local_old1.json', 'local_old2.json']);
      assert.equal(cold.files.length, 3);
      const warm = {};
      const second = scheduledRuns(root, now, 180000, { ...opts, knownOld: new Set(cold.newlyOld), report: warm });
      assert.deepEqual(second, first);
      assert.deepEqual(warm.newlyOld, []);
      // a listed file is not looked at again (one that would match is skipped: proves no stat or read happens for it)
      const skipFresh = scheduledRuns(root, now, 180000, { ...opts, knownOld: new Set(cold.files) });
      assert.equal(skipFresh.length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('unattendedReason keeps a cache of old records, finds a new record and prunes a removed one; verdicts match the uncached run', () => {
    const { root, dir } = store();
    try {
      const env = { AGENT_COMPANION_SESSIONS_DIR: root };
      const state = join(root, 'state');
      const cacheFile = oldRecordsFile(state);
      const ask = (cwd) => unattendedReason({ env, payload: { cwd }, root: state });
      rec(dir, 'local_old1.json', { createdAt: Date.now() - 6 * 3600000, cwd: 'C:/proj/old' }, 6 * 3600000);
      rec(dir, 'local_old2.json', { createdAt: Date.now() - 7 * 3600000, cwd: 'C:/proj/old' }, 7 * 3600000);
      assert.equal(existsSync(cacheFile), false);
      assert.equal(ask('C:/proj/routine'), null);                 // cold: stats every record, writes the cache
      const cache = JSON.parse(readFileSync(cacheFile, 'utf8'));
      assert.deepEqual(cache.old.sort(), ['acct/org/local_old1.json', 'acct/org/local_old2.json']);
      assert.equal(ask('C:/proj/routine'), null);                 // warm: same verdict
      rec(dir, 'local_new.json', { createdAt: Date.now() - 20000, cwd: 'C:/proj/routine' }, 10000);
      assert.match(ask('C:/proj/routine'), /session record/);     // a record the cache has not seen is still read
      assert.equal(ask('C:/proj/elsewhere'), null);
      rmSync(join(dir, 'local_old2.json'));
      assert.match(ask('C:/proj/routine'), /session record/);
      assert.deepEqual(JSON.parse(readFileSync(cacheFile, 'utf8')).old, ['acct/org/local_old1.json']); // the removed file is pruned
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a cache built at a smaller threshold is not trusted; a corrupt cache is ignored', () => {
    const { root, dir } = store();
    try {
      const env = { AGENT_COMPANION_SESSIONS_DIR: root };
      const state = join(root, 'state');
      const cacheFile = oldRecordsFile(state);
      mkdirSync(join(state, 'state'), { recursive: true });
      rec(dir, 'local_new.json', { createdAt: Date.now() - 20000, cwd: 'C:/proj/routine' }, 10000);
      // a cache that lists the live record as old, but was built at a smaller threshold than this call's
      writeFileSync(cacheFile, JSON.stringify({ v: 1, sroot: root, thresholdMs: 1000, old: ['acct/org/local_new.json'] }));
      assert.match(unattendedReason({ env, payload: { cwd: 'C:/proj/routine' }, root: state }), /session record/);
      writeFileSync(cacheFile, '{not json');
      assert.match(unattendedReason({ env, payload: { cwd: 'C:/proj/routine' }, root: state }), /session record/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
