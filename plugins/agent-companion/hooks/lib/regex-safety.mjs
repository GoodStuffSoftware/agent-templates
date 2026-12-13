// One place for every operator-authored regex that runs inside a hook (a standing rule's `when` and `after.when`, a
// knowledge record's trigger patterns, `unless` and `after.unless`).
//
// The rule: a pattern never stops working because of what it says. There is no length limit and no refusal for a slow
// pattern. Only a pattern that does not compile cannot run (regexProblem, a plain `new RegExp`, no trial), and every CLI
// write path refuses to save one.
//
// Classification is lazy: nothing is classified when a rule or record is loaded or validated, only when a pattern is
// about to be evaluated (regexTest), or when the CLI asks for its marker (timeLimited).
//   1. A cheap static prefilter (staticSafe) marks a pattern safe with no trial when it has no quantified group that
//      contains a quantifier or an alternation, no backreference, and no two adjacent unbounded quantifiers over classes
//      that may overlap. It is conservative: a doubt means "run the trial".
//   2. Otherwise the verdict comes from the on-disk trial cache (state/regex-trials.json, keyed by sha1(source + flags +
//      TRIAL_VERSION), written atomically, failing open), so a pattern is trialled once per machine, not once per process.
//   3. Otherwise the pattern is trialled: run against short adversarial inputs (41 characters, TRIAL_MS each) and long
//      ones (about 2K and 20K characters, LONG_TRIAL_MS each, built from the same seeds, so a polynomial pattern is caught)
//      inside a node:vm context whose `timeout` interrupts a runaway match (V8 terminates the regex; verified on Node 26).
//      The regex is compiled before the timed window, and a "time-limited" verdict needs two consecutive failed trials, so
//      a descheduled process does not mark a safe pattern.
// A time-limited pattern stays ON: every evaluation runs inside a vm with a per-call timeout (CALL_MS) and draws on a total
// budget for the whole hook process (BUDGET_MS, evaluations only: trial time is never charged to it). A timeout or an
// exhausted budget makes THAT evaluation a no-match and appends one row to telemetry/regex-timeouts.jsonl (shared
// appendLog, fails open). A safe pattern is evaluated directly, with no vm cost on the turn; an error thrown by a direct
// test (a stack overflow) is a no-match plus one row for that pattern, never an escape.
//
// Static checkers (safe-regex and its forks) flag nested quantifiers by heuristic, give false positives on safe patterns and
// need regexp-tree; this plugin has no npm dependencies, so the trial is used instead. It is a probe, not a proof: a
// pattern the trial calls safe is run directly, and the hook timeout stays the last line of defence for that case.

import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { appendLog, stateDir } from './context.mjs';

// Short probe: one input of 41 characters that takes more than TRIAL_MS marks a failed trial.
export const TRIAL_MS = 25;
// Long probes (about 2K and 20K characters): a polynomial pattern that is fine at 41 characters fails here.
export const LONG_TRIAL_MS = 50;
export const LONG_PROBES = [2000, 20000];
// Per-evaluation cap for a time-limited pattern. A safe match takes microseconds; a runaway one is killed at 50 ms.
export const CALL_MS = 50;
// Total vm time one hook process may spend evaluating time-limited patterns: 1 s, a fifth of the 5 s hook timeout, which
// leaves node start-up, file reads and the other hooks' work untouched. Once spent, the remaining time-limited
// evaluations are no-match without running. Classification trials are not charged to it.
export const BUDGET_MS = 1000;
// Bump when the trial changes, so cached verdicts from an older trial are not reused.
export const TRIAL_VERSION = 2;
export const TIMEOUT_LOG = 'regex-timeouts.jsonl';
export const TRIAL_FILE = 'regex-trials.json';
const REPS = 40;
const CACHE_MAX = 5000;
// Fixed inputs: a run of one character then a non-matching tail, which is what makes nested quantifiers explode.
const FIXED = ['a', '0', ' ', 'ab', 'a ', '-', '.'];

let ctx = null;
let spentMs = 0;
let disk = null; // sha1 -> 0|1, loaded on first need
const classCache = new Map(); // src -> { problem, re, vmRe, limited (undefined until classified) }

const nowMs = () => Number(process.hrtime.bigint()) / 1e6;
const getCtx = () => (ctx ||= vm.createContext({}));

// ---- static prefilter -------------------------------------------------------------------------------------------

// Parse a quantifier at src[i]: { len, min, unbounded } or null.
function quantAt(src, i) {
  const c = src[i];
  let q = null;
  if (c === '*') q = { len: 1, min: 0, unbounded: true };
  else if (c === '+') q = { len: 1, min: 1, unbounded: true };
  else if (c === '?') q = { len: 1, min: 0, unbounded: false };
  else if (c === '{') {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(i, i + 24));
    if (m) q = { len: m[0].length, min: Number(m[1]), unbounded: m[2] !== undefined && m[3] === '' };
  }
  if (q && src[i + q.len] === '?') q.len += 1; // lazy
  return q;
}

const overlap = (a, b) => !(a.lit !== undefined && b.lit !== undefined && a.lit !== b.lit);

// true: the pattern has no shape that can blow up (no trial needed). false: unsure (trial it). Conservative.
export function staticSafe(src) {
  try {
    const n = src.length;
    const stack = [{ q: false, alt: false }];
    let prev = null; // the last unbounded atom that nothing non-nullable has followed yet
    let i = 0;
    while (i < n) {
      const ch = src[i];
      let atom = null;
      if (ch === '\\') {
        const nx = src[i + 1];
        if (nx === undefined || /[1-9k]/.test(nx)) return false; // backreference or a dangling escape
        i += 2;
        if (nx === 'b' || nx === 'B') continue;
        atom = /[dDwWsSpPxucC0]/.test(nx) ? { cls: true } : { lit: nx.toLowerCase() };
      } else if (ch === '[') {
        let j = i + 1;
        if (src[j] === '^') j += 1;
        while (j < n && src[j] !== ']') j += src[j] === '\\' ? 2 : 1;
        if (j >= n) return false;
        i = j + 1;
        atom = { cls: true };
      } else if (ch === '.') { i += 1; atom = { cls: true }; }
      else if (ch === '(') {
        i += 1;
        if (src[i] === '?') {
          if (src[i + 1] === '<' && src[i + 2] !== '=' && src[i + 2] !== '!') { const e = src.indexOf('>', i); if (e < 0) return false; i = e + 1; }
          else i += src[i + 1] === '<' ? 3 : 2;
        }
        stack.push({ q: false, alt: false });
        continue;
      } else if (ch === ')') {
        if (stack.length < 2) return false;
        const g = stack.pop();
        i += 1;
        const q = quantAt(src, i);
        const inner = g.q || g.alt;
        if (q && src[i] !== '?' && inner) return false; // (a+)+, (a|aa)*
        if (q || inner) stack[stack.length - 1].q = true;
        atom = { cls: true };
      } else if (ch === '|') { stack[stack.length - 1].alt = true; prev = null; i += 1; continue; }
      else if (ch === '^' || ch === '$') { i += 1; continue; }
      else if (ch === '*' || ch === '+' || ch === '?') return false; // a quantifier with nothing before it
      else { i += 1; atom = { lit: ch.toLowerCase() }; }

      const q = quantAt(src, i);
      if (q) {
        i += q.len;
        stack[stack.length - 1].q = true;
        if (q.unbounded) {
          if (prev && overlap(prev, atom)) return false;
          prev = atom;
        } else if (q.min > 0) prev = null;
      } else prev = null;
    }
    return stack.length === 1;
  } catch { return false; }
}

// ---- on-disk trial verdicts -------------------------------------------------------------------------------------

const trialPath = () => join(stateDir(), TRIAL_FILE);
const trialKey = (src) => createHash('sha1').update(`${src}\u0000i\u0000${TRIAL_VERSION}`).digest('hex');

function loadDisk() {
  if (disk) return disk;
  disk = {};
  try {
    const j = JSON.parse(readFileSync(trialPath(), 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) disk = j;
  } catch { /* none yet, or unreadable: classify afresh */ }
  return disk;
}

function saveDisk(key, limited) {
  try {
    const d = loadDisk();
    if (Object.keys(d).length >= CACHE_MAX) disk = {};
    loadDisk()[key] = limited ? 1 : 0;
    const f = trialPath();
    const tmp = `${f}.${process.pid}.tmp`;
    try { writeFileSync(tmp, JSON.stringify(disk)); renameSync(tmp, f); } catch (e) { try { unlinkSync(tmp); } catch { /* none */ } throw e; }
  } catch { /* fail open: the verdict stays in memory for this process */ }
}

// ---- trial ------------------------------------------------------------------------------------------------------

function seedsFor(src) {
  const seeds = new Set(FIXED);
  for (const c of src) { if (/[a-z0-9]/i.test(c)) seeds.add(c); if (seeds.size >= FIXED.length + 6) break; }
  return [...seeds];
}
const longInput = (seed, chars) => `${seed.repeat(Math.ceil(chars / seed.length)).slice(0, chars)}!`;

function vmRegex(e) {
  if (!e.vmRe) { const c = getCtx(); c.src = e.src; e.vmRe = vm.runInContext('new RegExp(src, "i")', c); c.re = e.vmRe; try { vm.runInContext('re.test("")', c); } catch { /* the warm-up (compile) is best effort */ } }
  return e.vmRe;
}

// One pass over every probe: true when any probe is interrupted. The regex is compiled and warmed outside the timed window.
function trialOnce(e) {
  const c = getCtx();
  c.re = vmRegex(e);
  const probes = [];
  const seeds = seedsFor(e.src);
  for (const s of seeds) probes.push([`${s.repeat(REPS)}!`, TRIAL_MS]);
  for (const chars of LONG_PROBES) for (const s of seeds) probes.push([longInput(s, chars), LONG_TRIAL_MS]);
  for (const [input, ms] of probes) {
    c.input = input;
    try { vm.runInContext('re.test(input)', c, { timeout: ms }); } catch (err) {
      if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return true;
    }
  }
  return false;
}

// A "limited" verdict needs two consecutive failed trials. A trial that cannot run is treated as safe (fail open).
function trial(e) {
  try { return trialOnce(e) && trialOnce(e); } catch { return false; }
}

function compile(src) {
  if (typeof src !== 'string') return { src, problem: 'is not a string', re: null, vmRe: null, limited: false };
  const hit = classCache.get(src);
  if (hit) return hit;
  let e;
  try { e = { src, problem: null, re: new RegExp(src, 'i'), vmRe: null, limited: undefined }; } catch (err) {
    e = { src, problem: `does not compile: ${err.message}`, re: null, vmRe: null, limited: false };
  }
  if (classCache.size > 2000) classCache.clear();
  classCache.set(src, e);
  return e;
}

// Fill e.limited: the prefilter, then the disk verdict, then a trial (persisted). Only called when about to evaluate.
function classify(e) {
  if (e.limited !== undefined || !e.re) return e;
  if (staticSafe(e.src)) { e.limited = false; return e; }
  const key = trialKey(e.src);
  const d = loadDisk();
  if (key in d) { e.limited = d[key] === 1; return e; }
  e.limited = trial(e);
  saveDisk(key, e.limited);
  return e;
}

// null when the source compiles, else a short reason an operator can act on. No length limit, no timing judgement, no trial.
export const regexProblem = (src) => compile(src).problem;

// A pattern written in JSON that holds a control character no author means: JSON reads \b as a backspace (U+0008) and \f as a
// form feed, so a word boundary typed as \b arrives as a character that never occurs in prose, the pattern compiles, and the
// rule never fires (two operator rules were silent this way). Tab, line feed and carriage return are allowed: a pattern may
// mean them. null when clean, else { index, code, reason } where reason names the character and the fix. Not a length or
// timing judgement, and it never changes how a loaded rule runs: lint and add use it.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001A\u001C-\u001F\u007F]/; // ESC (U+001B) is left out: it is how a pattern finds terminal colour codes, and no lost backslash makes one
export function controlCharProblem(src) {
  const m = typeof src === 'string' ? CONTROL.exec(src) : null;
  if (!m) return null;
  const code = m[0].charCodeAt(0);
  const hex = 'U+' + code.toString(16).toUpperCase().padStart(4, '0');
  if (code === 0x08) return { index: m.index, code, reason: `has a backspace character (${hex}) at position ${m.index}: JSON turns \\b into one, so the pattern cannot match. Fix: write \\\\b in standing-rules.json (the regex word boundary), or \\b with --when on the command line` };
  if (code === 0x0c) return { index: m.index, code, reason: `has a form feed character (${hex}) at position ${m.index}: JSON turns \\f into one. Fix: write \\\\f in standing-rules.json if a form feed is meant, else remove it` };
  return { index: m.index, code, reason: `has a control character (${hex}) at position ${m.index}. Fix: remove it; a regex escape such as \\\\d is written with a doubled backslash in JSON` };
}

// true when the pattern compiles but fails the slow-input trial: it runs with a time limit, and is shown as such. This runs
// the (cached) classification; the hooks never call it on the load path, only the CLI's marker and the lint warnings do.
export const timeLimited = (src) => { const e = compile(src); return e.re ? classify(e).limited : false; };

// The compiled, case-insensitive RegExp, or null when it does not compile. No trial.
export const compileSource = (src) => compile(src).re;

// `where` names the field in the telemetry row, e.g. "rule fl-x when" or "knowledge my-rec triggers[0].match".
function logTimeout(src, subject, where, reason, ms) {
  appendLog(TIMEOUT_LOG, {
    ts: new Date().toISOString(),
    where: String(where || ''),
    pattern_chars: String(src).length,
    pattern_sha1: createHash('sha1').update(String(src)).digest('hex').slice(0, 10),
    input_chars: String(subject ?? '').length,
    reason, // 'timeout' (the per-call cap), 'budget' (the per-hook budget was already spent) or 'error' (a direct test threw)
    ms: Math.round(ms * 10) / 10,
  });
}

// Does `src` (case-insensitive) match `subject`? false for a pattern that does not compile. A safe pattern is a direct
// RegExp.test; a time-limited one runs in a vm under CALL_MS and the hook budget, and counts as no match when it hits either.
export function regexTest(src, subject, where) {
  const e = compile(src);
  if (!e.re) return false;
  const s = String(subject ?? '');
  classify(e);
  if (!e.limited) {
    try { return e.re.test(s); } catch { logTimeout(src, s, where, 'error', 0); return false; }
  }
  const left = BUDGET_MS - spentMs;
  if (left < 1) { logTimeout(src, s, where, 'budget', 0); return false; }
  const cap = Math.min(CALL_MS, left);
  const t0 = nowMs();
  try {
    const x = getCtx();
    x.re = vmRegex(e);
    x.input = s;
    const hit = vm.runInContext('re.test(input)', x, { timeout: Math.max(1, Math.floor(cap)) });
    spentMs += nowMs() - t0;
    return hit === true;
  } catch (err) {
    const ms = nowMs() - t0;
    spentMs += ms;
    if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') logTimeout(src, s, where, 'timeout', ms);
    return false;
  }
}

// Test hook: clear the classification cache, the loaded disk verdicts and the spent budget (a new hook process starts at zero).
export function resetRegexSafety() { classCache.clear(); disk = null; spentMs = 0; }
