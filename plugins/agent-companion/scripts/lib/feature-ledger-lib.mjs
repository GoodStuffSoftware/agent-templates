// Feature ledger core (0.34.0): what each feature costs, what it saves, whether it earns its place.
// Pure functions (stats, status, deprecation) plus a transcript scan and telemetry readers. Cost method: a text a hook
// puts in a context is paid once at the cache-write price and again at the read price on every later call of the same
// compaction segment; a block costs the turns spent re-sending after it. All figures are Sonnet-priced units and are
// reported as shares of total usage in the window (never bare units). Operator rule 2026-12-07 / ADR 0010.

import { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, sep, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { readLines, readLinesCounted, unreadNote } from './read-lines.mjs';
import { REGISTRY, BENEFIT_SOURCE_KEYS, featureOfHook, featureOfGuard, retiredFeatureOfHook } from './feature-registry.mjs';
import { readGrants } from './resource-rules.mjs';
import { CPT, W_RATE, R_RATE, RESIDENCY, MULT, family, median, keptOutUnits, tokenUnits } from './feature-ledger-units.mjs';
import { newExtraState, scanExtra, extraWantsLine, mergeExtra, savingEventsExtra as savingEventsExtraA } from './feature-ledger-estimators.mjs';
import { savingEventsExtra as savingEventsExtraB, BENEFIT_FILTERS, apiBudgetDollars, projectTierGuardrail, noticeHoldStats } from './feature-ledger-estimators-telemetry.mjs';
import { hashId } from './code-index/repos.mjs';
import { codeIndexUse } from './feature-ledger-ci-use.mjs';
import { outcomeCounters, finalizeOutcomes, OUTCOME_COUNTERS } from './feature-ledger-outcomes.mjs';

export const LEDGER_VERSION = 2; // 2: apiBudget / projectTierGuardrail top-level, more cost markers (an older ledger never chains into this one's history)
export const MIN_EVENTS = 10; // fewer events than this: too little data
// Unit arithmetic lives in feature-ledger-units.mjs (a leaf module, so the estimator and outcome modules do not import this file).
export { CPT, W_RATE, R_RATE, RESIDENCY, median, keptOutUnits };

// ---- statistics ------------------------------------------------------------------------------------------------

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[i];
}

// Session-cluster bootstrap: rows = [{ saving, cost }] one per session cluster. Returns 5th/95th percentile of saving, cost-free
// and of net (saving - cost), plus the point values. Seeded, so the same data gives the same interval.
export function bootstrap(rows, { seed = 1, reps = 400 } = {}) {
  const sum = (k) => rows.reduce((s, r) => s + (r[k] || 0), 0);
  const point = { saving: sum('saving'), cost: sum('cost') };
  point.net = point.saving - point.cost;
  if (rows.length < 2) return { point, saving: null, net: null, n: rows.length };
  const rnd = mulberry32(seed);
  const S = []; const N = [];
  for (let b = 0; b < reps; b++) {
    let s = 0; let c = 0;
    for (let i = 0; i < rows.length; i++) { const r = rows[Math.floor(rnd() * rows.length)]; s += r.saving || 0; c += r.cost || 0; }
    S.push(s); N.push(s - c);
  }
  S.sort((x, y) => x - y); N.sort((x, y) => x - y);
  return { point, saving: { lo: quantile(S, 0.05), hi: quantile(S, 0.95) }, net: { lo: quantile(N, 0.05), hi: quantile(N, 0.95) }, n: rows.length };
}

const poissonCdf = (k, lam) => { let term = Math.exp(-lam); let s = term; for (let i = 1; i <= k; i++) { term *= lam / i; s += term; } return Math.min(1, s); };

// Exact (Garwood) one-sided 95% lower bound for a Poisson count: the rate where P(X >= n) = 0.05. Positive iff n >= 1.
export function poissonLower(n, alpha = 0.05) {
  if (!(n >= 1)) return 0;
  let lo = 0; let hi = n + 10 * Math.sqrt(n) + 10;
  for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2; if (1 - poissonCdf(n - 1, mid) > alpha) hi = mid; else lo = mid; }
  return (lo + hi) / 2;
}

// ---- status and deprecation ------------------------------------------------------------------------------------

// input: { saving: {method}|null, benefit: {lower, count}|null, net: {lo,hi}|null, events }
export function classifyStatus({ saving, benefit, net, events }) {
  const benefitProven = !!(benefit && benefit.lower > 0);
  const hasMetric = (saving && saving.method !== 'none') || benefit;
  if (!hasMetric) return { status: 'no-metric', reason: 'no savings or benefit metric is defined' };
  if (benefitProven) return { status: 'proven', reason: 'observed benefit: 90% lower bound above 0' };
  if (saving && saving.method !== 'none' && net && events >= MIN_EVENTS) {
    if (net.lo > 0) return { status: 'proven', reason: 'net saving: 90% lower bound above 0' };
    if (net.hi < 0) return { status: 'negative', reason: 'net saving: 90% upper bound below 0' };
    return { status: 'unproven', reason: 'net saving interval spans 0' };
  }
  if (benefit && benefit.activity) return { status: 'unproven', reason: 'own firings are activity, not a benefit; no net saving or holdout outcome yet' };
  return { status: 'unproven', reason: events < MIN_EVENTS ? 'too little data' : 'no estimate in this window' };
}

// statuses: oldest to newest, one per 28-day period. Token or safety alike; only infrastructure that injects nothing is exempt.
export function deprecationVerdict(statuses, { infrastructure = false } = {}) {
  if (infrastructure) return { candidate: false, reason: 'infrastructure (no prompt text)' };
  const tail = (n) => statuses.slice(-n);
  if (statuses.length >= 2 && tail(2).every((s) => s === 'negative')) return { candidate: true, reason: 'negative in 2 consecutive periods' };
  if (statuses.length >= 3 && tail(3).every((s) => s === 'unproven' || s === 'no-metric')) return { candidate: true, reason: 'unproven or no-metric in 3 consecutive periods' };
  // 'cant-tell' (a trial whose sample cannot show the feature's size) is not a loss and not an unproven period: it is in neither chain above
  if (statuses.length && statuses[statuses.length - 1] === 'cant-tell') return { candidate: false, reason: "the held-out trial can't tell yet; it counts neither for nor against" };
  return { candidate: false, reason: statuses.length ? `${statuses.length} period(s) of history` : 'no history' };
}

// ---- readers ---------------------------------------------------------------------------------------------------

// Read line by line, whatever the size. A missing file is no rows; a file that cannot be read to its end is added to `unread` (when
// given, { file, why }) and the rows read before the error stand.
export function readJsonl(file, timeKey, since, until, unread = null) {
  const out = [];
  for (const l of readLinesCounted(file, { unread })) {
    if (!l) continue;
    let r; try { r = JSON.parse(l); } catch { continue; }
    const t = Date.parse(r[timeKey] || r.at || r.ts || '');
    if (Number.isFinite(t) && t >= since && t <= until) out.push({ ...r, _t: t });
  }
  return out;
}

export const projectOfDir = (name) => name.replace(/--claude-worktrees-.*$/, '');

function* walk(d) {
  let es; try { es = readdirSync(d, { withFileTypes: true }); } catch { return; }
  for (const e of es) {
    const p = join(d, e.name);
    if (e.isDirectory()) { if (e.name !== 'tool-results') yield* walk(p); } else if (e.name.endsWith('.jsonl')) yield p;
  }
}

function usageOf(line) {
  const i = line.indexOf('"usage":{');
  const o = { u: 0, ts: 0 };
  if (i < 0) return o;
  const seg = line.slice(i, i + 900);
  const g = (k) => { const m = seg.match(new RegExp('"' + k + '":(\\d+)')); return m ? +m[1] : 0; };
  const m = line.match(/"timestamp":"([^"]+)"/);
  o.ts = m ? Date.parse(m[1]) : 0;
  o.u = tokenUnits({ inp: g('input_tokens'), out: g('output_tokens'), cr: g('cache_read_input_tokens'), w1: g('ephemeral_1h_input_tokens'), w5: g('ephemeral_5m_input_tokens'), cct: g('cache_creation_input_tokens') });
  return o;
}

// text -> feature id when no hook record names the script (patterns from the measured inventory)
// 0.35.0: every feature whose cost is 'inject' and that owns no hook script has a marker here (tests/feature-ledger-report.test.mjs
// checks the registry against this list). Such a feature's text is delivered through a hook another feature owns, so TEXT_FIRST names
// the features whose marker wins over the hook owner. The runaway hooks queue the worker-context notices, which belong to
// subagent_handoff_limits (the old /subagent context/ -> runaway line charged them to runaway); the runaway spawn note stays with runaway.
export const TEXT_FEATURE = [
  [/\[agent-companion: standing rules\]/, 'standing_rules'], [/\[agent-companion: reporting contract\]/, 'brevity'], [/\[agent-companion: memory/, 'memory_brief'], // memory_brief retired 0.36.22 (RETIRED_FEATURES): only old transcripts carry it
  [/self-review protocol/, 'self_review_parity'], [/^\s*Git: /, 'git_brief'], [/\[agent-companion\] capacity:/, 'resource_gate'], [/Context at \d+K/, 'subagent_handoff_limits'],
  [/added since this session/, 'session_signals'], // session_signals retired 0.36.22 (RETIRED_FEATURES): only old transcripts carry it
  [/read budget|distinct lines/, 'read_budget'], // read_budget retired 0.36.22: only old transcripts carry it
  [/environment variable VALUES/, 'env_dump_guard'],
  [/^New flags: /, 'session_signals'], // old catch-up note (retired 0.36.22; scout_surface flags were merged into it in 0.36.1)
  [/\[agent-companion\] Scout |calibration scout/, 'scout_surface'], // kept for transcripts written before 0.36.1 (also the triage line)
  [/\[agent-companion\] subagent context:|\] subagent .* handed off: "DONE: partial/, 'subagent_handoff_limits'],
  [/\[agent-companion\] \d+ of \d+ steps used:|\[agent-companion\] Step \d+: the checkpoint your brief set/, 'step_budget'], // step_budget retired 0.36.27 (RETIRED_FEATURES): only old transcripts carry it
  [/namegate guard/, 'namegate'], [/third attempt at this task/, 'redo_alert'], // redo_alert retired 0.36.22 (RETIRED_FEATURES): only old transcripts carry it
  [/\[agent-companion: knowledge check\]|brief gets a knowledge check clause/, 'knowledge_check'],
  [/\[agent-companion\] One-wait rule for workers|\[agent-companion\] Refused: a second sleep, poll or watch loop/, 'worker_wait'],
  [/agent-companion \(writer split\)|\[code-index\] Read these line ranges/, 'writer_split'], // writer_split retired 0.36.22 (RETIRED_FEATURES): only old transcripts carry it; listed before code_index so its map text is not taken for code-index text
  [/\[code-index\] /, 'code_index'],
  [/\[code-graph\]/, 'code_graph'], // retired 0.36.21 (RETIRED_FEATURES): only old transcripts carry it
  [/\[oss-watch\]/, 'oss_watch'],
  [/Notices held earlier, no action was needed at the time/, 'notice_hold'],
  [/^\s*Keep-warm/m, 'keep_warm'], [/\[agent-companion\] outline of /, 'read_dedupe'], [/Artifact watches may have dropped/, 'artifact_watch'],
  [/^\s*Shared resources:|Heavy command \(|machine-wide resource queue/, 'resource_gate'],
];
export const TEXT_FIRST = new Set(['subagent_handoff_limits', 'step_budget', 'namegate', 'redo_alert', 'knowledge_check', 'worker_wait', 'code_index', 'code_graph', 'oss_watch', 'notice_hold', 'resource_gate', 'keep_warm', 'writer_split']);
// Spawn-prompt clauses the spawn guard appends, each costed to the feature that owns it (writer: the handoff and staging
// sentences; worktree: the main-checkout guard's marker; commands: the queue-wrapped project commands).
export const SUFFIX_MARKS = [
  ['self_review_parity', /\(agent-companion: your definition does not carry the self-review protocol/], ['brevity', /\[agent-companion: reporting contract\]/],
  ['standing_rules', /\[agent-companion: standing rules\]/], ['memory_brief', /\[agent-companion: memory/], // retired 0.36.22: only old transcripts carry it
  ['scope_tripwire', /\[agent-companion: scope\]/], ['subagent_handoff_limits', /\[agent-companion: writer\]/], ['main_checkout_guard', /\[agent-companion: worktree\]/],
  ['resource_gate', /\[agent-companion: commands\]/], ['knowledge_check', /\[agent-companion: knowledge check\]/], ['project_tier', /\[agent-companion: tier\]/],
  ['brevity', /\[agent-companion: peer brevity\]/], ['namegate', /You are worker `[^`]*` \(name auto-assigned by agent-companion's namegate guard/],
];
// A TEXT_FIRST marker wins over an earlier non-TEXT_FIRST pattern in list order; otherwise the first match in list order.
export const featureOfText = (t) => {
  let first = null;
  for (const [re, f] of TEXT_FEATURE) { if (!re.test(t)) continue; if (TEXT_FIRST.has(f)) return f; if (first == null) first = f; }
  return first;
};
// hook owner unless the text names a TEXT_FIRST feature. A script of a retired feature (0.36.18) is charged to the retired id, so text it put in a
// transcript written before the removal is neither '(unattributed)' nor another feature's: buildLedger lists only the registry's features and drops it.
export const attribute = (script, text) => { const tf = featureOfText(text); return tf && (TEXT_FIRST.has(tf) || (tf === 'read_budget' && script === 'bash-read.mjs')) ? tf : (featureOfHook(script) || retiredFeatureOfHook(script) || tf); };
// One hook output can join several features' notices with '\n' (runaway-notice.mjs). Each line is attributed on its own (its marker, else the
// hook owner) and costed with its own chars; a line's newline counts with it, so the parts sum to `chars` and nothing is counted twice.
// Returns [[feature|null, chars]], same-feature lines merged, in first-seen order.
export function attributeLines(script, text, chars = String(text).length) {
  const s = String(text); const lines = s.split('\n');
  if (lines.length < 2 || !s.length) return [[attribute(script, s), chars]];
  const scale = chars / s.length; const by = new Map();
  // A marker-less line continues the block before it: with no owning script always; with one, only the handed-over held notices (notice_hold),
  // whose first line alone carries the marker and whose body is the held text. A line with a marker of its own ends the block.
  let prev = null;
  lines.forEach((ln, i) => { let f = attribute(script, ln); if (featureOfText(ln) == null && (!script ? f == null : prev === 'notice_hold')) f = prev; prev = f; by.set(f, (by.get(f) || 0) + (ln.length + (i < lines.length - 1 ? 1 : 0)) * scale); });
  return [...by];
}
const scriptOf = (cmd) => (String(cmd || '').match(/([\w.-]+\.mjs)/) || [])[1] || null;

export function splitSuffix(suffix) {
  const hits = [];
  for (const [f, re] of SUFFIX_MARKS) { const m = suffix.match(re); if (m) hits.push([m.index, f]); }
  hits.sort((a, b) => a[0] - b[0]);
  return hits.map(([at, f], i) => [f, suffix.slice(at, i + 1 < hits.length ? hits[i + 1][0] : undefined)]);
}

// Cost of `chars` put in a context before call index `from` of `calls` (each { seg, mult }), inside segment `seg`.
export function injectionUnits(calls, from, seg, chars) {
  const T = chars / CPT;
  let first = null; let rm = 0;
  for (let i = from; i < calls.length && calls[i].seg === seg; i++) { if (first == null) first = calls[i].mult; rm += calls[i].mult; }
  return first == null ? 0 : (T * W_RATE * first + T * R_RATE * rm) / 1e6;
}

const firstAfter = (calls, seq) => { let lo = 0; let hi = calls.length; while (lo < hi) { const m = (lo + hi) >> 1; if (calls[m].seq > seq) hi = m; else lo = m + 1; } return lo; };

// Bump when scanOne's output changes: every cached transcript result is then rescanned.
export const SCAN_VERSION = 9; // 9: the outline-of text belongs to read_dedupe (read_budget is retired and keeps only its old nudge text). The lines after a held-notices header that carry no marker of their own belong to notice_hold (they were charged to the hook that delivers them). 8: the record carries the compaction times (compacts), for the moment a trial starts counting a session. 7: a marker-less line with no owning script takes the previous line's feature; Keep-warm, outline-of and artifact-watch text carry markers. 6: the extra state carries the per-call list of the code_index and lesson_recall readers (ci). 5: 5: a hook output with several notice lines is attributed line by line (attribution is stored in the record). 4: outcome counters are stored as timestamped events (outcomeEv), not per-file totals, so the window filters them. 3: more injection text markers (attribution is stored in the record). 2: the record carries `extra` (estimator state) and `outcomes` (per-file outcome counters)

// Operator-correction proxy: a real user turn (main transcript only) that opens with a refusal, a reversal or a rebuke.
const CORRECTION_RE = /^\s*(no[,.!:;\s]|no$|nope\b|stop\b|wrong\b|that'?s (not|wrong)\b|don'?t\b|do not\b|i said\b|i told you\b|why (did|are|would) you\b|undo\b|revert (that|it)\b)/i;
const userTextOf = (j) => { const c = j.message?.content; if (typeof c === 'string') return c; if (Array.isArray(c)) return c.filter((p) => p.type === 'text').map((p) => p.text || '').join(' '); return ''; };
const tsOfLine = (line) => { const m = line.match(/"timestamp":"([^"]+)"/); return m ? Date.parse(m[1]) : 0; };

// Outcome counters are stateful over a whole file, so they cannot be cut by window afterwards. Instead each line's change in the live
// counters is recorded as a timestamped event [ts, counter, dCount, dUnits]; mergeFile keeps the events inside the window.
// Returns the timestamp of the last line that changed a counter (the fallback for the final open wake window).
function foldOutcomeEvents(counters, prev, ev, line, last) {
  let ts = null;
  for (const k of Object.keys(counters)) {
    const c = counters[k]; const p = prev[k] || (prev[k] = { count: 0, units: 0 });
    const dc = c.count - p.count; const du = c.units - p.units;
    if (dc === 0 && du === 0) continue;
    if (ts == null) ts = tsOfLine(line) || last;
    ev.push([ts, k, dc, du]); p.count = c.count; p.units = c.units;
  }
  return ts == null ? last : ts;
}
// The open wake window closes on finalize: its counts are the difference to what the lines already folded.
function closeOutcomeEvents(ost, prev, ev, ts) {
  const fin = finalizeOutcomes(ost);
  for (const [k, c] of Object.entries(fin)) {
    const p = prev[k] || { count: 0, units: 0 };
    const dc = c.count - p.count; const du = c.units - p.units;
    if (Math.abs(dc) > 1e-9 || Math.abs(du) > 1e-9) ev.push([ts, k, dc, du]);
  }
  return ev;
}

// The lines of one file; an error while opening or reading is put in box.failed and the lines read so far stand.
function* linesOrFail(f, box) {
  try { yield* readLines(f); } catch (e) { box.failed = (e && (e.code || e.message)) || 'read error'; }
}

// One transcript -> a window-independent, JSON-safe record (cacheable). Window filters and cross-file uuid dedupe happen in mergeFile.
async function scanOne(f, root) {
  const nf = f.split(sep).join('/');
  const rel = nf.slice(root.split(sep).join('/').length + 1).split('/');
  const proj = projectOfDir(rel[0]);
  const sub = nf.includes('/subagents/');
  const sid = sub ? rel[1] : (rel[1] || '').replace('.jsonl', '');
  let meta = {};
  if (sub) { try { meta = JSON.parse(readFileSync(f.replace(/\.jsonl$/, '.meta.json'), 'utf8')); } catch { /* none */ } }
  const calls = []; const seen = new Map(); const injs = []; const hookAll = []; const agentInputs = new Map(); const rawAtts = [];
  const corr = []; const partial = []; const partialSeen = new Set(); const denyRaw = []; const compacts = [];
  let seq = 0; let seg = 0;
  const xst = newExtraState({ sid, proj, sub }); const ost = {}; const oEv = []; const oPrev = {}; let oLast = 0;
  const rd = {}; // rd.failed: the file could not be read to its end; the scan then says so instead of keeping a half record
  for (const line of linesOrFail(f, rd)) {
    seq++;
    if (!line.startsWith('{"')) continue;
    outcomeCounters(line, ost); // never throws; prefilters on its own
    if (ost.o) oLast = foldOutcomeEvents(ost.o.counters, oPrev, oEv, line, oLast);
    if (extraWantsLine(line)) { try { const rec = JSON.parse(line); scanExtra(rec, xst); ciCapture(rec, xst); } catch { /* a malformed line is skipped */ } }
    if (line.includes('"type":"assistant"')) {
      let model; let id;
      const mm = line.match(/"message":\{"model":"([^"]+)","id":"([^"]+)"/);
      if (mm) { model = mm[1]; id = mm[2]; } else { try { const j = JSON.parse(line); model = j.message?.model; id = j.message?.id || j.requestId || j.uuid; } catch { continue; } }
      if (model && model !== '<synthetic>' && id) {
        const us = usageOf(line); const mult = MULT[family(model)];
        if (!seen.has(id)) { const cc = { seq, seg, mult, u: mult * us.u, ts: us.ts }; seen.set(id, cc); calls.push(cc); } else { const cc = seen.get(id); if (us.u * mult >= cc.u) cc.u = mult * us.u; }
        if (line.includes('DONE: partial') && !partialSeen.has(id)) { partialSeen.add(id); partial.push(tsOfLine(line)); }
      }
      if (line.includes('"name":"Agent"')) {
        try { for (const c of JSON.parse(line).message?.content || []) if (c.type === 'tool_use' && c.name === 'Agent') agentInputs.set(c.id, c.input || {}); } catch { /* skip */ }
      }
      continue;
    }
    if (line.includes('"subtype":"compact_boundary"') && line.includes('"type":"system"')) { seg++; const cts = tsOfLine(line); if (cts) compacts.push(cts); continue; }
    if (line.includes('"attachment":{"type"')) {
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (j.type !== 'attachment') continue;
      const ts = Date.parse(j.timestamp);
      const att = { uuid: j.uuid || null, ts, injs: [], suffixes: [] };
      const a = j.attachment; const rtxt = (j.rendered || []).map((x) => x.content || '').join('');
      if (a.type === 'hook_success') {
        let o = null; try { o = JSON.parse(a.stdout); } catch { /* plain text */ }
        const text = o?.hookSpecificOutput?.additionalContext || (o ? '' : a.stdout || '');
        hookAll.push({ ev: a.hookEvent, cmd: a.command, ctx: text });
        const upd = o?.hookSpecificOutput?.updatedInput;
        if (upd && a.hookName === 'PreToolUse:Agent') {
          const orig = agentInputs.get(a.toolUseID);
          if (orig?.prompt && typeof upd.prompt === 'string' && upd.prompt.startsWith(orig.prompt) && upd.prompt.length > orig.prompt.length) att.suffixes.push({ tu: a.toolUseID, parts: splitSuffix(upd.prompt.slice(orig.prompt.length)).map(([ft, t]) => [ft, t.length]) });
        }
        if (rtxt) att.injs.push({ seq, seg, cmd: a.command, text: rtxt, chars: rtxt.length });
      } else if (a.type === 'hook_additional_context') {
        const entries = Array.isArray(a.content) ? a.content : [String(a.content || '')];
        const wrap = Math.max(0, rtxt.length - entries.reduce((s, x) => s + x.length, 0)) / Math.max(1, entries.length);
        for (const en of entries) att.injs.push({ seq, seg, ctxMatch: en, text: en, chars: en.length + wrap });
      }
      if (att.injs.length || att.suffixes.length) rawAtts.push(att);
      continue;
    }
    if (line.includes('hook error') && line.includes('"is_error":true')) {
      let j; try { j = JSON.parse(line); } catch { continue; }
      const ts = Date.parse(j.timestamp);
      for (const p of Array.isArray(j.message?.content) ? j.message.content : []) {
        if (p.type !== 'tool_result' || !p.is_error) continue;
        const t = typeof p.content === 'string' ? p.content : (p.content || []).map((x) => x.text || '').join('');
        if (/hook (error|blocking|feedback)/i.test(t)) denyRaw.push({ ts, nextIdx: firstAfter(calls, seq) });
      }
      continue;
    }
    if (!sub && line.includes('"type":"user"') && !line.includes('"tool_result"') && !line.includes('"isMeta":true')) {
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (j.type === 'user' && CORRECTION_RE.test(userTextOf(j).slice(0, 200))) corr.push(Date.parse(j.timestamp));
    }
  }
  if (rd.failed) return { failed: rd.failed };
  // attribute and cost this file's injections
  const atts = rawAtts.map((att) => ({
    uuid: att.uuid, ts: att.ts, suffixes: att.suffixes,
    injs: att.injs.flatMap((e) => {
      let script = '';
      if (e.cmd) script = scriptOf(e.cmd) || '';
      else {
        const probe = e.ctxMatch.trim().slice(0, 50);
        const h = probe ? hookAll.find((x) => x.ctx && (x.ctx.includes(probe) || e.ctxMatch.includes(x.ctx.trim().slice(0, 50)))) : null;
        script = h ? scriptOf(h.cmd) || '' : '';
      }
      const from = firstAfter(calls, e.seq - 1);
      return attributeLines(script, e.text, e.chars).map(([feature, chars]) => ({ feature: feature || '(unattributed)', units: injectionUnits(calls, from, e.seg, chars), chars }));
    }),
  }));
  // per-char cost of text placed at the very start of this file's context (a spawn-prompt suffix lands here)
  let first = null; let rm = 0;
  for (let i = 0; i < calls.length && calls[i].seg === 0; i++) { if (first == null) first = calls[i].mult; rm += calls[i].mult; }
  const coef = first == null ? 0 : (W_RATE * first + R_RATE * rm) / CPT / 1e6;
  return {
    proj, sub, sid, tu: sub && meta?.toolUseId ? meta.toolUseId : null, coef, extra: xst, outcomeEv: closeOutcomeEvents(ost, oPrev, oEv, oLast || (calls.length ? calls[calls.length - 1].ts : 0)),
    calls: calls.map((c) => [c.ts, c.u]), atts, corr, partial, compacts,
    denies: denyRaw.map((d) => ({ ts: d.ts, nextU: d.nextIdx < calls.length ? calls[d.nextIdx].u : null })),
  };
}

// ---- per-transcript scan cache -------------------------------------------------------------------------------------

const cacheFile = (dir, f) => join(dir, `${createHash('sha1').update(f).digest('hex')}.json`);

// The worker's own id (its file name), attached after load: the cached record stays as it is and no rescan is needed.
const withAgent = (rec, f) => { if (rec && rec.sub && rec.agent == null) rec.agent = basename(f, '.jsonl'); return rec; };
export async function scanOneCached(f, root, st, o) { return withAgent(await scanOneCachedRaw(f, root, st, o), f); }
async function scanOneCachedRaw(f, root, st, { cacheDir, scanVersion = SCAN_VERSION, stats }) {
  if (!cacheDir) return scanOne(f, root);
  const cf = cacheFile(cacheDir, f);
  try {
    const c = JSON.parse(readFileSync(cf, 'utf8'));
    if (c.scanVersion === scanVersion && c.path === f && c.size === st.size && c.mtimeMs === st.mtimeMs) { if (stats) stats.hits++; return c.rec; }
  } catch { /* miss */ }
  if (stats) stats.misses++;
  const rec = await scanOne(f, root);
  if (rec.failed) return rec; // never cached: the next run reads the file again
  try { mkdirSync(cacheDir, { recursive: true }); writeFileSync(cf, JSON.stringify({ scanVersion, path: f, size: st.size, mtimeMs: st.mtimeMs, rec })); } catch { /* cache is best effort */ }
  return rec;
}

function mergeFile(rec, since, until, ctx) {
  const inWin = (ts) => ts >= since && ts <= until;
  const mine = rec.calls.filter(([ts]) => inWin(ts));
  const sess = ctx.sessions.get(rec.sid) || { proj: rec.proj, mainUnits: 0, subUnits: 0, mainCalls: 0, subCalls: 0, subFiles: 0, start: Infinity, first: Infinity, corrections: 0, partials: 0, denies: 0, outcomes: {}, tl: [], compacts: [], ev: { corr: [], partial: [], deny: [], out: [] } };
  ctx.sessions.set(rec.sid, sess);
  let fileU = 0;
  const sub1 = rec.sub ? 1 : 0;
  // the session's first call ever, window or not: the window cuts `start`, and a resumed session would look fresh (trialView)
  for (const [ts] of rec.calls) if (ts < sess.first) sess.first = ts;
  for (const [ts, u] of mine) { sess.tl.push([ts, u, sub1]); fileU += u; if (ts < sess.start) sess.start = ts; if (rec.sub) { sess.subUnits += u; sess.subCalls++; } else { sess.mainUnits += u; sess.mainCalls++; } }
  if (rec.sub) { sess.subFiles++; ctx.subFileUnits.push(fileU); }
  if (rec.extra) ctx.extraStates.push(rec.agent ? { ...rec.extra, agent: rec.agent } : rec.extra);
  // outcome counters: the events whose line timestamp is inside the window; a session sums its files
  for (const k of OUTCOME_COUNTERS) if (!sess.outcomes[k]) sess.outcomes[k] = { count: 0, units: 0 };
  for (const [ts, k, dc, du] of rec.outcomeEv || []) { if (!inWin(ts)) continue; const o = sess.outcomes[k] || (sess.outcomes[k] = { count: 0, units: 0 }); o.count += dc || 0; o.units += du || 0; }
  // the timestamps behind the counters stay, so a trial can count from the moment a session was assigned (trialView)
  if (!rec.sub) for (const ts of rec.compacts || []) if (inWin(ts)) sess.compacts.push(ts);
  for (const e of rec.outcomeEv || []) if (inWin(e[0])) sess.ev.out.push(e);
  for (const ts of rec.corr) if (inWin(ts)) sess.ev.corr.push(ts);
  for (const ts of rec.partial) if (inWin(ts)) sess.ev.partial.push(ts);
  for (const d of rec.denies) if (inWin(d.ts)) sess.ev.deny.push(d.ts);
  sess.corrections += rec.corr.filter(inWin).length;
  sess.partials += rec.partial.filter(inWin).length;
  for (const d of rec.denies) if (inWin(d.ts)) { sess.denies++; ctx.denyRows.push({ sid: rec.sid, ts: d.ts, nextU: d.nextU }); }
  for (const att of rec.atts) {
    if (!inWin(att.ts)) continue;
    if (att.uuid) { if (ctx.seenUuid.has(att.uuid)) continue; ctx.seenUuid.add(att.uuid); }
    for (const i of att.injs) ctx.injections.push({ sid: rec.sid, proj: rec.proj, feature: i.feature, units: i.units, chars: i.chars });
    for (const s of att.suffixes) ctx.pendingSuffixes.push({ ...s, sid: rec.sid, proj: rec.proj });
  }
  if (rec.tu) ctx.byTu.set(rec.tu, { sid: rec.sid, proj: rec.proj, coef: rec.coef });
}

// Scan ~/.claude/projects-style transcripts. Returns sessions, injections, deny rows and the unit means the estimators use.
// cacheDir: per-transcript results are kept there, keyed by path + size + mtime and the scan version (a second run reads the cache).
export async function scanTranscripts({ root, since, until, projectPrefix = '', cacheDir = null, scanVersion = SCAN_VERSION }) {
  const ctx = { seenUuid: new Set(), sessions: new Map(), injections: [], denyRows: [], byTu: new Map(), pendingSuffixes: [], subFileUnits: [], extraStates: [] };
  const stats = { hits: 0, misses: 0 };
  const unread = [];
  const files = [];
  for (const f of walk(root)) {
    const proj = projectOfDir(f.split(sep).join('/').slice(root.split(sep).join('/').length + 1).split('/')[0]);
    if (projectPrefix && !proj.startsWith(projectPrefix)) continue;
    let st; try { st = statSync(f); } catch { continue; }
    if (st.mtimeMs >= since) files.push([f, st]);
  }
  for (const [f, st] of files) {
    const rec = await scanOneCached(f, root, st, { cacheDir, scanVersion, stats });
    if (rec.failed) { unread.push({ file: f, why: rec.failed }); continue; } // one unread file, never a read one
    mergeFile(rec, since, until, ctx);
  }
  // PreToolUse:Agent prompt suffixes land in the spawned worker's first context
  for (const s of ctx.pendingSuffixes) {
    const w = ctx.byTu.get(s.tu); if (!w) continue;
    for (const [feature, len] of s.parts) ctx.injections.push({ sid: w.sid, proj: w.proj, feature, units: w.coef * len, chars: len });
  }
  let mainU = 0; let mainN = 0; let subU = 0; let subN = 0; let total = 0;
  for (const s of ctx.sessions.values()) { mainU += s.mainUnits; mainN += s.mainCalls; subU += s.subUnits; subN += s.subCalls; total += s.mainUnits + s.subUnits; }
  return {
    sessions: ctx.sessions, injections: ctx.injections, totalUnits: total, files: files.length - unread.length, unread, unreadNote: unreadNote(unread), cache: stats,
    meanMainCall: mainN ? mainU / mainN : 0, meanSubCall: subN ? subU / subN : 0, meanSubFile: ctx.subFileUnits.length ? ctx.subFileUnits.reduce((a, b) => a + b, 0) / ctx.subFileUnits.length : 0,
    denyRows: ctx.denyRows, extra: mergeExtra(ctx.extraStates, { since, until }), calls: mergeCalls(ctx.extraStates, { since, until }),
  };
}


// ---- estimators ------------------------------------------------------------------------------------------------

// events: [{ sid, project, feature, kind:'deny'|'rewrite'|..., guard, units?: saving units }] -> per-feature saving rows
function savingEvents({ scan, denials, bashTail, readDedupe }) {
  const out = [];
  const ev = (feature, sid, project, units) => out.push({ feature, sid, project, saving: units });
  for (const r of denials) {
    const f = featureOfGuard(r.guard); if (!f) continue;
    const p = r.project;
    if (r.outcome === 'deny' && r.guard === 'delegation') ev('delegation_guard', r.session_id, p, Math.max(0, scan.meanMainCall - scan.meanSubCall));
    else if (r.guard === 'worker-wait' && (r.outcome === 'deny' || r.outcome === 'rewrite')) ev('worker_wait', r.session_id, p, scan.meanSubCall);
    else if (['fit', 'inherit', 'warrant'].includes(r.guard) && r.outcome === 'deny') ev('fit_guard', r.session_id, p, 0.26 * scan.meanSubFile);
  }
  for (const r of bashTail) if (r.event === 'result') ev('bash_tail', r.session_id || `day:${String(r.at).slice(0, 10)}`, r.project, keptOutUnits(Math.max(0, (r.bytes || 0) - (r.shown_chars || 0))));
  // read_budget is retired (0.36.22): rows it left in read-dedupe.jsonl (outcome 'deny', reason 'budget', est_chars_avoided 0) still load and count for nothing.
  for (const r of readDedupe) {
    if (r.outcome !== 'deny') continue;
    if (r.reason === 'budget') continue;
    ev('read_dedupe', r.session_id, r.project, keptOutUnits(r.est_chars_avoided || 0));
  }
  return out;
}

// ---- holdout estimator -----------------------------------------------------------------------------------------
// Rows in telemetry/holdout.jsonl name the sessions held out (feature off or warn-only) for one feature. Treated = those
// sessions; control = every other session that started after the feature's first holdout row. Held-out sessions do not pay the
// feature's cost, so (treated usage - control usage) per session is the feature's net saving. Per-project differences are pooled
// by empirical Bayes (DerSimonian-Laird between-project variance), shrinking thin projects toward the pooled value.

export const HOLDOUT_MIN = 30; // treated sessions needed before the holdout estimate drives status

// Where a trial starts counting a session. A session is put in its arm at its first SessionStart (the holdout row's time). Its context
// carries the feature's rules from before then unless it began after that point, so a session counts only from a fresh start (its first
// call is not before the assignment, give or take the slack) or from the first compaction after the assignment (the compaction empties
// the old context; the SessionStart that follows applies the arm). Calls, corrections, denies and outcome events before that moment
// are not the arm's. The assignment time is the holdout row's; compactions are the transcript's compact_boundary lines (scan.sessions
// compacts). A session with no such moment is left out and the trial reports why.
export const TRIAL_SLACK_MS = 2 * 60 * 1000;
export const LEFT_OUT = {
  'rows-before-fix': 'rows written before the hook applied the arm',
  'running-at-assignment': 'already running when assigned, no compaction since',
  'no-transcript': 'no transcript activity in the window',
  'nothing-after': 'no activity after the starting moment',
};
// Holdout rows carry rev (hooks/lib/settings-journal.mjs HOLDOUT_ROW_REV). A feature listed here counts only rows of that revision or
// later: the hook of git_brief and of struggle_detector asked for its option before it knew the session, so the held-out arm was never
// held back. Rows of those sessions (both arms) are void; the stamp comes with the fixed hooks, so no date or version is guessed.
export const HOLDOUT_ROW_REV_MIN = { git_brief: 2, struggle_detector: 2 };

// When a trial may say that a feature wins or loses. Whole-session usage varies far more than a feature's own cost or saving, so a sample
// can be too small to show an effect of the size the feature has. The smallest difference a sample can show is the half-width of its 90%
// interval (a smaller difference stays inside the interval around zero). The size that matters is what the ledger knows of the feature:
// the larger of its measured cost and its estimated saving per session. With neither, TRIAL_DEFAULT_SIZE of the normal arm's mean (a
// feature that moves a session's usage by 2% is worth a verdict; the plugin's whole feature cost is of that order). A trial whose
// smallest visible difference is larger than that size says 'can't tell', never proven or negative, and what it would take: the treated
// sessions needed (an interval narrows with the square root of the sessions), unless that is more than TRIAL_SANE_FACTOR times the
// planned sample, which is no plan.
export const CANT_TELL = 'cant-tell';
export const TRIAL_DEFAULT_SIZE = 0.02;
export const TRIAL_SANE_FACTOR = 10;
//
// One gap that rule leaves: a feature expected to cost 0.2 units that really costs 300 would read "can't tell" for ever and nobody would
// look. So when the difference seen lies clearly outside chance (its 99% interval does not touch 0) although the sample cannot show the
// expected size, the verdict stays "can't tell" and nothing is marked automatically, but the trial carries a note (power.unexplained,
// power.note) that the status line and the page show: someone must look for the reason. The 99% interval is the 90% bootstrap interval
// widened by z99/z90 on each side of the difference (a bootstrap of a few hundred draws is too coarse at the 0.5% tail).
const Z90 = 1.645; const Z99 = 2.576;
// A trial driven by a counter resamples the counter. With the counter at 0 in nearly every session the interval is as narrow as the data
// (no width at all when it is 0 everywhere), so the sample reads as precise when it measured nothing: 0 events in 14 sessions cannot
// rule out a true rate of about 3 in 14 (rule of three). Five sessions with an event, both arms together, is the least that gives the
// resampled interval a width worth reading.
export const TRIAL_MIN_EVENT_SESSIONS = 5;
export const TRIAL_FAR = 2; // "far bigger": more than this many times the size that matters
export function trialPower({ diff = null, lo, hi, controlMean, nT, minTreated, size = null, eventSessions = null }) {
  const width = Number.isFinite(lo) && Number.isFinite(hi) ? (hi - lo) / 2 : null;
  // too few sessions with an event (counter trials), or an interval without width: no smallest difference is known, so none is shown
  const rare = eventSessions != null && eventSessions < TRIAL_MIN_EVENT_SESSIONS ? { sessions: eventSessions, needed: TRIAL_MIN_EVENT_SESSIONS } : null;
  const flat = width != null && !(width > 0);
  const mde = rare || flat ? null : width;
  const known = !!(size && size.value > 0);
  const matter = known ? size.value : Number.isFinite(controlMean) ? Math.abs(controlMean) * TRIAL_DEFAULT_SIZE : null;
  const powered = !rare && mde != null && matter != null && mde <= matter;
  const raw = mde != null && matter > 0 && nT > 0 ? Math.ceil(nT * (mde / matter) ** 2) : null;
  const reachable = powered || (raw != null && raw <= TRIAL_SANE_FACTOR * minTreated);
  const out = { mde, size: matter, size_source: known ? size.source : 'default', powered, needed_treated: powered ? nT : reachable ? Math.max(raw, nT) : null, reachable, unexplained: null, note: null, rare, flat: flat && !rare };
  if (!powered && mde != null && matter != null && Number.isFinite(diff)) {
    const k = Z99 / Z90; const lo99 = diff - k * (diff - lo); const hi99 = diff + k * (hi - diff);
    if ((lo99 > 0 || hi99 < 0) && Math.abs(diff) > TRIAL_FAR * matter) {
      out.unexplained = { diff, lo99, hi99 };
      out.note = `needs a look: the difference seen, ${unitsText(diff)} units per session (its 99% interval, ${unitsText(lo99)} to ${unitsText(hi99)}, does not touch 0), is far bigger than this feature should cause (${unitsText(matter)}); the trial cannot say what the feature is worth, so someone must look for the reason`;
    }
  }
  return out;
}
const unitsText = (x) => (x == null ? '-' : Math.abs(x) >= 100 ? String(Math.round(x)) : Math.abs(x) >= 1 ? x.toFixed(1) : x.toFixed(2));
const SIZE_WORDS = { cost: "the feature's measured cost", saving: 'its estimated saving', default: 'the default, 2% of a normal session' };
function cantTellReason(what, p, nT, nC) {
  if (p.rare) return `${what}: ${nT} treated, ${nC} control sessions, can't tell: the event was seen in ${p.rare.sessions} session${p.rare.sessions === 1 ? '' : 's'}; at least ${p.rare.needed} are needed`;
  if (p.flat) return `${what}: ${nT} treated, ${nC} control sessions, can't tell: the sample has no spread, so it cannot show how large a difference it could miss`;
  const need = p.needed_treated != null ? `about ${p.needed_treated} held-out sessions would show it` : 'no reachable number of sessions would show it';
  return `${what}: ${nT} treated, ${nC} control sessions, can't tell: the smallest difference this sample can show is ${unitsText(p.mde)} units per session, the size that matters is ${unitsText(p.size)} (${SIZE_WORDS[p.size_source] || p.size_source}); ${need}${p.note ? `; ${p.note}` : ''}`;
}

const sum = (a) => a.reduce((s, x) => s + x, 0);
const meanOf = (a) => sum(a) / a.length;
const varOf = (a) => { if (a.length < 2) return null; const m = meanOf(a); return sum(a.map((x) => (x - m) ** 2)) / (a.length - 1); };

// Both arms should lose about the same share of their sessions. A feature changes how large the context grows, so it can change when a
// session compacts, and a session that began before its assignment counts only after a compaction: the sessions kept can then differ
// between the arms by an outcome of the arm. The two shares are compared with a two-proportion z test; a gap beyond chance (TRIAL_LOSS_Z)
// makes the trial say "can't tell". assigned: sessions put in each arm, kept or left out.
export const TRIAL_LOSS_Z = 1.96;
export function leftOutBalance(left, assigned) {
  const nT = assigned.treated; const nC = assigned.control;
  if (!(nT > 0) || !(nC > 0)) return { share: { treated: null, control: null }, assigned, skewed: false };
  const pT = left.treated / nT; const pC = left.control / nC; const p = (left.treated + left.control) / (nT + nC);
  const se = Math.sqrt(p * (1 - p) * (1 / nT + 1 / nC));
  const z = se > 0 ? (pT - pC) / se : 0;
  return { share: { treated: pT, control: pC }, assigned, z, skewed: Math.abs(z) >= TRIAL_LOSS_Z };
}
const leftOutShares = (l) => (l.share.treated == null ? '-' : `treated ${Math.round(100 * l.share.treated)}% (${l.treated} of ${l.assigned.treated}), control ${Math.round(100 * l.share.control)}% (${l.control} of ${l.assigned.control})`);

// A session's figures from the moment `from` on (see TRIAL_SLACK_MS). Sessions the scan kept no timeline for are whole-session only.
function viewFrom(s, from) {
  const view = { ...s, from, mainUnits: 0, subUnits: 0, mainCalls: 0, subCalls: 0, start: Infinity };
  for (const [ts, u, sub] of s.tl) {
    if (ts < from) continue;
    if (ts < view.start) view.start = ts;
    if (sub) { view.subUnits += u; view.subCalls++; } else { view.mainUnits += u; view.mainCalls++; }
  }
  const n = (a) => (a || []).filter((t) => t >= from).length;
  view.corrections = n(s.ev?.corr); view.partials = n(s.ev?.partial); view.denies = n(s.ev?.deny);
  view.outcomes = {};
  for (const k of Object.keys(s.outcomes || {})) view.outcomes[k] = { count: 0, units: 0 };
  for (const [ts, k, dc, du] of s.ev?.out || []) { if (ts < from) continue; const o = view.outcomes[k] || (view.outcomes[k] = { count: 0, units: 0 }); o.count += dc || 0; o.units += du || 0; }
  return view;
}

// -> { view } with the session as the trial counts it, or { reason } (a LEFT_OUT key) when it never reaches a counting moment.
export function trialView(s, at) {
  if (!s || !Number.isFinite(s.start)) return { reason: 'no-transcript' };
  if (!Number.isFinite(at)) return { reason: 'running-at-assignment' };
  // `first` is the session's first call ever; `start` is only the first inside the ledger window (a hand-built session has no `first`)
  const fresh = (Number.isFinite(s.first) ? s.first : s.start) >= at - TRIAL_SLACK_MS;
  let from = null;
  if (fresh) from = at;
  else {
    from = (s.compacts || []).filter((c) => c >= at - TRIAL_SLACK_MS).sort((a, b) => a - b)[0] ?? null;
    if (from == null) return { reason: 'running-at-assignment' };
  }
  if (!s.tl) return fresh ? { view: { ...s, from: s.start } } : { reason: 'no-transcript' }; // hand-built or pre-timeline session: all of it is after a fresh start
  const view = viewFrom(s, from);
  if (!Number.isFinite(view.start)) return { reason: 'nothing-after' };
  return { view };
}

// groups: Map project -> { t: [values], c: [values] }. Difference is treated - control. fallback: { t, c } arm variances for arms of one session.
export function ebPool(groups, fallback = { t: 0, c: 0 }) {
  const ps = [];
  for (const [project, g] of groups) {
    if (!g.t.length || !g.c.length) continue;
    // an arm with zero or undefined variance (one session, or identical values) takes the pooled variance instead: a 0 would give
    // that project a weight near 1e12 and let it set the pooled estimate alone
    const vt = Math.max(varOf(g.t) ?? fallback.t, fallback.t); const vc = Math.max(varOf(g.c) ?? fallback.c, fallback.c);
    ps.push({ project, nt: g.t.length, nc: g.c.length, d: meanOf(g.t) - meanOf(g.c), v: vt / g.t.length + vc / g.c.length + 1e-12 });
  }
  if (!ps.length) return null;
  const w = ps.map((p) => 1 / p.v); const sw = sum(w);
  const fe = sum(ps.map((p, i) => w[i] * p.d)) / sw;
  const Q = sum(ps.map((p, i) => w[i] * (p.d - fe) ** 2));
  const k = ps.length; const c = sw - sum(w.map((x) => x * x)) / sw;
  const tau2 = k > 1 && c > 0 ? Math.max(0, (Q - (k - 1)) / c) : 0;
  const w2 = ps.map((p) => 1 / (p.v + tau2)); const mu = sum(ps.map((p, i) => w2[i] * p.d)) / sum(w2);
  return { mu, tau2, projects: ps.map((p) => ({ project: p.project, nt: p.nt, nc: p.nc, diff: p.d, shrunk: tau2 > 0 ? mu + (tau2 / (tau2 + p.v)) * (p.d - mu) : mu })) };
}

// sessions: [{ project, arm: 't'|'c', v }] -> pooled difference with a 90% interval from a session-cluster bootstrap (sessions
// resampled with replacement inside each project and arm), seeded.
export function holdoutDifference(sessions, { seed = 11, reps = 400 } = {}) {
  const groups = new Map();
  for (const s of sessions) { const g = groups.get(s.project) || { t: [], c: [] }; groups.set(s.project, g); g[s.arm].push(s.v); }
  const all = { t: sessions.filter((s) => s.arm === 't').map((s) => s.v), c: sessions.filter((s) => s.arm === 'c').map((s) => s.v) };
  // an arm whose variance over all sessions is 0 (a counter that is always 0 or one fixed value) takes the variance of both arms
  // pooled, so no project weighs 1/1e-12
  const pooledV = varOf([...all.t, ...all.c]) ?? 0;
  const fallback = { t: varOf(all.t) || pooledV, c: varOf(all.c) || pooledV };
  const point = ebPool(groups, fallback);
  const mean = (a) => (a.length ? meanOf(a) : null);
  const base = { treated_mean: mean(all.t), control_mean: mean(all.c) };
  if (!point) return { ...base, diff: null, lo: null, hi: null, projects: [] };
  const rnd = mulberry32(seed); const D = [];
  const pick = (a) => { const o = new Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[Math.floor(rnd() * a.length)]; return o; };
  for (let b = 0; b < reps; b++) {
    const gg = new Map();
    for (const [p, g] of groups) gg.set(p, { t: pick(g.t), c: pick(g.c) });
    const e = ebPool(gg, fallback); if (e) D.push(e.mu);
  }
  D.sort((x, y) => x - y);
  return { ...base, diff: point.mu, lo: D.length > 1 ? quantile(D, 0.05) : null, hi: D.length > 1 ? quantile(D, 0.95) : null, tau2: point.tau2, projects: point.projects };
}

// rows: holdout telemetry rows in the window, schema v:2 ({ v:2, session_id, feature, arm: 'holdout'|'control', base, mode, _t }): one row
// per eligible session per feature. Treated = arm holdout, control = arm control. Each contrast (base -> mode, e.g. block->warn and
// warn->off) is estimated on its own and never pooled with another. A feature's status comes from the pair with the most sessions;
// every pair is listed in `pairs` with its own n and interval. Returns one estimate per feature that has rows.
// reviews: Map session id -> number of reviewVerdicts rows in the session (the denominator of the review_fix rate). costOf(id): the feature's own
// cost as % of total usage (netted from an outcome saving; the usage difference is already net of it).
export function holdoutEstimates({ scan, rows, registry = REGISTRY, total = 0, minTreated = HOLDOUT_MIN, reviews = new Map(), costOf = () => 0, sizeOf = () => null }) {
  const byFeature = new Map(); // feature -> Map(pair -> { base, mode, first, treated: Set, control: Set })
  const controls = new Map(); // feature -> Map(base -> { pair, first, ids: Set }): a control session ran the feature unchanged, whatever contrast the others were in
  const seen = new Set();
  const voidControl = new Map(); // feature -> Set of control sessions whose rows predate the hook fix
  for (const r of rows || []) {
    if (r.v !== 2 || !r.feature || !r.session_id || (r.arm !== 'holdout' && r.arm !== 'control')) continue;
    const k = `${r.feature}\u0000${r.session_id}`; if (seen.has(k)) continue; seen.add(k);
    const stale = HOLDOUT_ROW_REV_MIN[r.feature] != null && !(Number(r.rev) >= HOLDOUT_ROW_REV_MIN[r.feature]);
    if (stale && r.arm === 'control') { (voidControl.get(r.feature) || voidControl.set(r.feature, new Set()).get(r.feature)).add(r.session_id); continue; }
    if (r.arm === 'control') {
      const cm = controls.get(r.feature) || new Map(); controls.set(r.feature, cm);
      const bk = String(r.base ?? '?');
      const c = cm.get(bk) || { pair: `${r.base ?? '?'}->${r.mode ?? '?'}`, base: r.base ?? null, mode: r.mode ?? null, first: Infinity, ids: new Set(), at: new Map() }; cm.set(bk, c);
      c.first = Math.min(c.first, r._t); c.ids.add(r.session_id); c.at.set(r.session_id, r._t);
      continue;
    }
    const pair = `${r.base ?? '?'}->${r.mode ?? '?'}`;
    const pairs = byFeature.get(r.feature) || new Map(); byFeature.set(r.feature, pairs);
    const g = pairs.get(pair) || { pair, base: r.base ?? null, mode: r.mode ?? null, first: Infinity, treated: new Set(), control: new Set(), at: new Map(), voided: { treated: new Set(), control: new Set() } }; pairs.set(pair, g);
    g.first = Math.min(g.first, r._t);
    if (stale) { g.voided.treated.add(r.session_id); continue; }
    g.treated.add(r.session_id); g.at.set(r.session_id, r._t);
  }
  // A control session is compared with every treated pair of its feature that has the same base value (block->warn and warn->off are
  // separate contrasts with separate bases, so a control never crosses into the other step). Sets: no session twice inside one pair.
  // A control base with no treated pair keeps a pair of its own, so a feature with controls only still shows up.
  for (const [feature, cm] of controls) {
    const pairs = byFeature.get(feature) || new Map(); byFeature.set(feature, pairs);
    for (const [bk, c] of cm) {
      const targets = [...pairs.values()].filter((g) => String(g.base ?? '?') === bk && (g.treated.size > 0 || g.voided.treated.size > 0));
      if (!targets.length) {
        const g = pairs.get(c.pair) || { pair: c.pair, base: c.base, mode: c.mode, first: Infinity, treated: new Set(), control: new Set(), at: new Map(), voided: { treated: new Set(), control: new Set() } }; pairs.set(c.pair, g);
        g.first = Math.min(g.first, c.first); for (const id of c.ids) { g.control.add(id); g.at.set(id, c.at.get(id)); }
        continue;
      }
      for (const g of targets) for (const id of c.ids) { g.control.add(id); g.at.set(id, c.at.get(id)); }
    }
  }
  // a feature whose only rows predate the hook fix still shows, with its sessions left out
  for (const [feature, ids] of voidControl) {
    const pairs = byFeature.get(feature) || new Map(); byFeature.set(feature, pairs);
    if (!pairs.size) pairs.set('?->?', { pair: '?->?', base: null, mode: null, first: Infinity, treated: new Set(), control: new Set(), at: new Map(), voided: { treated: new Set(), control: new Set() } });
    for (const g of pairs.values()) for (const id of ids) g.voided.control.add(id);
  }
  const out = [];
  for (const [id, pairMap] of byFeature) {
    const reg = registry.find((e) => e.id === id);
    const pairs = [...pairMap.values()].map((g) => pairEstimate({ scan, g, reg, id, total, minTreated, reviews, costPct: costOf(id), sizeOf }))
      .sort((a, b) => (b.treated_n + b.control_n) - (a.treated_n + a.control_n) || a.pair.localeCompare(b.pair));
    out.push({ ...pairs[0], pairs });
  }
  return out.sort((a, b) => a.feature.localeCompare(b.feature));
}

// The outcome comparison of an entry whose registry holdout names a counter. Treated = the feature weakened, so the counter is higher
// there when the feature works: diff = treated - control = the feature's saving per session, in units. A count converts at the measured
// mean units per event (all sessions of both arms) when that is above 0, else at the registry unitsPer. review_fix is a rate (FIX
// rounds per review in the session, from reviewVerdicts); sessions with no review are left out and the rate converts at the mean
// number of reviews per session. An arm with zero variance takes the pooled variance (holdoutDifference). Net = saving - the feature cost.
function outcomeEstimate({ treated, control, ids, o, reviews, costPct, total, n }) {
  const counter = o.counter; const rate = counter === 'review_fix';
  const cnt = (s) => (counter === 'corrections' ? s.corrections || 0 : s.outcomes?.[counter]?.count || 0);
  const uni = (s) => (counter === 'corrections' ? 0 : s.outcomes?.[counter]?.units || 0);
  // reviews: a count, or the times of the session's review rows (only those from the starting moment on count)
  const nRev = (s) => { const v = reviews.get(ids.get(s)); return Array.isArray(v) ? v.filter((t) => t >= (s.from ?? -Infinity)).length : v || 0; };
  const inc = (arm) => (rate ? arm.filter((s) => nRev(s) > 0) : arm);
  // One set decides the trial: the sessions of projects that have such sessions in both groups (the only ones the interval can use).
  // For a rate that set is the reviewed sessions of those projects, and every figure below comes from it. A count keeps all its
  // sessions for the estimate; only its event_sessions is counted on the paired set.
  const t0 = inc(treated); const c0 = inc(control);
  const pT = new Set(t0.map((s) => s.proj)); const pC = new Set(c0.map((s) => s.proj));
  const inBoth = (s) => pT.has(s.proj) && pC.has(s.proj);
  const t = rate ? t0.filter(inBoth) : t0; const c = rate ? c0.filter(inBoth) : c0; const both = [...t, ...c];
  const eventSessions = [...t0, ...c0].filter((s) => inBoth(s) && cnt(s) > 0).length;
  const events = sum(both.map(cnt)); const meas = sum(both.map(uni));
  const measured = events > 0 && meas > 0; const unit = measured ? meas / events : o.unitsPer;
  const meanRev = rate && both.length ? meanOf(both.map(nRev)) : 1;
  const val = (s) => (rate ? cnt(s) / nRev(s) : cnt(s));
  const scale = unit * meanRev;
  const d = holdoutDifference([...t.map((s) => ({ project: s.proj, arm: 't', v: val(s) })), ...c.map((s) => ({ project: s.proj, arm: 'c', v: val(s) }))], { seed: 11 + counter.length });
  const sc = (x) => (x == null ? null : x * scale);
  // A rate is a per-reviewed-session figure: scale it by the control sessions that had a review, not by all control sessions.
  const nShare = rate ? c.length : n;
  const share = (x) => (x == null ? null : pct(x * nShare, total));
  const sv = { share_pct: share(sc(d.diff)), lo_pct: share(sc(d.lo)), hi_pct: share(sc(d.hi)) };
  const net = (x) => (x == null ? null : x - costPct);
  return {
    counter, event_sessions: eventSessions, report_only: !!o.placeholder, kind: rate ? 'rate' : 'count', unit_each: unit, unit_source: measured ? 'measured' : 'registry', treated_n: t.length, control_n: c.length,
    treated_mean: d.treated_mean, control_mean: d.control_mean, control_units: sc(d.control_mean), diff: sc(d.diff), lo: sc(d.lo), hi: sc(d.hi),
    saving: sv, cost_pct: costPct, net: { share_pct: net(sv.share_pct), lo_pct: net(sv.lo_pct), hi_pct: net(sv.hi_pct) },
  };
}

function pairEstimate({ scan, g, reg, id, total, minTreated, reviews = new Map(), costPct = 0, sizeOf = () => null }) {
  const OUT = [['usage', (s) => s.mainUnits + s.subUnits], ['corrections', (s) => s.corrections || 0], ['partials', (s) => s.partials || 0], ['denies', (s) => s.denies || 0]];
  {
    // Each session counts from its own moment (trialView); the others are left out and tallied by reason and arm.
    const treated = []; const control = []; const ids = new Map(); const left = {};
    const out = (reason, arm, n = 1) => { const o = left[reason] || (left[reason] = { treated: 0, control: 0 }); o[arm] += n; };
    const take = (sid, arm, list) => { const v = trialView(scan.sessions.get(sid), g.at?.get(sid)); if (v.view) { list.push(v.view); ids.set(v.view, sid); } else out(v.reason, arm); };
    for (const sid of g.treated) take(sid, 'treated', treated);
    for (const sid of g.control) take(sid, 'control', control);
    if (g.voided) { out('rows-before-fix', 'treated', g.voided.treated.size); out('rows-before-fix', 'control', g.voided.control.size); }
    for (const k of Object.keys(left)) if (!left[k].treated && !left[k].control) delete left[k];
    const leftOut = { treated: sum(Object.values(left).map((o) => o.treated)), control: sum(Object.values(left).map((o) => o.control)), reasons: left };
    leftOut.total = leftOut.treated + leftOut.control;
    Object.assign(leftOut, leftOutBalance(leftOut, { treated: treated.length + leftOut.treated, control: control.length + leftOut.control }));
    const missing = left['no-transcript']?.treated || 0;
    const est = {};
    for (const [name, f] of OUT) {
      est[name] = holdoutDifference([...treated.map((s) => ({ project: s.proj, arm: 't', v: f(s) })), ...control.map((s) => ({ project: s.proj, arm: 'c', v: f(s) }))], { seed: 11 + name.length });
    }
    const u = est.usage;
    const n = control.length; const share = (x) => (x == null ? null : pct(x * n, total));
    // The outcome counter of the registry holdout, when it names one. It drives status (its saving net of the feature cost) except for
    // an outcome whose registry unitsPer is a placeholder (dialog_queue_minutes, corrections): there the usage difference keeps driving and the outcome is reported (report_only).
    let oc = null;
    if (reg?.holdout?.outcome) {
      oc = outcomeEstimate({ treated, control, ids, o: reg.holdout.outcome, reviews, costPct, total, n });
    }
    const driven = oc && !oc.report_only && oc.net.lo_pct != null;
    const dn = driven ? oc.net : { lo_pct: share(u.lo), hi_pct: share(u.hi) }; const dd = driven ? oc.diff : u.diff;
    // A driving rate (review_fix) compares only the sessions that had a review: maturity counts those treated sessions.
    // Only projects with sessions in both groups feed the interval, so only their sessions count; each group needs the same minimum.
    const projT = new Set(treated.map((s) => s.proj)); const projC = new Set(control.map((s) => s.proj));
    // A driving rate counts the reviewed sessions of projects with reviewed sessions in both groups (outcomeEstimate); `paired` carries
    // the set that decides, so the reason, the status line, the page and the entry show the numbers the minimum and the interval use.
    const rateSet = driven && oc.kind === 'rate';
    const paired = rateSet ? { treated: oc.treated_n, control: oc.control_n }
      : { treated: treated.filter((s) => projC.has(s.proj)).length, control: control.filter((s) => projT.has(s.proj)).length };
    const nT = paired.treated; const nC = paired.control;
    const enough = nT >= minTreated && nC >= minTreated;
    // can the sample show an effect of the size that matters? (trialPower); the driver's own interval, in units per session
    // the default size is a share of a normal session's usage, also when an outcome counter drives (its own mean is only part of a session)
    const drv = driven ? { lo: oc.lo, hi: oc.hi, controlMean: u.control_mean } : { lo: u.lo, hi: u.hi, controlMean: u.control_mean };
    const power = dd == null ? null : trialPower({ ...drv, diff: dd, nT, minTreated, eventSessions: driven ? oc.event_sessions : null, size: sizeOf(id, control.map((s) => ids.get(s))) });
    const cant = enough && power && !power.powered;
    const skew = enough && leftOut.skewed; // the arms lost different shares of their sessions: the sessions kept are not alike
    const mature = enough && !cant && !skew; // 'mature' = the trial may give a verdict; a trial that cannot tell is not done
    let status = 'unproven'; let reason;
    if (dd == null) reason = `holdout: ${nT} of ${minTreated} treated sessions, ${nC} control, no project has both arms`;
    else if (!enough) reason = `holdout: ${nT} held-out and ${nC} normal sessions, ${minTreated} of each needed`;
    else if (skew) { status = CANT_TELL; reason = `${driven ? `holdout ${oc.counter}` : 'holdout usage'}: ${nT} treated, ${nC} control sessions, can't tell: the share of sessions left out differs between the arms by more than chance, so the sessions kept may not be alike`; } else if (cant) { status = CANT_TELL; reason = cantTellReason(driven ? `holdout ${oc.counter}` : 'holdout usage', power, nT, nC); } else {
      const what = driven ? `holdout ${oc.counter} saving net of the feature cost` : 'holdout net saving';
      if (dn.lo_pct > 0) { status = 'proven'; reason = `${what}: 90% lower bound above 0`; } else if (dn.hi_pct < 0) { status = 'negative'; reason = `${what}: 90% upper bound below 0`; } else reason = `${what} interval spans 0`;
    }
    if (leftOut.total) reason = `${reason}; left out ${leftOut.total} (${Object.entries(left).map(([k, o]) => `${o.treated + o.control} ${LEFT_OUT[k]}`).join(', ')}); share left out: ${leftOutShares(leftOut)}`;
    return {
      feature: id, pair: g.pair, base: g.base, mode: g.mode, metric: reg?.saving?.metric || null, benefit_metric: reg?.benefit?.metric || null, first_at: Number.isFinite(g.first) ? new Date(g.first).toISOString() : null,
      treated_n: treated.length, control_n: control.length, paired, treated_missing: missing, left_out: leftOut, needed: minTreated, enough_sessions: enough, mature, power, status, reason,
      net: driven ? { per_session: oc.diff, share_pct: oc.net.share_pct, lo_pct: oc.net.lo_pct, hi_pct: oc.net.hi_pct, driver: 'outcome' }
        : { per_session: u.diff, share_pct: share(u.diff), lo_pct: share(u.lo), hi_pct: share(u.hi), driver: 'usage' },
      usage: u, ...(oc ? { outcome: oc } : {}),
      outcomes: { corrections: est.corrections, partials: est.partials, denies: est.denies },
      guardrail: { metric: 'operator corrections per session', treated: est.corrections.treated_mean, control: est.corrections.control_mean, report_only: true },
      projects: u.projects,
    };
  }
}

// ---- code_index and lesson_recall outcome readers (0.36.0, L13) ------------------------------------------------
// Scan side: ciCapture keeps one compact entry per tool call in the transcript's extra state (st.ci); mergeCalls turns the states into
// scan.calls = { [sid]: [{ t, k, s, c, f, w, o, l }] } sorted by time (lead and subagents share the session id).
//   k: g = Grep/Glob/search-shaped Bash or PowerShell, r = Read, i = a code-index.mjs call, e = Edit/Write, b = other shell, x = other tool
//   s: 1 = subagent call, c = result chars, f = hashId of the file path (Read, Edit, Write), w = search terms (g, i), o/l = Read offset/limit
// Telemetry side: telemetry/code-index.jsonl rows (action line|rewrite|query|fallback-exec|shadow|recall|index|anchor|sweep) and bash-exit.jsonl.
// Arms: telemetry/holdout.jsonl v2 rows of the feature (arm 'holdout' = feature off = treated, 'control' = feature on).
export const CI_TOKENS_PER_CHAR = 1 / 2.4; // plan 2: discovery tokens = result chars / 2.4
const CI_CAP = 4000; // entries kept per transcript
const CI_STOP = new Set(['code', 'index', 'mjs', 'node', 'search', 'find', 'grep', 'ripgrep', 'select', 'string', 'path', 'recurse', 'the', 'and', 'for', 'with', 'get', 'childitem', 'type', 'glob', 'git', 'sort', 'head', 'tail', 'echo', 'users', 'src']);
const SEARCH_CMD = /(^|[\s;|&(])(grep|egrep|fgrep|rg|find|select-string|ag|ack)(\s|$)|\bgit\s+grep\b|\bls\s+-\w*R|\b(gci|get-childitem|dir)\b[^|]*-recurse/i;
const CI_EDIT = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const ciTerms = (s) => { const out = []; for (const m of String(s || '').toLowerCase().matchAll(/[a-z_]\w{2,}/g)) { if (!CI_STOP.has(m[0]) && !out.includes(m[0])) out.push(m[0]); if (out.length >= 8) break; } return out; };
// The words of a code-index call: what follows `code-index.mjs search`, flags and their values left out (never the script's own path).
const CI_VALUE_FLAGS = /^--(kind|scope|limit|cursor|lang|path|budget|session|since|cwd|root)$/;
function ciIndexQuery(cmd) {
  const m = /code-index\.mjs["']?\s*([\s\S]*)$/.exec(cmd);
  let rest = (m ? m[1] : '').replace(/^search\b/, '');
  const toks = rest.match(/"[^"]*"|'[^']*'|\S+/g) || []; const keep = [];
  for (let i = 0; i < toks.length; i++) {
    if (CI_VALUE_FLAGS.test(toks[i])) { i++; continue; }
    if (/^--/.test(toks[i])) continue;
    keep.push(toks[i]);
  }
  return keep.join(' ');
}
const ciHash = (p) => { try { return typeof p === 'string' && p ? hashId(p) : null; } catch { return null; } };
const ciLen = (c) => (typeof c === 'string' ? c.length : Array.isArray(c) ? c.reduce((n, x) => n + (typeof x === 'string' ? x.length : String(x?.text || '').length), 0) : 0);

export function ciCapture(rec, st) {
  if (!rec || typeof rec !== 'object') return;
  const content = rec.message?.content;
  if (!Array.isArray(content)) return;
  st.ci ||= []; st.ciIdx ||= {};
  if (rec.type === 'user') {
    for (const p of content) {
      if (!p || p.type !== 'tool_result' || !p.tool_use_id) continue;
      const i = st.ciIdx[p.tool_use_id];
      if (i == null) continue;
      st.ci[i].c = ciLen(p.content); delete st.ci[i].i; delete st.ciIdx[p.tool_use_id];
    }
    return;
  }
  if (rec.type !== 'assistant') return;
  const t = Date.parse(rec.timestamp || '') || 0;
  for (const p of content) {
    if (!p || p.type !== 'tool_use' || !p.id || p.id in st.ciIdx || st.ci.length >= CI_CAP) continue;
    const inp = p.input || {}; const e = { t, k: 'x', s: st.sub ? 1 : 0, c: null, i: p.id };
    if (p.name === 'Grep' || p.name === 'Glob') { e.k = 'g'; e.w = ciTerms(inp.pattern); }
    else if (p.name === 'Read') { e.k = 'r'; e.f = ciHash(inp.file_path); if (inp.offset != null) e.o = Number(inp.offset); if (inp.limit != null) e.l = Number(inp.limit); }
    else if (CI_EDIT.has(p.name)) { e.k = 'e'; e.f = ciHash(inp.file_path || inp.notebook_path); }
    else if (p.name === 'Bash' || p.name === 'PowerShell') {
      const cmd = String(inp.command || '');
      if (/code-index\.mjs/.test(cmd)) { e.k = 'i'; e.w = ciTerms(ciIndexQuery(cmd)); } else if (SEARCH_CMD.test(cmd)) { e.k = 'g'; e.w = ciTerms(cmd); } else e.k = 'b';
    }
    st.ciIdx[p.id] = st.ci.length; st.ci.push(e);
  }
}

export function mergeCalls(states, { since = -Infinity, until = Infinity } = {}) {
  const out = {}; const seen = new Set();
  for (const s of states) {
    for (const e of s.ci || []) {
      if (e.t < since || e.t > until) continue;
      const key = `${s.sid}|${e.t}|${e.k}|${e.f || ''}|${e.c}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const { i, ...rest } = e; void i; if (s.agent) rest.a = s.agent;
      (out[s.sid] ||= []).push(rest);
    }
  }
  for (const a of Object.values(out)) a.sort((x, y) => x.t - y.t);
  return out;
}

export const CI_BUCKETS = [['small', 500], ['medium', 5000], ['large', Infinity]]; // repo size in indexed files
const ciBucket = (n) => (Number.isFinite(n) ? CI_BUCKETS.find(([, max]) => n < max)[0] : 'unknown');
const CI_FALLBACK_CALLS = 5; const CI_WIDEN_CALLS = 3; const CI_REWORK_CALLS = 20; const CI_MATCH_MS = 10000;

// Arm of each session of a feature: the first v2 holdout row of the session decides ('holdout' -> 't', 'control' -> 'c').
function ciArms(scan, rows, feature) {
  const arms = new Map();
  for (const r of rows || []) {
    if (r.feature !== feature || !r.session_id || arms.has(r.session_id)) continue;
    if (r.arm !== 'holdout' && r.arm !== 'control') continue;
    const s = scan.sessions?.get(r.session_id);
    if (s && Number.isFinite(s.start)) arms.set(r.session_id, { arm: r.arm === 'holdout' ? 't' : 'c', proj: s.proj });
  }
  return arms;
}
const ciSummary = (d) => ({ treated_mean: d.treated_mean, control_mean: d.control_mean, diff: d.diff, lo: d.lo, hi: d.hi });
const ciCompare = (sessions, seed) => ciSummary(holdoutDifference(sessions, { seed }));
// A positive difference (treated minus control) is a saving of the feature: the held-out arm runs without it.
const CI_USES_SHARED_RULES = false; // set to true when ciArms goes through trialView and leftOutBalance
function ciVerdict(d, nT, nC, minTreated, what) {
  if (d.diff == null) return { status: 'unproven', mature: false, reason: `${what}: ${nT} of ${minTreated} treated sessions, ${nC} control, no project has both arms` };
  if (nT < minTreated || nC < minTreated) return { status: 'unproven', mature: false, reason: `${what}: ${nT} held-out and ${nC} normal sessions, ${minTreated} of each needed` };
  // These readers do not yet use the shared trial rules (a session counts from its assignment, sessions left out are tallied and balanced
  // between the arms), so their sample is not comparable with the others: until they do, the trial cannot tell.
  if (!CI_USES_SHARED_RULES) return { status: CANT_TELL, mature: false, reason: `${what}: ${nT} treated, ${nC} control sessions, can't tell: this trial does not yet count sessions from their assignment or check the sessions left out` };
  // the readers compare a measure with no cost or saving of its own in the ledger: the default size (2% of the normal arm's mean) applies
  const power = trialPower({ diff: d.diff, lo: d.lo, hi: d.hi, controlMean: d.control_mean, nT, minTreated });
  if (!power.powered) return { status: CANT_TELL, mature: false, power, reason: cantTellReason(what, power, nT, nC) };
  const mature = true;
  if (d.lo > 0) return { status: 'proven', mature, reason: `${what}: 90% lower bound above 0` };
  if (d.hi < 0) return { status: 'negative', mature, reason: `${what}: 90% upper bound below 0` };
  return { status: 'unproven', mature, reason: `${what} interval spans 0` };
}
// the index of the call of one of `kinds` nearest in time to t, inside the match tolerance; -1 when none
function ciNearest(calls, t, kinds) {
  let best = -1; let bd = CI_MATCH_MS + 1;
  for (let i = 0; i < calls.length; i++) { const d = Math.abs(calls[i].t - t); if (kinds.includes(calls[i].k) && d < bd) { bd = d; best = i; } }
  return best;
}
const ciCallsAfter = (calls, from, n) => calls.slice(from + 1, from + 1 + n);
const ciRate = (events, opportunities) => ({ events, opportunities, rate: opportunities ? events / opportunities : null });

// Guard rates: activity of the feature's safeguards, never a benefit.
export function codeIndexGuards({ scan, rows }) {
  const calls = scan?.calls || {}; const sess = (r) => r.session || r.session_id || '';
  const act = (a) => (rows || []).filter((r) => r.action === a);
  let fb = 0; let fbOpp = 0;
  for (const r of act('query')) {
    if (r.outcome === 'off' || r.outcome === 'error' || !(r.empty || r.ambiguous)) continue;
    fbOpp++;
    const cs = calls[sess(r)] || []; const i = ciNearest(cs, r._t, ['i', 'g']);
    if (i < 0) continue;
    const w = cs[i].w || [];
    if (ciCallsAfter(cs, i, CI_FALLBACK_CALLS).some((c) => c.k === 'g' && (c.w || []).some((x) => w.includes(x)))) fb++;
  }
  let wd = 0; let wdOpp = 0;
  for (const r of act('rewrite')) {
    if (r.kind !== 'read-narrow' || r.outcome !== 'rewritten') continue;
    wdOpp++;
    const cs = calls[sess(r)] || []; const i = ciNearest(cs, r._t, ['r']);
    if (i < 0 || !cs[i].f) continue;
    if (ciCallsAfter(cs, i, CI_WIDEN_CALLS).some((c) => c.k === 'r' && c.f === cs[i].f && (c.l == null || c.l > (cs[i].l ?? 0)))) wd++;
  }
  const shadow = act('shadow'); const mism = shadow.filter((r) => r.result === 'mismatch' || r.outcome === 'mismatch');
  const rew = act('rewrite'); const reasons = {};
  for (const r of rew) if (typeof r.outcome === 'string' && r.outcome.startsWith('pass:')) { const k = r.outcome.slice(5); reasons[k] = (reasons[k] || 0) + 1; }
  return {
    activity_only: true,
    fallback: ciRate(fb, fbOpp), widen: ciRate(wd, wdOpp),
    shadow: { ...ciRate(mism.length, shadow.length), missing: mism.reduce((n, r) => n + (Number(r.missing) || 0), 0) },
    pass_through: { rows: Object.values(reasons).reduce((a, b) => a + b, 0), of_rewrites: rew.length, reasons },
  };
}

// code_index: discovery tokens per session, held-out (treated) against control.
export function codeIndexReader({ scan, telemetry, minTreated = HOLDOUT_MIN }) {
  const calls = scan?.calls || {}; const rows = telemetry?.codeIndex || [];
  const arms = ciArms(scan, telemetry?.holdout, 'code_index');
  const injected = new Map();
  for (const i of scan?.injections || []) if (i.feature === 'code_index') injected.set(i.sid, (injected.get(i.sid) || 0) + i.chars);
  const files = new Map(); // project -> most indexed files any index row reports
  for (const r of rows) if (r.action === 'index' && Number.isFinite(Number(r.files))) { const p = scan?.sessions?.get(r.session || r.session_id)?.proj; if (p) files.set(p, Math.max(files.get(p) || 0, Number(r.files))); }
  const per = [];
  for (const [sid, a] of arms) {
    const cs = calls[sid] || []; const disc = cs.filter((c) => c.k === 'g' || c.k === 'r' || c.k === 'i');
    const tokens = (disc.reduce((n, c) => n + (c.c || 0), 0) + (injected.get(sid) || 0)) * CI_TOKENS_PER_CHAR;
    const firstEdit = cs.findIndex((c) => c.k === 'e');
    per.push({ project: a.proj, arm: a.arm, bucket: ciBucket(files.get(a.proj)), tokens, calls: disc.length, before: firstEdit < 0 ? null : firstEdit });
  }
  const cmp = (sel, seed, set = per) => ciCompare(set.filter((s) => sel(s) != null).map((s) => ({ project: s.project, arm: s.arm, v: sel(s) })), seed);
  const nT = per.filter((s) => s.arm === 't').length; const nC = per.length - nT;
  const main = cmp((s) => s.tokens, 21);
  const by_bucket = {};
  for (const [b] of [...CI_BUCKETS, ['unknown']]) {
    const set = per.filter((s) => s.bucket === b); if (!set.length) continue;
    by_bucket[b] = { treated_n: set.filter((s) => s.arm === 't').length, control_n: set.filter((s) => s.arm === 'c').length, discovery_tokens: cmp((s) => s.tokens, 22, set) };
  }
  const v = ciVerdict(main, nT, nC, minTreated, 'holdout discovery tokens');
  return {
    feature: 'code_index', metric: 'discovery tokens per session (result chars / 2.4, plus the feature\'s own injected chars)', ...v,
    treated_n: nT, control_n: nC, needed: minTreated, discovery_tokens: main, by_bucket,
    secondary: { discovery_calls: cmp((s) => s.calls, 23), calls_before_first_edit: cmp((s) => s.before, 24) },
    guards: codeIndexGuards({ scan, rows }),
    use: codeIndexUse({ calls, rows }),
  };
}

// lesson_recall: per (session, file) with an anchored lesson that was edited, rework = Edit/Write calls on the file after the first plus
// failing bash-exit runs within the next 20 calls of any edit of it; priced per call (scan.meanMainCall, scan.meanSubCall); arms compared per session.
export function lessonRecallReader({ scan, telemetry, minTreated = HOLDOUT_MIN }) {
  const calls = scan?.calls || {}; const rows = telemetry?.codeIndex || [];
  const anchored = new Set();
  for (const r of rows) if (r.action === 'recall' && typeof r.path === 'string' && (Array.isArray(r.lessons) ? r.lessons.length : Number(r.lessons)) > 0) anchored.add(r.path);
  const fails = new Map();
  for (const r of telemetry?.bashExit || []) if (r.failed && r.runner && r.session_id) (fails.get(r.session_id) || fails.set(r.session_id, []).get(r.session_id)).push(r._t);
  const arms = ciArms(scan, telemetry?.holdout, 'lesson_recall');
  const mainU = scan?.meanMainCall || 0; const subU = scan?.meanSubCall || 0;
  const per = []; let pairs = 0; let extraEdits = 0; let failing = 0;
  if (anchored.size) for (const [sid, a] of arms) {
    const cs = calls[sid] || []; const byFile = new Map();
    cs.forEach((c, i) => { if (c.k === 'e' && c.f && anchored.has(c.f)) (byFile.get(c.f) || byFile.set(c.f, []).get(c.f)).push(i); });
    if (!byFile.size) continue;
    const failIdx = (fails.get(sid) || []).map((t) => { let n = 0; while (n < cs.length && cs[n].t <= t) n++; return n - 1; }).filter((j) => j >= 0);
    let units = 0;
    for (const idx of byFile.values()) {
      pairs++;
      const extra = idx.length - 1; const f = failIdx.filter((j) => idx.some((i) => j > i && j <= i + CI_REWORK_CALLS)).length;
      extraEdits += extra; failing += f;
      const price = idx.every((i) => cs[i].s) ? subU : mainU;
      units += (extra + f) * price;
    }
    per.push({ project: a.proj, arm: a.arm, units });
  }
  const nT = per.filter((s) => s.arm === 't').length; const nC = per.length - nT;
  const main = ciCompare(per.map((s) => ({ project: s.project, arm: s.arm, v: s.units })), 31);
  return {
    feature: 'lesson_recall', metric: 'rework units on files with anchored lessons (later edits plus failing runs in the next 20 calls)', ...ciVerdict(main, nT, nC, minTreated, 'holdout rework units'),
    treated_n: nT, control_n: nC, needed: minTreated, anchored_files: anchored.size, session_files: pairs, extra_edits: extraEdits, failing_runs: failing, rework_units: main,
  };
}

// ---- the ledger ------------------------------------------------------------------------------------------------

const pct = (u, total) => (total > 0 ? (100 * u) / total : 0);

// The allowance_overrun counter: the last allowance.jsonl row of each (session, worker) says where the worker ended. Overrun = final_pct
// above 100 (final_pct is the percent of the worker's own allowance, allowance_pct is that allowance's size). Reported beside plan_allowance; the option cannot be held out (off also stops these rows).
export function allowanceOverrun(rows) {
  const last = new Map();
  for (const r of Array.isArray(rows) ? rows : []) if (Number.isFinite(r.final_pct)) last.set(`${r.session_id}\u0000${r.agent_id}`, r);
  const all = [...last.values()]; const over = all.filter((r) => r.final_pct > 100);
  return { counter: 'allowance_overrun', workers: all.length, overruns: over.length, overrun_rate: all.length ? over.length / all.length : null,
    notice_80: all.filter((r) => r.notice_80).length, notice_100: all.filter((r) => r.notice_100).length };
}

// Rows of benefit.source.file (via BENEFIT_SOURCE_KEYS) that pass BENEFIT_FILTERS[source.where]; a missing file or filter yields [].
export function benefitRows(source, telemetry) {
  const rows = telemetry?.[BENEFIT_SOURCE_KEYS[source.file]];
  const f = BENEFIT_FILTERS[source.where];
  return Array.isArray(rows) && typeof f === 'function' ? rows.filter((r) => { try { return f(r); } catch { return false; } }) : [];
}

// windowKind: 'default' (the 28 days ending now, no flags) or 'custom' (--since or --until). projectPrefix: '' = every project.
// A ledger built while files could not be read says so: totals.incomplete and totals.unread_files (a count), plus the one-line note. A complete ledger carries neither (ledgers stored before 0.36.22 never had them and still load).
export function incompleteMark(unread) {
  const n = Array.isArray(unread) ? unread.length : 0;
  return n ? { incomplete: true, unread_files: n, unread_note: unreadNote(unread) } : {};
}
export function buildLedger({ scan, telemetry, since, until, registry = REGISTRY, history = {}, projectPrefix = '', windowKind = 'default', unread = [] }) {
  const total = scan.totalUnits;
  const projOf = (sid) => scan.sessions.get(sid)?.proj || '(unmapped)';
  const tag = (rows) => rows.map((r) => ({ ...r, project: r.project || projOf(r.session_id) }));
  const denials = tag(telemetry.denials);
  // deny cost: a transcript deny row joined to a telemetry deny (same session, within 15 s) gives the median next-call units
  const byGuard = new Map(); const allNext = [];
  const bySid = new Map();
  for (const r of denials) if (r.outcome === 'deny') { if (!bySid.has(r.session_id)) bySid.set(r.session_id, []); bySid.get(r.session_id).push(r); }
  for (const d of scan.denyRows) {
    if (d.nextU == null) continue;
    const c = (bySid.get(d.sid) || []).filter((r) => Math.abs(r._t - d.ts) < 15000).sort((a, b) => Math.abs(a._t - d.ts) - Math.abs(b._t - d.ts))[0];
    if (!c) continue;
    if (!byGuard.has(c.guard)) byGuard.set(c.guard, []);
    byGuard.get(c.guard).push(d.nextU); allNext.push(d.nextU);
  }
  const medAll = median(allNext) ?? 0;
  const cells = new Map(); // feature -> sid -> { cost, saving, project, injCost, denyCost, events }
  const cell = (f, sid, project) => { if (!cells.has(f)) cells.set(f, new Map()); const m = cells.get(f); if (!m.has(sid)) m.set(sid, { cost: 0, saving: 0, injCost: 0, denyCost: 0, project }); return m.get(sid); };
  const unattributed = { units: 0, n: 0 };
  for (const i of scan.injections) {
    if (i.feature === '(unattributed)') { unattributed.units += i.units; unattributed.n++; continue; }
    const c = cell(i.feature, i.sid, i.proj); c.cost += i.units; c.injCost += i.units;
  }
  const counts = new Map(); // feature -> { events, denies, activity, benefit }: activity = the feature's own firings; benefit only for a safety feature
  const bump = (f, k, n = 1) => { const c = counts.get(f) || { events: 0, denies: 0, activity: 0, benefit: 0 }; c[k] += n; counts.set(f, c); };
  // Operator decision 2026-12-07: a token feature's own firing (a deny, a handoff notice) is activity, never a benefit.
  const isSafety = (id) => registry.find((e) => e.id === id)?.class === 'safety';
  for (const r of denials) {
    const f = featureOfGuard(r.guard, registry); if (!f) continue;
    if (r.outcome === 'deny') {
      const u = median(byGuard.get(r.guard) || []) ?? medAll;
      const c = cell(f, r.session_id, r.project); c.cost += u; c.denyCost += u; bump(f, 'denies'); bump(f, 'activity'); if (isSafety(f)) bump(f, 'benefit');
    }
  }
  // Context handoffs: one row per worker told to hand off before its context overflowed (kind 'size'; a 'compaction' row is an
  // overflow that already happened and is not a benefit). Counted per session so the report can say how many sessions had one.
  const handoffSessions = new Map(); // feature -> Set of session ids
  for (const e of registry) {
    if (!e.benefit?.context_handoffs) continue;
    const set = handoffSessions.get(e.id) || new Set(); handoffSessions.set(e.id, set);
    for (const r of tag(telemetry.subagentContext || [])) if (r.kind === 'size') { bump(e.id, 'activity'); if (isSafety(e.id)) bump(e.id, 'benefit'); set.add(r.session_id || '(none)'); }
  }
  const saves = savingEvents({ scan, denials, bashTail: tag(telemetry.bashTail), readDedupe: tag(telemetry.readDedupe) });
  // estimator events measured from data the scan keeps (L2) and from the new telemetry (L3): same row shape and units as savingEvents()
  saves.push(...savingEventsExtraA({ scan, telemetry }), ...savingEventsExtraB({ scan, telemetry }));
  for (const s of saves) { const c = cell(s.feature, s.sid || '(none)', s.project); c.saving += s.saving; bump(s.feature, 'events'); }

  const reviews = new Map(); // session id -> reviewer results in the session (denominator of the review_fix rate)
  // API reviews (source api-review) never reach the transcript FIX counter, so they stay out of the denominator.
  for (const r of telemetry.reviewVerdicts || []) if (r.session_id && r.source !== 'api-review') (reviews.get(r.session_id) || reviews.set(r.session_id, []).get(r.session_id)).push(Number.isFinite(r._t) ? r._t : Infinity);
  const costOf = (id) => pct([...(cells.get(id)?.values() || [])].reduce((s, r) => s + r.cost, 0), total);
  // what the ledger knows of a feature's size per session, over the given (control) sessions: the larger of its measured cost and its estimated saving
  const sizeOf = (id, sids) => {
    const m = cells.get(id); const ids = (sids || []).filter(Boolean);
    if (!m || !ids.length) return null;
    let c = 0; let s = 0;
    for (const sid of ids) { const r = m.get(sid); if (r) { c += r.cost; s += r.saving; } }
    c /= ids.length; s /= ids.length;
    return Math.max(c, s) > 0 ? { value: Math.max(c, s), source: s > c ? 'saving' : 'cost' } : null;
  };
  const hold = holdoutEstimates({ scan, rows: telemetry.holdout, registry, total, reviews, costOf, sizeOf });
  const holdOf = new Map(hold.map((h) => [h.feature, h]));
  // L13: the code_index and lesson_recall outcome readers (a missing scan.calls or telemetry reads as no data: unproven)
  const readers = new Map();
  if (registry.some((e) => e.id === 'code_index')) readers.set('code_index', codeIndexReader({ scan, telemetry }));
  if (registry.some((e) => e.id === 'lesson_recall')) readers.set('lesson_recall', lessonRecallReader({ scan, telemetry }));
  const features = registry.map((e) => {
    const m = cells.get(e.id) || new Map();
    const rows = [...m.values()];
    const cnt = counts.get(e.id) || { events: 0, denies: 0, activity: 0, benefit: 0 };
    const costU = rows.reduce((s, r) => s + r.cost, 0);
    const hasEst = e.saving && e.saving.method === 'estimator';
    const bs = hasEst ? bootstrap(rows.map((r) => ({ saving: r.saving, cost: r.cost })), { seed: 7 }) : null;
    // A benefit with a source counts the rows of that telemetry file that pass the named filter; that count replaces the count of the
    // feature's own firings (a deny, a handoff notice). source_rows is the filtered row count, set only for such entries.
    const srcRows = e.benefit?.source ? benefitRows(e.benefit.source, telemetry) : null;
    // grants.jsonl keeps a bounded span: when it covers less of the window than the window is long, the count is scaled to the window and flagged partial_window (the lower bound stays the raw count)
    const cov = srcRows && e.benefit.source.file === 'grants.jsonl' ? telemetry.resourceGrantsCoverage?.coverage_days : undefined;
    const winDays = (until - since) / DAY_MS; const partial = Number.isFinite(cov) && cov > 0 && cov < winDays - 0.5;
    const bCount = srcRows ? (partial ? Math.round(srcRows.length * winDays / cov) : srcRows.length) : cnt.activity; const bLow = srcRows ? srcRows.length : cnt.benefit;
    const benefit = e.benefit ? { metric: e.benefit.metric, count: bCount, lower: e.class === 'safety' ? poissonLower(bLow) : 0, ...(e.class === 'safety' ? {} : { activity: true }),
      ...(srcRows ? { source_rows: srcRows.length, source: e.benefit.source.file, filter: e.benefit.source.where } : {}),
      ...(Number.isFinite(cov) ? { coverage_days: Math.round(cov * 100) / 100, ...(partial ? { partial_window: true, window_days: Math.round(winDays * 100) / 100 } : {}) } : {}),
      ...(e.benefit.context_handoffs ? { handoff_sessions: handoffSessions.get(e.id)?.size || 0 } : {}) } : null;
    const net = bs?.net || null;
    let verdict = classifyStatus({ saving: e.saving, benefit, net, events: cnt.events });
    const ho = holdOf.get(e.id);
    // 30 or more held-out sessions: the holdout estimate supersedes the estimator. Fewer: status is untouched, the counts show.
    // A trial that cannot tell (CANT_TELL) is not done and wins or loses nothing: the estimator's verdict stands, and with none of its own the feature reads 'cant-tell'.
    if (ho?.mature) verdict = { status: ho.status, reason: ho.reason };
    else if (ho && verdict.status === 'unproven') verdict = { status: ho.status === CANT_TELL ? CANT_TELL : 'unproven', reason: ho.reason };
    const rd = readers.get(e.id);
    if (rd?.mature) verdict = { status: rd.status, reason: rd.reason };
    else if (rd?.status === CANT_TELL && verdict.status === 'unproven') verdict = { status: CANT_TELL, reason: rd.reason };
    const prior = history[e.id] || [];
    const dep = deprecationVerdict([...prior, verdict.status], { infrastructure: !!e.infrastructure });
    const entry = {
      id: e.id, class: e.class, infrastructure: !!e.infrastructure, cost_kind: e.cost, ...(e.proposed ? { proposed: e.proposed } : {}),
      cost: { share_pct: pct(costU, total), inject_pct: pct(rows.reduce((s, r) => s + r.injCost, 0), total), deny_pct: pct(rows.reduce((s, r) => s + r.denyCost, 0), total), denies: cnt.denies },
      saving: e.saving ? { metric: e.saving.metric, method: e.saving.method, events: cnt.events, share_pct: hasEst ? pct(bs.point.saving, total) : null,
        lo_pct: bs?.saving ? pct(bs.saving.lo, total) : null, hi_pct: bs?.saving ? pct(bs.saving.hi, total) : null } : null,
      benefit: benefit ? { ...benefit } : null,
      net: hasEst ? { share_pct: pct(bs.point.net, total), lo_pct: net ? pct(net.lo, total) : null, hi_pct: net ? pct(net.hi, total) : null } : null,
      status: verdict.status, status_reason: verdict.reason, history: [...prior, verdict.status], deprecation: dep,
    };
    if (rd) entry.outcome_reader = rd;
    // a trial that cannot tell but sees a difference clearly outside chance (trialPower): shown in the status line and on the page; marks nothing
    const look = (ho?.status === CANT_TELL && ho.power?.note) || (rd?.status === CANT_TELL && rd.power?.note) || null;
    if (look) entry.needs_look = look;
    if (e.id === 'notice_hold') entry.notice_hold = noticeHoldStats(telemetry);
    if (e.id === 'plan_allowance') entry.allowance = allowanceOverrun(telemetry.allowance);
    if (ho) {
      entry.holdout = ho;
      if (ho.mature) entry.net = { share_pct: ho.net.share_pct, lo_pct: ho.net.lo_pct, hi_pct: ho.net.hi_pct, method: 'holdout' };
    }
    return { entry, rows };
  });
  const projects = new Map();
  for (const { entry, rows } of features) for (const r of rows) {
    const p = projects.get(r.project) || { project: r.project, usage_units: 0, features: {} };
    projects.set(r.project, p);
    p.features[entry.id] = (p.features[entry.id] || 0) + r.cost;
  }
  for (const s of scan.sessions.values()) { const p = projects.get(s.proj) || { project: s.proj, usage_units: 0, features: {} }; projects.set(s.proj, p); p.usage_units += s.mainUnits + s.subUnits; }
  const projectRows = [...projects.values()].map((p) => ({
    project: p.project, usage_share_pct: pct(p.usage_units, total),
    feature_cost_pct_of_project: pct(Object.values(p.features).reduce((a, b) => a + b, 0), p.usage_units),
    features: Object.fromEntries(Object.entries(p.features).map(([k, v]) => [k, pct(v, p.usage_units)])),
  })).sort((a, b) => b.usage_share_pct - a.usage_share_pct);
  const totalCost = features.reduce((s, { rows }) => s + rows.reduce((a, r) => a + r.cost, 0), 0);
  return {
    v: LEDGER_VERSION, generated_at: new Date().toISOString(),
    window: { since: new Date(since).toISOString(), until: new Date(until).toISOString(), days: Math.round((until - since) / 864e5), kind: windowKind },
    projectPrefix: projectPrefix || '',
    totals: { feature_cost_pct: pct(totalCost, total), unattributed_pct: pct(unattributed.units, total), unattributed_injections: unattributed.n, sessions: scan.sessions.size, transcript_files: scan.files, ...incompleteMark([...(scan.unread || []), ...unread]) },
    // beside the features (not netted against plan usage): API review dollars, and high-risk writer spawns with no reviewer (must be 0)
    apiBudget: apiBudgetDollars(telemetry), projectTierGuardrail: projectTierGuardrail(telemetry),
    holdout: hold.length ? { rows: telemetry.holdout.length, features: hold.map((h) => h.feature) } : { rows: telemetry.holdout.length },
    features: features.map((f) => f.entry).sort((a, b) => b.cost.share_pct - a.cost.share_pct), projects: projectRows,
  };
}

// key -> telemetry file for the 0.35.0 estimators and benefit sources. A missing file reads as [].
export const TELEMETRY_FILES = [
  ['coordinatorMessages', 'coordinator-messages.jsonl'], ['prWait', 'pr-wait.jsonl'], ['spawns', 'spawns.jsonl'], ['apiReviews', 'api-reviews.jsonl'],
  ['readCap', 'read-cap.jsonl'], ['reviewVerdicts', 'review-verdicts.jsonl'], ['allowance', 'allowance.jsonl'], ['ladderCheck', 'ladder-check.jsonl'],
  ['selfUpdate', 'self-update.jsonl'], ['artifactWatch', 'artifact-watch.jsonl'], ['checkpoint', 'checkpoint.jsonl'], ['statusChecks', 'status-checks.jsonl'],
  ['codeIndex', 'code-index.jsonl'], ['bashExit', 'bash-exit.jsonl'], ['ossWatch', 'oss-watch.jsonl'], ['noticeHold', 'notice-hold.jsonl'],
];

// The resource queue's grants.jsonl (epoch-ms `ts`, `waitedMs`) read as telemetry rows: `at` ISO, `_t` ms, plus `event: 'queued'` and `wait_ms`
// so the resource_gate benefit filter (BENEFIT_FILTERS.resource_gate_serialized) reads them unchanged. A missing file is [].
// `info`, when given, receives { first_ts, coverage_days }: the oldest grant the queue still keeps and the days of the window it covers
// (the window start or that first grant, whichever is later, to the window end). The log keeps about 40 days (GRANTS_KEEP), more than the window.
export function collectGrants(dir, since, until, info = null) {
  let rows = [];
  try { rows = readGrants(dir, { sinceMs: Infinity }); } catch { return []; }
  if (info) {
    const ts = rows.map((r) => Number(r.ts)).filter(Number.isFinite);
    info.first_ts = ts.length ? Math.min(...ts) : null;
    info.coverage_days = ts.length ? Math.max(0, (until - Math.max(since, info.first_ts)) / DAY_MS) : 0;
  }
  return rows.filter((r) => Number.isFinite(Number(r.ts)) && Number(r.ts) >= since && Number(r.ts) <= until)
    .map((r) => ({ ...r, at: new Date(Number(r.ts)).toISOString(), _t: Number(r.ts), event: 'queued', wait_ms: Number(r.waitedMs ?? r.wait_ms) || 0 }));
}

// Holdout rows: the rows inside the window, plus the first row ever of each (feature, session) that has one inside it. A session is put in
// its arm at that first row, and a resumed session writes a new row at each start, so the window would otherwise move the assignment
// to the resume (trialView tests the session against it). A session with no row inside the window is not read.
export function collectHoldoutRows(dir, since, until, unread = null) {
  const all = readJsonl(join(dir, 'holdout.jsonl'), 'at', -Infinity, until, unread).filter((r) => r.v === 2);
  const key = (r) => `${r.feature}\u0000${r.session_id}`;
  const firstOf = new Map(); const inside = new Set();
  for (const r of all) { if (!firstOf.has(key(r))) firstOf.set(key(r), r); if (r._t >= since) inside.add(key(r)); }
  const out = all.filter((r) => r._t >= since);
  for (const k of inside) { const f = firstOf.get(k); if (f._t < since) out.push(f); }
  return out.sort((a, b) => a._t - b._t);
}

// grantsDir: where the resource queue keeps grants.jsonl (ci-budget's budgetDir(); the CLI passes it); defaults to the telemetry dir.
// unread: an array that collects { file, why } for each log that could not be read to its end (the CLI says it with unreadNote).
export async function collectTelemetry(dir, since, until, { grantsDir = dir, unread = null } = {}) {
  const rd = (f, k) => readJsonl(join(dir, f), k, since, until, unread);
  const grantsInfo = {};
  return {
    denials: rd('denials.jsonl', 'at'), bashTail: rd('bash-tail.jsonl', 'at'), readDedupe: rd('read-dedupe.jsonl', 'at'),
    holdout: collectHoldoutRows(dir, since, until, unread), subagentContext: rd('subagent-context.jsonl', 'at'),
    ...Object.fromEntries(TELEMETRY_FILES.map(([key, file]) => [key, rd(file, 'at')])),
    resourceGrants: collectGrants(grantsDir, since, until, grantsInfo), resourceGrantsCoverage: grantsInfo,
  };
}

const DAY_MS = 864e5;
const CHAIN_TOLERANCE_MS = 3.5 * DAY_MS; // half the weekly cadence: a run lands 7 days plus drift after the last one, and weeklies 7 days apart never both fit
// A ledger that may sit in the history chain: the default 28-day window (+/- 1 day), every project.
const chainable = (d) => d && d.v === LEDGER_VERSION && !d.totals?.incomplete && // an incomplete ledger is no earlier history
  d.window?.kind === 'default' && !d.projectPrefix
  && Number.isFinite(Date.parse(d.window.since)) && Number.isFinite(Date.parse(d.window.until))
  && Math.abs((Date.parse(d.window.until) - Date.parse(d.window.since)) / DAY_MS - 28) <= 1;

// Consecutive earlier periods, as a backward chain from `since`: each ledger's until must be within 3.5 days of the next one's since, so
// overlapping weekly ledgers are skipped and a gap ends the chain. Only the top level of `dir` is read; filtered and custom-window
// runs live under <dir>/adhoc and never enter. Returns feature id -> statuses oldest to newest.
export function priorHistory(dir, since) {
  const out = {};
  let files = [];
  try { files = readdirSync(dir).filter((f) => /^ledger-.*\.json$/.test(f)); } catch { return out; }
  let docs = [];
  for (const f of files) { try { const d = JSON.parse(readFileSync(join(dir, f), 'utf8')); if (chainable(d)) docs.push(d); } catch { /* skip */ } }
  const chain = []; let cur = since;
  for (;;) {
    const next = docs.filter((d) => Math.abs(Date.parse(d.window.until) - cur) <= CHAIN_TOLERANCE_MS)
      .sort((a, b) => Math.abs(Date.parse(a.window.until) - cur) - Math.abs(Date.parse(b.window.until) - cur))[0];
    if (!next) break;
    chain.unshift(next); cur = Date.parse(next.window.since); docs = docs.filter((d) => d !== next);
  }
  for (const d of chain) for (const f of d.features || []) (out[f.id] ||= []).push(f.status);
  return out;
}

// A default, unfiltered ledger goes to <dir>/ledger-<until>.json (the weekly file). A run with a project prefix or a custom window goes
// to <dir>/adhoc/ and never overwrites a weekly file or enters history.
export function writeLedger(dir, ledger) {
  const adhoc = ledger.window.kind !== 'default' || !!ledger.projectPrefix;
  if (adhoc) dir = join(dir, 'adhoc');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, adhoc ? `ledger-${ledger.window.until.slice(0, 10)}-from-${ledger.window.since.slice(0, 10)}${ledger.projectPrefix ? '-prefix' : ''}.json` : `ledger-${ledger.window.until.slice(0, 10)}.json`);
  writeFileSync(file, JSON.stringify(ledger, null, 2));
  return file;
}

