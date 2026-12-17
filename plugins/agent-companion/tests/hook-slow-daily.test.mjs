// The daily summary per handler (hooks/lib/hook-slow-daily.mjs) and the reading of the slow-run record (scripts/lib/hook-slow.mjs):
// correct counts, no double counting across rotation and renames, safe with two writers, bounded to 60 days, and a failure never
// stops anything. The rotation check in hooks/lib/context.mjs is tested through its public caller, appendHookTimingRows().
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync, renameSync, utimesSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { childEnv, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import {
  foldHookTimingDaily, dailyRows, readDaily, fileKey, isFolded, DAILY_FILE, DAILY_LOCK, PARKED_PREFIX, KEEP_DAYS,
} from '../hooks/lib/hook-slow-daily.mjs';
import { classifyProbe, slowCauses, slowCausesLine, readSlowRows } from '../scripts/lib/hook-slow.mjs';
import { renderText } from '../scripts/lib/hook-timing.mjs';
import { appendHookTimingRows, HOOK_TIMING_MAX_BYTES } from '../hooks/lib/context.mjs';

const root = mkdtempSync(join(realTmpdir(), `ac-daily-${process.pid}-`));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
let seq = 0;
const newDir = () => { const d = join(root, `d${seq++}`); mkdirSync(d, { recursive: true }); return d; };

const NOW = Date.parse('2026-12-14T12:00:00Z');
let callNo = 0;
// One timing row as the plugin writes it (only the fields the summary reads, plus a unique call id).
const hrow = (day, handler, { wall = 40, outcome = 'ok', version = '0.36.21', hook, time = '10:00:00.000' } = {}) => ({
  v: 1, hook_version: version, at: `${day}T${time}Z`, hook: hook || handler, event: 'PreToolUse', call: `c${callNo++}`, session_id: 'real-1',
  cpu_ms: 1, wall_ms: wall, t0: 0, t1: 0, handler, via: 'dispatch', out: false, outcome, chars: 0,
});
const drow = (day, { wall = 80, version = '0.36.21' } = {}) => ({
  v: 1, hook_version: version, at: `${day}T10:00:01.000Z`, hook: 'dispatch', event: 'PreToolUse', call: `c${callNo++}`, session_id: 'real-1', group: null, handlers: 3, cpu_ms: 5, wall_ms: wall, via: 'dispatch',
});
const writeRows = (file, rows) => writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
const find = (dir, day, handler, version = '0.36.21') => dailyRows(dir).find((r) => r.day === day && r.handler === handler && r.version === version);
const total = (dir) => dailyRows(dir).reduce((n, r) => n + r.runs, 0);

test('counts runs, runs over 2 s, time-outs and the slowest time per day, version and handler', () => {
  const dir = newDir();
  writeRows(join(dir, 'hook-timing.1.jsonl'), [
    hrow('2026-12-13', 'a.guard', { wall: 30 }), hrow('2026-12-13', 'a.guard', { wall: 2500 }), hrow('2026-12-13', 'a.guard', { wall: 10000, outcome: 'timeout' }),
    hrow('2026-12-13', 'b.log', { wall: 5 }), hrow('2026-12-14', 'a.guard', { wall: 20 }),
    hrow('2026-12-13', 'a.guard', { wall: 25, version: '0.36.20' }),
    drow('2026-12-13', { wall: 3000 }), drow('2026-12-13', { wall: 60 }),
    { ...hrow('2026-12-13', 'dispatch-aborted', { wall: 0, outcome: 'aborted' }), hook: 'dispatch-aborted' },
    { v: 1, at: '2026-12-13T10:00:00Z', hook: 'cutoff-notice', handler: 'cutoff-notice', outcome: 'queued', wall_ms: 0 },
  ]);
  const r = foldHookTimingDaily(dir, { now: NOW });
  assert.equal(r.folded, 1);
  assert.deepEqual(find(dir, '2026-12-13', 'a.guard'), { day: '2026-12-13', version: '0.36.21', handler: 'a.guard', runs: 3, over: 2, timeouts: 1, slowest_ms: 10000 });
  assert.equal(find(dir, '2026-12-13', 'b.log').runs, 1);
  assert.equal(find(dir, '2026-12-14', 'a.guard').runs, 1);
  assert.equal(find(dir, '2026-12-13', 'a.guard', '0.36.20').runs, 1, 'a second version is its own row');
  const d = find(dir, '2026-12-13', '(dispatch)');
  assert.deepEqual([d.runs, d.over, d.timeouts, d.slowest_ms], [3, 1, 1, 3000], 'dispatcher rows and aborted dispatchers share one name');
  assert.equal(find(dir, '2026-12-13', 'cutoff-notice'), undefined, 'a notice is not a run');
});

test('a file is counted once: a second run, and the same file renamed up the generations, add nothing', () => {
  const dir = newDir();
  writeRows(join(dir, 'hook-timing.1.jsonl'), [hrow('2026-12-13', 'a', {}), hrow('2026-12-13', 'a', {}), hrow('2026-12-13', 'b', {})]);
  foldHookTimingDaily(dir, { now: NOW });
  assert.equal(total(dir), 3);
  foldHookTimingDaily(dir, { now: NOW });
  assert.equal(total(dir), 3, 'same file again');
  renameSync(join(dir, 'hook-timing.1.jsonl'), join(dir, 'hook-timing.2.jsonl'));
  writeRows(join(dir, 'hook-timing.1.jsonl'), [hrow('2026-12-13', 'a', {}), hrow('2026-12-14', 'c', {})]);
  const r = foldHookTimingDaily(dir, { now: NOW });
  assert.equal(r.folded, 1, 'only the new file');
  assert.equal(total(dir), 5);
  for (let n = 5; n > 1; n--) { try { renameSync(join(dir, `hook-timing.${n - 1}.jsonl`), join(dir, `hook-timing.${n}.jsonl`)); } catch { /* none */ } }
  foldHookTimingDaily(dir, { now: NOW });
  assert.equal(total(dir), 5, 'both shifted up again');
});

test('days older than 60 are dropped, and the file stays small', () => {
  const dir = newDir();
  const old = new Date(NOW - (KEEP_DAYS + 1) * 86400000).toISOString().slice(0, 10);
  const edge = new Date(NOW - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
  writeRows(join(dir, 'hook-timing.1.jsonl'), [hrow(old, 'a', {}), hrow(edge, 'a', {}), hrow('2026-12-14', 'a', {})]);
  foldHookTimingDaily(dir, { now: NOW });
  assert.deepEqual(dailyRows(dir).map((r) => r.day), [edge, '2026-12-14']);
  // A later fold, 5 days on, drops the edge day from what is stored.
  writeRows(join(dir, 'hook-timing.2.jsonl'), [hrow('2026-12-15', 'a', {})]);
  foldHookTimingDaily(dir, { now: NOW + 5 * 86400000 });
  assert.equal(dailyRows(dir).some((r) => r.day === edge), false);
  assert.ok(readDaily(dir).folded.length <= 16, 'the list of counted files is bounded');
});

test('a lock that is held means nothing is counted and nothing is written; a stale lock is taken over', () => {
  const dir = newDir();
  writeRows(join(dir, 'hook-timing.1.jsonl'), [hrow('2026-12-13', 'a', {})]);
  writeFileSync(join(dir, DAILY_LOCK), 'other 1');
  assert.deepEqual(foldHookTimingDaily(dir, { now: NOW }), { folded: 0, rows: 0, skipped: 'locked' });
  assert.equal(existsSync(join(dir, DAILY_FILE)), false);
  assert.equal(existsSync(join(dir, DAILY_LOCK)), true, 'the holder\'s lock is left alone');
  const old = new Date(Date.now() - 120000);
  utimesSync(join(dir, DAILY_LOCK), old, old);
  assert.equal(foldHookTimingDaily(dir, { now: NOW }).folded, 1);
  assert.equal(existsSync(join(dir, DAILY_LOCK)), false, 'released');
  assert.equal(total(dir), 1);
});

test('two processes folding at once count every row exactly once', async () => {
  const dir = newDir();
  const rows = [];
  for (let i = 0; i < 400; i++) rows.push(hrow('2026-12-13', i % 2 ? 'a' : 'b', { time: `10:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}` }));
  writeRows(join(dir, 'hook-timing.1.jsonl'), rows);
  writeRows(join(dir, 'hook-timing.2.jsonl'), rows.map((r) => ({ ...r, call: `${r.call}-old`, at: r.at.replace('2026-12-13', '2026-12-12') })));
  const script = join(root, 'fold-child.mjs');
  writeFileSync(script, `import { foldHookTimingDaily } from ${JSON.stringify(pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'lib', 'hook-slow-daily.mjs')).href)};\nconst r = foldHookTimingDaily(process.argv[2], { now: ${NOW} });\nprocess.stdout.write(JSON.stringify(r));\n`);
  const runChild = () => new Promise((resolve) => {
    const c = spawn(process.execPath, [script, dir], { windowsHide: true, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.resume();
    c.on('close', () => resolve(out));
  });
  const outs = await Promise.all([runChild(), runChild(), runChild()]);
  const parsed = outs.map((o) => JSON.parse(o));
  assert.ok(parsed.some((p) => p.folded === 2), `one of them counted both files: ${outs.join(' ')}`);
  assert.equal(total(dir), 800, 'every row counted, none twice');
  assert.equal(existsSync(join(dir, DAILY_LOCK)), false);
  foldHookTimingDaily(dir, { now: NOW });
  assert.equal(total(dir), 800, 'and a later run adds nothing');
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'no temp file left behind');
});

test('a summary that cannot be read, a folder that is missing, or a target that cannot be replaced: nothing throws, nothing is lost', () => {
  const dir = newDir();
  writeFileSync(join(dir, DAILY_FILE), '{ not json');
  writeRows(join(dir, 'hook-timing.1.jsonl'), [hrow('2026-12-13', 'a', {})]);
  assert.equal(foldHookTimingDaily(dir, { now: NOW }).folded, 1, 'an unreadable summary starts empty');
  assert.equal(total(dir), 1);
  assert.doesNotThrow(() => foldHookTimingDaily(join(root, 'no-such-folder'), { now: NOW }));
  assert.doesNotThrow(() => dailyRows(join(root, 'no-such-folder')));
  const dir2 = newDir();
  mkdirSync(join(dir2, DAILY_FILE)); // the target is a folder: it cannot be read, so nothing is folded over it
  writeFileSync(join(dir2, `${PARKED_PREFIX}1.jsonl`), JSON.stringify(hrow('2026-12-13', 'a', {})) + '\n');
  const r = foldHookTimingDaily(dir2, { now: NOW });
  assert.equal(r.skipped, 'unreadable');
  assert.equal(existsSync(join(dir2, `${PARKED_PREFIX}1.jsonl`)), true, 'a parked file is kept when the summary could not be written');
  assert.equal(existsSync(join(dir2, DAILY_LOCK)), false, 'the lock is released');
});

// ---- rotation ------------------------------------------------------------------------------------------------------------------

function withState(dir, fn) {
  const saved = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = dir;
  try { return fn(join(dir, 'telemetry')); } finally { if (saved === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = saved; }
}
// Generations 1 to 5 hold one row each (distinct first lines); the live file is full.
function fullState(name) {
  const dir = join(root, name);
  const tel = join(dir, 'telemetry');
  mkdirSync(tel, { recursive: true });
  for (let n = 1; n <= 5; n++) writeRows(join(tel, `hook-timing.${n}.jsonl`), [hrow('2026-12-1' + n, `gen${n}`, {})]);
  writeFileSync(join(tel, 'hook-timing.jsonl'), JSON.stringify({ ...hrow('2026-12-14', 'live', {}), pad: 'x'.repeat(HOOK_TIMING_MAX_BYTES) }) + '\n');
  return { dir, tel };
}
const rotationRow = () => [{ at: '2026-12-14T11:00:00.000Z', hook: 'dispatch', event: 'PreToolUse', session_id: 'real-1', cpu_ms: 1, wall_ms: 5, via: 'dispatch' }];

test('a rotation that would drop an uncounted file parks it instead; counting then finds every row once', () => {
  const { dir, tel } = fullState('rot-uncounted');
  const key5 = fileKey(join(tel, 'hook-timing.5.jsonl'));
  withState(dir, () => appendHookTimingRows(rotationRow()));
  const parked = join(tel, `${PARKED_PREFIX}1.jsonl`);
  assert.equal(existsSync(parked), true, 'the oldest file was kept');
  assert.equal(fileKey(parked), key5, 'it is the file that was oldest');
  assert.notEqual(fileKey(join(tel, 'hook-timing.5.jsonl')), key5, 'and the shift went on as before');
  const r = foldHookTimingDaily(tel, { now: NOW });
  assert.equal(r.folded, 6, 'the four shifted files, the old live file (now .1) and the parked file');
  assert.equal(existsSync(parked), false, 'the parked file is removed once counted');
  const handlers = dailyRows(tel).map((x) => x.handler).sort();
  assert.deepEqual(handlers, ['gen1', 'gen2', 'gen3', 'gen4', 'gen5', 'live'], 'all five original files and the full live file counted, none lost');
  assert.equal(total(tel), 6);
});

test('a rotation that would drop a counted file overwrites it as before and parks nothing', () => {
  const { dir, tel } = fullState('rot-counted');
  foldHookTimingDaily(tel, { now: NOW });
  assert.equal(isFolded(tel, join(tel, 'hook-timing.5.jsonl')), true);
  withState(dir, () => appendHookTimingRows(rotationRow()));
  assert.deepEqual(readdirSync(tel).filter((n) => n.startsWith(PARKED_PREFIX)), []);
  assert.equal(total(tel), 5, 'the summary kept the dropped file\'s rows');
  const live = readFileSync(join(tel, 'hook-timing.jsonl'), 'utf8');
  assert.equal(live.trim().split('\n').length, 1, 'a fresh live file with the new row');
});

test('at most three files are parked: without a count, the fourth rotation drops the oldest as before', () => {
  const { dir, tel } = fullState('rot-three');
  for (let round = 1; round <= 4; round++) {
    withState(dir, () => appendHookTimingRows(rotationRow()));
    writeFileSync(join(tel, 'hook-timing.jsonl'), JSON.stringify({ ...hrow('2026-12-14', `live${round}`, { time: `10:00:0${round}.000` }), pad: 'x'.repeat(HOOK_TIMING_MAX_BYTES) }) + '\n');
  }
  assert.deepEqual(readdirSync(tel).filter((n) => n.startsWith(PARKED_PREFIX)).sort(), [1, 2, 3].map((n) => `${PARKED_PREFIX}${n}.jsonl`));
});

test('a rotation never blocks on an unreadable summary or a parked name already taken', () => {
  const { dir, tel } = fullState('rot-bad');
  writeFileSync(join(tel, DAILY_FILE), 'garbage');
  withState(dir, () => assert.doesNotThrow(() => appendHookTimingRows(rotationRow())));
  assert.equal(existsSync(join(tel, `${PARKED_PREFIX}1.jsonl`)), true, 'an unreadable summary counts as "not counted yet"');
});

// ---- the slow-run record: reading and the status line --------------------------------------------------------------------------

test('probe rows are told apart: slow file read, late timer, both, neither', () => {
  assert.equal(classifyProbe({ timer_late_ms: 3, file_ms: 400 }), 'files');
  assert.equal(classifyProbe({ timer_late_ms: 900, file_ms: 0.4 }), 'cpu-memory');
  assert.equal(classifyProbe({ timer_late_ms: 900, file_ms: 400 }), 'unclear');
  assert.equal(classifyProbe({ timer_late_ms: 3, file_ms: 0.4 }), 'unclear');
  assert.equal(classifyProbe({}), 'unclear');
  assert.equal(classifyProbe(null), 'unclear');
});

test('slow runs are counted once each by run id, and the line says what they look like', () => {
  const at = '2026-12-14T10:00:00.000Z';
  const rows = [
    { at, kind: 'probe', id: 'r1', timer_late_ms: 2, file_ms: 300 }, { at, kind: 'end', id: 'r1', cutoff: [] },
    { at, kind: 'probe', id: 'r2', timer_late_ms: 700, file_ms: 0.3 }, { at, kind: 'cutoff', id: 'r2', running: ['x'] }, { at, kind: 'end', id: 'r2', cutoff: ['x'] },
    { at, kind: 'probe', id: 'r3', timer_late_ms: 1, file_ms: 0.2 },
    { at, kind: 'end', id: 'r4', cutoff: [] }, // the main thread was blocked: no probe
    { at, kind: 'probe', id: 'r5', timer_late_ms: 800, file_ms: 900 },
    { at, kind: 'weird' }, null, { at },
  ];
  const c = slowCauses(rows);
  assert.deepEqual(c, { slow: 5, files: 1, cpuMemory: 1, unclear: 3, cutOff: 1 });
  assert.equal(slowCausesLine(c), 'Slow runs (over 2 s or cut off): 5; look like waiting on files 1, waiting for processor or memory 1, unclear 3; 1 with a handler cut off');
  assert.match(slowCausesLine(slowCauses([])), /none recorded/);
});

test('the status report carries the line, with and without timing rows', () => {
  const c = { slow: 2, files: 1, cpuMemory: 0, unclear: 1, cutOff: 0 };
  assert.match(renderText({ totals: { processes: 0 }, dispatch: null, slowCauses: c }, 'last 1 day'), /Slow runs \(over 2 s or cut off\): 2; look like waiting on files 1, waiting for processor or memory 0, unclear 1$/m);
  const none = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook-timing.mjs'), '--days', '1'], { windowsHide: true, encoding: 'utf8', env: childEnv({ AGENT_COMPANION_STATE_DIR: join(root, 'cli-state') }), timeout: 60000 });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /Slow runs \(over 2 s or cut off\): none recorded/);
});

test('the status command reads the slow-run record of its window and brings the daily summary up to date', () => {
  const state = join(root, 'cli-state2');
  const tel = join(state, 'telemetry');
  mkdirSync(tel, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(tel, 'slow-hook.jsonl'), [
    { at: now, kind: 'probe', id: 'a', timer_late_ms: 1, file_ms: 250 }, { at: now, kind: 'end', id: 'a', cutoff: [] },
    { at: '2020-01-01T00:00:00.000Z', kind: 'probe', id: 'old', timer_late_ms: 900, file_ms: 1 },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.equal(readSlowRows(tel, { sinceMs: Date.now() - 86400000 }).length, 2, 'the window cuts by time');
  const day = now.slice(0, 10);
  writeRows(join(tel, 'hook-timing.1.jsonl'), [hrow(day, 'a.guard', { wall: 30 })]);
  const r = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook-timing.mjs'), '--days', '1'], { windowsHide: true, encoding: 'utf8', env: childEnv({ AGENT_COMPANION_STATE_DIR: state }), timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Slow runs \(over 2 s or cut off\): 1; look like waiting on files 1, waiting for processor or memory 0, unclear 0/);
  assert.equal(find(tel, day, 'a.guard').runs, 1, 'the summary was brought up to date by the status command');
});

test('the release watch tick counts the rotated files', async () => {
  const state = join(root, 'tick-state');
  const tel = join(state, 'telemetry');
  mkdirSync(tel, { recursive: true });
  writeRows(join(tel, 'hook-timing.2.jsonl'), [hrow('2026-12-13', 'a.guard', {})]);
  const W = await import('../scripts/release-watch.mjs');
  const saved = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try { W.tick({ at: Date.now(), installed: {} }); } finally { if (saved === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = saved; }
  assert.equal(find(tel, '2026-12-13', 'a.guard').runs, 1);
});

test('a summary that exists but cannot be read is not folded over: the rows stay, the fold says why', () => {
  const dir = mkdtempSync(join(realTmpdir(), 'hsd-unread-'));
  try {
    mkdirSync(join(dir, DAILY_FILE)); // exists, cannot be read as a file
    const r = foldHookTimingDaily(dir, { files: [] });
    assert.equal(r.skipped, 'unreadable');
    assert.equal(readDaily(dir).unreadable, true);
    assert.equal(statSync(join(dir, DAILY_FILE)).isDirectory(), true, 'nothing was written over it');
    rmSync(join(dir, DAILY_FILE), { recursive: true });
    assert.equal(readDaily(dir).unreadable, undefined, 'an absent summary is simply empty');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
