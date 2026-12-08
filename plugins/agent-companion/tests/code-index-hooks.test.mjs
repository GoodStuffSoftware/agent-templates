// Code index hooks (0.36.0 L11): hooks/code-store.mjs, hooks/lesson-recall.mjs, hooks/lib/code-index-hook.mjs.
// Kicks go through the AC_CODE_INDEX_KICK_LOG seam (the argument list is logged instead of a detached spawn), so no process starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';
import { openCodeDb, internName, closeDb } from '../scripts/lib/code-index/db.mjs';
import { normPath } from '../scripts/lib/code-index/repos.mjs';
import { onSessionStart, onPostEdit, onSessionEnd, sessionLine } from '../hooks/code-store.mjs';
import { recallFor, formatRecall, editRanges, RECALL_MAX_CHARS } from '../hooks/lesson-recall.mjs';
import { debounce, noteNamedSymbol, namedSymbols, indexDir } from '../hooks/lib/code-index-hook.mjs';

const OLD_HEAD = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);
const ON = { CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'demo',
  CLAUDE_PLUGIN_OPTION_LESSON_RECALL: 'true', CLAUDE_PLUGIN_OPTION_TRANSCRIPT_STORE: 'true' };
const FILE_LINES = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

// A repo folder 'demo' (a .git with a detached HEAD, one source file) plus a code.db built through openCodeDb and plain inserts.
function setup({ head = OLD_HEAD, anchors = true } = {}) {
  const fx = makeFixture();
  const root = join(fx.dir, 'demo');
  mkdirSync(join(root, '.git'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, '.git', 'HEAD'), NEW_HEAD + '\n');
  writeFileSync(join(root, 'src', 'a.js'), FILE_LINES);
  mkdirSync(indexDir(), { recursive: true });
  const db = openCodeDb({ path: join(indexDir(), 'code.db') });
  const repo = db.prepare("INSERT INTO repo(common_dir, key, main_path, stack, seen_at) VALUES(?,?,?,?,?)").run(join(root, '.git'), 'o/demo', normPath(root), '[]', 1);
  const rid = Number(repo.lastInsertRowid);
  const view = db.prepare("INSERT INTO view(repo_id, path, kind, head) VALUES(?,?,?,?)").run(rid, normPath(root), 'main', head);
  const vid = Number(view.lastInsertRowid);
  const content = db.prepare("INSERT INTO content(oid, lang, size, parse, indexed_at) VALUES('o1','javascript',100,'ok',1)").run();
  const cid = Number(content.lastInsertRowid);
  db.prepare('INSERT INTO view_file(view_id, path, content_id, size) VALUES(?,?,?,?)').run(vid, 'src/a.js', cid, 100);
  const sym = (ord, parent, name, qual, s, e) => db.prepare(
    'INSERT INTO symbol(content_id, ord, parent_ord, name_id, qual, kind, sig, sig_hash, body_hash, start_line, end_line) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(cid, ord, parent, internName(db, name), qual, 'function', name + '()', 'h1', 'h2', s, e);
  sym(0, null, 'Foo', 'Foo', 1, 20); sym(1, 0, 'bar', 'Foo.bar', 5, 10); sym(2, null, 'baz', 'baz', 22, 28);
  if (anchors) {
    const an = db.prepare("INSERT INTO anchor(memory, idx, origin, repo_key, path, symbol, kind, rev, status) VALUES(?,?,?,?,?,?,?,?,?)");
    an.run('m-baz', 0, 'frontmatter', 'o/demo', 'src/a.js', 'baz', 'function', 'r3', 'stale');
    an.run('m-path', 0, 'frontmatter', 'o/demo', 'src/a.js', null, 'file', null, 'path-only');
    an.run('m-bar', 0, 'frontmatter', 'o/demo', 'src/a.js', 'Foo.bar', 'method', 'r1', 'changed');
  }
  closeDb(db);
  const kicks = join(fx.dir, 'kicks.log');
  process.env.AC_CODE_INDEX_KICK_LOG = kicks;
  const prev = {};
  const setEnv = (e) => { for (const [k, v] of Object.entries(e)) { if (!(k in prev)) prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  setEnv(ON);
  const kicksNow = () => (existsSync(kicks) ? readFileSync(kicks, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    fx, root, kicks, kicksNow, setEnv,
    cleanup() { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } delete process.env.AC_CODE_INDEX_KICK_LOG; fx.cleanup(); },
  };
}
const teleRows = (s) => { const f = join(s.fx.stateDir, 'telemetry', 'code-index.jsonl'); return existsSync(f) ? readJsonl(f) : []; };
const start = (s, extra) => ({ session_id: 'sess-1', hook_event_name: 'SessionStart', source: 'startup', cwd: s.root, ...extra });
const edit = (s, over) => ({ session_id: 'sess-1', agent_id: 'ag1', hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: s.root,
  tool_input: { file_path: join(s.root, 'src', 'a.js'), old_string: 'line 6\nline 7', new_string: 'x' }, ...over });

test('SessionStart: catch-up, sweep, gc and ingest kicks with the right args, and the one line', async () => {
  const s = setup();
  try {
    const text = await onSessionStart(start(s), { now: Date.now() });
    assert.match(text, /^\[code-index\] /);
    assert.ok(text.length < 400);
    assert.deepEqual(s.kicksNow(), [['catchup', '--cwd', s.root], ['sweep'], ['gc'], ['ingest', '--backfill']]);
    const line = teleRows(s).find((r) => r.action === 'line');
    assert.equal(line.feature, 'code_index');
    assert.equal(line.where, 'session-start');
    assert.equal(line.chars, text.length);
    assert.equal(line.session, 'sess-1');
    // The debounce: a second start right away kicks nothing new (the line is still shown).
    const again = await onSessionStart(start(s));
    assert.match(again, /^\[code-index\] /);
    assert.equal(s.kicksNow().length, 4);
  } finally { s.cleanup(); }
});

test('SessionStart: no catch-up when HEAD matches; gc waits for a 7 day old gc.json', async () => {
  const s = setup({ head: NEW_HEAD });
  try {
    writeFileSync(join(indexDir(), 'gc.json'), '{}');
    await onSessionStart(start(s));
    assert.deepEqual(s.kicksNow(), [['sweep'], ['ingest', '--backfill']]);
  } finally { s.cleanup(); }
});

test('gates: code_store off does nothing; code_index off or an unlisted repo shows no line; transcript_store off skips ingest', async () => {
  const s = setup();
  try {
    s.setEnv({ CLAUDE_PLUGIN_OPTION_CODE_STORE: 'false' });
    assert.equal(await onSessionStart(start(s)), '');
    assert.equal(await onPostEdit({ session_id: 's', tool_name: 'Edit', cwd: s.root, tool_input: { file_path: join(s.root, 'src', 'a.js') } }), false);
    assert.equal(onSessionEnd({ session_id: 's' }), false);
    assert.equal(await recallFor(edit(s)), '');
    assert.deepEqual(s.kicksNow(), []);
    assert.equal(teleRows(s).length, 0);
    assert.equal(existsSync(join(indexDir(), 'dirty')), false);

    s.setEnv({ CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'false', CLAUDE_PLUGIN_OPTION_TRANSCRIPT_STORE: 'false' });
    assert.equal(await onSessionStart(start(s)), '');
    assert.deepEqual(s.kicksNow().map((k) => k[0]), ['catchup', 'sweep', 'gc']);
    assert.equal(onSessionEnd({ session_id: 's' }), false);

    s.setEnv({ CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'other' });
    assert.equal(await onSessionStart(start(s, { session_id: 'sess-2' }), { now: Date.now() + 86400000 }), '');
    s.setEnv({ CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'demo' });
    assert.match(await onSessionStart(start(s, { session_id: 'sess-3' })), /^\[code-index\] /);
  } finally { s.cleanup(); }
});

test('PostToolUse edit: dirty mark every time, catch-up kick at most once per 30 s per view; other tools ignored', async () => {
  const s = setup();
  try {
    const post = (file, tool = 'Edit') => ({ session_id: 's', hook_event_name: 'PostToolUse', tool_name: tool, cwd: s.root, tool_input: { file_path: file } });
    const t0 = Date.now() + 10 * 60 * 1000;
    assert.equal(await onPostEdit(post(join(s.root, 'src', 'a.js')), { now: t0 }), true);
    assert.equal(await onPostEdit(post('src/b.js', 'Write'), { now: t0 + 5000 }), true);
    assert.equal(await onPostEdit(post(join(s.root, 'src', 'a.js'), 'MultiEdit'), { now: t0 + 31000 }), true);
    assert.equal(await onPostEdit({ ...post('x'), tool_name: 'Read' }), false);
    assert.deepEqual(s.kicksNow(), [['catchup', '--cwd', s.root], ['catchup', '--cwd', s.root]]);
    const dir = join(indexDir(), 'dirty');
    const files = (await import('node:fs')).readdirSync(dir);
    assert.equal(files.length, 1);
    const rows = readFileSync(join(dir, files[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => r.path), ['src/a.js', 'src/b.js', 'src/a.js']);
    // A notebook edit uses notebook_path.
    assert.equal(await onPostEdit({ session_id: 's', tool_name: 'NotebookEdit', cwd: s.root, tool_input: { notebook_path: join(s.root, 'n.ipynb') } }, { now: t0 + 90000 }), true);
  } finally { s.cleanup(); }
});

test('SessionEnd: ingest --session <id>', () => {
  const s = setup();
  try {
    assert.equal(onSessionEnd({ session_id: 'abc-123', hook_event_name: 'SessionEnd' }), true);
    assert.deepEqual(s.kicksNow(), [['ingest', '--session', 'abc-123']]);
  } finally { s.cleanup(); }
});

test('debounce and the named-symbol state file', () => {
  const s = setup();
  try {
    assert.equal(debounce('x', 'k', 1000, 5000), true);
    assert.equal(debounce('x', 'k', 1000, 5000), false);
    assert.equal(debounce('x', 'other', 1000, 5000), true);
    assert.equal(debounce('x', 'k', 1000, Date.now() + 5000), true);
    noteNamedSymbol('s', 'a', 'getUser'); noteNamedSymbol('s', 'a', 'putUser'); noteNamedSymbol('s', 'a', 'getUser');
    assert.deepEqual(namedSymbols('s', 'a'), ['putUser', 'getUser']);
    assert.deepEqual(namedSymbols('s', 'b'), []);
  } finally { s.cleanup(); }
});

test('recall: symbol anchor first, then path, then the other symbol; labels; once per file per agent', async () => {
  const s = setup();
  try {
    const out = await recallFor(edit(s));
    const lines = out.split('\n');
    assert.match(lines[0], /^\[lesson-recall\] Lessons anchored to src\/a\.js:/);
    assert.match(lines[1], /m-bar @Foo\.bar \[code changed since r1\]/);
    assert.match(lines[2], /m-path/);
    assert.match(lines[3], /m-baz @baz \[stale since r3\]/);
    assert.ok(out.length <= RECALL_MAX_CHARS);
    assert.equal(await recallFor(edit(s)), '', 'same file, same agent: once');
    assert.ok((await recallFor(edit(s, { agent_id: 'ag2' }))).includes('m-bar'), 'another agent gets it');
    // An edit in baz (lines 22-28) ranks the baz anchor first.
    const out2 = await recallFor(edit(s, { agent_id: 'ag3', tool_input: { file_path: join(s.root, 'src', 'a.js'), old_string: 'line 23', new_string: 'y' } }));
    assert.match(out2.split('\n')[1], /m-baz/);
    const rows = teleRows(s).filter((r) => r.action === 'recall');
    assert.equal(rows.length, 3);
    assert.equal(rows[0].feature, 'lesson_recall');
    assert.equal(rows[0].lessons, 3);
    assert.deepEqual(rows[0].statuses.sort(), ['changed', 'path-only', 'stale']);
    assert.equal(rows[0].chars, out.length);
    // A file with no anchors, and one outside any repo: silent.
    assert.equal(await recallFor(edit(s, { agent_id: 'ag4', tool_input: { file_path: join(s.root, 'src', 'none.js'), content: 'x' }, tool_name: 'Write' })), '');
    assert.equal(await recallFor(edit(s, { agent_id: 'ag4', tool_input: { file_path: join(s.fx.dir, 'elsewhere.js') } })), '');
    s.setEnv({ CLAUDE_PLUGIN_OPTION_LESSON_RECALL: 'false' });
    assert.equal(await recallFor(edit(s, { agent_id: 'ag9' })), '');
  } finally { s.cleanup(); }
});

test('recall output is capped at 600 chars and the helper locates ranges', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ memory: `memory-lesson-number-${i}`, symbol: null, status: 'path-only' }));
  const { text, shown } = formatRecall('src/a.js', many);
  assert.ok(text.length <= RECALL_MAX_CHARS);
  assert.ok(shown > 0 && shown < 40);
  assert.deepEqual(editRanges({ tool_input: { old_string: 'line 6\nline 7' } }, FILE_LINES), [[6, 7]]);
  assert.deepEqual(editRanges({ tool_input: { old_string: 'line 6\r\nline 7' } }, FILE_LINES.replace(/\n/g, '\r\n')), [[6, 7]]);
  assert.deepEqual(editRanges({ tool_input: { edits: [{ old_string: 'line 2' }, { old_string: 'nope' }] } }, FILE_LINES), [[2, 2]]);
  assert.deepEqual(editRanges({ tool_input: { content: 'x' } }, FILE_LINES), []);
});

test('the hooks run as processes: real event JSON on stdin, stdout and exit code', () => {
  const s = setup();
  try {
    const env = { ...ON, AC_CODE_INDEX_KICK_LOG: s.kicks };
    const a = runHook('hooks/code-store.mjs', start(s), { env });
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.json.hookSpecificOutput.additionalContext, /^\[code-index\] /);
    assert.equal(a.json.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.deepEqual(s.kicksNow()[0], ['catchup', '--cwd', s.root]);

    const b = runHook('hooks/lesson-recall.mjs', edit(s), { env });
    assert.equal(b.status, 0, b.stderr);
    assert.equal(b.json.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(b.json.hookSpecificOutput.permissionDecision, undefined);
    assert.match(b.json.hookSpecificOutput.additionalContext, /m-bar/);
    const b2 = runHook('hooks/lesson-recall.mjs', edit(s), { env });
    assert.equal(b2.stdout.trim(), '', 'once per file per agent per session, across processes');

    const c = runHook('hooks/code-store.mjs', { session_id: 'sess-1', hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: s.root, tool_input: { file_path: join(s.root, 'src', 'a.js') } }, { env });
    assert.equal(c.status, 0); assert.equal(c.stdout.trim(), '');
    const d = runHook('hooks/code-store.mjs', { session_id: 'sess-1', hook_event_name: 'SessionEnd', reason: 'other', cwd: s.root }, { env });
    assert.equal(d.status, 0);
    assert.deepEqual(s.kicksNow().at(-1), ['ingest', '--session', 'sess-1']);

    // Off (the defaults): no output, no kick, nothing written.
    const before = s.kicksNow().length;
    const off = { CLAUDE_PLUGIN_OPTION_CODE_STORE: 'false', CLAUDE_PLUGIN_OPTION_LESSON_RECALL: 'false', AC_CODE_INDEX_KICK_LOG: s.kicks };
    for (const [h, p] of [['code-store', start(s, { session_id: 'x' })], ['lesson-recall', edit(s, { agent_id: 'zz' })]]) {
      const r = runHook(`hooks/${h}.mjs`, p, { env: off });
      assert.equal(r.status, 0); assert.equal(r.stdout.trim(), '');
    }
    assert.equal(s.kicksNow().length, before);
    // Garbage on stdin and a missing DB both fail open.
    const g = runHook('hooks/lesson-recall.mjs', undefined, { env });
    assert.equal(g.status, 0); assert.equal(g.stdout.trim(), '');
  } finally { s.cleanup(); }
});

test('hook latency: p95 under 30 ms per hook over 50 runs with the feature on and a populated DB', async () => {
  const s = setup();
  try {
    const p95 = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length * 0.95)];
    const time = async (fn) => { const t = process.hrtime.bigint(); await fn(); return Number(process.hrtime.bigint() - t) / 1e6; };
    await recallFor(edit(s, { agent_id: 'warm' })); await onSessionStart(start(s)); // load the libraries once, as a hook process does
    const out = {};
    const day = 86400000;
    let n = 0;
    out.recall = []; out.session_start = []; out.post_edit = []; out.session_end = [];
    for (let i = 0; i < 50; i++) {
      out.recall.push(await time(async () => assert.match(await recallFor(edit(s, { agent_id: `perf-${i}` })), /m-bar/)));
      out.session_start.push(await time(() => onSessionStart(start(s, { session_id: `ps-${i}` }), { now: Date.now() + (++n) * day })));
      out.post_edit.push(await time(() => onPostEdit({ session_id: 'p', tool_name: 'Edit', cwd: s.root, tool_input: { file_path: join(s.root, 'src', 'a.js') } }, { now: Date.now() + (++n) * day })));
      out.session_end.push(await time(() => onSessionEnd({ session_id: `pe-${i}` })));
    }
    for (const [k, v] of Object.entries(out)) {
      console.log(`# ${k} p95 ${p95(v).toFixed(2)} ms (hook budget 30 ms)`);
      assert.ok(p95(v) < 30, `${k} p95 ${p95(v)} ms`);
    }
  } finally { s.cleanup(); }
});

test('the session-start line begins with the marker the feature ledger attributes', () => {
  assert.ok(sessionLine().startsWith('[code-index] '));
});
