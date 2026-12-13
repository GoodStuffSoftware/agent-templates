// Lean listings (0.31.11): a ladder worker starts without the skill listing, and
// without any connector name the plugin could not name safely.
//
// Measured on the 2026-10 week, the listings the harness injects at worker
// start and after each compaction cost: skill listing 4.16% of the weekly
// limit, deferred-tool names 2.92%, agent listing 1.49%, most of it in
// subagents. A `disallowedTools` entry drops a tool's schema, its deferred name
// and (for Skill and Agent) the listing. This file pins the Skill deny on every
// ladder rung, the browser variants keeping it, no account-specific connector
// id in a shipped file, and the shorter descriptions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { PLUGIN_ROOT } from './helpers.mjs';
import { expandDisallowed, compactDisallowed, expectedDisallowedTools } from '../hooks/lib/context.mjs';

const cfg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'config', 'model-tiers.json'), 'utf8'));

function frontmatter(agent) {
  const text = readFileSync(join(PLUGIN_ROOT, 'agents', `${agent}.md`), 'utf8');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(m, `${agent}: no frontmatter`);
  return m[1];
}
function denied(agent) {
  const line = frontmatter(agent).split(/\r?\n/).find((l) => /^disallowedTools:/.test(l));
  assert.ok(line, `${agent}: no disallowedTools line`);
  return line.replace(/^disallowedTools:/, '').split(',').map((x) => x.trim()).filter(Boolean);
}
// The names a line stands for: a compact glob (0.36.18) is read back to its members.
function deniedNames(agent) {
  return expandDisallowed(denied(agent), cfg.ladderTools.compact);
}
function description(agent) {
  const m = frontmatter(agent).match(/^description:\s*"?(.*?)"?\s*$/m);
  assert.ok(m, `${agent}: no description`);
  return m[1];
}

test('every ladder rung denies Skill, so its start carries no skill listing', () => {
  assert.ok(cfg.ladder.length >= 10);
  for (const r of cfg.ladder) {
    assert.ok(deniedNames(r.agent).includes('Skill'), `${r.agent} must deny Skill`);
  }
});

test('the browser variants keep Skill (the browser skills are read before the first browser step) and keep their browser servers', () => {
  const variants = cfg.ladderVariants.filter((v) => v.browser);
  assert.ok(variants.length >= 2);
  for (const v of variants) {
    const d = deniedNames(v.agent);
    assert.ok(!d.includes('Skill'), `${v.agent} keeps Skill`);
    for (const s of ['mcp__Claude_Browser', 'mcp__claude-in-chrome', 'mcp__computer-use']) {
      assert.ok(!d.includes(s), `${v.agent} keeps ${s}`);
    }
  }
});

test('Skill is dropped by the generated policy for every rung and kept only where config keepOn says so', () => {
  assert.deepEqual(cfg.ladderTools.keepOn.Skill, cfg.ladderVariants.filter((v) => v.browser).map((v) => v.agent));
});

test('tools with no use without Skill, and plugin discovery, are dropped from every ladder agent, browser variants included', () => {
  for (const a of [...cfg.ladder, ...cfg.ladderVariants]) {
    for (const t of ['ListSkills', 'SearchSkills', 'ListPlugins', 'SearchPlugins', 'SuggestPluginInstall']) {
      assert.ok(deniedNames(a.agent).includes(t), `${a.agent} drops ${t}`);
    }
  }
});

test('a brief that asks a worker to load a skill is recognised, so the guard does not swap a general-purpose spawn for a rung', async () => {
  const { briefNeedsDroppedTools } = await import('../hooks/lib/context.mjs');
  assert.equal(briefNeedsDroppedTools('Invoke the acme:bus skill, then file a card.').skill, true);
  assert.equal(briefNeedsDroppedTools('load the team-orchestration skill first').skill, true);
  assert.equal(briefNeedsDroppedTools('Use the Skill tool for plugin-authoring.').skill, true);
  assert.equal(briefNeedsDroppedTools('Read C:/x/.claude/skills/run/SKILL.md, then run the app.').skill, false);
  assert.equal(briefNeedsDroppedTools('Edit the recommend skill text and its test.').skill, false);
  assert.equal(briefNeedsDroppedTools('Invoke the `team-orchestration` skill first.').skill, true);
  assert.equal(briefNeedsDroppedTools('Use the team-orchestration skill before briefing.').skill, true);
  assert.equal(briefNeedsDroppedTools('Run Skill(team-orchestration) and follow it.').skill, true);
  assert.equal(briefNeedsDroppedTools('The ac-* workers have no Skill tool, so Read the file.').skill, false);
  assert.equal(briefNeedsDroppedTools('Use the skill listing text as the fixture.').skill, false);
});

test('the self-review block tells a worker with no Skill tool that the text is the whole spawn recipe', () => {
  for (const agent of ['ac-sonnet-high']) { // the Opus rungs are read-only plan legs since 0.31.54 and carry no block
    const body = readFileSync(join(PLUGIN_ROOT, 'agents', `${agent}.md`), 'utf8');
    // 0.36.1: the duty (no Skill tool, so the text plus the doc is the whole recipe) is pinned, not the old full sentence.
    assert.ok(body.includes('No Skill tool here: this text plus'), agent);
    assert.ok(body.includes(') is the recipe'), agent);
  }
});

// --- no account-specific connector id in a shipped file ---------------------

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
// What ships to a user: the plugin manifest, agent and skill text, config, hooks,
// scripts, docs and the top-level readme and changelog. tests/, bench/ and
// evals/ hold fixtures (session ids and the like) and are not shipped text.
const SHIPPED_DIRS = ['agents', 'config', '.claude-plugin', 'hooks', 'scripts', 'skills', 'docs', 'routines', 'shims'];
const SHIPPED_FILES = ['README.md', 'CHANGELOG.md'];
const TEXT_EXT = new Set(['.md', '.json', '.mjs', '.js', '.cjs', '.txt', '.yml', '.yaml', '.sh', '.cmd', '.ps1', '']);

function walk(dir, out) {
  let names;
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    const p = join(dir, n);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (TEXT_EXT.has(extname(n))) out.push(p);
  }
  return out;
}

test('no shipped file carries a UUID (a connector id such as mcp__<uuid> is per-account)', () => {
  const files = [
    ...SHIPPED_DIRS.flatMap((d) => walk(join(PLUGIN_ROOT, d), [])),
    ...SHIPPED_FILES.map((f) => join(PLUGIN_ROOT, f)),
  ];
  assert.ok(files.length > 50, `scanned ${files.length} files`);
  const hits = [];
  for (const f of files) {
    const lines = readFileSync(f, 'utf8').split(/\r?\n/);
    lines.forEach((l, i) => { if (UUID.test(l)) hits.push(`${f.slice(PLUGIN_ROOT.length + 1)}:${i + 1}`); });
  }
  assert.deepEqual(hits, []);
});

test('no ladder disallowedTools entry is account-specific: only built-in names and mcp__<server> with a plain name', () => {
  for (const a of [...cfg.ladder, ...cfg.ladderVariants]) {
    for (const t of deniedNames(a.agent)) {
      assert.match(t, /^(?:[A-Z][A-Za-z]+|mcp__[A-Za-z][A-Za-z0-9_-]*)$/, `${a.agent}: ${t}`);
      assert.doesNotMatch(t, UUID, `${a.agent}: ${t}`);
    }
  }
});

// --- shorter descriptions ----------------------------------------------------

test('ladder descriptions total at most 1250 bytes (1766 before 0.31.11) and each keeps its routing cue', () => {
  let total = 0;
  for (const r of cfg.ladder) {
    const d = description(r.agent);
    total += Buffer.byteLength(d);
    // The rung number and its role are what a lead picks from.
    assert.match(d, new RegExp(`${r.rung}/${cfg.ladder.length}`), `${r.agent}: rung number`);
    assert.ok(d.includes(r.role), `${r.agent}: role`);
  }
  for (const v of cfg.ladderVariants) total += Buffer.byteLength(description(v.agent));
  assert.ok(total <= 1250, `descriptions total ${total} bytes`);
});

// --- worker-facing hook text names scripts by path, not by skill -------------

test('spawn-guard messages name the recommender by absolute path, not a bare relative one', () => {
  // The guard's message text lives in hooks/spawn-guard.mjs and the hooks/lib/sg-*.mjs modules split from it.
  const sgFiles = ['spawn-guard.mjs', ...readdirSync(join(PLUGIN_ROOT, 'hooks', 'lib')).filter((n) => /^sg-.*\.mjs$/.test(n)).map((n) => join('lib', n))];
  const src = sgFiles.map((n) => readFileSync(join(PLUGIN_ROOT, 'hooks', n), 'utf8')).join('\n');
  // One occurrence is allowed: the fallback when the guard cannot resolve its own location.
  const bare = src.match(/node scripts\/recommend\.mjs/g) || [];
  assert.equal(bare.length, 1, 'only the RECOMMEND_CMD fallback may carry the bare form');
  assert.doesNotMatch(src, /the setup skill/, 'a worker has no Skill tool: name the SKILL.md path');
});

// --- 0.31.65 overhead trim: ccd_turn on every ac-* agent, Agent on sonnet-low only ---

const acAgents = () => readdirSync(join(PLUGIN_ROOT, 'agents')).filter((f) => /^ac-.*\.md$/.test(f)).map((f) => f.replace(/\.md$/, ''));

test('mcp__ccd_turn is denied on every ac-* agent (its schemas cost every rung and no worker needs them)', () => {
  const agents = acAgents();
  assert.ok(agents.length >= 12, `found ${agents.length} ac-* agents`);
  for (const a of agents) assert.ok(deniedNames(a).includes('mcp__ccd_turn'), a);
  assert.ok(cfg.ladderTools.everywhere.includes('mcp__ccd_turn'));
});

test('Agent is denied on ac-sonnet-low only (no other ac-* agent loses it)', () => {
  assert.deepEqual(cfg.ladderTools.denyOn, { Agent: ['ac-sonnet-low'] });
  for (const a of acAgents()) {
    assert.equal(deniedNames(a).includes('Agent'), a === 'ac-sonnet-low', a);
  }
});

// --- 0.36.18: the printed line is short, and no worker gains a tool ---------
//
// Claude Code prints "All tools except <disallowedTools>" for every agent in
// every session, so the line was about 85% of the plugin's agent listing.
// `ladderTools.compact` swaps names for a glob. These tests pin that the glob
// form never lets a tool through that the explicit list blocked.

// The explicit lists as shipped through 0.36.17 (everywhere + browserOnly +
// keepOn + denyOn), the baseline for "no worker gains a tool".
const LEGACY_EVERYWHERE = [
  'Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck', 'mcp__visualize', 'mcp__terminal', 'mcp__ccd_session', 'mcp__ccd_turn',
  'mcp__ccd_connectors', 'mcp__ccd_directory', 'mcp__ccd_pr', 'mcp__ccd_sidebar', 'mcp__ccd_view', 'mcp__ccd_window', 'mcp__mcp-registry',
  'ListSkills', 'SearchSkills', 'ListPlugins', 'SearchPlugins', 'SuggestPluginInstall',
];
const LEGACY_BROWSER = ['mcp__Claude_Browser', 'mcp__claude-in-chrome', 'mcp__computer-use'];
function legacyList(agent) {
  const isBrowser = cfg.ladderVariants.some((v) => v.agent === agent && v.browser);
  const out = [...LEGACY_EVERYWHERE];
  if (!isBrowser) out.push(...LEGACY_BROWSER);
  if (agent !== 'ac-haiku') out.push('mcp__ccd_session_mgmt');
  if (!isBrowser) out.push('Skill');
  if (agent === 'ac-sonnet-low') out.push('Agent');
  return out;
}
// How a tool-name glob reads: `*` is any run of characters, the whole name must match.
function globMatches(pattern, name) {
  return new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(name);
}
// A tool each server exposes, so a glob can be checked against names the harness really builds.
const SAMPLE_TOOLS = {
  Artifact: ['Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck'],
  mcp__ccd_session: ['mcp__ccd_session__mark_chapter', 'mcp__ccd_session__spawn_task'],
  mcp__ccd_session_mgmt: ['mcp__ccd_session_mgmt__list_sessions', 'mcp__ccd_session_mgmt__get_session'],
  mcp__ccd_settings: ['mcp__ccd_settings__get_settings'],
  mcp__ccd_sidebar: ['mcp__ccd_sidebar__x'],
  mcp__ccd_turn: ['mcp__ccd_turn__update_plan', 'mcp__ccd_turn__wrap_up'],
  mcp__ccd_connectors: ['mcp__ccd_connectors__x'], mcp__ccd_directory: ['mcp__ccd_directory__x'], mcp__ccd_pr: ['mcp__ccd_pr__x'],
  mcp__ccd_view: ['mcp__ccd_view__show_pane'], mcp__ccd_window: ['mcp__ccd_window__x'],
};
const KEPT_TOOLS = [
  'mcp__ccd_host__request_keep_awake', 'mcp__ccd_host__get_storage_usage', 'mcp__ccd_host__open_in_editor',
  'mcp__plugin_acme_bus__agent_send', 'mcp__scheduled-tasks__list_scheduled_tasks', 'Skill', 'Read', 'Bash', 'SendMessage', 'Monitor',
];
function blocked(agent, tool) {
  const server = tool.startsWith('mcp__') ? 'mcp__' + tool.slice(5).split('__')[0] : tool;
  return denied(agent).some((e) => e === tool || e === server || globMatches(e, tool));
}

test('the printed line stands for the same tools as the 0.36.17 list: nothing is let through, only ccd_settings is added', () => {
  for (const a of [...cfg.ladder, ...cfg.ladderVariants]) {
    const now = new Set(deniedNames(a.agent));
    for (const t of legacyList(a.agent)) assert.ok(now.has(t), `${a.agent}: ${t} is still denied`);
    assert.deepEqual([...now].filter((t) => !legacyList(a.agent).includes(t)), ['mcp__ccd_settings'], `${a.agent}: only ccd_settings is new`);
  }
});

test('every glob on a line blocks its member servers and none of the kept tools (host, bus, scheduled tasks, built-ins)', () => {
  for (const a of [...cfg.ladder, ...cfg.ladderVariants]) {
    for (const name of deniedNames(a.agent)) {
      for (const tool of SAMPLE_TOOLS[name] || []) assert.ok(blocked(a.agent, tool), `${a.agent}: ${tool} must be blocked`);
    }
    for (const tool of KEPT_TOOLS) {
      if (tool === 'Skill' && !cfg.ladderVariants.some((v) => v.agent === a.agent && v.browser)) continue; // dropped on purpose
      assert.ok(!blocked(a.agent, tool), `${a.agent}: ${tool} must stay available`);
    }
  }
});

test('ac-haiku keeps ccd_session_mgmt: no glob on its line matches that server, and the other ccd_s servers are named', () => {
  const raw = denied('ac-haiku');
  for (const tool of SAMPLE_TOOLS.mcp__ccd_session_mgmt) assert.ok(!raw.some((e) => globMatches(e, tool)) && !raw.includes('mcp__ccd_session_mgmt'), tool);
  for (const n of ['mcp__ccd_session', 'mcp__ccd_settings', 'mcp__ccd_sidebar']) assert.ok(raw.includes(n), n);
  assert.ok(!raw.includes('mcp__ccd_s*'));
  // Every other agent drops it, through the glob.
  for (const a of acAgents().filter((x) => x !== 'ac-haiku')) assert.ok(deniedNames(a).includes('mcp__ccd_session_mgmt'), a);
});

test('compactDisallowed: a glob stands in only when every member is listed, at the first member place; nothing else moves', () => {
  const compact = { 'a*': ['a1', 'a2'], 'b*': ['b1'] };
  assert.deepEqual(compactDisallowed(['x', 'a1', 'y', 'a2', 'b1'], compact), ['x', 'a*', 'y', 'b*']);
  assert.deepEqual(compactDisallowed(['x', 'a1', 'y'], compact), ['x', 'a1', 'y'], 'a2 is kept on this agent, so a1 stays named');
  assert.deepEqual(compactDisallowed(['x', 'a1'], {}), ['x', 'a1'], 'an empty compact map changes nothing');
  assert.deepEqual(expandDisallowed(['x', 'a*', 'b*'], compact), ['x', 'a1', 'a2', 'b1']);
});

test('the shipped lines are short: no line over 360 characters and 12 lines under 3,900 (about 6,100 before 0.36.18)', () => {
  let total = 0;
  for (const a of [...cfg.ladder, ...cfg.ladderVariants]) {
    const line = frontmatter(a.agent).split(/\r?\n/).find((l) => /^disallowedTools:/.test(l));
    total += line.length;
    assert.ok(line.length <= 360, `${a.agent}: ${line.length} characters`);
    // The generator and the file agree (the drift check in agent-description-drift.test.mjs covers edits).
    assert.deepEqual(denied(a.agent), expectedDisallowedTools(a.agent), a.agent);
  }
  assert.ok(total <= 3900, `lines total ${total} characters`);
});

test('every raw entry is a plain name, a server name or a configured compact glob (no hand-written pattern)', () => {
  const globs = new Set(Object.keys(cfg.ladderTools.compact));
  for (const a of [...cfg.ladder, ...cfg.ladderVariants]) {
    for (const e of denied(a.agent)) {
      if (e.includes('*')) assert.ok(globs.has(e), `${a.agent}: ${e} is not a configured compact glob`);
      else assert.match(e, /^(?:[A-Z][A-Za-z]+|mcp__[A-Za-z][A-Za-z0-9_-]*)$/, `${a.agent}: ${e}`);
    }
  }
  // A glob never reaches a server the config keeps: ccd_host.
  for (const g of globs) assert.ok(!globMatches(g, 'mcp__ccd_host__request_keep_awake'), `${g} must not cover ccd_host`);
});
