// win-proc.mjs and its wiring (leg A of 0.36.4): the native process sampler for the resource queue.
// Everything runs on fakes: no real helper is compiled or started here (the real one is measured by
// `node scripts/lib/win-proc.mjs --selftest`). The fakes record every spawn so the windowsHide check is real.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn as spawnChild } from 'node:child_process';
import {
  AC_PROC_SOURCE, parseRows, toProcessTable, ensureHelper, helperPath, resetHelperState, sharedSnapshot, startHelper, snapOnce, sourceHash, jobPidsOnce, makeJobMeter, setHelperClock, nativeFallbackReason,
} from '../scripts/lib/win-proc.mjs';
import { parseWinJson } from '../scripts/lib/reaper.mjs';
import { processTable, listeningPorts, nativeSamplerOn } from '../scripts/lib/resource-rules.mjs';
import { defaultReapTable } from '../scripts/ci-budget.mjs';
import { runUnderQueue } from '../scripts/resource-queue.mjs';

const WIN = process.platform === 'win32';
const dirs = [];
const tmp = (p) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
test.after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* a just-stopped helper exe may still be held for a moment: the temp dir is left for the OS */ } } });

/** A fake Windows dir holding csc.exe, and an env that points the helper cache at a private state dir. */
function winEnv() {
  const win = tmp('wp-win-');
  const csc = join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  mkdirSync(csc, { recursive: true });
  writeFileSync(join(csc, 'csc.exe'), '');
  const state = tmp('wp-state-');
  return { env: { ...process.env, WINDIR: win, AGENT_COMPANION_STATE_DIR: state }, state };
}
/** A fake csc: records the call and writes the /out: file like a successful compile. */
function fakeCsc(calls, { fail = false } = {}) {
  return (file, args, opts) => {
    calls.push({ file, args, opts });
    if (fail) return { status: 1, stdout: '', stderr: 'error CS0001' };
    const out = args.find((a) => a.startsWith('/out:')).slice(5);
    writeFileSync(out, 'MZ');
    return { status: 0, stdout: '', stderr: '' };
  };
}

// ---------------------------------------------------------------- row mapping

test('a helper snap line maps to the same rows as the CIM fixture, field for field', () => {
  const cim = JSON.stringify([
    { p: 5, pp: 1, n: 'worker.exe', e: 'C:\\fake\\worker.exe', c: 'worker.exe --serve', w: 52428800, k: 25_000_000, s: '20261121100000.000000+000', io: 123456 },
    { p: 6, pp: 5, n: 'child.exe', e: '', c: '', w: 1048576, k: 10_000, s: '20261121100005.500000+000', io: 0 },
  ]);
  const want = parseWinJson(cim);
  const native = JSON.stringify([
    { p: 5, pp: 1, n: 'worker.exe', e: 'C:\\fake\\worker.exe', c: 'worker.exe --serve', w: 52428800, k: 25_000_000, s: want[0].creationTime, io: 123456 },
    { p: 6, pp: 5, n: 'child.exe', e: '', c: '', w: 1048576, k: 10_000, s: want[1].creationTime, io: 0 },
  ]);
  assert.deepEqual(parseRows(native), want);
  assert.deepEqual(toProcessTable(parseRows(native)), [
    { pid: 5, ppid: 1, name: 'worker.exe', cmd: 'worker.exe --serve', cpuMs: 2500, startedAt: want[0].creationTime },
    { pid: 6, ppid: 5, name: 'child.exe', cmd: '', cpuMs: 1, startedAt: want[1].creationTime },
  ]);
  assert.throws(() => parseRows('{"not":"an array"}'));
});

// ---------------------------------------------------------------- one snapshot per tick

const fakeHelper = () => {
  const h = { snaps: 0, portCalls: 0, closed: false };
  const rows = () => [{ pid: 5, ppid: 1, name: 'a.exe', exe: 'C:\\a.exe', cmd: 'a', creationTime: 1, memMb: 1, cpuMs: 10, ioBytes: 3 }];
  h.snap = async () => { h.snaps += 1; return rows(); };
  h.ports = async () => { h.portCalls += 1; return [{ port: 3000, pid: 5 }]; };
  h.close = () => { h.closed = true; };
  return h;
};

test('sharedSnapshot: N consumers in one tick take one snapshot; a stale cache is null, never old data as new', async () => {
  const h = fakeHelper();
  let t = 1000;
  const s = sharedSnapshot(h, { ttlMs: 5000, now: () => t, ports: true });
  assert.equal(s.table(), null, 'nothing taken yet');
  await Promise.all([s.refresh(), s.refresh(), s.refresh()]); // three leases and the idle probe asking at once
  await s.refresh();
  assert.equal(h.snaps, 1);
  assert.equal(h.portCalls, 1);
  const readers = [s.table(), s.table(), s.reaperTable(), s.reaperTable()];
  assert.ok(readers.every(Boolean));
  assert.equal(s.table(), s.table(), 'the mapped table is built once per snapshot');
  assert.deepEqual(s.ports(), [{ port: 3000, pid: 5 }]);
  t += 6000;
  assert.equal(s.table(), null, 'stale: callers fall back');
  assert.equal(s.reaperTable(), null);
  await s.refresh();
  assert.equal(h.snaps, 2);
  assert.equal(s.snaps, 2);
});

test('the wrapper takes one snapshot per tick for the idle probe and the lease track(), through the shared table', async () => {
  const h = fakeHelper();
  const seen = []; // [what read it, the table it got]
  let ctx = null; let child = null; let ticks = 0;
  const lease = {
    id: 'fake', dir: '', trackable: true, bound: false, off: false, cleared: false, released: false,
    track() { ticks += 1; seen.push(['track', ctx.reapSeams.table()]); if (ticks >= 4) setImmediate(() => child.emit('exit', 0, null)); },
    release() { this.released = true; }, checkCleared: () => false, recordActivity() {},
  };
  const io = {
    env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, err: () => {}, platform: 'win32', rules: { rules: [{ id: 'idle', sampleMs: 15 }] },
    startHelper: () => h, snapTtlMs: 15, probeMs: 15,
    acquire: async (c) => { ctx = c; return lease; },
    spawn: () => { const c = new EventEmitter(); c.pid = 5; c.kill = () => {}; child = c; setTimeout(() => c.emit('exit', 0, null), 5000); return c; },
    ledger: { reap: { policy: 'on', firstTickMs: 10, trackMs: 20 } },
    probe: (_pid, o) => { seen.push(['probe', o.table()]); return { at: Date.now(), active: false }; },
  };
  const code = await runUnderQueue({ request: { box: 1, resources: {}, ramMb: 0, limits: {}, monitored: true, reapTree: true, probe: {} }, label: 't', cmd: ['x'] }, io);
  assert.equal(code, 0);
  assert.equal(h.snaps, ticks, 'one native snapshot per tick, however many consumers read it');
  assert.ok(seen.some((x) => x[0] === 'probe') && seen.some((x) => x[0] === 'track'), 'both consumers ran');
  assert.ok(seen.every((x) => Array.isArray(x[1]) && x[1].length === 1), 'both read the shared rows, none fell back to PowerShell');
  assert.equal(h.closed, true, 'the helper is closed when the command ends');
});

// ---------------------------------------------------------------- fallback

test('a failing helper or compile sends processTable, listeningPorts and the reaper table back to the PowerShell / netstat paths', { skip: !WIN }, () => {
  const calls = [];
  const spawn = (file) => { calls.push(file); return { status: 1, stdout: '' }; };
  assert.equal(processTable({ native: () => null, spawn }), null);
  assert.deepEqual(calls, ['powershell.exe'], 'native null: the CIM path ran');
  calls.length = 0;
  assert.equal(processTable({ native: () => { throw new Error('boom'); }, spawn }), null);
  assert.deepEqual(calls, ['powershell.exe'], 'native threw: same');
  calls.length = 0;
  assert.equal(listeningPorts({ native: () => null, spawn }), null);
  assert.deepEqual(calls, ['netstat']);
  let fb = 0;
  assert.equal(defaultReapTable({ native: () => null, fallback: () => { fb += 1; return 'ps-rows'; }, on: () => true, platform: 'win32' }), 'ps-rows');
  assert.equal(fb, 1);
  // and when native works nothing spawns
  calls.length = 0;
  const t = processTable({ native: () => [{ pid: 1, ppid: 0, name: 'a', cmd: '', cpuMs: 5, creationTime: 9 }], spawn });
  assert.deepEqual(t, [{ pid: 1, ppid: 0, name: 'a', cmd: '', cpuMs: 5, startedAt: 9 }]);
  assert.deepEqual(calls, []);
});

test('ensureHelper: no csc, a failed compile or a crashing helper give null, and a failed compile is not retried', () => {
  resetHelperState();
  const none = ensureHelper({ env: { ...process.env, WINDIR: tmp('wp-nowin-'), AGENT_COMPANION_STATE_DIR: tmp('wp-st-') }, platform: 'win32', spawn: () => assert.fail('no csc: nothing to spawn') });
  assert.equal(none, null);
  const { env } = winEnv();
  const calls = [];
  assert.equal(ensureHelper({ env, platform: 'win32', spawn: fakeCsc(calls, { fail: true }) }), null);
  assert.equal(ensureHelper({ env, platform: 'win32', spawn: fakeCsc(calls) }), null, 'remembered for the process lifetime');
  assert.equal(calls.length, 1, 'csc ran once');
  assert.equal(ensureHelper({ env, platform: 'linux', spawn: () => assert.fail('not on linux') }), null);
  resetHelperState();
});

test('a helper that exits or answers non-JSON makes startHelper requests resolve null (callers fall back)', async () => {
  resetHelperState();
  const { env } = winEnv();
  const exe = helperPath(env);
  mkdirSync(join(exe, '..'), { recursive: true });
  writeFileSync(exe, 'MZ');
  const mk = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.kill = () => {}; child.pid = 1;
    return child;
  };
  let child = mk();
  const h = startHelper({ env, platform: 'win32', ensure: () => exe, spawn: () => child });
  child.stdin.on('data', () => child.stdout.write('this is not json\n'));
  assert.equal(await h.snap(), null);
  child.emit('exit', 1, null);
  assert.equal(await h.snap(), null, 'dead helper: null at once');
  h.close();
  const shared = sharedSnapshot(h);
  assert.equal(await shared.refresh(), false);
  assert.equal(shared.table(), null);
  assert.equal(startHelper({ ensure: () => null }), null, 'no helper file: null');
  resetHelperState();
});

// ---------------------------------------------------------------- kill switch

test('cpu.nativeSampler false: the rules file turns it off, no helper is started, and the old paths are used', async () => {
  const dir = tmp('wp-rules-');
  const f = join(dir, 'rules.json');
  writeFileSync(f, JSON.stringify({ cpu: { nativeSampler: false } }));
  assert.equal(nativeSamplerOn({ ...process.env, AC_RESOURCE_RULES: f }), false);
  const g = join(dir, 'empty.json');
  writeFileSync(g, '{}');
  assert.equal(nativeSamplerOn({ ...process.env, AC_RESOURCE_RULES: g }), true, 'on by default (the shipped file says true)');
  if (WIN) {
    const env = { ...process.env, AC_RESOURCE_RULES: f };
    const calls = [];
    processTable({ env, native: () => assert.fail('switch off: native not tried'), spawn: (file) => { calls.push(file); return { status: 1 }; } });
    assert.deepEqual(calls, ['powershell.exe']);
  }
  assert.equal(defaultReapTable({ native: () => assert.fail('off'), fallback: () => 'ps', on: () => false, platform: 'win32' }), 'ps');
  // the wrapper: the helper is never started, and the reaper seam is left to its default
  let started = 0; let ctx = null; let child = null;
  const lease = { id: 'fake', dir: '', trackable: true, bound: false, off: false, released: false, track() { setImmediate(() => child.emit('exit', 0, null)); }, release() {}, checkCleared: () => false, recordActivity() {} };
  const io = {
    env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, err: () => {}, platform: 'win32', rules: { cpu: { nativeSampler: false }, rules: [] },
    startHelper: () => { started += 1; return fakeHelper(); },
    acquire: async (c) => { ctx = c; return lease; },
    spawn: () => { const c = new EventEmitter(); c.pid = 5; c.kill = () => {}; child = c; return c; },
    ledger: { reap: { policy: 'on', firstTickMs: 10, trackMs: 20 }, reapSeams: { table: () => [] } },
  };
  assert.equal(await runUnderQueue({ request: { box: 1, resources: {}, ramMb: 0, limits: {}, monitored: false, reapTree: true }, label: 't', cmd: ['x'] }, io), 0);
  assert.equal(started, 0);
  assert.equal(typeof ctx.reapSeams.table, 'function');
});

// ---------------------------------------------------------------- compile lock, hash, windowsHide

test('ensureHelper compiles once: a held lock gives null (fallback) without a second compile; a source change recompiles; every spawn hides its window', () => {
  resetHelperState();
  const { env, state } = winEnv();
  const calls = [];
  const spawn = fakeCsc(calls);
  const exe = ensureHelper({ env, platform: 'win32', spawn });
  assert.equal(exe, helperPath(env));
  assert.ok(existsSync(exe));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.windowsHide, true, 'csc runs hidden');
  assert.ok(calls[0].args.includes('/target:exe') && !calls[0].args.some((a) => /^\/(r|reference):/i.test(a) && /Add-Type/.test(a)));
  assert.equal(ensureHelper({ env, platform: 'win32', spawn }), exe, 'cached: found, not recompiled');
  assert.equal(calls.length, 1);
  assert.ok(readdirSync(join(state, 'cache')).every((n) => !/\.(lock|tmp\.exe|cs)$/.test(n)), 'no lock, temp or source file left behind');
  // a competing wrapper holds the lock: the loser falls back for this call and does not compile
  const src2 = `${AC_PROC_SOURCE}\n// changed`;
  const exe2 = helperPath(env, src2);
  assert.notEqual(exe2, exe, 'the hash is in the file name');
  assert.equal(sourceHash(src2).length, 12);
  writeFileSync(`${exe2}.lock`, String(process.pid));
  assert.equal(ensureHelper({ env, platform: 'win32', spawn, src: src2 }), null);
  assert.equal(calls.length, 1, 'the lock holder compiles, the loser does not');
  rmSync(`${exe2}.lock`);
  assert.equal(ensureHelper({ env, platform: 'win32', spawn, src: src2 }), exe2, 'a source change recompiles');
  assert.equal(calls.length, 2);
  resetHelperState();
});

test('the serve child and the one-shot snap are spawned with windowsHide: true', () => {
  resetHelperState();
  const { env } = winEnv();
  const exe = helperPath(env);
  mkdirSync(join(exe, '..'), { recursive: true });
  writeFileSync(exe, 'MZ');
  const spawns = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.kill = () => {}; child.pid = 2;
  const h = startHelper({ env, platform: 'win32', ensure: () => exe, spawn: (f, a, o) => { spawns.push({ f, a, o }); return child; } });
  assert.ok(h);
  assert.deepEqual(spawns[0].a, ['serve']);
  assert.equal(spawns[0].o.windowsHide, true);
  h.close();
  const one = [];
  const rows = snapOnce({
    env, platform: 'win32',
    spawn: (f, a, o) => { one.push({ f, a, o }); return { status: 0, stdout: JSON.stringify([{ p: 4, pp: 0, n: 'System', c: '', k: 0, s: 1 }]) }; },
  });
  assert.equal(rows[0].pid, 4);
  assert.equal(one[0].o.windowsHide, true);
  assert.deepEqual(one[0].a, ['snap']);
  resetHelperState();
});

// ---------------------------------------------------------------- jobpids (0.36.7): read the members of a named job

test('the helper source has the read-only jobpids verb: OpenJobObjectW with query access, handle closed, C# 5 only', () => {
  assert.match(AC_PROC_SOURCE, /OpenJobObjectW\(int access, bool inherit, string name\)/);
  assert.match(AC_PROC_SOURCE, /JOB_OBJECT_QUERY = 0x0004/);
  assert.match(AC_PROC_SOURCE, /a\[0\] == "jobpids" && a\.Length == 2/);
  assert.match(AC_PROC_SOURCE, /OpenJobObjectW\(JOB_OBJECT_QUERY, false, name\)[\s\S]*?finally \{ CloseHandle\(h\); \}/);
  assert.doesNotMatch(AC_PROC_SOURCE, /JOB_OBJECT_TERMINATE|TerminateJobObject/, 'no terminate access to a job');
  const pidsPath = /static string JobPidsByName[\s\S]*?\n    \}/.exec(AC_PROC_SOURCE)?.[0] ?? '';
  assert.ok(pidsPath.length > 0, 'found the by-name read path');
  assert.doesNotMatch(pidsPath, /SetInformationJobObject|JobRate/, 'the read-only jobpids path never writes to a job');
  assert.match(AC_PROC_SOURCE, /Handle\(string\.Join\(" ", args\)\)/, 'the one-shot path passes the verb argument');
  assert.doesNotMatch(AC_PROC_SOURCE, /\?\.|\$"/, 'C# 5: no ?. and no interpolated strings');
});

test('jobPidsOnce rejects a bad job name without spawning anything', () => {
  resetHelperState();
  const { env } = winEnv();
  const exe = helperPath(env);
  mkdirSync(join(exe, '..'), { recursive: true });
  writeFileSync(exe, 'MZ');
  let spawned = 0;
  const spawn = () => { spawned += 1; return { status: 0, stdout: '{}' }; };
  for (const bad of ['', 'two words', 'Local\\a b', 'x;rm', 'Global\\x', null, undefined, 'a'.repeat(200)]) {
    assert.equal(jobPidsOnce(bad, { env, platform: 'win32', spawn }), null, `rejects ${JSON.stringify(bad)}`);
  }
  assert.equal(spawned, 0);
  resetHelperState();
});

test('jobPidsOnce passes the name as an argument, hides the window, and parses ok, refused and unreadable replies', () => {
  resetHelperState();
  const { env } = winEnv();
  const exe = helperPath(env);
  mkdirSync(join(exe, '..'), { recursive: true });
  writeFileSync(exe, 'MZ');
  const calls = [];
  const reply = (obj) => (f, a, o) => { calls.push({ a, o }); return { status: 0, stdout: JSON.stringify(obj) }; };
  const ok = jobPidsOnce('Local\\ac-lease-abc', { env, platform: 'win32', spawn: reply({ ok: true, cpuMs: 12.5, total: 9, active: 2, pids: [10, 11] }) });
  assert.deepEqual(ok, { ok: true, cpuMs: 12.5, total: 9, active: 2, pids: [10, 11] });
  assert.deepEqual(calls[0].a, ['jobpids', 'Local\\ac-lease-abc']);
  assert.equal(calls[0].o.windowsHide, true);
  const gone = jobPidsOnce('Local\\ac-lease-abc', { env, platform: 'win32', spawn: reply({ ok: false, reason: 'OpenJobObject failed, Win32 error 2' }) });
  assert.deepEqual(gone, { ok: false, reason: 'OpenJobObject failed, Win32 error 2' });
  const nolist = jobPidsOnce('Local\\ac-lease-abc', { env, platform: 'win32', spawn: reply({ ok: true, cpuMs: 1, total: 1, active: 1, pids: null }) });
  assert.equal(nolist.ok, false, 'a job whose member list cannot be read is refused, not empty');
  assert.equal(jobPidsOnce('Local\\ac-lease-abc', { env, platform: 'win32', spawn: () => ({ status: 1, stdout: '' }) }), null, 'a failing helper: null');
  assert.equal(jobPidsOnce('Local\\ac-lease-abc', { env, platform: 'linux', spawn: reply({}) }), null, 'not Windows: null');
  resetHelperState();
});

test('a serve helper answers jobpids <name> through the line protocol; a bad name is refused before it is sent', async () => {
  resetHelperState();
  const { env } = winEnv();
  const exe = helperPath(env);
  mkdirSync(join(exe, '..'), { recursive: true });
  writeFileSync(exe, 'MZ');
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.kill = () => {}; child.pid = 3;
  const sent = [];
  child.stdin.on('data', (d) => { sent.push(String(d).trim()); child.stdout.write(`${JSON.stringify({ ok: true, cpuMs: 5, total: 3, active: 1, pids: [7] })}\n`); });
  const h = startHelper({ env, platform: 'win32', ensure: () => exe, spawn: () => child });
  assert.deepEqual(await h.jobPids('Local\\ac-lease-q1'), { ok: true, cpuMs: 5, total: 3, active: 1, pids: [7] });
  assert.equal(await h.jobPids('bad name'), null);
  assert.deepEqual(sent, ['jobpids Local\\ac-lease-q1']);
  h.close();
  resetHelperState();
});

test('live: a second helper lists the members of a job another helper made (Windows only)', { skip: !WIN }, async () => {
  resetHelperState();
  const env = { ...process.env, AGENT_COMPANION_STATE_DIR: tmp('wp-live-') }; // the real csc, a private cache
  const exe = ensureHelper({ env });
  if (!exe) { resetHelperState(); return; } // no csc here: the fallback is covered above
  const kid = spawnChild(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const owner = startHelper({ env });
  const name = `Local\\ac-test-jobpids-${process.pid}-${Date.now()}`;
  try {
    const made = await owner.jobCreate({ name, pid: kid.pid });
    assert.equal(made?.ok, true, JSON.stringify(made));
    const seen = jobPidsOnce(name, { env });
    assert.equal(seen?.ok, true, JSON.stringify(seen));
    assert.ok(seen.pids.includes(kid.pid), `members ${seen.pids} include the child ${kid.pid}`);
    const missing = jobPidsOnce(`Local\\ac-test-nosuch-${process.pid}`, { env });
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /OpenJobObject/);
  } finally { kid.kill(); owner.close(); resetHelperState(); }
});

test('live: keepMembers takes kill-on-close off the holder\'s own Node job once; the holder\'s child then outlives it (Windows only)', { skip: !WIN }, async () => {
  resetHelperState();
  const env = { ...process.env, AGENT_COMPANION_STATE_DIR: tmp('wp-keep-') };
  const exe = ensureHelper({ env });
  if (!exe) { resetHelperState(); return; } // no csc here: the fallback is covered above
  // the holder starts one non-detached child, which makes libuv's job (kill on close) with the holder in it
  const holder = spawnChild(process.execPath, ['-e', "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true }); console.log(c.pid); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const helper = startHelper({ env });
  let kidPid = 0;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  try {
    kidPid = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('the holder never reported its child')), 15_000);
      holder.stdout.on('data', (d) => { buf += d; const n = Number(buf.trim()); if (n > 0 && /\n/.test(buf)) { clearTimeout(timer); resolve(n); } });
      holder.on('exit', () => { clearTimeout(timer); reject(new Error('the holder ended early')); });
    });
    const first = await helper.keepMembers(holder.pid);
    assert.deepEqual(first, { ok: true, cleared: 1 });
    const second = await helper.keepMembers(holder.pid);
    assert.deepEqual(second, { ok: true, cleared: 0 }, 'nothing left to clear');
    const gone = new Promise((resolve) => holder.on('exit', resolve));
    holder.kill();
    await gone;
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(alive(kidPid), true, 'the holder\'s child outlives the holder');
    const none = await helper.keepMembers(2_000_000_000);
    assert.equal(none?.ok, false, 'no such process: a named reason, nothing cleared');
  } finally {
    try { holder.kill(); } catch { /* gone */ }
    if (kidPid > 0) { try { process.kill(kidPid); } catch { /* gone */ } }
    helper.close(); resetHelperState();
  }
});

test('the helper source clears only the kill-on-close bit, on a job with libuv\'s flags that holds the wrapper', () => {
  assert.match(AC_PROC_SOURCE, /a\[0\] == "keepmembers" && a\.Length == 2/);
  assert.match(AC_PROC_SOURCE, /LIBUV_JOB_FLAGS = 0x3000/);
  assert.match(AC_PROC_SOURCE, /JOB_LIMIT_KILL_ON_CLOSE = 0x2000/);
  const body = /static string KeepMembers[\s\S]*?\n    \}\n/.exec(AC_PROC_SOURCE)?.[0] ?? '';
  assert.ok(body.length > 200, 'found KeepMembers');
  assert.match(body, /\(flags & LIBUV_JOB_FLAGS\) != LIBUV_JOB_FLAGS\) continue/);
  assert.match(body, /IsProcessInJob\(p, h, out member\) \|\| !member\) continue/);
  assert.match(body, /flags & ~JOB_LIMIT_KILL_ON_CLOSE/);
  assert.doesNotMatch(body, /JOB_OBJECT_TERMINATE|TerminateJobObject|TerminateProcess/);
});

// ---------------------------------------------------------------- jobrate (ADR 0015): the meter's setRate

const rateHelper = (replies) => {
  const sent = []; let i = 0;
  return {
    sent,
    jobCreate: async () => ({ ok: true, q: { cpuMs: 0, pids: [] } }),
    jobQuery: async () => ({ ok: true, cpuMs: 0, pids: [] }),
    jobRate: async (mode, value) => { sent.push(`${mode} ${value}`); return replies[Math.min(i++, replies.length - 1)]; },
  };
};

test('the helper source has the jobrate verb', () => {
  assert.match(AC_PROC_SOURCE, /a\[0\] == "jobrate" && a\.Length == 3/);
  assert.match(AC_PROC_SOURCE, /static string JobRate\(string mode, int value\)/);
});

test('setRate: one request per change and none when the mode is already in place', async () => {
  const h = rateHelper([{ ok: true }]);
  const m = makeJobMeter(h, { name: 'Local\\ac-lease-r', selfMs: () => 0 });
  await m.start();
  assert.deepEqual(await m.setRate({ weight: 1 }), { ok: true, changed: true, reason: null });
  assert.deepEqual(m.rate, { weight: 1 });
  assert.equal((await m.setRate({ weight: 1 })).changed, false, 'same mode: nothing sent');
  await m.setRate({ weight: 1 });
  assert.deepEqual(h.sent, ['weight 1']);
  assert.equal((await m.setRate(null)).changed, true);
  assert.equal((await m.setRate(null)).changed, false);
  assert.equal((await m.setRate({ cap: 3125 })).changed, true);
  assert.deepEqual(h.sent, ['weight 1', 'off 0', 'cap 3125']);
});

test('setRate: a refused or unanswered request is a value with its reason, keeps the old rate, and is retried on the next call', async () => {
  const h = rateHelper([{ ok: false, reason: 'SetInformationJobObject (cpu rate): error 50' }, null, { ok: true }]);
  const m = makeJobMeter(h, { name: 'Local\\ac-lease-r', selfMs: () => 0 });
  await m.start();
  const refused = await m.setRate({ weight: 1 });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /error 50/);
  assert.equal(m.rate, null, 'the job keeps its old rate');
  assert.equal(m.on, true, 'the lease keeps being measured');
  assert.match((await m.setRate({ weight: 1 })).reason, /did not answer/);
  assert.equal((await m.setRate({ weight: 1 })).ok, true);
  assert.equal(h.sent.length, 3);
  // an older cached helper without jobrate, and a meter that never started, fail soft
  const old = makeJobMeter({ jobCreate: async () => ({ ok: true, q: { cpuMs: 0 } }), jobQuery: async () => null }, { name: 'Local\\ac-lease-o', selfMs: () => 0 });
  await old.start();
  assert.equal((await old.setRate({ weight: 1 })).ok, false);
  assert.equal((await makeJobMeter(null, { name: 'x' }).setRate({ weight: 1 })).ok, false);
});

// ---------------------------------------------------------------- the helper is tried again after a growing pause

test('after repeated failures the helper is tried again after a pause that grows to 5 minutes, one new process per try, and a good answer ends the pause', async () => {
  resetHelperState();
  const clock = { t: 1_000_000 };
  setHelperClock(() => clock.t);
  const { env } = winEnv();
  const exe = helperPath(env);
  mkdirSync(join(exe, '..'), { recursive: true });
  writeFileSync(exe, 'MZ');
  const spawned = [];
  const stand = (reply) => () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.kill = () => {}; child.pid = 100 + spawned.length;
    child.stdin.on('data', () => child.stdout.write(`${reply}\n`));
    spawned.push(child);
    return child;
  };
  const start = (reply) => startHelper({ env, ensureOpts: { platform: 'win32' }, spawn: stand(reply) });
  const failOnce = async () => { const h = start('{"error":"boom"}'); assert.ok(h, 'a new helper process was started'); await h.snap(); h.close(); };
  // three bad answers in a row: the helper is given up for a pause
  for (let i = 0; i < 3; i += 1) await failOnce();
  assert.equal(spawned.length, 3);
  assert.equal(start('{"ok":true}'), null, 'inside the pause nothing is started');
  assert.equal(spawned.length, 3);
  assert.match(nativeFallbackReason() ?? '', /next try/);
  clock.t += 4_900;
  assert.equal(start('{"ok":true}'), null);
  clock.t += 200; // 5 s since the last failure
  await failOnce(); // one new process, and it failed again
  assert.equal(spawned.length, 4);
  clock.t += 9_000;
  assert.equal(start('{"ok":true}'), null, 'the pause has doubled');
  assert.equal(spawned.length, 4);
  // many failures: the pause stops growing at 5 minutes
  for (let i = 0; i < 12; i += 1) { clock.t += 400_000; await failOnce(); }
  clock.t += 299_000;
  assert.equal(start('{"ok":true}'), null);
  clock.t += 2_000;
  const good = start('{"ok":true}');
  assert.ok(good, 'tried again after at most 5 minutes');
  assert.deepEqual(await good.self(), { ok: true });
  assert.equal(good.dead, false);
  const again = start('{"ok":true}');
  assert.ok(again, 'a good answer cleared the failures');
  again.close(); good.close();
  resetHelperState();
});
