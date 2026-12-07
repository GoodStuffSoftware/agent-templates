// Feature holdout (0.34.0, ADR 0010): pure assignment helpers. A small share of sessions run with one feature
// switched to its holdout mode so the feature ledger can compare arms. Nothing here reads options or files; the
// central option resolution (context.mjs resolveOptionRaw) and the SessionStart recorder call these.
//
// Assignment: per feature, independently, a session is held out when sha256(session_id | feature | salt) read as a
// fraction in [0,1) is below the rate. Deterministic, so every hook process of one session (the lead's and every
// subagent's, which share the parent session_id) lands in the same arm without any shared state.
import { createHash } from 'node:crypto';
import { REGISTRY } from '../../scripts/lib/feature-registry.mjs';

export const HOLDOUT_SALT = 'ac-holdout-v1';

// Registry entries that may be held out: class token, not infrastructure, with holdout.mode off or warn.
export function eligibleFeatures(registry = REGISTRY) {
  return registry.filter((e) => e.class === 'token' && !e.infrastructure && e.holdout && (e.holdout.mode === 'off' || e.holdout.mode === 'warn'));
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

// The features a session is held out for: [{ feature, mode }]. `features` is the operator's holdout_features list.
export function heldOutFeatures(sessionId, rate, features, registry = REGISTRY) {
  if (!(rate > 0) || !sessionId) return [];
  const listed = new Set(features);
  const out = [];
  for (const e of eligibleFeatures(registry)) {
    if (listed.has(e.id) && isHeldOut(sessionId, e.id, rate)) out.push({ feature: e.id, mode: e.holdout.mode });
  }
  return out;
}

// Which of an eligible feature's owned options take its holdout mode, and the raw value they resolve to, or null for
// an option that is left alone. The switch options only: the option named like the feature (a string mode such as
// delegation_guard or code_graph) and, for mode off, the feature's boolean switches. Telemetry and fire-log options
// stay on, so the held-out arm is still measured.
export function holdoutRawValue(entry, key, spec) {
  if (!entry?.holdout || !spec) return null;
  const mode = entry.holdout.mode;
  if (key === entry.id && spec.type === 'string') return mode;
  if (mode === 'off' && spec.type === 'boolean' && !/(telemetry|_log)$/.test(key)) return 'false';
  return null;
}

// A comma, semicolon or space separated option value as a list.
export function listOption(v) {
  return String(v ?? '').split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
}
