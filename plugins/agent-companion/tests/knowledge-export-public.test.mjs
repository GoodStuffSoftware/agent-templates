import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { knowledgePath } from '../hooks/lib/knowledge-store.mjs';
import { stateDir, stateRoot, configFilePath } from '../hooks/lib/context.mjs';
import { main } from '../scripts/lib/knowledge-cli.mjs';
import { buildLeakContext, sanitizeRecord, findLeaks } from '../scripts/lib/knowledge-public.mjs';
import { PROPOSALS_FILE } from '../scripts/lib/knowledge-cmds/export-public.mjs';

const PRIVATE = 'zebra-private-app';
const rec = (o = {}) => ({
  id: 'fmt-first', text: 'Always run the formatter on every changed file before committing the work to the shared branch.', kind: 'rule',
  enforce: 'inform', source: { by: 'operator' }, status: 'active', scope: { level: 'global' }, triggers: [{ on: 'before-tool', tool: 'Bash', args: 'git commit' }], ...o,
});
function seed(records) {
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, records }));
}
const withFx = (fn) => async () => {
  const fx = makeFixture();
  try { mkdirSync(join(fx.dir, 'dev', PRIVATE), { recursive: true }); await fn(fx); } finally { fx.cleanup(); }
};
async function cli(...argv) {
  const out = []; const err = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const ctxFor = (fx) => buildLeakContext({ devRoots: [join(fx.dir, 'dev')], claudeProjectsDir: null, users: ['jdoe'] });

test('a clean global record passes through unchanged', withFx(async (fx) => {
  const r = sanitizeRecord(rec(), ctxFor(fx));
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.changes, []);
  assert.equal(r.proposal.text, rec().text);
}));

test('machine paths in text are stripped', withFx(async (fx) => {
  const r = sanitizeRecord(rec({ text: 'Keep the scratch notes in C:\\Users\\jdoe\\notes\\todo.txt and never commit them to the shared branch.' }), ctxFor(fx));
  assert.equal(r.ok, true, r.reason);
  assert.ok(!/jdoe/.test(r.proposal.text), r.proposal.text);
  assert.match(r.proposal.text, /<path>/);
  assert.ok(r.changes.length > 0);
}));

test('emails in text are stripped', withFx(async (fx) => {
  const r = sanitizeRecord(rec({ text: 'Send the nightly formatter report to someone.name@example.org before you commit work to the shared branch.' }), ctxFor(fx));
  assert.equal(r.ok, true, r.reason);
  assert.ok(!/@/.test(r.proposal.text));
  assert.match(r.proposal.text, /<email>/);
  assert.ok(r.changes.includes('email'));
}));

test('a private project name in text is stripped', withFx(async (fx) => {
  const r = sanitizeRecord(rec({ text: `In ${PRIVATE} always run the formatter on every changed file before committing the work.` }), ctxFor(fx));
  assert.equal(r.ok, true, r.reason);
  assert.ok(!r.proposal.text.includes(PRIVATE), r.proposal.text);
  assert.match(r.proposal.text, /<name>/);
}));

test('a trigger regex carrying a leak is refused, not rewritten', withFx(async (fx) => {
  for (const bad of [`git commit.*${PRIVATE}`, 'C:\\\\Users\\\\jdoe\\\\dev', 'notify admin@example.org']) {
    const r = sanitizeRecord(rec({ triggers: [{ on: 'before-tool', tool: 'Bash', args: bad }] }), ctxFor(fx));
    assert.equal(r.ok, false, bad);
    assert.match(r.reason, /regex cannot be rewritten/);
  }
  const u = sanitizeRecord(rec({ unless: PRIVATE }), ctxFor(fx));
  assert.equal(u.ok, false);
}));

test('only active global non-built-in records qualify', withFx(async (fx) => {
  const c = ctxFor(fx);
  assert.equal(sanitizeRecord(rec({ status: 'pending' }), c).ok, false);
  assert.equal(sanitizeRecord(rec({ scope: { level: 'project', projects: ['alpha'] } }), c).ok, false);
  assert.equal(sanitizeRecord(rec({ builtin: true }), c).ok, false);
}));

test('examples with a leak are dropped; clean ones stay', withFx(async (fx) => {
  const r = sanitizeRecord(rec({
    triggers: [{ on: 'prompt', match: 'deploy' }],
    examples: { fire: ['please deploy the site', `deploy ${PRIVATE} now`, { text: 'deploy from C:\\Users\\jdoe\\x' }], skip: ['write a poem'] },
  }), ctxFor(fx));
  assert.equal(r.ok, true, r.reason);
  assert.ok(r.changes.includes('example-dropped'));
  assert.ok(r.proposal.examples.fire.includes('please deploy the site'));
  assert.ok(!JSON.stringify(r.proposal).includes(PRIVATE));
  assert.ok(!JSON.stringify(r.proposal).includes('jdoe'));
}));

test('the proposal itself re-scans clean', withFx(async (fx) => {
  const c = ctxFor(fx);
  const r = sanitizeRecord(rec({ text: `Ask owner@example.com about ${PRIVATE} under C:/Users/jdoe/dev before committing the formatter run.` }), c);
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(findLeaks(JSON.stringify(r.proposal), c), []);
}));

test('export-public writes proposals to the state dir only, and --dry-run writes nothing', withFx(async (fx) => {
  seed([
    rec(),
    rec({ id: 'leaky', text: `Ask owner@example.com about ${PRIVATE} before you commit the formatter run to the shared branch.` }),
    rec({ id: 'bad-regex', text: 'Read the migration output carefully and confirm the row counts before applying anything to staging.', triggers: [{ on: 'before-tool', tool: 'Bash', args: `migrate.*${PRIVATE}` }] }),
    rec({ id: 'proj', text: 'Check the lockfile diff for surprises after every dependency bump in the repository.', scope: { level: 'project', projects: ['alpha'] } }),
  ]);
  const dry = await cli('export-public', '--dry-run');
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /refused  bad-regex/);
  assert.ok(!existsSync(join(stateDir(), PROPOSALS_FILE)));
  const run = await cli('export-public');
  assert.equal(run.code, 0, run.err);
  const file = join(stateDir(), PROPOSALS_FILE);
  assert.ok(file.includes('ac-test-'));
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(doc.proposals.length, 2);
  const blob = JSON.stringify(doc);
  assert.ok(!blob.includes(PRIVATE) && !blob.includes('owner@example.com'));
  assert.ok(!/\bproj\b/.test(run.out));
  // no repo file was created: the only new files are under the fixture
  assert.ok(!readdirSync(process.cwd()).includes(PROPOSALS_FILE));
}));

test('unknown trigger keys are dropped and the whole proposal is scanned (a note key cannot carry a private path)', withFx(async (fx) => {
  const c = ctxFor(fx);
  const r = sanitizeRecord(rec({ triggers: [{ on: 'before-tool', tool: 'Bash', args: 'git commit', note: `from C:/Users/jdoe/dev/${PRIVATE}`, extra: { deep: PRIVATE } }] }), c);
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(Object.keys(r.proposal.triggers[0]).sort(), ['args', 'on', 'tool']);
  assert.deepEqual(findLeaks(JSON.stringify(r.proposal), c), []);
}));

test('the command scans with the operator token file: a name that appears only there is redacted, ids included', withFx(async () => {
  const NAME = 'quibblecobalt';
  const tokens = configFilePath('leak-tokens.txt', stateRoot());
  mkdirSync(dirname(tokens), { recursive: true });
  writeFileSync(tokens, `# private names\n${NAME}\n`);
  seed([
    rec({ id: 'tok', text: `Ask the ${NAME} contact before you commit the formatter run to the shared branch every time.` }),
    rec({ id: `${NAME}-deploy-rule`, text: 'Check the lockfile diff for surprises after every dependency bump in the repository.' }),
  ]);
  const res = await cli('export-public', '--dry-run', '--json');
  assert.equal(res.code, 0, res.err);
  const blob = res.out;
  assert.ok(!blob.includes(NAME), blob);
  assert.match(blob, /<redacted>|<name>/);
  assert.equal(JSON.parse(blob).proposals.length, 2);
}));
