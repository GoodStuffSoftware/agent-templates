import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { knowledgePath } from '../hooks/lib/knowledge-store.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';
import { main } from '../scripts/lib/knowledge-cli.mjs';
import { readRows, PROMOTIONS_FILE, IGNORED_FILE } from '../scripts/lib/knowledge-lifecycle.mjs';

const T1 = 'Always run the formatter on every changed file before committing the work to the shared branch.';
const T2 = 'Run the database migration dry run first and read its output before applying it to staging.';
const rec = (o = {}) => ({
  id: 'fmt-first', text: T1, kind: 'rule', enforce: 'inform', source: { by: 'operator' }, status: 'active',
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

test('promote refuses --to active and --auto: nothing an agent reports is activated or swept', withFx(async () => {
  seed([rec({ id: 'p1', status: 'pending', scope: { level: 'global' } })]);
  assert.equal((await cli('promote', 'p1', '--to', 'active')).code, 1);
  assert.equal((await cli('promote', '--auto', '--no-memory')).code, 1);
  assert.equal(byId('p1').status, 'pending');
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

test('the real config is untouched', withFx(async () => {
  seed([]);
  assert.ok(knowledgePath().includes('ac-test-'));
  assert.ok(telemetryDir().includes('ac-test-'));
  assert.ok(!existsSync(join(telemetryDir(), IGNORED_FILE)));
}));
