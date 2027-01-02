// Feature holdout (0.34.0, ADR 0010): pure assignment helpers. A small share of sessions run with one feature
// stepped down from its effective value so the feature ledger can compare arms. Nothing here reads options or files;
// the central option resolution (context.mjs resolveOptionRaw) and the SessionStart recorder call these.
// The registry is passed in (context.mjs loads it fail-open), so this file imports nothing from scripts/.
//
// Assignment: per feature, independently, a session is held out when sha256(session_id | feature | salt) read as a
// fraction in [0,1) is below the rate. Deterministic, so every hook process of one session (the lead's and every
// subagent's, which share the parent session_id) lands in the same arm without any shared state.
import { createHash } from 'node:crypto';

export const HOLDOUT_SALT = 'ac-holdout-v1';
export const HOLDOUT_MAX_RATE = 0.5;

// Registry entries that may be held out: class token, not infrastructure, with holdout.mode off or step.
export function eligibleFeatures(registry = []) {
  return registry.filter((e) => e.class === 'token' && !e.infrastructure && e.holdout && (e.holdout.mode === 'off' || e.holdout.mode === 'step'));
}

// The rate clamped to [0, 0.5]; anything that is not a number is 0 (no holdout).
export function clampRate(rate) {
  const n = Number(rate);
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), HOLDOUT_MAX_RATE) : 0;
}

// sha256 of the three parts, first 6 bytes as a fraction of 2^48 (exact in a double): uniform in [0,1).
export function holdoutFraction(sessionId, feature, salt = HOLDOUT_SALT) {
  const h = createHash('sha256').update(`${sessionId}\u0000${feature}\u0000${salt}`).digest();
  return h.readUIntBE(0, 6) / 2 ** 48;
}

export function isHeldOut(sessionId, feature, rate) {
  if (!(rate > 0) || !sessionId) return false;
  return holdoutFraction(sessionId, feature) < rate;
}

// The features a session is held out for by the hash alone: [{ feature }]. `features` is the holdout_features list.
// Whether the held-out value differs from the base (eligibility) is decided by the caller.
export function heldOutFeatures(sessionId, rate, features, registry = []) {
  if (!(rate > 0) || !sessionId) return [];
  const listed = new Set(features);
  const out = [];
  for (const e of eligibleFeatures(registry)) {
    if (listed.has(e.id) && isHeldOut(sessionId, e.id, rate)) out.push({ feature: e.id });
  }
  return out;
}

// Self-review hold-out: a per-writer-spawn trial, separate from the session holdouts above. SELF_REVIEW_HOLDOUT_FEATURE
// is only the hash label (not a registry id); the assignment unit is session_id + ':' + tool_use_id.
export const SELF_REVIEW_HOLDOUT_FEATURE = 'self_review_risk';
const SELF_REVIEW_HOLDOUT_TYPES_OUT = new Set(['critical-change', 'novel-design']);

// { arm, rate } for one spawn: arm is held | control | excluded:<why>, first matching reason wins. null when the rate
// (clamped to [0, 0.5]) is 0, so a switched-off trial leaves no trace. The caller gathers the facts.
export function selfReviewArm({
  rate, sessionId, toolUseId, writer, planLeg, reviewLead, type, consequence, risk, tier, expected,
}) {
  const r = clampRate(rate);
  if (!(r > 0)) return null;
  const why = !writer ? 'non-writer'
    : planLeg ? 'plan-leg'
    : reviewLead ? 'review-lead'
    : SELF_REVIEW_HOLDOUT_TYPES_OUT.has(type) ? type
    : consequence === 'critical' ? 'consequence-critical'
    : risk === 'high' ? 'risk-high'
    : tier === 'gates' ? 'tier-gates'
    : expected !== true ? 'no-protocol' // the writer would not review itself anyway
    : !sessionId || !toolUseId ? 'no-id'
    : null;
  if (why) return { arm: `excluded:${why}`, rate: r };
  return { arm: isHeldOut(`${sessionId}:${toolUseId}`, SELF_REVIEW_HOLDOUT_FEATURE, r) ? 'held' : 'control', rate: r };
}

const OFF = /^(off|false|0|no|none|disabled)$/i;

// A delegation-guard style mode string as one of off | warn | block (legacy booleans and unknown words read as warn).
export function normalizeMode(v) {
  const s = String(v ?? '').trim();
  if (/^block$/i.test(s)) return 'block';
  if (OFF.test(s)) return 'off';
  return 'warn';
}

// What a held-out session runs with for option `key` of `entry`, given the option's effective base raw value
// (undefined or '' = the declared default): { base, mode } as strings, or null when the holdout would not change
// the value (the option is left alone, or already at the held-out value). Only the switch options are touched: the
// option named like the feature (a string mode such as delegation_guard) and, for mode off, the feature's boolean
// switches. Telemetry and fire-log options stay on, so the held-out arm is still measured.
export function holdoutChange(entry, key, spec, baseRaw) {
  if (!entry?.holdout || !spec) return null;
  const raw = baseRaw === undefined || baseRaw === '' ? spec.default : baseRaw;
  const m = entry.holdout.mode;
  if (key === entry.id && spec.type === 'string') {
    const base = m === 'step' ? normalizeMode(raw) : String(raw ?? '');
    const next = m === 'step' ? { block: 'warn', warn: 'off', off: null }[base] : 'off';
    if (next === null || next === undefined || next === base) return null;
    return { base, mode: next };
  }
  if (m === 'off' && spec.type === 'boolean' && !/(telemetry|_log)$/.test(key)) {
    const on = typeof raw === 'boolean' ? raw : !OFF.test(String(raw ?? 'false'));
    return on ? { base: 'true', mode: 'false' } : null;
  }
  return null;
}

// A feature list as a short hash (holdout rows record it); order and repeats do not matter.
export const listHash = (list) => createHash('sha1').update([...new Set(list)].sort().join(',')).digest('hex').slice(0, 12);

// A comma, semicolon or space separated option value as a list.
export function listOption(v) {
  return String(v ?? '').split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
}
