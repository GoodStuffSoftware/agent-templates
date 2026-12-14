// Feature ledger 0.35.0, leg L3: estimators and benefit filters for features measured from new (0.35.0) telemetry.
// Pure functions, no I/O. The wiring in feature-ledger-lib.mjs (collectTelemetry, buildLedger) adds the readers and calls these.
//
// WIRING (what feature-ledger-lib.mjs must supply)
//   collectTelemetry must add these keys to the `telemetry` object (each: rd(file, 'at'), an array; missing = []):
//     apiReviews     <- telemetry/api-reviews.jsonl      {at, session_id, route, model, usd, in_tok, out_tok, risk, plan_equiv_units}
//     readCap        <- telemetry/read-cap.jsonl         {at, session_id, agent_id, path_hash, file_lines, capped_to}
//     spawns         <- telemetry/spawns.jsonl           {at, session_id, tool_use_id, declared_role, declared_risk, project_tier}
//     reviewVerdicts <- telemetry/review-verdicts.jsonl  {at, session_id, caller_tool_use_id, declared_risk}
//     (readDedupe already exists: telemetry/read-dedupe.jsonl {session_id, agent_id, path_hash, outcome, range, est_chars, at})
//   buildLedger: `for (const s of savingEventsExtra({ scan, telemetry })) { cell(s.feature, s.sid || '(none)', s.project).saving += s.saving; bump(s.feature, 'events'); }`
//     beside the existing savingEvents() loop. `saving` is in the same plan units as savingEvents() (keptOutUnits() of chars, or
//     scan unit means). Rows are not time-filtered here: collectTelemetry already filtered by [since, until].
//   Benefit filters (BENEFIT_FILTERS, one per registry `benefit.source.where`): applied to rows of these files by the E1 wiring:
//     artifact_watch_repaired   <- telemetry/artifact-watch.jsonl   {at, session_id, url, alert_at, relisted_at, connected}
//     ladder_caught             <- telemetry/ladder-check.jsonl     {at, session_id, kind}
//     oss_watch_adopted         <- telemetry/oss-watch.jsonl        {at, kind: 'ack', pkg, decision}
//     resource_gate_serialized  <- grants.jsonl (resourceGrants)     {wait_ms | waitedMs}
//     routine_pin_denied        <- telemetry/denials.jsonl          {guard}
//     self_update_recovered     <- telemetry/self-update.jsonl      {at, session_id, recovered}
//     window_check_resolved     <- telemetry/status-checks.jsonl    {at, session_id, check, resolved}
//
// Per-function reads
//   savingEventsExtra -> api_budget       : telemetry.apiReviews (route, ok, risk, plan_equiv_units, session_id)
//                        read_cap          : telemetry.readCap, telemetry.readDedupe (outcome allow|retry-ran, range, est_chars)
//                        project_tier      : telemetry.spawns, telemetry.reviewVerdicts, scan.sessions (subUnits, subFiles), scan.meanSubFile
//   apiBudgetDollars  : telemetry.apiReviews (usd)            -- reported beside the api_budget row, never netted
//   projectTierGuardrail : telemetry.spawns, telemetry.reviewVerdicts
//
// Units: read_cap uses keptOutUnits() from feature-ledger-units.mjs (a leaf module; the lib imports this file, so it must not import the lib).
import { keptOutUnits, median, CPT, R_RATE, W_RATE } from './feature-ledger-units.mjs';

const CHARS_PER_LINE = 54.2; // same constant savingEvents() uses for read_budget
const t = (s) => { const n = Date.parse(s || ''); return Number.isFinite(n) ? n : null; };
const arr = (x) => (Array.isArray(x) ? x : []);
const projOf = (scan, sid) => scan?.sessions?.get?.(sid)?.proj || '(unmapped)';

// ---- api_budget ------------------------------------------------------------------------------------------------
// Saving per API-routed review = the plan units a plan review of the same risk tier would have cost (plan_equiv_units, written by
// scripts/api-review.mjs). A row without it takes the median of the other rows of the same risk, then of all rows; with none
// known the row yields no event. Cost on plan is 0 (nothing is spent from the plan), so no cost row is emitted.
function apiBudgetEvents({ scan, telemetry }) {
  const rows = arr(telemetry.apiReviews).filter((r) => (r.route == null || r.route === 'api') && r.ok !== false);
  const known = rows.filter((r) => Number.isFinite(r.plan_equiv_units) && r.plan_equiv_units > 0);
  const byRisk = new Map();
  for (const r of known) { const k = r.risk || '?'; if (!byRisk.has(k)) byRisk.set(k, []); byRisk.get(k).push(r.plan_equiv_units); }
  const medAll = median(known.map((r) => r.plan_equiv_units));
  const out = [];
  for (const r of rows) {
    const u = Number.isFinite(r.plan_equiv_units) && r.plan_equiv_units > 0 ? r.plan_equiv_units : (median(byRisk.get(r.risk || '?') || []) ?? medAll);
    if (u == null) continue;
    out.push({ feature: 'api_budget', sid: r.session_id, project: r.project || projOf(scan, r.session_id), saving: u });
  }
  return out;
}

// Dollars spent on the API reviews, reported beside api_budget (not netted against plan units).
export function apiBudgetDollars(telemetry) {
  const rows = arr(telemetry.apiReviews).filter((r) => (r.route == null || r.route === 'api') && r.ok !== false);
  return { reviews: rows.length, usd: rows.reduce((s, r) => s + (Number.isFinite(r.usd) ? r.usd : 0), 0) };
}

// ---- read_cap --------------------------------------------------------------------------------------------------
// Per capped read: (file_lines - capped_to) x 54.2 chars kept out, minus the chars of later Reads of the same file by the same
// agent that reached beyond the cap (read-dedupe rows that ran: outcome allow or retry-ran, range starting after capped_to; each
// such re-read is subtracted once). Floored at 0 per capped read, then converted with keptOutUnits().
function readCapEvents({ scan, telemetry }) {
  const caps = arr(telemetry.readCap).filter((r) => Number.isFinite(r.file_lines) && Number.isFinite(r.capped_to)).sort((a, b) => (t(a.at) ?? 0) - (t(b.at) ?? 0));
  const reads = arr(telemetry.readDedupe).filter((r) => r.outcome === 'allow' || r.outcome === 'retry-ran');
  const used = new Set();
  const out = [];
  for (const c of caps) {
    const gross = Math.max(0, c.file_lines - c.capped_to) * CHARS_PER_LINE;
    const at = t(c.at);
    let offset = 0;
    reads.forEach((r, i) => {
      if (used.has(i) || r.session_id !== c.session_id || (r.agent_id ?? 'main') !== (c.agent_id ?? 'main') || r.path_hash !== c.path_hash) return;
      const rt = t(r.at);
      if (at != null && rt != null && rt < at) return;
      const m = /^(\d+)-(\d+)$/.exec(r.range || '');
      if (!m || Number(m[1]) <= c.capped_to) return; // does not reach beyond the cap
      used.add(i); offset += Number.isFinite(r.est_chars) ? r.est_chars : 0;
    });
    out.push({ feature: 'read_cap', sid: c.session_id, project: c.project || projOf(scan, c.session_id), saving: keptOutUnits(Math.max(0, gross - offset)) });
  }
  return out;
}

// ---- project_tier ----------------------------------------------------------------------------------------------
// Writer spawns declared low risk under project tier push or risk that got no reviewer, each worth the median units of a review at
// that risk. Reviewed = a review-verdicts row names the writer's tool_use_id as caller_tool_use_id. Median review units: per
// session with a verdict row at the risk, subUnits / subFiles from the scan (mean worker file in that session, a proxy: the scan keeps
// no per-agent units); falls back to all risks, then to scan.meanSubFile.
const isWriter = (r) => r.declared_role === 'writer';
const reviewedIds = (telemetry) => new Set(arr(telemetry.reviewVerdicts).map((r) => r.caller_tool_use_id).filter(Boolean));

function reviewUnitsMedian(scan, telemetry, risk) {
  const per = (rows) => median(rows.map((r) => { const s = scan?.sessions?.get?.(r.session_id); return s && s.subFiles > 0 ? s.subUnits / s.subFiles : null; }));
  const rows = arr(telemetry.reviewVerdicts);
  return per(rows.filter((r) => r.declared_risk === risk)) ?? per(rows) ?? scan?.meanSubFile ?? 0;
}

function projectTierEvents({ scan, telemetry }) {
  const reviewed = reviewedIds(telemetry);
  const u = reviewUnitsMedian(scan, telemetry, 'low');
  const out = [];
  for (const r of arr(telemetry.spawns)) {
    if (!isWriter(r) || r.declared_risk !== 'low' || !['push', 'risk'].includes(r.project_tier)) continue;
    if (r.tool_use_id && reviewed.has(r.tool_use_id)) continue;
    out.push({ feature: 'project_tier', sid: r.session_id, project: r.project || projOf(scan, r.session_id), saving: u });
  }
  return out;
}

// Guardrail beside project_tier: high-risk writers that landed with no reviewer of any kind. Should be 0.
// Reviewed = any of: a review-verdicts row names the writer's tool_use_id as caller_tool_use_id (a subagent's own reviewer);
// a review-verdicts row of the same session, with no caller writer, at or after the writer's spawn (the lead's reviewer of the
// batch, a `REVIEW: lead` leg's whole-diff review, an API review row); an api-reviews row of the same session at or after it. Only writers that landed
// count: spawns.jsonl has no landing field yet, so a row that says so (`landed === false`, `denied === true`) is left out and
// every other writer row counts as landed.
const landedWriter = (r) => r.landed !== false && r.denied !== true;
export function projectTierGuardrail(telemetry) {
  const reviewed = reviewedIds(telemetry);
  const sessionReviews = new Map(); // session id -> times (ms; Infinity when a row has no usable `at`) of any review in that session
  for (const r of [...arr(telemetry.reviewVerdicts), ...arr(telemetry.apiReviews)]) {
    if (!r || !r.session_id || r.caller_tool_use_id) continue; // a subagent's reviewer is joined to its own writer above, not to the session
    if (!sessionReviews.has(r.session_id)) sessionReviews.set(r.session_id, []);
    sessionReviews.get(r.session_id).push(t(r.at) ?? Infinity);
  }
  const reviewedLater = (r) => {
    const times = sessionReviews.get(r.session_id);
    if (!times) return false;
    const at = t(r.at);
    return at == null || times.some((x) => x >= at);
  };
  const n = arr(telemetry.spawns).filter((r) => isWriter(r) && r.declared_risk === 'high' && landedWriter(r)
    && !(r.tool_use_id && reviewed.has(r.tool_use_id)) && !reviewedLater(r)).length;
  return { high_risk_unreviewed: n };
}

// ---- notice_hold ---------------------------------------------------------------------------------------------
// A held paused-worker notice (telemetry/notice-hold.jsonl, kind 'hold') starts no model turn, so the lead's whole context (the row's
// contextTokens) is not re-read once: contextTokens at the cache-read price. The text handed over later (kind 'handover', chars) is new
// tokens in a later prompt: chars / CPT at the cache-write price, taken off the first hold row of the same session (a session with no
// hold row in the window gets its own event). The counts and token figures are measured; the pricing makes it a priced estimate,
// because the turn the notice would have started is never seen.
export function noticeHoldEvents({ scan, telemetry }) {
  const rows = arr(telemetry.noticeHold);
  const out = []; const first = new Map();
  for (const r of rows) {
    if (r.kind !== 'hold' || !Number.isFinite(r.contextTokens)) continue;
    const e = { feature: 'notice_hold', sid: r.session_id, project: projOf(scan, r.session_id), saving: (r.contextTokens * R_RATE) / 1e6 };
    out.push(e); if (!first.has(r.session_id)) first.set(r.session_id, e);
  }
  for (const r of rows) {
    if (r.kind !== 'handover' || !Number.isFinite(r.chars)) continue;
    const cost = ((r.chars / CPT) * W_RATE) / 1e6;
    const e = first.get(r.session_id);
    if (e) e.saving -= cost;
    else out.push({ feature: 'notice_hold', sid: r.session_id, project: projOf(scan, r.session_id), saving: -cost });
  }
  return out;
}

// The counts the ledger prints beside the row: held, let through by reason, texts handed over, texts dropped or never confirmed.
export function noticeHoldStats(telemetry) {
  const n = (r) => (Number.isFinite(r.count) ? r.count : 1);
  const s = { held: 0, let_through: {}, handed_over: 0, confirmed: 0, dropped: 0, repeated: 0 };
  for (const r of arr(telemetry?.noticeHold)) {
    if (r.kind === 'hold') s.held++;
    else if (r.kind === 'let-through') { const w = r.why || 'other'; s.let_through[w] = (s.let_through[w] || 0) + 1; }
    else if (r.kind === 'handover') { s.handed_over += n(r); s.repeated += Number(r.repeated) || 0; }
    else if (r.kind === 'confirmed') s.confirmed += n(r);
    else if (r.kind === 'dropped') s.dropped += n(r);
  }
  return s;
}

// ---- entry point -----------------------------------------------------------------------------------------------
export function savingEventsExtra({ scan, telemetry }) {
  const tel = telemetry || {};
  return [...apiBudgetEvents({ scan, telemetry: tel }), ...readCapEvents({ scan, telemetry: tel }), ...noticeHoldEvents({ scan, telemetry: tel }), ...projectTierEvents({ scan, telemetry: tel })];
}

// ---- benefit filters (E1 `benefit.source.where`) -----------------------------------------------------------------
export const BENEFIT_FILTERS = {
  // an alerted (session, url) was later relisted connected: the failed watch was surfaced and repaired
  artifact_watch_repaired: (r) => r.connected === true && t(r.alert_at) != null && t(r.relisted_at) != null && t(r.relisted_at) >= t(r.alert_at),
  ladder_caught: (r) => r.kind != null && r.kind !== 'none',
  // the operator acted on a library flag: an ack row with decision adopt or evaluate (ignore is not a benefit)
  oss_watch_adopted: (r) => r.kind === 'ack' && (r.decision === 'adopt' || r.decision === 'evaluate'),
  // a heavy run was actually serialized: a resource-queue grants row with a non-empty `limiting` (only filled from a poll that did not
  // fit) and at least 1000 ms accrued in `waitedBy` (one poll interval; the few-ms "box" wait of every lease grant stays out)
  resource_gate_serialized: (r) => Array.isArray(r.limiting) && r.limiting.length > 0
    && Object.values(r.waitedBy && typeof r.waitedBy === 'object' ? r.waitedBy : {}).reduce((a, b) => a + (Number(b) || 0), 0) >= 1000,
  // a denial row of the routine-pin guard whose outcome is a deny (rows without an outcome field are denials)
  routine_pin_denied: (r) => r.guard === 'routine-pin' && (r.outcome == null || r.outcome === 'deny'),
  self_update_recovered: (r) => r.recovered === true,
  window_check_resolved: (r) => r.check === 'window' && r.resolved === true,
};
