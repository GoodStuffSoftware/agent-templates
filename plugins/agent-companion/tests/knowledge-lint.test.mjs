import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { makeFixture, runHook } from './helpers.mjs';
import { knowledgePath, loadKnowledge } from '../hooks/lib/knowledge-store.mjs';
import { main } from '../scripts/lib/knowledge-cli.mjs';
import { lintRecords } from '../scripts/lib/knowledge-lint.mjs';

const TEXT = 'Always run the formatter on every changed file before committing the work to the shared branch.';
const rec = (o = {}) => ({
  id: 'fmt-first', text: TEXT, kind: 'rule', enforce: 'inform', status: 'active',
  scope: { level: 'global' }, triggers: [{ on: 'before-tool', tool: 'Bash', args: 'git commit' }], ...o,
});
function seed(records) {
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, records }));
}
const withFx = (fn) => async () => { const fx = makeFixture(); try { await fn(fx); } finally { fx.cleanup(); } };
const kinds = (fs) => fs.map((f) => f.kind);
async function cli(...argv) {
  const out = []; const err = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('a good record is clean', withFx(async () => {
  seed([rec()]);
  assert.deepEqual(lintRecords(), []);
  const r = await cli('lint');
  assert.equal(r.code, 0);
  assert.match(r.out, /clean/);
}));

test('invalid-regex: a trigger regex that does not compile', withFx(async () => {
  seed([rec({ triggers: [{ on: 'before-tool', tool: 'Bash', args: '(unclosed' }] })]);
  const f = lintRecords().filter((x) => x.kind === 'invalid-regex');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'error');
  assert.equal((await cli('lint')).code, 1);
}));

test('over-length: text past the cap', withFx(async () => {
  seed([rec({ text: 'word '.repeat(200) })]);
  assert.ok(kinds(lintRecords()).includes('over-length'));
}));

test('invalid: a record the validator rejects for another reason; unreadable file', withFx(async () => {
  seed([rec({ kind: 'nonsense-kind' })]);
  assert.ok(kinds(lintRecords()).includes('invalid'));
  const file = knowledgePath();
  writeFileSync(file, '{ not json');
  const f = lintRecords();
  assert.equal(f[0].kind, 'invalid');
  assert.match(f[0].detail, /not usable/);
}));

test('overlap: two live global records, same trigger family, similar text', withFx(async () => {
  seed([rec(), rec({ id: 'fmt-second', text: 'Run the formatter on each changed file before committing work to the shared branch.' })]);
  const f = lintRecords().filter((x) => x.kind === 'overlap');
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].ids.sort(), ['fmt-first', 'fmt-second']);
}));

test('overlap: unrelated records do not flag', withFx(async () => {
  seed([rec(), rec({ id: 'other', text: 'Read the migration output carefully and confirm the row counts before applying anything to staging.' })]);
  assert.deepEqual(lintRecords(), []);
}));

test('stale-project-copy: a project record a live global one already covers', withFx(async () => {
  seed([rec(), rec({ id: 'fmt-proj', scope: { level: 'project', projects: ['alpha'] } })]);
  const f = lintRecords().filter((x) => x.kind === 'stale-project-copy');
  assert.equal(f.length, 1);
  assert.equal(f[0].ids[0], 'fmt-proj');
}));

test('never-fires: remind with no triggers, a past valid_to', withFx(async () => {
  seed([
    rec({ id: 'no-trig', enforce: 'remind', triggers: [], text: 'Check the lockfile diff for surprises after every dependency bump in the repository.' }),
    rec({ id: 'expired', valid_to: '2020-01-01T00:00:00.000Z', text: 'Read the migration output carefully and confirm the row counts before applying anything to staging.' }),
  ]);
  const f = lintRecords().filter((x) => x.kind === 'never-fires');
  assert.deepEqual(f.map((x) => x.ids[0]).sort(), ['expired', 'no-trig']);
}));

test('never-fires: an inform record with no triggers is fine recall', withFx(async () => {
  seed([rec({ triggers: [] })]);
  assert.deepEqual(lintRecords(), []);
}));

test('example-failed: an example the triggers disagree with', withFx(async () => {
  seed([rec({
    triggers: [{ on: 'prompt', match: 'deploy' }],
    examples: { fire: ['please deploy the site'], skip: ['write a poem'] },
  })]);
  assert.deepEqual(lintRecords(), []);
  seed([rec({
    triggers: [{ on: 'prompt', match: 'deploy' }],
    examples: { fire: ['write a poem'] },
  })]);
  const f = lintRecords().filter((x) => x.kind === 'example-failed');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'error');
}));

test('--json output carries the findings array', withFx(async () => {
  seed([rec({ triggers: [{ on: 'before-tool', tool: 'Bash', args: '(unclosed' }] })]);
  const r = await cli('lint', '--json');
  assert.equal(JSON.parse(r.out).findings[0].kind, 'invalid-regex');
}));

// ---- refusal is never silent (0.31.93) -------------------------------------------------------------------------

const altRegex = () => `(${Array.from({ length: 100 }, (_, i) => `word${i}`).join('|')})`; // ~700 chars, an ordinary alternation
const redos = () => rec({ id: 'redos-rec', triggers: [{ on: 'before-tool', tool: 'Bash', args: '(a+)+$' }] });

test('a ~700-char alternation trigger is accepted by the record validator and loads', withFx(async () => {
  seed([rec({ triggers: [{ on: 'before-tool', tool: 'Bash', args: altRegex() }] })]);
  assert.ok(altRegex().length > 650);
  assert.equal(loadKnowledge({ force: true }).dropped.length, 0);
  assert.deepEqual(lintRecords(), []);
}));

test('list and show name why a record is off, with a reason for each refusal kind', withFx(async () => {
  seed([redos(), rec({ id: 'too-long', triggers: [{ on: 'before-tool', tool: 'Bash', args: 'a'.repeat(4001) }] }), rec({ id: 'bad-re', triggers: [{ on: 'before-tool', tool: 'Bash', args: '(' }] }), rec({ id: 'retired-bad', status: 'retired', triggers: [{ on: 'before-tool', tool: 'Bash', args: '(' }] }), rec({ id: 'good' })]);
  const list = await cli('list');
  assert.match(list.out, /redos-rec  off \(invalid: triggers\[0\]\.args risks catastrophic backtracking/);
  assert.match(list.out, /too-long  off \(invalid: triggers\[0\]\.args is 4001 chars, max 4000/);
  assert.match(list.out, /bad-re  off \(invalid: triggers\[0\]\.args does not compile/);
  assert.doesNotMatch(list.out, /retired-bad  off/, 'a retired record is not news');
  assert.match(list.out, /^good /m, 'the other records still load');
  const show = await cli('show', 'redos-rec');
  assert.equal(show.code, 0);
  assert.match(show.out, /redos-rec  off \(invalid: triggers\[0\]\.args risks catastrophic backtracking/);
}));

test('lint lists every refused record and exits 1 (backtracking, too long, and a duplicate id the loader drops)', withFx(async () => {
  seed([redos(), rec({ id: 'too-long', triggers: [{ on: 'before-tool', tool: 'Bash', args: 'a'.repeat(4001) }] }), rec({ id: 'dup' }), rec({ id: 'dup', text: `${TEXT} Again.` })]);
  const f = lintRecords().filter((x) => x.severity === 'error');
  assert.deepEqual(f.map((x) => `${x.kind}:${x.ids[0]}`).sort(), ['invalid-regex:redos-rec', 'invalid-regex:too-long', 'invalid:dup']);
  const r = await cli('lint');
  assert.equal(r.code, 1);
  assert.match(r.out, /redos-rec.*catastrophic backtracking/);
}));

test('overlay path: an after.unless that fails the check drops the record with the reason', withFx(async () => {
  seed([rec({ id: 'ov-rec', after: { unless: '(a+)+$' } })]);
  const d = loadKnowledge({ force: true }).dropped.find((x) => x.id === 'ov-rec');
  assert.ok(d && d.configuredOn);
  assert.match(d.errors[0], /^after\.unless risks catastrophic backtracking/);
}));

test('session-start notice names a refused knowledge record for the main session only, and is silent when all is valid', withFx(async (fx) => {
  const start = (extra = {}) => runHook('hooks/standing-rules.mjs', { session_id: 'sess-kn', cwd: fx.dir, ...extra }, { args: ['--event', 'session-start'] });
  const ctx = (r) => r.json?.hookSpecificOutput?.additionalContext || '';
  seed([redos()]);
  assert.match(ctx(start()), /agent-companion: 1 knowledge record switched on in the config is off because validation refused it\. Run .*knowledge\.mjs lint/);
  assert.doesNotMatch(ctx(start({ agent_id: 'w-1', agent_type: 'worker' })), /validation refused/);
  seed([rec()]);
  assert.doesNotMatch(ctx(start()), /validation refused/);
}));
