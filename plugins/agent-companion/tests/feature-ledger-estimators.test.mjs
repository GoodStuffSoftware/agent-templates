// Feature ledger estimators (0.35.0 L2): keep_warm, coordinator_gate, pr_wait, namegate. Synthetic fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import {
  newExtraState, scanExtra, mergeExtra, extraWantsLine, savingEventsExtra, PR_POLL_FALLBACK_UNITS,
} from '../scripts/lib/feature-ledger-estimators.mjs';

const T = Date.parse('2026-12-01T10:00:00Z');
const MIN = 60000;
const iso = (ms) => new Date(ms).toISOString();
let n = 0;
const asst = (t, { cr = 0, cc = 0, out = 10, model = 'claude-opus-5-5', content = [{ type: 'text', text: 'x' }], id } = {}) => ({
  type: 'assistant', timestamp: iso(t),
  message: { id: id || `msg_${++n}`, model, role: 'assistant', content, usage: { input_tokens: 2, output_tokens: out, cache_read_input_tokens: cr, cache_creation_input_tokens: cc } },
});
const user = (t, text, extra = {}) => ({ type: 'user', timestamp: iso(t), message: { role: 'user', content: text }, ...extra });
const ping = (t) => user(t, '[ac-keep-warm] ping', { isMeta: true, turnOrigin: 'scheduled' });
const toolResult = (t) => ({ type: 'user', timestamp: iso(t), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } });
const feed = (st, recs) => { for (const r of recs) scanExtra(r, st); return st; };
const scanOf = (states, extra = {}) => ({
  sessions: new Map([['s1', { proj: 'projA' }]]), meanMainCall: 0.05, meanSubCall: 0.02,
  extra: { ...mergeExtra(states), ...extra },
});
const only = (rows, f) => rows.filter((r) => r.feature === f);

test('extraWantsLine: only assistant and user lines', () => {
  assert.equal(extraWantsLine('{"type":"assistant","x":1}'), true);
  assert.equal(extraWantsLine('{"type":"user","x":1}'), true);
  assert.equal(extraWantsLine('{"type":"attachment"}'), false);
});

test('keep_warm: a ping-bridged gap whose next real turn read cache saves rebuild minus ping units', () => {
  const st = newExtraState({ sid: 's1', proj: 'projA' });
  feed(st, [
    user(T, 'work'), asst(T + 1000, { cr: 190000, cc: 500 }),
    ping(T + 55 * MIN), asst(T + 55 * MIN + 1000, { cr: 190500, cc: 0, out: 5 }),
    ping(T + 110 * MIN), asst(T + 110 * MIN + 1000, { cr: 190500, cc: 0, out: 5 }),
    user(T + 150 * MIN, 'back'), asst(T + 150 * MIN + 1000, { cr: 190500, cc: 800 }),
  ]);
  const rows = only(savingEventsExtra({ scan: scanOf([st]), telemetry: {} }), 'keep_warm');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sid, 's1');
  assert.equal(rows[0].project, 'projA');
  const rebuild = (190500 * 3.8 * 1.5) / 1e6; // the cached prefix the ping kept (cache_creation and input are paid either way)
  const pingU = 2 * 1.5 * (2 * 2 + 5 * 10 + 190500 * 0.2) / 1e6;
  assert.ok(Math.abs(rows[0].saving - (rebuild - pingU)) < 1e-9, `${rows[0].saving} vs ${rebuild - pingU}`);
  assert.ok(rows[0].saving > 0.9 && rows[0].saving < 1.2, 'about 1.1 units at a 190K opus context');
});

test('keep_warm: no real turn after the pings -> no event (no rebuild was due)', () => {
  const st = newExtraState({ sid: 's1', proj: 'projA' });
  feed(st, [user(T, 'work'), asst(T + 1000, { cr: 190000 }), ping(T + 55 * MIN), asst(T + 55 * MIN + 1000, { cr: 190000 })]);
  assert.deepEqual(savingEventsExtra({ scan: scanOf([st]), telemetry: {} }), []);
});

test('keep_warm: the next real turn rebuilt the cache (cache_creation >= 100K) -> not bridged', () => {
  const st = newExtraState({ sid: 's1', proj: 'projA' });
  feed(st, [
    user(T, 'work'), asst(T + 1000, { cr: 190000 }), ping(T + 55 * MIN), asst(T + 55 * MIN + 1000, { cr: 190000 }),
    user(T + 120 * MIN, 'back'), asst(T + 120 * MIN + 1000, { cr: 0, cc: 190000 }),
  ]);
  assert.deepEqual(savingEventsExtra({ scan: scanOf([st]), telemetry: {} }), []);
});

test('keep_warm: a gap of 60 minutes or less is not an idle gap', () => {
  const st = newExtraState({ sid: 's1', proj: 'projA' });
  feed(st, [
    user(T, 'work'), asst(T + 1000, { cr: 190000 }), ping(T + 30 * MIN), asst(T + 30 * MIN + 1000, { cr: 190000 }),
    user(T + 50 * MIN, 'back'), asst(T + 50 * MIN + 1000, { cr: 190000 }),
  ]);
  assert.deepEqual(savingEventsExtra({ scan: scanOf([st]), telemetry: {} }), []);
});

test('keep_warm: ping turns that continue through tool results stay ping turns; subagent transcripts are ignored', () => {
  const st = newExtraState({ sid: 's1', proj: 'projA' });
  feed(st, [
    user(T, 'work'), asst(T + 1000, { cr: 190000 }),
    ping(T + 55 * MIN), asst(T + 55 * MIN + 1000, { cr: 190000, content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'true' } }] }),
    toolResult(T + 55 * MIN + 2000), asst(T + 55 * MIN + 3000, { cr: 190000 }),
    user(T + 100 * MIN, 'back'), asst(T + 100 * MIN + 1000, { cr: 190000 }),
  ]);
  assert.equal(st.keepWarm.length, 1);
  assert.equal(st.keepWarm[0].pings, 1);
  const sub = newExtraState({ sid: 's1', proj: 'projA', sub: true });
  feed(sub, [ping(T), asst(T + 1000, { cr: 1 }), asst(T + 200 * MIN, { cr: 1 })]);
  assert.equal(sub.keepWarm.length, 0);
});

test('coordinator_gate: a deny followed by an allow from the same sender within 5 min is not final', () => {
  const st = newExtraState({ sid: 's1', proj: 'projA' });
  feed(st, [user(T, 'go'), asst(T + 1000, { cr: 100000 }), user(T + 5 * MIN, 'next'), asst(T + 5 * MIN + 1000, { cr: 120000 })]);
  const rows = (arr) => arr.map(([sid, d, off]) => ({ session_id: sid, decision: d, at: iso(T + off * MIN) }));
  const scan = scanOf([st]);
  const out = savingEventsExtra({
    scan,
    telemetry: {
      coordinatorMessages: rows([
        ['s1', 'deny', 0], ['s1', 'allow', 2], // retried within 5 min: not final
        ['s1', 'deny', 20], ['s1', 'allow', 30], // retried after 10 min: final
        ['s2', 'deny', 21], // another sender's allow does not count; s1's allow at 30 is out of window anyway
        ['s2', 'allow', 400],
      ]),
    },
  });
  const cg = only(out, 'coordinator_gate');
  assert.equal(cg.length, 2);
  assert.deepEqual(cg.map((r) => r.sid).sort(), ['s1', 's2']);
  assert.ok(cg.every((r) => r.saving === scan.extra.wakeUnits && r.saving > 0));
});

test('coordinator_gate: wake-up units come from turn-start calls; falls back to the mean main call; empty rows -> []', () => {
  const st = newExtraState({ sid: 's1', proj: 'projA' });
  feed(st, [user(T, 'a'), asst(T + 1000, { cr: 100000 }), toolResult(T + 2000), asst(T + 3000, { cr: 100000 }), user(T + MIN, 'b'), asst(T + MIN + 1000, { cr: 200000 })]);
  assert.equal(st.turnStartU.length, 2, 'only the first call after a message is a turn start');
  const noExtra = { sessions: new Map(), meanMainCall: 0.05, extra: {} };
  const fb = savingEventsExtra({ scan: noExtra, telemetry: { coordinatorMessages: [{ session_id: 'x', decision: 'deny', at: iso(T) }] } });
  assert.equal(fb.length, 1);
  assert.equal(fb[0].saving, 0.05);
  assert.deepEqual(savingEventsExtra({ scan: scanOf([st]), telemetry: { coordinatorMessages: [] } }), []);
});

test('pr_wait: (cycles - 1) x mean poll-call units, fallback 0.077 per call, start rows ignored', () => {
  const tel = { prWait: [
    { event: 'start', at: iso(T), session_id: 's1' },
    { event: 'end', at: iso(T), session_id: 's1', polls: 33, cycles: 11, outcome: 'passed' },
    { event: 'end', at: iso(T), session_id: 's1', polls: 3, cycles: 1, outcome: 'passed' },
    { event: 'end', at: `${iso(T)}`, polls: 9, cycles: 3, outcome: 'failed' },
  ] };
  const fb = only(savingEventsExtra({ scan: scanOf([]), telemetry: tel }), 'pr_wait');
  assert.equal(fb.length, 2);
  assert.ok(Math.abs(fb[0].saving - 10 * PR_POLL_FALLBACK_UNITS) < 1e-12);
  assert.equal(fb[1].sid, 'day:2026-12-01');
  assert.ok(Math.abs(fb[1].saving - 2 * PR_POLL_FALLBACK_UNITS) < 1e-12);
  // scanned poll calls replace the fallback once there are 5
  const st = newExtraState({ sid: 's1', proj: 'projA' });
  const poll = (t) => asst(t, { cr: 100000, content: [{ type: 'tool_use', id: `t${t}`, name: 'Bash', input: { command: 'gh pr checks 12' } }] });
  feed(st, [user(T, 'x'), poll(T + 1000), poll(T + 2000), poll(T + 3000), poll(T + 4000), poll(T + 5000), asst(T + 6000, { cr: 1, content: [{ type: 'tool_use', id: 'q', name: 'Bash', input: { command: 'ls' } }] })]);
  assert.equal(st.ghCallU.length, 5, 'only gh poll commands count');
  const sc = scanOf([st]);
  assert.equal(sc.extra.ghPoll.n, 5);
  const real = only(savingEventsExtra({ scan: sc, telemetry: tel }), 'pr_wait')[0];
  assert.ok(Math.abs(real.saving - 10 * sc.extra.ghPoll.mean) < 1e-12);
  assert.notEqual(sc.extra.ghPoll.mean, PR_POLL_FALLBACK_UNITS);
});

test('pr_wait: no end rows -> []', () => {
  assert.deepEqual(savingEventsExtra({ scan: scanOf([]), telemetry: { prWait: [{ event: 'start', at: iso(T) }] } }), []);
});

test('namegate: only autofilled workers later addressed by name in the same session', () => {
  const main = newExtraState({ sid: 's1', proj: 'projA' });
  feed(main, [
    user(T, 'go'),
    asst(T + 1000, { content: [{ type: 'tool_use', id: 'a', name: 'SendMessage', input: { to: 'auto-1', message: 'hi' } }] }),
    asst(T + 2000, { content: [{ type: 'tool_use', id: 'b', name: 'Agent', input: { resume: 'auto-3' } }] }),
  ]);
  const sub = newExtraState({ sid: 's1', proj: 'projA', sub: true });
  feed(sub, [asst(T + 3000, { cc: 20000 }), asst(T + 4000, { cr: 20000 })]);
  const sc = scanOf([main, sub]);
  assert.ok(sc.extra.startupUnits > 0);
  const spawn = (sid, name, auto) => ({ session_id: sid, name_autofilled: auto, name_effective: name, at: iso(T) });
  const tel = { spawns: [
    spawn('s1', 'auto-1', true), spawn('s1', 'auto-1', true), // duplicate row: counted once
    spawn('s1', 'auto-2', true), // never addressed
    spawn('s1', 'auto-3', true), // resumed
    spawn('s1', 'named-by-caller', false), // not autofilled
    spawn('s2', 'auto-1', true), // another session
  ] };
  const rows = only(savingEventsExtra({ scan: sc, telemetry: tel }), 'namegate');
  assert.deepEqual(rows.map((r) => r.sid), ['s1', 's1']);
  assert.ok(rows.every((r) => r.saving === sc.extra.startupUnits));
});

test('namegate: no addressed names or no spawn rows -> []', () => {
  const st = newExtraState({ sid: 's1', proj: 'projA' });
  const sc = { ...scanOf([st]), extra: { startupUnits: 0.1, addressed: {} } };
  assert.deepEqual(savingEventsExtra({ scan: sc, telemetry: { spawns: [{ session_id: 's1', name_autofilled: true, name_effective: 'w', at: iso(T) }] } }), []);
  assert.deepEqual(savingEventsExtra({ scan: sc, telemetry: {} }), []);
});

test('no data at all: every estimator returns []; state is JSON-safe', () => {
  assert.deepEqual(savingEventsExtra({ scan: { sessions: new Map(), extra: {} }, telemetry: {} }), []);
  assert.deepEqual(savingEventsExtra({ scan: { sessions: new Map() }, telemetry: undefined }), []);
  const st = feed(newExtraState({ sid: 's1', proj: 'p' }), [user(T, 'a'), asst(T + 1, { cr: 5 })]);
  assert.deepEqual(JSON.parse(JSON.stringify(st)), st);
});

test('mergeExtra: window filter on keep_warm gaps and addressed names', () => {
  const st = newExtraState({ sid: 's1', proj: 'p' });
  st.keepWarm.push({ ts: T, gapMs: 2 * 3600000, pings: 1, pingU: 0, ctx: 1, cc: 0, cr: 1, mult: 1 }, { ts: T + 10 * 864e5, gapMs: 2 * 3600000, pings: 1, pingU: 0, ctx: 1, cc: 0, cr: 1, mult: 1 });
  st.sendTo.push([T, 'a'], [T + 10 * 864e5, 'b']);
  const ex = mergeExtra([st], { since: T - 1, until: T + 864e5 });
  assert.equal(ex.keepWarm.length, 1);
  assert.deepEqual(ex.addressed, { s1: ['a'] });
});
