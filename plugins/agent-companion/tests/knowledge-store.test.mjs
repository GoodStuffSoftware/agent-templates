import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { makeFixture } from './helpers.mjs';
import {
  validateRecord, loadKnowledge, editKnowledge, knowledgePath, upsertInto, supersedeIn, retireIn, restoreIn, similarity, findOverlaps,
  supersededLegacyIds, isLive, KnowledgeError, TEXT_MAX,
} from '../hooks/lib/knowledge-store.mjs';
process.env.AGENT_COMPANION_KNOWLEDGE_BUILTINS = 'off'; // these tests expect an empty store: leave the built-in records out (loadKnowledge reads this at call time)

const base = (o = {}) => ({ id: 'a-rule', text: 'Always run the linter before you commit.', triggers: [{ on: 'prompt', match: 'commit' }], ...o });
function seed(records) {
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof records === 'string' ? records : JSON.stringify({ version: 1, records }));
  return file;
}
const withFx = (fn) => () => { const fx = makeFixture(); try { fn(fx); } finally { fx.cleanup(); } };

test('validateRecord: defaults, errors and limits; never throws', () => {
  const ok = validateRecord({ id: 'x-y', text: 'Do it.' });
  assert.ok(ok.ok);
  assert.deepEqual([ok.record.kind, ok.record.enforce, ok.record.status, ok.record.scope], ['rule', 'inform', 'active', { level: 'global' }]);
  for (const bad of [null, 'x', [], { text: 'no id' }, { id: 'Bad_Id', text: 'x' }, { id: 'a', text: '' }, { id: 'a', text: 'x'.repeat(TEXT_MAX + 1) },
    { id: 'a', text: 'x', kind: 'nope' }, { id: 'a', text: 'x', enforce: 'nope' }, { id: 'a', text: 'x', status: 'nope' },
    { id: 'a', text: 'x', scope: { level: 'project' } }, { id: 'a', text: 'x', scope: { level: 'role' } }, { id: 'a', text: 'x', triggers: 'x' },
    { id: 'a', text: 'x', triggers: [{ on: 'prompt' }] }, { id: 'a', text: 'x', triggers: [{ on: 'prompt', match: '(' }] },
    { id: 'a', text: 'x', triggers: [{ on: 'before-tool' }] },
    { id: 'a', text: 'x', enforce: 'guard', triggers: [{ on: 'prompt', match: 'x' }] }, { id: 'a', text: 'x', unless: '(' },
    { id: 'a', text: 'x', valid_from: 'yesterday' }, { id: 'a', text: 'x', source: { by: 'nobody' } }, { id: 'a', text: 'x', examples: 'x' }]) {
    const v = validateRecord(bad);
    assert.equal(v.ok, false, JSON.stringify(bad));
    assert.ok(v.errors.length);
  }
  assert.equal(validateRecord(base({ activeFrom: '' })).record.scheduleInvalid, true);
  assert.equal(validateRecord(base({ activeFrom: ' leads-high ' })).record.activeFrom, 'leads-high');
  assert.equal(validateRecord(base({ source: { by: 'operator', quote: 'q'.repeat(300) } })).record.source.quote.length, 200);
  assert.equal(validateRecord(base({ custom_field: 7 })).record.custom_field, 7);
});

test('loadKnowledge: missing file is empty; bad records are dropped and the rest kept', withFx(() => {
  assert.deepEqual(loadKnowledge({ force: true }).records, []);
  seed([base(), { id: 'BAD', text: 'x' }, base({ id: 'a-rule', text: 'dup' }), 5, base({ id: 'second', text: 'Second rule here.' })]);
  const k = loadKnowledge({ force: true });
  assert.deepEqual(k.records.map((r) => r.id), ['a-rule', 'second']);
  assert.equal(k.dropped.length, 3);
}));

test('loadKnowledge: an unparseable file loads as empty and is reported invalid', withFx(() => {
  seed('{ not json');
  const k = loadKnowledge({ force: true });
  assert.deepEqual(k.records, []);
  assert.equal(k.fileState, 'invalid');
}));

test('editKnowledge: atomic write keeps unknown fields and invalid records; refuses an invalid file', withFx(() => {
  const file = seed([base({ future_field: { a: 1 } }), { id: 'BAD', text: 'kept as authored' }]);
  const r = editKnowledge((recs) => { recs.push(base({ id: 'added', text: 'Added rule text.' })); return 'ok'; });
  assert.deepEqual(r, { ok: true, result: 'ok' });
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(doc.version, 1);
  assert.deepEqual(doc.records.map((x) => x.id), ['a-rule', 'BAD', 'added']);
  assert.deepEqual(doc.records[0].future_field, { a: 1 });
  assert.deepEqual(loadKnowledge().records.map((x) => x.id), ['a-rule', 'added']); // cache dropped on write
  // abort: nothing written
  const before = readFileSync(file, 'utf8');
  const bad = editKnowledge(() => { throw new KnowledgeError('nope'); });
  assert.deepEqual(bad, { ok: false, reason: 'nope' });
  assert.equal(readFileSync(file, 'utf8'), before);
  // invalid file refused and left untouched
  writeFileSync(file, '[1,2');
  const refused = editKnowledge((recs) => recs.push(base()));
  assert.equal(refused.ok, false);
  assert.equal(readFileSync(file, 'utf8'), '[1,2');
  writeFileSync(file, '{"records": 3}');
  assert.equal(editKnowledge(() => 1).ok, false);
}));

test('editKnowledge creates the file when missing', withFx(() => {
  assert.equal(existsSync(knowledgePath()), false);
  assert.equal(editKnowledge((recs) => { upsertInto(recs, { source: { by: 'operator' }, text: 'Prefer small commits always.' }); }).ok, true);
  assert.equal(loadKnowledge({ force: true }).records.length, 1);
}));

test('similarity and findOverlaps: same meaning scores high, unrelated low, own id skipped', () => {
  assert.ok(similarity('Always run the linter before commit', 'Always run the linter before you commit') > 0.7);
  assert.ok(similarity('Always run the linter', 'Prefer tabs over spaces in markdown') < 0.2);
  const recs = [base(), base({ id: 'other', text: 'Prefer tabs over spaces in markdown tables.', triggers: [] })];
  assert.deepEqual(findOverlaps(recs, { id: 'new', text: 'Always run the linter before committing code', triggers: [{ on: 'prompt', match: 'x' }] }).map((o) => o.id), ['a-rule']);
  assert.deepEqual(findOverlaps(recs, { id: 'a-rule', text: recs[0].text, triggers: recs[0].triggers }), []);
});

test('upsertInto: add, update at >= 0.8, supersede at 0.5-0.8, never two live copies', () => {
  const recs = [];
  const a = upsertInto(recs, { source: { by: 'operator' }, text: 'Always run the linter before you commit code to the repo.', triggers: [{ on: 'prompt', match: 'commit' }], source: { by: 'operator' } });
  assert.equal(a.action, 'added');
  assert.equal(recs[0].status, 'active');
  const same = upsertInto(recs, { source: { by: 'operator' }, text: 'Always run the linter before you commit code to the repo!', enforce: 'remind' });
  assert.equal(same.action, 'updated');
  assert.equal(recs.length, 1);
  assert.equal(recs[0].enforce, 'remind');
  const changed = upsertInto(recs, { source: { by: 'operator' }, text: 'Always run the linter and the unit tests before you commit.' });
  assert.equal(changed.action, 'superseded');
  assert.equal(recs.length, 2);
  assert.equal(recs.filter(isLive).length, 1);
  assert.equal(recs[0].status, 'superseded');
  assert.equal(recs[0].superseded_by, changed.id);
  assert.deepEqual(recs[1].supersedes, [recs[0].id]);
  assert.ok(recs[1].triggers.length, 'the new record inherits the old triggers');
  const other = upsertInto(recs, { source: { by: 'operator' }, text: 'Prefer tabs over spaces in markdown tables.' });
  assert.equal(other.action, 'added');
  assert.equal(recs.filter(isLive).length, 2);
});

test('upsertInto: an agent source is refused; explicit id of a retired record is refused; modes force the outcome', () => {
  const recs = [];
  assert.throws(() => upsertInto(recs, { text: 'Remember to ask first.', source: { by: 'agent', session: 's1' } }), /lesson/);
  assert.equal(recs.length, 0);
  upsertInto(recs, { source: { by: 'operator' }, id: 'solo', text: 'Prefer tabs over spaces in markdown tables.' });
  retireIn(recs, 'solo');
  assert.throws(() => upsertInto(recs, { source: { by: 'operator' }, id: 'solo', text: 'Prefer tabs over spaces in markdown tables.' }), /restore it first/);
  assert.throws(() => upsertInto(recs, { source: { by: 'operator' }, text: '' }), KnowledgeError);
  const m = [];
  upsertInto(m, { source: { by: 'operator' }, id: 'one', text: 'Run the linter before commit please.' });
  const forced = upsertInto(m, { source: { by: 'operator' }, text: 'Run the linter before commit please.', mode: 'x' }, { mode: 'supersede' });
  assert.equal(forced.action, 'superseded');
  assert.throws(() => upsertInto(m, { source: { by: 'operator' }, id: 'one', text: 'zzz yyy xxx' }, { mode: 'add' }), /already exists|restore it first/);
});

test('supersedeIn, retireIn, restoreIn: links, refusals, and no second live copy on restore', () => {
  const recs = [];
  upsertInto(recs, { source: { by: 'operator' }, id: 'old', text: 'Use the staging server for demos.' });
  upsertInto(recs, { source: { by: 'operator' }, id: 'new', text: 'Use the sandbox tenant for all customer demos.' }, { mode: 'add' });
  const s = supersedeIn(recs, 'old', 'new');
  assert.deepEqual(s, { id: 'new', supersededId: 'old' });
  assert.equal(recs[0].superseded_by, 'new');
  assert.deepEqual(recs[1].supersedes, ['old']);
  assert.throws(() => supersedeIn(recs, 'old', 'new'), /already superseded/);
  assert.throws(() => supersedeIn(recs, 'new', 'new'), /itself/);
  assert.throws(() => supersedeIn(recs, 'new', 'missing'), /no record/);
  assert.throws(() => retireIn(recs, 'old'), /superseded by/);
  retireIn(recs, 'new');
  assert.equal(recs[1].status, 'retired');
  assert.throws(() => retireIn(recs, 'new'), /already retired/);
  assert.equal(restoreIn(recs, 'new').status, 'active');
  assert.ok(!('valid_to' in recs[1]));
  assert.throws(() => restoreIn(recs, 'new'), /already active/);
  // restoring a copy that overlaps a live record is refused
  upsertInto(recs, { source: { by: 'operator' }, id: 'dup', text: 'Use the sandbox tenant for all customer demos.' }, { mode: 'add' });
  retireIn(recs, 'new');
  assert.throws(() => restoreIn(recs, 'new'), /two live copies/);
  assert.equal(recs.find((r) => r.id === 'new').status, 'retired');
});

test('supersededLegacyIds lists legacy ids of active records only', () => {
  const ids = supersededLegacyIds([{ status: 'active', legacy: 'delegate-first' }, { status: 'shadow', legacy: 'x' }, { status: 'retired', legacy: 'y' }, { status: 'active' }]);
  assert.deepEqual([...ids], ['delegate-first']);
});

// ---- built-in records are visible to the writers ----------------------------------------------------------------------

const BI = { builtins: true };
const fileRecs = () => JSON.parse(readFileSync(knowledgePath(), 'utf8')).records;
const loaded = () => loadKnowledge({ force: true, ...BI }).records;

test('built-ins: an upsert that restates one writes an override, leaving exactly one live copy', withFx(() => {
  const builtin = loaded().find((r) => r.id === 'kill-by-pid-only');
  assert.ok(builtin && builtin.builtin);
  const res = editKnowledge((recs) => upsertInto(recs, { source: { by: 'operator' }, text: `${builtin.text} Always.` }), BI);
  assert.ok(res.ok, res.reason);
  assert.equal(res.result.id, 'kill-by-pid-only');
  const stubs = fileRecs();
  assert.equal(stubs.length, 1, 'one override record, not a second copy');
  assert.equal(stubs[0].id, 'kill-by-pid-only');
  assert.ok(!('triggers' in stubs[0]) && !('kind' in stubs[0]), 'the stub holds only what changed');
  const after = loaded().filter((r) => r.id === 'kill-by-pid-only');
  assert.equal(after.length, 1);
  assert.match(after[0].text, /Always\.$/);
  assert.ok(after[0].triggers.length, 'the built-in triggers survive the override');
}));

test('built-ins: retire, restore and supersede work on a built-in id through the file', withFx(() => {
  const id = 'browser-tabs-reuse';
  assert.ok(loaded().find((r) => r.id === id && isLive(r)));
  assert.ok(editKnowledge((recs) => retireIn(recs, id), BI).ok);
  assert.deepEqual(fileRecs().map((r) => [r.id, r.status]), [[id, 'retired']]);
  assert.ok(!loaded().some((r) => r.id === id && isLive(r)));
  assert.ok(editKnowledge((recs) => restoreIn(recs, id), BI).ok);
  assert.deepEqual(fileRecs(), [], 'a restored built-in leaves no stub behind');
  assert.ok(loaded().some((r) => r.id === id && isLive(r)));
  const sup = editKnowledge((recs) => { recs.push(base({ id: 'my-tabs-rule', text: 'Open a fresh browser tab for every unrelated page.', triggers: [{ on: 'prompt', match: 'tabs' }] })); return supersedeIn(recs, id, 'my-tabs-rule'); }, BI);
  assert.ok(sup.ok, sup.reason);
  const recs = loaded();
  assert.equal(recs.find((r) => r.id === id).status, 'superseded');
  assert.equal(recs.find((r) => r.id === id).superseded_by, 'my-tabs-rule');
  assert.equal(recs.filter((r) => isLive(r) && (r.id === id || r.id === 'my-tabs-rule')).length, 1);
}));
