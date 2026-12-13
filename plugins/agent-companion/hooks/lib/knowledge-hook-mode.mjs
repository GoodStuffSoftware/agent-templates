// Knowledge actions: the mode, which records it delivers, and the legacy-rule suppression. Kept light on purpose: rules.mjs
// imports it, and rules.mjs is loaded by many hooks, so this module imports only context.mjs (the record store is loaded only
// when the mode delivers something).
//
// knowledge_actions (plugin option; default "operator"):
//   off       no knowledge hook does anything
//   shadow    hooks decide and write the fire log (shadow:true) but inject and deny nothing
//   operator  the operator's own records are delivered, as text only (a guard or deny_first record puts its text beside the call
//             and never refuses it); built-in records stay in shadow (rows only)
//   active    every record is delivered, built-ins too; a guard refuses; a standing rule an active record names in `legacy`
//             stops firing
// An explicit setting wins. In shadow the rollout change id `knowledge-actions-active` (config/rollout.json) turns the mode
// active once its date is reached; a missing or unresolvable id is not reached.
//
// A record an agent wrote is never delivered, in any mode (see originAllowed).

import { opt, rolloutActive } from './context.mjs';

export const ROLLOUT_ID = 'knowledge-actions-active';
export const DEFAULT_MODE = 'operator';

export function knowledgeMode() {
  let v = '';
  try { v = String(opt('knowledge_actions', DEFAULT_MODE) ?? '').trim().toLowerCase(); } catch { v = ''; }
  if (v === 'off') return 'off';
  if (v === 'active') return 'active';
  if (v === 'operator' || v === '') return DEFAULT_MODE;
  try { return rolloutActive(ROLLOUT_ID) ? 'active' : 'shadow'; } catch { return 'shadow'; }
}

// Who may have written a record that is delivered or logged as a would-be fire: the operator (a record without a source is the
// operator's: the store writes `operator` when none is given), the built-in list, and `import` (the operator's own standing rules,
// converted by `knowledge.mjs import-legacy`). An allow-list: any other value, `agent` included, is never delivered.
const ORIGINS = new Set(['operator', 'builtin', 'import']);
export function originAllowed(rec) {
  const by = rec?.source?.by;
  return ORIGINS.has(by === undefined ? 'operator' : by);
}

// Is this record delivered (text injected; in `active` a guard refuses) in this mode? Otherwise it only writes fire rows.
export function deliversRecord(rec, mode = knowledgeMode()) {
  if (!originAllowed(rec)) return false;
  if (mode === 'active') return true;
  if (mode === 'operator') return rec?.source?.by === 'operator' || (rec?.source?.by === undefined && !rec?.builtin);
  return false;
}
export const deliversAny = (mode = knowledgeMode()) => mode === 'active' || mode === 'operator';

// The store is only needed to answer legacySuppressed() and the delta texts, and only when something is delivered.
const store = deliversAny() ? await import('./knowledge-store.mjs').catch(() => null) : null;
const NONE = new Set();

// The operator's own active records as { id: text } (built-ins excluded: they only change with a release; agent records
// excluded always); empty unless something is delivered. The session delta lists the ones that changed since the session began.
// Sync, never throws.
export function activeKnowledgeTexts() {
  const out = {};
  try {
    const mode = knowledgeMode();
    if (!store || !deliversAny(mode)) return out;
    for (const r of store.loadKnowledge().records) if (r && r.status === 'active' && !r.builtin && deliversRecord(r, mode)) out[r.id] = String(r.text || '');
  } catch { /* none */ }
  return out;
}

// Legacy standing-rule ids that a DELIVERED active record replaces; empty unless something is delivered. A built-in record that
// only logs (operator mode) replaces nothing, or the rule would vanish with nothing in its place. Sync, never throws.
export function legacySuppressed() {
  try {
    const mode = knowledgeMode();
    if (!store || !deliversAny(mode)) return NONE;
    return store.supersededLegacyIds((store.loadKnowledge().records || []).filter((r) => deliversRecord(r, mode)));
  } catch { return NONE; }
}
