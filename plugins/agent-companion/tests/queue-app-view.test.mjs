// Queue app, stage 1: buildQueueView turns the resource queue status into what the page draws, and the page
// files stay inside the strict Content-Security-Policy (no inline script or style, no innerHTML, no outside address).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import './isolate.mjs';
import { buildQueueView, createFullLatch, freeCoresOf } from '../scripts/lib/queue-app/view.mjs';

const NOW = 1_800_000_000_000;

const holder = (id, label, units, extra = {}) => ({
  id, kind: 'run', pid: 100 + units, alive: true, label, project: 'shop-app', repo: 'r', session: `sess-${id}`, worktree: `/work/${id}`,
  units, startedAt: NOW - 120000, heartbeatAt: NOW - 4000, heartbeatAgeMs: 4000, idleMs: null, stale: null, ...extra,
});
const ticket = (position, id, label, wants, extra = {}) => ({
  position, id, kind: 'run', pid: 500 + position, alive: true, label, project: 'shop-app', repo: 'r', session: `sess-${id}`, worktree: `/work/${id}`,
  wants, createdAt: NOW - 60000, heartbeatAt: NOW - 3000, blockedBy: [], blockedReason: '', paused: false, pausedUntil: null, ...extra,
});
const status = (over = {}) => ({
  schema: 'resource-queue-status', schemaVersion: 1, ok: true, generatedAt: NOW,
  machine: { cores: 32, busyCores: 20, oursCores: 8, outsideCores: 12 },
  resources: [{ name: 'box', capacity: 16, held: 0, free: 16, holders: [] }],
  queue: [], ...over,
});
const view = (s, extra = {}) => buildQueueView({ status: s, now: NOW, ...extra });

test('an empty queue gives empty lists and a free box', () => {
  const v = view(status());
  assert.equal(v.v, 1);
  assert.equal(v.ok, true);
  assert.equal(v.error, null);
  assert.equal(v.at, NOW);
  assert.deepEqual(v.box, { capacity: 16, held: 0, lost: null, free: 16 });
  assert.deepEqual(v.running, []);
  assert.deepEqual(v.waiting, []);
  assert.deepEqual(v.named, []);
});

test('a running job carries its slots, named slots and last sign of life', () => {
  const s = status({
    resources: [
      { name: 'box', capacity: 16, held: 4, free: 12, holders: [holder('a', 'shop-app browser tests', 4, { idleMs: 2500 })] },
      { name: 'app-e2e', capacity: 1, held: 1, free: 0, holders: [holder('a', 'shop-app browser tests', 1, { idleMs: 2500 })] },
    ],
  });
  const v = view(s);
  assert.equal(v.running.length, 1);
  const j = v.running[0];
  assert.equal(j.id, 'a');
  assert.equal(j.label, 'shop-app browser tests');
  assert.equal(j.project, 'shop-app');
  assert.deepEqual(j.resources, { box: 4, 'app-e2e': 1 });
  assert.equal(j.state, 'running');
  assert.equal(j.startedAt, NOW - 120000);
  assert.equal(j.idleMs, 2500);
  assert.equal(j.pid, 104);
  assert.equal(j.paused, false);
  assert.deepEqual(j.blockedBy, []);
  assert.equal(v.box.held, 4);
});

test('named slots list their holders by name', () => {
  const s = status({
    resources: [
      { name: 'box', capacity: 16, held: 1, free: 15, holders: [holder('a', 'unit tests', 1)] },
      { name: 'app-e2e', capacity: 1, held: 1, free: 0, holders: [holder('a', 'unit tests', 1)] },
    ],
  });
  assert.deepEqual(view(s).named, [{ name: 'app-e2e', capacity: 1, held: 1, holders: [{ label: 'unit tests', project: 'shop-app' }] }]);
});

test('a stale holder and a stuck holder say so in the state', () => {
  const s = status({
    resources: [{ name: 'box', capacity: 16, held: 2, free: 14, holders: [holder('a', 'one', 1, { stale: 'process is gone' }), holder('b', 'two', 1, { stuck: { quietMs: 1 } })] }],
  });
  const states = Object.fromEntries(view(s).running.map((j) => [j.id, j.state]));
  assert.deepEqual(states, { a: 'stale', b: 'stuck' });
});

test('waiting: next in line, and a plain wait in line', () => {
  const v = view(status({ queue: [ticket(1, 'q1', 'lint', { box: 2 }), ticket(2, 'q2', 'types', { box: 1 })] }));
  assert.equal(v.waiting.length, 2);
  assert.equal(v.waiting[0].state, 'waiting');
  assert.equal(v.waiting[0].queuedAt, NOW - 60000);
  assert.equal(v.waiting[0].position, 1);
  assert.equal(v.waiting[0].idleMs, 3000);
  assert.deepEqual(v.waiting[0].blockedBy, ['Next in line; the slots and cores it needs are free, so it should start in a moment.']);
  assert.deepEqual(v.waiting[1].blockedBy, ['Waiting its turn in line.']);
});

test('waiting on a named slot names the holder in plain words', () => {
  const s = status({
    resources: [
      { name: 'box', capacity: 16, held: 4, free: 12, holders: [holder('a', 'shop-app browser tests', 4)] },
      { name: 'app-e2e', capacity: 1, held: 1, free: 0, holders: [holder('a', 'shop-app browser tests', 1)] },
    ],
    queue: [ticket(1, 'q1', 'second shard', { box: 2, 'app-e2e': 1 }, { blockedBy: ['app-e2e'], blockedReason: 'app-e2e 1/1 held by x' })],
  });
  assert.deepEqual(view(s).waiting[0].blockedBy, ['Waiting for the app-e2e slot, held by shop-app browser tests.']);
});

test('waiting on the box says how many slots and how many are free', () => {
  const s = status({
    resources: [{ name: 'box', capacity: 16, held: 13, free: 3, holders: [] }],
    queue: [ticket(1, 'q1', 'type check', { box: 6 }, { blockedBy: ['box'], blockedReason: 'box:6 wanted, 3 available of 16 (13 held, outside load ~2 cores; 1 count against the budget after 16 cores of headroom)' })],
  });
  assert.deepEqual(view(s).waiting[0].blockedBy, ['Waiting for 6 slots in the box: 3 free of 16.']);
});

test('waiting on free CPU and on memory', () => {
  const s = status({
    queue: [
      ticket(1, 'q1', 'lint', { box: 3 }, { blockedBy: ['cpu'], cpuFree: 1.2, blockedReason: 'cpu 3 wanted (declared), 1.2 free (28 cores busy of 32)' }),
      ticket(2, 'q2', 'image', { box: 2 }, { blockedBy: ['ram'], blockedReason: 'RAM 3000 MB needed, 1200 MB free after a 6144 MB reserve and 0 MB still ramping up' }),
    ],
  });
  const w = view(s).waiting;
  assert.deepEqual(w[0].blockedBy, ['Waiting for free processor cores: it needs about 3 and 1.2 are free. 28 of 32 cores are busy.']);
  assert.deepEqual(w[1].blockedBy, ['Waiting for memory: it needs 2.9 GB and 1.2 GB is free.']);
});

test('waiting behind another ticket names it, also an aged head', () => {
  const s = status({
    queue: [
      ticket(1, 'q1', 'type check', { box: 6 }),
      ticket(2, 'q2', 'api tests', { box: 2 }, { blockedBy: ['box'], blockedReason: 'queued behind pid 501 (box)' }),
      ticket(3, 'q3', 'docs', { box: 1 }, { blockedBy: ['queue'], blockedReason: 'queued behind pid 501 (box) (waited past the aging limit, nothing goes ahead)' }),
    ],
  });
  const w = view(s).waiting;
  assert.deepEqual(w[1].blockedBy, ['Waiting its turn behind type check, which needs the same box slots.']);
  assert.deepEqual(w[2].blockedBy, ['Waiting behind type check, which has waited a long time and goes first.']);
});

test('a reserved slot says so and the ticket keeps its place', () => {
  const s = status({ queue: [ticket(1, 'q1', 'e2e', { box: 2 }, { blockedBy: ['box'], blockedReason: 'box is reserved for group "release" until 09:30Z; this request names no group and keeps its place' })] });
  assert.match(view(s).waiting[0].blockedBy[0], /^Kept back: box is reserved for the "release" group/);
});

test('paused: state, flag and time left', () => {
  const s = status({ queue: [
    ticket(1, 'q1', 'nightly', { box: 1 }, { paused: true, pausedUntil: NOW + 25 * 60000, blockedBy: ['hold'], blockedReason: 'paused by "hold"' }),
    ticket(2, 'q2', 'weekly', { box: 1 }, { paused: true, blockedBy: ['hold'] }),
  ] });
  const w = view(s).waiting;
  assert.equal(w[0].state, 'paused');
  assert.equal(w[0].paused, true);
  assert.match(w[0].blockedBy[0], /^Paused for another 25 min/);
  assert.match(w[1].blockedBy[0], /^Paused\. It will not start until someone resumes it\./);
});

test('a dead requester is said plainly', () => {
  const v = view(status({ queue: [ticket(1, 'q1', 'gone', { box: 1 }, { alive: false })] }));
  assert.ok(v.waiting[0].blockedBy.some((t) => /process has gone/.test(t)));
});

test('cpu: busy cores, core count and the outside part', () => {
  assert.deepEqual(view(status()).cpu, { busy: 20, cores: 32, outside: 12 });
  const own = view(status({ machine: { cores: 8, busyCores: null, oursCores: 3 } }), { busyCores: 6.04, cores: 16 });
  assert.deepEqual(own.cpu, { busy: 6, cores: 16, outside: 3 });
  const unknown = view(status({ machine: { cores: 8, busyCores: null } }));
  assert.deepEqual(unknown.cpu, { busy: null, cores: 8, outside: null });
});

test('a failed status gives ok false, a plain error and no rows', () => {
  const v = view({ ok: false, error: 'ledger folder not readable', resources: [], queue: [] });
  assert.equal(v.ok, false);
  assert.equal(v.error, 'The queue could not be read: ledger folder not readable');
  assert.deepEqual([v.running, v.waiting, v.named], [[], [], []]);
  assert.deepEqual(v.box, { capacity: null, held: null, lost: null, free: null });
  assert.equal(view(null).ok, false);
  assert.equal(view(undefined).ok, false);
  assert.equal(view('nope').ok, false);
});

test('missing and odd fields never throw', () => {
  assert.doesNotThrow(() => buildQueueView());
  assert.doesNotThrow(() => view({ ok: true, resources: [null, 5, { name: 'box' }, { name: 'x', holders: [null, {}] }], queue: [null, {}, { wants: 'x', blockedBy: 'y' }] }));
  const v = view({ ok: true, resources: [{ name: 'box', capacity: 16, held: 3 }], queue: [{}] });
  assert.equal(v.box.free, 13);
  assert.equal(v.waiting.length, 1);
  assert.equal(v.waiting[0].label, '');
  assert.equal(v.waiting[0].position, 1);
  assert.equal(view({ ok: true }).ok, false);
  const t = buildQueueView({ status: status() });
  assert.equal(t.at, null);
});

test('no private data or secrets leak into the plain sentences', () => {
  const s = status({ queue: [ticket(1, 'q1', 'a', { box: 1 }, { blockedBy: ['box'], blockedReason: 'queued behind pid 999 (box)' })] });
  const text = view(s).waiting[0].blockedBy.join(' ');
  assert.doesNotMatch(text, /pid \d/);
});

// ---- the page files ----

const pageDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'lib', 'queue-app', 'page');
const files = Object.fromEntries(['index.html', 'app.css', 'app.js'].map((f) => [f, readFileSync(join(pageDir, f), 'utf8')]));

test('the page files hold no inline script, inline style, innerHTML or outside address', () => {
  const html = files['index.html'];
  const inlineScripts = [...html.matchAll(/<script\b([^>]*)>/gi)].filter((m) => !/\bsrc=/.test(m[1]));
  assert.equal(inlineScripts.length, 0, 'inline <script>');
  assert.doesNotMatch(html, /<style\b/i, 'inline <style>');
  assert.doesNotMatch(html, /\sstyle\s*=/i, 'style attribute');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'event handler attribute');
  assert.doesNotMatch(html, /javascript:/i);
  for (const [name, text] of Object.entries(files)) {
    assert.doesNotMatch(text, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|setAttribute\(\s*['"]style/, `${name}: HTML injection or style attribute`);
    assert.doesNotMatch(text, /\bcssText\b/, `${name}: cssText`);
    assert.doesNotMatch(text, /https?:\/\//i, `${name}: outside address`);
    assert.doesNotMatch(text, /(?:src|href)\s*=\s*["']\/\//i, `${name}: protocol-relative address`);
    assert.doesNotMatch(text, /@import|url\(\s*['"]?(?:https?:|\/\/|data:)/i, `${name}: outside stylesheet or data address`);
  }
  // every file the page names is one of the three it ships
  for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert.ok(['app.css', 'app.js'].includes(m[1]), `unexpected file ${m[1]}`);
});

// ---------------------------------------------------------------- stage 1 join: cores in the reasons, slots lost, clean labels

test('a first waiting job that waits for cores says so, with the busy cores, and never "should start in a moment"', () => {
  const s = status({
    machine: { cores: 32, busyCores: 27, oursCores: 8, outsideCores: 19, externalCores: 19, liveCapacity: true },
    resources: [{ name: 'box', capacity: 16, held: 8, free: 8, holders: [holder('a', 'shop-app suite', 8)] }],
    queue: [ticket(1, 'w', 'shop-app lint', { box: 4 }, {
      blockedBy: ['cpu'], cpuFree: 1.5, blockedReason: 'cpu 4 wanted (declared), 1.5 free (27 cores busy of 32, 3.5 kept idle, 0 promised to jobs still starting)',
    })],
  });
  const w = view(s).waiting[0];
  assert.match(w.blockedBy[0], /processor cores/);
  assert.match(w.blockedBy[0], /27 of 32 cores are busy/);
  assert.doesNotMatch(w.blockedBy.join(' '), /moment/);
});

test('with no cpu reading the first job does not claim cores are free', () => {
  const s = status({ machine: { cores: 32 }, queue: [ticket(1, 'w', 'shop-app lint', { box: 4 })] });
  const text = view(s).waiting[0].blockedBy[0];
  assert.doesNotMatch(text, /moment/);
  assert.match(text, /not measured/);
  const measured = view(status({ queue: [ticket(1, 'w', 'shop-app lint', { box: 4 })] })).waiting[0].blockedBy[0];
  assert.match(measured, /should start/);
});

test('slots lost to outside work follow the queue rule: only the outside cores above the headroom count', () => {
  const base = { resources: [{ name: 'box', capacity: 16, held: 6, free: 10, holders: [] }] };
  // 32 cores, budget 16: 16 cores of headroom. 18 outside cores -> 2 slots lost.
  let v = view(status({ ...base, machine: { cores: 32, busyCores: 24, externalCores: 18, liveCapacity: true } }));
  assert.deepEqual(v.box, { capacity: 16, held: 6, lost: 2, free: 8 });
  // within the headroom nothing is lost
  v = view(status({ ...base, machine: { cores: 32, busyCores: 20, externalCores: 14, liveCapacity: true } }));
  assert.deepEqual(v.box, { capacity: 16, held: 6, lost: 0, free: 10 });
  // never more than what is not held
  v = view(status({ ...base, machine: { cores: 32, busyCores: 32, externalCores: 31, liveCapacity: true } }));
  assert.deepEqual(v.box, { capacity: 16, held: 6, lost: 10, free: 0 });
  // not sampled: lost is not known, free stays the plain figure
  v = view(status({ ...base, machine: { cores: 32 } }));
  assert.deepEqual(v.box, { capacity: 16, held: 6, lost: null, free: 10 });
});

test('labels left over from a shell command become one clean line', () => {
  const lbl = (label) => view(status({
    resources: [{ name: 'box', capacity: 16, held: 1, free: 15, holders: [holder('a', label, 1)] }],
  })).running[0].label;
  assert.equal(lbl('"shop-app tests"'), 'shop-app tests');
  assert.equal(lbl('shop-app\r\n  tests\nrun'), 'shop-app tests run');
  assert.equal(lbl('\\"shop-app tests\\"'), 'shop-app tests');
  assert.equal(lbl("'it\\'s'"), "it's");
  assert.equal(lbl('say "hi" now'), 'say "hi" now'); // inner quotes of a real phrase stay
  assert.equal(lbl('x'.repeat(400)).length, 160);
  const w = view(status({ queue: [ticket(1, 'w', 'a\nb "c"', { box: 1 })] })).waiting[0];
  assert.equal(w.label, 'a b "c"');
});

// ---------------------------------------------------------------- polish: the machine is the limit, labels, wording

const fullStatus = (busy, outside, over = {}) => status({
  machine: { cores: 32, busyCores: busy, oursCores: busy - outside, outsideCores: outside, externalCores: outside, liveCapacity: true },
  resources: [{ name: 'box', capacity: 16, held: 4, free: 12, holders: [holder('a', 'shop-app suite', 4, { ageMs: 300_000 })] }],
  queue: [ticket(1, 'w', 'shop-app lint', { box: 4 }), ticket(2, 'x', 'shop-app e2e', { box: 4 })], ...over,
});
const LIMIT = 28.5; // a load limit as the queue computes it for 32 cores (overloadThreshold)

test('the machine-full line comes from the free cores: limit - busy - promised, and says the figures', () => {
  const v = view(fullStatus(29.8, 24.2), { loadLimit: LIMIT });
  assert.equal(v.full.text, 'The machine is full: 29.8 of 32 cores busy, 24.2 of them outside the queue. New jobs start when there is room again.');
  assert.equal(freeCoresOf(fullStatus(29.8, 24.2), { loadLimit: LIMIT, busy: 29.8, now: NOW }), -1.3);
  // room for a job: no line
  assert.equal(view(fullStatus(20, 12), { loadLimit: LIMIT }).full, null);
  // not known (no limit): no line, and no guess
  assert.equal(view(fullStatus(29.8, 24.2)).full, null);
  // nothing waits: nothing to say
  assert.equal(view(fullStatus(29.8, 24.2, { queue: [] }), { loadLimit: LIMIT }).full, null);
});

test('cores promised to jobs that are still starting count against the room (evaluateFit: cpuRoom)', () => {
  const starting = holder('s', 'shop-app build', 4, { ageMs: 20_000, bound: false, declared: 4, expected: { cpu: 6, ramMb: 0 }, measured: { cpu: 1, warm: false, fresh: false } });
  const s = fullStatus(25, 10, { resources: [{ name: 'box', capacity: 16, held: 4, free: 12, holders: [starting] }] });
  assert.equal(freeCoresOf(s, { loadLimit: LIMIT, busy: 25, now: NOW }), -1.5); // 28.5 - 25 - (6 - 1)
  const settled = holder('s', 'shop-app build', 4, { ageMs: 20_000, bound: false, declared: 4, measured: { cpu: 5, warm: true, fresh: true } });
  assert.equal(freeCoresOf(fullStatus(25, 10, { resources: [{ name: 'box', capacity: 16, held: 4, free: 12, holders: [settled] }] }), { loadLimit: LIMIT, busy: 25, now: NOW }), 3.5);
});

test('the full line goes away only after two readings in a row with room', () => {
  const latch = createFullLatch();
  const read = (busy) => view(fullStatus(busy, 5), { loadLimit: LIMIT, latch }).full !== null;
  assert.equal(read(29), true);
  assert.equal(read(20), true, 'one reading with room is not enough');
  assert.equal(read(29), true, 'and the count starts again');
  assert.equal(read(20), true);
  assert.equal(read(20), false, 'two in a row');
  assert.equal(read(20), false);
  assert.equal(read(29), true, 'a reading without room brings it back at once');
});

test('a reading that cannot say keeps the line as it was', () => {
  const latch = createFullLatch();
  assert.equal(latch.update(true), true);
  assert.equal(latch.update(null), true);
  assert.equal(latch.update(false), true);
  assert.equal(latch.update(false), false);
});

test('labels with a quote left over and a piped tail from a shell command are cleaned', () => {
  const lbl = (label) => view(status({
    resources: [{ name: 'box', capacity: 16, held: 1, free: 15, holders: [holder('a', label, 1)] }],
  })).running[0].label;
  assert.equal(lbl('shop-app tests run-$n.log" | head -8'), 'shop-app tests run-$n.log');
  assert.equal(lbl('node --test tests/a.test.mjs | tail -20'), 'node --test tests/a.test.mjs');
  assert.equal(lbl('npm test 2>&1 | grep'), 'npm test 2>&1');
  assert.equal(lbl('shop-app lint"'), 'shop-app lint');
  assert.equal(lbl('`shop-app lint'), 'shop-app lint');
  assert.equal(lbl('a | b'), 'a | b', 'a cut that leaves nothing meaningful is not made');
  assert.equal(lbl('run "a b" now'), 'run "a b" now');
  assert.equal(lbl('say "a" || echo "b"'), 'say "a" || echo "b"', 'a double bar is not a pipe');
});

test('the view carries the operator stop while it lasts, with the count the stop does not cover', () => {
  assert.equal(view(status()).stop, null);
  const on = view(status({ stop: { at: NOW - 1000, until: NOW + 600000, notCovered: 2 } })).stop;
  assert.equal(on.until, NOW + 600000);
  assert.equal(on.notCovered, 2);
  assert.equal(view(status({ stop: { at: NOW - 1000, until: NOW + 600000 } })).stop.notCovered, 0);
  assert.equal(view(status({ stop: { at: NOW - 9000, until: NOW - 1 } })).stop, null, 'a stop that has run out is not shown');
});

test('a ticket held by the operator stop says when new jobs start again, not "the stop slot"', () => {
  const until = new Date(2030, 0, 1, 18, 34).getTime();
  const expected = `New jobs are stopped until ${new Date(until).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.`;
  const s = status({
    queue: [ticket(1, 'q1', 'type check', { box: 2 }, { blockedBy: ['stop'], blockedReason: 'stop 1/1 held by operator' })],
    stop: { at: NOW - 1000, until: NOW + 60000, notCovered: 0 },
  });
  const noClock = view(s).waiting[0].blockedBy;
  assert.match(noClock[0], /^New jobs are stopped until \d{1,2}:\d{2} [AP]M\.$/);
  const s2 = { ...s, stop: { at: NOW - 1000, until: NOW + 60000, notCovered: 0 } };
  assert.equal(view(s2).waiting[0].blockedBy.length, 1);
  assert.doesNotMatch(noClock.join(' '), /stop slot/);
  assert.equal(expected.startsWith('New jobs are stopped until'), true);
});

// ---------------------------------------------------------------- what a running job can be asked to do

const NO_CTL = "This job was started by a version that can't be stopped or slowed down here.";
const ctl = (over = {}) => ({ state: 'running', can: { cancel: true, slow: true }, why: { cancel: null, slow: null }, slow: false, left: [], ...over });
const runOne = (control, extra = {}) => view(status({ resources: [{ name: 'box', capacity: 16, held: 2, free: 14, holders: [holder('a', 'unit tests', 2, { ...(control ? { control } : {}), ...extra })] }] })).running[0].control;

test('a job with no control record cannot be stopped or slowed down, and says so', () => {
  const c = runOne(null);
  assert.deepEqual(c.can, { cancel: false, slow: false, normal: false });
  assert.equal(c.why.cancel, NO_CTL);
  assert.equal(c.why.slow, NO_CTL);
  assert.equal(c.label, '');
});

test('a job that runs normally can be cancelled and slowed down', () => {
  const c = runOne(ctl());
  assert.deepEqual(c.can, { cancel: true, slow: true, normal: false });
  assert.deepEqual(c.why, { cancel: '', slow: '' });
  assert.equal(c.label, '');
  assert.deepEqual(c.notes, []);
});

test('a slowed job says "Slowed down" and offers normal speed, not slow down', () => {
  const c = runOne(ctl({ slow: true }));
  assert.equal(c.label, 'Slowed down');
  assert.deepEqual(c.can, { cancel: true, slow: false, normal: true });
});

test('a job that is cancelling says "Cancelling", offers nothing, and names what could not be ended and what is left alone', () => {
  const c = runOne(ctl({ state: 'cancelling', slow: true, left: [{ pid: 4, name: 'node.exe' }, { pid: 5, name: 'node.exe' }], spared: [{ pid: 9, name: 'gradle', why: 'protected' }] }));
  assert.equal(c.label, 'Cancelling');
  assert.equal(c.cancelling, true);
  assert.deepEqual(c.can, { cancel: false, slow: false, normal: false });
  assert.deepEqual(c.notes, ['gradle keeps running; other jobs may use it.', 'Still running: node.exe.']);
});

test('each why code from the wrapper gives its own plain sentence, and an unknown one a general one, never the code', () => {
  const sentence = (code) => runOne(ctl({ can: { cancel: false, slow: false }, why: { cancel: code, slow: code } })).why.cancel;
  assert.equal(sentence('no-job'), "The queue can't see all processes of this job, so it can't be stopped or slowed down here.");
  assert.equal(sentence('not-windows'), 'Stopping or slowing down a running job works only on Windows.');
  assert.equal(sentence('no-reading'), 'Its processes could not be read. Nothing was ended.');
  assert.equal(sentence('no-slow'), "The queue can't change the speed of this job.");
  assert.equal(sentence('brand-new-code'), "The queue can't stop or slow down this job.");
  assert.equal(sentence(null), "The queue can't stop or slow down this job.");
  const split = runOne(ctl({ can: { cancel: true, slow: false }, why: { cancel: null, slow: 'no-slow' } }));
  assert.equal(split.can.cancel, true);
  assert.equal(split.why.slow, "The queue can't change the speed of this job.");
});

test('a cancel that was refused for lack of a reading says so and the job can be asked again', () => {
  const c = runOne(ctl({ state: 'refused' }));
  assert.deepEqual(c.notes, ['Its processes could not be read. Nothing was ended.']);
  assert.equal(c.can.cancel, true);
});

test('a stale job has no controls and says why', () => {
  const c = runOne(ctl(), { stale: 'heartbeat is stale' });
  assert.deepEqual(c.can, { cancel: false, slow: false, normal: false });
  assert.match(c.why.cancel, /lost track/);
});

test('the control record of a job that holds two resources is found whichever holder carries it', () => {
  const v = view(status({ resources: [
    { name: 'box', capacity: 16, held: 2, free: 14, holders: [holder('a', 'unit tests', 2)] },
    { name: 'e2e', capacity: 1, held: 1, free: 0, holders: [holder('a', 'unit tests', 1, { control: ctl({ slow: true }) })] },
  ] }));
  assert.equal(v.running.length, 1);
  assert.equal(v.running[0].control.label, 'Slowed down');
});

test('the words never mention a pause for a running job', () => {
  const all = JSON.stringify([runOne(null), runOne(ctl()), runOne(ctl({ slow: true })), runOne(ctl({ state: 'cancelling' }))]);
  assert.doesNotMatch(all, /paus/i);
});

test('a job whose cancel left programs alone says so in one sentence, naming them all', () => {
  const one = runOne(ctl({ state: 'running', spared: [{ pid: 9, name: 'Gradle' }] }));
  assert.deepEqual(one.notes, ['Gradle keeps running; other jobs may use it.']);
  const three = runOne(ctl({ state: 'running', spared: [{ pid: 9, name: 'Gradle' }, { pid: 10, name: 'Java' }, { pid: 11, name: 'Kotlin' }, { pid: 12, name: 'Java' }] }));
  assert.deepEqual(three.notes, ['Gradle, Java and Kotlin keep running; other jobs may use them.']);
  assert.deepEqual(runOne(ctl({ spared: [] })).notes, []);
});

test('a refused cancel shows the sentence of its real reason; an unknown or missing reason keeps the not-read sentence', () => {
  const c = runOne(ctl({ state: 'refused', refusal: 'nothing-to-end' }));
  assert.equal(c.notes.length, 1);
  assert.match(c.notes[0], /Nothing was ended/);
  assert.doesNotMatch(c.notes[0], /could not be read/);
  assert.deepEqual(runOne(ctl({ state: 'refused', refusal: 'no-such-code' })).notes, ['Its processes could not be read. Nothing was ended.']);
});

test('a cancel refused with nothing-to-end shows only the reason, not also the spared programs', () => {
  const c = runOne(ctl({ state: 'refused', refusal: 'nothing-to-end', spared: [{ pid: 9, name: 'postgres.exe' }, { pid: 10, name: 'redis.exe' }] }));
  assert.equal(c.notes.length, 1);
  assert.match(c.notes[0], /Nothing was ended/);
  assert.doesNotMatch(c.notes[0], /keep running/);
});

test('the console helper is never named among the programs kept running; alone it gives no note', () => {
  assert.deepEqual(runOne(ctl({ state: 'running', spared: [{ pid: 9, name: 'conhost.exe' }, { pid: 10, name: 'Gradle' }] })).notes, ['Gradle keeps running; other jobs may use it.']);
  assert.deepEqual(runOne(ctl({ state: 'running', spared: [{ pid: 9, name: 'conhost.exe' }, { pid: 10, name: 'ConHost.exe' }] })).notes, []);
  const [rec] = cancelsOf([{ ...REC, spared: ['conhost.exe', 'postgres.exe'], left: ['conhost.exe'] }]);
  assert.deepEqual(rec.spared, ['postgres.exe']);
  assert.deepEqual(rec.left, ['conhost.exe'], 'the programs that could not be ended stay as they are');
});

// ---------------------------------------------------------------- review fixes: path labels, slot words, absurd stop time

test('a Windows path in a label stays readable; real control characters and colour codes still go', async () => {
  const { cleanLabel } = await import('../scripts/lib/queue-app/view.mjs');
  assert.equal(cleanLabel('node C:\\repo\\tests\\run.mjs'), 'node C:\\repo\\tests\\run.mjs');
  assert.equal(cleanLabel('node C:\\repo\\new\\run.mjs --all'), 'node C:\\repo\\new\\run.mjs --all');
  assert.equal(cleanLabel('first\u001b[31m red\u001b[0m\u0007 line\nsecond\tthird'), 'first red line second third');
});

const slotView = (cap, holders, want) => view(status({
  resources: [
    { name: 'box', capacity: 16, held: 0, free: 16, holders: [] },
    { name: 'chrome', capacity: cap, held: holders.length, free: cap - holders.length, holders: holders.map((n, i) => holder(`h${i}`, n, 1)) },
  ],
  queue: [ticket(1, 'q1', 'browser check', { box: 1, chrome: want }, { blockedBy: ['chrome'], blockedReason: 'chrome blocked' })],
})).waiting[0].blockedBy;

test('a named slot says how many are really in use, with the right words', () => {
  assert.deepEqual(slotView(3, ['a', 'b'], 2), ['Waiting for 2 chrome slots (2 of 3 are in use), held by a and b.']);
  assert.deepEqual(slotView(3, ['a', 'b', 'c'], 1), ['Waiting for a chrome slot (all 3 are in use), held by a, b and 1 more.']);
  assert.deepEqual(slotView(1, ['a'], 1), ['Waiting for the chrome slot, held by a.']);
});

test('an app-e2e slot takes "an"', () => {
  const s = status({
    resources: [{ name: 'app-e2e', capacity: 2, held: 2, free: 0, holders: [holder('a', 'one', 1), holder('b', 'two', 1)] }],
    queue: [ticket(1, 'q1', 'x', { 'app-e2e': 1 }, { blockedBy: ['app-e2e'], blockedReason: '' })],
  });
  assert.deepEqual(view(s).waiting[0].blockedBy, ['Waiting for an app-e2e slot (all 2 are in use), held by one and two.']);
});

test('an absurd stop time never prints "Invalid Date"', () => {
  const s = status({
    queue: [ticket(1, 'q1', 'type check', { box: 2 }, { blockedBy: ['stop'], blockedReason: 'stop 1/1 held by operator' })],
    stop: { at: NOW - 1000, until: 1e18, notCovered: 0 },
  });
  assert.doesNotMatch(JSON.stringify(view(s)), /Invalid Date/);
  assert.deepEqual(view(s).waiting[0].blockedBy, ['New jobs are stopped.']);
});

// ---- how each cancel ended: view.cancels ----
const REC = { id: 'job-a', kind: 'run', startedAt: NOW - 5000, queuedAt: null, label: 'unit tests', at: NOW - 1000, how: 'ended', spared: [], sparedMore: 0, left: [], leftMore: 0 };
const cancelsOf = (c) => view(status({ cancels: c })).cancels;

test('view.cancels is always an array: empty when the queue sends none, on a failed reading too', () => {
  assert.deepEqual(view(status()).cancels, []);
  assert.deepEqual(view(status({ cancels: 'nope' })).cancels, []);
  assert.deepEqual(view({ ok: false, error: 'x' }).cancels, []);
  assert.deepEqual(buildQueueView().cancels, []);
});

test('a good cancel record is passed on, oldest first as sent', () => {
  const wait = { ...REC, id: 'job-b', kind: 'wait', startedAt: null, queuedAt: NOW - 9000, how: 'left', left: ['node'], leftMore: 2, spared: ['gradle'], sparedMore: 1 };
  assert.deepEqual(cancelsOf([REC, wait]), [{ ...REC, leftCount: null }, { ...wait, leftCount: null }], 'a record without leftCount (older writer) gives null');
});

test('leftCount is passed on when it is a whole number above 0, else null', () => {
  const got = [4, 1, 0, -2, 2.5, '3', null].map((leftCount) => cancelsOf([{ ...REC, how: 'left', left: ['node.exe'], leftCount }])[0].leftCount);
  assert.deepEqual(got, [4, 1, null, null, null, null, null]);
});

test('malformed cancel records are dropped, good ones around them stay', () => {
  const bad = [
    null, 5, 'x', [], {}, { ...REC, id: '' }, { ...REC, id: 7 }, { ...REC, kind: 'other' }, { ...REC, how: 'maybe' },
    { ...REC, startedAt: 'soon' }, { ...REC, startedAt: null }, { ...REC, kind: 'wait', startedAt: null, queuedAt: null },
    { ...REC, at: 'now' }, { ...REC, spared: 'gradle' }, { ...REC, left: {} },
  ];
  assert.deepEqual(cancelsOf([...bad, REC]), [{ ...REC, leftCount: null }]);
});

test('names and label are cleaned and cut like the other names; at most 5 names, the rest counted', () => {
  const [c] = cancelsOf([{ ...REC, label: '  "unit\ntests"  ', spared: ['a', '', 7, null, 'b\tb', 'c', 'd', 'e', 'f', 'g'], sparedMore: 2, left: ['x'.repeat(300)], leftMore: -3 }]);
  assert.equal(c.label, 'unit tests');
  assert.deepEqual(c.spared, ['a', 'b b', 'c', 'd', 'e']);
  assert.equal(c.sparedMore, 2 + 2, 'names past five join the count');
  assert.equal(c.left[0].length, 160);
  assert.equal(c.leftMore, 0, 'a count that is not a whole number of at least 0 is 0');
});
