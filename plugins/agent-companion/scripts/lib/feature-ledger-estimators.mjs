// Feature ledger estimators for features whose saving can be measured from data the 0.34.0 scan does not keep
// (0.35.0 leg L2): keep_warm, coordinator_gate, pr_wait, namegate. Units are the ledger's own: Sonnet-priced units
// (usage x model multiplier), the same as the `u` of a scanned call and the `saving` of savingEvents() in feature-ledger-lib.mjs.
//
// WIRING (done by the ledger core, not here)
//   1. Scan side. For every transcript make `st = newExtraState({ sid, proj, sub })` (same sid/proj/sub the scan already derives:
//      sub = the file lives under /subagents/). Feed it every JSON line already parsed with `scanExtra(record, st)`; `extraWantsLine(line)`
//      is a cheap raw-string prefilter so most lines are never parsed for this. `st` is plain JSON: cache it beside the scan record
//      (bump SCAN_VERSION). After all files: `scan.extra = mergeExtra(states, { since, until })`.
//   2. Telemetry side. collectTelemetry must also return (rows read with readJsonl; `_t` ms is set, `at` is the ISO time):
//        coordinatorMessages  telemetry/coordinator-messages.jsonl  { at, session_id, decision: 'allow'|'deny', tag, target }
//        prWait               telemetry/pr-wait.jsonl               { at, event: 'start'|'end', polls, outcome, session_id? }
//        spawns               telemetry/spawns.jsonl                { at, session_id, name_autofilled, name_effective }
//   3. In buildLedger append `savingEventsExtra({ scan, telemetry })` to the savingEvents() list (same row shape, same bump
//      into cell(feature, sid, project).saving and counts.events).
//
// SHAPES
//   state (per transcript, JSON-safe): { sid, proj, sub, lastId, pingOpen, lastReal, curPings, curPingU, turnStart, curU, firstTs, firstU,
//     keepWarm: [{ ts, gapMs, pings, pingU, ctx, cc, cr, mult }], turnStartU: [u], ghCallU: [u], sendTo: [[ts, name]] }
//   scan.extra: { keepWarm: [{ sid, project, ...gap }], wakeUnits: median|null, ghPoll: { n, mean }, startupUnits: median|null,
//     addressed: { [sid]: [name, ...] }, addressedAt: { [sid]: [[ts, name], ...] } }
//
// Per-feature data and formula (plan rows, 0.35.0):
//   keep_warm        a real turn that follows an idle gap > 60 min holding at least one "[ac-keep-warm] ping" and that READ cache
//                    (cache_creation < 100K, cache_read > 0) was bridged: saving = rebuild units of that context
//                    (cache_read x (1h write 4.0 - read 0.2) x model mult) - the units of the ping turns inside the gap. A gap with no
//                    real turn after it is never recorded (no rebuild was due).
//   coordinator_gate a deny is final unless the same sender (session_id) sent an allowed message within 5 min after it; each final
//                    deny saves one coordinator wake-up = median units of the first main call after a message (turn start).
//   pr_wait          sum over pr-wait `end` rows of min(cycles - 1, ceil(duration_ms / 120000)) x mean units of a poll call (the assistant call that issued a gh poll
//                    command); 0.077 units per call (10-16 measurement) when fewer than 5 poll calls were scanned.
//   namegate         a spawn the gate autofilled a name for that the SAME session addressed AFTER the spawn was sent by that name (SendMessage `to` or
//                    Agent `resume`) saves one fresh-spawn startup = median first-call units of a subagent transcript. Counted once
//                    per (session, name).

import { MULT, family, median as med, usageUnits } from './feature-ledger-units.mjs';

export const KEEP_WARM_MARKER = '[ac-keep-warm]';
export const GAP_MS = 60 * 60 * 1000; // idle gap that a ping bridges
export const REBUILD_CC_MAX = 100000; // a real turn that wrote this much cache rebuilt it: the ping did not bridge
export const W_1H = 4.0; // cache write per MTok, 1 h TTL, Sonnet-priced
export const R_READ = 0.2; // cache read per MTok
export const FINAL_DENY_WINDOW_MS = 5 * 60 * 1000;
export const PR_POLL_FALLBACK_UNITS = 0.077; // units per gh poll call, 2026-10-16 measurement
export const PR_POLL_MIN_SAMPLES = 5;
export const PR_AGENT_CADENCE_MS = 120000; // an agent polling a PR by hand checks about every two minutes
const CAP = 200; // samples kept per transcript (state stays small enough to cache)

const GH_POLL = /\bgh\s+(pr\s+(checks|view|status)|run\s+(view|list|watch)|api\b)/;

const textOf = (rec) => {
  const c = rec.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((p) => p && p.type === 'text').map((p) => p.text || '').join(' ');
  return '';
};
const hasToolResult = (rec) => Array.isArray(rec.message?.content) && rec.message.content.some((p) => p && p.type === 'tool_result');

export function newExtraState({ sid = '', proj = '', sub = false } = {}) {
  return {
    sid, proj, sub, lastId: null, pingOpen: false, lastReal: 0, curPings: 0, curPingU: 0, turnStart: false, curU: 0, firstTs: 0, firstU: null,
    keepWarm: [], turnStartU: [], ghCallU: [], sendTo: [],
  };
}

// Raw-line prefilter: true when the line can matter to scanExtra.
export const extraWantsLine = (line) => (line.includes('"type":"assistant"') || line.includes('"type":"user"')) && line.startsWith('{"');

// One parsed transcript record (any line). Mutates and returns `state`. Call-level figures are taken from the FIRST record of a
// message id (later records of the same message carry only more output tokens); tool_use blocks are read from every record.
export function scanExtra(rec, state) {
  if (!rec || typeof rec !== 'object') return state;
  const ts = Date.parse(rec.timestamp || '') || 0;
  if (rec.type === 'user') {
    if (hasToolResult(rec)) return state;
    const text = textOf(rec);
    if (!text && !rec.message?.content) return state;
    if (state.sub) return state;
    if (text.startsWith(KEEP_WARM_MARKER)) { state.pingOpen = true; state.curPings++; return state; }
    state.pingOpen = false;
    if (!rec.isMeta || rec.turnOrigin) state.turnStart = true;
    return state;
  }
  if (rec.type !== 'assistant') return state;
  const m = rec.message || {};
  const id = m.id || rec.requestId || rec.uuid;
  if (m.model !== '<synthetic>' && id && id !== state.lastId) {
    state.lastId = id;
    const mult = MULT[family(m.model)];
    const us = m.usage || {};
    const u = mult * usageUnits(us);
    state.curU = u;
    if (state.sub) {
      if (state.firstU == null) { state.firstU = u; state.firstTs = ts; }
    } else {
      if (state.pingOpen) state.curPingU += u;
      else {
        if (state.curPings > 0) {
          state.keepWarm.push({
            ts, gapMs: ts - state.lastReal, pings: state.curPings, pingU: state.curPingU,
            ctx: (Number(us.cache_read_input_tokens) || 0) + (Number(us.cache_creation_input_tokens) || 0) + (Number(us.input_tokens) || 0),
            cc: Number(us.cache_creation_input_tokens) || 0, cr: Number(us.cache_read_input_tokens) || 0, mult,
          });
          state.curPings = 0; state.curPingU = 0;
        }
        state.lastReal = ts;
      }
      if (state.turnStart) { if (state.turnStartU.length < CAP) state.turnStartU.push(u); state.turnStart = false; }
    }
  }
  if (Array.isArray(m.content)) {
    for (const p of m.content) {
      if (!p || p.type !== 'tool_use') continue;
      const inp = p.input || {};
      if (p.name === 'Bash' && GH_POLL.test(String(inp.command || ''))) { if (state.ghCallU.length < CAP) state.ghCallU.push(state.curU); }
      else if (p.name === 'SendMessage' && typeof inp.to === 'string') { if (state.sendTo.length < CAP) state.sendTo.push([ts, inp.to]); }
      else if (p.name === 'Agent' && typeof inp.resume === 'string') { if (state.sendTo.length < CAP) state.sendTo.push([ts, inp.resume]); }
    }
  }
  return state;
}

// All per-transcript states -> the plain object the estimators read (scan.extra).
export function mergeExtra(states, { since = -Infinity, until = Infinity } = {}) {
  const inWin = (t) => t >= since && t <= until;
  const keepWarm = []; const turn = []; const gh = []; const first = []; const addressed = {}; const addressedAt = {};
  // A forked or copied transcript repeats the original's records: the same idle gap (same time, same cache sizes) is one saving,
  // and the same first call of a subagent is one startup sample.
  const seenGap = new Set(); const seenFirst = new Set();
  for (const s of states) {
    for (const g of s.keepWarm || []) {
      if (!inWin(g.ts)) continue;
      const key = `${g.ts}|${g.cr}|${g.cc}|${g.pings}`;
      if (seenGap.has(key)) continue;
      seenGap.add(key);
      keepWarm.push({ sid: s.sid, project: s.proj, ...g });
    }
    turn.push(...(s.turnStartU || []));
    gh.push(...(s.ghCallU || []));
    if (s.firstU != null && inWin(s.firstTs)) {
      const key = `${s.firstTs}|${s.firstU}`;
      if (!seenFirst.has(key)) { seenFirst.add(key); first.push(s.firstU); }
    }
    for (const [t, name] of s.sendTo || []) {
      if (!inWin(t)) continue;
      (addressed[s.sid] ||= []).push(name);
      (addressedAt[s.sid] ||= []).push([t, name]);
    }
  }
  return {
    keepWarm, wakeUnits: med(turn), ghPoll: { n: gh.length, mean: gh.length ? gh.reduce((a, b) => a + b, 0) / gh.length : 0 },
    startupUnits: med(first), addressed, addressedAt,
  };
}

// ---- estimators ------------------------------------------------------------------------------------------------

const tOf = (r) => (Number.isFinite(r._t) ? r._t : Date.parse(r.at || '') || 0);

export function savingEventsExtra({ scan, telemetry }) {
  const out = [];
  const ex = scan?.extra || {};
  const tel = telemetry || {};
  const projOf = (sid) => scan?.sessions?.get(sid)?.proj || '(unmapped)';
  const ev = (feature, sid, project, saving) => out.push({ feature, sid, project, saving });

  // keep_warm
  for (const g of ex.keepWarm || []) {
    if (!(g.gapMs > GAP_MS) || !(g.pings > 0) || !(g.cr > 0) || g.cc >= REBUILD_CC_MAX) continue;
    // only the part the ping kept: without it the turn re-writes the cached prefix (cr); cc and input are paid either way
    const rebuild = (g.cr * (W_1H - R_READ) * g.mult) / 1e6;
    const saving = Math.max(0, rebuild - (g.pingU || 0));
    if (saving > 0) ev('keep_warm', g.sid, g.project || projOf(g.sid), saving);
  }

  // coordinator_gate
  const wake = ex.wakeUnits ?? scan?.meanMainCall ?? 0;
  if (wake > 0) {
    const bySender = new Map();
    for (const r of tel.coordinatorMessages || []) {
      if (r.decision !== 'allow' && r.decision !== 'deny') continue;
      const k = r.session_id || '(none)';
      if (!bySender.has(k)) bySender.set(k, []);
      bySender.get(k).push({ t: tOf(r), d: r.decision });
    }
    for (const [sid, rows] of bySender) {
      rows.sort((a, b) => a.t - b.t);
      rows.forEach((r, i) => {
        if (r.d !== 'deny') return;
        const retried = rows.slice(i + 1).some((x) => x.d === 'allow' && x.t - r.t <= FINAL_DENY_WINDOW_MS);
        if (!retried) ev('coordinator_gate', sid, projOf(sid), wake);
      });
    }
  }

  // pr_wait
  const per = ex.ghPoll && ex.ghPoll.n >= PR_POLL_MIN_SAMPLES ? ex.ghPoll.mean : PR_POLL_FALLBACK_UNITS;
  for (const r of tel.prWait || []) {
    if (r.event !== 'end') continue;
    // per poll CYCLE (`polls` counts gh calls, three per cycle), and an agent without the helper would not poll every 5-30 s: at most
    // one check per PR_AGENT_CADENCE_MS of the wait
    const cycleCap = Number(r.duration_ms) >= 0 ? Math.ceil(Number(r.duration_ms) / PR_AGENT_CADENCE_MS) : Infinity;
    const avoided = Math.max(0, Math.min((Number(r.cycles) || 0) - 1, cycleCap));
    if (!avoided || !(per > 0)) continue;
    const sid = r.session_id || `day:${String(r.at).slice(0, 10)}`;
    ev('pr_wait', sid, r.project || projOf(sid), avoided * per);
  }

  // namegate
  const startup = ex.startupUnits ?? scan?.meanSubCall ?? 0;
  if (startup > 0) {
    const seen = new Set();
    for (const r of tel.spawns || []) {
      if (r.name_autofilled !== true || typeof r.name_effective !== 'string' || !r.name_effective) continue;
      const sid = r.session_id;
      const key = `${sid}\u0000${r.name_effective}`;
      if (seen.has(key)) continue;
      // addressed AFTER the spawn was sent (an address before it is a different worker); without send times, any address counts
      const sent = tOf(r);
      const hit = ex.addressedAt?.[sid]
        ? ex.addressedAt[sid].some(([t, name]) => name === r.name_effective && t >= sent)
        : (ex.addressed?.[sid] || []).includes(r.name_effective);
      if (!hit) continue;
      seen.add(key);
      ev('namegate', sid, r.project || projOf(sid), startup);
    }
  }
  return out;
}
