// 0.36.12: the TTL sweeps of state/long-runs, state/allowance and state/step-budget are off the PreToolUse path.
// Until 0.36.11 two of them ran unthrottled on every subagent's first tool call (about 3000 files each, about 850 ms of CPU) and the
// third never ran for a worker that is not step-counted. Now one detached child sweeps all of them, at most hourly, and the hook path
// pays one stat for the gate. Covers:
//   - structure: the first call does no readdir and touches no seeded file, and its fs calls do not grow with the number of state files
//     (counted by an fs preload; nothing here is timed)
//   - the gate costs one stat; the child sweeps every directory, step-budget included, and creates nothing
//   - verdicts: expired files left on disk change no allow, deny or notice (the reads ignore them)

import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, readdirSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { makeFixture, childEnv, PLUGIN_ROOT } from './helpers.mjs';
import { schedulePruneContextState } from '../hooks/lib/subagent-context.mjs';
import { dropIfExpired, freshSize, freshExists, readFreshText, sweepDir, STATE_TTL_MS } from '../hooks/lib/state-ttl.mjs';
import { pruneStepState, countCall as stepCount } from '../hooks/lib/step-budget.mjs';
import { stepsSoFar } from '../hooks/lib/long-run.mjs';
import { stateDir } from '../hooks/lib/context.mjs';

const OLD = (Date.now() - 8 * 86400000) / 1000;
const SID = 'sess-sweep';
const AGENT = 'worker-sweep-test-1';
const OFF_CTX = { CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_TOKENS: '0', CLAUDE_PLUGIN_OPTION_SUBAGENT_CEILING_TOKENS: '0' };
const SWEPT = ['long-runs', 'allowance', 'step-budget', 'subagent-context', 'subagent-context-claims'];
const sdir = (fx, name) => join(fx.stateDir, 'state', name);
const stampPath = (fx) => join(fx.stateDir, 'state', 'subagent-context-prune.stamp');
const mask = (fx, s) => String(s).split(JSON.stringify(fx.dir).slice(1, -1)).join('<FX>');

function seedExpired(fx, name, n, prefix = 'old') {
  const dir = sdir(fx, name);
  mkdirSync(dir, { recursive: true });
  const files = [];
  for (let i = 0; i < n; i++) {
    const f = join(dir, `${prefix}-${i}.cnt`);
    writeFileSync(f, '.');
    utimesSync(f, OLD, OLD);
    files.push(f);
  }
  return files;
}
function expireFile(f, content) {
  if (content !== undefined) writeFileSync(f, content);
  utimesSync(f, OLD, OLD);
}
function freshStamp(fx) {
  mkdirSync(join(fx.stateDir, 'state'), { recursive: true });
  writeFileSync(stampPath(fx), String(Date.now()));
}

const BRIEF = 'TYPE: integration\nBUDGET: 3%, 20 calls\nbuild it'; // counted by the long-run counter, the step budget and the allowance
const user = (t) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: t } })}\n`;
const turn = (id) => `${JSON.stringify({
  type: 'assistant', requestId: id,
  message: { id: `m_${id}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 5, output_tokens: 20, cache_read_input_tokens: 10000, cache_creation_input_tokens: 1000 } },
})}\n`;
function layout(fx, brief = BRIEF) {
  const proj = join(fx.dir, 'projects', 'proj-sweep');
  const sub = join(proj, SID, 'subagents');
  mkdirSync(sub, { recursive: true });
  const lead = join(proj, `${SID}.jsonl`);
  writeFileSync(lead, '');
  writeFileSync(join(sub, `agent-${AGENT}.jsonl`), user(brief) + turn('r1'));
  return lead;
}
const pre = (lead) => ({
  hook_event_name: 'PreToolUse', session_id: SID, transcript_path: lead, cwd: 'x', permission_mode: 'default',
  agent_id: AGENT, agent_type: 'ac-sonnet-high', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_1',
});
const hookScript = join(PLUGIN_ROOT, 'hooks', 'subagent-context.mjs');

// ---- structure: fs call counts on the hook's first call ------------------------------------------------------------------------------

// A preload that records every call to the fs functions that read or touch a path: "<function>\t<first argument>".
const PRELOAD = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const fd = fs.openSync(process.env.FS_TRACE_FILE, 'a');
const write = fs.writeSync.bind(fs);
for (const name of ['readdirSync', 'statSync', 'lstatSync', 'rmSync', 'unlinkSync', 'existsSync', 'openSync', 'readFileSync', 'appendFileSync', 'mkdirSync']) {
  const orig = fs[name];
  fs[name] = function (...a) { try { write(fd, process.pid + '\\t' + name + '\\t' + String(a[0]) + '\\n'); } catch { /* ignore */ } return orig.apply(this, a); };
}
syncBuiltinESMExports();
`;

// One real first call of a subagent, with a fresh prune stamp (so no sweep child starts), `files` expired files in every swept directory.
function tracedFirstCall(files) {
  const fx = makeFixture();
  try {
    const lead = layout(fx);
    for (const d of SWEPT) seedExpired(fx, d, files);
    freshStamp(fx);
    const preload = join(fx.dir, 'fs-trace-preload.mjs');
    const trace = join(fx.dir, 'fs-trace.tsv');
    writeFileSync(preload, PRELOAD);
    writeFileSync(trace, '');
    const res = spawnSync(process.execPath, [hookScript], {
      windowsHide: true, input: JSON.stringify(pre(lead)), encoding: 'utf8', cwd: fx.dir, timeout: 30000,
      env: childEnv({ ...OFF_CTX, FS_TRACE_FILE: trace, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }),
    });
    assert.equal(res.status, 0, res.stderr);
    const calls = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'))
      .filter(([pid]) => Number(pid) === res.pid)
      .map(([, fn, path]) => [fn, path.replace(/\\/g, '/')])
      .filter(([, path]) => path.includes('/state/'));
    const kept = SWEPT.map((d) => readdirSync(sdir(fx, d)).filter((n) => n.startsWith('old-')).length);
    return { calls, kept, stdout: mask(fx, res.stdout) };
  } finally { fx.cleanup(); }
}
const tally = (calls) => { const t = {}; for (const [fn] of calls) t[fn] = (t[fn] || 0) + 1; return t; };

test('the first call of a subagent lists no state directory and touches no expired file, however many there are', () => {
  const small = tracedFirstCall(3);
  const large = tracedFirstCall(400);
  assert.ok(small.calls.length > 0, 'the trace saw the hook work on the state directory');
  for (const { calls, kept } of [small, large]) {
    assert.deepEqual(calls.filter(([fn]) => fn === 'readdirSync'), [], 'no readdir under state/ on the hook path');
    assert.deepEqual(calls.filter(([, p]) => /\/old-\d+\.cnt$/.test(p)), [], 'no per-file call on a seeded state file');
    assert.ok(kept.every((n) => n > 0), 'expired files are left for the hourly child');
  }
  assert.deepEqual(large.kept, [400, 400, 400, 400, 400], 'nothing was swept on the hook path');
  assert.deepEqual(tally(large.calls), tally(small.calls), 'the fs calls under state/ do not grow with the number of state files');
  assert.equal(large.stdout, small.stdout, 'and the call says the same thing');
  assert.match(large.stdout, /3%/, 'the allowance note was written on this very call');
});

test('the gate on the hook path is one stat when the stamp is fresh, and no directory lookup', () => {
  const fx = makeFixture();
  try {
    freshStamp(fx);
    const seen = [];
    const names = ['readdirSync', 'statSync', 'existsSync', 'mkdirSync', 'writeFileSync', 'readFileSync'];
    const orig = {};
    for (const n of names) { orig[n] = fs[n]; fs[n] = function (...a) { seen.push([n, String(a[0]).replace(/\\/g, '/')]); return orig[n].apply(this, a); }; }
    syncBuiltinESMExports();
    let started;
    try { started = schedulePruneContextState(Date.now(), { spawnFn: () => { throw new Error('must not start'); } }); } finally {
      for (const n of names) fs[n] = orig[n];
      syncBuiltinESMExports();
    }
    assert.equal(started, false);
    assert.deepEqual(seen.map(([n]) => n), ['statSync'], `calls: ${JSON.stringify(seen)}`);
    assert.match(seen[0][1], /state\/subagent-context-prune\.stamp$/);
  } finally { fx.cleanup(); }
});

// ---- the child sweeps everything, off the hook path -----------------------------------------------------------------------------------

test('a stale stamp starts one detached, windowless child that sweeps the long-run, allowance, step-budget and subagent-context files', async () => {
  const fx = makeFixture();
  try {
    const olds = SWEPT.map((d, i) => seedExpired(fx, d, 5, `gone${i}`));
    const keeps = SWEPT.map((d) => { const f = join(sdir(fx, d), 'new-1.cnt'); writeFileSync(f, '.'); return f; });
    const calls = [];
    let child = null;
    const spawnFn = (cmd, args, opts) => { calls.push(opts); return (child = spawn(cmd, args, opts)); };
    assert.equal(schedulePruneContextState(Date.now(), { spawnFn }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].windowsHide, true);
    assert.equal(calls[0].detached, true);
    assert.ok(olds.flat().every((f) => existsSync(f)), 'nothing is swept before the child runs');
    await new Promise((resolve) => { const t = setTimeout(resolve, 30000); child.once('exit', () => { clearTimeout(t); resolve(); }); });
    for (const f of olds.flat()) assert.ok(!existsSync(f), `${f} should be swept`);
    for (const f of keeps) assert.ok(existsSync(f), `${f} is fresh and stays`);
  } finally { fx.cleanup(); }
});

test('the child script expires state/step-budget files of every kind (it had no sweep before), prints nothing and creates no directory', () => {
  const fx = makeFixture();
  try {
    const dir = sdir(fx, 'step-budget');
    mkdirSync(dir, { recursive: true });
    const oldFiles = ['a.cnt', 'a.cmp', 'a.stop'].map((n) => join(dir, n));
    for (const f of oldFiles) expireFile(f, '.');
    const keep = join(dir, 'live.cnt');
    writeFileSync(keep, '.');
    const script = join(PLUGIN_ROOT, 'hooks', 'lib', 'subagent-context-prune-run.mjs');
    const out = execFileSync(process.execPath, [script], { env: childEnv(), windowsHide: true, encoding: 'utf8' });
    assert.equal(out, '');
    for (const f of oldFiles) assert.ok(!existsSync(f));
    assert.ok(existsSync(keep));
    // a state root that does not exist stays that way: the sweep reads paths, it never creates one
    const ghost = join(fx.dir, 'no-such-root');
    const out2 = execFileSync(process.execPath, [script], { env: childEnv({ AGENT_COMPANION_STATE_DIR: ghost }), windowsHide: true, encoding: 'utf8' });
    assert.equal(out2, '');
    assert.ok(!existsSync(ghost));
  } finally { fx.cleanup(); }
});

test('pruneStepState removes only files past the TTL', () => {
  const fx = makeFixture();
  try {
    const dir = sdir(fx, 'step-budget');
    const [a] = seedExpired(fx, 'step-budget', 1, 'exp');
    const keep = join(dir, 'fresh.cnt');
    writeFileSync(keep, '.');
    pruneStepState();
    assert.ok(!existsSync(a));
    assert.ok(existsSync(keep));
    pruneStepState(Date.now() + STATE_TTL_MS + 60000); // a clock past the TTL expires the fresh one too
    assert.ok(!existsSync(keep));
  } finally { fx.cleanup(); }
});

// ---- the read rule ------------------------------------------------------------------------------------------------------------------

test('state-ttl: an expired file reads as absent', () => {
  const fx = makeFixture();
  try {
    const dir = sdir(fx, 'long-runs');
    mkdirSync(dir, { recursive: true });
    const f = join(dir, 'x.cnt');
    writeFileSync(f, '.....');
    assert.equal(freshSize(f), 5);
    assert.equal(freshExists(f), true);
    assert.equal(readFreshText(f), '.....');
    utimesSync(f, OLD, OLD);
    assert.equal(freshSize(f), 0);
    assert.equal(freshExists(f), false);
    assert.throws(() => readFreshText(f), (e) => e.code === 'ENOENT');
    assert.equal(freshSize(join(dir, 'missing.cnt')), 0);
    assert.equal(stepsSoFar('x'), 0);
    dropIfExpired(f);
    assert.ok(!existsSync(f), 'dropIfExpired removes it');
    writeFileSync(f, '.');
    dropIfExpired(f);
    assert.ok(existsSync(f), 'and leaves a fresh one');
    sweepDir(join(fx.dir, 'nope')); // a missing directory is not an error
  } finally { fx.cleanup(); }
});

test('an expired counter starts again at 1 (the step budget and the long-run marker)', () => {
  const fx = makeFixture();
  try {
    for (const d of ['step-budget', 'long-runs']) {
      mkdirSync(sdir(fx, d), { recursive: true });
      expireFile(join(sdir(fx, d), `${AGENT}.cnt`), '.'.repeat(99));
    }
    assert.equal(stepCount(AGENT), 1);
    assert.equal(stateDir(), join(fx.stateDir, 'state'));
    assert.equal(stepsSoFar(AGENT), 0);
  } finally { fx.cleanup(); }
});

// ---- verdicts: expired files on disk change nothing ----------------------------------------------------------------------------

// Run one first call twice, in two fresh fixtures: on a clean state directory, and on one that also holds expired files (many, in every
// swept directory, plus whatever `pollute(fx)` leaves for this very agent). Returns both runs, masked.
function cleanVsExpired(env, pollute, brief = BRIEF) {
  const out = [];
  for (const polluted of [false, true]) {
    const fx = makeFixture();
    try {
      const lead = layout(fx, brief);
      freshStamp(fx); // the sweep child is not what is under test here: the files stay on disk
      if (polluted) { for (const d of SWEPT) seedExpired(fx, d, 60); pollute(fx); }
      const res = spawnSync(process.execPath, [hookScript], {
        windowsHide: true, input: JSON.stringify(pre(lead)), encoding: 'utf8', cwd: fx.dir, timeout: 30000, env: childEnv({ ...OFF_CTX, ...env }),
      });
      out.push({ status: res.status, stdout: mask(fx, res.stdout), cnt: existsSync(join(sdir(fx, 'long-runs'), `${AGENT}.cnt`)) ? readFileSync(join(sdir(fx, 'long-runs'), `${AGENT}.cnt`), 'utf8').length : 0 });
    } finally { fx.cleanup(); }
  }
  return out;
}

test('verdict: an expired long-run counter does not push a new call to the 150-call marker', () => {
  const [clean, dirty] = cleanVsExpired({ CLAUDE_PLUGIN_OPTION_STEP_BUDGET: 'false' }, (fx) => expireFile(join(sdir(fx, 'long-runs'), `${AGENT}.cnt`), '.'.repeat(149)), 'TYPE: bounded-feature\nbuild it');
  assert.equal(clean.cnt, 1);
  assert.equal(dirty.cnt, 1, 'the expired counter was not counted on');
  assert.deepEqual(dirty, clean);
  assert.doesNotMatch(dirty.stdout, /progress marker/);
});

test('verdict: an expired step counter and an expired stop marker neither warn nor deny', () => {
  const env = { CLAUDE_PLUGIN_OPTION_STEP_BUDGET_DENY: 'true', CLAUDE_PLUGIN_OPTION_STEP_BUDGET_COMPACTION_STOP: '1' };
  const [clean, dirty] = cleanVsExpired(env, (fx) => {
    expireFile(join(sdir(fx, 'step-budget'), `${AGENT}.cnt`), '.'.repeat(500)); // far past any stop
    expireFile(join(sdir(fx, 'step-budget'), `${AGENT}.stop`), '');
    expireFile(join(sdir(fx, 'step-budget'), `${AGENT}.cmp`), '.'.repeat(5));
  }, 'TYPE: bounded-feature\nbuild it');
  assert.doesNotMatch(clean.stdout, /deny/);
  assert.deepEqual(dirty, clean);
});

test('verdict: an expired allowance record does not hide the allowance note', () => {
  const [clean, dirty] = cleanVsExpired({}, (fx) => expireFile(join(sdir(fx, 'allowance'), `${AGENT}.json`), JSON.stringify({ agent_id: AGENT, pct: 7, transcript: 'x', at: '2000-01-01T00:00:00.000Z' })));
  assert.match(clean.stdout, /3%/, 'the clean run gets the note for the brief\'s own 3%');
  assert.deepEqual(dirty, clean);
});

test('verdict: many expired files in every swept directory change nothing', () => {
  const [clean, dirty] = cleanVsExpired({}, () => {});
  assert.match(clean.stdout, /3%/);
  assert.deepEqual(dirty, clean);
});

test('the hook asks for the sweep on every subagent call and never runs one itself', () => {
  const src = readFileSync(join(PLUGIN_ROOT, 'hooks', 'subagent-context.mjs'), 'utf8');
  assert.match(src, /^\s*schedulePruneContextState\(\);/m, 'unconditional: the stamp decides');
  for (const lib of ['long-run', 'plan-allowance', 'step-budget']) {
    const s = readFileSync(join(PLUGIN_ROOT, 'hooks', 'lib', `${lib}.mjs`), 'utf8');
    assert.doesNotMatch(s.replace(/export function prune\w+State/, ''), /\bprune(LongRun|Allowance|Step)State\(/, `${lib}: no call to its own sweep`);
  }
  const child = readFileSync(join(PLUGIN_ROOT, 'hooks', 'lib', 'subagent-context-prune-run.mjs'), 'utf8');
  for (const fn of ['pruneContextFiles', 'pruneLongRunState', 'pruneAllowanceState', 'pruneStepState']) assert.match(child, new RegExp(fn));
});

