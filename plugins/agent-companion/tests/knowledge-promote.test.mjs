import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { knowledgePath } from '../hooks/lib/knowledge-store.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';
import { main } from '../scripts/lib/knowledge-cli.mjs';
import { recurrenceCandidates, planPending, readRows, PROMOTIONS_FILE, IGNORED_FILE } from '../scripts/lib/knowledge-lifecycle.mjs';

const T1 = 'Always run the formatter on every changed file before committing the work to the shared branch.';
const T2 = 'Run the database migration dry run first and read its output before applying it to staging.';
const rec = (o = {}) => ({
  id: 'fmt-first', text: T1, kind: 'rule', enforce: 'inform', status: 'active',
  scope: { level: 'project', projects: ['alpha'] }, triggers: [{ on: 'before-tool', tool: 'Bash', args: 'git commit' }], ...o,
});
function seed(records) {
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, records }));
}
const read = () => JSON.parse(readFileSync(knowledgePath(), 'utf8')).records;
const byId = (id) => read().find((r) => r.id === id);
async function cli(...argv) {
  const out = []; const err = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const withFx = (fn) => async () => { const fx = makeFixture(); try { await fn(fx); } finally { fx.cleanup(); } };
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString();

test('promote --to global supersedes the project record, logs, and demote undoes it', withFx(async () => {
  seed([rec()]);
  const p = await cli('promote', 'fmt-first', '--to', 'global', '--reason', 'seen twice');
  assert.equal(p.code, 0, p.err);
  const g = read().find((r) => r.id === 'fmt-first-global');
  assert.equal(g.scope.level, 'global');
  assert.equal(g.status, 'active');
  assert.equal(byId('fmt-first').status, 'superseded');
  assert.equal(readRows(PROMOTIONS_FILE).at(-1).action, 'promote');
  const d = await cli('demote', 'fmt-first-global');
  assert.equal(d.code, 0, d.err);
  assert.equal(byId('fmt-first').status, 'active');
  assert.equal(byId('fmt-first-global').status, 'retired');
  assert.equal(readRows(PROMOTIONS_FILE).at(-1).action, 'demote');
}));

test('promote refuses a global record, an unknown id, and a missing --to', withFx(async () => {
  seed([rec({ id: 'g1', scope: { level: 'global' } })]);
  assert.equal((await cli('promote', 'g1', '--to', 'global')).code, 1);
  assert.equal((await cli('promote', 'nope', '--to', 'global')).code, 1);
  assert.equal((await cli('promote', 'g1')).code, 1);
  assert.equal((await cli('promote')).code, 1);
  assert.equal((await cli('demote', 'g1')).code, 1);
  assert.equal((await cli('demote')).code, 1);
}));

test('promote --to active activates a pending record and refuses an active one', withFx(async () => {
  seed([rec({ id: 'p1', status: 'pending', scope: { level: 'global' } }), rec({ id: 'a1', text: T2, scope: { level: 'global' } })]);
  const r = await cli('promote', 'p1', '--to', 'active');
  assert.equal(r.code, 0, r.err);
  assert.equal(byId('p1').status, 'active');
  assert.equal((await cli('promote', 'a1', '--to', 'active')).code, 1);
}));

test('ignored logs a row, refuses an unknown id', withFx(async () => {
  seed([rec()]);
  const r = await cli('ignored', 'fmt-first', '--note', 'saw it, skipped it', '--session', 's1');
  assert.equal(r.code, 0, r.err);
  const rows = readRows(IGNORED_FILE);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'fmt-first');
  assert.equal(rows[0].note, 'saw it, skipped it');
  assert.equal((await cli('ignored', 'nope')).code, 1);
  assert.equal((await cli('ignored')).code, 1);
}));

test('pending sweep: a second independent source activates, an old uncorroborated record retires, a young one stays', withFx(async () => {
  const g = { scope: { level: 'global' }, status: 'pending', source: { by: 'agent', session: 's1', at: daysAgo(2) } };
  seed([
    rec({ id: 'corr', text: T1, ...g, corroboration: [{ by: 'agent', session: 's2', at: daysAgo(1) }] }),
    rec({ id: 'old', text: T2, ...g, valid_from: daysAgo(45), source: { by: 'agent', session: 's3', at: daysAgo(45) } }),
    rec({ id: 'young', text: 'Check the lockfile diff for surprises after every dependency bump in the repository.', ...g }),
  ]);
  const dry = await cli('promote', '--auto', '--dry-run', '--no-memory');
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /would activate corr/);
  assert.match(dry.out, /would retire old/);
  assert.equal(byId('corr').status, 'pending'); // dry run wrote nothing
  const run = await cli('promote', '--auto', '--no-memory');
  assert.equal(run.code, 0, run.err);
  assert.equal(byId('corr').status, 'active');
  assert.equal(byId('old').status, 'retired');
  assert.equal(byId('young').status, 'pending');
  const acts = readRows(PROMOTIONS_FILE).map((x) => x.action);
  assert.ok(acts.includes('pending-activate') && acts.includes('pending-retire'));
}));

test('recurrence: the same rule in two projects promotes to global and supersedes both copies', withFx(async () => {
  seed([rec({ id: 'r-a' }), rec({ id: 'r-b', scope: { level: 'project', projects: ['beta'] } }), rec({ id: 'solo', text: T2 })]);
  const dry = await cli('promote', '--auto', '--dry-run', '--no-memory', '--json');
  const rep = JSON.parse(dry.out);
  assert.equal(rep.promote.length, 1);
  assert.deepEqual(rep.promote[0].ids.sort(), ['r-a', 'r-b']);
  const run = await cli('promote', '--auto', '--no-memory');
  assert.equal(run.code, 0, run.err);
  assert.equal(byId('r-a').status, 'superseded');
  assert.equal(byId('r-b').status, 'superseded');
  assert.equal(byId('solo').status, 'active');
  const globals = read().filter((r) => r.scope?.level === 'global' && r.status === 'active');
  assert.equal(globals.length, 1);
  assert.equal(readRows(PROMOTIONS_FILE).filter((x) => x.action === 'auto-promote').length, 1);
}));

test('recurrence via a memory file in another project; same project does not count', () => {
  const records = [rec({ id: 'only' })];
  assert.deepEqual(recurrenceCandidates(records, [{ project: 'alpha', file: 'a.md', text: T1 }]), []);
  const hit = recurrenceCandidates(records, [{ project: 'beta', file: 'b.md', text: T1 }]);
  assert.equal(hit.length, 1);
  assert.equal(hit[0].via, 'memory');
  assert.deepEqual(hit[0].ids, ['only']);
  assert.deepEqual(planPending(records), { activate: [], retire: [] });
});

test('nothing is written for an empty store and the real config is untouched', withFx(async () => {
  seed([]);
  const r = await cli('promote', '--auto', '--no-memory');
  assert.equal(r.code, 0);
  assert.match(r.out, /nothing to promote/);
  assert.ok(knowledgePath().includes('ac-test-'));
  assert.ok(telemetryDir().includes('ac-test-'));
  assert.ok(!existsSync(join(telemetryDir(), IGNORED_FILE)));
}));
