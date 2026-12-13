// The true waiting reason (shown by status, status --json and the waiting job's own line) and "hold --until" covering the jobs a
// session queues later. Temp ledger, fake clock, no sleeps, nothing touches the real ledger. Admission itself is checked against
// decisions recorded from the code before the reason change (queue-fit-golden.json) over 768 queue states.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import './isolate.mjs';
import {
  acquireResources, resourceStatus, holdMine, resumeMine, formatResourceStatus, setTicketPause, setTicketOrder, MAX_PAUSE_MS,
} from '../scripts/ci-budget.mjs';
import { cli } from '../scripts/resource-queue.mjs';
import { states } from './queue-fit-states.mjs';

const MIN = 60_000;
const NO_RULES = { version: 1, resources: {}, classes: [], rules: [] };

function world(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rq-rh-'));
  const w = { dir, t: 1_700_000_000_000, gates: [], pid: 900, lines: [], busy: 0 };
  w.now = () => w.t;
  w.delay = () => new Promise((r) => { w.gates.push(r); });
  w.opts = (o = {}) => ({
    dir, now: w.now, delay: w.delay, sleep: () => {}, isAlive: () => true, sampler: () => w.busy,
    budget: 8, cores: 8, reserve: 0, staleMs: 1e12, rules: NO_RULES, env: {}, legacyDir: join(dir, 'legacy'), log: (l) => w.lines.push(l),
    registerExit: false, heartbeat: 'off', session: '', project: 'p', repo: 'r', worktree: dir,
    freemem: () => 64 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, ...extra, ...o,
  });
  w.start = (o = {}) => {
    w.t += 10; w.pid += 1;
    const s = { done: false, lease: null, pid: w.pid };
    s.promise = acquireResources(w.opts({ pid: w.pid, ...o })).then((l) => { s.done = true; s.lease = l; return l; });
    return s;
  };
  w.tick = async () => {
    for (const r of w.gates.splice(0)) r();
    await new Promise((r) => { setImmediate(r); });
    await new Promise((r) => { setImmediate(r); });
  };
  w.status = (o = {}) => resourceStatus(w.opts(o));
  w.entry = (s) => w.status({ sweep: false }).queue.find((q) => q.pid === s.pid);
  w.idOf = (s) => w.entry(s)?.id;
  w.files = (re) => readdirSync(dir).filter((n) => re.test(n));
  w.done = () => rmSync(dir, { recursive: true, force: true });
  return w;
}

// ---------------------------------------------------------------- admission does not change

test('admission decisions are the same as before the reason change, over 768 queue states', async () => {
  const golden = JSON.parse(readFileSync(new URL('./queue-fit-golden.json', import.meta.url), 'utf8'));
  let n = 0;
  for (const s of states()) {
    const { decision, shown } = await s.run();
    assert.deepEqual(decision, golden[s.name], s.name);
    // The shown reasons are a view of the real ones: none made up, none shown when nothing keeps the job out.
    assert.equal(shown.length === 0, decision.reasons.length === 0, s.name);
    n += 1;
  }
  assert.equal(n, Object.keys(golden).length);
});

// ---------------------------------------------------------------- the true reason

test('a job that fails its own box test says so, not "behind"; behind only when the order is all that is left', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ box: 8, pid: 899 }));
    const head = w.start({ box: 4 });
    const me = w.start({ box: 1 });
    w.busy = 0;
    const st = w.status({ sweep: false, sample: true });
    const mine = st.queue.find((q) => q.pid === me.pid);
    assert.match(mine.blockedReason, /box:1 wanted, 0 available of 8/);
    assert.doesNotMatch(mine.blockedReason, /queued behind/);
    assert.equal(mine.behind, undefined);
    assert.ok(!mine.blockedBy.includes('queue'));
    // Same words in the text status and in the line the job prints.
    assert.match(formatResourceStatus(st), /why: box:1 wanted, 0 available of 8/);
    await w.tick();
    assert.match(w.lines.at(-1), /waiting, position 2 of 2 \(needs box:1\): box:1 wanted, 0 available of 8/);
    assert.doesNotMatch(w.lines.at(-1), /queued behind/);
    holder.release(); await w.tick();
    // Box now free: the head goes, and nothing but the order is left for the job behind it only if it still fits behind it.
    head.lease?.release();
    await w.tick();
    me.lease?.release();
  } finally { w.done(); }
});

test('behind job N is said only when nothing else keeps the job out', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ box: 2, pid: 899 }));
    const head = w.start({ box: 8, resources: { r: 1 } }); // cannot start: 2 of 8 are held
    const me = w.start({ box: 1, resources: { r: 1 } }); // fits by itself, but shares the lane with the head: strict order
    const mine = w.status({ sweep: false, sample: true }).queue.find((q) => q.pid === me.pid);
    assert.match(mine.blockedReason, /^queued behind pid \d+ \(box, r\)/);
    assert.doesNotMatch(mine.blockedReason, /wanted/);
    holder.release(); await w.tick(); head.lease?.release(); await w.tick(); me.lease?.release();
  } finally { w.done(); }
});

test('a head the operator moved is said to be moved by you, not to have waited long', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    const b = w.start({ resources: { r: 1 } });
    holder.release();
    // Free the slot without polling a, then move a to the front and look at b.
    setTicketOrder(w.opts(), w.idOf(a), { front: true });
    assert.match(w.entry(b).blockedReason, /queued behind pid \d+ \(r\) \(moved to the front by you; it goes first\)|moved to the front by you; waits on/);
    assert.doesNotMatch(w.entry(b).blockedReason, /aging limit|aged/);
    await w.tick(); a.lease?.release(); await w.tick(); b.lease?.release();
  } finally { w.done(); }
});

test('with no cpu sample at hand nothing is said about cores', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ box: 2, pid: 899 }));
    w.busy = 8; // would fail the cpu test if it were sampled
    const head = w.start({ box: 4 });
    const me = w.start({ box: 1 });
    const text = w.entry(me).blockedReason; // status without a sample: external is unknown
    assert.doesNotMatch(text, /cpu/);
    holder.release(); await w.tick(); head.lease?.release(); await w.tick(); me.lease?.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- hold --until covers later jobs

test('hold --until: a job the session queues later is paused until the same time; resume lifts it; the operator\'s pause stays', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const first = w.start({ resources: { r: 1 }, session: 'sess-a' });
    const until = w.t + 30 * MIN;
    const h = holdMine(w.opts({ session: 'sess-a', until }));
    assert.deepEqual([h.ok, h.covers, h.until], [true, true, until]);
    const file = join(w.dir, 'hold-sess-a.json');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).until, until);
    const later = w.start({ resources: { r: 1 }, session: 'sess-a' });
    const other = w.start({ resources: { r: 1 }, session: 'sess-b' });
    const nosess = w.start({ resources: { r: 1 } });
    assert.equal(w.entry(later).paused, true);
    assert.equal(w.entry(later).pausedUntil, until, 'the same end time');
    assert.equal(w.entry(later).pausedBy, 'sess-a');
    assert.equal(w.entry(other).paused, false, 'another session is not covered');
    assert.equal(w.entry(nosess).paused, false, 'a job without a session is not covered');
    // The operator pauses a covered job in the app: resume leaves it.
    const opId = w.idOf(later);
    setTicketPause(w.opts(), opId);
    const lateTwo = w.start({ resources: { r: 1 }, session: 'sess-a' });
    assert.equal(w.entry(lateTwo).paused, true);
    const back = resumeMine(w.opts({ session: 'sess-a' }));
    assert.equal(back.lifted, true);
    assert.equal(existsSync(file), false, 'resume removes the file');
    assert.equal(w.entry(first).paused, false);
    assert.equal(w.entry(lateTwo).paused, false);
    assert.equal(w.entry(later).pausedBy, 'operator', 'the operator\'s pause is not lifted');
    const afterResume = w.start({ resources: { r: 1 }, session: 'sess-a' });
    assert.equal(w.entry(afterResume).paused, false, 'no hold file: a new job is not paused');
    for (const s of [first, later, other, nosess, lateTwo, afterResume]) s.promise.catch(() => {});
    holder.release();
  } finally { w.done(); }
});

test('hold without --until is as before: no file, later jobs are not covered', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 }, session: 'sess-a' });
    const h = holdMine(w.opts({ session: 'sess-a' }));
    assert.deepEqual([h.ok, h.covers, h.ids.length], [true, false, 1]);
    assert.deepEqual(w.files(/^hold-/), []);
    assert.ok(h.until <= w.t + MAX_PAUSE_MS);
    const b = w.start({ resources: { r: 1 }, session: 'sess-a' });
    assert.equal(w.entry(b).paused, false);
    for (const s of [a, b]) s.promise.catch(() => {});
    holder.release();
  } finally { w.done(); }
});

test('a hold file past its time is removed by the next command that meets it, and covers nothing', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    holdMine(w.opts({ session: 'sess-a', until: w.t + 5 * MIN }));
    assert.equal(w.files(/^hold-/).length, 1);
    w.t += 6 * MIN;
    const a = w.start({ resources: { r: 1 }, session: 'sess-a' });
    assert.equal(w.entry(a).paused, false);
    assert.deepEqual(w.files(/^hold-/), [], 'the job that queued met it and removed it');
    holdMine(w.opts({ session: 'sess-b', until: w.t + 5 * MIN }));
    w.t += 6 * MIN;
    const st = w.status({ sweep: true });
    assert.deepEqual(st.holds, []);
    assert.deepEqual(w.files(/^hold-/), [], 'status removed the expired file');
    a.promise.catch(() => {});
    holder.release();
  } finally { w.done(); }
});

test('status shows one line per active hold; the command output says what it covers and that sessionless jobs are not', async () => {
  const w = world();
  try {
    const out = [];
    const env = { CLAUDE_CODE_SESSION_ID: 'sess-hold-x' };
    const run = (argv) => cli(argv, { out: (l) => out.push(l), err: (l) => out.push(l), env, rules: NO_RULES, ledger: w.opts({ session: 'sess-hold-x' }) });
    assert.equal(await run(['hold', '--until', '30m']), 0);
    assert.match(out.at(-1), /^held 0 of your queued entries and every job this session queues until .*Z; they keep their place and are passed over \(jobs started without a session id are not covered\)\. Undo with: resume/);
    const st = w.status({ sweep: false });
    assert.equal(st.holds.length, 1);
    assert.equal(st.holds[0].session, 'sess-hold-x');
    const lines = formatResourceStatus(st).split('\n').filter((l) => l.startsWith('Hold:'));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^Hold: session sess-hol holds the jobs it queues until \d\d:\d\d UTC \(resume lifts it\)$/);
    assert.equal(await run(['hold']), 0);
    assert.doesNotMatch(out.at(-1), /every job/, 'without --until: today\'s sentence');
    assert.equal(await run(['resume']), 0);
    assert.match(out.at(-1), /resumed 0 of your queued entries; jobs this session queues later are no longer held/);
    assert.equal(w.status({ sweep: false }).holds.length, 0);
  } finally { w.done(); }
});

test('an older runner\'s files are untouched: the hold file is ignored by readers that do not know it', () => {
  const w = world();
  try {
    writeFileSync(join(w.dir, 'hold-sess-a.json'), JSON.stringify({ by: 'sess-a', at: w.t, until: w.t + MIN }));
    const st = w.status({ sweep: false });
    assert.equal(st.ok, true);
    assert.deepEqual(st.queue, []);
    assert.deepEqual(st.leases ?? [], []);
  } finally { w.done(); }
});
