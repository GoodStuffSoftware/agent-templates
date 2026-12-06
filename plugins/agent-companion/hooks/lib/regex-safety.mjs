// One place for every operator-authored regex that runs inside a hook (a standing rule's `when` and `after.when`, a
// knowledge record's trigger patterns, `unless` and `after.unless`).
//
// The rule: a pattern never stops working because of what it says. There is no length limit and no refusal for a slow
// pattern. Only a pattern that does not compile cannot run (regexProblem), and every CLI write path refuses to save one.
//
// A pattern that compiles is classified once per source per process (timeLimited): it is run against a small fixed set of
// adversarial inputs inside a node:vm context whose `timeout` option interrupts a runaway match (V8 terminates the regex;
// verified on Node 26). One that cannot finish a 41-character input in TRIAL_MS is "time-limited": it stays ON, and every
// evaluation (regexTest) runs inside a vm with a per-call timeout (CALL_MS) and draws on a total budget for the whole hook
// process (BUDGET_MS), so several of them cannot approach the hook's 5 s timeout. A timeout or an exhausted budget makes
// THAT evaluation a no-match and appends one row to telemetry/regex-timeouts.jsonl (shared appendLog, fails open).
// A safe pattern is evaluated directly, with no vm cost on the turn.
//
// Static checkers (safe-regex and its forks) flag nested quantifiers by heuristic, give false positives on safe patterns and
// need regexp-tree; this plugin has no npm dependencies, so the trial is used instead. It is a probe, not a proof: a
// pattern the trial calls safe is run directly, and the hook timeout stays the last line of defence for that case.

import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { appendLog } from './context.mjs';

// Classification trial: one input this long that takes more than TRIAL_MS marks the pattern time-limited.
export const TRIAL_MS = 25;
// Per-evaluation cap for a time-limited pattern. A safe match takes microseconds; a runaway one is killed at 50 ms (twice
// the classification trial, so a pattern that only just failed it still gets real work done on ordinary text).
export const CALL_MS = 50;
// Total vm time one hook process may spend on time-limited patterns (classification trials included): 1 s, a fifth of the
// 5 s hook timeout, which leaves node start-up, file reads and the other hooks' work untouched. Once spent, the remaining
// time-limited evaluations are no-match without running.
export const BUDGET_MS = 1000;
export const TIMEOUT_LOG = 'regex-timeouts.jsonl';
const REPS = 40;
// Fixed inputs: a run of one character then a non-matching tail, which is what makes nested quantifiers explode.
const FIXED = ['a', '0', ' ', 'ab', 'a ', '-', '.'];

let ctx = null;
let spentMs = 0;
const classCache = new Map(); // src -> { problem: string|null, limited: boolean, re: RegExp|null }

const nowMs = () => Number(process.hrtime.bigint()) / 1e6;
const getCtx = () => (ctx ||= vm.createContext({}));

function inputsFor(src) {
  const seeds = new Set(FIXED);
  for (const c of src) { if (/[a-z0-9]/i.test(c)) seeds.add(c); if (seeds.size >= FIXED.length + 6) break; }
  return [...seeds].map((s) => `${s.repeat(REPS)}!`);
}

function classify(src) {
  if (typeof src !== 'string') return { problem: 'is not a string', limited: false, re: null };
  const hit = classCache.get(src);
  if (hit) return hit;
  let out;
  let re = null;
  try { re = new RegExp(src, 'i'); } catch (e) { out = { problem: `does not compile: ${e.message}`, limited: false, re: null }; }
  if (!out) {
    let limited = false;
    const t0 = nowMs();
    try {
      const c = getCtx();
      c.src = src;
      for (const input of inputsFor(src)) {
        c.input = input;
        try { vm.runInContext('new RegExp(src, "i").test(input)', c, { timeout: TRIAL_MS }); } catch (e) {
          if (e && e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') { limited = true; break; }
        }
      }
    } catch { /* the trial itself failed to run: fail open, treated as safe */ }
    if (limited) spentMs += nowMs() - t0;
    out = { problem: null, limited, re };
  }
  if (classCache.size > 2000) classCache.clear();
  classCache.set(src, out);
  return out;
}

// null when the source compiles, else a short reason an operator can act on. No length limit, no timing judgement.
export const regexProblem = (src) => classify(src).problem;

// true when the pattern compiles but failed the slow-input trial: it runs with a time limit, and is shown as such.
export const timeLimited = (src) => classify(src).limited;

// The compiled, case-insensitive RegExp, or null when it does not compile.
export const compileSource = (src) => classify(src).re;

// `where` names the field in the telemetry row, e.g. "rule fl-x when" or "knowledge my-rec triggers[0].match".
function logTimeout(src, subject, where, reason, ms) {
  appendLog(TIMEOUT_LOG, {
    ts: new Date().toISOString(),
    where: String(where || ''),
    pattern_chars: src.length,
    pattern_sha1: createHash('sha1').update(src).digest('hex').slice(0, 10),
    input_chars: String(subject ?? '').length,
    reason, // 'timeout' (the per-call cap) or 'budget' (the per-hook budget was already spent)
    ms: Math.round(ms * 10) / 10,
  });
}

// Does `src` (case-insensitive) match `subject`? false for a pattern that does not compile. A safe pattern is a direct
// RegExp.test; a time-limited one runs in a vm under CALL_MS and the hook budget, and counts as no match when it hits either.
export function regexTest(src, subject, where) {
  const c = classify(src);
  if (!c.re) return false;
  const s = String(subject ?? '');
  if (!c.limited) return c.re.test(s);
  const left = BUDGET_MS - spentMs;
  if (left < 1) { logTimeout(src, s, where, 'budget', 0); return false; }
  const cap = Math.min(CALL_MS, left);
  const t0 = nowMs();
  try {
    const x = getCtx();
    x.src = src;
    x.input = s;
    const hit = vm.runInContext('new RegExp(src, "i").test(input)', x, { timeout: Math.max(1, Math.floor(cap)) });
    spentMs += nowMs() - t0;
    return hit === true;
  } catch (e) {
    const ms = nowMs() - t0;
    spentMs += ms;
    if (e && e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') logTimeout(src, s, where, 'timeout', ms);
    return false;
  }
}

// Test hook: clear the classification cache and the spent budget (a new hook process starts at zero).
export function resetRegexSafety() { classCache.clear(); spentMs = 0; }
