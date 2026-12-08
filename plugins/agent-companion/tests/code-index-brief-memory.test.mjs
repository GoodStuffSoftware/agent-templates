// Code index 0.36.0 L15: the spawn-brief line (hooks/lib/sg-brief.mjs, appended by sg-finish) and the memory-search staleness labels.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, runScript, readJsonl } from './helpers.mjs';
import { openCodeDb, closeDb } from '../scripts/lib/code-index/db.mjs';
import { normPath } from '../scripts/lib/code-index/repos.mjs';
import { indexDir } from '../hooks/lib/code-index-hook.mjs';

const BRIEF = 'TYPE: bounded-feature\nROLE: writer\nDo the thing.\n';
const ON = { CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'demo' };

function repo(fx, name = 'demo') {
  const root = join(fx.dir, name);
  mkdirSync(join(root, '.git'), { recursive: true });
  return root;
}

function spawnBrief(fx, cwd, env = {}) {
  const res = runHook('hooks/spawn-guard.mjs', {
    session_id: 'sid-l15', agent_type: 'main', cwd,
    tool_input: { subagent_type: 'general-purpose', model: 'sonnet', name: 'w1', prompt: BRIEF },
  }, { env: { CLAUDE_PLUGIN_DATA: join(fx.dir, '.claude', 'plugins', 'data', 'agent-companion-x'), ...env } });
  assert.equal(res.status, 0, res.stderr);
  const prompt = res.json?.hookSpecificOutput?.updatedInput?.prompt;
  assert.equal(typeof prompt, 'string', res.stdout);
  return prompt;
}
const lineOf = (prompt) => prompt.split('\n').find((l) => l.startsWith('[code-index] '));

test('the spawn line appears only when code_index is on and the repo is listed', () => {
  const fx = makeFixture();
  try {
    const root = repo(fx);
    const other = repo(fx, 'elsewhere');
    const off = spawnBrief(fx, root);
    assert.equal(lineOf(off), undefined);
    assert.equal(lineOf(spawnBrief(fx, root, { CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'true' })), undefined, 'no projects listed');
    assert.equal(lineOf(spawnBrief(fx, other, ON)), undefined, 'repo not listed');
    const on = spawnBrief(fx, root, ON);
    assert.ok(lineOf(on));
    // With the option off the brief is exactly the brief without the line.
    assert.equal(on.replace('\n\n' + lineOf(on), ''), off);
  } finally { fx.cleanup(); }
});

test('the line: exact prefix, command, fallback wording, size, and one telemetry row', () => {
  const fx = makeFixture();
  try {
    const root = repo(fx);
    const line = lineOf(spawnBrief(fx, root, ON));
    assert.ok(line.startsWith('[code-index] '));
    const cmd = /node "([^"]+\/scripts\/code-index\.mjs)" search "<symbol or words>"/.exec(line);
    assert.ok(cmd, line);
    assert.match(line, /Before grep/);
    assert.match(line, /Fall back to grep after an empty or ambiguous result/);
    assert.match(line, /logs, config and files created this session/);
    // About 75 tokens at 2.4 chars per token is 180 chars of prose; the script path is extra.
    assert.ok(line.length - cmd[1].length <= 75 * 2.4 + 60, `line is ${line.length} chars`);
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'code-index.jsonl')).filter((r) => r.action === 'line');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].feature, 'code_index');
    assert.equal(rows[0].where, 'spawn');
    assert.equal(rows[0].chars, line.length);
  } finally { fx.cleanup(); }
});

test('a linked worktree matches through its main checkout name', () => {
  const fx = makeFixture();
  try {
    const main = repo(fx, 'demo');
    const gd = join(main, '.git', 'worktrees', 'wt1');
    mkdirSync(gd, { recursive: true });
    writeFileSync(join(gd, 'commondir'), '../..\n');
    const wt = join(fx.dir, 'agent-wt');
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.git'), `gitdir: ${gd.replace(/\\/g, '/')}\n`);
    assert.ok(lineOf(spawnBrief(fx, wt, ON)));
  } finally { fx.cleanup(); }
});

// ---- memory-search labels ---------------------------------------------------------------------------------------------------
const MEMS = ['fresh', 'changed', 'stale'];

function seedMemories(fx, { db = true } = {}) {
  const root = join(fx.dir, '.claude', 'projects');
  const mem = join(root, 'proj-a', 'memory');
  mkdirSync(mem, { recursive: true });
  for (const n of MEMS) writeFileSync(join(mem, `${n}.md`), `# ${n} note\n\nquokka habitat ${n} notes.\n`);
  if (db) {
    mkdirSync(indexDir(), { recursive: true });
    const d = openCodeDb({ path: join(indexDir(), 'code.db') });
    const ins = d.prepare("INSERT INTO anchor(memory, idx, origin, repo_key, path, symbol, kind, rev, status) VALUES(?,?,?,?,?,?,?,?,?)");
    ins.run(normPath(join(mem, 'fresh.md')), 0, 'frontmatter', 'o/demo', 'src/a.js', 'ok', 'function', 'r0', 'fresh');
    ins.run(normPath(join(mem, 'changed.md')), 0, 'frontmatter', 'o/demo', 'src/a.js', 'bar', 'function', 'r1', 'changed');
    ins.run(normPath(join(mem, 'stale.md')), 0, 'frontmatter', 'o/demo', 'src/a.js', 'baz', 'function', 'r2', 'stale');
    closeDb(d);
  }
  return { root, mem };
}

const search = (fx, root, extra = []) => runScript('scripts/memory-search.mjs', ['quokka', '--scope', 'user', ...extra], {
  env: { AGENT_COMPANION_MEMORY_ROOT: root, CLAUDE_CODE_SESSION_ID: '', AGENT_COMPANION_MEMORY_SEARCH_SOURCE: '' }, timeout: 30000,
});
const headerFor = (out, name) => out.split('\n').find((l) => /^\s*\d+\.\d{3}\s/.test(l) && l.includes(`${name} note`)) || '';

test('memory-search labels changed and stale anchors, leaves fresh ones alone', () => {
  const fx = makeFixture();
  try {
    const { root, mem } = seedMemories(fx);
    const r = search(fx, root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(headerFor(r.stdout, 'changed'), /\[code changed since r1\]/);
    assert.match(headerFor(r.stdout, 'stale'), /\[stale since r2\]/);
    assert.ok(headerFor(r.stdout, 'fresh'));
    assert.doesNotMatch(headerFor(r.stdout, 'fresh'), /\[/);
    const j = search(fx, root, ['--json']).json;
    assert.equal(j.hits.find((h) => h.file === 'changed.md').code_status, '[code changed since r1]');
    assert.equal(j.hits.find((h) => h.file === 'fresh.md').code_status, undefined);
    assert.ok(existsSync(join(mem, 'changed.md')));
  } finally { fx.cleanup(); }
});

test('no code.db: no labels, and the output is the labelled output minus the labels', () => {
  const fx = makeFixture();
  try {
    const { root, mem } = seedMemories(fx, { db: false });
    const bare = search(fx, root);
    assert.equal(bare.status, 0, bare.stderr);
    assert.doesNotMatch(bare.stdout, /since/);
    assert.ok(headerFor(bare.stdout, 'changed'));
    // Now add a code.db: only the two label suffixes may differ.
    mkdirSync(indexDir(), { recursive: true });
    const d = openCodeDb({ path: join(indexDir(), 'code.db') });
    d.prepare("INSERT INTO anchor(memory, idx, origin, repo_key, path, symbol, kind, rev, status) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(normPath(join(mem, 'stale.md')), 0, 'frontmatter', 'o/demo', 'src/a.js', 'baz', 'function', 'r2', 'stale');
    closeDb(d);
    const labelled = search(fx, root).stdout;
    assert.ok(labelled.includes("[stale since r2]"));
    assert.equal(labelled.replace(" [stale since r2]", ""), bare.stdout);
  } finally { fx.cleanup(); }
});
