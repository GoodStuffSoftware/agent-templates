// scripts/lib/queue-app/actions.mjs and the POST route of server.mjs: made-up tickets in a temporary ledger folder, a fake reading.
import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import {
  createActions, describeActions, decorateView, controlMode, placeBetween, sortKeyOf,
} from '../scripts/lib/queue-app/actions.mjs';
import { startQueueServer, withoutQueueGroup, MAX_BODY_BYTES } from '../scripts/lib/queue-app/server.mjs';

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

async function boot({ enabled = true } = {}) {
  const f = fixture();
  const calls = [];
  const srv = await startQueueServer({
    readStatus: () => ({ ok: true, queue: f.tickets, resources: [] }),
    buildView: (s) => ({ v: 1, ok: true, at: 1, waiting: s.queue.map((q) => ({ id: q.id })), running: [] }),
    pageDir: f.dir, key: 'k'.repeat(32), idleMs: 60_000, startMs: 60_000,
    actions: { run: async (b) => { calls.push(b); return { ok: true, message: 'done' }; } },
    controls: { enabled, why: 'View only: test.' },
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
  assert.deepEqual(q.controls, { enabled: false, why: 'View only: test.' });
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
