// One check for every operator-authored regex that runs inside a hook (a standing rule's `when`, a knowledge record's
// trigger and `unless` patterns). Returns null when the source is usable, else a short reason an operator can act on.
//
// Why not a length cap alone: the hook has a five-second timeout and the risk is catastrophic backtracking, and a short
// pattern such as (a+)+$ hangs while a 700-char list of alternatives is harmless. So the length cap is only a sanity
// ceiling (REGEX_MAX_CHARS) and the real test is a bounded-time trial: the pattern is run against a small fixed set of
// adversarial inputs inside a node:vm context whose `timeout` option interrupts a runaway match (V8 terminates the
// regex; verified on Node 26). A pattern that cannot finish one 41-character input in TRIAL_MS is refused.
// Static checkers (safe-regex and its forks) flag nested quantifiers by heuristic, have false positives on safe patterns
// and need regexp-tree; this plugin has no npm dependencies, so the trial is used instead. It is a probe, not a proof:
// the hook timeout stays the last line of defence.
//
// Results are cached per source for the life of the process, so a hook pays the trial once per distinct pattern.

import vm from 'node:vm';

export const REGEX_MAX_CHARS = 4000;
const TRIAL_MS = 25;
const REPS = 40;
// Fixed inputs: a run of one character then a non-matching tail, which is what makes nested quantifiers explode.
const FIXED = ['a', '0', ' ', 'ab', 'a ', '-', '.'];

let ctx = null;
const cache = new Map();

function inputsFor(src) {
  const seeds = new Set(FIXED);
  for (const c of src) { if (/[a-z0-9]/i.test(c)) seeds.add(c); if (seeds.size >= FIXED.length + 6) break; }
  return [...seeds].map((s) => `${s.repeat(REPS)}!`);
}

export function regexProblem(src) {
  if (typeof src !== 'string') return 'is not a string';
  if (cache.has(src)) return cache.get(src);
  let out = null;
  if (src.length > REGEX_MAX_CHARS) out = `is ${src.length} chars, max ${REGEX_MAX_CHARS}`;
  else {
    try { new RegExp(src, 'i'); } catch (e) { out = `does not compile: ${e.message}`; }
  }
  if (out === null) {
    try {
      if (!ctx) ctx = vm.createContext({});
      ctx.src = src;
      for (const input of inputsFor(src)) {
        ctx.input = input;
        try { vm.runInContext('new RegExp(src, "i").test(input)', ctx, { timeout: TRIAL_MS }); } catch (e) {
          if (e && e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') { out = `risks catastrophic backtracking (a trial match ran over ${TRIAL_MS} ms)`; break; }
        }
      }
    } catch { /* the trial itself failed to run: fail open, the compile check above already passed */ }
  }
  if (cache.size > 2000) cache.clear();
  cache.set(src, out);
  return out;
}
