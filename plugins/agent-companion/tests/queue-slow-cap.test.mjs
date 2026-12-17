// Slow down is a hard processor cap (cpu.slowCores), not a weight: the rate gate, the number of cores, the line the app shows, and
// one live test with the real helper and one small real process (Windows only).
import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { makeRateGate } from '../scripts/resource-queue.mjs';
import { slowCapOf } from '../scripts/lib/resource-rules.mjs';
import { ensureHelper, startHelper, makeJobMeter, resetHelperState } from '../scripts/lib/win-proc.mjs';
import { runControlOf, coresWords, slowHint } from '../scripts/lib/queue-app/view.mjs';

const WIN = process.platform === 'win32';
const dirs = [];
const tmp = (p) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
test.after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left to the OS */ } } });

// ---- slowCapOf
test('slowCapOf: cores to the helper cap (percent x 100 of the whole machine)', () => {
  assert.deepEqual(slowCapOf({}, 32), { cores: 1, cap: 313 });
  assert.deepEqual(slowCapOf({ cpu: { slowCores: 0.03 } }, 32), { cores: 0.03, cap: 9 });
  assert.deepEqual(slowCapOf({ cpu: { slowCores: 2 } }, 8), { cores: 2, cap: 2500 });
  assert.equal(slowCapOf({ cpu: { slowCores: 0.01 } }, 4096).cap, 1, 'at least 1');
  assert.deepEqual(slowCapOf({ cpu: { slowCores: 99 } }, 8), { cores: 8, cap: 10000 }, 'above the machine: all of it');
  assert.equal(slowCapOf({ cpu: { slowCores: 0 } }, 8).cores, 1, 'below 0.01: the default');
  assert.equal(slowCapOf({ cpu: { slowCores: 'many' } }, 8).cores, 1, 'not a number: the default');
  assert.equal(slowCapOf({ cpu: { slowCores: 1 } }, 1).cap, 10000, 'one core machine');
});

// ---- the gate
function fakeMeter() {
  const m = { on: true, sent: [], refuse: false, rate: null };
  m.setRate = async (want) => {
    const key = (w) => JSON.stringify(w ?? null);
    if (key(want) === key(m.rate)) return { ok: true, changed: false, reason: null };
    m.sent.push(want ?? null);
    if (m.refuse) return { ok: false, changed: false, reason: 'refused' };
    m.rate = want ?? null;
    return { ok: true, changed: true, reason: null };
  };
  return m;
}

test('gate: slow is a cap; the tighter cap holds; a weight waits; slow off gives back what the rate step wants', async () => {
  const m = fakeMeter();
  const g = makeRateGate(() => m, { slowCap: 300 });
  assert.equal((await g.setSlow(true)).ok, true);
  assert.deepEqual(m.rate, { cap: 300 });
  await g.jobRate({ weight: 1 });
  assert.deepEqual(m.rate, { cap: 300 }, 'a weight waits');
  await g.jobRate({ cap: 100 });
  assert.deepEqual(m.rate, { cap: 100 }, 'the rate step is tighter');
  await g.jobRate({ cap: 900 });
  assert.deepEqual(m.rate, { cap: 300 }, 'slow is tighter');
  await g.jobRate({ weight: 1 });
  assert.equal((await g.setSlow(false)).ok, true);
  assert.deepEqual(m.rate, { weight: 1 }, 'what the rate step wants now');
  await g.setSlow(true);
  await g.jobRate(null);
  await g.setSlow(false);
  assert.equal(m.rate, null, 'nothing wanted: the neutral state');
});

test('gate: slow counts as on only when the helper said yes', async () => {
  const m = fakeMeter();
  const g = makeRateGate(() => m, { slowCap: 300 });
  m.refuse = true;
  const r = await g.setSlow(true);
  assert.equal(r.ok, false);
  assert.equal(g.slow, false);
  m.refuse = false;
  await g.jobRate({ cap: 500 });
  assert.deepEqual(m.rate, { cap: 500 }, 'the rate step is not held back by a slow that never took');
});

test('gate: release gives both values back to normal', async () => {
  const m = fakeMeter();
  const g = makeRateGate(() => m, { slowCap: 300 });
  await g.jobRate({ cap: 100 });
  await g.setSlow(true);
  await g.release();
  assert.equal(m.rate, null);
  assert.equal(g.slow, false);
  assert.equal(g.wanted, null);
});

// ---- the words
test('the line under the button names the cores', () => {
  assert.equal(coresWords(1), 'one processor core');
  assert.equal(coresWords(2), '2 processor cores');
  assert.equal(coresWords(0.5), '0.5 of a processor core');
  assert.equal(coresWords(0), null);
  assert.equal(slowHint(1), 'It keeps running on at most one processor core and keeps its place in the queue.');
  assert.equal(slowHint(2), 'It keeps running on at most 2 processor cores and keeps its place in the queue.');
  assert.equal(slowHint(0.5), 'It keeps running on at most 0.5 of a processor core and keeps its place in the queue.');
  assert.equal(slowHint(0.5, true), 'It is running on at most 0.5 of a processor core and keeps its place in the queue.');
  assert.equal(slowHint(null), '');
  const c = runControlOf({ control: { state: 'running', can: { cancel: true, slow: true }, why: {}, slow: false, slowCores: 2 } });
  assert.equal(c.hint, 'It keeps running on at most 2 processor cores and keeps its place in the queue.');
  assert.equal(c.slowCores, 2);
  assert.equal(runControlOf({ control: { state: 'running', can: {}, why: {}, slow: true, slowCores: 1 } }).hint, 'It is running on at most one processor core and keeps its place in the queue.');
  assert.equal(runControlOf({ control: { state: 'running', can: {}, why: {} } }).hint, '', 'an older wrapper: the page keeps its old line');
});

// ---- live: the real helper and one small real process
test('live: slow down halves the work of a tenth-of-a-core job within 5 s and it comes back (Windows only)', { skip: !WIN, timeout: 20_000 }, async (t) => {
  resetHelperState();
  const env = { ...process.env };
  if (!ensureHelper({ env })) { t.skip('no helper here'); resetHelperState(); return; }
  const dir = tmp('slowcap-');
  const script = join(dir, 'work.js');
  // About 10 ms of cpu work every 100 ms; one line per finished piece of work.
  writeFileSync(script, `
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    (async () => { for (;;) {
      const t0 = Date.now(); const c0 = process.cpuUsage();
      for (;;) { const c = process.cpuUsage(c0); if (c.user + c.system >= 10000) break; }
      process.stdout.write('w\\n');
      await sleep(Math.max(1, 100 - (Date.now() - t0)));
    } })();`);
  const kid = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  let count = 0;
  kid.stdout.on('data', (b) => { count += String(b).split('\n').length - 1; });
  const helper = startHelper({ env });
  const rate = async (ms) => { const a = count; const t0 = Date.now(); await new Promise((r) => setTimeout(r, ms)); return ((count - a) / (Date.now() - t0)) * 1000; };
  try {
    assert.ok(helper, 'helper started');
    const meter = makeJobMeter(helper, { name: `Local\\ac-test-slowcap-${process.pid}-${Date.now()}`, pid: kid.pid });
    if (!(await meter.start())) { t.skip(`no job here: ${meter.reason}`); return; }
    const { cap } = slowCapOf({ cpu: { slowCores: 0.03 } }, cpus().length);
    const gate = makeRateGate(() => meter, { slowCap: cap });
    await new Promise((r) => setTimeout(r, 500));
    const before = await rate(2000);
    const on = await gate.setSlow(true);
    assert.equal(on.ok, true, JSON.stringify(on));
    await new Promise((r) => setTimeout(r, 1000));
    const during = await rate(2500);
    const off = await gate.setSlow(false);
    assert.equal(off.ok, true, JSON.stringify(off));
    await new Promise((r) => setTimeout(r, 500));
    const after = await rate(2000);
    console.log(`slow cap work per second: before ${before.toFixed(1)}, during ${during.toFixed(1)}, after ${after.toFixed(1)}`);
    assert.ok(before > 5, `before ${before}`);
    assert.ok(during < before / 2, `during ${during} vs before ${before}`);
    assert.ok(after > before * 0.7, `after ${after} vs before ${before}`);
  } finally { kid.kill(); helper?.close(); resetHelperState(); }
});
