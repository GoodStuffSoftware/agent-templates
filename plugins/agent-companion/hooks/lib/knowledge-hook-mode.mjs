// Knowledge actions: the mode, and the legacy-rule suppression. Kept light on purpose: rules.mjs imports it, and rules.mjs is
// loaded by many hooks, so this module imports only context.mjs (the record store is loaded only when the mode is active).
//
// knowledge_actions (plugin option; default "shadow"):
//   off      no knowledge hook does anything
//   shadow   hooks decide and write the fire log (shadow:true) but inject and deny nothing
//   active   hooks deliver; a standing rule an active record names in `legacy` stops firing (legacySuppressed)
// In shadow the rollout change id `knowledge-actions-active` (config/rollout.json) turns the mode active once its date is
// reached. A missing or unresolvable id is not reached, so the default stays shadow.

import { opt, rolloutActive } from './context.mjs';

export const ROLLOUT_ID = 'knowledge-actions-active';

export function knowledgeMode() {
  let v = '';
  try { v = String(opt('knowledge_actions', 'shadow') ?? '').trim().toLowerCase(); } catch { v = ''; }
  if (v === 'off') return 'off';
  if (v === 'active') return 'active';
  try { return rolloutActive(ROLLOUT_ID) ? 'active' : 'shadow'; } catch { return 'shadow'; }
}

// The store is only needed to answer legacySuppressed(), and only in active mode, so only then is it loaded.
const store = knowledgeMode() === 'active' ? await import('./knowledge-store.mjs').catch(() => null) : null;
const NONE = new Set();

// The operator's own active records as { id: text } (built-ins excluded: they only change with a release); empty unless the
// mode is active. The session delta lists the ones that changed since the session began. Sync, never throws.
export function activeKnowledgeTexts() {
  const out = {};
  try {
    if (!store || knowledgeMode() !== 'active') return out;
    for (const r of store.loadKnowledge().records) if (r && r.status === 'active' && !r.builtin) out[r.id] = String(r.text || '');
  } catch { /* none */ }
  return out;
}

// Legacy standing-rule ids that an active knowledge record replaces; empty unless the mode is active. Sync, never throws.
export function legacySuppressed() {
  try {
    if (!store || knowledgeMode() !== 'active') return NONE;
    return store.supersededLegacyIds(store.loadKnowledge().records);
  } catch { return NONE; }
}
