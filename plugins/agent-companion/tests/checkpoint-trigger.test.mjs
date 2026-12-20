// hooks/checkpoint-trigger.mjs: the four checkpoint trigger events and their hooks.json entries.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync, utimesSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { makeFixture, runHook, PLUGIN_ROOT } from './helpers.mjs';
import { writeMarkerAtomic, buildMarker } from '../scripts/lib/checkpoint.mjs';
import { hooksConfig } from './lib/registrations.mjs';

const HOOK = 'hooks/checkpoint-trigger.mjs';
const SID = '12345678-1111-4222-8333-444444444444';
const FIX = join(PLUGIN_ROOT, 'tests', 'fixtures', 'checkpoint');
const fixture = (n) => readFileSync(join(FIX, n), 'utf8');

function run(event, payload, env = {}) {
  return runHook(HOOK, payload, { args: ['--event', event], env });
}
const ctxOf = (r) => r.json?.hookSpecificOutput?.additionalContext;

// A marker written `ageMin` minutes ago, listing `stateFile` first.
function putMarker(dir, ageMin, stateText = 'state line\n', reason = 'account-switch') {
  const stateFile = join(dir, 'SESSION-STATE.md');
  writeFileSync(stateFile, stateText);
  const at = new Date(Date.now() - ageMin * 60000);
  writeMarkerAtomic(SID, buildMarker({ reason, files: [stateFile], summaryChars: stateText.length, now: at }));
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
    const none = run('precompact', { session_id: SID }, { CLAUDE_PLUGIN_OPTION_CHECKPOINT_AUTO_PRECOMPACT: '0' });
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

test('compact: text goes back only when the first file is a SESSION-STATE.md (by name: any folder, slash, case)', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const state = join(dir, 'SESSION-STATE.md');
    const record = join(dir, 'lead-12345678-auto-handoff.md');
    writeFileSync(state, 'state line\n');
    writeFileSync(record, 'record line\n');
    const mark = (files) => writeMarkerAtomic(SID, buildMarker({ reason: 'pre-compact', files, summaryChars: 5, now: new Date() }));
    const compact = () => run('compact', { session_id: SID, source: 'compact' });
    mark([state, record]);
    assert.match(ctxOf(compact()), /state line/);
    mark([record, state]);
    assert.equal(compact().stdout.trim(), '');
    mark([record]);
    assert.equal(compact().stdout.trim(), '');
    // folder, slash direction and letter case do not matter
    const sub = join(dir, 'Sub');
    mkdirSync(sub);
    const mixed = join(sub, 'session-state.MD');
    writeFileSync(mixed, 'mixed line\n');
    mark([mixed]);
    assert.match(ctxOf(compact()), /mixed line/);
    for (const odd of ['C:\\gone\\Session-State.md', '/gone/dir/SESSION-STATE.MD']) {
      mark([odd]); // file absent: pointers only, but still sent
      assert.match(ctxOf(compact()), /Durable state was offloaded/);
    }
    mark([`${state}.bak`]);
    assert.equal(compact().stdout.trim(), '');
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
  const hooks = hooksConfig().hooks;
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
    assert.ok(hits[0].h.timeout <= (arg === 'precompact' ? 10 : 5), `${ev} timeout ${hits[0].h.timeout}`);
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
  assert.equal(uc.checkpoint_auto_precompact.default, true);
  assert.equal(uc.checkpoint_auto_precompact.type, 'boolean');
});

test('the checkpoint skill exists and its body stays under 2,500 characters', () => {
  const s = readFileSync(join(PLUGIN_ROOT, 'skills', 'checkpoint', 'SKILL.md'), 'utf8');
  assert.match(s, /^---\nname: checkpoint\n/);
  const body = s.split('\n---\n').slice(1).join('\n---\n');
  assert.ok(body.length <= 2500, `length ${body.length}`);
});

// --- automatic record and marker at PreCompact (checkpoint_auto_precompact) ---
const checkpointsDir = (stateDir) => join(stateDir, 'state', 'checkpoints');
const markerFile = (stateDir) => join(checkpointsDir(stateDir), `${SID}.json`);
const readM = (stateDir) => JSON.parse(readFileSync(markerFile(stateDir), 'utf8'));
const nonEmpty = (f) => existsSync(f) && readFileSync(f, 'utf8').trim().length > 0;

test('precompact auto: no marker -> a record and a pre-compact marker are written, then the pointer line prints', () => {
  const { stateDir, cleanup } = makeFixture();
  try {
    const r = run('precompact', { session_id: SID });
    assert.equal(r.status, 0);
    const m = readM(stateDir);
    assert.deepEqual(Object.keys(m), ['v', 'at', 'reason', 'files', 'summaryChars']);
    assert.equal(m.v, 1);
    assert.equal(m.reason, 'pre-compact');
    assert.ok(m.files.length >= 1);
    for (const f of m.files) assert.ok(nonEmpty(f), f);
    assert.ok(m.files.some((f) => /lead-12345678-auto-handoff\.md$/.test(f)));
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes(SID));
    // the record comes first here, and the summary already covers it: the compact restore adds nothing
    const c = run('compact', { session_id: SID, source: 'compact' });
    assert.equal(c.stdout.trim(), '');
  } finally { cleanup(); }
});

test('precompact auto: a richer model-run marker keeps its files and gains the record', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const state = putMarker(dir, 1, 'rich state\n');
    const r = run('precompact', { session_id: SID });
    assert.equal(r.status, 0);
    const m = readM(stateDir);
    assert.equal(m.reason, 'account-switch');
    assert.equal(m.files[0], state);
    assert.ok(m.files.some((f) => /auto-handoff\.md$/.test(f)));
    assert.equal(m.summaryChars, 'rich state\n'.length);
    assert.ok(r.stdout.includes(state));
  } finally { cleanup(); }
});

test('precompact auto: a marker older than the last compaction, or a pre-compact one, is replaced; SESSION-STATE.md only if modified since', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const tmp = join(dir, 'tmp');
    const pad = join(tmp, 'claude', 'abcd', SID, 'scratchpad');
    mkdirSync(pad, { recursive: true });
    const env = { TEMP: tmp, TMP: tmp, TMPDIR: tmp };
    const stateFile = join(pad, 'SESSION-STATE.md');
    writeFileSync(stateFile, 'state written this session\n');
    // first compaction: no marker, state file exists -> listed first
    run('precompact', { session_id: SID }, env);
    run('compact', { session_id: SID, source: 'compact' }, env); // the compaction completed: the sidecar moves now
    let m = readM(stateDir);
    assert.equal(m.reason, 'pre-compact');
    assert.equal(m.files[0], stateFile);
    assert.equal(m.files.length, 2);
    // a model-run marker from before that compaction is stale; the state file is older than the compaction too
    const old = new Date(Date.now() - 3600 * 1000);
    utimesSync(stateFile, old, old);
    const stale = putMarker(dir, 120, 'old state\n');
    const rr = run('precompact', { session_id: SID }, env);
    run('compact', { session_id: SID, source: 'compact' }, env);
    m = readM(stateDir);
    assert.equal(m.reason, 'pre-compact');
    assert.ok(!m.files.includes(stale));
    assert.ok(!m.files.includes(stateFile));
    assert.equal(m.files.length, 1);
    assert.ok(/auto-handoff\.md$/.test(m.files[0]));
    // files[0] is the record here, and the pointer line calls it the record, not the state file
    assert.match(rr.stdout, /; record .*auto-handoff\.md\.\s*$/);
    assert.doesNotMatch(rr.stdout, /state file/);
    // a state file modified since the last compaction is listed again
    writeFileSync(stateFile, 'fresh state\n');
    run('precompact', { session_id: SID }, env);
    m = readM(stateDir);
    assert.equal(m.files[0], stateFile);
    assert.equal(m.summaryChars, 'fresh state\n'.length);
  } finally { cleanup(); }
});

test('precompact auto: a PreCompact with no completed compaction does not downgrade a model checkpoint that follows', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    putMarker(dir, 5, 'first model state\n');
    run('precompact', { session_id: SID }); // cancelled or failed: no SessionStart(compact) follows
    assert.ok(!existsSync(join(checkpointsDir(stateDir), `${SID}.compacted`)), 'no sidecar before a compaction completed');
    const state2 = putMarker(dir, 0, 'second model state\n', 'phase-boundary');
    run('precompact', { session_id: SID });
    const m = readM(stateDir);
    assert.equal(m.reason, 'phase-boundary', 'the model run marker is kept');
    assert.equal(m.files[0], state2);
    assert.equal(m.summaryChars, 'second model state\n'.length);
    // a completed compaction does write the sidecar
    run('compact', { session_id: SID, source: 'compact' });
    assert.ok(existsSync(join(checkpointsDir(stateDir), `${SID}.compacted`)));
  } finally { cleanup(); }
});

test('precompact auto: option off -> behaviour as before (no record, no marker, existing marker untouched)', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const off = { CLAUDE_PLUGIN_OPTION_CHECKPOINT_AUTO_PRECOMPACT: '0' };
    const none = run('precompact', { session_id: SID }, off);
    assert.equal(none.stdout.trim(), '');
    assert.ok(!existsSync(markerFile(stateDir)));
    assert.ok(!existsSync(join(stateDir, 'state', 'auto-handoff')));
    putMarker(dir, 1);
    const before = readFileSync(markerFile(stateDir), 'utf8');
    const r = run('precompact', { session_id: SID }, off);
    assert.equal(r.stdout.trim().split('\n').length, 1);
    assert.equal(readFileSync(markerFile(stateDir), 'utf8'), before);
    assert.ok(!existsSync(join(stateDir, 'state', 'auto-handoff')));
  } finally { cleanup(); }
});

test('precompact auto: a subagent writes nothing and prints nothing', () => {
  const { stateDir, dir, cleanup } = makeFixture();
  try {
    const sub = run('precompact', { session_id: SID, agent_id: 'agent-one' });
    assert.equal(sub.stdout.trim(), '');
    const viaPath = run('precompact', { session_id: SID, transcript_path: join(dir, 'p', SID, 'subagents', 'agent-one.jsonl') });
    assert.equal(viaPath.stdout.trim(), '');
    assert.ok(!existsSync(markerFile(stateDir)));
    assert.ok(!existsSync(join(stateDir, 'state', 'auto-handoff')));
  } finally { cleanup(); }
});

test('precompact auto: a failed record write keeps the old marker and fails open', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    putMarker(dir, 1, 'kept state\n');
    const before = readFileSync(markerFile(stateDir), 'utf8');
    writeFileSync(join(stateDir, 'state', 'auto-handoff'), 'a file where the record directory should be\n');
    const r = run('precompact', { session_id: SID });
    assert.equal(r.status, 0);
    assert.equal(readFileSync(markerFile(stateDir), 'utf8'), before);
    assert.ok(r.stdout.includes('checkpoints'));
  } finally { cleanup(); }
});

test('prompt: the real session-sync wrapper (the app session message tool) fires the checkpoint request', () => {
  const { cleanup } = makeFixture();
  try {
    const r = run('prompt', { session_id: SID, transcript_path: 'x.jsonl', prompt: fixture('prompt-session-sync.txt') });
    assert.equal(r.status, 0);
    assert.match(ctxOf(r), /checkpoint skill/);
    assert.ok(ctxOf(r).includes(SID));
  } finally { cleanup(); }
});
