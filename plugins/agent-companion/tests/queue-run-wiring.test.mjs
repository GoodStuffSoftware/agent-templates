// The run control wired into the queue's wrapper (scripts/resource-queue.mjs + scripts/lib/run-control.mjs): a running job is
// cancelled, slowed down and set back to normal speed by files next to its lease. Real wrapper processes, each with its own
// CI_BUDGET_DIR, and small Node processes of the test's own that only wait. A preload (written below) logs the file checks of the
// request files and the lines the wrapper sends to its native helper. Windows only for the real runs (they need the compiled
// helper and the job object); the rate gate is tested everywhere. No shell loops, no load, every spawn windowsHide. The test ends
// only the processes it started (the wrapper, and the pids the job's own processes wrote down).

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { makeRateGate, CANCEL_EXIT, waitForControl, giveUpNote, runUnderQueue } from '../scripts/resource-queue.mjs';
import { ensureHelper } from '../scripts/lib/win-proc.mjs';
import { slowCapOf } from '../scripts/lib/resource-rules.mjs';
import { cancelFile, slowFile, ctlFile } from '../scripts/lib/run-control.mjs';
import { recentCancels } from '../scripts/ci-budget.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'resource-queue.mjs');
const NODE = process.execPath;
const HELPER = process.platform === 'win32' ? ensureHelper({ env: process.env }) : null;
const REAL = { skip: HELPER ? false : 'needs Windows and the compiled native helper' };

// ---------------------------------------------------------------- the rate gate (no process)

const fakeJob = ({ refuse = [] } = {}) => {
  const calls = []; let n = 0;
  return {
    on: true, calls,
    setRate: async (want) => {
      n += 1; calls.push(want == null ? 'none' : want.cap != null ? `cap${want.cap}` : `weight${want.weight}`);
      return refuse.includes(n) ? { ok: false, changed: false, reason: 'refused' } : { ok: true, changed: true, reason: null };
    },
  };
};

test('rate gate: slow sets a cap through the job rate; the rate step cannot loosen it while slow; off gives back what the step wants', async () => {
  const job = fakeJob(); const g = makeRateGate(() => job, { slowCap: 300 });
  assert.equal((await g.setSlow(true)).ok, true);
  assert.deepEqual(job.calls, ['cap300']);
  assert.equal(g.slow, true);
  // the rate step asks for "back to neutral" (null) and then for weight 1 again: the cap stays, both are remembered
  assert.equal((await g.jobRate(null)).ok, true);
  assert.equal((await g.jobRate({ weight: 1 })).ok, true);
  assert.equal((await g.jobRate(null)).ok, true);
  assert.equal(job.calls.every((c) => c === 'cap300'), true, `only the slow cap reaches the job: ${job.calls}`);
  assert.equal((await g.setSlow(false)).ok, true);
  assert.equal(job.calls.at(-1), 'none', 'off gives back what the rate step wants now: nothing');
  assert.equal(g.slow, false);
  // not slow: the rate step goes straight through
  await g.jobRate({ weight: 1 });
  assert.equal(job.calls.at(-1), 'weight1');
});

test('rate gate: slow off restores the rate step\'s own weight 1 when the job is over its size', async () => {
  const job = fakeJob(); const g = makeRateGate(() => job, { slowCap: 300 });
  await g.jobRate({ weight: 1 }); // the step demoted the job first
  await g.setSlow(true);
  await g.setSlow(false);
  assert.deepEqual(job.calls.filter((c, i) => i === 0 || c !== job.calls[i - 1]), ['weight1', 'cap300', 'weight1']); // the weight waited while slow, then came back
});

test('rate gate: a refused slow-down leaves the job as it was; a refused slow-off stays slow and is tried again', async () => {
  const job = fakeJob({ refuse: [1, 3] }); const g = makeRateGate(() => job, { slowCap: 300 });
  assert.equal((await g.setSlow(true)).ok, false);
  assert.equal(g.slow, false);
  assert.equal((await g.setSlow(true)).ok, true); // second request: accepted
  assert.equal(g.slow, true);
  assert.equal((await g.setSlow(false)).ok, false); // third request refused: still slow
  assert.equal(g.slow, true);
  assert.equal((await g.jobRate(null)).ok, true); // still gated
  assert.equal((await g.setSlow(false)).ok, true);
  assert.equal(g.slow, false);
});

test('rate gate: the tighter of slow\'s cap and the rate step\'s cap holds; no job meter is a value, not a throw', async () => {
  const job = fakeJob(); const g = makeRateGate(() => job, { slowCap: 800 });
  await g.jobRate({ cap: 500 });
  assert.equal((await g.setSlow(true)).ok, true);
  assert.equal(job.calls.at(-1), 'cap500', 'the tighter cap holds');
  await g.setSlow(false);
  assert.equal(job.calls.at(-1), 'cap500');
  const none = makeRateGate(() => null);
  assert.equal((await none.setSlow(true)).ok, false);
  assert.equal((await none.jobRate({ weight: 1 })).ok, false);
});

// ---------------------------------------------------------------- real wrapper

// Loaded into the wrapper with --import. Logs (one JSON line each) every check of a lease's request files and every line the wrapper
// writes to its native helper. RQW_CANCEL_FIRST=1 writes the cancel request just before the wrapper first looks for one, which is
// right before its command starts (the first look comes from checkBeforeSpawn; the 2 s check has not run yet).
const PRELOAD = `import fs from 'node:fs'; import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
const LOG = process.env.RQW_LOG; const first = process.env.RQW_CANCEL_FIRST === '1';
const orig = { ...fs }; const log = (o) => { try { orig.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\\n'); } catch {} };
const watched = (p) => /lease-[0-9a-z]+\\.(ctl|cancel|slow)(\\.tmp)?$/.test(String(p));
let wrote = false;
for (const op of ['existsSync', 'readFileSync', 'statSync', 'lstatSync', 'readdirSync', 'writeFileSync', 'renameSync', 'openSync', 'accessSync', 'unlinkSync']) {
  const f = orig[op];
  fs[op] = function (...a) {
    const p = String(a[0]);
    if (watched(p)) {
      if (first && !wrote && op === 'existsSync' && /\\.cancel$/.test(p)) { wrote = true; orig.writeFileSync(p, JSON.stringify({ at: Date.now(), by: 'operator' })); }
      log({ op, p: p.replace(/^.*[\\\\/]/, '') });
    }
    return f.apply(this, a);
  };
}
const sp = cp.spawn;
cp.spawn = function (file, args, ...r) {
  const c = sp.call(this, file, args, ...r);
  if (Array.isArray(args) && args[0] === 'serve' && c.stdin) { const w = c.stdin.write.bind(c.stdin); c.stdin.write = (d, ...x) => { log({ op: 'helper', line: String(d).trim() }); return w(d, ...x); }; }
  return c;
};
syncBuiltinESMExports();
`;

// The job's own processes: a shell that starts a child, which starts a grandchild; each writes its pid down. When the child exits
// the shell would start its next step (the marker file), which must never happen after a cancel.
function jobScripts(root) {
  const f = (n) => join(root, n);
  const pidFile = (n) => f(`pid-${n}`);
  writeFileSync(f('grand.cjs'), `require('fs').writeFileSync(${JSON.stringify(pidFile('grand'))}, String(process.pid)); setInterval(() => {}, 1000);`);
  writeFileSync(f('kid.cjs'), `const { spawn } = require('child_process');
require('fs').writeFileSync(${JSON.stringify(pidFile('kid'))}, String(process.pid));
spawn(process.execPath, [${JSON.stringify(f('grand.cjs'))}], { stdio: 'ignore', windowsHide: true });
setInterval(() => {}, 1000);`);
  writeFileSync(f('shell.cjs'), `const { spawn } = require('child_process'); const fs = require('fs');
fs.writeFileSync(${JSON.stringify(pidFile('shell'))}, String(process.pid));
const c = spawn(process.execPath, [${JSON.stringify(f('kid.cjs'))}], { stdio: 'ignore', windowsHide: true });
c.on('exit', () => { fs.writeFileSync(${JSON.stringify(f('next-step.txt'))}, 'the next step started'); process.exit(0); });
setInterval(() => {}, 1000);`);
  // a job that only waits until its stop file is there
  writeFileSync(f('wait.cjs'), `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(pidFile('wait'))}, String(process.pid));
const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(f('stop.txt'))})) { clearInterval(t); process.exit(0); } }, 100);`);
  writeFileSync(f('short.cjs'), `require('fs').writeFileSync(${JSON.stringify(pidFile('short'))}, String(process.pid)); setTimeout(() => {}, 5500);`);
  writeFileSync(f('marker.cjs'), `require('fs').writeFileSync(${JSON.stringify(f('started.txt'))}, 'started');`);
  return { pidFile };
}

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 20_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await pause(40);
  }
}
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };

function rig() {
  const root = mkdtempSync(join(tmpdir(), 'rq wiring '));
  const ledger = join(root, 'ledger'); mkdirSync(ledger);
  const preload = join(root, 'preload.mjs'); writeFileSync(preload, PRELOAD);
  const log = join(root, 'io.log');
  const env = {
    ...process.env, CI_BUDGET_DIR: ledger, CI_LOCAL_LOCK_DIR: join(root, 'legacy'), CLAUDE_CONFIG_DIR: join(root, 'cfg'),
    CI_LOCAL_BUDGET_POLL_MS: '100', CI_LOCAL_BUDGET: '16', RQW_LOG: log,
  };
  for (const k of ['RESOURCE_QUEUE', 'CI_LOCAL_LOCK', 'AC_RESOURCE_LEASE', 'AC_RESOURCE_BOX', 'AC_RESOURCE_RULES', 'CI_BUDGET_RESOURCES']) delete env[k];
  const r = { root, ledger, log, env, pids: new Set(), wrapper: null, stderr: '', exited: null };
  r.scripts = jobScripts(root);
  r.file = (n) => join(root, n);
  /** Start `node resource-queue.mjs run --resource <slot> -- node <script>`: a named slot only, so no cpu gate. */
  r.run = (script, extraEnv = {}) => {
    const child = spawn(NODE, ['--import', pathToFileURL(preload).href, CLI, 'run', '--resource', 'wiring-slot', '--', NODE, r.file(script)], {
      env: { ...env, ...extraEnv }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    });
    r.wrapper = child;
    child.stderr.on('data', (d) => { r.stderr += d; });
    r.exited = new Promise((resolve) => child.on('exit', (code) => resolve({ code, at: Date.now() })));
    return r.exited;
  };
  r.leaseId = async () => waitFor(() => { const n = readdirSync(ledger).find((x) => /^lease-[0-9a-z]+\.json$/.test(x)); return n ? n.slice(6, -5) : null; }, 'the lease');
  r.cancels = () => recentCancels(ledger, { now: Date.now() });
  r.leaseStartedAt = (id) => readJson(join(ledger, `lease-${id}.json`))?.startedAt ?? null;
  r.leaseFiles = () => readdirSync(ledger).filter((x) => x.startsWith('lease-'));
  r.pidOf = (n) => { try { const p = Number(readFileSync(r.scripts.pidFile(n), 'utf8')); if (p > 0) r.pids.add(p); return p > 0 ? p : null; } catch { return null; } };
  r.entries = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  r.done = () => { // only what this test started: the wrapper and the pids its job wrote down
    try { if (r.wrapper && r.wrapper.exitCode === null) r.wrapper.kill(); } catch { /* gone */ }
    for (const p of r.pids) if (isAlive(p)) { try { process.kill(p); } catch { /* gone */ } }
    rmSync(root, { recursive: true, force: true });
  };
  return r;
}

test('cancel: a shell with a child and a grandchild ends before its next step starts; exit 79; lease and side files gone; nothing alive', REAL, async (t) => {
  const r = rig();
  try {
    const exited = r.run('shell.cjs');
    const id = await r.leaseId();
    await waitFor(() => r.pidOf('shell') && r.pidOf('kid') && r.pidOf('grand'), 'the three job processes');
    const ctl = await waitFor(() => { const c = readJson(ctlFile(r.ledger, id)); return c?.can?.cancel ? c : null; }, 'the .ctl sign that cancel works');
    assert.equal(ctl.state, 'running');
    const pids = ['shell', 'kid', 'grand'].map(r.pidOf);
    const leaseStart = r.leaseStartedAt(id);
    assert.ok(leaseStart > 0);
    // The invariant that matters: while any process of the job lives, the lease file is there.
    let violated = null; let lastAlive = 0;
    const watch = setInterval(() => {
      const alive = pids.filter(isAlive);
      if (alive.length) lastAlive = Date.now();
      if (alive.length && !existsSync(join(r.ledger, `lease-${id}.json`))) violated = `lease gone while ${alive} lived`;
    }, 15);
    writeFileSync(cancelFile(r.ledger, id), JSON.stringify({ at: Date.now(), by: 'operator' }));
    const t0 = Date.now();
    const { code, at } = await exited;
    clearInterval(watch);
    t.diagnostic(`cancel to last job process gone: ${lastAlive - t0} ms; cancel to wrapper exit: ${at - t0} ms`);
    assert.equal(violated, null);
    assert.equal(code, CANCEL_EXIT);
    assert.match(r.stderr, /This job was cancelled by the operator at \d{4}-\d\d-\d\dT[\d:.]+Z while it ran\. It was stopped at once/);
    assert.equal(existsSync(r.file('next-step.txt')), false, 'the shell never started its next step');
    for (const p of pids) assert.equal(isAlive(p), false, `process ${p} is gone`);
    assert.deepEqual(r.leaseFiles(), [], 'lease and every side file are gone');
    const rec = r.cancels();
    assert.equal(rec.length, 1, 'the cancel is on record once the lease is gone');
    assert.equal(rec[0].id, id);
    assert.equal(rec[0].kind, 'run');
    assert.equal(rec[0].startedAt, leaseStart, 'the start time is the lease file\'s');
    assert.equal(rec[0].queuedAt, null);
    assert.equal(rec[0].how, 'ended');
    assert.deepEqual(rec[0].left, []);
    const raw = JSON.parse(readFileSync(join(r.ledger, 'cancels.jsonl'), 'utf8').trim().split('\n').pop());
    assert.equal(raw.leftCount, 0, 'the record says how many programs still run in all');
    assert.ok(Array.isArray(rec[0].spared));
    assert.ok(rec[0].at >= t0 && rec[0].at <= at, 'written between the request and the end');
    assert.ok(at - t0 < 10_000, `from the request to the end took ${at - t0} ms`);
  } finally { r.done(); }
});

test('cancel written right before the command starts: the command never starts, exit 79, nothing left', REAL, async () => {
  const r = rig();
  try {
    const { code } = await r.run('marker.cjs', { RQW_CANCEL_FIRST: '1' });
    assert.equal(code, CANCEL_EXIT);
    assert.match(r.stderr, /cancelled by the operator/);
    assert.equal(existsSync(r.file('started.txt')), false, 'the command did not start');
    assert.deepEqual(r.leaseFiles(), []);
    assert.deepEqual(readdirSync(r.ledger).filter((x) => /^(lease|ticket)-/.test(x)), []);
    const rec = r.cancels();
    assert.equal(rec.length, 1, 'a cancel before the command started is on record too');
    assert.equal(rec[0].kind, 'run');
    assert.equal(rec[0].how, 'ended');
    assert.ok(rec[0].startedAt > 0);
  } finally { r.done(); }
});

test('slow down and normal speed: seen in .ctl and in the helper requests; the job runs on and ends normally', REAL, async () => {
  const r = rig();
  try {
    const exited = r.run('wait.cjs');
    const id = await r.leaseId();
    const ctl = await waitFor(() => { const c = readJson(ctlFile(r.ledger, id)); return c?.can?.slow ? c : null; }, 'the .ctl sign that slow works');
    assert.equal(ctl.slow, false);
    const helperLines = () => r.entries().filter((e) => e.op === 'helper').map((e) => e.line);
    assert.equal(helperLines().some((l) => l.startsWith('jobrate')), false, 'no rate request before anyone asks');
    writeFileSync(slowFile(r.ledger, id), JSON.stringify({ at: Date.now(), by: 'operator' }));
    await waitFor(() => readJson(ctlFile(r.ledger, id))?.slow === true, '.ctl slow true');
    const slowReq = `jobrate cap ${slowCapOf({}, cpus().length).cap}`;
    assert.ok(helperLines().includes(slowReq), `helper got "${slowReq}": ${helperLines().filter((l) => l.startsWith('jobrate'))}`);
    assert.equal(readJson(ctlFile(r.ledger, id)).slowCores, 1, '.ctl says how many cores');
    rmSync(slowFile(r.ledger, id));
    await waitFor(() => readJson(ctlFile(r.ledger, id))?.slow === false, '.ctl slow false');
    const rates = helperLines().filter((l) => l.startsWith('jobrate'));
    assert.deepEqual(rates, [slowReq, 'jobrate off 0'], 'one request to slow down, one to go back to normal');
    assert.equal(readJson(ctlFile(r.ledger, id)).state, 'running', 'a slow-down is not a cancel');
    writeFileSync(r.file('stop.txt'), 'x');
    const { code } = await exited;
    assert.equal(code, 0);
    assert.deepEqual(r.leaseFiles(), []);
  } finally { r.done(); }
});

test('a run nobody touches: .ctl written once, the two request files only looked for (about every 2 s), nothing read', REAL, async (t) => {
  const r = rig();
  try {
    const t0 = Date.now();
    const { code, at } = await r.run('short.cjs');
    assert.equal(code, 0);
    const secs = (at - t0) / 1000;
    const e = r.entries();
    const by = (re) => e.filter((x) => x.p && re.test(x.p));
    const ops = (list) => [...new Set(list.map((x) => x.op))].filter((o) => o !== 'unlinkSync'); // the wrapper removes its request files at the end
    t.diagnostic(`ran ${secs.toFixed(1)} s; cancel looks ${by(/\.cancel$/).length}, slow looks ${by(/\.slow$/).length}, .ctl ops ${by(/\.ctl/).map((x) => x.op).join(',')}`);
    assert.deepEqual(ops(by(/\.cancel$/)), ['existsSync'], 'the cancel file is only looked for');
    assert.deepEqual(ops(by(/\.slow$/)), ['existsSync'], 'the slow file is only looked for');
    const cap = Math.ceil(secs / 2) + 1;
    assert.ok(by(/\.cancel$/).length >= 2 && by(/\.cancel$/).length <= cap, `cancel looks ${by(/\.cancel$/).length} (cap ${cap})`);
    assert.ok(by(/\.slow$/).length >= 1 && by(/\.slow$/).length <= cap, `slow looks ${by(/\.slow$/).length} (cap ${cap})`);
    // .ctl: one write of the temp file and its rename, then (at the end) only the removal; never a read
    assert.equal(by(/\.ctl/).some((x) => ['readFileSync', 'existsSync', 'statSync', 'readdirSync'].includes(x.op)), false);
    assert.equal(by(/\.ctl\.tmp$/).filter((x) => x.op === 'writeFileSync').length, 1);
    assert.deepEqual(r.leaseFiles(), []);
    assert.equal(existsSync(join(r.ledger, 'cancels.jsonl')), false, 'a normal finish writes no cancel record');
  } finally { r.done(); }
});

test('a run without a job object writes .ctl with can false, refuses a cancel and runs on as before', REAL, async () => {
  const r = rig();
  try {
    writeFileSync(r.file('rules.json'), JSON.stringify({ version: 1, cpu: { jobTree: false } }));
    const exited = r.run('wait.cjs', { AC_RESOURCE_RULES: r.file('rules.json') });
    const id = await r.leaseId();
    const ctl = await waitFor(() => readJson(ctlFile(r.ledger, id)), 'the .ctl file');
    assert.deepEqual(ctl.can, { cancel: false, slow: false });
    assert.equal(ctl.why.cancel, 'no-job');
    writeFileSync(cancelFile(r.ledger, id), JSON.stringify({ at: Date.now(), by: 'operator' }));
    await waitFor(() => readJson(ctlFile(r.ledger, id))?.state === 'refused', '.ctl state refused');
    assert.equal(isAlive(r.pidOf('wait')), true, 'the job was not touched');
    writeFileSync(r.file('stop.txt'), 'x');
    const { code } = await exited;
    assert.equal(code, 0, 'the command\'s own exit code');
    assert.doesNotMatch(r.stderr, /cancelled by the operator/);
    assert.deepEqual(r.leaseFiles(), []);
    assert.deepEqual(r.cancels(), [], 'a refused cancel leaves no record');
    assert.equal(existsSync(join(r.ledger, 'cancels.jsonl')), false);
  } finally { r.done(); }
});

// ---------------------------------------------------------------- finding 4: a signal during the cancel wait

test('waitForControl: a signal while it waits for a cancelled job ends the wrapper at once, with the right code, and settled never has to resolve', async () => {
  const handlers = new Map();
  const proc = { on: (s, h) => handlers.set(s, h), off: (s, h) => { if (handlers.get(s) === h) handlers.delete(s); } };
  const exits = [];
  let childGone = 0;
  const control = { childGone: () => { childGone += 1; }, settled: () => new Promise(() => {}) }; // never settles
  let returned = false;
  waitForControl(control, { proc, exit: (c) => exits.push(c) }).then(() => { returned = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(childGone, 1);
  assert.deepEqual([...handlers.keys()].sort(), ['SIGHUP', 'SIGINT', 'SIGTERM']);
  handlers.get('SIGTERM')();
  handlers.get('SIGINT')();
  assert.deepEqual(exits, [143, 130]);
  assert.equal(returned, false, 'no release path is run');
});

test('waitForControl: when settled resolves the handlers are gone again; no control is a no-op', async () => {
  const handlers = new Map();
  const proc = { on: (s, h) => handlers.set(s, h), off: (s) => handlers.delete(s) };
  await waitForControl({ childGone() {}, settled: async () => {} }, { proc, exit: () => assert.fail('no exit') });
  assert.equal(handlers.size, 0);
  await waitForControl(null, { proc });
  assert.equal(handlers.size, 0);
});

test('giveUpNote names what is left after the limit', () => {
  const t = giveUpNote([{ pid: 12, name: 'node.exe' }, { pid: 13, name: 'cmd.exe' }]);
  assert.match(t, /10 minutes/); assert.match(t, /node\.exe/); assert.match(t, /13/);
  assert.equal(giveUpNote([]), null);
});

// ---------------------------------------------------------------- a throw in the run gives back the Slow down limit

test('a throw in the run gives back the rate limit the job had (rateGate.release in the catch), and the error goes on', async () => {
  const rateCalls = [];
  const helper = {
    snap: async () => [], ports: async () => [], close() {},
    jobCreate: async () => ({ ok: true, q: { cpuMs: 0, total: 1, active: 1, pids: [process.pid] } }),
    jobQuery: async () => ({ ok: true, cpuMs: 0, total: 1, active: 1, pids: [process.pid] }),
    jobRate: async (mode, value) => { rateCalls.push([mode, value]); return { ok: true }; },
  };
  let ctx = null;
  const lease = { id: 'lease1', dir: '', trackable: true, bound: false, off: false, cleared: false, released: false, track() {}, release() { this.released = true; }, checkCleared: () => false, recordActivity() {} };
  const io = {
    env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, err: () => {}, platform: 'win32', rules: { cpu: {}, rules: [{ id: 'idle', sampleMs: 15 }] },
    startHelper: () => helper, snapTtlMs: 15, probeMs: 15,
    acquire: async (c) => { ctx = c; return lease; },
    spawn: () => {
      ctx.jobRate({ weight: 1 }); // the rate step has put the job on a limit by the time the run throws
      const c = new EventEmitter(); c.pid = 5; c.kill = () => {};
      c.on = () => { throw new Error('stand-in: the run broke'); };
      return c;
    },
    ledger: { reap: { policy: 'off' } },
  };
  await assert.rejects(runUnderQueue({ request: { box: 1, resources: {}, ramMb: 0, limits: {}, monitored: true, reapTree: true, probe: {} }, label: 't', cmd: ['x'] }, io), /the run broke/);
  assert.deepEqual(rateCalls[0], ['weight', 1], 'the limit was in place');
  assert.deepEqual(rateCalls.at(-1), ['off', 0], 'and is given back when the run throws');
});

test('the cancel record names only the spared programs still running when it is written, and never the console helper (fake table, no real processes)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rq-fresh-spared-'));
  try {
    const T = 1_700_000_000_000;
    const R = (pid, ppid, name, ct) => ({ pid, ppid, name, exe: '', cmd: name, creationTime: ct });
    let rows = [R(300, 1, 'cmd.exe', T + 10), R(400, 300, 'postgres.exe', T + 20), R(401, 300, 'mysqld.exe', T + 21), R(500, 400, 'conhost.exe', T + 22)];
    let reads = 0;
    const helper = {
      pid: 110, snap: async () => [], ports: async () => [], close() {},
      jobCreate: async () => ({ ok: true, q: { cpuMs: 0, total: 1, active: 1, pids: [300, 400, 401, 500] } }),
      jobQuery: async () => ({ ok: true, cpuMs: 0, total: 1, active: 1, pids: rows.map((r) => r.pid) }),
      jobRate: async () => ({ ok: true }),
    };
    const id = 'fresh1';
    writeFileSync(join(dir, `lease-${id}.json`), JSON.stringify({ startedAt: Date.now() - 60_000, label: 'unit run' }));
    const lease = { id, dir, file: join(dir, `lease-${id}.json`), trackable: false, bound: false, off: false, cleared: false, released: false, track() {}, release() { this.released = true; }, checkCleared: () => false, recordActivity() {} };
    const timers = [];
    let spawned; const spawnedP = new Promise((r) => { spawned = r; });
    const child = new EventEmitter(); child.pid = 5; child.kill = () => {};
    const io = {
      env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, err: () => {}, platform: 'win32', rules: { cpu: {}, rules: [{ id: 'idle', sampleMs: 60_000 }] },
      startHelper: () => helper, probeMs: 60_000,
      acquire: async () => lease,
      spawn: () => { spawned(); return child; },
      ledger: { reap: { policy: 'off' } },
      controlSnapshot: async () => { reads += 1; return rows.map((r) => ({ ...r })); },
      endProcesses: async (list) => list.map((e) => { rows = rows.filter((r) => r.pid !== e.pid); return { pid: e.pid, result: 'ended' }; }),
      controlExit: () => {}, controlLog: () => {},
      controlTimers: { setTimer: (fn) => { const t = { fn }; timers.push(t); return t; }, clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); } },
    };
    const run = runUnderQueue({ request: { box: 1, resources: {}, ramMb: 0, limits: {}, monitored: true, reapTree: true, probe: {} }, label: 't', cmd: ['x'] }, io);
    await spawnedP;
    writeFileSync(cancelFile(dir, id), JSON.stringify({ at: Date.now(), by: 'operator' }));
    timers.shift().fn();
    await waitFor(() => readJson(ctlFile(dir, id))?.spared?.length === 3 && !rows.some((r) => r.pid === 300), 'the pass that spares three programs and ends the shell', 5000);
    assert.deepEqual(readJson(ctlFile(dir, id)).spared.map((s) => s.pid).sort(), [400, 401, 500], 'the last pass spared all three');
    rows = rows.filter((r) => r.pid !== 400); // the database ends by itself right after the last pass
    const readsBefore = reads;
    child.emit('exit', 0);
    await run;
    assert.equal(reads - readsBefore >= 1, true, 'a fresh reading of the table was taken before the record');
    const rec = readFileSync(join(dir, 'cancels.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rec.length, 1);
    assert.deepEqual(rec[0].spared, ['mysqld.exe'], 'the ended program and the console helper are not named');
    assert.equal(lease.released, true, 'the lease is still released');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- programs the reaper spares outlive the job (Windows)

// The job's command starts two detached programs, a spared one (its name is on the never-end list) that starts a detached
// one of its own, and a plain one. File names carry a random 12-character hex tag so nothing else on the machine matches.
function survivorScripts(r) {
  const tag = randomBytes(6).toString('hex');
  const names = { spared: `keepme-${tag}.cjs`, kid: `underit-${tag}.cjs`, plain: `plainone-${tag}.cjs`, cmd: `survcmd-${tag}.cjs` };
  const pidFile = r.scripts.pidFile;
  const w = (n, src) => writeFileSync(r.file(names[n]), src);
  const detach = (file) => `spawn(process.execPath, [${JSON.stringify(file)}], { detached: true, stdio: 'ignore', windowsHide: true }).unref();`;
  w('kid', `require('fs').writeFileSync(${JSON.stringify(pidFile('sparedkid'))}, String(process.pid)); setInterval(() => {}, 1000);`);
  w('spared', `const { spawn } = require('child_process');
require('fs').writeFileSync(${JSON.stringify(pidFile('spared'))}, String(process.pid));
${detach(r.file(names.kid))}
setInterval(() => {}, 1000);`);
  w('plain', `require('fs').writeFileSync(${JSON.stringify(pidFile('plain'))}, String(process.pid)); setInterval(() => {}, 1000);`);
  w('cmd', `const { spawn } = require('child_process'); const fs = require('fs');
fs.writeFileSync(${JSON.stringify(pidFile('cmd'))}, String(process.pid));
${detach(r.file(names.spared))}
${detach(r.file(names.plain))}
if (process.env.SURV_MODE === 'short') setTimeout(() => {}, 4500); else setInterval(() => {}, 1000);`);
  const all = ['cmd', 'spared', 'sparedkid', 'plain'];
  const ready = () => waitFor(() => all.map(r.pidOf).every(Boolean), 'the four job programs');
  return { names, tag, all, ready, env: (mode) => ({ SURV_MODE: mode, CLAUDE_PLUGIN_OPTION_REAP_NEVER: `keepme-${tag}` }) };
}

test('normal end: a program the reaper spares, and the one under it, live on; a plain leftover is ended and logged; the command is gone', REAL, async () => {
  const r = rig();
  try {
    const s = survivorScripts(r);
    const exited = r.run(s.names.cmd, s.env('short'));
    await s.ready();
    const { code } = await exited;
    await pause(500); // the kill, if there is one, comes as the wrapper goes
    assert.equal(code, 0);
    const [cmd, spared, kid, plain] = s.all.map(r.pidOf);
    assert.equal(isAlive(cmd), false, 'the command ended');
    assert.equal(isAlive(spared), true, 'the spared program lives');
    assert.equal(isAlive(kid), true, 'the program under it lives');
    assert.equal(isAlive(plain), false, 'the plain leftover was ended');
    const rows = existsSync(join(r.ledger, 'reaps.jsonl')) ? readFileSync(join(r.ledger, 'reaps.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    assert.ok(rows.some((x) => x.pid === plain), 'the reaper logged the plain leftover');
  } finally { r.done(); }
});

test('cancel: a program the reaper spares, and the one under it, live on; a plain leftover and the command are gone; exit 79', REAL, async () => {
  const r = rig();
  try {
    const s = survivorScripts(r);
    const exited = r.run(s.names.cmd, s.env('long'));
    const id = await r.leaseId();
    await s.ready();
    await waitFor(() => readJson(ctlFile(r.ledger, id))?.can?.cancel, 'the .ctl sign that cancel works');
    writeFileSync(cancelFile(r.ledger, id), JSON.stringify({ at: Date.now(), by: 'operator' }));
    const { code } = await exited;
    await pause(500);
    assert.equal(code, CANCEL_EXIT);
    const [cmd, spared, kid, plain] = s.all.map(r.pidOf);
    assert.equal(isAlive(cmd), false, 'the command ended');
    assert.equal(isAlive(spared), true, 'the spared program lives');
    assert.equal(isAlive(kid), true, 'the program under it lives');
    assert.equal(isAlive(plain), false, 'the plain leftover ended');
  } finally { r.done(); }
});

test('wrapper killed from outside: the direct command is gone (nothing is asserted about the other programs)', REAL, async () => {
  const r = rig();
  try {
    const s = survivorScripts(r);
    const exited = r.run(s.names.cmd, s.env('long'));
    await s.ready();
    r.wrapper.kill();
    await exited;
    const cmd = r.pidOf('cmd');
    await waitFor(() => !isAlive(cmd), 'the command to end', 5000);
    assert.equal(isAlive(cmd), false);
  } finally { r.done(); }
});
