// A real Windows check of the pause controller: a small node child counts up in a file, the real helper (win-proc.mjs) suspends
// and resumes it with the real process start time, and a fake card reading says an outside program came and went. Skipped
// elsewhere and when the compiled helper is missing. It suspends nothing but its own child; the card read is read only.

import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createGpuRun } from '../scripts/lib/gpu-run.mjs';
import { parseReading } from '../scripts/lib/gpu-card.mjs';
import { startHelper, ensureHelper, snapOnce, gpuOnce, resumeProcessesOnce } from '../scripts/lib/win-proc.mjs';

const MB = 1024 * 1024;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const skip = process.platform !== 'win32' || !ensureHelper() ? 'needs Windows and the compiled helper' : false;

const COUNTER = [
  "const fs = require('fs');",
  'let n = 0;',
  'setInterval(() => { n += 1; fs.writeFileSync(process.argv[2], String(n)); }, 50);',
  "process.stdin.on('end', () => process.exit(0));",
  'process.stdin.resume();',
].join('\n');

// Poll the state every 100 ms, up to about 20 s, instead of waiting a fixed time.
async function waitPhase(run, phase, limitMs = 20_000) {
  const end = Date.now() + limitMs;
  while (Date.now() < end && run.state().phase !== phase) await delay(100);
}

const count = (file) => { try { return Number(readFileSync(file, 'utf8')) || 0; } catch { return 0; } };

test('real helper: a counter child stops while an outside program is on the card, goes on after it, and ends intact', { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gpu-run-win-'));
  const file = join(dir, 'count.txt');
  const script = join(dir, 'count.cjs');
  writeFileSync(script, COUNTER);
  const helper = startHelper();
  if (!helper) { t.skip('the helper could not be started'); return; }
  const child = spawn(process.execPath, [script, file], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  const exited = new Promise((res) => child.on('exit', (code, sig) => res({ code, sig })));
  let entry = null;
  let run = null;
  try {
    await delay(500);
    const rows = snapOnce();
    const mine = rows?.find((r) => r.pid === child.pid);
    if (!mine || !mine.creationTime) { t.skip('the process list does not show the child'); return; }
    entry = { pid: child.pid, start: mine.creationTime };

    // The fake card: a 16 GB card holding the child's 3 GB, and an outside program that is on it only while `outside` is true.
    let outside = true;
    let ticks = 0;
    let last = Date.now();
    let prev = null;
    const readCard = async () => {
      const t0 = Date.now();
      if (outside) ticks += Math.round((t0 - last) * 10_000); // 100 ns units: 100 percent busy
      last = t0;
      const procs = [{ p: child.pid, n: 'counter.exe', s: entry.start, m: 3000 * MB, e: { '3d': 0 } }];
      if (outside) procs.push({ p: 2147480000, n: 'outsider.exe', s: 5, m: 9000 * MB, e: { '3d': ticks } });
      const cur = parseReading({ card: true, t: t0, total: 16384 * MB, used: (outside ? 12000 : 3000) * MB, procs }, t0);
      const sample = { cur, prev };
      prev = cur;
      return sample;
    };
    const pace = { firstMs: 100, fastMs: 100, confirmMs: 100, slowMs: 100, quietMs: 600, minGapMs: 50, maxSpanMs: 600_000, maxAgeMs: 0, retryPauseMs: 100 };
    run = createGpuRun({
      readCard,
      ownProcesses: async () => [entry],
      suspend: helper.suspend,
      resume: [helper.resume, (e) => resumeProcessesOnce(e)],
      excludePids: [helper.pid],
      declared: true,
      needMb: 3000,
      cfg: pace,
    });
    run.start();

    await waitPhase(run, 'paused');
    assert.equal(run.state().phase, 'paused', `state: ${JSON.stringify(run.state())}`);
    const a = count(file);
    await delay(500);
    const b = count(file);
    assert.ok(a > 0, 'the counter ran before the pause');
    assert.equal(b, a, 'the counter stands still while the child is suspended');

    outside = false;
    await waitPhase(run, 'running');
    assert.equal(run.state().phase, 'running', `state: ${JSON.stringify(run.state())}`);
    const c = count(file);
    const end = Date.now() + 20_000;
    while (Date.now() < end && count(file) <= c) await delay(100);
    assert.ok(count(file) > c, 'the counter goes on after the resume');

    const st = await run.stop();
    assert.equal(st.suspended, 0);
    child.stdin.end(); // the child ends by itself when its input closes
    const res = await exited;
    assert.equal(res.code, 0, 'the child ends intact');
  } finally {
    try { await run?.thaw(); } catch { /* none */ }
    if (entry) { try { await helper.resume([entry]); } catch { /* none */ } }
    try { child.kill(); } catch { /* gone */ }
    helper.close();
  }
});

test('real helper: the start time the card reading gives for a process matches the process list within 2 s', { skip }, (t) => {
  const card = gpuOnce();
  const rows = snapOnce();
  if (!card || !card.card || !Array.isArray(card.procs) || !rows) { t.skip('no card reading or process list on this machine'); return; }
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  let compared = 0;
  for (const p of card.procs) {
    const row = byPid.get(p.p);
    if (!row || !row.creationTime || p.s === null || p.s === undefined) continue;
    compared += 1;
    assert.ok(Math.abs(Number(p.s) - row.creationTime) <= 2000, `pid ${p.p}: card ${p.s}, list ${row.creationTime}`);
  }
  if (!compared) t.skip('no process on the card showed a start time here');
});

