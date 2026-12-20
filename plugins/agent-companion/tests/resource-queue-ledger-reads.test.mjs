// Ledger reads: old-ledger copies need proof of life, a failed read never looks like an empty ledger,
// an unknown heartbeat is not stale, one process-table snapshot per sweep, and the small write guards.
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

test('old ledger: a stale copy on a reused pid does not count, and reading deletes nothing', () => {
  const w = makeWorld(); const old = makeWorld();
  try {
    const pid = fakePid();
    const id = plant(w, old.dir, { pid, ageMs: 600_000 });
    writeFileSync(join(old.dir, `lease-${hex()}.json`), '{ torn'); // debris older than 30 s must stay too
    const torn = readdirSync(old.dir).find((n) => !n.includes(id));
    utimesSync(join(old.dir, torn), new Date(w.t - 3_600_000), new Date(w.t - 3_600_000));
    const before = snapshot(old.dir);
    w.starts[pid] = w.t - 60_000; // the pid now belongs to a process that started after the grant
    assert.equal(readState(ctxOf(w, { foreignDirs: [old.dir] })).leases.length, 0, 'not counted');
    w.starts[pid] = w.t - 700_000; // started before the grant: it is the process that took the lease
    assert.equal(readState(ctxOf(w, { foreignDirs: [old.dir] })).leases.length, 1, 'counted with proof');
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

test('a lease file that exists but cannot be read is not absent; a persistent error is thrown', () => {
  const w = makeWorld();
  try {
    plant(w, w.dir, { pid: fakePid(), ageMs: 1000, hbAgeMs: 1000 });
    const busy = (f, enc) => { if (/lease-.*\.json$/.test(f)) { const e = new Error('busy'); e.code = 'EBUSY'; throw e; } return readFileSync(f, enc); };
    assert.throws(() => readState(ctxOf(w, { readFile: busy })), { code: 'EBUSY' });
    assert.equal(readState(ctxOf(w)).leases.length, 1, 'readable again: counted');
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

test('an empty or non-numeric heartbeat file is unknown, not stale', () => {
  const w = makeWorld();
  try {
    const pid = fakePid();
    const idEmpty = plant(w, w.dir, { pid, ageMs: 600_000, hb: '' });
    const idJunk = plant(w, w.dir, { pid, ageMs: 600_000, hb: '12ab' });
    const idOld = plant(w, w.dir, { pid, ageMs: 600_000 }); // a real old number: stale
    const ids = readState(ctxOf(w), { reclaim: false }).leases.map((l) => l.id).sort();
    assert.deepEqual(ids, [idEmpty, idJunk].sort());
    assert.ok(!ids.includes(idOld));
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

test('resize writes nothing when the admit lock was taken over', () => {
  const w = makeWorld({ cores: 64, budget: 16 });
  try {
    let steal = false;
    const readFile = (f, enc) => {
      if (steal && /lease-.*\.json$/.test(f)) writeFileSync(join(w.dir, 'admit.lock'), JSON.stringify({ pid: process.pid, at: w.t, token: hex() }));
      return readFileSync(f, enc);
    };
    const a = acquire({ ...w.opts, readFile, kind: 'full', desired: 5 });
    const units = () => w.leases()[0].units;
    assert.equal(units(), 5);
    steal = true;
    try { a.resize(2); } catch { /* the turn is lost; nothing was written */ }
    assert.ok(!w.leases().some((l) => l.units === 2), 'the resize was not written');
  } finally { w.done(); }
});

test('EACCES is transient on Windows only', () => {
  const err = { code: 'EACCES' };
  assert.equal(isTransientFsError(err, 'win32'), true);
  assert.equal(isTransientFsError(err, 'linux'), false);
  assert.equal(isTransientFsError({ code: 'EBUSY' }, 'linux'), true);
});
