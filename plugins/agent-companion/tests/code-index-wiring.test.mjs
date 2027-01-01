// Code index wiring (0.36.0 L14): the three PreToolUse hooks that may rewrite a call (bash-tail Bash, read-cap Read, subagent-context Grep).
// Static: one updatedInput owner per tool. End to end: a fixture repo indexed through the real CLI, the rewritten grep answers like the
// real one and logs the index path. Off by default: identical output to origin/main. Latency: p95 under 30 ms per new step.
// Grammars: AGENT_COMPANION_TEST_GRAMMARS, else downloaded (as code-index-cli.test.mjs does). Skips without node:sqlite or grammars.
import './helpers.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, cpSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sqliteAvailable } from '../scripts/lib/code-index/db.mjs';
import { ensureAll } from '../scripts/lib/code-index/grammars.mjs';
import { hooksConfig } from './lib/registrations.mjs';
import { codeIndexUse } from '../scripts/lib/feature-ledger-ci-use.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, '..');
const CLI = join(PLUGIN, 'scripts', 'code-index.mjs');
const nodeOk = Number(process.versions.node.split('.')[0]) >= 22;
const ON = { CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'demo',
  CLAUDE_PLUGIN_OPTION_CODE_INDEX_READ_NARROW: 'true', AC_CODE_INDEX_NO_SHADOW: '1' };
const OPTION_KEYS = ['CLAUDE_PLUGIN_OPTION_CODE_STORE', 'CLAUDE_PLUGIN_OPTION_CODE_INDEX', 'CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS',
  'CLAUDE_PLUGIN_OPTION_CODE_INDEX_READ_NARROW', 'CLAUDE_PLUGIN_OPTION_CODE_INDEX_GREP_NARROW', 'AC_CODE_INDEX_NO_SHADOW'];

// ---------------------------------------------------------------- static: one owner per tool --

const hooksJson = hooksConfig();
const scriptOf = (h) => { const a = [...(h.args || []), ...String(h.command || '').split(/\s+/)].find((x) => /hooks[\\/][\w.-]+\.mjs/.test(x)); return a ? /hooks[\\/]([\w.-]+\.mjs)/.exec(a)[1] : null; };
const emitsUpdatedInput = (file) => readFileSync(join(PLUGIN, 'hooks', file), 'utf8').split('\n').some((l) => /updatedInput/.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l));
const hooksFor = (tool) => hooksJson.hooks.PreToolUse
  .filter((g) => g.matcher === undefined || new RegExp(g.matcher).test(tool))
  .flatMap((g) => g.hooks.map(scriptOf)).filter(Boolean);

test('PreToolUse Bash, Read and Grep: exactly one hook can emit updatedInput, and it is the owner', () => {
  const owners = { Bash: 'bash-tail.mjs', Read: 'read-cap.mjs' };
  for (const tool of ['Bash', 'Read', 'Grep']) {
    const emitters = [...new Set(hooksFor(tool).filter(emitsUpdatedInput))];
    if (tool === 'Grep') { // Grep narrowing is deferred out of 0.36.0: today no hook rewrites a Grep; when it ships, subagent-context.mjs is the only owner.
      assert.ok(emitters.every((e) => e === 'subagent-context.mjs'), `Grep emitters: ${emitters}`);
      assert.ok(hooksFor('Grep').includes('subagent-context.mjs'));
    } else assert.deepEqual(emitters, [owners[tool]], `${tool} emitters: ${emitters}`);
  }
  assert.ok(hooksFor('Bash').includes('bash-tail.mjs') && hooksFor('Read').includes('read-cap.mjs'));
});

// ---------------------------------------------------------------- fixture built through the real CLI --

let skipWhy = !nodeOk ? 'node < 22' : !sqliteAvailable() ? 'node:sqlite with FTS5 is not available' : '';
let tmp; let repo; let state; let cliEnv; let teleFile; let hook;
const saved = {};
const gitIn = (args) => spawnSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' });
const bashExe = () => (process.platform === 'win32' && existsSync('C:/Program Files/Git/bin/bash.exe') ? 'C:/Program Files/Git/bin/bash.exe' : 'bash');
const rows = () => (existsSync(teleFile) ? readFileSync(teleFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sortedLines = (t) => String(t || '').split('\n').filter(Boolean).sort();

before(async () => {
  if (skipWhy) return;
  tmp = mkdtempSync(join(tmpdir(), 'ci-wire-'));
  state = join(tmp, 'state');
  repo = join(tmp, 'demo');
  teleFile = join(state, 'telemetry', 'code-index.jsonl');
  mkdirSync(join(repo, 'src'), { recursive: true });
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
  cliEnv = { ...process.env, AGENT_COMPANION_STATE_DIR: state, RESOURCE_QUEUE: '0', CLAUDE_CODE_SESSION_ID: 'wire-test' };
  writeFileSync(join(repo, 'src', 'users.js'), 'export function fetchUserRecord(id) {\n  return lookupTable[id];\n}\nexport class UserService {\n  getUserName(id) { return fetchUserRecord(id).name; }\n}\n'
    + Array.from({ length: 400 }, (_, i) => `// filler ${i}`).join('\n') + '\n');
  writeFileSync(join(repo, 'src', 'other.js'), 'import { fetchUserRecord } from "./users.js";\nexport const x = fetchUserRecord(2);\nexport function afe() { return 1; }\n');
  writeFileSync(join(repo, 'README.md'), '# Demo\nCalls fetchUserRecord somewhere.\n');
  gitIn(['init', '-q', '-b', 'main']);
  gitIn(['config', 'user.email', 'ci-test']); gitIn(['config', 'user.name', 'ci-test']); gitIn(['config', 'core.autocrlf', 'false']);
  gitIn(['add', '.']); gitIn(['commit', '-q', '-m', 'init']);
  const b = spawnSync(process.execPath, [CLI, 'build', '--root', repo], { cwd: repo, env: cliEnv, windowsHide: true, encoding: 'utf8' });
  if (!/build: 1 view/.test(b.stdout || '')) skipWhy = 'index build failed: ' + String(b.stdout || '') + String(b.stderr || '').slice(0, 200);
  if (skipWhy) return;
  for (const k of ['AGENT_COMPANION_STATE_DIR', ...OPTION_KEYS]) saved[k] = process.env[k];
  process.env.AGENT_COMPANION_STATE_DIR = state;
  Object.assign(process.env, ON);
  hook = {
    bash: await import('../hooks/bash-tail.mjs'),
    read: await import('../hooks/read-cap.mjs'),
    ctx: await import('../hooks/subagent-context.mjs'),
    lib: await import('../hooks/lib/code-index-hook.mjs'),
  };
});
after(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const T = (name, fn) => test(name, async (t) => { if (skipWhy) return t.skip(skipWhy); await fn(t); });
const payload = (extra = {}) => ({ session_id: 'wire-sess', agent_id: 'wire-agent', cwd: repo, ...extra });

T('end to end: the rewritten grep prints what the real grep prints (any order) and logs the index path', async (t) => {
  const orig = 'grep -rnw fetchUserRecord src README.md';
  const real = spawnSync(bashExe(), ['-c', orig], { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (real.error) return t.skip('no real grep on this machine');
  const before = rows().length;
  const rw = await hook.bash.codeIndexRewrite(payload(), orig);
  assert.ok(rw, JSON.stringify(rows().slice(before))); assert.ok(/code-index\.mjs"? grep --orig /.test(rw.command), 'the command was rewritten');
  const mine = spawnSync(bashExe(), ['-c', rw.command], { cwd: repo, env: cliEnv, encoding: 'utf8', windowsHide: true });
  assert.deepEqual(sortedLines(mine.stdout), sortedLines(real.stdout), mine.stderr);
  assert.equal(mine.status, real.status);
  assert.ok(sortedLines(real.stdout).length >= 3);
  const fresh = rows().slice(before);
  assert.ok(fresh.some((r) => r.action === 'rewrite' && r.outcome === 'rewritten' && r.feature === 'code_index'), JSON.stringify(fresh));
  assert.ok(fresh.some((r) => r.action === 'query' && r.source === 'rewrite'), JSON.stringify(fresh));
  assert.ok(!fresh.some((r) => r.action === 'fallback-exec'), 'no fallback exec');
  assert.ok(!fresh.some((r) => r.action === 'rewrite' && String(r.outcome).startsWith('pass:')));
});

T('end to end: the ledger joins the hook row and the CLI row of a rewritten grep by the command key (a hit, then a fallback)', async () => {
  const sid = 'wire-join';
  const env = { ...cliEnv, CLAUDE_CODE_SESSION_ID: sid };
  const before = rows().length;
  const hit = 'grep -rnw fetchUserRecord src README.md';
  const fall = 'grep -rnw fetchUserRecord src nosuchfile.js'; // the CLI hands a missing operand to the real grep
  for (const orig of [hit, fall]) {
    const rw = await hook.bash.codeIndexRewrite(payload({ session_id: sid }), orig);
    assert.ok(rw, 'rewritten: ' + orig);
    spawnSync(bashExe(), ['-c', rw.command], { cwd: repo, env, encoding: 'utf8', windowsHide: true });
  }
  const fresh = rows().slice(before).filter((r) => r.session === sid);
  const hooks = fresh.filter((r) => r.action === 'rewrite' && r.outcome === 'rewritten');
  assert.equal(hooks.length, 2, JSON.stringify(fresh));
  assert.notEqual(hooks[0].cmd, hooks[1].cmd);
  const q = fresh.find((r) => r.action === 'query' && r.source === 'rewrite');
  const f = fresh.find((r) => r.action === 'fallback-exec' && r.source === 'rewrite');
  assert.ok(q && f, JSON.stringify(fresh));
  assert.equal(q.cmd, hooks[0].cmd); assert.equal(q.outcome, 'answered');
  assert.equal(f.cmd, hooks[1].cmd); assert.match(f.reason, /operand missing/);
  const w = codeIndexUse({ rows: fresh.map((r) => ({ ...r, _t: Date.parse(r.ts) })) }).rewrites;
  assert.deepEqual([w.rewritten, w.answered, w.fell_back, w.unjoined, w.workers], [2, 1, 1, 0, 2]);
  assert.deepEqual(w.fallback_reasons, { 'not handled': 1 }); // the ledger groups every 'not handled: <detail>' under one code
  assert.ok(w.chars_returned > 0);
});

// ---------------------------------------------------------------- 0.36.0 hooks fix: H1 and H3 --

T('H1 Grep definition context: a declaration keyword plus a name (whitespace-separated) is definition-shaped; "typesafe" is not "type" + "safe"', async () => {
  const ask = (pattern) => hook.ctx.grepContext(payload({ tool_name: 'Grep', tool_input: { pattern } }));
  assert.match(await ask('function fetchUserRecord'), /Definitions of fetchUserRecord/);
  assert.match(await ask('export async function fetchUserRecord'), /Definitions of fetchUserRecord/);
  assert.match(await ask('class UserService'), /Definitions of UserService/);
  // "typesafe" stays one identifier: it is not read as the keyword "type" followed by "safe" (and "afe" is a real symbol here)
  assert.doesNotMatch(await ask('typesafe'), /afe/);
  assert.doesNotMatch(await ask('constafe'), /afe/);
  assert.match(await ask('afe'), /Definitions of afe/);
});

T('H3 code_index_projects gates the Grep context, the Read narrowing, the Bash rewrite and findRoot', async () => {
  const file = join(repo, 'src', 'users.js');
  const prev = process.env.CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS;
  try {
    const ask = () => hook.ctx.grepContext(payload({ tool_name: 'Grep', tool_input: { pattern: 'fetchUserRecord' } }));
    const narrow = () => { hook.lib.noteNamedSymbol('wire-sess', 'wire-agent', 'fetchUserRecord'); return hook.read.narrowRange(payload(), file); };
    const rewrite = () => hook.bash.codeIndexRewrite(payload(), 'grep -rnw fetchUserRecord src');
    assert.match(await ask(), /Definitions of fetchUserRecord/);
    assert.ok(await narrow()); assert.ok(await rewrite()); assert.equal(hook.lib.findRoot(repo), repo);
    for (const off of ['other', '']) { // an unlisted repo, and an empty list (matches nothing)
      process.env.CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS = off;
      assert.equal(await ask(), '', `grepContext, projects="${off}"`);
      assert.equal(await narrow(), null, `narrowRange, projects="${off}"`);
      assert.ok(!(await rewrite()), `bash rewrite, projects="${off}"`);
      assert.equal(hook.lib.findRoot(repo), null, `findRoot, projects="${off}"`);
    }
  } finally { if (prev === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS; else process.env.CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS = prev; }
});

// ---------------------------------------------------------------- off by default: same as origin/main --

T('options off: bash-tail, read-cap and subagent-context emit exactly what they emit on origin/main', (t) => {
  const arch = spawnSync('git', ['archive', 'origin/main:plugins/agent-companion'], { cwd: join(PLUGIN, '..', '..'), windowsHide: true, maxBuffer: 1 << 29 });
  if (arch.status !== 0 || !arch.stdout?.length) return t.skip('origin/main is not available');
  const base = mkdtempSync(join(tmpdir(), 'ci-wire-base-'));
  try {
    const tar = spawnSync('tar', ['-x', '-C', base], { input: arch.stdout, windowsHide: true });
    if (tar.status !== 0) return t.skip('tar is not available');
    const baseRoot = base;
    const big = join(repo, 'src', 'users.js');
    const cases = [
      ['hooks/bash-tail.mjs', { tool_name: 'Bash', tool_input: { command: 'grep -rnw fetchUserRecord src' } }],
      ['hooks/read-cap.mjs', { tool_name: 'Read', agent_id: 'wire-agent', agent_type: 'agent-companion:ac-sonnet-low', tool_input: { file_path: big } }],
      ['hooks/subagent-context.mjs', { tool_name: 'Grep', tool_input: { pattern: 'fetchUserRecord' } }],
    ];
    const env = { ...process.env, AGENT_COMPANION_STATE_DIR: join(tmp, 'state-off'), CLAUDE_PLUGIN_ROOT: undefined };
    for (const k of OPTION_KEYS) delete env[k];
    env.CLAUDE_PLUGIN_OPTION_READ_CAP_LINES = '300'; // the shipped default differs from origin/main, so both sides get the same cap
    for (const [rel, extra] of cases) {
      const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'off-sess', cwd: repo, ...extra });
      const run = (root) => spawnSync(process.execPath, [join(root, rel)], { input, cwd: repo, env: { ...env, CLAUDE_PLUGIN_ROOT: root }, encoding: 'utf8', windowsHide: true, timeout: 20000 });
      const mine = run(PLUGIN); const theirs = run(baseRoot);
      assert.equal(mine.status, theirs.status, rel + ' ' + String(theirs.stderr).slice(0, 300) + ' ' + String(mine.stderr).slice(0, 300));
      assert.equal(mine.stdout, theirs.stdout, rel);
    }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- latency --

T('p95 under 30 ms per new step: grep rewrite, read narrowing, Grep definition context (in process, populated DB)', async () => {
  const p95 = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length * 0.95)];
  const time = async (fn) => { const t0 = process.hrtime.bigint(); await fn(); return Number(process.hrtime.bigint() - t0) / 1e6; };
  const file = join(repo, 'src', 'users.js');
  const steps = {
    bash_rewrite: async () => assert.ok(await hook.bash.codeIndexRewrite(payload(), 'grep -rnw fetchUserRecord src')),
    read_narrow: async () => { hook.lib.noteNamedSymbol('wire-sess', 'wire-agent', 'fetchUserRecord'); assert.ok(await hook.read.narrowRange(payload(), file)); },
    grep_context: async () => assert.match(await hook.ctx.grepContext(payload({ tool_name: 'Grep', tool_input: { pattern: 'fetchUserRecord' } })), /Definitions of fetchUserRecord/),
  };
  for (const [k, fn] of Object.entries(steps)) {
    await fn(); // load the libraries once, as a hook process does
    const v = [];
    for (let i = 0; i < 50; i++) v.push(await time(fn));
    console.log(`# ${k} p95 ${p95(v).toFixed(2)} ms (hook budget 30 ms)`);
    assert.ok(p95(v) < 30, `${k} p95 ${p95(v)} ms`);
  }
});

// ---------------------------------------------------------------- the whole hook as a process --

T('process level: hooks/bash-tail.mjs rewrites grep -rnw, and the rewritten command matches real grep (match, no match, file edited after the build)', async (t) => {
  // The hook reads permission rules from settings, walking up from the repo to the home override: make the temp dir the home, so the walk ends there and never reaches the real one.
  const fakeHome = tmp; mkdirSync(join(fakeHome, '.claude'), { recursive: true });
  const hookEnv = { ...cliEnv, ...ON, AGENT_COMPANION_HOME_OVERRIDE: fakeHome, CLAUDE_CONFIG_DIR: join(fakeHome, '.claude') };
  delete hookEnv.CLAUDE_PROJECT_DIR;
  const run = (command) => {
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, permission_mode: 'bypassPermissions',
      cwd: repo, session_id: 'wire-proc-sess', agent_id: 'wire-proc-agent' });
    const h = spawnSync(process.execPath, [join(PLUGIN, 'hooks', 'bash-tail.mjs')], { cwd: repo, env: hookEnv, input, encoding: 'utf8', windowsHide: true });
    assert.equal(h.status, 0, h.stderr);
    return h.stdout ? (JSON.parse(h.stdout)?.hookSpecificOutput?.updatedInput?.command ?? `no updatedInput: ${h.stdout.slice(0, 300)}`) : `no output: ${h.stderr}`;
  };
  const compare = (orig, label) => {
    const real = spawnSync(bashExe(), ['-c', orig], { cwd: repo, encoding: 'utf8', windowsHide: true });
    if (real.error) return null;
    const cmd = run(orig);
    assert.ok(cmd && /code-index\.mjs"? grep --orig /.test(cmd), `${label}: the hook rewrote the command: ${cmd}`);
    const mine = spawnSync(bashExe(), ['-c', cmd], { cwd: repo, env: hookEnv, encoding: 'utf8', windowsHide: true });
    assert.deepEqual(sortedLines(mine.stdout), sortedLines(real.stdout), `${label}: stdout (${mine.stderr})`);
    assert.equal(mine.status, real.status, `${label}: exit code`);
    return real;
  };
  const hit = compare('grep -rnw fetchUserRecord src', 'match');
  if (!hit) return t.skip('no real grep on this machine');
  assert.equal(hit.status, 0); assert.ok(sortedLines(hit.stdout).length >= 3);
  const miss = compare('grep -rnw noSuchIdentifierAnywhere src', 'no match');
  assert.equal(miss.status, 1); assert.equal(miss.stdout, '');
  // a file edited after the build, not committed: the rewritten command must still print what real grep prints
  const other = join(repo, 'src', 'other.js');
  const before = readFileSync(other, 'utf8');
  try {
    writeFileSync(other, before + 'export const y = fetchUserRecord(3);\nexport const z = lateAddedIdent(4);\n');
    const edited = compare('grep -rnw fetchUserRecord src', 'edited file');
    assert.ok(sortedLines(edited.stdout).some((l) => /fetchUserRecord\(3\)/.test(l)), 'the edit is in real grep output');
    const late = compare('grep -rnw lateAddedIdent src', 'edited file, new identifier');
    assert.equal(late.status, 0);
  } finally { writeFileSync(other, before); }
});
