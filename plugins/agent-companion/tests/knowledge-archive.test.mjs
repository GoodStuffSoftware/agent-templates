import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync, rmSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { main } from '../scripts/lib/knowledge-cli.mjs';
import { planArchive, applyArchive, undoArchive } from '../scripts/lib/knowledge-archive.mjs';
import { logPathFor, readLessons, appendLessons } from '../hooks/lib/knowledge-lesson-log.mjs';
import { editKnowledge } from '../hooks/lib/knowledge-store.mjs';
process.env.AGENT_COMPANION_KNOWLEDGE_BUILTINS = 'off';

const op = (id, o = {}) => ({ id, text: `Operator rule ${id}: check the thing before you run the thing.`, kind: 'rule', enforce: 'inform', status: 'active', scope: { level: 'global' }, triggers: [], source: { by: 'operator', at: '2026-11-01T10:00:00.000Z' }, ...o });
const ag = (id, status = 'pending', o = {}) => ({ id, text: `Lesson ${id}: a worker saw a failure with a command.`, kind: 'lesson', enforce: 'inform', status, scope: { level: 'project', projects: ['alpha'] }, triggers: [], source: { by: 'agent', at: '2026-12-01T10:00:00.000Z', quote: 'q' }, ...o });
const mixed = () => [op('o1'), ag('a1'), ag('a2', 'retired'), op('o2', { status: 'superseded' }), ag('a3', 'superseded'), op('o3', { extra: { keep: [1, 2] } }), ag('a4')];

function fx(records) {
  const dir = mkdtempSync(join(tmpdir(), 'ac-archive-'));
  const store = join(dir, 'knowledge.json');
  writeFileSync(store, `${JSON.stringify({ version: 1, records }, null, 2)}\n`);
  return { dir, store, log: logPathFor(store), done: () => rmSync(dir, { recursive: true, force: true }) };
}
const recs = (store) => JSON.parse(readFileSync(store, 'utf8')).records;
const operators = (rs) => rs.filter((r) => r.source?.by !== 'agent');
async function cli(...argv) {
  const out = []; const err = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('dry run writes nothing and reports counts and sizes; --help reads and writes nothing', async () => {
  const f = fx(mixed());
  try {
    const before = readFileSync(f.store, 'utf8');
    const r = await cli('archive-lessons', '--store', f.store);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /would move 4/);
    assert.match(r.out, /would keep 3/);
    assert.match(r.out, /dry run/);
    assert.equal(readFileSync(f.store, 'utf8'), before);
    assert.deepEqual(readdirSync(f.dir), ['knowledge.json']);
    const h = await cli('archive-lessons', '--help', '--store', join(f.dir, 'nothing-here.json'));
    assert.equal(h.code, 0);
    assert.match(h.out, /--undo/);
    assert.deepEqual(readdirSync(f.dir), ['knowledge.json']);
  } finally { f.done(); }
});

test('apply moves every agent record, keeps the operator records one by one, and undo restores the original bytes', async () => {
  const start = mixed();
  const f = fx(start);
  try {
    const original = readFileSync(f.store, 'utf8');
    const ops0 = operators(recs(f.store));
    const a = await cli('archive-lessons', '--apply', '--store', f.store);
    assert.equal(a.code, 0, a.err);
    const after = recs(f.store);
    assert.equal(after.length, 3);
    assert.deepEqual(after, ops0);
    after.forEach((r, i) => assert.deepEqual(r, ops0[i]));
    const rows = readLessons(f.log);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map((r) => r.record.id), ['a1', 'a2', 'a3', 'a4']);
    assert.deepEqual(rows[0].record, start[1]);
    assert.deepEqual(Object.keys(rows[0]), ['at', 'session', 'agent_type', 'project', 'text', 'record']);
    assert.equal(rows[0].at, '2026-12-01T10:00:00.000Z');
    assert.equal(rows[0].project, 'alpha');
    assert.ok(readdirSync(f.dir).some((n) => n.startsWith('knowledge-archive-backup-')));
    const u = await cli('archive-lessons', '--undo', '--store', f.store);
    assert.equal(u.code, 0, u.err);
    assert.equal(readFileSync(f.store, 'utf8'), original);
    assert.deepEqual(operators(recs(f.store)), ops0);
    assert.equal(existsSync(f.log), false);
  } finally { f.done(); }
});

test('apply twice moves only new stragglers', async () => {
  const f = fx(mixed());
  try {
    assert.equal((await cli('archive-lessons', '--apply', '--store', f.store)).code, 0);
    const once = readFileSync(f.store, 'utf8');
    const second = await cli('archive-lessons', '--apply', '--store', f.store);
    assert.match(second.out, /nothing to move/);
    assert.equal(readFileSync(f.store, 'utf8'), once);
    assert.equal(readLessons(f.log).length, 4);
    const added = editKnowledge((rs) => { rs.push(ag('a5')); }, { builtins: false, file: f.store });
    assert.equal(added.ok, true);
    assert.equal((await cli('archive-lessons', '--apply', '--store', f.store)).code, 0);
    assert.deepEqual(readLessons(f.log).map((r) => r.record.id), ['a1', 'a2', 'a3', 'a4', 'a5']);
    assert.equal(recs(f.store).length, 3);
  } finally { f.done(); }
});

test('undo after a later rule and a later lesson keeps both', async () => {
  const f = fx(mixed());
  try {
    assert.equal((await cli('archive-lessons', '--apply', '--store', f.store)).code, 0);
    editKnowledge((rs) => { rs.push(op('o-new')); }, { builtins: false, file: f.store });
    appendLessons([{ at: '2026-12-10T10:00:00.000Z', session: 's9', text: 'a later lesson line from a worker about a command' }], f.log);
    const u = await cli('archive-lessons', '--undo', '--store', f.store);
    assert.equal(u.code, 0, u.err);
    const ids = recs(f.store).map((r) => r.id);
    assert.deepEqual(ids, ['o1', 'a1', 'a2', 'o2', 'a3', 'o3', 'a4', 'o-new']);
    const rows = readLessons(f.log);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].session, 's9');
    // a second undo has nothing to do
    assert.match((await cli('archive-lessons', '--undo', '--store', f.store)).out, /put back 0/);
  } finally { f.done(); }
});

test('a log line that is torn stays in the log through apply and undo', async () => {
  const f = fx(mixed());
  try {
    writeFileSync(f.log, '{"at":"x","text":"first line from a worker"}\n{"at":"torn\n');
    const first = readFileSync(f.log, 'utf8');
    assert.equal((await cli('archive-lessons', '--apply', '--store', f.store)).code, 0);
    assert.equal((await cli('archive-lessons', '--undo', '--store', f.store)).code, 0);
    assert.equal(readFileSync(f.log, 'utf8').trim(), first.trim());
  } finally { f.done(); }
});

test('a last log line that was cut off, without a newline, costs no record', async () => {
  const f = fx(mixed());
  try {
    const torn = '{"at":"x","text":"first line from a worker"}\n{"at":"y","text":"half a li';
    writeFileSync(f.log, torn);
    const before = readFileSync(f.store, 'utf8');
    const moved = recs(f.store).filter((r) => r.source?.by === 'agent').map((r) => r.id);
    assert.equal((await cli('archive-lessons', '--apply', '--store', f.store)).code, 0);
    assert.deepEqual(readLessons(f.log).filter((r) => r.record).map((r) => r.record.id), moved, 'every moved record can be read back');
    assert.equal((await cli('archive-lessons', '--undo', '--store', f.store)).code, 0);
    assert.equal(readFileSync(f.store, 'utf8'), before);
    assert.equal(readFileSync(f.log, 'utf8').trim(), torn);
  } finally { f.done(); }
});

test('a write failure half way loses nothing: the store write fails, the log is cut back', () => {
  const f = fx(mixed());
  try {
    writeFileSync(f.log, '{"at":"x","text":"an earlier lesson from a worker"}\n');
    const store0 = readFileSync(f.store, 'utf8'); const log0 = readFileSync(f.log, 'utf8');
    const failingEdit = (mutate) => { mutate(JSON.parse(store0).records); return { ok: false, reason: 'could not write the store' }; };
    const r = applyArchive({ file: f.store, edit: failingEdit });
    assert.equal(r.ok, false);
    assert.equal(readFileSync(f.store, 'utf8'), store0);
    assert.equal(readFileSync(f.log, 'utf8'), log0);
    const again = applyArchive({ file: f.store });
    assert.equal(again.ok, true);
    assert.equal(again.moved, 4);
  } finally { f.done(); }
});

test('a write failure half way loses nothing: the log cannot be written, the store is untouched', () => {
  const f = fx(mixed());
  try {
    const store0 = readFileSync(f.store, 'utf8');
    mkdirSync(f.log); // the log path is a folder: appending fails
    const r = applyArchive({ file: f.store });
    assert.equal(r.ok, false);
    assert.equal(readFileSync(f.store, 'utf8'), store0);
  } finally { f.done(); }
});

test('a run that crashed after writing the log is finished by the next run without duplicate rows', () => {
  const f = fx(mixed());
  try {
    const start = mixed();
    appendLessons([{ at: 'x', session: '', agent_type: '', project: 'alpha', text: start[1].text, record: start[1] }], f.log);
    const r = applyArchive({ file: f.store });
    assert.equal(r.ok, true);
    assert.deepEqual(readLessons(f.log).map((x) => x.record.id), ['a1', 'a2', 'a3', 'a4']);
    assert.equal(recs(f.store).length, 3);
  } finally { f.done(); }
});

test('an invalid store is refused and left alone; --apply with --undo is refused', async () => {
  const f = fx([]);
  try {
    writeFileSync(f.store, '{ not json');
    const r = await cli('archive-lessons', '--apply', '--store', f.store);
    assert.equal(r.code, 1);
    assert.equal(readFileSync(f.store, 'utf8'), '{ not json');
    assert.equal(planArchive(f.store).ok, false);
    assert.equal((await cli('archive-lessons', '--apply', '--undo', '--store', f.store)).code, 1);
    assert.equal(undoArchive({ file: f.store }).ok, true);
  } finally { f.done(); }
});

// ---- a file that exists but cannot be read is named and stops the run; nothing is written ----------------------------
// A folder where a file is expected gives EISDIR on every platform (chmod does nothing on Windows).
function snapshot(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name); const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { out[`${r}/`] = 'dir'; walk(p, r); } else out[r] = readFileSync(p).toString('base64');
    }
  };
  walk(dir, '');
  return out;
}

test('apply: a log that cannot be read is named, the exit code is 1, and no file or folder changes', async () => {
  const f = fx(mixed());
  try {
    mkdirSync(f.log); // EISDIR on read
    const before = snapshot(f.dir);
    const r = await cli('archive-lessons', '--apply', '--store', f.store);
    assert.equal(r.code, 1);
    assert.match(r.err, /1 file not read: knowledge-lessons\.jsonl \(E[A-Z]+\)/);
    assert.match(r.err, /nothing was written/);
    assert.deepEqual(snapshot(f.dir), before);
    const dry = await cli('archive-lessons', '--store', f.store);
    assert.equal(dry.code, 1);
    assert.match(dry.err, /knowledge-lessons\.jsonl/);
    assert.deepEqual(snapshot(f.dir), before);
  } finally { f.done(); }
});

test('apply: called directly, an unreadable log gives ok:false and no backup folder', () => {
  const f = fx(mixed());
  try {
    mkdirSync(f.log);
    const before = snapshot(f.dir);
    const r = applyArchive({ file: f.store });
    assert.equal(r.ok, false);
    assert.match(r.reason, /knowledge-lessons\.jsonl/);
    assert.equal(r.backup, null);
    assert.deepEqual(snapshot(f.dir), before);
  } finally { f.done(); }
});

test('undo: an unreadable log, an unreadable store and an unreadable manifest each stop it with every file as it was', async () => {
  // log
  let f = fx(mixed());
  try {
    mkdirSync(f.log);
    const before = snapshot(f.dir);
    const r = await cli('archive-lessons', '--undo', '--store', f.store);
    assert.equal(r.code, 1);
    assert.match(r.err, /knowledge-lessons\.jsonl \(E[A-Z]+\)/);
    assert.deepEqual(snapshot(f.dir), before);
  } finally { f.done(); }
  // store: archived rows exist and the store path is a folder
  f = fx(mixed());
  try {
    assert.equal(applyArchive({ file: f.store }).ok, true);
    rmSync(f.store);
    mkdirSync(f.store);
    const before = snapshot(f.dir);
    const r = await cli('archive-lessons', '--undo', '--store', f.store);
    assert.equal(r.code, 1);
    assert.match(r.err, /knowledge\.json \(E[A-Z]+\)/);
    assert.deepEqual(snapshot(f.dir), before);
  } finally { f.done(); }
  // manifest of an earlier backup
  f = fx(mixed());
  try {
    const a = applyArchive({ file: f.store });
    assert.equal(a.ok, true);
    rmSync(join(a.backup, 'manifest.json'));
    mkdirSync(join(a.backup, 'manifest.json'));
    const before = snapshot(f.dir);
    const r = await cli('archive-lessons', '--undo', '--store', f.store);
    assert.equal(r.code, 1);
    assert.match(r.err, /manifest\.json \(E[A-Z]+\)/);
    assert.deepEqual(snapshot(f.dir), before);
  } finally { f.done(); }
});

test('a missing log is no data, not an error: dry run, apply and undo work as before', async () => {
  const f = fx(mixed());
  try {
    assert.equal((await cli('archive-lessons', '--store', f.store)).code, 0);
    assert.equal((await cli('archive-lessons', '--undo', '--store', f.store)).code, 0); // nothing archived yet
    const r = await cli('archive-lessons', '--apply', '--store', f.store);
    assert.equal(r.code, 0, r.err);
    assert.equal(readLessons(f.log).length, 4);
  } finally { f.done(); }
});
