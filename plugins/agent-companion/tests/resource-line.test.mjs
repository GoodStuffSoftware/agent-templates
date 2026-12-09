// The "Shared resources:" session line (hooks/lib/resource-line.mjs): what the
// machine-wide resource queue holds, shown to every agent. Rendered from the real
// resourceStatus() of a temp ledger; one hook-level run of advisory-b.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resourceStatus, reserveResource, sweepLedger } from '../scripts/ci-budget.mjs';
import {
  renderSharedResources, resourceSignature, sharedResourcesNote, readOpenAlerts, hasActivity, LINE_MAX_CHARS, CLEARED_WINDOW_MS,
} from '../hooks/lib/resource-line.mjs';
import { makeWorld, settle } from './resource-queue-world.mjs';
import { runHook } from './helpers.mjs';

const H = 3600_000;
const status = (w) => resourceStatus({ ...w.opts });
const sigFile = () => join(mkdtempSync(join(tmpdir(), 'rl-sig-')), 'sig');
const ctxOf = (r) => r.json?.hookSpecificOutput?.additionalContext || '';

test('nothing held: no line, empty signature', () => {
  const w = makeWorld({ budget: 8 });
  try {
    const st = status(w);
    assert.equal(st.ok, true);
    assert.equal(renderSharedResources(st, { now: w.t }), null);
    assert.equal(resourceSignature(st, w.t), '');
  } finally { w.done(); }
});

test('held: names the resource, the count, the holder and its project', async () => {
  const w = makeWorld({ budget: 8 });
  try {
    await w.acq({ box: 2, label: 'ci-run', project: 'proj-a' });
    const line = renderSharedResources(status(w), { now: w.t });
    assert.match(line, /^Shared resources: box 2\/8: ci-run@proj-a /);
    assert.ok(line.endsWith('.'));
  } finally { w.done(); }
});

test('queued: waiters are listed in queue order with the resource they wait for', async () => {
  const w = makeWorld({ budget: 8 });
  try {
    const held = await w.acq({ resources: { 'app-e2e': 1 }, label: 'holder' });
    const p1 = w.acq({ resources: { 'app-e2e': 1 }, label: 'first', pid: 801 });
    await settle();
    w.t += 10;
    const p2 = w.acq({ resources: { 'app-e2e': 1 }, label: 'second', pid: 802 });
    await settle();
    const line = renderSharedResources(status(w), { now: w.t });
    assert.match(line, /queue: 1\) first\S* \S+ for app-e2e, 2\) second/);
    assert.match(line, /for app-e2e/);
    held.release();
    (await p1).release();
    (await p2).release();
  } finally { w.done(); }
});

test('stale or dead holder is flagged', async () => {
  const w = makeWorld({ budget: 8 });
  try {
    await w.acq({ box: 1, label: 'gone', pid: 901 });
    w.dead.add(901);
    assert.match(renderSharedResources(status(w), { now: w.t }), /gone@\S+ \d+s DEAD/);
  } finally { w.done(); }
  const w2 = makeWorld({ budget: 8, staleMs: 90_000 });
  try {
    await w2.acq({ box: 1, label: 'quiet', pid: 902 });
    w2.t += 10 * 60_000;
    assert.match(renderSharedResources(status(w2), { now: w2.t }), /quiet@\S+ \S+ STALE/);
  } finally { w2.done(); }
});

test('reserved: resource, group and time left, from reservations[]', () => {
  const w = makeWorld({ budget: 8 });
  try {
    reserveResource({ ...w.opts, resource: 'pool', forGroup: 'train', until: w.t + 2 * H, ownerPid: 5000 });
    const st = status(w);
    assert.equal(st.reservations.length, 1);
    assert.match(renderSharedResources(st, { now: w.t }), /reserved: pool for train 2h left/);
    const syn = { ok: true, resources: [], queue: [], recentClears: [], reservations: [{ id: 'r1', resource: 'app-e2e', forGroup: 'rel', expiresAt: w.t + 30 * 60_000 }] };
    assert.match(renderSharedResources(syn, { now: w.t }), /reserved: app-e2e for rel 30m left/);
  } finally { w.done(); }
});

test('recently cleared: shown inside the 15-minute window, gone after it', async () => {
  const w = makeWorld({ budget: 8 });
  try {
    await w.acq({ box: 1, label: 'dying', pid: 950 });
    w.dead.add(950);
    w.t += 120_000;
    // the next reader reclaims the dead lease, which writes the clear
    (await w.acq({ box: 1, label: 'next', pid: 951 })).release();
    const st = status(w);
    assert.ok(st.recentClears.length >= 1);
    assert.match(renderSharedResources(st, { now: w.t }), /cleared \d+[sm] ago: /);
    assert.equal(renderSharedResources(st, { now: w.t + CLEARED_WINDOW_MS + 60_000 }), null);
  } finally { w.done(); }
});

test('the line stays within 300 characters', () => {
  const holders = Array.from({ length: 12 }, (_, i) => ({ id: `h${i}`, label: `long-holder-label-${i}`, project: 'a-long-project', ageMs: 5000 }));
  const st = {
    ok: true,
    resources: [{ name: 'box', capacity: 16, held: 12, holders }, { name: 'pool', capacity: 1, held: 1, holders: [holders[0]] }],
    queue: Array.from({ length: 9 }, (_, i) => ({ id: `q${i}`, label: `waiter-with-long-name-${i}`, project: 'proj', waitedMs: 1000, blockedBy: ['box', 'pool'] })),
    reservations: [{ id: 'r', resource: 'x'.repeat(30), forGroup: 'y'.repeat(30), expiresAt: Date.now() + H }],
    recentClears: [],
  };
  const line = renderSharedResources(st, { now: Date.now() });
  assert.ok(line.length <= LINE_MAX_CHARS, `length ${line.length}`);
  assert.ok(line.startsWith('Shared resources: '));
});

test('per-prompt signature: unchanged state shows nothing, a change shows the line', async () => {
  const w = makeWorld({ budget: 8 });
  const f = sigFile();
  const note = (mode) => sharedResourcesNote({ session_id: 's1' }, { mode, now: w.t, status: status(w), sigFile: f });
  try {
    const a = await w.acq({ box: 1, label: 'one', pid: 960 });
    assert.match(await note('change'), /^Shared resources:/);
    w.t += 5 * 60_000; // the clock moves, the state does not: ages differ, the signature must not
    assert.equal(await note('change'), null);
    assert.match(await note('start'), /^Shared resources:/);
    const b = await w.acq({ box: 1, label: 'two', pid: 961 });
    assert.match(await note('change'), /two/);
    a.release(); b.release();
    assert.equal(await note('change'), null);
  } finally { w.done(); }
});

test('advisory-b hook: one real lease shows the line at session start, then nothing unchanged per prompt', async () => {
  const w = makeWorld({ budget: 8 });
  try {
    const lease = await w.acq({ box: 2, label: 'hook-holder', project: 'proj-h', pid: process.pid });
    const env = { CI_BUDGET_DIR: w.dir };
    const sid = `rl-hook-${process.pid}`;
    const r1 = runHook('hooks/advisory-b.mjs', { session_id: sid }, { args: ['--event', 'session-start'], env });
    assert.equal(r1.status, 0);
    assert.match(ctxOf(r1), /Shared resources: box 2\/\d+: hook-holder@proj-h /);
    const r2 = runHook('hooks/advisory-b.mjs', { session_id: sid }, { args: ['--event', 'user-prompt'], env });
    assert.equal(r2.status, 0);
    assert.doesNotMatch(ctxOf(r2), /Shared resources/);
    const off = runHook('hooks/advisory-b.mjs', { session_id: `${sid}-off` }, { args: ['--event', 'session-start'], env: { ...env, CLAUDE_PLUGIN_OPTION_SHARED_RESOURCES_LINE: '0' } });
    assert.doesNotMatch(ctxOf(off), /Shared resources/);
    // A cloud session has no shared box: the same lease on disk produces no line there.
    const cloud = runHook('hooks/advisory-b.mjs', { session_id: `${sid}-cloud` }, { args: ['--event', 'session-start'], env: { ...env, CLAUDE_CODE_REMOTE: 'true' } });
    assert.equal(cloud.status, 0);
    assert.doesNotMatch(ctxOf(cloud), /Shared resources/);
    lease.release();
    assert.deepEqual(readdirSync(w.dir).filter((n) => /^lease-/.test(n)), []);
  } finally { w.done(); }
});

test('a holder that is over time and idle shows both flags, and the line names the release command within 300 characters', async () => {
  const w = makeWorld({ budget: 8 });
  try {
    const a = await w.acq({
      resources: { 'app-e2e': 1 }, limits: { maxHoldMs: 60_000, idleMs: 30_000, minHoldMs: 0 }, monitored: true, label: 'gate', project: 'proj-a',
    });
    w.t += 120_000;
    a.recordActivity(w.t, w.t - 100_000);
    assert.equal(sweepLedger({ ...w.opts }).length, 0);
    const st = status(w);
    const line = renderSharedResources(st, { now: w.t });
    assert.match(line, /app-e2e 1\/1: gate@proj-a [^;]*IDLE\? OVER/);
    assert.ok(line.includes(`resource-queue.mjs release ${a.id}`), 'the manual release command with the lease id');
    assert.match(line, /release a flagged one by hand: node ~\/\.claude\/agent-companion\/bin\/resource-queue\.mjs release [0-9a-f]{12}\.$/);
    assert.ok(line.length <= LINE_MAX_CHARS, `${line.length} chars`);
    // A status that carries only overTime.activity "idle" (no idleFlag) reads the same.
    const only = JSON.parse(JSON.stringify(st));
    for (const r of only.resources) for (const h of r.holders) h.idleFlag = null;
    assert.match(renderSharedResources(only, { now: w.t }), /IDLE\? OVER/);
    // Over time and still working: OVER only.
    const busy = JSON.parse(JSON.stringify(st));
    for (const r of busy.resources) for (const h of r.holders) { h.idleFlag = null; h.overTime.activity = 'active'; }
    const bl = renderSharedResources(busy, { now: w.t });
    assert.match(bl, /gate@proj-a \S+ OVER\./);
    assert.doesNotMatch(bl, /IDLE\?/);
    // A crowded line still fits, with the hint kept.
    for (let i = 0; i < 30; i += 1) busy.queue.push({ id: `q${i}`, label: `waiter-number-${i}`, project: 'some-long-project-name', waitedMs: 1000, blockedBy: ['app-e2e'] });
    const crowded = renderSharedResources(busy, { now: w.t });
    assert.ok(crowded.length <= LINE_MAX_CHARS);
    assert.match(crowded, /release a flagged one by hand: .* release [0-9a-f]{12}\.$/);
    a.release();
  } finally { w.done(); }
});

test('fail soft: a missing or corrupt ledger shows no line and no error', async () => {
  const base = mkdtempSync(join(tmpdir(), 'rl-bad-'));
  try {
    const missing = join(base, 'nope');
    const corrupt = join(base, 'corrupt');
    mkdirSync(corrupt);
    writeFileSync(join(corrupt, 'lease-deadbeef.json'), '{not json');
    writeFileSync(join(corrupt, 'ticket-deadbeef.json'), '\u0000\u0000');
    writeFileSync(join(corrupt, 'clears.jsonl'), 'garbage\n{"at":\n');
    for (const d of [missing, corrupt]) {
      const r = runHook('hooks/advisory-b.mjs', { session_id: 'rl-bad' }, { args: ['--event', 'session-start'], env: { CI_BUDGET_DIR: d } });
      assert.equal(r.status, 0);
      assert.doesNotMatch(ctxOf(r), /Shared resources/);
      assert.equal(r.stderr.trim(), '');
    }
    assert.equal(await sharedResourcesNote({ session_id: 'x' }, { status: { ok: false, error: 'boom' }, sigFile: sigFile() }), null);
    assert.equal(renderSharedResources(null), null);
    assert.equal(renderSharedResources({ ok: false }), null);
    assert.equal(renderSharedResources(undefined), null);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('a live holder flagged IDLE? shows it in the line and changes the signature', async () => {
  const w = makeWorld({ budget: 8 });
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, limits: { idleMs: 300_000, minHoldMs: 0 }, monitored: true, label: 'gate', project: 'proj-a' });
    const before = resourceSignature(status(w), w.t);
    w.t += 400_000;
    a.recordActivity(w.t, w.t - 350_000);
    const st = status(w);
    assert.match(renderSharedResources(st, { now: w.t }), /app-e2e 1\/1: gate@proj-a [^;]*IDLE\?/);
    assert.notEqual(resourceSignature(st, w.t), before);
    a.release();
  } finally { w.done(); }
});

test('a live holder with a stuck verdict shows STUCK (not IDLE?/OVER) and changes the signature', async () => {
  const w = makeWorld({ budget: 8 });
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, limits: { idleMs: 300_000, minHoldMs: 0 }, monitored: true, label: 'gate', project: 'proj-a' });
    w.t += 400_000;
    a.recordActivity(w.t, w.t - 350_000); // quiet on the probe: IDLE? alone
    const st = status(w);
    const before = resourceSignature(st, w.t);
    assert.match(renderSharedResources(st, { now: w.t }), /IDLE\?/);
    const h = st.resources.flatMap((r) => r.holders).find((x) => x.label === 'gate');
    h.stuck = { quietMs: 1_380_000, quietLimitMs: 900_000, heldMs: 1_800_000, expectedHoldMs: 1_200_000, signals: ['cpu', 'io'], by: 'io', policy: 'flag' };
    const line = renderSharedResources(st, { now: w.t });
    assert.match(line, /app-e2e 1\/1: gate@proj-a [^;]*STUCK 23m/);
    assert.doesNotMatch(line, /IDLE\?|OVER/);
    assert.notEqual(resourceSignature(st, w.t), before);
    a.release();
  } finally { w.done(); }
});

test('0.36.3: a queue entry waiting on cpu reads "for cpu (F free)", a queue wait reads "behind n)", and the cpu busy part shows only with cpu', () => {
  const machine = { cores: 32, busyCores: 22.2, externalCores: 19 };
  const base = { ok: true, resources: [{ name: 'box', held: 3, capacity: 16, holders: [] }], recentClears: [], reservations: [], machine };
  const st = {
    ...base,
    queue: [
      { id: 'a', label: 'head-e2e', waitedMs: 11 * 60_000, blockedBy: ['app-e2e', 'cpu'], cpuFree: 5.8 },
      { id: 'b', label: 'small-job', waitedMs: 9 * 60_000, blockedBy: ['queue', 'cpu'], behind: 1, cpuFree: 5.8 },
      { id: 'c', label: 'other-job', waitedMs: 9 * 60_000, blockedBy: ['queue'], behind: 1 },
    ],
  };
  const line = renderSharedResources(st, { now: 0, max: 600 });
  assert.match(line, /cpu 22\.2\/32 busy \(19 outside\)/);
  assert.match(line, /1\) head-e2e 11m for app-e2e\+cpu \(5\.8 free\)/);
  assert.match(line, /2\) small-job 9m behind 1\)\+cpu \(5\.8 free\)/);
  assert.match(line, /3\) other-job 9m behind 1\)/);
  const noCpu = renderSharedResources({ ...base, queue: [st.queue[2]] }, { now: 0, max: 600 });
  assert.doesNotMatch(noCpu, /busy/);
  assert.match(noCpu, /behind 1\)/);
});

// 0.36.7: the ALERT part, read from <ledger>/alerts-state.json.
const alertDir = (body) => {
  const d = mkdtempSync(join(tmpdir(), 'rl-alerts-'));
  if (body !== undefined) writeFileSync(join(d, 'alerts-state.json'), typeof body === 'string' ? body : JSON.stringify(body));
  return d;
};
const openRow = (kind, firstAt, summary = '') => ({ kind, firstAt, lastAt: firstAt, lastWrittenAt: firstAt, count: 1, summary });
const held = { ok: true, resources: [{ name: 'box', capacity: 16, held: 1, holders: [{ id: 'h1', label: 'run', ageMs: 5000 }] }], queue: [], recentClears: [] };

test('alerts: no file, empty file and corrupt file read as no alerts and never throw', () => {
  const now = Date.now();
  assert.deepEqual(readOpenAlerts(join(tmpdir(), 'rl-no-such-dir-xyz'), now), []);
  assert.deepEqual(readOpenAlerts(alertDir(''), now), []);
  assert.deepEqual(readOpenAlerts(alertDir('{not json'), now), []);
  assert.deepEqual(readOpenAlerts(alertDir({ v: 1, open: 'x' }), now), []);
  assert.deepEqual(readOpenAlerts(alertDir({ v: 1, open: { a: null, b: 5 } }), now), []);
  const line = renderSharedResources({ ...held, alerts: undefined }, { now });
  assert.ok(!line.includes('ALERT'));
});

test('alerts: one open alert shows in the line, in the signature, and alone it makes a line', async () => {
  const now = Date.now();
  const dir = alertDir({ v: 1, checkedAt: now, open: { freeze: openRow('freeze', now - 14 * 60_000, 'queue frozen') } });
  const al = readOpenAlerts(dir, now);
  assert.equal(al.length, 1);
  const st = { ok: true, resources: [], queue: [], recentClears: [], alerts: al };
  assert.equal(hasActivity(st, now), true);
  const line = renderSharedResources(st, { now });
  assert.match(line, /ALERT: freeze 14m \(resource-queue\.mjs status\)/);
  assert.notEqual(resourceSignature(st, now), '');
  const note = await sharedResourcesNote({ session_id: 'al1' }, { now, status: { ...st, alerts: undefined }, ledgerDir: dir, sigFile: sigFile(), leads: 0 });
  assert.match(note, /ALERT: freeze 14m/);
});

test('alerts: several, most severe first, at most two named plus +N, within 90 characters and the line budget', () => {
  const now = Date.now();
  const dir = alertDir({
    v: 1, checkedAt: now, open: {
      'long-wait': openRow('long-wait', now - 9 * 60_000),
      'outside-load': openRow('outside-load', now - 3 * 60_000, 'outside ~17 cores on 2 checks, 6 waiting, box 8/16'),
      freeze: openRow('freeze', now - 14 * 60_000),
      'reap:abc': openRow('reap', now - 60_000),
    },
  });
  const al = readOpenAlerts(dir, now);
  assert.deepEqual(al.map((a) => a.kind), ['freeze', 'outside-load', 'long-wait', 'reap']);
  const line = renderSharedResources({ ...held, alerts: al }, { now });
  const m = /ALERT: [^.]*\(resource-queue\.mjs status\)/.exec(line);
  assert.ok(m, line);
  assert.match(m[0], /^ALERT: freeze 14m, outside-load ~17 \+2 \(/);
  assert.ok(m[0].length <= 90);
  assert.ok(line.length <= LINE_MAX_CHARS, `length ${line.length}`);
});

test('alerts: a crowded line is clipped but keeps the alert part', () => {
  const now = Date.now();
  const holders = Array.from({ length: 12 }, (_, i) => ({ id: `h${i}`, label: `long-holder-label-${i}`, project: 'a-long-project', ageMs: 5000 }));
  const st = {
    ok: true, resources: [{ name: 'box', capacity: 16, held: 12, holders }], queue: [], recentClears: [],
    alerts: [{ key: 'freeze', kind: 'freeze', since: now - 60_000, lastAt: now, summary: '' }],
  };
  const line = renderSharedResources(st, { now });
  assert.ok(line.length <= LINE_MAX_CHARS, `length ${line.length}`);
  assert.match(line, /ALERT: freeze 60s/);
});

test('alerts: expired ones are hidden (reap event past its TTL, stale condition, explicit expiresAt)', () => {
  const now = Date.now();
  const dir = alertDir({
    v: 1, checkedAt: now, open: {
      'reap:old': openRow('reap', now - 16 * 60_000),
      'long-wait': openRow('long-wait', now - 3 * H),
      freeze: { ...openRow('freeze', now - 60_000), expiresAt: now - 1 },
    },
  });
  assert.deepEqual(readOpenAlerts(dir, now), []);
  const st = { ...held, alerts: [{ key: 'reap:old', kind: 'reap', since: now - 16 * 60_000, lastAt: now, summary: '' }] };
  assert.ok(!renderSharedResources(st, { now }).includes('ALERT'));
});

test('alerts: a time more than a minute ahead of the clock does not pin an alert as visible', () => {
  const now = Date.now();
  const future = (kind, at) => ({ kind, firstAt: at, lastAt: at, lastWrittenAt: at, count: 1, summary: '' });
  const dir = alertDir({ v: 1, checkedAt: now, open: {
    freeze: future('freeze', now + 3 * H),
    'reap:x': future('reap', now + 10 * 60_000),
    'reap:since-only': { ...future('reap', now + 10 * 60_000), lastAt: now }, // a repeat refreshes lastAt but keeps the old firstAt
    'long-wait': { ...future('long-wait', now - 60_000), lastAt: now + 5 * 60_000 },
  } });
  assert.deepEqual(readOpenAlerts(dir, now), []);
  // Within the slack (a few seconds of clock skew) an alert still shows.
  const near = alertDir({ v: 1, checkedAt: now, open: { freeze: future('freeze', now + 20_000) } });
  assert.deepEqual(readOpenAlerts(near, now).map((a) => a.kind), ['freeze']);
});

test('alerts: the signature changes when an alert opens or closes, not when its count changes', () => {
  const now = Date.now();
  const a = (count) => ({ ...held, alerts: [{ key: 'freeze', kind: 'freeze', since: now - 60_000, lastAt: now, count, summary: '' }] });
  assert.notEqual(resourceSignature(held, now), resourceSignature(a(1), now));
  assert.equal(resourceSignature(a(1), now), resourceSignature(a(5), now + 30_000));
});

test('alerts: an alert with nothing else reads cleanly, with no empty body before it', () => {
  const now = Date.now();
  const st = { ok: true, resources: [], queue: [], recentClears: [], alerts: [{ key: 'freeze', kind: 'freeze', since: now - 60_000, lastAt: now, summary: '' }] };
  const line = renderSharedResources(st, { now });
  assert.equal(line, 'Shared resources: ALERT: freeze 60s (resource-queue.mjs status).');
});

test('alerts: a row with no readable firstAt or lastAt counts as expired', () => {
  const now = Date.now();
  const dir = alertDir({
    v: 1, checkedAt: now, open: {
      none: { kind: 'freeze', count: 1, summary: '' },
      junk: { kind: 'freeze', firstAt: 'soon', lastAt: 'later', summary: '' },
      noFirst: { kind: 'freeze', lastAt: now, summary: '' },
      noLast: { kind: 'long-wait', firstAt: now - 60_000, summary: '' },
    },
  });
  assert.deepEqual(readOpenAlerts(dir, now), []);
  assert.deepEqual(readOpenAlerts(dir, now + 30 * 24 * H), []);
  const st = { ...held, alerts: [{ key: 'freeze', kind: 'freeze', summary: '' }] };
  assert.ok(!renderSharedResources(st, { now }).includes('ALERT'));
});
