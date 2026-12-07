// The feature ledger's unit arithmetic, in one place. Leaf module: imports nothing from the ledger, so feature-ledger-lib.mjs and the
// estimator and outcome modules can all import from here without an import cycle.
//
// A unit is Sonnet-priced usage: (input*2 + output*10 + cache-write*2.5 (1h: 4) + cache-read*0.2) per million tokens, times a model multiplier.

export const CPT = 2.4; // chars per token for prose
export const W_RATE = 2.5; // cache write, per MTok, Sonnet-priced
export const R_RATE = 0.2; // cache read
export const RESIDENCY = 12; // later calls a kept-out chunk would have been re-read on (half the median worker call count)
export const MULT = { opus: 1.5, sonnet: 1, haiku: 0.5, fable: 5 };

export const family = (m) => { const s = String(m || '').toLowerCase(); return s.includes('haiku') ? 'haiku' : s.includes('sonnet') ? 'sonnet' : s.includes('fable') ? 'fable' : 'opus'; };

export const median = (a) => { const s = a.filter((x) => x != null && Number.isFinite(x)).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

// Plan units of a chunk of `chars` kept out of a context: one cache write plus RESIDENCY cache reads.
export const keptOutUnits = (chars) => (chars / CPT) * (W_RATE + RESIDENCY * R_RATE) / 1e6;

// The usage formula from token counts (no model multiplier). w5/w1 = 5m/1h cache writes; cct = the undivided cache_creation_input_tokens.
export function tokenUnits({ inp = 0, out = 0, cr = 0, w5 = 0, w1 = 0, cct = 0 } = {}) {
  if (!w5 && !w1) w5 = cct;
  return (inp * 2 + out * 10 + w5 * 2.5 + w1 * 4 + cr * 0.2) / 1e6;
}

// The same formula from a parsed `usage` object (no model multiplier).
export function usageUnits(us) {
  if (!us) return 0;
  const n = (k) => Number(us[k]) || 0;
  return tokenUnits({
    inp: n('input_tokens'), out: n('output_tokens'), cr: n('cache_read_input_tokens'),
    w5: Number(us.cache_creation?.ephemeral_5m_input_tokens) || 0, w1: Number(us.cache_creation?.ephemeral_1h_input_tokens) || 0,
    cct: n('cache_creation_input_tokens'),
  });
}

// Units of one assistant message ({ model, usage }): usage x the model multiplier; 0 with no usage, no model or a synthetic one.
export function callUnits(msg) {
  if (!msg?.usage || !msg.model || msg.model === '<synthetic>') return 0;
  return usageUnits(msg.usage) * MULT[family(msg.model)];
}
