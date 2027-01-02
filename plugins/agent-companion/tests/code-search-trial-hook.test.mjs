// Code search trial hook (hooks/code-search-trial.mjs, ADR 0017): the fall-through rows, the two halves, the log row, and that the
// trial's lookup runs no git while `code-index.mjs search` still does. Fixture repo "demo" indexed through the real CLI.
// Grammars: AGENT_COMPANION_TEST_GRAMMARS, else downloaded. Skips without node:sqlite or grammars.
import './helpers.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, cpSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { realTmpdir, runHook } from './helpers.mjs';
import { sqliteAvailable } from '../scripts/lib/code-index/db.mjs';
import { ensureAll } from '../scripts/lib/code-index/grammars.mjs';
import { normPath, hashId } from '../scripts/lib/code-index/repos.mjs';
import { search } from '../scripts/lib/code-index/search.mjs';
import { armOf, lookup } from '../hooks/lib/code-search-trial.mjs';
import { handle } from '../hooks/code-search-trial.mjs';
import { rowMatches, selectHandlers } from '../hooks/lib/dispatch-match.mjs';
import { grepContext } from '../hooks/subagent-context.mjs';
import { attribute } from '../scripts/lib/feature-ledger-lib.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(PLUGIN, 'scripts', 'code-index.mjs');
const ON = { CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'demo',
  CLAUDE_PLUGIN_OPTION_CODE_SEARCH_TRIAL: 'true', AC_CODE_INDEX_NO_SHADOW: '1' };

let skipWhy = Number(process.versions.node.split('.')[0]) < 22 ? 'node < 22' : !sqliteAvailable() ? 'node:sqlite with FTS5 is not available' : '';
let tmp; let repo; let state; let cliEnv;
const saved = {};
const gitIn = (dir, args) => spawnSync('git', args, { cwd: dir, windowsHide: true, encoding: 'utf8' });
const readRows = (dir = state) => {
  const f = join(dir, 'telemetry', 'code-index.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.feature === 'code_search_trial') : [];
};

function makeRepo(dir, files) {
  mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); }
  gitIn(dir, ['init', '-q', '-b', 'main']);
  gitIn(dir, ['config', 'user.email', 'ci-test']); gitIn(dir, ['config', 'user.name', 'ci-test']); gitIn(dir, ['config', 'core.autocrlf', 'false']);
  gitIn(dir, ['add', '.']); gitIn(dir, ['commit', '-q', '-m', 'init']);
}
const build = (dir) => {
  const b = spawnSync(process.execPath, [CLI, 'build', '--root', dir], { cwd: dir, env: cliEnv, windowsHide: true, encoding: 'utf8' });
  if (!/build: 1 view/.test(b.stdout || '')) skipWhy = 'index build failed: ' + String(b.stdout || '') + String(b.stderr || '').slice(0, 200);
};

before(async () => {
  if (skipWhy) return;
  tmp = mkdtempSync(join(realTmpdir(), 'cst-hook-'));
  state = join(tmp, 'state');
  repo = join(tmp, 'demo');
  const grammars = join(state, 'state', 'code-index', 'grammars');
  mkdirSync(dirname(grammars), { recursive: true });
  try {
    if (process.env.AGENT_COMPANION_TEST_GRAMMARS) {
      try { symlinkSync(process.env.AGENT_COMPANION_TEST_GRAMMARS, grammars, 'junction'); } catch { cpSync(process.env.AGENT_COMPANION_TEST_GRAMMARS, grammars, { recursive: true }); }
    } else {
      const r = await ensureAll(undefined, { dir: grammars, timeoutMs: 120_000, fetchImpl: globalThis.fetch });
      if (!r.runtime.ok || !Object.values(r.grammars).every((g) => g.ok)) skipWhy = 'grammars could not be installed (offline?)';
    }
  } catch { skipWhy = 'grammars could not be installed (offline?)'; }
  if (skipWhy) return;
  cliEnv = { ...process.env, AGENT_COMPANION_STATE_DIR: state, RESOURCE_QUEUE: '0', CLAUDE_CODE_SESSION_ID: 'cst-hook', AC_CODE_INDEX_NO_SHADOW: '1' };
  makeRepo(repo, {
    'src/users.js': 'export function fetchUserRecord(id) {\n  return lookupTable[id];\n}\n',
    'src/other.js': 'import { fetchUserRecord } from "./users.js";\nexport const x = fetchUserRecord(2);\n',
  });
  build(repo);
  for (const k of ['AGENT_COMPANION_STATE_DIR', ...Object.keys(ON)]) saved[k] = process.env[k];
  process.env.AGENT_COMPANION_STATE_DIR = state;
  Object.assign(process.env, ON);
});
after(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const T = (name, fn) => test(name, async (t) => { if (skipWhy) return t.skip(skipWhy); await fn(t); });

/** An agent id whose search for these names falls in `half`; `tag` keeps tests apart (the repeat state is per agent). */
function agentIn(half, names, tag) {
  for (let i = 0; i < 200; i++) if (armOf(`agent:${tag}-${i}`, names) === half) return `${tag}-${i}`;
  throw new Error('no agent id for ' + half);
}
let calls = 0;
const grepCall = (agent, pattern, extra = {}) => ({ session_id: 'cst-sess', agent_id: agent, agent_type: 'worker', tool_use_id: `toolu_${++calls}`, cwd: repo,
  tool_name: 'Grep', tool_input: { pattern }, tool_response: { filenames: [join(repo, 'src', 'users.js')] }, ...extra });
const bashCall = (agent, command, extra = {}) => ({ ...grepCall(agent, ''), tool_name: 'Bash', tool_input: { command },
  tool_response: { stdout: 'src/users.js:1:export function fetchUserRecord(id) {\n' }, ...extra });
const NAME = 'fetchUserRecord';
/** Run one call and return its output and the rows it wrote. */
async function run(p, event = 'post', deps = {}, dir = state) {
  const before = readRows(dir).length;
  const out = await handle(p, event, { ...deps, lookup: { deadlineMs: 20_000, ...deps.lookup } });
  return { out, rows: readRows(dir).slice(before) };
}
const served = (tag) => agentIn('served', [NAME], tag);

test('the entry statically imports context.mjs only, so a call with the option off loads no code index module', () => {
  const src = readFileSync(join(PLUGIN, 'hooks', 'code-search-trial.mjs'), 'utf8');
  assert.deepEqual([...src.matchAll(/^import [^;]*?from '(\.[^']+)';/gm)].map((m) => m[1]), ['./lib/context.mjs']);
});

T('served half: the text is added next to the result and the row says so', async () => {
  const agent = served('a');
  const { out, rows } = await run(grepCall(agent, NAME));
  assert.equal(out?.hookSpecificOutput.hookEventName, 'PostToolUse', JSON.stringify(rows));
  assert.match(out.hookSpecificOutput.additionalContext, /^\[code-search\] From the code index: fetchUserRecord: src\/users\.js:1 \(function\)/);
  for (const script of ['code-search-trial.mjs', 'bash-exit.mjs', 'dispatch.mjs', null]) assert.equal(attribute(script, out.hookSpecificOutput.additionalContext), 'code_search_trial', String(script));
  assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName']);
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.deepEqual([r.action, r.arm, r.arm_key, r.event, r.tool, r.form, r.list, r.query, r.names, r.names_matched], ['search', 'served', `agent:${agent}`, 'post', 'Grep', 'grep_tool', false, NAME, [NAME], [NAME]]);
  assert.deepEqual([r.eligible, r.in_comparison, r.index_state, r.would_serve, r.would_reason, r.served, r.agent_id, r.agent_type, r.trial_version], [true, true, 'fresh', true, 'none', true, agent, 'worker', 1]);
  assert.deepEqual([r.grep_paths, r.grep_paths_total, r.added_chars], [['src/users.js'], 1, out.hookSpecificOutput.additionalContext.length]);
  assert.ok(r.index_paths.includes('src/users.js') && r.index_hits >= 1 && r.added_ms >= r.lookup_ms && r.plugin_version && r.search_id.length === 16);
});

T('control half: the same lookup, nothing added', async () => {
  const { out, rows } = await run(grepCall(agentIn('control', [NAME], 'c'), NAME));
  assert.equal(out, null);
  assert.deepEqual([rows[0].arm, rows[0].would_serve, rows[0].served, rows[0].added_chars, rows[0].index_state], ['control', true, false, 0, 'fresh']);
});

T('exact_definition: true, false and null, in both halves', async () => {
  const boom = { lookup: { search: () => { throw new Error('boom'); } } };
  const gone = { lookup: { search: () => ({ ok: true, hits: [
    { type: 'def', path: 'src/gone.js', start: 1, name: NAME, kind: 'function' },
    { type: 'text', path: 'src/other.js', line: 1, snippet: `import { ${NAME} }` }] }) } };
  for (const half of ['served', 'control']) {
    const one = async (name, deps, tag) => (await run(grepCall(agentIn(half, [name], `ed-${tag}`), name), 'post', deps)).rows[0];
    const got = async (name, deps, tag) => { const r = await one(name, deps, tag); return [r.arm, r.index_state, r.exact_definition]; };
    assert.deepEqual(await got(NAME, {}, 'def'), [half, 'fresh', true]);
    assert.deepEqual(await got('lookupTable', {}, 'text'), [half, 'fresh', false]); // a text match only
    assert.deepEqual(await got('nothingCalledThis', {}, 'none'), [half, 'fresh', false]);
    assert.deepEqual(await got(NAME, gone, 'gone'), [half, 'fresh', false]); // the definition's file is gone: dropped, so it does not count
    assert.deepEqual(await got(NAME, boom, 'err'), [half, 'error', null]);
  }
  const logged = (await run(bashCall('ed-count', `grep -c ${NAME} src/users.js`))).rows[0];
  assert.deepEqual([logged.in_comparison, logged.would_reason, logged.exact_definition], [false, 'count_only', null]);
  // a failed call is logged only, but its lookup ran
  const failed = (await run(bashCall('ed-failed', `grep -rn ${NAME} src`), 'failed', { failureDelivers: false })).rows[0];
  assert.deepEqual([failed.in_comparison, failed.exact_definition], [false, true]);
});

T('several names: one the index knows is enough, and the text names only that one', async () => {
  const names = ['notHereAlpha', NAME, 'notHereGamma'];
  const { out, rows } = await run(grepCall(agentIn('served', names, 'abc'), names.join('|')));
  const text = out.hookSpecificOutput.additionalContext;
  assert.ok(text.includes(NAME) && !/notHere/.test(text), text);
  assert.deepEqual([rows[0].would_serve, rows[0].names, rows[0].names_matched, rows[0].list], [true, names, [NAME], true]);
});

T('a repeat of the same search by the same agent links to the earlier call; an unreadable state file means no repeat', async () => {
  const agent = served('rep');
  const first = grepCall(agent, NAME);
  assert.equal((await run(first)).rows[0].repeat_of_search_id, null);
  const again = await run(bashCall(agent, `grep -rn ${NAME} src`));
  assert.equal(again.rows[0].repeat_of_search_id, first.tool_use_id);
  assert.equal(again.rows[0].served, true);
  const dir = join(state, 'state', 'code-index', 'trial');
  for (const f of readdirSync(dir)) writeFileSync(join(dir, f), 'not json');
  const third = await run(grepCall(agent, NAME));
  assert.deepEqual([third.rows[0].repeat_of_search_id, third.rows[0].served], [null, true]);
});

T('a failed Bash call: the served half gets the text; with delivery off nothing is added and the row leaves the comparison', async () => {
  const p = bashCall(served('f'), `grep -rn ${NAME} nowhere`, { tool_response: undefined, error: 'Exit code 1' });
  const on = await run(p, 'failed');
  assert.equal(on.out.hookSpecificOutput.hookEventName, 'PostToolUseFailure');
  assert.deepEqual([on.rows[0].event, on.rows[0].served, on.rows[0].grep_paths], ['failed', true, []]);
  const off = await run(p, 'failed', { failureDelivers: false });
  assert.equal(off.out, null);
  assert.deepEqual([off.rows[0].would_serve, off.rows[0].would_reason, off.rows[0].in_comparison, off.rows[0].index_state], [false, 'failed_call_no_delivery', false, 'fresh']);
});

T('a file changed outside the edit tools gives no line from it; unchanged files still answer', async () => {
  const dir = join(tmp, 'stale', 'demo');
  makeRepo(dir, {
    'src/a.js': 'export function fetchUserRecord(id) {\n  return lookupTable[id];\n}\n',
    'src/b.js': 'export function saveUserRecord(id) {\n  return lookupTable[id];\n}\n',
  });
  build(dir);
  const ask = (names) => lookup(dir, names, { deadlineMs: 20_000 });
  const clean = await ask(['fetchUserRecord', 'saveUserRecord']);
  assert.deepEqual([clean.index_state, clean.hits.map((h) => h.places[0].path)], ['fresh', ['src/a.js', 'src/b.js']], JSON.stringify(clean));
  writeFileSync(join(dir, 'src', 'a.js'), '// added by a formatter\n' + readFileSync(join(dir, 'src', 'a.js'), 'utf8'));
  const one = await ask(['fetchUserRecord', 'saveUserRecord']);
  assert.deepEqual([one.index_state, one.hits.map((h) => h.name), one.paths], ['fresh', ['saveUserRecord'], ['src/b.js']], JSON.stringify(one));
  const agent = agentIn('served', [NAME], 'stale');
  const { out, rows } = await run(grepCall(agent, NAME, { cwd: dir }));
  assert.equal(out, null);
  assert.deepEqual([rows[0].index_state, rows[0].would_reason, rows[0].would_serve, rows[0].served, rows[0].index_hits], ['stale_file', 'stale_file', false, false, 0]);
  rmSync(join(dir, 'src', 'b.js'));
  assert.equal((await ask(['saveUserRecord'])).index_state, 'stale_file');
});

T('a name is not answered with the definition of a longer name', async () => {
  const dir = join(tmp, 'partial', 'demo');
  makeRepo(dir, { 'src/a.js': 'export function getUserById(id) {\n  return id;\n}\n' });
  build(dir);
  const got = await lookup(dir, ['getUser'], { deadlineMs: 20_000 });
  assert.deepEqual([got.index_state, got.hits], ['fresh', []], JSON.stringify(got));
  assert.equal((await lookup(dir, ['getUserById'], { deadlineMs: 20_000 })).hits[0].places[0].line, 1);
});

T('a count and a files-without-match search are logged rows with no arm and no lookup', async () => {
  const agent = served('c');
  for (const [command, reason] of [[`grep -c ${NAME} src/users.js`, 'count_only'], [`grep -L ${NAME} src/other.js`, 'files_without_match']]) {
    const { out, rows } = await run(bashCall(agent, command));
    assert.equal(out, null);
    assert.deepEqual([rows.length, rows[0].would_reason, rows[0].eligible, rows[0].in_comparison, rows[0].arm, rows[0].index_state], [1, reason, false, false, null, null], command);
  }
});

T('nothing and no row: option off, code_index off, project not listed, no repo, not eligible, background', async () => {
  const agent = served('n');
  const nothing = async (p, why) => { const { out, rows } = await run(p); assert.deepEqual([out, rows], [null, []], why); };
  const withEnv = async (key, value, fn) => { const keep = process.env[key]; process.env[key] = value; try { await fn(); } finally { process.env[key] = keep; } };
  await withEnv('CLAUDE_PLUGIN_OPTION_CODE_SEARCH_TRIAL', 'false', () => nothing(grepCall(agent, NAME), 'option off'));
  await withEnv('CLAUDE_PLUGIN_OPTION_CODE_INDEX', 'false', () => nothing(grepCall(agent, NAME), 'code_index off'));
  await withEnv('CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS', 'another', () => nothing(grepCall(agent, NAME), 'not listed'));
  await nothing(grepCall(agent, NAME, { cwd: tmp }), 'no repo');
  await nothing(grepCall(agent, 'fetch.*Record'), 'regex');
  await nothing(bashCall(agent, 'npm test'), 'no search');
  await nothing(bashCall(agent, `grep -rn ${NAME} src`, { tool_input: { command: `grep -rn ${NAME} src`, run_in_background: true } }), 'run_in_background');
  await nothing(bashCall(agent, `grep -rn ${NAME} src`, { tool_response: { stdout: '', backgroundTaskId: 'b1' } }), 'moved to the background');
  await nothing({ ...grepCall(agent, NAME), tool_name: 'Read' }, 'another tool');
});

T('logged, not served: git grep and a grep over command output get a row with no half and no lookup', async () => {
  const agent = served('l');
  for (const [cmd, reason] of [[`git grep ${NAME}`, 'form:git-grep'], [`npm test | grep ${NAME}`, 'filters_command_output']]) {
    const { out, rows } = await run(bashCall(agent, cmd));
    assert.equal(out, null);
    assert.deepEqual([rows[0].would_reason, rows[0].eligible, rows[0].in_comparison, rows[0].arm, rows[0].index_state, rows[0].names, rows[0].served], [reason, false, false, null, null, [NAME], false], cmd);
  }
});

T('no answer, both halves alike: no_match, error, timeout, no_index, no_view', async () => {
  const check = async (p, reason, deps, dir) => {
    const { out, rows } = await run(p, 'post', deps, dir);
    assert.deepEqual([out, rows[0].would_reason, rows[0].would_serve, rows[0].served, rows[0].names_matched], [null, reason, false, false, []], reason);
  };
  await check(grepCall(agentIn('served', ['nothingCalledThis'], 'm'), 'nothingCalledThis'), 'no_match');
  await check(grepCall(served('e'), NAME), 'error', { lookup: { search: () => { throw new Error('boom'); } } });
  let clock = 0;
  await check(grepCall(served('t'), NAME), 'timeout', { lookup: { deadlineMs: 400, search: () => { clock += 500; return { ok: true, hits: [] }; }, now: () => clock } });

  const empty = join(tmp, 'empty-state');
  process.env.AGENT_COMPANION_STATE_DIR = empty;
  try { await check(grepCall(served('i'), NAME), 'no_index', {}, empty); } finally { process.env.AGENT_COMPANION_STATE_DIR = state; }

  const unbuilt = join(tmp, 'elsewhere', 'demo');
  makeRepo(unbuilt, { 'a.js': 'export const a = 1;\n' });
  await check(grepCall(served('v'), NAME, { cwd: unbuilt }), 'no_view');
});

T('a handler that throws adds nothing and logs an error row', async () => {
  const { out, rows } = await run(grepCall(served('x'), NAME), 'post', { now: () => { throw new Error('boom'); } });
  assert.equal(out, null);
  assert.deepEqual([rows[0].would_reason, rows[0].served, rows[0].would_serve], ['error', false, false]);
});

T('as a process: the served half prints the hook output, the option off prints nothing', () => {
  const p = grepCall(served('proc'), NAME);
  const on = runHook('hooks/code-search-trial.mjs', p, { env: { ...ON, AGENT_COMPANION_STATE_DIR: state }, cwd: repo, args: ['--event', 'post'] });
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.json.hookSpecificOutput.additionalContext, /fetchUserRecord: src\/users\.js:1/);
  const off = runHook('hooks/code-search-trial.mjs', p, { env: { ...ON, AGENT_COMPANION_STATE_DIR: state, CLAUDE_PLUGIN_OPTION_CODE_SEARCH_TRIAL: 'false' }, cwd: repo, args: ['--event', 'post'] });
  assert.deepEqual([off.status, off.stdout], [0, '']);
});

// The one git search: a constant behind more than 40 text hits, whose declaring line only `git grep` finds.
T('the trial looks up without git grep; `code-index.mjs search` still finds the declaring line with it', async () => {
  const many = join(tmp, 'many', 'demo');
  const filler = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`src/m${i}.js`, `const quota = ${i};\nexport function m${i}() { return quota; }\n`]));
  const other = Array.from({ length: 80 }, (_, i) => `w${i}`).join(' ');
  makeRepo(many, { ...filler, 'test/helpers/deep/quota-check.test.js': `// ${other}\nif (on) {\n  const QUOTA = 3;\n  use(QUOTA);\n}\n` });
  build(many);
  const seen = []; const tops = [];
  const got = await lookup(many, ['QUOTA'], { deadlineMs: 20_000, search: (db, name, o) => { seen.push(o.gitGrep); const res = search(db, name, o); tops.push(res.hits[0]?.path); return res; } });
  assert.deepEqual([got.index_state, seen], ['fresh', [false]]);
  assert.notEqual(tops[0], 'test/helpers/deep/quota-check.test.js', 'the fixture needs the git grep to put the declaring file first');
  const cli = spawnSync(process.execPath, [CLI, 'search', 'QUOTA'], { cwd: many, env: cliEnv, windowsHide: true, encoding: 'utf8' });
  assert.match(String(cli.stdout).split('\n').find((l) => /\.js/.test(l)) ?? '', /quota-check\.test\.js:3/, cli.stdout + cli.stderr);
});

// ---------------------------------------------------------------- wiring --

const handlers = JSON.parse(readFileSync(join(PLUGIN, 'hooks', 'handlers.json'), 'utf8'));
const trialRow = handlers.find((r) => r.id === 'posttooluse.code-search-trial');

test('the option is declared and off by default', () => {
  const spec = JSON.parse(readFileSync(join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig.code_search_trial;
  assert.deepEqual([spec.type, spec.default], ['boolean', false]);
});

test('the dispatcher picks the row for a search and the Grep tool, never for a Bash call without a search', () => {
  const picked = (tool_name, tool_input) => selectHandlers(handlers, 'PostToolUse', { tool_name, tool_input }).some((r) => r.id === trialRow.id);
  for (const command of ['npm test', 'git status', 'ls -la', 'cargo build', 'rgb-tool x']) assert.equal(picked('Bash', { command }), false, command);
  for (const command of ['grep -rn a .', 'RG foo', 'findstr x y', 'Get-Content a | Select-String b', 'cat a | sls b', 'git grep x']) assert.equal(picked('PowerShell', { command }), true, command);
  assert.equal(picked('Grep', { pattern: 'abc' }), true);
  assert.equal(picked('Read', { file_path: 'a' }), false);
  assert.equal(rowMatches({ matcher: 'Bash', commandFilter: '(' }, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'x' } }), true, 'a bad regex passes');
});

test("bash-exit's filter for failed searches is the row's commandFilter", () => {
  const src = readFileSync(join(PLUGIN, 'hooks', 'bash-exit.mjs'), 'utf8');
  assert.equal(/const FAILED_SEARCH = \/(.*)\/i;/.exec(src)[1], trialRow.commandFilter);
});

T('failure event through bash-exit: the served half gets the text, and the option off gets nothing', () => {
  const p = bashCall(served('be'), `grep -rn ${NAME} nowhere`, { tool_response: undefined, error: 'Exit code 2', hook_event_name: 'PostToolUseFailure' });
  const env = { ...ON, AGENT_COMPANION_STATE_DIR: state };
  const before = readRows().length;
  const on = runHook('hooks/bash-exit.mjs', p, { env, cwd: repo });
  assert.equal(on.status, 0, on.stderr);
  assert.equal(on.json?.hookSpecificOutput.hookEventName, 'PostToolUseFailure', on.stdout + on.stderr);
  assert.deepEqual(readRows().slice(before).map((r) => [r.event, r.served]), [['failed', true]]);
  const silent = runHook('hooks/bash-exit.mjs', p, { env: { ...env, CLAUDE_PLUGIN_OPTION_BASH_EXIT_TELEMETRY: 'false' }, cwd: repo });
  assert.match(silent.json?.hookSpecificOutput.additionalContext ?? '', /\[code-search\] /, 'the trial does not depend on the exit log');
  const off = runHook('hooks/bash-exit.mjs', p, { env: { ...env, CLAUDE_PLUGIN_OPTION_CODE_SEARCH_TRIAL: 'false' }, cwd: repo });
  assert.deepEqual([off.status, off.stdout], [0, '']);
});

T('the Grep note steps aside for a search the trial counts, and only while the trial is on', async () => {
  const p = grepCall('note-agent', NAME);
  assert.equal(await grepContext(p), '');
  const all = readFileSync(join(state, 'telemetry', 'code-index.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(all.at(-1).outcome, 'pass:trial');
  const keep = process.env.CLAUDE_PLUGIN_OPTION_CODE_SEARCH_TRIAL;
  process.env.CLAUDE_PLUGIN_OPTION_CODE_SEARCH_TRIAL = 'false';
  try { assert.match(await grepContext(p), /Definitions of fetchUserRecord/); } finally { process.env.CLAUDE_PLUGIN_OPTION_CODE_SEARCH_TRIAL = keep; }
});

T('lookup: a moved head and pending dirty marks add nothing', async () => {
  const dir = join(state, 'state', 'code-index', 'dirty');
  mkdirSync(dir, { recursive: true });
  const mark = join(dir, hashId(normPath(repo)) + '.jsonl');
  writeFileSync(mark, '{}\n');
  const dirty = await run(grepCall(served('d'), NAME));
  assert.deepEqual([dirty.out, dirty.rows[0].would_reason], [null, 'dirty']);
  rmSync(mark);
  gitIn(repo, ['commit', '-q', '--allow-empty', '-m', 'next']);
  const stale = await run(grepCall(served('s'), NAME));
  assert.deepEqual([stale.out, stale.rows[0].would_reason], [null, 'stale']);
});
