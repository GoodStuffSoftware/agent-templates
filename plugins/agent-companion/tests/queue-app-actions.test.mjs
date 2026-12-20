// scripts/lib/queue-app/actions.mjs and the POST route of server.mjs: made-up tickets in a temporary ledger folder, a fake reading.
import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import {
  createActions, describeActions, decorateView, controlMode, canonDir, placeBetween, sortKeyOf,
} from '../scripts/lib/queue-app/actions.mjs';
import { startQueueServer, withoutQueueGroup, MAX_BODY_BYTES } from '../scripts/lib/queue-app/server.mjs';
import { setLeaseCancel, acquire, resourceStatus } from '../scripts/ci-budget.mjs';

const ids = [1, 2, 3, 4].map((n) => n.toString(16).padStart(12, '0'));
const T0 = 1_700_000_000_000;

function ledger(tickets) {
  const dir = mkdtempSync(join(tmpdir(), 'qa-actions-'));
  for (const t of tickets) writeFileSync(join(dir, `ticket-${t.id}.json`), JSON.stringify(t));
  return dir;
}
const mk = (n, over = {}) => ({ id: ids[n], kind: 'run', label: `job ${n + 1}`, createdAt: T0 + n * 1000, ctl: 1, position: n + 1, ...over });
const fixture = (over = {}, clock = () => T0 + 99_000) => {
  const tickets = [mk(0), mk(1), mk(2), mk(3)].map((t, i) => ({ ...t, ...(over[i] ?? {}) }));
  const dir = ledger(tickets);
  let status = { ok: true, dir, queue: tickets, resources: [] };
  const rows = [];
  const a = createActions({ dir, readStatus: () => status, now: clock, log: (r) => { rows.push(r); return true; } });
  return { dir, tickets, a, rows, setStatus: (s) => { status = s; }, side: (id, ext) => { const f = join(dir, `ticket-${id}.${ext}`); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null; } };
};
const body = (n, action, extra = {}) => ({ action, id: ids[n], queuedAt: T0 + n * 1000, label: `job ${n + 1}`, ...extra });

test('placeBetween: a number strictly between, room before the first and after the last, null when there is none', () => {
  assert.equal(placeBetween(10, 20), 15);
  assert.equal(placeBetween(null, 20), 20 - 1000);
  assert.equal(placeBetween(10, null), 1010);
  assert.equal(placeBetween(5, 5), null);
  assert.equal(placeBetween(null, null), null);
});

test('move up puts the job between the two above it; createdAt is not touched', async () => {
  const f = fixture();
  const r = await f.a.run(body(2, 'move-up'));
  assert.equal(r.ok, true);
  const o = f.side(ids[2], 'order');
  assert.ok(o.sortAt > sortKeyOf(f.tickets[0]) && o.sortAt < sortKeyOf(f.tickets[1]));
  assert.equal(o.front, false);
  assert.equal(f.rows.length, 1);
  assert.deepEqual([f.rows[0].action, f.rows[0].id, f.rows[0].label], ['move-up', ids[2], 'job 3']);
});

test('move up from second place goes before the first; the first and the last cannot move further', async () => {
  const f = fixture();
  assert.equal((await f.a.run(body(1, 'move-up'))).ok, true);
  assert.ok(f.side(ids[1], 'order').sortAt < sortKeyOf(f.tickets[0]));
  const top = await f.a.run(body(0, 'move-up'));
  assert.equal(top.ok, false); assert.match(top.message, /already first/);
  const last = await f.a.run(body(3, 'move-down'));
  assert.equal(last.ok, false); assert.match(last.message, /already last/);
  assert.equal(f.side(ids[3], 'order'), null);
});

test('a job alone at the front says once that it is the only one there, whichever way it is asked to move', async () => {
  const f = fixture({ 2: { front: true } });
  const d = describeActions(f.tickets[2], f.tickets);
  assert.equal(d['move-up'].ok, false);
  assert.equal(d['move-up'].why, 'It is the only job at the front.');
  assert.equal(d['move-down'].why, d['move-up'].why, 'the same sentence both ways, so the page shows it once');
  const up = await f.a.run(body(2, 'move-up'));
  assert.equal(up.ok, false); assert.match(up.message, /only job at the front/);
  assert.doesNotMatch(up.message, /already/);
  const lone = fixture();
  const solo = describeActions(lone.tickets[0], [lone.tickets[0]]);
  assert.equal(solo['move-up'].why, 'It is the only job in line.');
  assert.equal(solo['move-down'].why, solo['move-up'].why);
});

test('a pause is worded the same way everywhere: "52 min", "1 h", "1 h 30 min"', async () => {
  const f = fixture();
  const r = await f.a.run(body(1, 'pause', { minutes: 60 }));
  assert.equal(r.ok, true);
  assert.match(r.message, /^Paused for 1 h\. /);
  assert.doesNotMatch(r.message, /1 h 0 min|60 min/);
  const g = fixture();
  assert.match((await g.a.run(body(1, 'pause', { minutes: 52 }))).message, /^Paused for 52 min\. /);
  const h = fixture();
  assert.match((await h.a.run(body(1, 'pause', { minutes: 90 }))).message, /^Paused for 1 h 30 min\. /);
});

test('move down puts the job between the two below it', async () => {
  const f = fixture();
  assert.equal((await f.a.run(body(0, 'move-down'))).ok, true);
  const o = f.side(ids[0], 'order');
  assert.ok(o.sortAt > sortKeyOf(f.tickets[1]) && o.sortAt < sortKeyOf(f.tickets[2]));
});

test('to the front sets front, normal place takes both marks away', async () => {
  const f = fixture();
  assert.equal((await f.a.run(body(3, 'front'))).ok, true);
  assert.equal(f.side(ids[3], 'order').front, true);
  assert.equal((await f.a.run(body(3, 'normal'))).ok, true);
  assert.equal(f.side(ids[3], 'order'), null);
});

test('a second job to the front goes before the first one that is there', async () => {
  const f = fixture();
  await f.a.run(body(2, 'front'));
  const st = { ok: true, queue: f.tickets.map((t) => (t.id === ids[2] ? { ...t, front: true } : t)), resources: [] };
  f.setStatus(st);
  assert.equal((await f.a.run(body(3, 'front'))).ok, true);
  const o = f.side(ids[3], 'order');
  assert.ok(o.front && o.sortAt < sortKeyOf(f.tickets[2]));
});

test('drag: place before another job, or last', async () => {
  const f = fixture();
  assert.equal((await f.a.run(body(3, 'place', { before: ids[1] }))).ok, true);
  const o = f.side(ids[3], 'order');
  assert.ok(o.sortAt > sortKeyOf(f.tickets[0]) && o.sortAt < sortKeyOf(f.tickets[1]));
  assert.equal((await f.a.run(body(0, 'place', { before: null }))).ok, true);
  assert.ok(f.side(ids[0], 'order').sortAt > sortKeyOf(f.tickets[3]));
  const bad = await f.a.run(body(0, 'place', { before: 'f'.repeat(12) }));
  assert.equal(bad.ok, false);
});

test('pause lasts an hour by default and never more than the 4 h limit; resume lifts it', async () => {
  const f = fixture({}, Date.now); // the queue's own setters run on the real clock, so the hold's end is read against it
  assert.equal((await f.a.run(body(0, 'pause'))).ok, true);
  const p = f.side(ids[0], 'paused');
  assert.equal(p.by, 'operator');
  assert.ok(Math.abs(p.until - p.at - 3600_000) < 1000, 'an hour, give or take the clock reads');
  assert.equal((await f.a.run(body(1, 'pause', { minutes: 99999 }))).ok, true);
  const q = f.side(ids[1], 'paused');
  assert.ok(Math.abs(q.until - q.at - 4 * 3600_000) < 1000);
  assert.equal((await f.a.run(body(0, 'resume'))).ok, true);
  assert.equal(f.side(ids[0], 'paused'), null);
});

test('a job of an older runner (no ctl) can only be paused', async () => {
  const f = fixture({ 1: { ctl: undefined } });
  const old = f.tickets[1];
  delete old.ctl;
  writeFileSync(join(f.dir, `ticket-${old.id}.json`), JSON.stringify(old));
  for (const a of ['move-up', 'move-down', 'front']) {
    const r = await f.a.run(body(1, a));
    assert.equal(r.ok, false, a);
    assert.match(r.message, /older version/);
  }
  assert.equal((await f.a.run(body(1, 'pause'))).ok, true);
  const d = describeActions(old, f.tickets);
  assert.equal(d['move-up'].ok, false);
  assert.equal(d.pause.ok, true);
});

test('a job that has started is "started already", one that left is "gone", one with another wait start is "gone"', async () => {
  const f = fixture();
  const rest = f.tickets.filter((t) => t.id !== ids[0]);
  f.setStatus({ ok: true, queue: rest, resources: [{ name: 'box', holders: [{ id: 'lease1', tid: ids[0], label: 'job 1', startedAt: T0 + 5 }] }] });
  const s = await f.a.run(body(0, 'move-up'));
  assert.deepEqual([s.ok, s.code], [false, 'gone']);
  assert.match(s.message, /started already/);
  const g = await f.a.run(body(0, 'pause', { label: 'something else' }));
  f.setStatus({ ok: true, queue: rest, resources: [] });
  const g2 = await f.a.run(body(0, 'pause'));
  assert.match(g2.message, /gone/);
  assert.equal(g.ok, false);
  f.setStatus({ ok: true, queue: f.tickets, resources: [] });
  const other = await f.a.run({ ...body(0, 'pause'), queuedAt: T0 + 7 });
  assert.match(other.message, /gone/);
  assert.equal(f.side(ids[0], 'paused'), null);
  assert.equal(f.rows.length, 0); // nothing was logged for a refused request
});

test('a started job with no label is "started already" when the holder is the one the status really hands out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-real-'));
  try {
    const opts = {
      dir, now: () => T0, sleep: () => {}, isAlive: () => true, sampler: () => 0, budget: 8, cores: 8, staleMs: 1e12,
      rules: { version: 1, resources: {}, classes: [], rules: [] }, env: {}, legacyDir: join(dir, 'legacy'), log: () => {},
      registerExit: false, heartbeat: 'off', session: '', project: 'p', repo: 'r', worktree: dir,
      freemem: () => 64 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, reap: { policy: 'off', never: '' },
    };
    acquire({ ...opts, kind: 'targeted', pid: 900 });
    const file = readdirSync(dir).find((n) => /^lease-[0-9a-f]+\.json$/.test(n));
    const rec = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    rec.tid = ids[0]; rec.label = ''; // a job started without a label, from the ticket ids[0]
    writeFileSync(join(dir, file), JSON.stringify(rec));
    const status = resourceStatus(opts);
    const holder = status.resources.flatMap((r) => r.holders).find((h) => h.id === file.slice(6, -5));
    assert.equal(holder.tid, ids[0], 'the status hands out the ticket id');
    const rows = [];
    const a = createActions({ dir, readStatus: () => ({ ...status, queue: [] }), now: () => T0, log: (r) => { rows.push(r); return true; } });
    const r = await a.run({ action: 'pause', id: ids[0], queuedAt: T0, label: '' });
    assert.deepEqual([r.ok, r.code], [false, 'gone']);
    assert.match(r.message, /started already/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a ticket that left between the check and the write is turned into plain words and leaves no file', async () => {
  const f = fixture();
  rmSync(join(f.dir, `ticket-${ids[2]}.json`));
  const r = await f.a.run(body(2, 'pause'));
  assert.equal(r.ok, false);
  assert.match(r.message, /gone|started/);
  assert.equal(f.side(ids[2], 'paused'), null);
});

test('the row is written before the action, and a log that cannot be written stops the action', async () => {
  const f = fixture();
  const order = [];
  const a = createActions({
    dir: f.dir, readStatus: () => ({ ok: true, queue: f.tickets, resources: [] }), now: () => T0,
    log: () => { order.push(f.side(ids[0], 'paused') ? 'after' : 'before'); return true; },
  });
  await a.run(body(0, 'pause'));
  assert.deepEqual(order, ['before']);
  const failing = createActions({ dir: f.dir, readStatus: () => ({ ok: true, queue: f.tickets, resources: [] }), log: () => false });
  const r = await failing.run(body(1, 'pause'));
  assert.equal(r.code, 'log-failed');
  assert.equal(f.side(ids[1], 'paused'), null);
});

test('the real log: control.jsonl in the ledger folder, one row per action', async () => {
  const f = fixture();
  const a = createActions({ dir: f.dir, readStatus: () => ({ ok: true, queue: f.tickets, resources: [] }), now: () => T0 });
  await a.run(body(0, 'pause'));
  const rows = readFileSync(join(f.dir, 'control.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].action, rows[0].id, rows[0].label], ['pause', ids[0], 'job 1']);
});

test('bad requests are refused before anything is read', async () => {
  const f = fixture();
  for (const b of [null, [], {}, { action: 'nope', id: ids[0], queuedAt: T0 }, { action: 'pause', id: '../x', queuedAt: T0 }, { action: 'pause', id: ids[0] }]) {
    assert.equal((await f.a.run(b)).code, 'bad-request');
  }
});

test('a name from the object prototype is an unknown action, not an action', async () => {
  const f = fixture();
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.deepEqual(await f.a.run(body(0, name)), { ok: false, code: 'bad-request', message: 'That action is not known.' }, name);
  }
});

test('decorateView adds the marks and the action list; with controls off it adds no actions', () => {
  const q = [mk(0), mk(1, { sortAt: T0 + 500, paused: true, pausedBy: 'operator', pausedUntil: T0 + 60_000 })];
  const view = () => ({ waiting: [{ id: ids[0] }, { id: ids[1] }] });
  const on = decorateView(view(), { queue: q }, { enabled: true });
  assert.equal(on.waiting[1].moved, true);
  assert.equal(on.waiting[1].pausedBy, 'you');
  assert.ok(on.waiting[1].actions.resume.ok && on.waiting[1].actions.normal.ok && !on.waiting[1].actions.pause);
  assert.equal(on.waiting[0].actions['move-up'].ok, false);
  const off = decorateView(view(), { queue: q }, { enabled: false });
  assert.deepEqual(off.waiting[1].actions, {});
  assert.equal(off.waiting[1].pausedBy, 'you');
});

test('controlMode: a normal terminal has controls, an agent session does not, unless the queue is its own', () => {
  assert.equal(controlMode({}, '/d', '/d').enabled, true);
  const agent = controlMode({ CLAUDECODE: '1' }, '/d', '/d');
  assert.equal(agent.enabled, false);
  assert.match(agent.why, /agent session/);
  assert.equal(controlMode({ CLAUDE_CODE_SESSION_ID: 'x' }, '/d', '/d').enabled, false);
  assert.equal(controlMode({ CLAUDECODE: '1', CI_BUDGET_DIR: '/own' }, '/d', '/own').enabled, true);
  assert.equal(controlMode({ CLAUDECODE: '1', CI_BUDGET_DIR: '/d' }, '/d', '/d').enabled, false);
});

test('withoutQueueGroup takes the queue group out and keeps its cores in the total', () => {
  const v = withoutQueueGroup({ cores: { total: 8, busy: 4, accounted: 3, short: 1 }, groups: [{ kind: 'queue', cores: 1.5 }, { kind: 'app', cores: 1.5 }] });
  assert.deepEqual(v.groups.map((g) => g.kind), ['app']);
  assert.equal(v.cores.queue, 1.5);
  assert.equal(v.cores.accounted, 3);
});

// ---------------------------------------------------------------- the POST route

async function boot({ enabled = true, end } = {}) {
  const f = fixture();
  const calls = [];
  const srv = await startQueueServer({
    readStatus: () => ({ ok: true, queue: f.tickets, resources: [] }),
    buildView: (s) => ({ v: 1, ok: true, at: 1, waiting: s.queue.map((q) => ({ id: q.id })), running: [] }),
    pageDir: f.dir, key: 'k'.repeat(32), idleMs: 60_000, startMs: 60_000,
    actions: { run: async (b) => { calls.push(b); return { ok: true, message: 'done' }; } },
    controls: { enabled, why: 'View only: test.', ...(end ? { end } : {}) },
  });
  const send = (opts = {}) => new Promise((resolve) => {
    const data = opts.body === undefined ? '' : (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
    const r = request({
      host: '127.0.0.1', port: srv.port, path: opts.path ?? '/api/action', method: opts.method ?? 'POST',
      headers: {
        host: opts.host ?? `127.0.0.1:${srv.port}`, 'x-queue-key': opts.key === undefined ? srv.key : opts.key,
        ...(opts.origin === null ? {} : { origin: opts.origin ?? `http://127.0.0.1:${srv.port}` }),
        'content-type': opts.type ?? 'application/json', 'content-length': Buffer.byteLength(data),
      },
    }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(t); } catch { return null; } })() })); });
    r.on('error', () => resolve({ status: 0 }));
    r.end(data);
  });
  return { srv, calls, send, close: () => srv.close() };
}

test('POST /api/action: the right host, key, origin and type pass; the view comes back with the answer', async () => {
  const t = await boot();
  const ok = await t.send({ body: { action: 'pause', id: ids[0], queuedAt: 1 } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.view.waiting.length, 4);
  assert.equal(ok.json.view.controls.enabled, true);
  assert.equal(t.calls.length, 1);
  await t.close();
});

test('POST /api/action: wrong host, key, origin or type, other methods and too big bodies are refused and nothing runs', async () => {
  const t = await boot();
  const b = { action: 'pause', id: ids[0], queuedAt: 1 };
  assert.equal((await t.send({ body: b, host: 'evil.example:80' })).status, 403);
  assert.equal((await t.send({ body: b, key: 'wrong' })).status, 403);
  assert.equal((await t.send({ body: b, key: null })).status, 403);
  assert.equal((await t.send({ body: b, origin: 'http://evil.example' })).status, 403);
  assert.equal((await t.send({ body: b, origin: null })).status, 403);
  assert.equal((await t.send({ body: b, type: 'text/plain' })).status, 415);
  assert.equal((await t.send({ body: b, type: 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await t.send({ body: 'x'.repeat(MAX_BODY_BYTES + 1) })).status, 413);
  assert.equal((await t.send({ body: '{not json' })).status, 400);
  assert.equal((await t.send({ body: '[1]' })).status, 400);
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) assert.equal((await t.send({ method, body: undefined })).status, 405, method);
  assert.equal((await t.send({ path: '/api/queue', body: b })).status, 405); // the other routes stay read only
  assert.equal(t.calls.length, 0);
  await t.close();
});

test('view only: the route says why and runs nothing, and the view says it has no controls', async () => {
  const t = await boot({ enabled: false });
  const r = await t.send({ body: { action: 'pause', id: ids[0], queuedAt: 1 } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'view-only');
  assert.match(r.json.message, /View only/);
  assert.equal(t.calls.length, 0);
  const q = await new Promise((resolve) => {
    request({ host: '127.0.0.1', port: t.srv.port, path: '/api/queue', headers: { host: `127.0.0.1:${t.srv.port}`, 'x-queue-key': t.srv.key } }, (res) => { let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve(JSON.parse(s))); }).end();
  });
  assert.deepEqual(q.controls, { enabled: false, why: 'View only: test.', endEnabled: false, endWhy: 'View only: test.', endOnly: null });
  assert.deepEqual(q.waiting[0].actions, {});
  await t.close();
});

// ---- cancel, stop new jobs, let them start again ----

test('cancel writes the cancel mark and one row, and says the command will not run', async () => {
  const f = fixture();
  const r = await f.a.run(body(1, 'cancel'));
  assert.equal(r.ok, true);
  assert.match(r.message, /Its command will not run/);
  assert.ok(f.side(ids[1], 'cancel'), 'the ticket has its cancel mark');
  assert.equal(f.rows.length, 1);
  assert.deepEqual([f.rows[0].action, f.rows[0].id], ['cancel', ids[1]]);
});

test('cancel of a job that started meanwhile says so and cancels nothing', async () => {
  const f = fixture();
  const r = await f.a.run(body(0, 'cancel'));
  assert.equal(r.ok, true);
  // The queue's own refusal, by code, in plain words.
  const refuse = (code, extra = {}) => createActions({ dir: f.dir, readStatus: () => ({ ok: true, dir: f.dir, queue: f.tickets, resources: [] }), now: () => T0 + 99_000, log: () => true, ops: { cancel: () => ({ ok: false, code, error: 'raw words', ...extra }) } });
  const started = await refuse('started').run(body(1, 'cancel'));
  assert.equal(started.ok, false);
  assert.equal(started.message, 'It has started already, so it was not cancelled.');
  const busy = await refuse('busy').run(body(1, 'cancel'));
  assert.equal(busy.message, 'The queue is busy. Try again.');
  const old = await refuse('no-ctl').run(body(1, 'cancel'));
  assert.equal(old.code, 'not-possible');
  const odd = await refuse('weird').run(body(1, 'cancel'));
  assert.equal(odd.message, 'raw words', 'an unknown code shows the queue own text, never nothing');
});

test('a job of an older version has no Cancel button and a reason', () => {
  const q = [mk(0, { ctl: 0 }), mk(1, { kind: 'wrap' }), mk(2)];
  const view = { waiting: [{ id: ids[0] }, { id: ids[1] }, { id: ids[2] }] };
  const on = decorateView(view, { queue: q }, { enabled: true });
  assert.equal(on.waiting[0].actions.cancel.ok, false);
  assert.ok(on.waiting[0].actions.cancel.why);
  assert.equal(on.waiting[1].actions.cancel.ok, false);
  assert.match(on.waiting[1].actions.cancel.why, /kind of job/);
  assert.equal(on.waiting[2].actions.cancel.ok, true);
});

test('stop new jobs: a time in minutes, capped at 4 hours, default 1 hour, one row, no job needed', async () => {
  const f = fixture({}, () => Date.now()); // the queue's own stop reads the real clock
  const read = () => JSON.parse(readFileSync(join(f.dir, 'operator-stop.json'), 'utf8'));
  const near = (until, min) => Math.abs(until - (Date.now() + min * 60_000)) < 5000;
  const r = await f.a.run({ action: 'stop', minutes: 15 });
  assert.equal(r.ok, true);
  assert.match(r.message, /New jobs are stopped for 15 min\. Running jobs carry on\./);
  assert.ok(near(read().until, 15));
  assert.equal(f.rows.at(-1).action, 'stop');
  assert.equal(f.rows.at(-1).minutes, 15);
  await f.a.run({ action: 'stop' });
  assert.ok(near(read().until, 60), 'default is 1 hour');
  await f.a.run({ action: 'stop', minutes: 99999 });
  assert.ok(near(read().until, 240), 'capped at 4 hours');
});

test('let them start again removes the stop; a refusal from the queue is said in plain words', async () => {
  const f = fixture({}, () => Date.now());
  await f.a.run({ action: 'stop', minutes: 60 });
  assert.equal(existsSync(join(f.dir, 'operator-stop.json')), true);
  const r = await f.a.run({ action: 'unstop' });
  assert.equal(r.ok, true);
  assert.equal(existsSync(join(f.dir, 'operator-stop.json')), false);
  assert.equal(f.rows.at(-1).action, 'unstop');
  const bad = createActions({ dir: f.dir, readStatus: () => ({ ok: true, dir: f.dir, queue: [], resources: [] }), now: () => T0, log: () => true, ops: { stop: () => ({ ok: false, code: 'busy', error: 'x' }) } });
  assert.equal((await bad.run({ action: 'stop', minutes: 60 })).message, 'The queue is busy. Try again.');
});

test('stop and unstop need the log to be writable like every other action', async () => {
  const f = fixture();
  const a = createActions({ dir: f.dir, readStatus: () => ({ ok: true, dir: f.dir, queue: [], resources: [] }), now: () => T0, log: () => false });
  const r = await a.run({ action: 'stop', minutes: 15 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'log-failed');
  assert.equal(existsSync(join(f.dir, 'operator-stop.json')), false);
});

// ---- running jobs: cancel, slow down, normal speed. Made-up lease files in a folder of their own; the real lease setters write the marks. ----

const RID = (9).toString(16).padStart(12, '0');
const RSTART = T0 + 5000;
const CTL_OK = { v: 1, at: T0, pid: 1, state: 'running', req: null, can: { cancel: true, slow: true }, why: { cancel: null, slow: null }, slow: false, left: [] };

function runFixture(ctl = CTL_OK, { start = RSTART, clock = () => T0 + 99_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qa-run-'));
  writeFileSync(join(dir, `lease-${RID}.json`), JSON.stringify({ id: RID, kind: 'run', startedAt: start }));
  if (ctl) writeFileSync(join(dir, `lease-${RID}.ctl`), JSON.stringify(ctl));
  const holder = { id: RID, kind: 'run', label: 'a test run', startedAt: start, alive: true, units: 2, ...(ctl ? { control: { state: ctl.state, can: ctl.can, why: ctl.why, slow: ctl.slow, left: ctl.left, ...(ctl.spared ? { spared: ctl.spared } : {}) } } : {}) };
  let status = { ok: true, dir, queue: [], resources: [{ name: 'box', holders: [holder] }] };
  const rows = [];
  const a = createActions({ dir, readStatus: () => status, now: clock, log: (r) => { rows.push(r); return true; } });
  return { dir, a, rows, setStatus: (s) => { status = s; }, has: (ext) => existsSync(join(dir, `lease-${RID}.${ext}`)), mark: (ext) => JSON.parse(readFileSync(join(dir, `lease-${RID}.${ext}`), 'utf8')) };
}
const runBody = (action, extra = {}) => ({ action, id: RID, startedAt: RSTART, label: 'a test run', ...extra });

test('cancel-run writes the cancel mark and one log row, and says it is cancelling', async () => {
  const f = runFixture();
  const r = await f.a.run(runBody('cancel-run'));
  assert.equal(r.ok, true);
  assert.match(r.message, /^Cancelling\./);
  assert.equal(f.mark('cancel').by, 'operator');
  assert.equal(f.rows.length, 1);
  assert.deepEqual([f.rows[0].action, f.rows[0].id, f.rows[0].label, f.rows[0].startedAt], ['cancel-run', RID, 'a test run', RSTART]);
});

test('slow-run writes the slow mark, normal-run takes it away', async () => {
  const f = runFixture();
  const r = await f.a.run(runBody('slow-run'));
  assert.equal(r.ok, true);
  assert.match(r.message, /slow/i);
  assert.equal(f.has('slow'), true);
  assert.equal(f.has('cancel'), false);
  // the wrapper has answered: now it is slowed down, so normal speed is possible and slow is not
  const slowed = runFixture({ ...CTL_OK, slow: true });
  slowed.dir && writeFileSync(join(slowed.dir, `lease-${RID}.slow`), '{}');
  const again = await slowed.a.run(runBody('slow-run'));
  assert.equal(again.ok, false);
  assert.equal(again.message, 'It is slowed down already.');
  const back = await slowed.a.run(runBody('normal-run'));
  assert.equal(back.ok, true);
  assert.equal(slowed.has('slow'), false);
  assert.deepEqual(slowed.rows.map((x) => x.action), ['normal-run']);
});

test('normal speed at normal speed is refused in one sentence and nothing is written or logged', async () => {
  const f = runFixture();
  const r = await f.a.run(runBody('normal-run'));
  assert.equal(r.ok, false);
  assert.equal(r.message, 'It runs at normal speed already.');
  assert.equal(f.rows.length, 0);
});

test('a job that has ended, or another run with the same id, is refused and nothing is written', async () => {
  const f = runFixture();
  f.setStatus({ ok: true, queue: [], resources: [{ name: 'box', holders: [] }] });
  const gone = await f.a.run(runBody('cancel-run'));
  assert.equal(gone.ok, false); assert.equal(gone.code, 'gone');
  assert.match(gone.message, /ended already, so there is nothing to cancel/);
  const other = runFixture(CTL_OK, { start: RSTART + 1 });
  const r = await other.a.run(runBody('cancel-run'));
  assert.equal(r.ok, false); assert.equal(r.code, 'gone');
  assert.match(r.message, /earlier run of this job/);
  assert.equal(other.has('cancel'), false);
  assert.equal(other.rows.length + f.rows.length, 0);
});

test('a job the page showed that ended between the reading and the write: the queue says ended, in plain words, and no mark stays', async () => {
  const f = runFixture();
  const r = await createActions({ dir: f.dir, readStatus: () => ({ ok: true, queue: [], resources: [{ name: 'box', holders: [{ id: RID, startedAt: RSTART, control: { can: { cancel: true, slow: true }, why: {}, state: 'running' } }] }] }), log: () => true, ops: { 'cancel-run': (d, id, o) => { rmSync(join(d, `lease-${id}.json`)); return setLeaseCancel(d, id, o); } } }).run(runBody('cancel-run'));
  assert.equal(r.ok, false); assert.equal(r.code, 'gone');
  assert.match(r.message, /ended already/);
  assert.equal(f.has('cancel'), false);
});

test('a job with no control record: every action says it was started by a version that cannot be stopped or slowed down', async () => {
  const f = runFixture(null);
  for (const a of ['cancel-run', 'slow-run']) {
    const r = await f.a.run(runBody(a));
    assert.equal(r.ok, false); assert.equal(r.code, 'not-possible');
    assert.equal(r.message, "This job was started by a version that can't be stopped or slowed down here.");
  }
  assert.equal(f.rows.length, 0);
});

test('a wrapper that says it cannot (no job object, not Windows, no speed control) gets the plain sentence of its code', async () => {
  const cases = [['no-job', "The queue can't see all processes of this job, so it can't be stopped or slowed down here."],
    ['not-windows', 'Stopping or slowing down a running job works only on Windows.'], ['no-slow', "The queue can't change the speed of this job."]];
  for (const [code, text] of cases) {
    const f = runFixture({ ...CTL_OK, can: { cancel: false, slow: false }, why: { cancel: code, slow: code } });
    for (const a of ['cancel-run', 'slow-run']) {
      const r = await f.a.run(runBody(a));
      assert.equal(r.ok, false); assert.equal(r.message, text, `${code} ${a}`);
    }
    assert.equal(f.has('cancel') || f.has('slow'), false);
  }
});

test('the queue\'s own refusal codes each turn into one plain sentence (ledger says not-possible, no-ctl, ended, io, bad-id, busy)', async () => {
  const f = runFixture();
  const say = (code, error) => createActions({ dir: f.dir, readStatus: () => ({ ok: true, queue: [], resources: [{ name: 'box', holders: [{ id: RID, startedAt: RSTART, control: { state: 'running', can: { cancel: true, slow: true }, why: {} } }] }] }), log: () => true, ops: { 'cancel-run': () => ({ ok: false, code, error }) } }).run(runBody('cancel-run'));
  assert.equal((await say('no-ctl')).message, "This job was started by a version that can't be stopped or slowed down here.");
  assert.equal((await say('not-possible', 'no-job')).message, "The queue can't see all processes of this job, so it can't be stopped or slowed down here.");
  assert.match((await say('ended')).message, /ended already/);
  assert.match((await say('io', 'the ledger is not writable (EPERM)')).message, /could not be written to just now, so nothing was changed\. Try again/);
  assert.match((await say('bad-id')).message, /not valid/);
  assert.equal((await say('busy')).message, 'The queue is busy. Try again.');
  assert.equal((await say('other', 'something odd\nsecond line')).message, 'something odd');
  assert.match((await say('whatever')).message, /did not accept the change/);
});

test('a job already being cancelled cannot be cancelled again or slowed down, and its normal-speed request is refused too', async () => {
  const f = runFixture({ ...CTL_OK, state: 'cancelling', req: 5 });
  assert.equal((await f.a.run(runBody('cancel-run'))).message, 'It is being cancelled already.');
  assert.match((await f.a.run(runBody('slow-run'))).message, /being cancelled/);
  assert.match((await f.a.run(runBody('normal-run'))).message, /being cancelled/);
  assert.equal(f.rows.length, 0);
});

test('a log that cannot be written stops a running-job action before anything is written', async () => {
  const f = runFixture();
  const a = createActions({ dir: f.dir, readStatus: () => ({ ok: true, queue: [], resources: [{ name: 'box', holders: [{ id: RID, startedAt: RSTART, control: { state: 'running', can: { cancel: true, slow: true }, why: {} } }] }] }), log: () => false });
  const r = await a.run(runBody('cancel-run'));
  assert.equal(r.ok, false); assert.equal(r.code, 'log-failed');
  assert.equal(f.has('cancel'), false);
});

test('bad requests for a running job are refused before the queue is read', async () => {
  const f = runFixture();
  let reads = 0;
  const a = createActions({ dir: f.dir, readStatus: () => { reads += 1; return {}; }, log: () => true });
  assert.equal((await a.run({ action: 'cancel-run', id: 'nope', startedAt: RSTART })).code, 'bad-request');
  assert.equal((await a.run({ action: 'cancel-run', id: RID })).code, 'bad-request');
  assert.equal((await a.run({ action: 'cancel-run', id: RID, startedAt: 'x' })).code, 'bad-request');
  assert.equal(reads, 0);
});

test('an unreadable queue changes nothing and says to try again', async () => {
  const f = runFixture();
  f.setStatus({ ok: false, error: 'x' });
  const r = await f.a.run(runBody('slow-run'));
  assert.equal(r.ok, false); assert.equal(r.code, 'unreadable');
  assert.match(r.message, /Try again/);
});

test('the real log: control.jsonl gets one row for a running job too', async () => {
  const f = runFixture();
  const a = createActions({ dir: f.dir, readStatus: () => ({ ok: true, queue: [], resources: [{ name: 'box', holders: [{ id: RID, label: 'a test run', startedAt: RSTART, control: { state: 'running', can: { cancel: true, slow: true }, why: {} } }] }] }) });
  assert.equal((await a.run(runBody('slow-run'))).ok, true);
  const row = JSON.parse(readFileSync(join(f.dir, 'control.jsonl'), 'utf8').trim());
  assert.deepEqual([row.action, row.id, row.startedAt], ['slow-run', RID, RSTART]);
});

// the route: the same checks as for waiting jobs, with the real actions behind it
async function bootRun({ enabled = true } = {}) {
  const f = runFixture();
  const srv = await startQueueServer({
    readStatus: () => ({ ok: true, queue: [], resources: [{ name: 'box', holders: [{ id: RID, label: 'a test run', startedAt: RSTART, control: { state: 'running', can: { cancel: true, slow: true }, why: {} } }] }] }),
    buildView: () => ({ v: 1, ok: true, at: 1, waiting: [], running: [] }),
    pageDir: f.dir, key: 'k'.repeat(32), idleMs: 60_000, startMs: 60_000,
    actions: createActions({ dir: f.dir, readStatus: () => ({ ok: true, queue: [], resources: [{ name: 'box', holders: [{ id: RID, label: 'a test run', startedAt: RSTART, control: { state: 'running', can: { cancel: true, slow: true }, why: {} } }] }] }), log: () => true }),
    controls: { enabled, why: 'View only: test.' },
  });
  const send = (opts = {}) => new Promise((resolve) => {
    const data = JSON.stringify(opts.body ?? runBody('slow-run'));
    const r = request({
      host: '127.0.0.1', port: srv.port, path: '/api/action', method: 'POST',
      headers: {
        host: opts.host ?? `127.0.0.1:${srv.port}`, 'x-queue-key': opts.key === undefined ? srv.key : opts.key,
        ...(opts.origin === null ? {} : { origin: opts.origin ?? `http://127.0.0.1:${srv.port}` }),
        'content-type': 'application/json', 'content-length': Buffer.byteLength(data),
      },
    }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(t); } catch { return null; } })() })); });
    r.on('error', () => resolve({ status: 0 }));
    r.end(data);
  });
  return { f, srv, send, close: () => srv.close() };
}

test('POST /api/action for a running job: the right key, host and origin pass; wrong ones and view only write no mark', async () => {
  const t = await bootRun();
  const bad = [{ host: 'evil.example:80' }, { key: 'wrong' }, { key: null }, { origin: 'http://evil.example' }, { origin: null }];
  for (const o of bad) assert.equal((await t.send(o)).status, 403, JSON.stringify(o));
  assert.equal(t.f.has('slow'), false, 'nothing was written by a refused request');
  const ok = await t.send({});
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.equal(t.f.has('slow'), true);
  const refused = await t.send({ body: runBody('cancel-run', { startedAt: RSTART + 7 }) });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, 'gone');
  assert.ok(refused.json.view, 'the view comes back with a refusal too');
  await t.close();
  const v = await bootRun({ enabled: false });
  const r = await v.send({ body: runBody('cancel-run') });
  assert.equal(r.status, 403); assert.equal(r.json.code, 'view-only');
  assert.equal(v.f.has('cancel'), false);
  await v.close();
});

test('a waiting full test run gets no Pause and no Cancel button, and a request for either is refused in one sentence', async () => {
  const q = [mk(0), mk(1, { kind: 'full', ctl: 0 }), mk(2)];
  const on = decorateView({ waiting: [{ id: ids[1] }] }, { queue: q }, { enabled: true });
  assert.equal(on.waiting[0].actions.pause, undefined);
  assert.equal(on.waiting[0].actions.cancel, undefined);
  const f = fixture({ 1: { kind: 'full', ctl: 0 } });
  for (const act of ['pause', 'cancel']) {
    const r = await f.a.run(body(1, act));
    assert.equal(r.ok, false, act);
    assert.equal(r.message, "A full test run can't be paused or cancelled here.");
    assert.equal(f.rows.length, 0, 'nothing logged');
  }
  assert.equal(f.side(ids[1], 'paused'), null);
});

test('the queue refusal code full-run is turned into the same sentence', async () => {
  const f = fixture();
  const a = createActions({ dir: f.dir, readStatus: () => ({ ok: true, queue: f.tickets, resources: [] }), now: () => T0, log: () => true,
    ops: { pause: () => ({ ok: false, code: 'full-run', error: 'raw' }) } });
  const r = await a.run(body(0, 'pause'));
  assert.equal(r.code, 'not-possible');
  assert.equal(r.message, "A full test run can't be paused or cancelled here.");
});

test('a log row that cannot be appended to an existing file stops every action that logs first', async () => {
  const f = fixture();
  mkdirSync(join(f.dir, 'control.jsonl')); // exists, but cannot be appended to
  const a = createActions({ dir: f.dir, readStatus: () => ({ ok: true, queue: f.tickets, resources: [] }), now: () => T0 });
  for (const b of [body(0, 'pause'), body(1, 'move-up'), { action: 'stop' }]) {
    const r = await a.run(b);
    assert.equal(r.code, 'log-failed', b.action);
  }
  assert.equal(f.side(ids[0], 'paused'), null);
  assert.equal(existsSync(join(f.dir, 'operator-stop.json')), false);
  // and a good folder still logs: the row read back is the row written
  const g = fixture();
  assert.equal((await createActions({ dir: g.dir, readStatus: () => ({ ok: true, queue: g.tickets, resources: [] }), now: () => T0 }).run(body(0, 'pause'))).ok, true);
});

test('controlMode: End is off from an agent session, also in a queue of its own; QUEUE_APP_END_ONLY limits it to one program file name', () => {
  assert.equal(controlMode({}, '/d', '/d').end.enabled, true);
  const own = controlMode({ CLAUDECODE: '1', CI_BUDGET_DIR: '/own' }, '/d', '/own');
  assert.equal(own.enabled, true, 'the other controls stay on in a queue of its own');
  assert.equal(own.end.enabled, false);
  assert.equal(own.end.why, 'Ending programs is off, because this page was started from an agent session. Start it from your own terminal to use it.');
  assert.equal(controlMode({ CLAUDECODE: '1' }, '/d', '/d').end.enabled, false);
  assert.equal(controlMode({ CLAUDE_CODE_SESSION_ID: 'x', CI_BUDGET_DIR: '/own' }, '/d', '/own').end.enabled, false);
  const only = controlMode({ CLAUDECODE: '1', CI_BUDGET_DIR: '/own', QUEUE_APP_END_ONLY: 'ZZ-Waiter.exe' }, '/d', '/own');
  assert.deepEqual(only.end, { enabled: true, why: '', only: 'zz-waiter.exe', onlyDir: canonDir('/own') });
  assert.equal(typeof only.end.onlyDir, 'string', 'the program file must lie inside the queue folder');
  for (const bad of ['C:\\x\\zz-waiter.exe', 'a/b.exe', '*.exe', '']) {
    assert.equal(controlMode({ CLAUDECODE: '1', CI_BUDGET_DIR: '/own', QUEUE_APP_END_ONLY: bad }, '/d', '/own').end.enabled, false, bad);
  }
  assert.equal(controlMode({ QUEUE_APP_END_ONLY: 'zz-waiter.exe' }, '/d', '/d').end.only, null, 'outside an agent session nothing changes');
  assert.equal(controlMode({}, '/d', '/d').end.onlyDir ?? null, null);
});

test('End switched off: the action refuses with end-off before anything is read or logged', async () => {
  const rows = []; let read = 0;
  const ender = { prepare: async () => { read += 1; return { ok: false }; }, execute: async () => ({ ok: true }) };
  const a = createActions({ dir: tmpdir(), readStatus: () => ({ ok: true, queue: [], resources: [] }), log: (r) => { rows.push(r); return true; }, ender, endOff: 'Ending programs is off.' });
  const r = await a.run({ action: 'end', items: [{ pid: 4242, start: 1 }] });
  assert.equal(r.ok, false); assert.equal(r.code, 'end-off'); assert.equal(r.message, 'Ending programs is off.');
  assert.equal(read, 0); assert.equal(rows.length, 0);
});

test('the view tells the page whether End is on: endEnabled, endWhy and endOnly in view.controls', async () => {
  const t = await boot({ enabled: true, end: { enabled: false, why: 'Ending programs is off.', only: null } });
  const q = await new Promise((resolve) => {
    request({ host: '127.0.0.1', port: t.srv.port, path: '/api/queue', headers: { host: `127.0.0.1:${t.srv.port}`, 'x-queue-key': t.srv.key } }, (res) => { let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve(JSON.parse(s))); }).end();
  });
  assert.equal(q.controls.enabled, true);
  assert.equal(q.controls.endEnabled, false);
  assert.equal(q.controls.endWhy, 'Ending programs is off.');
  await t.close();
});

// ---- the real queue folder is recognised however CI_BUDGET_DIR spells it

test('controlMode: an agent session gets no controls on the real queue folder, however it is spelled', async () => {
  const { mkdirSync: mkd, symlinkSync, realpathSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'qa-real-'));
  const real = join(base, 'Real-Queue'); mkd(real); mkd(join(real, 'sub'));
  const agent = (dir) => controlMode({ CLAUDECODE: '1', CI_BUDGET_DIR: dir }, real, dir);
  try {
    const spellings = {
      'trailing slash': `${real}/`,
      'forward slashes': real.replace(/\\/g, '/'),
      'dot dot': join(real, 'sub', '..'),
      'doubled separators': real.replace(/([\\/])/g, '$1$1').replace(/^(.)\1/, '$1'),
    };
    if (process.platform === 'win32') {
      spellings['upper case'] = real.toUpperCase();
      spellings['lower case'] = real.toLowerCase();
      const short = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${real}').ShortPath`], { encoding: 'utf8', windowsHide: true }).stdout.trim();
      if (short && short.toLowerCase() !== real.toLowerCase()) spellings['8.3 short name'] = short;
    }
    const link = join(base, 'link');
    let linked = true;
    try { symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir'); } catch { linked = false; }
    if (linked) spellings['junction or symbolic link'] = link;
    assert.ok(Object.keys(spellings).length >= 4);
    for (const [what, dir] of Object.entries(spellings)) {
      const m = agent(dir);
      assert.equal(m.enabled, false, what);
      assert.equal(m.end.enabled, false, what);
    }
    // a folder inside the real one, or one that holds it, is no queue of its own either
    assert.equal(agent(join(real, 'sub')).enabled, false, 'inside');
    assert.equal(agent(base).enabled, false, 'holds it');
    // a real trial folder next to it still works, and its spelling does not matter
    const trial = join(base, 'trial'); mkd(trial);
    assert.equal(agent(trial).enabled, true);
    assert.equal(agent(`${trial}/`).enabled, true);
    assert.equal(agent(join(base, 'not-made-yet')).enabled, true, 'a folder that does not exist yet, beside it');
    assert.equal(agent(join(real, 'not-made-yet')).enabled, false, 'a new folder inside it');
    assert.equal(controlMode({ CLAUDECODE: '1', CI_BUDGET_DIR: trial }, real, trial, { realpath: () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); } }).enabled, false, 'cannot tell: view only');
    assert.equal(controlMode({}, real, real, { realpath: () => { throw new Error('no'); } }).enabled, true, 'a normal terminal does not need it');
    assert.equal(realpathSync.native(real).length > 0, true);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
