import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeFixture, runScript } from './helpers.mjs';
import { knowledgePath } from '../hooks/lib/knowledge-store.mjs';
import { main, loadCommands, parseArgs, parseJsonFlag, BUILTIN_COMMANDS, COMMAND_DIR } from '../scripts/lib/knowledge-cli.mjs';
process.env.AGENT_COMPANION_KNOWLEDGE_BUILTINS = 'off'; // these tests expect an empty store: leave the built-in records out (loadKnowledge reads this at call time)

const rec = (o = {}) => ({
  id: 'lint-first', text: 'Run the linter before you commit anything to the repository.', kind: 'rule', enforce: 'inform', status: 'active',
  scope: { level: 'global' }, triggers: [{ on: 'before-tool', tool: 'Bash', args: 'git commit' }], ...o,
});
function seed(records) {
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof records === 'string' ? records : JSON.stringify({ version: 1, records }));
  return file;
}
const read = () => JSON.parse(readFileSync(knowledgePath(), 'utf8')).records;
async function cli(...argv) {
  const out = []; const err = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const withFx = (fn) => async () => { const fx = makeFixture(); try { await fn(fx); } finally { fx.cleanup(); } };

test('the built-in table has the eight commands and the temp config is not the real one', withFx(async () => {
  assert.deepEqual(BUILTIN_COMMANDS.map((c) => c.name), ['list', 'show', 'test', 'match', 'upsert', 'supersede', 'retire', 'restore']);
  assert.ok(knowledgePath().includes('ac-test-'));
}));

test('help lists every command; no command and unknown command exit 1', withFx(async () => {
  const h = await cli('--help');
  assert.equal(h.code, 0);
  for (const c of BUILTIN_COMMANDS) assert.match(h.out, new RegExp(`\\b${c.name}\\b`));
  assert.equal((await cli()).code, 1);
  const bad = await cli('frobnicate');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /unknown command "frobnicate"/);
}));

test('list: live records, --status all, --json; refusal on a non-array records file', withFx(async () => {
  seed([rec(), rec({ id: 'old-one', text: 'Retired guidance about something else entirely.', status: 'retired' })]);
  const l = await cli('list');
  assert.equal(l.code, 0);
  assert.match(l.out, /lint-first/);
  assert.doesNotMatch(l.out, /old-one/);
  assert.match((await cli('list', '--status', 'all')).out, /old-one/);
  assert.equal(JSON.parse((await cli('list', '--json')).out).records.length, 1);
  assert.doesNotMatch((await cli('list', '--scope', 'project')).out, /lint-first/);
  const file = seed('{ not json');
  const r = await cli('list');
  assert.equal(r.code, 0); // an unreadable store reads as empty; it must not be rewritten
  assert.equal(readFileSync(file, 'utf8'), '{ not json');
}));

test('show: prints a record; unknown id and missing id are refused', withFx(async () => {
  seed([rec()]);
  const s = await cli('show', 'lint-first');
  assert.equal(s.code, 0);
  assert.match(s.out, /text:\s+Run the linter/);
  assert.equal(JSON.parse((await cli('show', 'lint-first', '--json')).out).id, 'lint-first');
  const miss = await cli('show', 'nope');
  assert.equal(miss.code, 1);
  assert.match(miss.err, /no record "nope"/);
  assert.equal((await cli('show')).code, 1);
}));

test('test: shows what fires and the injected text; refusals for a bad channel and no input', withFx(async () => {
  seed([rec()]);
  const hit = await cli('test', '--tool', 'Bash', '--args', JSON.stringify({ command: 'git commit -m x' }));
  assert.equal(hit.code, 0);
  assert.match(hit.out, /FIRES\s+lint-first/);
  assert.match(hit.out, /Run the linter/);
  const j = JSON.parse((await cli('test', '--tool', 'Bash', '--args', JSON.stringify({ command: 'git commit -m x' }), '--json')).out);
  assert.equal(j.fires[0].id, 'lint-first');
  assert.match(j.inject, /Run the linter/);
  const none = await cli('test', '--tool', 'Bash', '--args', JSON.stringify({ command: 'ls' }));
  assert.match(none.out, /nothing fires/);
  assert.equal((await cli('test', 'x', '--channel', 'bogus')).code, 1);
  assert.equal((await cli('test')).code, 1);
  const badJson = await cli('test', '--tool', 'Bash', '--args', '{oops');
  assert.equal(badJson.code, 2);
  assert.match(badJson.err, /not valid JSON/);
}));

test('test: a deny record reports the deny reason', withFx(async () => {
  seed([rec({ id: 'no-force', text: 'Never force-push to a shared branch.', enforce: 'guard', triggers: [{ on: 'before-tool', tool: 'Bash', args: 'push --force' }] })]);
  const j = JSON.parse((await cli('test', '--tool', 'Bash', '--args', JSON.stringify({ command: 'git push --force' }), '--json')).out);
  assert.equal(j.fires[0].id, 'no-force');
  assert.ok(j.deny || j.inject);
}));

test('match: ranks records and flags overlap; refuses empty text', withFx(async () => {
  seed([rec(), rec({ id: 'other', text: 'Keep the changelog current for every release.', triggers: [{ on: 'prompt', match: 'release' }] })]);
  const m = await cli('match', 'run the linter before you commit anything to the repository', '--no-memory');
  assert.equal(m.code, 0);
  assert.match(m.out.split('\n')[0], /lint-first/);
  assert.match(m.out, /OVERLAP/);
  const j = JSON.parse((await cli('match', 'changelog release', '--no-memory', '--json')).out);
  assert.equal(j.hits[0].id, 'other');
  const e = await cli('match');
  assert.equal(e.code, 1);
  assert.match(e.err, /needs "<text>"/);
}));

test('upsert: adds, then updates the same rule; refuses a record without text and an invalid mode', withFx(async () => {
  const add = await cli('upsert', '--source', '{"by":"operator"}', '--text', 'Always pin the runtime version in the CI workflow files.', '--id', 'pin-runtime', '--triggers', JSON.stringify([{ on: 'prompt', match: 'workflow' }]));
  assert.equal(add.code, 0);
  assert.match(add.out, /^added pin-runtime/);
  assert.equal(read().length, 1);
  const again = await cli('upsert', '--source', '{"by":"operator"}', '--text', 'Always pin the runtime version in the CI workflow files.', '--id', 'pin-runtime', '--triggers', JSON.stringify([{ on: 'prompt', match: 'workflow' }]));
  assert.equal(again.code, 0);
  assert.match(again.out, /^updated pin-runtime/);
  assert.equal(read().filter((r) => r.status === 'active').length, 1);
  const noText = await cli('upsert', '--source', '{"by":"operator"}', '--id', 'x-y');
  assert.equal(noText.code, 1);
  assert.match(noText.err, /^upsert:/);
  assert.equal((await cli('upsert', '--source', '{"by":"operator"}', '--text', 'x', '--mode', 'weird')).code, 1);
  assert.equal(read().length, 1);
}));

test('upsert: refuses a trigger, unless or after.unless that does not compile (naming the field); a long or slow regex is saved', withFx(async () => {
  const text = 'Always pin the runtime version in the CI workflow files.';
  const bad = await cli('upsert', '--source', '{"by":"operator"}', '--text', text, '--id', 'bad-trig', '--triggers', JSON.stringify([{ on: 'prompt', match: '(' }]));
  assert.equal(bad.code, 1);
  assert.match(bad.err, /triggers\[0\]\.match does not compile/);
  const badUnless = await cli('upsert', '--source', '{"by":"operator"}', '--text', text, '--id', 'bad-unless', '--triggers', JSON.stringify([{ on: 'prompt', match: 'workflow' }]), '--unless', '(');
  assert.equal(badUnless.code, 1);
  assert.match(badUnless.err, /unless does not compile/);
  assert.equal(existsSync(knowledgePath()) ? read().length : 0, 0, 'nothing was saved');
  const slow = await cli('upsert', '--source', '{"by":"operator"}', '--text', text, '--id', 'slow-trig', '--triggers', JSON.stringify([{ on: 'prompt', match: '(a+)+$' }]));
  assert.equal(slow.code, 0, slow.err);
  const long = await cli('upsert', '--source', '{"by":"operator"}', '--text', 'Pin every dependency version in the lockfile before a release is cut.', '--id', 'long-trig', '--triggers', JSON.stringify([{ on: 'prompt', match: 'a'.repeat(6000) }]));
  assert.equal(long.code, 0, long.err);
  assert.equal(read().length, 2);
}));

test('upsert: refuses and leaves an invalid-JSON store untouched', withFx(async () => {
  const file = seed('{ broken');
  const r = await cli('upsert', '--source', '{"by":"operator"}', '--text', 'Something worth remembering about releases.', '--id', 'rel-note', '--triggers', JSON.stringify([{ on: 'prompt', match: 'release' }]));
  assert.equal(r.code, 1);
  assert.equal(readFileSync(file, 'utf8'), '{ broken');
}));

test('supersede: closes the old record in favour of the new; refuses unknown ids and missing args', withFx(async () => {
  seed([rec(), rec({ id: 'newer', text: 'Run the formatter and the linter before any commit lands.' })]);
  const s = await cli('supersede', 'lint-first', 'newer');
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /superseded lint-first -> newer/);
  assert.equal(read().find((r) => r.id === 'lint-first').status, 'superseded');
  assert.equal((await cli('supersede', 'ghost', 'newer')).code, 1);
  assert.equal((await cli('supersede', 'newer')).code, 1);
}));

test('retire then restore; restore refused when a live copy would overlap; unknown id refused', withFx(async () => {
  seed([rec()]);
  const r = await cli('retire', 'lint-first');
  assert.equal(r.code, 0);
  assert.equal(read()[0].status, 'retired');
  assert.equal((await cli('list')).out.includes('lint-first'), false);
  const back = await cli('restore', 'lint-first');
  assert.equal(back.code, 0, back.err);
  assert.equal(read()[0].status, 'active');
  // retire it again, add an overlapping live copy, restore must refuse
  await cli('retire', 'lint-first');
  seed([{ ...rec(), status: 'retired' }, rec({ id: 'lint-twin' })]);
  const refused = await cli('restore', 'lint-first');
  assert.equal(refused.code, 1);
  assert.match(refused.err, /^restore:/);
  assert.equal(read().find((x) => x.id === 'lint-first').status, 'retired');
  assert.equal((await cli('retire', 'ghost')).code, 1);
  assert.equal((await cli('retire')).code, 1);
  assert.equal((await cli('restore')).code, 1);
}));

test('the script entry runs end to end against the temp config dir', withFx(async () => {
  seed([rec()]);
  const r = runScript('scripts/knowledge.mjs', ['list', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.records[0].id, 'lint-first');
  assert.equal(runScript('scripts/knowledge.mjs', ['show', 'ghost']).status, 1);
}));

test('parseArgs and parseJsonFlag', () => {
  assert.deepEqual(parseArgs(['a', '--k', 'v', '--j=w', '--b', '--c', 'x'], ['b']), { args: ['a'], flags: { k: 'v', j: 'w', b: true, c: 'x' } });
  assert.deepEqual(parseArgs(['--json', 'z', '--', '--lit']).args, ['z', '--lit']);
  assert.deepEqual(parseArgs(['--k', '--j']).flags, { k: true, j: true });
  assert.equal(parseJsonFlag(undefined, '--x'), undefined);
  assert.deepEqual(parseJsonFlag('{"a":1}', '--x'), { a: 1 });
  assert.throws(() => parseJsonFlag(true, '--x'), /needs a JSON value/);
  assert.throws(() => parseJsonFlag('{', '--x'), /not valid JSON/);
});

test('loader: picks up command files, skips broken, clashing and malformed ones, tolerates a missing dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-cmds-'));
  try {
    writeFileSync(join(dir, 'hello.mjs'), "export const command = { name: 'hello', summary: 's', usage: 'hello', booleans: ['loud'], run({ args, flags, out }) { out('hi ' + args.join(',') + (flags.loud ? '!' : '')); return 0; } };\n");
    writeFileSync(join(dir, 'clash.mjs'), "export const command = { name: 'list', run() { return 0; } };\n");
    writeFileSync(join(dir, 'nocmd.mjs'), 'export const other = 1;\n');
    writeFileSync(join(dir, 'broken.mjs'), 'export const command = {;\n');
    writeFileSync(join(dir, 'readme.txt'), 'ignored');
    const map = await loadCommands(dir);
    assert.ok(map.has('hello'));
    for (const c of BUILTIN_COMMANDS) assert.ok(map.has(c.name));
    assert.equal(map.get('list'), BUILTIN_COMMANDS[0]); // the clash did not replace the built-in
    assert.equal(map.size, BUILTIN_COMMANDS.length + 1);
    assert.equal((await loadCommands(join(dir, 'missing'))).size, BUILTIN_COMMANDS.length);
    assert.ok((await loadCommands()).size >= BUILTIN_COMMANDS.length);
    assert.ok(COMMAND_DIR.endsWith('knowledge-cmds'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('main: a command that throws exits 2 and prints the message', withFx(async () => {
  seed([rec()]);
  const r = await cli('test', 'x', '--args', 'nope');
  assert.equal(r.code, 2);
  assert.match(r.err, /^knowledge test:/);
}));
