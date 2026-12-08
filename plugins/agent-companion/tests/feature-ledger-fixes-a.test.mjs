// 0.35.0 fix round, leg F1a: one test per finding (resource_gate, guardrail, dialog queue, noop wakes, pr_wait, keep_warm, estimator dedupe).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { BENEFIT_FILTERS, projectTierGuardrail } from '../scripts/lib/feature-ledger-estimators-telemetry.mjs';
import { outcomeCounters, finalizeOutcomes } from '../scripts/lib/feature-ledger-outcomes.mjs';
import { mergeExtra, savingEventsExtra, PR_POLL_FALLBACK_UNITS } from '../scripts/lib/feature-ledger-estimators.mjs';

// ---- transcript helpers (findings 4, 5): explicit minute offsets from a fixed start ----------------------------------------------------
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const iso = (min) => new Date(T0 + min * 60000).toISOString();
let toolN = 0;
const askLine = (min) => { const id = `toolu_f${++toolN}`; return { id, line: { type: 'assistant', timestamp: iso(min), message: { id: `msg_f${toolN}`, content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions: [] } }] } } }; };
const answer = (id, min) => ({ type: 'user', timestamp: iso(min), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'answered' }] } });
const enqueue = (min, content) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(min), content });
const feed = (lines) => { const st = {}; for (const l of lines) outcomeCounters(l, st); return finalizeOutcomes(st); };

test('finding 1: resource_gate counts only grants that were blocked behind another run', () => {
  const f = BENEFIT_FILTERS.resource_gate_serialized;
  assert.equal(f({ waitedMs: 7, wait_ms: 7, waitedBy: {}, limiting: [] }), false);
  assert.equal(f({ waitedMs: 7, wait_ms: 7, waitedBy: { box: 7 }, limiting: ['box'] }), false); // the box-lease few-ms wait
  assert.equal(f({ waitedMs: 90000, wait_ms: 90000, waitedBy: { box: 90000 }, limiting: ['box'] }), true);
  assert.equal(f({ waitedMs: 1200, waitedBy: { ram: 700, box: 500 }, limiting: ['ram', 'box'] }), true); // waitedBy summed over resources
  assert.equal(f({ waitedMs: 5000, waitedBy: { box: 5000 }, limiting: [] }), false);
});

test('finding 2: guardrail counts a landed high-risk writer only when no reviewer of any kind ran for it', () => {
  const w = (id, extra = {}) => ({ session_id: 's1', at: '2026-12-01T10:00:00Z', tool_use_id: id, declared_role: 'writer', declared_risk: 'high', ...extra });
  const base = { spawns: [w('w1')] };
  assert.deepEqual(projectTierGuardrail(base), { high_risk_unreviewed: 1 });
  // a subagent's reviewer joined by caller_tool_use_id
  assert.equal(projectTierGuardrail({ ...base, reviewVerdicts: [{ session_id: 's1', caller_tool_use_id: 'w1' }] }).high_risk_unreviewed, 0);
  // the lead's reviewer (no caller) after the spawn, in the same session
  assert.equal(projectTierGuardrail({ ...base, reviewVerdicts: [{ session_id: 's1', at: '2026-12-01T12:00:00Z', caller_tool_use_id: null }] }).high_risk_unreviewed, 0);
  // a review before the spawn, or in another session, does not cover it
  assert.equal(projectTierGuardrail({ ...base, reviewVerdicts: [{ session_id: 's1', at: '2026-12-01T09:00:00Z' }, { session_id: 's2', at: '2026-12-01T12:00:00Z' }] }).high_risk_unreviewed, 1);
  // another writer's own reviewer is not a session-wide review
  assert.equal(projectTierGuardrail({ ...base, reviewVerdicts: [{ session_id: 's1', at: '2026-12-01T12:00:00Z', caller_tool_use_id: 'other' }] }).high_risk_unreviewed, 1);
  // an API review row
  assert.equal(projectTierGuardrail({ ...base, apiReviews: [{ session_id: 's1', at: '2026-12-01T12:00:00Z', route: 'api' }] }).high_risk_unreviewed, 0);
  // a writer that did not land is not counted
  assert.equal(projectTierGuardrail({ spawns: [w('w2', { landed: false }), w('w3', { denied: true })] }).high_risk_unreviewed, 0);
  // a ten-leg release reviewed once by the lead reads 0, not 10
  const legs = Array.from({ length: 10 }, (_, i) => w(`l${i}`, { self_review_expected: false }));
  assert.equal(projectTierGuardrail({ spawns: legs, reviewVerdicts: [{ session_id: 's1', at: '2026-12-01T20:00:00Z' }] }).high_risk_unreviewed, 0);
});

test('finding 4: dialog_queue_minutes counts first non-notification enqueue to the answer, capped at 120 minutes, ignoring task-notifications', () => {
  // a user message queued 3 min after the question opened, answered at minute 10: waited 7 minutes (not the 10 the dialog was open)
  const a = askLine(0);
  assert.equal(feed([a.line, enqueue(3, 'what about X?'), answer(a.id, 10)]).dialog_queue_minutes.count, 7);
  // a second queued message does not move the start: still from the first
  const b = askLine(0);
  assert.equal(feed([b.line, enqueue(3, 'one'), enqueue(6, 'two'), answer(b.id, 10)]).dialog_queue_minutes.count, 7);
  // a background task-notification enqueue is ignored: nobody waited to send it
  const c = askLine(0);
  assert.equal(feed([c.line, enqueue(2, '<task-notification><task-id>x</task-id></task-notification>'), answer(c.id, 30)]).dialog_queue_minutes.count, 0);
  // ... and it does not shadow a real message queued after it
  const d = askLine(0);
  assert.equal(feed([d.line, enqueue(2, '<task-notification>done</task-notification>'), enqueue(20, 'real'), answer(d.id, 30)]).dialog_queue_minutes.count, 10);
  // a dialog left open overnight counts 120 minutes, not 600
  const e = askLine(0);
  assert.equal(feed([e.line, enqueue(1, 'hi'), answer(e.id, 600)]).dialog_queue_minutes.count, 120);
  // the cap is per dialog: two capped dialogs add 240
  const f1 = askLine(0); const f2 = askLine(1000);
  assert.equal(feed([f1.line, enqueue(1, 'hi'), answer(f1.id, 600), f2.line, enqueue(1001, 'hi'), answer(f2.id, 1600)]).dialog_queue_minutes.count, 240);
});

test('finding 5: noop_wakes drops a wake window that a human or peer message cut short', () => {
  const wake = (min) => { const id = `toolu_w${++toolN}`; return [{ type: 'assistant', timestamp: iso(min), message: { id: `msg_w${toolN}`, content: [{ type: 'tool_use', id, name: 'ScheduleWakeup', input: { delaySeconds: 300, prompt: 'check', reason: 'wait' } }] } }, answer(id, min + 0.01)]; };
  const check = (min, out) => { const id = `toolu_c${++toolN}`; return [{ type: 'assistant', timestamp: iso(min), message: { id: `msg_c${toolN}`, content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'tail -3 build.log' } }] } }, { type: 'user', timestamp: iso(min + 0.01), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: out }] } }]; };
  const said = (min, kind) => ({ type: 'user', timestamp: iso(min), origin: { kind }, message: { role: 'user', content: 'hold on' } });
  // control: four wakes, same output every time -> windows 1..3 close, windows 2 and 3 equal their predecessor: 2 no-ops
  const quiet = (between) => [...wake(0), ...check(1, 'same'), ...wake(5), ...check(6, 'same'), ...(between || []), ...wake(10), ...check(11, 'same'), ...wake(15)];
  assert.equal(feed(quiet()).noop_wakes.count, 2);
  // a human message in the middle of window 2 drops it: its output is never compared with window 1, and window 3 starts a fresh baseline
  assert.equal(feed(quiet([said(7, 'human')])).noop_wakes.count, 0);
  // the same for a peer message
  assert.equal(feed(quiet([said(7, 'peer')])).noop_wakes.count, 0);
  // a message that is not a person (a task notification origin) leaves the windows alone
  assert.equal(feed(quiet([said(7, 'task-notification')])).noop_wakes.count, 2);
});

// ---- estimators (findings 8, 10, 11) ----------------------------------------------------------------------------------------------------
const NOW = Date.parse('2026-12-01T10:00:00Z');
const estState = (extra = {}) => ({ sid: 's1', proj: 'p', sub: false, keepWarm: [], turnStartU: [], ghCallU: [], sendTo: [], ...extra });
const only = (rows, f) => rows.filter((r) => r.feature === f);

test('finding 8: pr_wait prices poll cycles, not gh calls, capped at one check per two minutes', () => {
  const at = new Date(NOW).toISOString();
  const rows = (end) => only(savingEventsExtra({ scan: { sessions: new Map(), extra: {} }, telemetry: { prWait: [{ event: 'end', at, session_id: 's1', outcome: 'passed', ...end }] } }), 'pr_wait');
  // {polls: 30, cycles: 10}: ten rounds, thirty gh calls -> nine avoided checks
  assert.ok(Math.abs(rows({ polls: 30, cycles: 10 })[0].saving - 9 * PR_POLL_FALLBACK_UNITS) < 1e-12);
  // a one-cycle wait saves nothing, however many calls it made
  assert.equal(rows({ polls: 3, cycles: 1 }).length, 0);
  // 45 cycles over a 20-minute wait: an agent would have checked ~10 times, not 44
  assert.ok(Math.abs(rows({ polls: 135, cycles: 45, duration_ms: 20 * 60000 })[0].saving - 10 * PR_POLL_FALLBACK_UNITS) < 1e-12);
  // a short wait below the cap keeps its cycle count
  assert.ok(Math.abs(rows({ polls: 30, cycles: 10, duration_ms: 60 * 60000 })[0].saving - 9 * PR_POLL_FALLBACK_UNITS) < 1e-12);
  // polls alone (no cycles) prices nothing
  assert.equal(rows({ polls: 30 }).length, 0);
});

test('finding 10: keep_warm prices the cached prefix the ping kept, not cache_creation or input', () => {
  const gap = { sid: 's1', project: 'p', ts: NOW, gapMs: 2 * 3600000, pings: 1, pingU: 0, ctx: 190000, cc: 90000, cr: 100000, mult: 1.5 };
  const [row] = only(savingEventsExtra({ scan: { sessions: new Map(), extra: { keepWarm: [gap] } }, telemetry: {} }), 'keep_warm');
  assert.ok(Math.abs(row.saving - (100000 * 3.8 * 1.5) / 1e6) < 1e-9, String(row.saving));
});

test('finding 11: a copied transcript does not double an idle gap, and an address before the spawn is not a hit', () => {
  const g = { ts: NOW, gapMs: 2 * 3600000, pings: 1, pingU: 0, ctx: 100000, cc: 500, cr: 99000, mult: 1 };
  const ex = mergeExtra([estState({ sid: 's1', keepWarm: [g] }), estState({ sid: 's1-copy', keepWarm: [{ ...g }] })]);
  assert.equal(ex.keepWarm.length, 1);
  assert.equal(mergeExtra([estState({ sid: 'a', keepWarm: [g] }), estState({ sid: 'b', keepWarm: [{ ...g, ts: NOW + 1 }] })]).keepWarm.length, 2);
  // namegate: sent at NOW, addressed once before and (in another case) once after
  const spawn = { session_id: 's1', name_autofilled: true, name_effective: 'auto-1', at: new Date(NOW).toISOString() };
  const run = (sendTo) => only(savingEventsExtra({ scan: { sessions: new Map(), extra: { ...mergeExtra([estState({ sendTo })]), startupUnits: 0.1 } }, telemetry: { spawns: [spawn] } }), 'namegate').length;
  assert.equal(run([[NOW - 60000, 'auto-1']]), 0); // before the spawn: an older worker of that name
  assert.equal(run([[NOW - 60000, 'auto-1'], [NOW + 60000, 'auto-1']]), 1);
  assert.equal(run([[NOW + 60000, 'auto-2']]), 0);
});
