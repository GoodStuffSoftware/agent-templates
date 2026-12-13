// Knowledge actions: the mode, which records it delivers, and the legacy-rule suppression. Kept light on purpose: rules.mjs
// imports it, and rules.mjs is loaded by many hooks, so this module imports only context.mjs (the record store is loaded only
// when the mode delivers something).
//
// knowledge_actions (plugin option; default "confirmed"):
//   off        no knowledge hook does anything
//   shadow     hooks decide and write the fire log (shadow:true) but inject and deny nothing
//   confirmed  per record: the operator's own records and confirmed lessons are delivered (a guard denies); built-in records
//              stay in shadow (rows only). The remember pointer goes out; the frustration line stays in shadow.
//   active     every record is delivered, built-ins too; a standing rule an active record names in `legacy` stops firing
// An explicit setting wins. In shadow the rollout change id `knowledge-actions-active` (config/rollout.json) turns the mode
// active once its date is reached; a missing or unresolvable id is not reached.

import { opt, rolloutActive } from './context.mjs';

export const ROLLOUT_ID = 'knowledge-actions-active';
export const DEFAULT_MODE = 'confirmed';

export function knowledgeMode() {
  let v = '';
  try { v = String(opt('knowledge_actions', DEFAULT_MODE) ?? '').trim().toLowerCase(); } catch { v = ''; }
  if (v === 'off') return 'off';
  if (v === 'active') return 'active';
  if (v === 'confirmed' || v === '') return DEFAULT_MODE;
  try { return rolloutActive(ROLLOUT_ID) ? 'active' : 'shadow'; } catch { return 'shadow'; }
}

// Is this record delivered (text injected, a guard denies) in this mode? Otherwise it only writes fire rows.
// Built-in records ride along with `active` only; everything else the matcher lets through (status active) is the operator's
// or a confirmed lesson.
export function deliversRecord(rec, mode = knowledgeMode()) {
  if (mode === 'active') return true;
  if (mode === 'confirmed') return !rec?.builtin;
  return false;
}
export const deliversAny = (mode = knowledgeMode()) => mode === 'active' || mode === 'confirmed';

// A confirmed lesson: a worker's lesson that the settle step (or the operator) promoted to active, informational only.
// Its delivery is size-limited and it can be held back for the effect count. The operator's own records are neither.
export const isLesson = (rec) => !!rec && rec.source?.by === 'agent' && rec.kind === 'lesson' && (rec.enforce || 'inform') === 'inform';

// The store is only needed to answer legacySuppressed() and the delta texts, and only when something is delivered.
const store = deliversAny() ? await import('./knowledge-store.mjs').catch(() => null) : null;
const NONE = new Set();

// The operator's own active records as { id: text } (built-ins and agent lessons excluded in `confirmed`; built-ins only in
// `active`); empty unless something is delivered. The session delta lists the ones that changed since the session began. Sync,
// never throws.
export function activeKnowledgeTexts() {
  const out = {};
  try {
    const mode = knowledgeMode();
    if (!store || !deliversAny(mode)) return out;
    for (const r of store.loadKnowledge().records) {
      if (!r || r.status !== 'active' || r.builtin) continue;
      if (mode === 'confirmed' && isLesson(r)) continue;
      out[r.id] = String(r.text || '');
    }
  } catch { /* none */ }
  return out;
}

// Legacy standing-rule ids that a DELIVERED active record replaces; empty unless something is delivered. A built-in record that
// only logs (confirmed mode) replaces nothing, or the rule would vanish with nothing in its place. Sync, never throws.
export function legacySuppressed() {
  try {
    const mode = knowledgeMode();
    if (!store || !deliversAny(mode)) return NONE;
    return store.supersededLegacyIds((store.loadKnowledge().records || []).filter((r) => deliversRecord(r, mode)));
  } catch { return NONE; }
}
