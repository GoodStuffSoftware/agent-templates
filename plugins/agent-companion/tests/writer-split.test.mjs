// Writer split 0.36.1 (L4): the footprint estimate, the lead warning, the line-range map, the telemetry row and the off switch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';
import { openCodeDb, closeDb } from '../scripts/lib/code-index/db.mjs';
import { normPath } from '../scripts/lib/code-index/repos.mjs';
import { indexDir } from '../hooks/lib/code-index-hook.mjs';
import { namedFiles, spansBuildAndReview, groupFiles, BASE_TOKENS, PER_DELIVERABLE_TOKENS, FILE_FACTOR, CHARS_PER_TOKEN } from '../hooks/lib/writer-split.mjs';

const SMALL = 'TYPE: bounded-feature\nROLE: writer\n\nDeliverables\n1. Fix the typo.\n2. Add a test.\n';
const SIX = 'TYPE: bounded-feature\nROLE: writer\n\nDeliverables\n1. One.\n2. Two.\n3. Three.\n4. Four.\n5. Five.\n6. Six.\n';
const SPAN = 'TYPE: bounded-feature\nROLE: writer\n\nDeliverables\n1. Change hooks/a.mjs.\n2. Install the plugin build.\n3. Spawn a reviewer to review the result.\n';
const BIG = 'TYPE: bounded-feature\nROLE: writer\n\nDeliverables\n1. Edit src/big.mjs and docs/guide.md.\n';

function repo(fx, name = 'demo') {
  const root = join(fx.dir, name);
  mkdirSync(join(root, '.git'), { recursive: true });
  return root;
}

function spawn(fx, cwd, prompt, env = {}, extra = {}) {
  const res = runHook('hooks/spawn-guard.mjs', {
    session_id: 'sid-l4', agent_type: 'main', cwd,
    tool_input: { subagent_type: 'general-purpose', model: 'sonnet', name: 'w1', prompt, ...extra },
  }, { env: { CLAUDE_PLUGIN_DATA: join(fx.dir, '.claude', 'plugins', 'data', 'agent-companion-x'), ...env } });
  assert.equal(res.status, 0, res.stderr);
  const out = res.json?.hookSpecificOutput || {};
  return { ctx: out.additionalContext || '', prompt: out.updatedInput?.prompt || '', raw: res };
}
const rows = (fx) => readJsonl(join(fx.stateDir, 'telemetry', 'writer-split.jsonl'));
const MARK = /agent-companion \(writer split\)/;

// A code.db with one big file: 12 top-level symbols over 600 lines.
function seedIndex(fx, root, count = 12) {
  mkdirSync(indexDir(), { recursive: true });
  const d = openCodeDb({ path: join(indexDir(), 'code.db') });
  d.prepare("INSERT INTO repo(repo_id, common_dir, key, main_path, seen_at) VALUES(1, ?, 'k1', ?, 0)").run(normPath(join(root, '.git')), normPath(root));
  d.prepare("INSERT INTO view(view_id, repo_id, path, kind) VALUES(1, 1, ?, 'main')").run(normPath(root));
  d.prepare("INSERT INTO content(content_id, oid, lang, size, parse, indexed_at) VALUES(1, 'o1', 'js', 400000, 'ok', 0)").run();
  d.prepare("INSERT INTO view_file(view_id, path, content_id, size) VALUES(1, 'src/big.mjs', 1, 400000)").run();
  d.prepare("INSERT INTO name(name_id, name) VALUES(1, 'f')").run();
  const ins = d.prepare("INSERT INTO symbol(content_id, ord, parent_ord, name_id, qual, kind, sig_hash, body_hash, start_line, end_line) VALUES(1, ?, NULL, 1, ?, 'function', 'a', 'b', ?, ?)");
  for (let i = 0; i < count; i += 1) ins.run(i, `fn${i}`, i * 50 + 1, i * 50 + 50);
  closeDb(d);
}
const INDEX_ON = { CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'demo' };

test('helpers: named files, span, groups', () => {
  assert.deepEqual(namedFiles('Edit `hooks/a.mjs` and tests/a.test.mjs, then README.md.\nTYPE: x.json'), ['hooks/a.mjs', 'tests/a.test.mjs', 'README.md']);
  assert.equal(spansBuildAndReview('Edit a.mjs.\nInstall it.\nSpawn a reviewer.', ['a.mjs']), true);
  assert.equal(spansBuildAndReview('Edit a.mjs.\nInstall it.\nNo reviewer.', ['a.mjs']), false);
  assert.equal(spansBuildAndReview('Install it.\nReview it.', []), false);
  const g = groupFiles(['hooks/a.mjs', 'hooks/b.mjs', 'tests/a.test.mjs', 'README.md']);
  assert.deepEqual(g.map((x) => x.name), ['hooks', 'tests', 'docs']);
});

test('a small brief: a row with the estimate, not flagged, no warning', () => {
  const fx = makeFixture();
  try {
    const r = spawn(fx, repo(fx), SMALL);
    assert.doesNotMatch(r.ctx, MARK);
    const got = rows(fx);
    assert.equal(got.length, 1);
    assert.equal(got[0].flagged, false);
    assert.equal(got[0].deliverables, 2);
    assert.equal(got[0].type, 'bounded-feature');
    // The estimate is the documented sum, from the brief the hook saw.
    const expect = Math.round(BASE_TOKENS + SMALL.length / CHARS_PER_TOKEN + PER_DELIVERABLE_TOKENS * 2);
    assert.equal(got[0].est_tokens, expect);
    assert.equal(got[0].est_share, Number((expect / 150000).toFixed(3)));
  } finally { fx.cleanup(); }
});

test('more than four deliverables: flagged, warning names the count and a split, never blocks', () => {
  const fx = makeFixture();
  try {
    const r = spawn(fx, repo(fx), SIX);
    assert.match(r.ctx, MARK);
    assert.match(r.ctx, /6 deliverables \(limit 4\)/);
    assert.match(r.ctx, /Split into chained stages of up to 4 deliverables/);
    assert.match(r.ctx, /Not blocking/);
    assert.notEqual(r.raw.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.ok(r.prompt.includes('Six.'), 'the brief still goes through');
    const got = rows(fx);
    assert.deepEqual(got[0].reasons, ['deliverables']);
    assert.equal(got[0].flagged, true);
  } finally { fx.cleanup(); }
});

test('the limit is an option', () => {
  const fx = makeFixture();
  try {
    const r = spawn(fx, repo(fx), SIX, { CLAUDE_PLUGIN_OPTION_WRITER_SPLIT_MAX_DELIVERABLES: '6' });
    assert.doesNotMatch(r.ctx, MARK);
    assert.equal(rows(fx)[0].flagged, false);
  } finally { fx.cleanup(); }
});

test('a code plus install plus review span is flagged', () => {
  const fx = makeFixture();
  try {
    const r = spawn(fx, repo(fx), SPAN);
    assert.match(r.ctx, MARK);
    assert.match(r.ctx, /spans code, a build or install step and a review/);
    assert.match(r.ctx, /build or install and the review as their own stage/);
    assert.deepEqual(rows(fx)[0].reasons, ['span']);
  } finally { fx.cleanup(); }
});

test('large named files raise the estimate and are flagged by share; the split names file groups', () => {
  const fx = makeFixture();
  try {
    const root = repo(fx);
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'src', 'big.mjs'), 'x'.repeat(200000));
    writeFileSync(join(root, 'docs', 'guide.md'), 'y'.repeat(2000));
    const r = spawn(fx, root, BIG);
    const got = rows(fx)[0];
    assert.equal(got.size_source, 'stat');
    assert.equal(got.bytes, 202000);
    const expect = Math.round(BASE_TOKENS + BIG.length / CHARS_PER_TOKEN + PER_DELIVERABLE_TOKENS + FILE_FACTOR * 202000 / CHARS_PER_TOKEN);
    assert.equal(got.est_tokens, expect);
    assert.deepEqual(got.reasons, ['share']);
    assert.match(r.ctx, MARK);
    assert.match(r.ctx, /\d+% , line 60%|\(\d+%, line 60%\)/);
    assert.match(r.ctx, /1\) src: big\.mjs; 2\) docs: guide\.md/);
  } finally { fx.cleanup(); }
});

test('the window option moves the share check; 0 turns it off', () => {
  const fx = makeFixture();
  try {
    const root = repo(fx);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'big.mjs'), 'x'.repeat(200000));
    assert.doesNotMatch(spawn(fx, root, BIG, { CLAUDE_PLUGIN_OPTION_WRITER_SPLIT_WINDOW_TOKENS: '0' }).ctx, MARK);
    assert.doesNotMatch(spawn(fx, root, BIG, { CLAUDE_PLUGIN_OPTION_WRITER_SPLIT_WINDOW_TOKENS: '1000000' }).ctx, MARK);
  } finally { fx.cleanup(); }
});

test('with the code index active the writer gets a line-range map within the budget', () => {
  const fx = makeFixture();
  try {
    const root = repo(fx);
    seedIndex(fx, root);
    const r = spawn(fx, root, BIG, INDEX_ON);
    assert.match(r.prompt, /\[code-index\] Read these line ranges, not whole files/);
    assert.match(r.prompt, /src\/big\.mjs \(600 lines\): fn0 1-50, fn1 51-100/);
    const got = rows(fx)[0];
    assert.equal(got.size_source, 'index');
    assert.equal(got.map_files, 1);
    assert.ok(got.map_chars > 0 && got.map_chars <= 800 * 2.4 + 160);
    // The estimate uses the index size (400000 bytes), not a stat.
    assert.equal(got.bytes, 400000);
  } finally { fx.cleanup(); }
});

test('the map is cut to a small budget, and a budget of 0 sends none', () => {
  const fx = makeFixture();
  try {
    const root = repo(fx);
    seedIndex(fx, root, 40);
    const small = spawn(fx, root, BIG, { ...INDEX_ON, CLAUDE_PLUGIN_OPTION_WRITER_SPLIT_MAP_BUDGET_TOKENS: '60' });
    const line = small.prompt.split('\n').find((l) => l.startsWith('[code-index] Read these line ranges'));
    assert.ok(line, small.prompt);
    assert.match(line, /\(\+\d+ more\)/);
    assert.ok(line.length <= 60 * 2.4 + 160, `line is ${line.length} chars`);
    const none = spawn(fx, root, BIG, { ...INDEX_ON, CLAUDE_PLUGIN_OPTION_WRITER_SPLIT_MAP_BUDGET_TOKENS: '0' });
    assert.doesNotMatch(none.prompt, /Read these line ranges/);
  } finally { fx.cleanup(); }
});

test('writer_split=false: no warning, no map, no row, and the brief is the one without the feature', () => {
  const fx = makeFixture();
  try {
    const root = repo(fx);
    seedIndex(fx, root);
    const off = spawn(fx, root, SIX, { ...INDEX_ON, CLAUDE_PLUGIN_OPTION_WRITER_SPLIT: 'false' });
    assert.doesNotMatch(off.ctx, MARK);
    assert.equal(rows(fx).length, 0);
    const offBig = spawn(fx, root, BIG, { ...INDEX_ON, CLAUDE_PLUGIN_OPTION_WRITER_SPLIT: 'false' });
    assert.doesNotMatch(offBig.prompt, /Read these line ranges/);
    assert.equal(rows(fx).length, 0);
    // The same spawn with the feature on does add the map.
    assert.match(spawn(fx, root, BIG, INDEX_ON).prompt, /Read these line ranges/);
  } finally { fx.cleanup(); }
});

test('a spawn that is not a writer is untouched: reviewer, lookup, plain brief', () => {
  const fx = makeFixture();
  try {
    const root = repo(fx);
    seedIndex(fx, root);
    const reviewer = SIX.replace('TYPE: bounded-feature', 'TYPE: code-review').replace('ROLE: writer', 'ROLE: reviewer');
    const a = spawn(fx, root, reviewer, INDEX_ON);
    assert.doesNotMatch(a.ctx, MARK);
    const lookup = 'TYPE: lookup\nROLE: other\n\nDeliverables\n1. A.\n2. B.\n3. C.\n4. D.\n5. E.\n6. src/big.mjs\n';
    assert.doesNotMatch(spawn(fx, root, lookup, INDEX_ON).ctx, MARK);
    const plain = spawn(fx, root, 'Find the thing in src/big.mjs.\n', INDEX_ON);
    assert.doesNotMatch(plain.prompt, /Read these line ranges/);
    assert.equal(rows(fx).length, 0);
  } finally { fx.cleanup(); }
});
