import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { upsertInto, KnowledgeError } from '../hooks/lib/knowledge-store.mjs';
import { originAllowed } from '../hooks/lib/knowledge-hook-mode.mjs';
import { planArchive, applyArchive, undoArchive } from '../scripts/lib/knowledge-archive.mjs';
import { main } from '../scripts/lib/knowledge-cli.mjs';
process.env.AGENT_COMPANION_KNOWLEDGE_BUILTINS = 'off';

const TEXT = 'always run the formatter before you commit any change to the shared config files';
const agentRec = (o = {}) => ({ id: 'ag-one', text: TEXT, kind: 'rule', enforce: 'inform', status: 'pending', scope: { level: 'global' }, triggers: [], source: { by: 'agent', at: '2026-12-01T10:00:00.000Z', quote: 'q' }, ...o });
const opIn = (o = {}) => ({ text: TEXT, source: { by: 'operator' }, ...o });
const delivered = (r) => originAllowed(r) && ['active', 'shadow'].includes(r.status);

test('operator write onto an agent record: overlap route stores it as the operator\'s and delivers it', () => {
  const recs = [agentRec()];
  const r = upsertInto(recs, opIn({ text: `${TEXT} please` }));
  assert.equal(r.action, 'updated');
  const rec = recs.find((x) => x.id === r.id);
  assert.equal(rec.source.by, 'operator');
  assert.equal(rec.status, 'active');
  assert.ok(rec.text.includes('please'));
  assert.ok(delivered(rec));
});

test('operator write onto an agent record: exact id route', () => {
  const recs = [agentRec()];
  const r = upsertInto(recs, opIn({ id: 'ag-one', text: 'a quite different rule about something else entirely, with new words' }));
  assert.equal(r.action, 'updated');
  const rec = recs[0];
  assert.equal(rec.source.by, 'operator');
  assert.equal(rec.status, 'active');
  assert.match(rec.text, /different rule/);
  assert.ok(delivered(rec));
});

test('operator write onto an agent record: --mode update route', () => {
  const recs = [agentRec()];
  upsertInto(recs, opIn({ text: 'run the formatter before every commit to the shared config' }), { mode: 'update' });
  assert.equal(recs.length, 1);
  assert.equal(recs[0].source.by, 'operator');
  assert.equal(recs[0].status, 'active');
  assert.ok(delivered(recs[0]));
});

test('operator write that supersedes a pending agent record is active, not pending', () => {
  const recs = [agentRec({ text: 'run the formatter before you commit changes to config files in the shared folder today' })];
  const r = upsertInto(recs, opIn({ text: 'run the formatter before you commit changes to the build scripts of the shared folder' }), { mode: 'supersede' });
  assert.equal(r.action, 'superseded');
  const rec = recs.find((x) => x.id === r.id);
  assert.equal(rec.source.by, 'operator');
  assert.equal(rec.status, 'active');
  assert.ok(delivered(rec));
});

test('an agent write never changes an operator record (refused, record untouched)', () => {
  const op = { ...agentRec({ id: 'op-one', status: 'active' }), source: { by: 'operator', at: '2026-11-01T10:00:00.000Z' } };
  for (const extra of [{}, { id: 'op-one' }]) for (const mode of ['auto', 'update', 'supersede']) {
    const recs = [structuredClone(op)];
    assert.throws(() => upsertInto(recs, { text: TEXT, source: { by: 'agent', session: 's1' }, ...extra }, { mode }), KnowledgeError);
    assert.deepEqual(recs, [op]);
  }
});

const aRec = (id, o = {}) => ({ ...agentRec({ id }), ...o });
const oRec = (id) => ({ id, text: `Operator rule ${id}: check the thing first.`, kind: 'rule', enforce: 'inform', status: 'active', scope: { level: 'global' }, triggers: [], source: { by: 'operator', at: '2026-11-01T10:00:00.000Z' } });
function fx(records) {
  const dir = mkdtempSync(join(tmpdir(), 'ac-takeover-'));
  const store = join(dir, 'knowledge.json');
  writeFileSync(store, `${JSON.stringify({ version: 1, records }, null, 2)}\n`);
  return { dir, store, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('apply then undo gives back the same records for every record shape (no id, numeric id, duplicate id)', () => {
  const noId = aRec('x'); delete noId.id;
  const records = [oRec('o1'), aRec('a1'), noId, aRec('n', { id: 7 }), aRec('d'), aRec('d'), oRec('o2'), { id: 'dup', ...{ source: { by: 'agent' } } }, oRec('dup'), aRec('a2')];
  const f = fx(records);
  try {
    const before = readFileSync(f.store, 'utf8');
    const plan = planArchive(f.store);
    assert.equal(plan.moved, 2); // a1, a2
    assert.equal(plan.skipped, 5); // no id, numeric id, d twice, agent sharing an id with an operator record
    const a = applyArchive({ file: f.store });
    assert.equal(a.moved, 2);
    assert.equal(a.skipped, 5);
    const u = undoArchive({ file: f.store });
    assert.equal(u.restored, 2);
    assert.deepEqual(JSON.parse(readFileSync(f.store, 'utf8')).records, JSON.parse(before).records);
    assert.equal(readFileSync(f.store, 'utf8'), before);
  } finally { f.done(); }
});

test('apply on a missing store does not create a file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-takeover-'));
  try {
    const store = join(dir, 'knowledge.json');
    const r = applyArchive({ file: store });
    assert.equal(r.moved, 0);
    assert.equal(existsSync(store), false);
    const out = [];
    await main(['archive-lessons', '--apply', '--store', store], { out: (l) => out.push(l), err: (l) => out.push(l) });
    assert.equal(existsSync(store), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
