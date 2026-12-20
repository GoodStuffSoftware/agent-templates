// The queue page and the graphics card: a running job paused for an outside program, and a waiting job's card reason.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import './isolate.mjs';
import { buildQueueView } from '../scripts/lib/queue-app/view.mjs';

const NOW = 1_800_000_000_000;
const MIN = 60000;

const holder = (id, extra = {}) => ({
  id, kind: 'run', pid: 100, alive: true, label: 'render job', project: 'shop-app', repo: 'r', session: `sess-${id}`, worktree: `/work/${id}`,
  units: 1, startedAt: NOW - 30 * MIN, heartbeatAt: NOW - 4000, heartbeatAgeMs: 4000, idleMs: null, stale: null, ...extra,
});
const ticket = (id, extra = {}) => ({
  position: 1, id, kind: 'run', pid: 500, alive: true, label: 'gpu job', project: 'shop-app', repo: 'r', session: 's', worktree: '/w',
  wants: { box: 1, gpu: 1 }, createdAt: NOW - 60000, heartbeatAt: NOW - 3000, blockedBy: [], blockedReason: '', paused: false, pausedUntil: null, ...extra,
});
const status = (holders, queue = []) => ({
  schema: 'resource-queue-status', schemaVersion: 1, ok: true, generatedAt: NOW,
  machine: { cores: 32, busyCores: 20, oursCores: 8, outsideCores: 12 },
  resources: [{ name: 'box', capacity: 16, held: holders.length, free: 16 - holders.length, holders }], queue,
});
const view = (s) => buildQueueView({ status: s, now: NOW });
const gpu = (extra = {}) => ({ phase: 'paused', program: 'GameX', pausedMs: 12 * MIN, pausedSince: NOW - 12 * MIN, memMb: 2048, ...extra });

test('a paused running job says which program uses the card and for how long', () => {
  const j = view(status([holder('a', { gpu: gpu() })])).running[0];
  assert.equal(j.gpuPause.text, 'Paused: GameX is using the graphics card (12 min)');
  assert.equal(j.state, 'running');
});

test('without a program name the sentence says another program', () => {
  for (const program of ['', null, undefined]) {
    const j = view(status([holder('a', { gpu: gpu({ program }) })])).running[0];
    assert.equal(j.gpuPause.text, 'Paused: another program is using the graphics card (12 min)');
  }
});

test('a paused job is not shown as stuck; a lost process still shows as stale', () => {
  const s = status([holder('a', { stuck: { quietMs: 1 }, gpu: gpu() }), holder('b', { stale: 'process is gone', gpu: gpu() })]);
  const states = Object.fromEntries(view(s).running.map((j) => [j.id, j.state]));
  assert.deepEqual(states, { a: 'running', b: 'stale' });
});

test('the duration falls back to the total when the start of the pause is missing', () => {
  const j = view(status([holder('a', { gpu: gpu({ pausedSince: null, pausedMs: 7 * MIN }) })])).running[0];
  assert.match(j.gpuPause.text, /\(7 min\)$/);
});

test('program names with HTML characters stay plain text', () => {
  const j = view(status([holder('a', { gpu: gpu({ program: '<img src=x onerror=alert(1)>&amp;' }) })])).running[0];
  assert.equal(j.gpuPause.text, 'Paused: <img src=x onerror=alert(1)>&amp; is using the graphics card (12 min)');
  const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'lib', 'queue-app', 'page', 'app.js'), 'utf8');
  assert.match(app, /job\.gpuPause/, 'the page draws the sentence');
  assert.doesNotMatch(app, /innerHTML|insertAdjacentHTML/, 'and only as text');
});

test('old status JSON without the field, null, running phase or garbage leave the row unchanged', () => {
  for (const g of [undefined, null, { phase: 'running', program: 'GameX' }, 'x', [], { phase: 'paused-ish' }]) {
    const h = holder('a', g === undefined ? {} : { gpu: g });
    const j = view(status([h])).running[0];
    assert.equal(j.gpuPause, null);
    assert.equal(j.state, 'running');
  }
  const j = view(status([holder('a', { stuck: { quietMs: 1 }, gpu: null })])).running[0];
  assert.equal(j.state, 'stuck');
});

test('a waiting job shows the reason text of its wait for the card', () => {
  const reason = 'GameX is using the graphics card (87% busy, 7.5 GB)';
  const w = view(status([], [ticket('q1', { blockedBy: ['gpu'], blockedReason: reason })])).waiting[0];
  assert.equal(w.blockedBy[0], `${reason}.`);
  const r2 = 'only 2.5 GB of the graphics card is free; the job needs 4 GB and 1 GB to spare';
  const w2 = view(status([], [ticket('q2', { blockedBy: ['gpu'], blockedReason: r2 })])).waiting[0];
  assert.equal(w2.blockedBy[0], `Only 2.5 GB of the graphics card is free; the job needs 4 GB and 1 GB to spare.`);
  const w3 = view(status([], [ticket('q3', { blockedBy: ['gpu'], blockedReason: 'reading the graphics card' })])).waiting[0];
  assert.equal(w3.blockedBy[0], 'Reading the graphics card.');
});

test('a card reason next to another reason keeps both, and a plain gpu slot wait is unchanged', () => {
  const s = status([], [ticket('q1', { blockedBy: ['ram', 'gpu'], blockedReason: 'RAM 4000 MB needed, 1000 MB free after a reserve; GameX is using the graphics card (80% busy)' })]);
  const out = view(s).waiting[0].blockedBy;
  assert.equal(out.length, 2);
  assert.match(out[0], /^Waiting for memory/);
  assert.equal(out[1], 'GameX is using the graphics card (80% busy).');
  const slot = view(status([], [ticket('q2', { blockedBy: ['gpu'], blockedReason: 'gpu 1/1 held by other job' })])).waiting[0].blockedBy;
  assert.deepEqual(slot, ['Waiting for the gpu slot.']);
});
