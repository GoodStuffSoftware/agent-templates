// Resource queue: the hold limit derived from a job's own history, the stale-measure charge, the requester-gone clear
// fields and the grants retention. Fake clock and fake process table (resource-queue-world.mjs); nothing real is sampled.
// Spec: docs/resource-queue.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import fs, { writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync, utimesSync, readdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resourceStatus, formatResourceStatus } from '../scripts/ci-budget.mjs';
import { appendUsage, holdLimitFor, LIVE_DEFAULTS } from '../scripts/lib/live-capacity.mjs';
import { appendRotatingJsonl, appendGrant, readGrants, GRANTS_KEEP, GRANTS_MIN_AGE_MS } from '../scripts/lib/resource-rules.mjs';
import { renderSharedResources } from '../hooks/lib/resource-line.mjs';
import { makeWorld, baseRules, T0 } from './resource-queue-world.mjs';

const MIN = 60_000;
const HERE = dirname(fileURLToPath(import.meta.url));
const world = (over = {}) => makeWorld({ live: true, ...over });
const holder = (w, label) => resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'box').holders.find((h) => h.label === label);

/** `runs` usage rows under the lease's own key, durations `durs` minutes. */
function seed(w, lease, durs, extra = {}) {
  const rec = w.leases().find((l) => l.id === lease.id);
  durs.forEach((d, i) => appendUsage(w.dir, { ts: 1000 + i, key: rec.ukey, key2: rec.key2, cls: rec.cls, cpuP90: 0.1, ramMaxMb: 100, n: 5, durMs: d * MIN, ...extra }));
}

// ---------------------------------------------------------------- hold limit from history

test('hold limit: p90 57 min under a 12 min class is not flagged at 45 min, is flagged at 90 min, and says where the limit came from', async () => {
  const w = world();
  try {
    const first = await w.acq({ box: 2, label: 'server job', cls: 'node-test-full', limits: { maxHoldMs: 12 * MIN }, pid: process.pid });
    seed(w, first, [46, 50, 52, 55, 57, 57, 57, 57, 57, 57]);
    first.release();
    const a = await w.acq({ box: 2, label: 'server job', cls: 'node-test-full', limits: { maxHoldMs: 12 * MIN }, pid: process.pid });
    w.t += 45 * MIN;
    assert.equal(holder(w, 'server job').overTime, null, 'past the class limit but inside 1.5 x p90');
    w.t += 45 * MIN; // 90 min > 85.5 min
    const h = holder(w, 'server job');
    assert.equal(h.overTime.maxHoldMs, Math.round(1.5 * 57 * MIN));
    assert.equal(h.overTime.limitSource, 'history');
    assert.equal(h.overTime.limitRuns, 10);
    assert.match(formatResourceStatus(resourceStatus({ ...w.opts })), /OVER TIME \([^)]*limit from 10 runs, /);
    a.release();
  } finally { w.done(); }
});

test('hold limit: no history, or fewer than minRuns rows, keeps the class limit and no source', async () => {
  const w = world();
  try {
    const a = await w.acq({ box: 2, label: 'fresh job', cls: 'node-test-full', limits: { maxHoldMs: 12 * MIN }, pid: process.pid });
    w.t += 13 * MIN;
    let h = holder(w, 'fresh job');
    assert.equal(h.overTime.maxHoldMs, 12 * MIN);
    assert.equal(h.overTime.limitSource, undefined);
    seed(w, a, [57, 57]); // two rows: still thin
    h = holder(w, 'fresh job');
    assert.equal(h.overTime.maxHoldMs, 12 * MIN);
    seed(w, a, [57]); // third row
    assert.equal(holder(w, 'fresh job').overTime, null, 'minRuns reached: limit 85 min');
    a.release();
  } finally { w.done(); }
});

test('hold limit: a history shorter than the class limit never lowers it', () => {
  const w = world();
  try {
    const ukey = 'c|r|job';
    for (let i = 0; i < 5; i += 1) appendUsage(w.dir, { key: ukey, durMs: 2 * MIN });
    const hl = holdLimitFor(w.dir, ukey, 12 * MIN);
    assert.equal(hl.limitMs, 12 * MIN);
    assert.equal(hl.derived, false);
    assert.equal(holdLimitFor(w.dir, 'other', 12 * MIN), null);
    assert.equal(holdLimitFor(w.dir, ukey, 0), null);
  } finally { w.done(); }
});

test('hold limit: under 10 runs the single longest is dropped, and the limit never passes the live-holder ceiling', () => {
  const w = world();
  try {
    const CEIL = 240 * MIN;
    const put = (ukey, mins) => mins.forEach((m) => appendUsage(w.dir, { key: ukey, durMs: m * MIN }));
    put('c|r|three', [10, 10, 240]); // one hung 4 h run among 3
    const a = holdLimitFor(w.dir, 'c|r|three', 12 * MIN, LIVE_DEFAULTS, CEIL);
    assert.equal(a.p90Ms, 10 * MIN, 'the 4 h run does not set the p90');
    assert.equal(a.limitMs, 15 * MIN);
    put('c|r|twelve', [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 100, 200]); // 12 rows: nothing dropped, p90 = 11th of 12
    const b = holdLimitFor(w.dir, 'c|r|twelve', 12 * MIN, LIVE_DEFAULTS, CEIL);
    assert.equal(b.p90Ms, 100 * MIN);
    assert.equal(b.limitMs, 150 * MIN);
    put('c|r|long', Array(10).fill(200)); // 1.5 x 200 min = 5 h: capped at the 4 h ceiling
    assert.equal(holdLimitFor(w.dir, 'c|r|long', 12 * MIN, LIVE_DEFAULTS, CEIL).limitMs, CEIL);
    assert.equal(holdLimitFor(w.dir, 'c|r|long', 300 * MIN, LIVE_DEFAULTS, CEIL).limitMs, 300 * MIN, 'never below the class limit');
  } finally { w.done(); }
});

test('hold limit: the session line carries the derived limit and its source', async () => {
  const w = world();
  try {
    const first = await w.acq({ box: 2, label: 'server job', cls: 'node-test-full', limits: { maxHoldMs: 12 * MIN }, pid: process.pid });
    seed(w, first, [57, 57, 57]);
    first.release();
    const a = await w.acq({ box: 2, label: 'server job', cls: 'node-test-full', limits: { maxHoldMs: 12 * MIN }, pid: process.pid });
    w.t += 90 * MIN;
    const line = renderSharedResources(resourceStatus({ ...w.opts }), { now: w.t });
    assert.match(line, /server job\S* \S+ OVER \(limit 86m from 3 runs\)/);
    a.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- stale-measure charge

const WRAPPER = 9100;
const CHILD = 9101;
function fakeProcs() {
  const rt = { cpuMs: 0, memMb: 300 };
  const proc = (pid, ppid, name, ct, extra = {}) => ({ pid, ppid, name, exe: `C:\\fake\\${name}`, cmd: name, creationTime: ct, memMb: 100, ...extra });
  rt.reapSeams = {
    table: () => [proc(WRAPPER, 1, 'node.exe', 1000), proc(CHILD, WRAPPER, 'worker.exe', 2000, { memMb: rt.memMb, cpuMs: rt.cpuMs })],
    kill: () => ({ ok: true }),
  };
  return rt;
}
function warm(w, rt, lease, cores, ticks = 4) {
  lease.track();
  for (let i = 0; i < ticks; i += 1) { w.t += 25_000; rt.cpuMs += Math.round(cores * 25_000); lease.track(); }
}

test('charge: a stale measure with a cpu history costs the expected size; without a history it costs declared', async () => {
  const w = world({ cores: 64, budget: 16, rules: { ...baseRules(), rules: [] } });
  try {
    const rt = fakeProcs();
    const seedLease = await w.acq({ box: 8, label: 'known job', cls: 'tests', pid: 9001 });
    seed(w, seedLease, [5, 5, 5]); // cpuP90 0.1
    seedLease.release();
    const known = await w.acq({ box: 8, label: 'known job', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, known, 0.1, 14);
    assert.equal(holder(w, 'known job').charged, 1, 'fresh measure');
    w.t += LIVE_DEFAULTS.staleMs + 1_000; // the wrapper stopped ticking
    const k = holder(w, 'known job');
    assert.equal(k.measured.fresh, false);
    assert.equal(k.charged, 1, 'stale measure, cpu history: expected size, not declared 8');
    known.release();

    const rt2 = fakeProcs();
    const unknown = await w.acq({ box: 8, label: 'never seen', cls: 'other-class', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt2.reapSeams });
    warm(w, rt2, unknown, 0.1, 14);
    w.t += LIVE_DEFAULTS.staleMs + 1_000;
    assert.equal(holder(w, 'never seen').charged, 8, 'stale measure, no history: declared');
    unknown.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- ledger fields

test('requester-gone and ticket-heartbeat-stale clears carry the ticket enqueue time and how long it waited', async () => {
  const w = makeWorld({ staleMs: 90_000 });
  try {
    const at = w.t - 4_000;
    writeFileSync(join(w.dir, 'ticket-abc123.json'), JSON.stringify({
      id: 'abc123', pid: 5151, createdAt: at, heartbeatAt: at, kind: 'run', boxUnits: 0, resources: { 'app-e2e': 1 }, ramMb: 0, label: 'ghost', desired: 1,
    }));
    w.dead.add(5151);
    const b = await w.acq({ resources: { 'app-e2e': 1 }, label: 'B' });
    const row = w.clears().find((c) => c.label === 'ghost');
    assert.equal(row.rule, 'requester-gone');
    assert.equal(row.evidence.enqueuedAt, at);
    assert.equal(row.evidence.waitedMs, 4_000);
    assert.equal(row.evidence.pid, 5151, 'the old fields stay');
    b.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- grants retention

test('rotation keeps at least minAgeMs of history: more generations while the oldest is young, the oldest dropped once it is old', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rq-rot-'));
  try {
    const file = join(dir, 'g.jsonl');
    const opts = { minAgeMs: 14 * 86_400_000, hardKeep: 6, maxBytes: 50 };
    const now = Date.now();
    const gens = () => readdirSync(dir).filter((n) => /^g\.jsonl\.\d+$/.test(n)).length;
    const fill = (tag) => appendRotatingJsonl(file, { tag, pad: 'x'.repeat(60) }, 2, { ...opts, now });
    fill('a'); fill('b'); fill('c'); fill('d'); // every append past the first rotates
    assert.equal(gens(), 3, 'keep is 2, but everything is younger than 14 days: a third generation is kept');
    fill('e'); fill('f'); fill('g'); fill('h');
    assert.equal(gens(), 6, 'up to hardKeep');
    fill('i');
    assert.equal(gens(), 6, 'never beyond hardKeep');
    // The oldest generation is now old enough to go.
    const old = new Date(now - 15 * 86_400_000);
    utimesSync(`${file}.6`, old, old);
    const before = readFileSync(`${file}.5`, 'utf8');
    fill('j');
    assert.equal(gens(), 6);
    assert.equal(readFileSync(`${file}.6`, 'utf8'), before, 'the old .6 was overwritten by .5');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rotation with the default keep and no minAge behaves as before (keep 1)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rq-rot-'));
  try {
    const file = join(dir, 'c.jsonl');
    for (let i = 0; i < 6; i += 1) appendRotatingJsonl(file, { i, pad: 'x'.repeat(600_000) });
    assert.deepEqual(readdirSync(dir).sort(), ['c.jsonl', 'c.jsonl.1']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('grants: appendGrant keeps at least 14 days (extra generations past GRANTS_KEEP) and readGrants reads them all', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rq-grants-'));
  try {
    assert.ok(GRANTS_KEEP >= 1 && GRANTS_MIN_AGE_MS === 14 * 86_400_000);
    const small = { maxBytes: 100, now: T0 };
    // Fill GRANTS_KEEP + 3 generations quickly: all are young, so none may be dropped.
    for (let i = 0; i < GRANTS_KEEP + 4; i += 1) appendGrant(dir, { ts: T0 - 1000 + i, id: `g${i}`, pad: 'y'.repeat(120) }, small);
    const rows = readGrants(dir, { sinceMs: 30 * 86_400_000, now: T0 });
    assert.equal(rows.length, GRANTS_KEEP + 4, 'no young row lost');
    assert.ok(existsSync(join(dir, `grants.jsonl.${GRANTS_KEEP + 3}`)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- hook and status path

test('status never opens grants files (rotated or not), so more retained files cost the per-prompt path nothing', async () => {
  const w = world();
  try {
    for (const n of ['grants.jsonl', 'grants.jsonl.1', 'grants.jsonl.2', 'grants.jsonl.21']) writeFileSync(join(w.dir, n), '{"ts":1}\n');
    const a = await w.acq({ box: 2, label: 'running' });
    const touched = [];
    const orig = { readFileSync: fs.readFileSync, statSync: fs.statSync, openSync: fs.openSync, readdirSync: fs.readdirSync };
    const spy = (name) => (...args) => {
      if (name !== 'readdirSync' && /grants\.jsonl/.test(String(args[0]))) touched.push(`${name} ${args[0]}`);
      return orig[name](...args);
    };
    for (const n of Object.keys(orig)) fs[n] = spy(n);
    syncBuiltinESMExports();
    try {
      const st = resourceStatus({ ...w.opts });
      formatResourceStatus(st);
      assert.ok(st.resources.length > 0);
    } finally {
      Object.assign(fs, orig);
      syncBuiltinESMExports();
    }
    assert.deepEqual(touched, []);
    a.release();
  } finally { w.done(); }
});

test('the session hook line module does not reference the grants log', () => {
  const src = readFileSync(join(HERE, '..', 'hooks', 'lib', 'resource-line.mjs'), 'utf8');
  assert.doesNotMatch(src, /grants/i);
});
