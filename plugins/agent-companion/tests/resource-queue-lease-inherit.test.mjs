// What a leased command leaves behind keeps AC_RESOURCE_LEASE (docs/resource-queue.md, "Re-entry"). Real ledger files in a
// temp folder, fake spawn, fake liveness: no real process is started or stopped.

import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runUnderQueue, subtractHeld } from '../scripts/resource-queue.mjs';
import { acquireResources, inspectLease, releaseLease, resourceStatus } from '../scripts/ci-budget.mjs';
import { makeWorld, baseRules } from './resource-queue-world.mjs';

delete process.env.CI_LOCAL_LOCK; // a leased run, never the bypass

const WRAPPER = 9001; const DAEMON = 4242; const X = 'app-e2e'; // capacity 1
const req = (over = {}) => ({ box: 2, resources: {}, ramMb: 0, limits: {}, monitored: false, reapTree: false, ...over });
const WITH_X = req({ resources: { [X]: 1 } });
const ONLY_X = req({ box: 0, resources: { [X]: 1 } });

/** The ledger options without `env`: each run's own environment (with its lease token) must reach the ledger. */
const ledgerOf = (w) => { const { env, ...rest } = w.opts; return { ...rest, maxWaitMs: 5000 }; };
const look = (w, id) => inspectLease(id, ledgerOf(w));
const doneFile = (w, id) => join(w.dir, `lease-${id}.done`);
const leaseFile = (w, id) => join(w.dir, `lease-${id}.json`);

/** One `run` against the world's ledger. `during(childEnv)` happens while its command runs. */
async function run(w, { request = req(), token = '', env = {}, bindPid = 0, during } = {}) {
  const seen = { env: null, asked: [], lines: [], code: null };
  const io = {
    env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '', ...w.opts.env, ...(token ? { AC_RESOURCE_LEASE: token } : {}), ...env },
    err: (l) => seen.lines.push(l), rules: baseRules(), ledger: ledgerOf(w), platform: 'linux', leaseTmp: { on: false }, startHelper: () => null,
    acquire: (o) => { seen.asked.push({ box: o.box, resources: o.resources }); return acquireResources(o); },
    spawn: (_f, _a, o) => {
      seen.env = o.env;
      const c = new EventEmitter(); c.kill = () => {};
      setImmediate(async () => {
        try { await during?.(o.env); c.emit('exit', 0, null); } catch (e) { c.emit('error', e); seen.failed = e; }
      });
      return c;
    },
  };
  seen.code = await runUnderQueue({ request, label: 't', cmd: ['x'], bindPid }, io);
  if (seen.failed) throw seen.failed;
  return seen;
}

const world = () => makeWorld();
const bound = (w, over = {}) => w.acq({ box: 2, resources: { [X]: 1 }, ramMb: 500, pid: WRAPPER, bindPid: DAEMON, label: 'daemon', ...over });

test('a bound lease covers box and RAM while its command runs: a nested run takes no second lease', async () => {
  const w = world();
  try {
    let inner = null; let id = '';
    await run(w, {
      request: WITH_X, bindPid: DAEMON,
      during: async (env) => {
        id = env.AC_RESOURCE_LEASE;
        assert.equal(look(w, id).commandEnded, false);
        assert.equal(look(w, id).box, 2);
        inner = await run(w, { request: WITH_X, token: id });
      },
    });
    assert.deepEqual(inner.asked, [], 'no second lease');
    assert.equal(inner.env.AC_RESOURCE_LEASE, id);
    assert.ok(existsSync(doneFile(w, id)), 'the wrapper noted that its command ended');
  } finally { w.done(); }
});

test('after the bound command ended a leftover queues for box as an ordinary job, and the name stays held', async () => {
  const w = world();
  try {
    let id = '';
    await run(w, { request: WITH_X, bindPid: DAEMON, during: (env) => { id = env.AC_RESOURCE_LEASE; } });
    assert.deepEqual({ box: look(w, id).box, resources: look(w, id).resources, ended: look(w, id).commandEnded }, { box: 0, resources: { [X]: 1 }, ended: true });
    const left = await run(w, { request: WITH_X, token: id, env: { AC_RESOURCE_BOX: '9', AC_TEST_WORKERS: '9' } });
    assert.deepEqual(left.asked, [{ box: 2, resources: {} }], 'box only: the bound lease holds the name');
    assert.notEqual(left.env.AC_RESOURCE_LEASE, id, 'its own lease');
    assert.equal(left.env.AC_RESOURCE_BOX, '2');
    assert.equal('AC_TEST_WORKERS' in left.env, false);
    const named = await run(w, { request: ONLY_X, token: id });
    assert.deepEqual(named.asked, [], 'the name alone is covered');
  } finally { w.done(); }
});

test('a covered named-only leftover takes no lease and drops the ended job\'s box and worker counts', async () => {
  const w = world();
  try {
    const b = await bound(w);
    w.dead.add(WRAPPER);
    const named = await run(w, { request: ONLY_X, token: b.id, env: { AC_RESOURCE_BOX: '9', AC_TEST_WORKERS: '9' } });
    assert.deepEqual(named.asked, []);
    assert.equal('AC_RESOURCE_BOX' in named.env, false);
    assert.equal('AC_TEST_WORKERS' in named.env, false);
  } finally { w.done(); }
});

test('"part of the request is already held" is said only when something was held, and names RAM left alone', async () => {
  const w = world();
  try {
    const b = await bound(w, { resources: {} });
    w.dead.add(WRAPPER);
    const none = await run(w, { token: b.id });
    assert.equal(none.lines.some((l) => /already held/.test(l)), false, 'nothing was held');
    const c = await bound(w);
    const ram = await run(w, { request: req({ box: 0, resources: { [X]: 1 }, ramMb: 100 }), token: c.id });
    assert.ok(ram.lines.some((l) => /already held.*queueing only for RAM 100 MB\./.test(l)), ram.lines.join('\n'));
  } finally { w.done(); }
});

test('a killed wrapper (no .done note) stops covering box and RAM by its dead pid', async () => {
  const w = world();
  try {
    const b = await bound(w);
    assert.equal(look(w, b.id).commandEnded, false, 'the wrapper pid written in the lease file is read back');
    assert.equal(look(w, b.id).ramMb, 500);
    w.dead.add(WRAPPER);
    assert.deepEqual({ box: look(w, b.id).box, ramMb: look(w, b.id).ramMb, ended: look(w, b.id).commandEnded }, { box: 0, ramMb: 0, ended: true });
    assert.equal(existsSync(doneFile(w, b.id)), false);
    const left = await run(w, { token: b.id });
    assert.deepEqual(left.asked, [{ box: 2, resources: {} }]);
  } finally { w.done(); }
});

test('a bound lease file without wrapperPid is read without error and counts as ended', async () => {
  const w = world();
  try {
    const b = await bound(w);
    const rec = JSON.parse(readFileSync(leaseFile(w, b.id), 'utf8'));
    delete rec.wrapperPid;
    writeFileSync(leaseFile(w, b.id), JSON.stringify(rec));
    assert.deepEqual({ box: look(w, b.id).box, resources: look(w, b.id).resources, ended: look(w, b.id).commandEnded }, { box: 0, resources: { [X]: 1 }, ended: true });
  } finally { w.done(); }
});

test('uncovered RAM alone still queues once the bound command ended', () => {
  const held = { box: 0, resources: { [X]: 1 }, ramMb: 0, commandEnded: true };
  assert.equal(subtractHeld(req({ box: 0, resources: { [X]: 1 }, ramMb: 100 }), held)?.ramMb, 100);
  assert.equal(subtractHeld(ONLY_X, held), null);
});

test('a leftover with its own box lease never waits for a name the bound lease above it holds', async () => {
  const w = world();
  try {
    const b = await bound(w);
    w.dead.add(WRAPPER);
    let inner = null;
    const mid = await run(w, { token: b.id, during: async (env) => { inner = await run(w, { request: ONLY_X, token: env.AC_RESOURCE_LEASE }); } });
    assert.deepEqual(mid.asked, [{ box: 2, resources: {} }], 'box only, a lease of its own');
    assert.deepEqual(inner.asked, [], 'the name comes from up the parent chain');
    assert.equal(inner.code, 0);
  } finally { w.done(); }
});

test('the same under an ordinary outer lease: a partly nested job never waits for the outer name, and box is not taken from the parent', async () => {
  const w = world();
  try {
    const outer = await w.acq({ box: 1, resources: { [X]: 1 }, label: 'outer' });
    let inner = null; let child = null;
    const mid = await run(w, {
      request: req({ box: 2 }), token: outer.id,
      during: async (env) => {
        child = look(w, env.AC_RESOURCE_LEASE);
        inner = await run(w, { request: ONLY_X, token: env.AC_RESOURCE_LEASE });
      },
    });
    assert.deepEqual(mid.asked, [{ box: 2, resources: {} }]);
    assert.equal(child.box, 2, 'its own box only');
    assert.deepEqual(child.resources, { [X]: 1 });
    assert.deepEqual(inner.asked, []);
  } finally { w.done(); }
});

test('a genuinely nested run takes no second lease; a stale id queues; a parent cycle ends', async () => {
  const w = world();
  try {
    const outer = await w.acq({ box: 4, label: 'outer' });
    assert.deepEqual((await run(w, { token: outer.id })).asked, []);
    assert.deepEqual((await run(w, { token: 'cd'.repeat(6) })).asked, [{ box: 2, resources: {} }]);
    const other = await w.acq({ box: 1, resources: { pool: 1 }, label: 'other' });
    for (const [a, b] of [[outer.id, other.id], [other.id, outer.id]]) {
      writeFileSync(leaseFile(w, a), JSON.stringify({ ...JSON.parse(readFileSync(leaseFile(w, a), 'utf8')), parent: b }));
    }
    assert.deepEqual({ box: look(w, outer.id).box, resources: look(w, outer.id).resources }, { box: 4, resources: { pool: 1 } });
  } finally { w.done(); }
});

test('the .done note goes away with its lease: by release and by the sweep', async () => {
  const w = world();
  try {
    const b = await bound(w);
    b.commandEnded();
    assert.ok(existsSync(doneFile(w, b.id)));
    assert.equal(releaseLease({ ...ledgerOf(w), id: b.id }).ok, true);
    assert.equal(existsSync(doneFile(w, b.id)), false);
    const c = await bound(w);
    c.commandEnded();
    w.dead.add(DAEMON);
    resourceStatus({ ...ledgerOf(w), sample: false });
    assert.equal(existsSync(leaseFile(w, c.id)), false);
    assert.equal(existsSync(doneFile(w, c.id)), false);
  } finally { w.done(); }
});

// A nested command that needs more than its live outer lease holds queues while the outer stays held: it is let go after the
// longest wait, so it never waits on its own parent for good. An exclusive lane is covered by the parent, never asked again.
test('a nested run that needs more than its live parent holds starts after the longest wait, not never', async () => {
  const w = world();
  try {
    let inner = null; let waited = 0;
    await run(w, {
      request: req({ box: 2, resources: { pool: 1, [X]: 1 } }),
      during: async (env) => {
        const t = w.t;
        inner = await run(w, { request: req({ box: 16, resources: { pool: 2, [X]: 1 } }), token: env.AC_RESOURCE_LEASE });
        waited = w.t - t;
      },
    });
    assert.deepEqual(inner.asked, [{ box: 16, resources: { pool: 2 } }], 'the lane the parent holds is not asked again');
    assert.equal(inner.code, 0);
    assert.ok(waited >= 5000, `queued while the parent was held (${waited} ms)`);
    assert.match(w.lines.join('\n'), /OVER-CAPACITY grant/);
  } finally { w.done(); }
});
