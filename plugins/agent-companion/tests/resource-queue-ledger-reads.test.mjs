// Ledger reads: old-ledger copies need proof of life, a failed read never looks like an empty ledger,
// an unknown heartbeat is not stale, one process-table snapshot per sweep, and the small write guards.
import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquire, makeCtx, readState, isTransientFsError } from '../scripts/ci-budget.mjs';
import { makeWorld } from './resource-queue-world.mjs';

const hex = () => randomBytes(6).toString('hex'); // built at run time
const fakePid = () => 900_000 + Math.floor(Math.random() * 90_000);
// A lease file planted by hand: granted `ageMs` ago, heartbeat file `hbAgeMs` ago (null: no heartbeat file).
function plant(w, dir, { pid, ageMs = 600_000, hbAgeMs = ageMs, hb } = {}) {
  const id = hex(); const at = w.t - ageMs;
  writeFileSync(join(dir, `lease-${id}.json`), JSON.stringify({ id, pid, kind: 'run', units: 1, heavy: 0, label: 'x', createdAt: at, startedAt: at, heartbeatAt: at }));
  if (hb !== undefined) writeFileSync(join(dir, `lease-${id}.hb`), hb);
  else if (hbAgeMs !== null) writeFileSync(join(dir, `lease-${id}.hb`), String(w.t - hbAgeMs));
  return id;
}
const ctxOf = (w, extra = {}) => makeCtx({ ...w.opts, staleMs: 90_000, ...extra });
const snapshot = (dir) => readdirSync(dir).sort().map((n) => [n, readFileSync(join(dir, n), 'utf8')]);

test('nothing is written to an old ledger folder any more', () => {
  const w = makeWorld({ cores: 64, budget: 16 });
  const old = mkdtempSync(join(tmpdir(), 'rq-old-'));
  try {
    const a = acquire({ ...w.opts, mirrorDir: old, kind: 'full', desired: 5 });
    a.resize(2);
    a.release();
    assert.deepEqual(readdirSync(old), []);
  } finally { w.done(); rmSync(old, { recursive: true, force: true }); }
});

test('old ledger: a stale copy does not count whatever the process table says, and reading deletes nothing', () => {
  const w = makeWorld(); const old = makeWorld();
  try {
    const pid = fakePid();
    const id = plant(w, old.dir, { pid, ageMs: 600_000 });
    writeFileSync(join(old.dir, `lease-${hex()}.json`), '{ torn'); // debris older than 30 s must stay too
    const torn = readdirSync(old.dir).find((n) => !n.includes(id));
    utimesSync(join(old.dir, torn), new Date(w.t - 3_600_000), new Date(w.t - 3_600_000));
    const before = snapshot(old.dir);
    w.starts[pid] = w.t - 700_000; // a start time that fits the grant is no proof here
    const ask = () => { throw new Error('the process table must not be read for an old folder'); };
    assert.equal(readState(ctxOf(w, { foreignDirs: [old.dir], procStart: ask, procTable: ask })).leases.length, 0, 'not counted');
    assert.deepEqual(snapshot(old.dir), before, 'old folder untouched');
  } finally { w.done(); old.done(); }
});

test('old ledger: a copy with a fresh heartbeat counts without asking the process table', () => {
  const w = makeWorld(); const old = makeWorld();
  try {
    plant(w, old.dir, { pid: fakePid(), ageMs: 600_000, hbAgeMs: 5_000 });
    let asked = 0;
    const st = readState(ctxOf(w, { foreignDirs: [old.dir], procStart: () => { asked += 1; return null; } }));
    assert.equal(st.leases.length, 1);
    assert.equal(asked, 0);
  } finally { w.done(); old.done(); }
});

test('a listing error other than a missing folder is not an empty ledger', () => {
  const w = makeWorld();
  try {
    const eio = () => { const e = new Error('disk'); e.code = 'EIO'; throw e; };
    assert.throws(() => readState(ctxOf(w, { readdir: eio })), { code: 'EIO' });
    const missing = () => { const e = new Error('none'); e.code = 'ENOENT'; throw e; };
    assert.deepEqual(readState(ctxOf(w, { readdir: missing })).leases, []);
    let n = 0; // a transient error that clears is read again
    const flaky = (d) => { n += 1; if (n < 2) { const e = new Error('busy'); e.code = 'EBUSY'; throw e; } return readdirSync(d); };
    assert.deepEqual(readState(ctxOf(w, { readdir: flaky })).leases, []);
  } finally { w.done(); }
});

const busyFor = (re) => (f, enc) => { if (re.test(f)) { const e = new Error('busy'); e.code = 'EIO'; throw e; } return readFileSync(f, enc); };

test('one unreadable entry: last good content, then a 10 s throw, then the legacy size or left out', () => {
  const w = makeWorld();
  try {
    // A lease that was read once keeps counting from the last good content.
    const id = plant(w, w.dir, { pid: fakePid(), ageMs: 1000, hbAgeMs: 1000 });
    let bad = false;
    const ctx = ctxOf(w, { readFile: (f, enc) => (bad && /lease-.*\.json$/.test(f) ? busyFor(/./)(f, enc) : readFileSync(f, enc)) });
    assert.equal(readState(ctx).leases.length, 1);
    bad = true;
    const st = readState(ctx);
    assert.equal(st.leases.length, 1, 'last good content');
    assert.equal(st.leases[0].units, 1);
    // No good content: throws inside the window (marked so the waiters retry), then the legacy size while the heartbeat is fresh.
    const id2 = plant(w, w.dir, { pid: fakePid(), ageMs: 1000, hbAgeMs: 1000 });
    rmSync(join(w.dir, `lease-${id}.json`)); rmSync(join(w.dir, `lease-${id}.hb`));
    const ctx2 = ctxOf(w, { readFile: busyFor(/lease-.*\.json$/), legacyUnits: 3 });
    assert.throws(() => readState(ctx2), (e) => e.code === 'EIO' && isTransientFsError(e));
    w.t += 5_000;
    assert.throws(() => readState(ctx2), { code: 'EIO' });
    w.t += 6_000;
    writeFileSync(join(w.dir, `lease-${id2}.hb`), String(w.t - 1000)); // heartbeat still fresh
    const late = readState(ctx2);
    assert.equal(late.leases.length, 1);
    assert.equal(late.leases[0].units, 3, 'legacy size');
    assert.ok(existsSync(join(w.dir, `lease-${id2}.json`)), 'nothing removed');
    writeFileSync(join(w.dir, `lease-${id2}.hb`), String(w.t - 600_000)); // heartbeat gone stale: left out
    utimesSync(join(w.dir, `lease-${id2}.hb`), new Date(w.t - 600_000), new Date(w.t - 600_000));
    assert.equal(readState(ctx2).leases.length, 0);
    assert.ok(existsSync(join(w.dir, `lease-${id2}.json`)), 'still not removed');
  } finally { w.done(); }
});

test('an unreadable ticket or reservation is left out after its window, sidecars untouched', () => {
  const w = makeWorld();
  try {
    const tid = hex();
    writeFileSync(join(w.dir, `ticket-${tid}.json`), JSON.stringify({ pid: fakePid(), createdAt: w.t, heartbeatAt: w.t, kind: 'run' }));
    const side = join(w.dir, `ticket-${tid}.passed`);
    writeFileSync(side, '2');
    utimesSync(side, new Date(w.t - 3_600_000), new Date(w.t - 3_600_000));
    const rid = hex();
    writeFileSync(join(w.dir, `reservation-${rid}.json`), JSON.stringify({ id: rid, resource: 'box', forGroup: 'g', owner: { pid: 0 }, createdAt: w.t, expiresAt: w.t + 60_000 }));
    const active = join(w.dir, `reservation-${rid}.active`);
    writeFileSync(active, '1');
    const ctx = ctxOf(w, { readFile: busyFor(/(ticket|reservation)-.*\.json$/) });
    assert.throws(() => readState(ctx), { code: 'EIO' }); // the ticket first; each entry has its own window
    w.t += 11_000;
    assert.throws(() => readState(ctx), { code: 'EIO' }); // now the reservation
    w.t += 11_000;
    const st = readState(ctx);
    assert.equal(st.tickets.length, 0);
    assert.equal(st.reservations.length, 0);
    assert.ok(existsSync(side) && existsSync(active) && existsSync(join(w.dir, `ticket-${tid}.json`)), 'all files kept');
  } finally { w.done(); }
});

test('sidecars of a lease or ticket that exists by name are not swept as orphans', () => {
  const w = makeWorld();
  try {
    const id = hex();
    writeFileSync(join(w.dir, `lease-${id}.json`), '{ torn'); // being rewritten: cannot be parsed right now
    const side = join(w.dir, `lease-${id}.live`);
    writeFileSync(side, '{}');
    utimesSync(side, new Date(w.t - 3_600_000), new Date(w.t - 3_600_000));
    const tid = hex();
    writeFileSync(join(w.dir, `ticket-${tid}.json`), '{ torn');
    const tside = join(w.dir, `ticket-${tid}.cancel`);
    writeFileSync(tside, '{}');
    utimesSync(tside, new Date(w.t - 3_600_000), new Date(w.t - 3_600_000));
    readState(ctxOf(w));
    assert.ok(existsSync(side), 'lease sidecar kept');
    assert.ok(existsSync(tside), 'ticket sidecar kept');
  } finally { w.done(); }
});

test('an empty or non-numeric heartbeat file counts by its modification time', () => {
  const w = makeWorld();
  try {
    const pid = fakePid();
    const idEmpty = plant(w, w.dir, { pid, ageMs: 600_000, hb: '' }); // written just now: fresh
    const idJunk = plant(w, w.dir, { pid, ageMs: 600_000, hb: '12ab' });
    const idCut = plant(w, w.dir, { pid, ageMs: 600_000, hb: '' }); // cut off long ago, pid reused: stale
    const old = new Date(w.t - 3_600_000);
    utimesSync(join(w.dir, `lease-${idCut}.hb`), old, old);
    const ids = readState(ctxOf(w), { reclaim: false }).leases.map((l) => l.id).sort();
    assert.deepEqual(ids, [idEmpty, idJunk].sort());
    assert.ok(!ids.includes(idCut));
  } finally { w.done(); }
});

test('one process-table snapshot per sweep, and a failed read is not remembered', () => {
  const w = makeWorld();
  try {
    const pids = [fakePid(), fakePid() + 100_000, fakePid() + 200_000];
    for (const p of pids) plant(w, w.dir, { pid: p, ageMs: 600_000 });
    let calls = 0; let fail = true;
    const procTable = () => { calls += 1; return fail ? null : pids.map((pid) => ({ pid, startedAt: w.t - 700_000 })); };
    const run = () => readState(makeCtx({ ...w.opts, staleMs: 90_000, procStart: undefined, procTable }));
    assert.equal(run().leases.length, 0, 'unreadable table: released as before');
    assert.equal(calls, 1, 'three stale leases, one snapshot');
    for (const p of pids) plant(w, w.dir, { pid: p, ageMs: 600_000 }); // the same pids again
    fail = false;
    const st = run();
    assert.equal(calls, 2, 'the failure was not cached: asked again');
    assert.equal(st.leases.length, 3, 'now verified live');
  } finally { w.done(); }
});

test('tombstone write: retried on a transient error, and the lease is kept when it still fails', () => {
  const w = makeWorld();
  try {
    const pid = fakePid();
    const id = plant(w, w.dir, { pid, ageMs: 5 * 3600_000, hbAgeMs: 5 * 3600_000 }); // live pid, past the 4 h ceiling
    w.starts[pid] = w.t - 6 * 3600_000;
    const fail = (code) => (f, data, opt) => { if (String(f).endsWith('.cleared')) { const e = new Error(code); e.code = code; throw e; } return writeFileSync(f, data, opt); };
    const st = readState(ctxOf(w, { writeFile: fail('EIO') }));
    assert.equal(st.leases.length, 1, 'no tombstone, no drop');
    assert.ok(existsSync(join(w.dir, `lease-${id}.json`)));
    let n = 0;
    const flaky = (f, data, opt) => { if (String(f).endsWith('.cleared') && (n += 1) < 3) { const e = new Error('busy'); e.code = 'EBUSY'; throw e; } return writeFileSync(f, data, opt); };
    assert.equal(readState(ctxOf(w, { writeFile: flaky })).leases.length, 0, 'retried, then released');
    assert.ok(existsSync(join(w.dir, `lease-${id}.cleared`)));
  } finally { w.done(); }
});

test('resize changes nothing when the admit lock was taken over, and the lease stays managed', () => {
  const w = makeWorld({ cores: 64, budget: 16 });
  try {
    let steal = false;
    const readFile = (f, enc) => {
      if (steal && /lease-.*\.json$/.test(f)) writeFileSync(join(w.dir, 'admit.lock'), JSON.stringify({ pid: process.pid, at: w.t, token: hex() }));
      return readFileSync(f, enc);
    };
    const a = acquire({ ...w.opts, readFile, kind: 'full', desired: 5 });
    assert.equal(w.leases()[0].units, 5);
    steal = true;
    const got = a.resize(2);
    assert.equal(got.units, 5, 'memory still says 5');
    assert.equal(w.leases()[0].units, 5, 'file still says 5');
    steal = false;
    rmSync(join(w.dir, 'admit.lock'), { force: true });
    assert.equal(a.resize(2).units, 2, 'the lease was not degraded: a later resize works');
    assert.equal(w.leases()[0].units, 2);
    a.release();
  } finally { w.done(); }
});

test('EACCES is transient on Windows only', () => {
  const err = { code: 'EACCES' };
  assert.equal(isTransientFsError(err, 'win32'), true);
  assert.equal(isTransientFsError(err, 'linux'), false);
  assert.equal(isTransientFsError({ code: 'EBUSY' }, 'linux'), true);
});

test('resize wait: the last-resort turn after the bound keeps polling on a transient error, and timeoutMs still ends the wait', () => {
  const w = makeWorld({ cores: 64, budget: 16, heavyMax: 1 });
  try {
    const t0 = w.t; let thrown = 0; let armed = false;
    const lock = join(w.dir, 'admit.lock');
    const opts = {
      ...w.opts, heavyMaxWaitMs: 10_000, timeoutMs: 60_000,
      // from the bound on, the first two turns that hold the lock (the normal turn, then the last-resort turn) hit a busy file
      now: () => {
        if (armed && thrown < 2 && existsSync(lock)) { thrown += 1; const e = new Error('busy'); e.code = 'EBUSY'; throw e; }
        return w.t;
      },
      sleep: (ms) => { w.t += ms; if (w.t - t0 >= 10_000) armed = true; },
    };
    const hog = acquire({ ...opts, kind: 'full', desired: 1 });
    hog.resize({ units: 1, heavy: 1 });
    const b = acquire({ ...opts, kind: 'full', desired: 1 });
    const got = b.resize({ units: 1, heavy: 1 }, { wait: true });
    assert.equal(thrown, 2, 'both turns hit the error');
    assert.equal(got.heavy, 1, 'went on with one heavy worker after the bound');
    assert.equal(w.leases().length, 2, 'the lease was not dropped');
    assert.ok(w.leases().every((l) => l.heavy === 1));
    assert.ok(!w.lines.some((l) => /went on without|goes on without the budget/.test(l)), 'no fail-open line');
    b.release(); hog.release();
  } finally { w.done(); }

  const x = makeWorld({ cores: 64, budget: 16, heavyMax: 1 });
  try {
    const t0 = x.t;
    const always = (f) => { const e = new Error('busy'); e.code = 'EBUSY'; throw e; };
    let armed = false;
    const lock = join(x.dir, 'admit.lock');
    const opts = {
      ...x.opts, heavyMaxWaitMs: 10_000, timeoutMs: 20_000,
      now: () => { if (armed && existsSync(lock)) always(); return x.t; },
      sleep: (ms) => { x.t += ms; if (x.t - t0 >= 10_000) armed = true; },
    };
    const hog = acquire({ ...opts, kind: 'full', desired: 1 });
    hog.resize({ units: 1, heavy: 1 });
    const b = acquire({ ...opts, kind: 'full', desired: 1 });
    assert.throws(() => b.resize({ units: 1, heavy: 1 }, { wait: true }), (e) => e.code === 'EBUDGETTIMEOUT');
    assert.ok(x.t - t0 <= 20_000 + 3_000, 'the wait ended near timeoutMs');
  } finally { x.done(); }
});

test('old ledger: a live pid with a stale heartbeat does not count, one with a fresh heartbeat does', () => {
  const w = makeWorld(); const old = makeWorld();
  try {
    const stale = fakePid(); const fresh = fakePid() + 1;
    plant(w, old.dir, { pid: stale, ageMs: 600_000, hbAgeMs: 300_000 }); // beyond staleMs (90 s), inside the live ceiling
    plant(w, old.dir, { pid: fresh, ageMs: 600_000, hbAgeMs: 5_000 });
    plant(w, old.dir, { pid: fakePid() + 2, ageMs: 600_000, hbAgeMs: null }); // an old record and no heartbeat file: no proof
    const ctx = ctxOf(w, { foreignDirs: [old.dir] });
    assert.ok(ctx.isAlive(stale) && ctx.isAlive(fresh), 'both pids are alive');
    const st = readState(ctx);
    assert.deepEqual(st.leases.map((l) => l.pid), [fresh]);
  } finally { w.done(); old.done(); }
});
