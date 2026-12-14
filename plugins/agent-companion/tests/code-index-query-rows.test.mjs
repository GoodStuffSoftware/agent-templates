// Who asked, where, and where the answer came from (0.36.20): the query rows of telemetry/code-index.jsonl carry the worker's id (put on the
// command by the Bash hook, because the environment of a command has only the session id), the folder (a hash), whether the answer came from the
// folder's own view or the main checkout's copy, and how long the command waited for a new view. Covers the tagging function, the hook step
// that applies it, and the rows of search, outline, and the grep rewrite. A temporary store and temporary git repos with a plain parser.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sqliteAvailable, openCodeDb, closeDb } from '../scripts/lib/code-index/db.mjs';
import { reindexView } from '../scripts/lib/code-index/indexer.mjs';
import { runJob, claimPending, pendingPath, pendingScope } from '../scripts/lib/code-index/index-worker.mjs';
import { normPath, hashId } from '../scripts/lib/code-index/repos.mjs';
import { agentOf } from '../scripts/code-index.mjs';
import { tagAgentId, validAgentId } from '../hooks/lib/code-index-hook.mjs';
import { makeFixture, runHook } from './helpers.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';
const CLI = fileURLToPath(new URL('../scripts/code-index.mjs', import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-qrow-')));
test.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

// ---- the tagging function (pure) ----------------------------------------------------------------------

const CALL = 'node "C:/p/scripts/code-index.mjs"';
test('tagAgentId: a query call gets --agent-id after search or outline, wherever it stands in the command', () => {
  assert.equal(tagAgentId(`${CALL} search "a b"`, 'wkr-a1'), `${CALL} search --agent-id wkr-a1 "a b"`);
  assert.equal(tagAgentId(`${CALL} outline src/x.js --json`, 'wkr-a1'), `${CALL} outline --agent-id wkr-a1 src/x.js --json`);
  assert.equal(tagAgentId(`cd /r && ${CALL} search foo 2>&1 | head -5`, 'w-9'), `cd /r && ${CALL} search --agent-id w-9 foo 2>&1 | head -5`);
  assert.equal(tagAgentId(`P=/x; node $P/scripts/code-index.mjs search foo`, 'w9'), `P=/x; node $P/scripts/code-index.mjs search --agent-id w9 foo`);
  assert.equal(tagAgentId(`(cd r && node scripts/code-index.mjs search foo); echo ---; ${CALL} search bar`, 'w9'),
    `(cd r && node scripts/code-index.mjs search --agent-id w9 foo); echo ---; ${CALL} search --agent-id w9 bar`);
  assert.equal(tagAgentId(`node scripts/code-index.mjs search foo\nnode scripts/code-index.mjs outline f.js`, 'w9'),
    `node scripts/code-index.mjs search --agent-id w9 foo\nnode scripts/code-index.mjs outline --agent-id w9 f.js`);
  assert.equal(tagAgentId(`FOO=1 node scripts/code-index.mjs search foo`, 'w9'), `FOO=1 node scripts/code-index.mjs search --agent-id w9 foo`);
});

test('tagAgentId: nothing is touched when there is any doubt', () => {
  const none = (c, id = 'w9') => assert.equal(tagAgentId(c, id), null, c);
  none(`${CALL} status`);
  none(`${CALL} grep --orig abc`);
  none(`${CALL} search foo`, '');
  none(`${CALL} search foo`, null);
  none(`${CALL} search foo`, 'a b');
  none(`${CALL} search foo`, 'a;rm');
  none(`${CALL} search foo`, 'x'.repeat(65));
  none(`${CALL} search foo --agent-id other`);
  none(`echo "run ${CALL} search foo"`);
  none(`echo 'then: node scripts/code-index.mjs search foo'`);
  none(`cat <<'EOF'\nnode scripts/code-index.mjs search foo\nEOF`);
  none('cat scripts/code-index.mjs');
  none('node scripts/other.mjs search foo');
  none('git log -S "code-index.mjs search"');
  assert.equal(validAgentId('agent-fx-1'), true);
  assert.equal(validAgentId('a b'), false);
});

test('agentOf (the CLI side): a valid id passes, anything else is null, never a guess', () => {
  assert.equal(agentOf('agent-fx-1'), 'agent-fx-1');
  for (const bad of [undefined, null, '', 'a b', 'x;y', 'x'.repeat(65), '../x']) assert.equal(agentOf(bad), null);
});

// ---- the hook step ------------------------------------------------------------------------------------

const hookPayload = (command, extra = {}) => ({ hook_event_name: 'PreToolUse', session_id: 'sess-qrow', tool_name: 'Bash', tool_input: { command }, permission_mode: 'bypassPermissions', ...extra });
const CI_ON = { CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'true' };

test('hook: a worker\'s query call is tagged with its id and nothing else changes; the lead\'s call and other modes are left alone', () => {
  const fx = makeFixture();
  try {
    const cmd = `${CALL} search "freshen wait"`;
    const env = { AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out'), ...CI_ON };
    const w = runHook('hooks/bash-tail.mjs', hookPayload(cmd, { agent_id: 'agent-fx-1', cwd: fx.dir }), { env });
    assert.equal(w.status, 0);
    assert.equal(w.json?.hookSpecificOutput?.updatedInput?.command, `${CALL} search --agent-id agent-fx-1 "freshen wait"`);
    assert.equal(w.json.hookSpecificOutput.updatedInput.run_in_background, undefined, 'the rest of the call is as it was');
    const lead = runHook('hooks/bash-tail.mjs', hookPayload(cmd, { cwd: fx.dir }), { env });
    assert.equal(lead.json, null, 'no agent id in the payload: untouched');
    const dflt = runHook('hooks/bash-tail.mjs', hookPayload(cmd, { agent_id: 'agent-fx-1', permission_mode: 'default', cwd: fx.dir }), { env });
    assert.equal(dflt.json, null, 'outside the permission modes of the other rewrites: untouched');
    const off = runHook('hooks/bash-tail.mjs', hookPayload(cmd, { agent_id: 'agent-fx-1', cwd: fx.dir }), { env: { AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out') } });
    assert.equal(off.json, null, 'option code_index off: untouched');
    const bad = runHook('hooks/bash-tail.mjs', hookPayload(cmd, { agent_id: 'x y;z', cwd: fx.dir }), { env });
    assert.equal(bad.json, null, 'an id that is not safe on a command line is not used');
  } finally { fx.cleanup(); }
});

test('hook: a plain chain with a query call in it is tagged where the call stands, the rest of the command is as written', () => {
  const fx = makeFixture();
  try {
    const env = { AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out'), ...CI_ON };
    const plain = runHook('hooks/bash-tail.mjs', hookPayload(`cd ${fx.dir} && ${CALL} search foo 2>&1 | head -5`, { agent_id: 'wk-1', cwd: fx.dir }), { env });
    assert.equal(plain.json?.hookSpecificOutput?.updatedInput?.command, `cd ${fx.dir} && ${CALL} search --agent-id wk-1 foo 2>&1 | head -5`);
  } finally { fx.cleanup(); }
});

test('hook: the grep rewrite carries the id after the original command, so the CLI row of that command has it too', () => {
  const src = readFileSync(fileURLToPath(new URL('../hooks/bash-tail.mjs', import.meta.url)), 'utf8');
  assert.match(src, /grep --orig '[^\n]*--agent-id/);
});

// ---- the rows -----------------------------------------------------------------------------------------

const G = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
const git = (cwd, ...a) => execFileSync('git', [...G, ...a], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, rel, body) => { const p = join(dir, rel); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, body); };
const plainParser = { name: 'plain@1', parse: () => ({ parse: 'ok', symbols: [], xrefs: [] }) };
const state = join(root, 'store');
const ci = join(state, 'state', 'code-index');
mkdirSync(ci, { recursive: true });
const dbPath = join(ci, 'code.db');
const lock = join(ci, 'lock.json');
const teleFile = join(state, 'telemetry', 'code-index.jsonl');
process.env.AGENT_COMPANION_STATE_DIR = state;
process.env.CLAUDE_PLUGIN_OPTION_CODE_STORE = 'true';
const childEnv = (extra = {}) => ({ ...process.env, RESOURCE_QUEUE: '0', CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true', ...extra });
const cliAsync = (args, cwd, extra = {}) => new Promise((resolve) => {
  const t0 = Date.now();
  const c = spawn(process.execPath, [CLI, ...args], { cwd, env: childEnv(extra), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  c.stdout.on('data', (d) => { stdout += d; });
  c.stderr.on('data', (d) => { stderr += d; });
  c.on('close', (status) => resolve({ status, stdout, stderr, ms: Date.now() - t0 }));
});
const rowsNow = () => (existsSync(teleFile) ? readFileSync(teleFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
/** The rows a call added: run it, return the rows written meanwhile. */
const added = async (fn) => { const before = rowsNow().length; const r = await fn(); return { r, rows: rowsNow().slice(before) }; };

const main = join(root, 'demo');
mkdirSync(main, { recursive: true });
git(main, 'init', '-q', '-b', 'main');
put(main, 'src/keep.js', 'export function keeper() { return 2; }\n');
git(main, 'add', '-A'); git(main, 'commit', '-q', '-m', 'c1');
const withDb = async (fn) => { const db = openCodeDb({ path: dbPath }); try { return await fn(db); } finally { closeDb(db); } };
const resetStamps = () => rmSync(join(ci, 'stamps'), { recursive: true, force: true });
let indexed = false;
async function indexMain() { if (indexed) return; await withDb((db) => reindexView(db, main, { parser: plainParser })); indexed = true; }
let n = 0;
const newWorktree = () => { const w = join(root, `wt-${n++}`); git(main, 'worktree', 'add', '-q', '-b', `w-${n}`, w); return w; };
const markerOf = (wt) => pendingPath('wtview', pendingScope({ kind: 'wtview', root: wt }));
const holdMarker = (wt) => { rmSync(markerOf(wt), { force: true }); const m = claimPending('wtview', Date.now(), pendingScope({ kind: 'wtview', root: wt })); assert.ok(m, 'marker taken'); return () => rmSync(markerOf(wt), { force: true }); };
const later = (ms, fn) => new Promise((resolve, reject) => { setTimeout(() => { Promise.resolve().then(fn).then(resolve, reject); }, ms); });

test('search row in the main checkout: agent, folder hash, from own, no wait; without the flag the agent is null', { skip }, async () => {
  await indexMain(); resetStamps();
  const a = await added(() => cliAsync(['search', 'keeper', '--kind', 'text', '--agent-id', 'wk-1'], main));
  const q = a.rows.find((r) => r.action === 'query');
  assert.ok(q, JSON.stringify(a.rows));
  assert.equal(q.agent, 'wk-1');
  assert.equal(q.folder, hashId(normPath(main)));
  assert.equal(q.from, 'own');
  assert.equal(q.kick, null);
  assert.equal(q.wait_ms, 0);
  assert.equal(q.wait_why, undefined);
  const b = await added(() => cliAsync(['search', 'keeper', '--kind', 'text'], main));
  assert.equal(b.rows.find((r) => r.action === 'query').agent, null, 'unknown stays null');
  const c = await added(() => cliAsync(['search', 'keeper', '--kind', 'text', '--agent-id', 'bad id;x'], main));
  assert.equal(c.rows.find((r) => r.action === 'query').agent, null, 'an unusable id is not recorded');
  assert.ok(!JSON.stringify([...a.rows, ...b.rows, ...c.rows]).includes(main.replace(/\\/g, '/')), 'no raw path in a row');
});

test('search row in a new worktree: main copy after the wait ran out, the wait in ms, why it ended; then own once the view is there', { skip }, async () => {
  await indexMain(); resetStamps();
  const wt = newWorktree();
  const release = holdMarker(wt);
  try {
    const slow = await added(() => cliAsync(['search', 'keeper', '--kind', 'text', '--agent-id', 'wk-2'], wt, { CODE_INDEX_NEWVIEW_WAIT_MS: '1200' }));
    const q = slow.rows.find((r) => r.action === 'query');
    assert.equal(q.agent, 'wk-2');
    assert.equal(q.folder, hashId(normPath(wt)), 'the worktree, not the main checkout');
    assert.equal(q.from, 'none', 'the answer was a text search of the folder, not the index');
    assert.equal(q.kick, 'pending');
    assert.ok(q.wait_ms >= 1100 && q.wait_ms < 6000, `waited about the limit (${q.wait_ms} ms)`);
    assert.equal(q.wait_why, 'limit');
    resetStamps();
    const off = await added(() => cliAsync(['search', 'keeper', '--kind', 'text'], wt, { CODE_INDEX_NEWVIEW_WAIT_MS: '0' }));
    const o = off.rows.find((r) => r.action === 'query');
    assert.equal(o.from, 'none');
    assert.equal(o.wait_ms, 0);
    assert.equal(o.wait_why, undefined);
    resetStamps();
    const job = later(500, async () => { await runJob({ kind: 'wtview', root: wt }, { parser: plainParser, dbPath, lockPath: lock }); release(); });
    const ok = await added(() => cliAsync(['search', 'keeper', '--kind', 'text', '--agent-id', 'wk-2'], wt, { CODE_INDEX_NEWVIEW_WAIT_MS: '15000' }));
    await job;
    const r = ok.rows.find((x) => x.action === 'query');
    assert.equal(r.from, 'own', 'the wait ended with the folder\'s own view');
    assert.equal(r.wait_why, 'view');
    assert.ok(r.wait_ms >= 300, `${r.wait_ms} ms`);
    assert.equal(r.kick, 'pending', 'what asking for the view came to is kept after the wait');
    assert.ok(r.ms >= r.wait_ms);
  } finally { release(); }
});

test('outline writes an outline row with the same fields (its own action: the query counts stay what they were)', { skip }, async () => {
  await indexMain(); resetStamps();
  const wt = newWorktree();
  const release = holdMarker(wt);
  try {
    const a = await added(() => cliAsync(['outline', 'src/keep.js', '--agent-id', 'wk-3'], wt, { CODE_INDEX_NEWVIEW_WAIT_MS: '0' }));
    assert.ok(!a.rows.some((r) => r.action === 'query'), 'no query row for an outline');
    const o = a.rows.find((r) => r.action === 'outline');
    assert.ok(o, JSON.stringify(a.rows));
    assert.equal(o.agent, 'wk-3');
    assert.equal(o.folder, hashId(normPath(wt)));
    assert.equal(o.from, 'main-copy');
    assert.equal(o.kick, 'pending');
    assert.equal(typeof o.ms, 'number');
  } finally { release(); }
  const m = await added(() => cliAsync(['outline', 'src/keep.js'], main));
  const r = m.rows.find((x) => x.action === 'outline');
  assert.equal(r.from, 'own');
  assert.equal(r.agent, null);
});

test('grep rewrite rows carry the id: an answered grep is a query row (from own), a fallback in a new worktree says why and from none', { skip }, async () => {
  await indexMain(); resetStamps();
  const cmd = 'grep -rnw keeper src';
  const b64 = Buffer.from(cmd, 'utf8').toString('base64');
  const a = await added(() => cliAsync(['grep', '-rnw', 'keeper', 'src', '--orig', b64, '--agent-id', 'wk-4'], main));
  const q = a.rows.find((r) => r.action === 'query' && r.kind === 'grep');
  assert.ok(q, JSON.stringify(a.rows));
  assert.equal(q.agent, 'wk-4');
  assert.equal(q.from, 'own');
  assert.equal(q.folder, hashId(normPath(main)));
  const wt = newWorktree();
  const release = holdMarker(wt);
  try {
    resetStamps();
    const f = await added(() => cliAsync(['grep', '-rnw', 'keeper', 'src', '--orig', b64, '--agent-id', 'wk-4'], wt));
    const fb = f.rows.find((r) => r.action === 'fallback-exec');
    assert.ok(fb, JSON.stringify(f.rows));
    assert.equal(fb.reason, 'no view of its own yet');
    assert.equal(fb.agent, 'wk-4');
    assert.equal(fb.from, 'none');
    assert.equal(fb.kick, 'pending');
    assert.equal(fb.folder, hashId(normPath(wt)));
  } finally { release(); }
});
