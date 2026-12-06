// hooks/checkpoint-trigger.mjs: the four checkpoint trigger events and their hooks.json entries.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { makeFixture, runHook, PLUGIN_ROOT } from './helpers.mjs';
import { writeMarkerAtomic, buildMarker } from '../scripts/lib/checkpoint.mjs';

const HOOK = 'hooks/checkpoint-trigger.mjs';
const SID = '12345678-1111-4222-8333-444444444444';
const FIX = join(PLUGIN_ROOT, 'tests', 'fixtures', 'checkpoint');
const fixture = (n) => readFileSync(join(FIX, n), 'utf8');

function run(event, payload, env = {}) {
  return runHook(HOOK, payload, { args: ['--event', event], env });
}
const ctxOf = (r) => r.json?.hookSpecificOutput?.additionalContext;

// A marker written `ageMin` minutes ago, listing `stateFile` first.
function putMarker(dir, ageMin, stateText = 'state line\n') {
  const stateFile = join(dir, 'SESSION-STATE.md');
  writeFileSync(stateFile, stateText);
  const at = new Date(Date.now() - ageMin * 60000);
  writeMarkerAtomic(SID, buildMarker({ reason: 'account-switch', files: [stateFile], summaryChars: stateText.length, now: at }));
  return stateFile;
}

test('prompt: the wrapped trigger line asks for the checkpoint skill, with the session id', () => {
  const { cleanup } = makeFixture();
  try {
    const r = run('prompt', { session_id: SID, transcript_path: 'x.jsonl', prompt: fixture('prompt-wrapped.txt') });
    assert.equal(r.status, 0);
    assert.match(ctxOf(r), /checkpoint skill/);
    assert.ok(ctxOf(r).includes(SID));
    assert.equal(r.json.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  } finally { cleanup(); }
});

test('prompt: a quoted mid-sentence mention stays silent', () => {
  const { cleanup } = makeFixture();
  try {
    const r = run('prompt', { session_id: SID, prompt: fixture('prompt-quoted.txt') });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '');
  } finally { cleanup(); }
});

test('prompt: a subagent caller stays silent, the option off stays silent', () => {
  const { cleanup } = makeFixture();
  try {
    const sub = run('prompt', { session_id: SID, agent_id: 'agent-one', prompt: fixture('prompt-wrapped.txt') });
    assert.equal(sub.stdout.trim(), '');
    const off = run('prompt', { session_id: SID, prompt: fixture('prompt-typed.txt') }, { CLAUDE_PLUGIN_OPTION_CHECKPOINT: '0' });
    assert.equal(off.stdout.trim(), '');
    const on = run('prompt', { session_id: SID, prompt: fixture('prompt-markdown.txt') });
    assert.match(ctxOf(on), /checkpoint skill/);
  } finally { cleanup(); }
});

test('chapter: nudges with no marker, silent at 5 minutes, nudges again at 30 minutes', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const payload = { session_id: SID, tool_name: 'mcp__ccd_session__mark_chapter' };
    const none = run('chapter', payload);
    assert.match(ctxOf(none), /Phase boundary: run the checkpoint skill/);
    assert.equal(none.json.hookSpecificOutput.hookEventName, 'PostToolUse');
    putMarker(dir, 5);
    assert.equal(run('chapter', payload).stdout.trim(), '');
    putMarker(dir, 30);
    assert.match(ctxOf(run('chapter', payload)), /Phase boundary/);
    assert.equal(run('chapter', { ...payload, agent_id: 'agent-one' }).stdout.trim(), '');
  } finally { cleanup(); }
});

test('precompact: one pointer line with a marker, nothing without; exit 0 both ways', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const none = run('precompact', { session_id: SID });
    assert.equal(none.status, 0);
    assert.equal(none.stdout.trim(), '');
    const state = putMarker(dir, 1);
    const r = run('precompact', { session_id: SID });
    assert.equal(r.status, 0);
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes('checkpoints'), lines[0]);
    assert.ok(lines[0].includes(SID));
    assert.ok(lines[0].includes(state));
  } finally { cleanup(); }
});

test('compact: pointers plus the state tail, capped, keeping the end', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const big = 'HEAD-MARK' + 'x'.repeat(10000) + 'TAIL-MARK';
    const state = putMarker(dir, 1, big);
    const r = run('compact', { session_id: SID, source: 'compact' });
    assert.equal(r.status, 0);
    const c = ctxOf(r);
    assert.equal(r.json.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.ok(c.includes(state));
    assert.ok(c.endsWith('TAIL-MARK'));
    assert.ok(!c.includes('HEAD-MARK'));
    assert.ok(c.length <= 9500, `length ${c.length}`);
    const wide = run('compact', { session_id: SID, source: 'compact' }, { CLAUDE_PLUGIN_OPTION_CHECKPOINT_REINJECT_CHARS: '50000' });
    assert.ok(ctxOf(wide).length <= 9500, `capped length ${ctxOf(wide).length}`);
  } finally { cleanup(); }
});

test('compact: silent without a marker, with a stale one, for a subagent, and on resume', () => {
  const { dir, cleanup } = makeFixture();
  try {
    assert.equal(run('compact', { session_id: SID, source: 'compact' }).stdout.trim(), '');
    putMarker(dir, 25 * 60);
    assert.equal(run('compact', { session_id: SID, source: 'compact' }).stdout.trim(), '');
    putMarker(dir, 1);
    assert.equal(run('compact', { session_id: SID, source: 'compact', agent_id: 'agent-one' }).stdout.trim(), '');
    assert.equal(run('compact', { session_id: SID, source: 'compact', transcript_path: join(dir, 'p', SID, 'subagents', 'agent-one.jsonl') }).stdout.trim(), '');
    assert.equal(run('compact', { session_id: SID, source: 'resume' }).stdout.trim(), '');
    assert.match(ctxOf(run('compact', { session_id: SID, source: 'compact' })), /Durable state was offloaded/);
  } finally { cleanup(); }
});

test('a subagent transcript path without agent_id: no hook prints anything, on every event', () => {
  const { dir, cleanup } = makeFixture();
  try {
    putMarker(dir, 1);
    const tp = join(dir, 'p', SID, 'subagents', 'agent-one.jsonl');
    const base = { session_id: SID, transcript_path: tp };
    assert.equal(run('prompt', { ...base, prompt: fixture('prompt-wrapped.txt') }).stdout.trim(), '');
    assert.equal(run('chapter', { ...base, tool_name: 'mcp__ccd_session__mark_chapter' }).stdout.trim(), '');
    assert.equal(run('precompact', base).stdout.trim(), '');
    assert.equal(run('compact', { ...base, source: 'compact' }).stdout.trim(), '');
  } finally { cleanup(); }
});

test('prompt: fenced, bullet and late trigger lines stay silent; the nudge carries the script path', () => {
  const { cleanup } = makeFixture();
  try {
    const T = 'CHECKPOINT: account switch (session-sync)';
    for (const prompt of [`\`\`\`\n${T}\n\`\`\``, `Notes:\n- ${T}`, `${'filler\n'.repeat(8)}${T}`]) {
      assert.equal(run('prompt', { session_id: SID, prompt }).stdout.trim(), '');
    }
    const r = run('prompt', { session_id: SID, prompt: fixture('prompt-wrapped.txt') });
    assert.ok(ctxOf(r).includes(join(PLUGIN_ROOT, 'scripts', 'checkpoint.mjs')), ctxOf(r));
  } finally { cleanup(); }
});

test('compact: many long file pointers keep the whole injection under 9,800 characters', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const stateFile = join(dir, 'SESSION-STATE.md');
    writeFileSync(stateFile, 'state '.repeat(3000) + 'TAIL-MARK');
    const files = [stateFile, ...Array.from({ length: 40 }, (_, i) => join(dir, `${'long-folder-name-'.repeat(20)}`, `file-${i}.md`))];
    writeMarkerAtomic(SID, buildMarker({ reason: 'account-switch', files, summaryChars: 10, now: new Date() }));
    const r = run('compact', { session_id: SID, source: 'compact' }, { CLAUDE_PLUGIN_OPTION_CHECKPOINT_REINJECT_CHARS: '9000' });
    assert.ok(ctxOf(r).length <= 9800, `length ${ctxOf(r).length}`);
    assert.ok(ctxOf(r).endsWith('TAIL-MARK'));
  } finally { cleanup(); }
});

test('malformed stdin fails open: exit 0, no output', () => {
  const { cleanup } = makeFixture();
  try {
    for (const ev of ['prompt', 'chapter', 'precompact', 'compact']) {
      const r = runHook(HOOK, undefined, { args: ['--event', ev] });
      assert.equal(r.status, 0);
      assert.equal(r.stdout.trim(), '');
    }
    const bad = spawnSync(process.execPath, [join(PLUGIN_ROOT, HOOK), '--event', 'prompt'], { windowsHide: true, input: '{not json', encoding: 'utf8', timeout: 15000 });
    assert.equal(bad.status, 0);
    assert.equal((bad.stdout || '').trim(), '');
  } finally { cleanup(); }
});

test('hooks.json holds the four checkpoint entries with the designed matchers, command node, timeout <= 5', () => {
  const hooks = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const find = (ev, arg) => {
    const hits = [];
    for (const g of hooks[ev]) for (const h of g.hooks) {
      if ((h.args || []).some((a) => a.endsWith('checkpoint-trigger.mjs')) && h.args.includes(arg)) hits.push({ matcher: g.matcher, h });
    }
    return hits;
  };
  const want = [
    ['UserPromptSubmit', 'prompt', undefined],
    ['PostToolUse', 'chapter', '^mcp__ccd_session__mark_chapter$'],
    ['PreCompact', 'precompact', '^(manual|auto)$'],
    ['SessionStart', 'compact', '^compact$'],
  ];
  for (const [ev, arg, matcher] of want) {
    const hits = find(ev, arg);
    assert.equal(hits.length, 1, `${ev} ${arg}`);
    assert.equal(hits[0].matcher, matcher);
    assert.equal(hits[0].h.command, 'node');
    assert.ok(hits[0].h.timeout <= 5);
  }
});

test('plugin.json declares every checkpoint option the code reads', () => {
  const uc = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig;
  const src = readFileSync(join(PLUGIN_ROOT, 'hooks', 'checkpoint-trigger.mjs'), 'utf8')
    + readFileSync(join(PLUGIN_ROOT, 'scripts', 'checkpoint.mjs'), 'utf8');
  const used = new Set([...src.matchAll(/opt\('(checkpoint[a-z_]*)'/g)].map((m) => m[1]));
  assert.ok(used.size >= 4, [...used].join(','));
  for (const k of used) assert.ok(uc[k], `${k} undeclared`);
  assert.equal(uc.checkpoint_compact_min_tokens.default, 140000);
  assert.equal(uc.checkpoint_phase_min_minutes.default, 20);
  assert.equal(uc.checkpoint_reinject_chars.default, 3000);
  assert.equal(uc.checkpoint.default, true);
});

test('the checkpoint skill exists and its body stays under 2,500 characters', () => {
  const s = readFileSync(join(PLUGIN_ROOT, 'skills', 'checkpoint', 'SKILL.md'), 'utf8');
  assert.match(s, /^---\nname: checkpoint\n/);
  const body = s.split('\n---\n').slice(1).join('\n---\n');
  assert.ok(body.length <= 2500, `length ${body.length}`);
});
