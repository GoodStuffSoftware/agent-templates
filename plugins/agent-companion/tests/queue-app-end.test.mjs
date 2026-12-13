// scripts/lib/queue-app/end.mjs and the "end" action of actions.mjs. The real-process cases start small node processes of
// their own that only wait, and end them again in the test; nothing else on the machine is ever named. The queue ledger is a
// temporary folder; no server is started on the default queue folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { EventEmitter } from 'node:events';
import { createEnder, vet, parseItems, posixKill, psKillAsync, MAX_END_ITEMS } from '../scripts/lib/queue-app/end.mjs';
import { createActions, CONTROL_LOG } from '../scripts/lib/queue-app/actions.mjs';
import { startQueueServer } from '../scripts/lib/queue-app/server.mjs';
import { processSnapshot, realKill } from '../scripts/lib/reaper.mjs';
// The kill the end action itself uses on this platform (the one that re-checks the start time before it ends anything).
const platformKill = (t) => (process.platform === 'win32' ? realKill(t) : posixKill(t));

const WAIT_FOREVER = ['-e', 'setInterval(() => {}, 1000)'];
const kids = [];
function startKid() {
  const c = spawn(process.execPath, WAIT_FOREVER, { stdio: 'ignore', windowsHide: true });
  kids.push(c);
  return c;
}
test.after(() => { for (const c of kids) { try { c.kill(); } catch { /* gone */ } } });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const startOf = (pid) => processSnapshot().find((r) => r.pid === pid)?.creationTime ?? null;
const exited = (c) => new Promise((r) => { if (c.exitCode !== null || c.signalCode) r(); else c.once('exit', () => r()); });
const gap = (ms) => new Promise((r) => setTimeout(r, ms));

// A reading as the page's outside list: one group with the given processes.
const proc = (pid, startedAt, over = {}) => ({ pid, name: 'waiter.exe', cmd: 'waiter', cores: 0.5, memMb: 100, startedAt, protected: false, why: null, ...over });
const view = (procs, over = {}) => ({ v: 1, ok: true, groups: [{ key: 'app:waiter', name: 'Waiter', kind: 'app', cores: 0, memMb: 0, count: procs.length, hidden: 0, procs, ...over }] });
const never = () => { throw new Error('the kill must not be called'); };

test('parseItems: shape, duplicates, and the limit of 400', () => {
  assert.match(parseItems({}).error, /did not name/);
  assert.match(parseItems({ items: [] }).error, /did not name/);
  assert.match(parseItems({ items: [{ pid: 1.5, start: 1 }] }).error, /number and its start/);
  assert.match(parseItems({ items: [{ pid: 10 }] }).error, /number and its start/);
  assert.match(parseItems({ items: [{ pid: 10, start: 'x' }] }).error, /number and its start/);
  assert.equal(parseItems({ items: [{ pid: 10, start: 5 }, { pid: 10, start: 5 }] }).items.length, 1);
  const many = (n) => ({ items: Array.from({ length: n }, (_, i) => ({ pid: i + 100, start: 5 })) });
  assert.equal(parseItems(many(MAX_END_ITEMS)).items.length, MAX_END_ITEMS);
  assert.match(parseItems(many(MAX_END_ITEMS + 1)).error, /At most 400/);
});

test('vet: wrong start time, protected, gone, other group, no start time and not-listed are never targets', () => {
  const v = view([
    proc(101, 1000), proc(102, 2000), proc(103, 3000, { protected: true, why: 'Part of the operating system.' }), proc(105, null),
  ]);
  const r = vet([{ pid: 101, start: 1000 }, { pid: 102, start: 2001 }, { pid: 103, start: 3000 }, { pid: 104, start: 4000 }, { pid: 105, start: 1 }], v);
  assert.deepEqual(r.targets.map((t) => t.pid), [101]);
  assert.deepEqual(r.gone.map((g) => g.pid), [104]);
  assert.deepEqual(r.leftAlone.map((l) => l.pid).sort(), [102, 103, 105]);
  assert.match(r.leftAlone.find((l) => l.pid === 102).why, /another program/);
  assert.match(r.leftAlone.find((l) => l.pid === 103).why, /operating system/);
  // another group than the one named
  assert.equal(vet([{ pid: 101, start: 1000 }], v, 'app:other').targets.length, 0);
  assert.equal(vet([{ pid: 101, start: 1000 }], v, 'app:waiter').targets.length, 1);
  // a group whose list was cut off: an unknown number is left alone, not called gone
  const cut = vet([{ pid: 999, start: 1 }], view([proc(101, 1000)], { hidden: 5 }));
  assert.equal(cut.gone.length, 0); assert.equal(cut.leftAlone.length, 1);
});

test('vet: a group of the queue, Claude, security or the system is never a target, whatever the process says', () => {
  for (const kind of ['queue', 'claude', 'antivirus', 'system']) {
    const r = vet([{ pid: 101, start: 1000 }], view([proc(101, 1000)], { kind }));
    assert.equal(r.targets.length, 0, kind);
    assert.equal(r.leftAlone.length, 1, kind);
  }
});

test('vet: oldest start first, so a parent goes before its children', () => {
  const r = vet([{ pid: 30, start: 3000 }, { pid: 10, start: 1000 }, { pid: 20, start: 2000 }], view([proc(30, 3000), proc(10, 1000), proc(20, 2000)]));
  assert.deepEqual(r.targets.map((t) => t.pid), [10, 20, 30]);
});

test('a process the page did not show is never touched, even with the right number and start time', async () => {
  const ender = createEnder({ outsideView: async () => view([proc(101, 1000)]), kill: never });
  const prep = await ender.prepare({ items: [{ pid: 777, start: 1000 }] });
  assert.equal(prep.targets.length, 0);
  const out = await ender.execute(prep);
  assert.equal(out.ended, 0); assert.equal(out.gone, 1);
});

test('an unreadable list ends nothing', async () => {
  for (const bad of [async () => null, async () => ({ ok: false, groups: [] }), async () => { throw new Error('x'); }]) {
    const r = await createEnder({ outsideView: bad, kill: never }).prepare({ items: [{ pid: 101, start: 1 }] });
    assert.equal(r.ok, false); assert.equal(r.code, 'unreadable');
  }
});

test('execute: one that cannot be ended is named and the others still go; the answer carries cores and memory of those ended', async () => {
  const seen = [];
  const kill = (t) => { seen.push(t.pid); return t.pid === 20 ? { ok: false, error: 'Access is denied.\r\nmore' } : t.pid === 30 ? { ok: true, gone: true } : t.pid === 40 ? { ok: true, gone: true, skipped: 'pid-reused' } : { ok: true }; };
  const v = view([proc(10, 1000, { cores: 0.25, memMb: 50 }), proc(20, 2000, { name: 'locked.exe' }), proc(30, 3000), proc(40, 4000, { name: 'reused.exe' }), proc(50, 5000, { cores: 0.5, memMb: 70 })]);
  const ender = createEnder({ outsideView: async () => v, kill });
  const out = await ender.execute(await ender.prepare({ items: [10, 20, 30, 40, 50].map((p) => ({ pid: p, start: p * 100 })) }));
  assert.deepEqual(seen, [10, 20, 30, 40, 50]);
  assert.equal(out.ok, true);
  assert.equal(out.ended, 2); assert.equal(out.gone, 1);
  assert.deepEqual(out.failed, [{ pid: 20, name: 'locked.exe', error: 'Access is denied.' }]);
  assert.deepEqual(out.leftAlone.map((l) => l.name), ['reused.exe']);
  assert.deepEqual(out.freed, { cores: 0.75, memMb: 120 });
  assert.match(out.message, /Ended 2 processes/); assert.match(out.message, /locked\.exe/);
});

test('posixKill refuses without a readable start time and leaves another start time alone', () => {
  const sent = [];
  const kill = (pid, sig) => sent.push([pid, sig]);
  assert.equal(posixKill({ pid: 500, creationTime: null }, { snapshot: () => [], kill }).ok, false);
  assert.equal(posixKill({ pid: 500, creationTime: 10 }, { snapshot: () => [{ pid: 500, creationTime: null }], kill }).ok, false);
  assert.equal(posixKill({ pid: 500, creationTime: 10 }, { snapshot: () => null, kill }).ok, false);
  assert.equal(posixKill({ pid: 500, creationTime: 10 }, { snapshot: () => [{ pid: 500, creationTime: 99_999 }], kill }).skipped, 'pid-reused');
  assert.equal(posixKill({ pid: 500, creationTime: 10 }, { snapshot: () => [], kill }).gone, true);
  assert.deepEqual(sent, []);
  assert.equal(posixKill({ pid: 500, creationTime: 10 }, { snapshot: () => [{ pid: 500, creationTime: 10 }], kill }).ok, true);
  assert.deepEqual(sent, [[500, 'SIGTERM']]);
});

// ---------------------------------------------------------------- real processes of the test's own

test('real process: right pid with the wrong start time is left alone and keeps running', async () => {
  const c = startKid();
  await gap(300);
  const start = startOf(c.pid);
  assert.ok(Number.isFinite(start), 'the start time of the test process is readable');
  let called = 0;
  const ender = createEnder({ outsideView: async () => view([proc(c.pid, start)]), kill: (t) => { called += 1; return platformKill(t); } });
  // the page showed another start time (the number was used again): the shown start does not match the fresh reading
  const wrong = await ender.execute(await ender.prepare({ items: [{ pid: c.pid, start: start - 60_000 }] }));
  assert.equal(wrong.ended, 0); assert.equal(wrong.leftAlone.length, 1);
  assert.equal(called, 0);
  // the reading itself disagrees with the process (a stale reading): the kill's own re-check leaves it alone
  const stale = createEnder({ outsideView: async () => view([proc(c.pid, start - 60_000)]), kill: platformKill });
  const out = await stale.execute(await stale.prepare({ items: [{ pid: c.pid, start: start - 60_000 }] }));
  assert.equal(out.ended, 0);
  assert.equal(out.leftAlone.length, 1);
  assert.equal(alive(c.pid), true);
  c.kill(); await exited(c);
});

test('real process: protected is refused even when the request names it', async () => {
  const c = startKid();
  await gap(300);
  const start = startOf(c.pid);
  const ender = createEnder({ outsideView: async () => view([proc(c.pid, start, { protected: true, why: 'A database server.' })]), kill: never });
  const out = await ender.execute(await ender.prepare({ items: [{ pid: c.pid, start }] }));
  assert.equal(out.ended, 0); assert.equal(out.leftAlone.length, 1);
  assert.equal(alive(c.pid), true);
  c.kill(); await exited(c);
});

test('real process: one that is gone already is reported as gone and nothing else is touched', async () => {
  const gone = startKid(); const other = startKid();
  await gap(300);
  const goneStart = startOf(gone.pid); const otherStart = startOf(other.pid);
  gone.kill(); await exited(gone);
  const ender = createEnder({ outsideView: async () => view([proc(other.pid, otherStart)]), kill: never });
  const out = await ender.execute(await ender.prepare({ items: [{ pid: gone.pid, start: goneStart }] }));
  assert.equal(out.gone, 1); assert.equal(out.ended, 0);
  assert.equal(alive(other.pid), true);
  other.kill(); await exited(other);
});

test('real processes: a group of three is ended parent first, and only those three', async () => {
  const a = startKid(); await gap(150); const b = startKid(); await gap(150); const c = startKid(); const bystander = startKid();
  await gap(400);
  const trio = [c, a, b].map((k) => ({ pid: k.pid, start: startOf(k.pid) })); // asked in a mixed order
  assert.ok(trio.every((t) => Number.isFinite(t.start)));
  const order = [];
  const ender = createEnder({
    outsideView: async () => view(trio.map((t) => proc(t.pid, t.start))),
    kill: (t) => { order.push(t.pid); return platformKill(t); },
  });
  const out = await ender.execute(await ender.prepare({ items: trio, group: 'app:waiter' }));
  assert.equal(out.ended, 3, JSON.stringify(out));
  assert.deepEqual(order, [a.pid, b.pid, c.pid]);
  await Promise.all([exited(a), exited(b), exited(c)]);
  assert.equal(alive(bystander.pid), true);
  bystander.kill(); await exited(bystander);
});

// ---------------------------------------------------------------- the action and the route

function runner(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qa-end-'));
  const rows = [];
  const ender = createEnder({ outsideView: over.outsideView ?? (async () => view([proc(101, 1000), proc(102, 2000)])), kill: over.kill ?? (() => ({ ok: true })) });
  const a = createActions({ dir, readStatus: () => ({ ok: true, dir, queue: [], resources: [] }), now: () => 5000, log: over.log ?? ((r) => { rows.push(r); return true; }), ender: over.noEnder ? null : ender });
  return { a, rows, dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('end action: one log row with what was vetted, then the answer; the same row shape as the others', async () => {
  const r = runner();
  const out = await r.a.run({ action: 'end', group: 'app:waiter', items: [{ pid: 101, start: 1000 }, { pid: 102, start: 2000 }] });
  assert.equal(out.ok, true); assert.equal(out.action, 'end'); assert.equal(out.ended, 2);
  assert.equal(r.rows.length, 1);
  assert.deepEqual([r.rows[0].at, r.rows[0].action, r.rows[0].id, r.rows[0].label, r.rows[0].group], [5000, 'end', null, 'Waiter', 'app:waiter']);
  assert.deepEqual(r.rows[0].targets.map((t) => t.pid), [101, 102]);
  r.done();
});

test('end action: the real log file gets the row (control.jsonl)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-end-'));
  const ender = createEnder({ outsideView: async () => view([proc(101, 1000)]), kill: () => ({ ok: true }) });
  const a = createActions({ dir, readStatus: () => ({ ok: true, queue: [], resources: [] }), now: () => 5000, ender });
  assert.equal((await a.run({ action: 'end', items: [{ pid: 101, start: 1000 }] })).ok, true);
  assert.ok(existsSync(join(dir, CONTROL_LOG)));
  assert.equal(JSON.parse(readFileSync(join(dir, CONTROL_LOG), 'utf8').trim().split('\n')[0]).action, 'end');
  rmSync(dir, { recursive: true, force: true });
});

test('end action: more than 400 items are refused before anything is read or ended', async () => {
  let read = 0;
  const r = runner({ outsideView: async () => { read += 1; return view([]); }, kill: never });
  const items = Array.from({ length: MAX_END_ITEMS + 1 }, (_, i) => ({ pid: i + 100, start: 1 }));
  const out = await r.a.run({ action: 'end', items });
  assert.equal(out.ok, false); assert.equal(out.code, 'bad-request');
  assert.equal(read, 0); assert.equal(r.rows.length, 0);
  r.done();
});

test('end action: a log that cannot be written ends nothing; an empty vet writes no row; no ender is a plain refusal', async () => {
  const bad = runner({ log: () => false, kill: never });
  const out = await bad.a.run({ action: 'end', items: [{ pid: 101, start: 1000 }] });
  assert.equal(out.ok, false); assert.equal(out.code, 'log-failed');
  bad.done();
  const none = runner({ kill: never });
  const o2 = await none.a.run({ action: 'end', items: [{ pid: 999, start: 1 }] });
  assert.equal(o2.ok, true); assert.equal(o2.ended, 0); assert.equal(none.rows.length, 0);
  none.done();
  const off = runner({ noEnder: true });
  assert.equal((await off.a.run({ action: 'end', items: [{ pid: 101, start: 1000 }] })).code, 'not-possible');
  off.done();
});

function post(srv, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const r = request({
      host: '127.0.0.1', port: srv.port, path: '/api/action', method: 'POST',
      headers: { host: `127.0.0.1:${srv.port}`, origin: `http://127.0.0.1:${srv.port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-queue-key': srv.key, authorization: `Bearer ${srv.key}` },
    }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(t); } catch { return null; } })() })); });
    r.on('error', () => resolve({ status: 0 }));
    r.end(data);
  });
}

test('route: the view-only state refuses an end request and nothing is read or ended', async () => {
  let read = 0;
  const ender = createEnder({ outsideView: async () => { read += 1; return view([proc(101, 1000)]); }, kill: never });
  const a = createActions({ dir: tmpdir(), readStatus: () => ({ ok: true, queue: [] }), log: () => true, ender });
  const srv = await startQueueServer({
    readStatus: async () => ({ ok: true, queue: [], resources: [] }), buildView: () => ({ ok: true }), pageDir: tmpdir(), startMs: 60_000, idleMs: 60_000,
    actions: a, controls: { enabled: false, why: 'View only: test.' },
  });
  try {
    const r = await post(srv, { action: 'end', items: [{ pid: 101, start: 1000 }] });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'view-only');
    assert.equal(read, 0);
  } finally { await srv.close(); }
});

test('route: 400 items fit in a request, 401 are refused with a 400 and the answer shape comes back with the view', async () => {
  const killed = [];
  const ender = createEnder({ outsideView: async () => view([proc(101, 1000, { cores: 0.5, memMb: 64 })]), kill: (t) => { killed.push(t.pid); return { ok: true }; } });
  const a = createActions({ dir: tmpdir(), readStatus: () => ({ ok: true, queue: [] }), log: () => true, ender });
  const srv = await startQueueServer({
    readStatus: async () => ({ ok: true, queue: [], resources: [] }), buildView: () => ({ ok: true }), pageDir: tmpdir(), startMs: 60_000, idleMs: 60_000,
    actions: a, controls: { enabled: true, why: '' },
  });
  try {
    const items = Array.from({ length: MAX_END_ITEMS }, (_, i) => ({ pid: i + 101, start: 1000 }));
    const big = await post(srv, { action: 'end', group: 'app:waiter', items });
    assert.equal(big.status, 200);
    assert.deepEqual(killed, [101]); // only the one the fresh reading shows
    assert.equal(big.json.ended, 1); assert.equal(big.json.gone, MAX_END_ITEMS - 1);
    assert.deepEqual(big.json.freed, { cores: 0.5, memMb: 64 });
    assert.ok(big.json.view);
    const over = await post(srv, { action: 'end', items: [...items, { pid: 9999, start: 1 }] });
    assert.equal(over.status, 400);
    assert.equal(killed.length, 1);
  } finally { await srv.close(); }
});

// ---- Windows: one helper call for the whole list; the per-process route only as the fallback (for at most 10)

const winView = (n) => view(Array.from({ length: n }, (_, i) => proc(100 + i, 1000 + i)));
const winItems = (n) => Array.from({ length: n }, (_, i) => ({ pid: 100 + i, start: 1000 + i }));

test('win32: the whole list goes in one helper call, in start order, and the rows are told apart', async () => {
  const calls = [];
  const endBatch = async (entries) => { calls.push(entries); return entries.map((e, i) => ({ pid: e.pid, result: ['ended', 'gone', 'other_start', 'no_rights', 'not_in_job'][i] ?? 'ended', ...(i === 3 ? { err: 5 } : {}) })); };
  const ender = createEnder({ outsideView: async () => winView(6), platform: 'win32', endBatch, killAsync: never });
  const out = await ender.execute(await ender.prepare({ items: winItems(6) }));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].map((e) => e.pid), [100, 101, 102, 103, 104, 105]);
  assert.equal(out.ok, true);
  assert.equal(out.ended, 2);
  assert.equal(out.gone, 1);
  assert.equal(out.leftAlone.length, 2);
  assert.deepEqual(out.failed.map((f) => f.pid), [103]);
  assert.match(out.failed[0].error, /error 5/);
});

test('win32 fallback: helper cannot run, 3 processes go one by one without blocking', async () => {
  const seen = [];
  const killAsync = async (t) => { seen.push(t.pid); return t.pid === 101 ? { ok: false, error: 'Access is denied.' } : { ok: true }; };
  const ender = createEnder({ outsideView: async () => winView(3), platform: 'win32', endBatch: async () => null, killAsync });
  const out = await ender.execute(await ender.prepare({ items: winItems(3) }));
  assert.deepEqual(seen, [100, 101, 102]);
  assert.equal(out.ended, 2);
  assert.deepEqual(out.failed.map((f) => f.pid), [101]);
});

test('win32 fallback: 10 still go the slow way, the 11th is said not to be tried, and the helper is not blamed for nothing', async () => {
  let n = 0;
  const killAsync = async () => { n += 1; return { ok: true }; };
  const ender = createEnder({ outsideView: async () => winView(11), platform: 'win32', endBatch: async () => null, killAsync });
  const ten = await ender.execute(await ender.prepare({ items: winItems(10) }));
  assert.equal(ten.ended, 10); assert.equal(n, 10);
  n = 0;
  const eleven = await ender.execute(await ender.prepare({ items: winItems(11) }));
  assert.equal(eleven.ok, true); assert.equal(n, 10); assert.equal(eleven.ended, 10);
  assert.equal(eleven.notTried.length, 1);
  assert.match(eleven.message, /1 was not tried/);
  assert.doesNotMatch(eleven.message, /Nothing was ended/);
});

test('win32: after a helper crash the list is read again and each process is said to be gone, still running or not known', async () => {
  let reads = 0; const seen = [];
  const outsideView = async () => {
    reads += 1;
    if (reads === 1) return winView(4); // the page's check before ending
    return view([proc(102, 1002), proc(103, 9999)]); // 100 and 101 are gone, 103 has another start now, 102 still runs
  };
  const killAsync = async (t) => { seen.push(t.pid); return { ok: true }; };
  const ender = createEnder({ outsideView, platform: 'win32', endBatch: async () => { throw new Error('the helper crashed'); }, killAsync });
  const out = await ender.execute(await ender.prepare({ items: winItems(4) }));
  assert.equal(reads, 2);
  assert.deepEqual(seen, [102], 'only the one still running goes the slow way');
  assert.equal(out.ok, true); assert.equal(out.ended, 1); assert.equal(out.gone, 2);
  assert.deepEqual(out.leftAlone.map((l) => l.pid), [103]);
  assert.match(out.message, /read again/);
  assert.doesNotMatch(out.message, /Nothing was ended/);
});

test('win32: a helper that timed out and a list that cannot be read again say it is not known which ended', async () => {
  let reads = 0;
  const outsideView = async () => { reads += 1; if (reads === 1) return winView(3); throw new Error('no list'); };
  const ender = createEnder({ outsideView, platform: 'win32', endBatch: async () => null, killAsync: never });
  const out = await ender.execute(await ender.prepare({ items: winItems(3) }));
  assert.equal(out.ok, false);
  assert.equal(out.message, 'It is not known which of them ended. Look at the list again in a few seconds.');
  assert.doesNotMatch(out.message, /Nothing was ended/);
});

test('win32 fallback: 20 s in all, the rest is said not to be tried, and each call gets only the time that is left', async () => {
  let t = 0; const given = [];
  const killAsync = async (target, o) => { given.push(o.timeoutMs); t += 12_000; return { ok: true }; };
  const ender = createEnder({ outsideView: async () => winView(5), platform: 'win32', endBatch: async () => null, killAsync, clock: () => t });
  const out = await ender.execute(await ender.prepare({ items: winItems(5) }));
  assert.deepEqual(given, [20_000, 8_000]);
  assert.equal(out.ended, 2); assert.equal(out.notTried.length, 3);
  assert.match(out.message, /3 were not tried/);
});

test('psKillAsync maps the PowerShell exit codes like the synchronous route and never blocks', async () => {
  const mk = (code, err = '') => () => {
    const c = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {};
    setImmediate(() => { if (err) c.stderr.emit('data', err); c.emit('close', code); });
    return c;
  };
  assert.deepEqual(await psKillAsync({ pid: 500, creationTime: 1 }, { spawn: mk(0) }), { ok: true });
  assert.deepEqual(await psKillAsync({ pid: 500, creationTime: 1 }, { spawn: mk(128) }), { ok: true, gone: true });
  assert.deepEqual(await psKillAsync({ pid: 500, creationTime: 1 }, { spawn: mk(129) }), { ok: true, gone: true, skipped: 'pid-reused' });
  assert.deepEqual(await psKillAsync({ pid: 500, creationTime: 1 }, { spawn: mk(1, 'denied') }), { ok: false, error: 'denied' });
  assert.equal((await psKillAsync({ pid: 2, creationTime: 1 }, { spawn: never })).ok, false);
  assert.equal((await psKillAsync({ pid: 500 }, { spawn: never })).ok, false);
});

test('a shared runtime group: ending more than one of its processes is refused with shared-group; one process still goes', async () => {
  const v = view([proc(101, 1000), proc(102, 1001)], { key: 'app:node.js', name: 'Node.js', shared: true });
  const ender = createEnder({ outsideView: async () => v, kill: never });
  const two = await ender.prepare({ group: 'app:node.js', items: [{ pid: 101, start: 1000 }, { pid: 102, start: 1001 }] });
  assert.equal(two.ok, false); assert.equal(two.code, 'shared-group');
  assert.match(two.message, /one by one/);
  // Naming the processes without the group does not get round it.
  const bare = await ender.prepare({ items: [{ pid: 101, start: 1000 }, { pid: 102, start: 1001 }] });
  assert.equal(bare.code, 'shared-group');
  const one = await ender.prepare({ group: 'app:node.js', items: [{ pid: 101, start: 1000 }] });
  assert.equal(one.ok, true); assert.equal(one.targets.length, 1);
  // A group that is not shared still takes a whole-group end.
  const plain = await createEnder({ outsideView: async () => view([proc(101, 1000), proc(102, 1001)]), kill: never })
    .prepare({ group: 'app:waiter', items: [{ pid: 101, start: 1000 }, { pid: 102, start: 1001 }] });
  assert.equal(plain.ok, true); assert.equal(plain.targets.length, 2);
});

test('end action: a log row that cannot be written to an existing file ends nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-end-'));
  mkdirSync(join(dir, CONTROL_LOG)); // the log "exists", but no row can be appended to it
  let kills = 0;
  const ender = createEnder({ outsideView: async () => view([proc(101, 1000)]), kill: () => { kills += 1; return { ok: true }; } });
  const a = createActions({ dir, readStatus: () => ({ ok: true, queue: [], resources: [] }), now: () => 5000, ender });
  const out = await a.run({ action: 'end', items: [{ pid: 101, start: 1000 }] });
  assert.equal(out.ok, false); assert.equal(out.code, 'log-failed');
  assert.equal(kills, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('End limited to one program file name: the fresh reading decides, whatever the request says', async () => {
  const mixed = view([proc(101, 1000, { name: 'zz-waiter.exe' }), proc(102, 2000, { name: 'waiter.exe' }), proc(103, 3000, { name: 'ZZ-WAITER.EXE' })]);
  const killed = [];
  const ender = createEnder({ outsideView: async () => mixed, kill: (t) => { killed.push(t.pid); return { ok: true }; }, only: 'zz-waiter.exe' });
  const out = await ender.execute(await ender.prepare({ items: [{ pid: 101, start: 1000 }, { pid: 102, start: 2000 }, { pid: 103, start: 3000 }], group: 'app:waiter', name: 'zz-waiter.exe' }));
  assert.deepEqual(killed, [101, 103]);
  assert.equal(out.ended, 2);
  assert.deepEqual(out.leftAlone.map((l) => l.pid), [102]);
  const none = createEnder({ outsideView: async () => mixed, kill: never, only: 'zz-waiter.exe' });
  const o2 = await none.execute(await none.prepare({ items: [{ pid: 102, start: 2000 }] }));
  assert.equal(o2.ended, 0);
});

test('vet leaves alone a process that matches the reap_never list, even when the view did not mark it', async () => {
  const { parseNever } = await import('../scripts/lib/reaper.mjs');
  const v = view([proc(101, 1000, { name: 'zz-keepme.exe', cmd: 'zz-keepme --serve' }), proc(102, 2000)]);
  const r = vet([{ pid: 101, start: 1000 }, { pid: 102, start: 2000 }], v, null, null, parseNever('zz-keepme'));
  assert.deepEqual(r.targets.map((t) => t.pid), [102]);
  assert.match(r.leftAlone[0].why, /never-end list \(zz-keepme\)/);
});
