#!/usr/bin/env node
// Refit config/plan-weights.json from the operator's own data (0.31.47).
//
//   node calibrate-weights.mjs [--apply] [--json] [--projects <dir>] [--samples <file>] [--since <ISO date>] [--days <n>] [--boot <n>]
//
// Inputs: (1) official weekly-% readings: state/plan-meter-samples.jsonl (the get_usage sampler, hooks/plan-meter-sample.mjs,
// and the old statusLine lines) plus every get_usage result found in the transcripts under <claude dir>/projects, deduplicated;
// (2) token sums from ALL local transcripts (main, subagents, workflows), requests deduplicated by requestId|message id with
// the field-wise max of their usage. Model: weekly % = sum over model families of b_f * (Sonnet-priced plan units used by
// that family since the window opened), OLS without intercept. Sonnet is the baseline, so weight_f = b_f / b_sonnet and
// units per 1% = 1 / b_sonnet. Intervals are 90% bootstrap intervals over readings (a rough guide: readings inside a window
// are serially correlated). Unit pricing and the cache-read factor are the ones in plan-weights.json, so the weights are
// only valid for that factor.
//
// Windows the fit cannot explain are left out: a window whose meter went DOWN by more than 2 points (a reset the card does
// not show, as in September 2026), and, after a first fit, a window whose residual is far above the others'.
// Accounts (0.31.59): a sample tagged with its account (`acct`, hooks/lib/account.mjs) belongs to that account's weekly meter, and each
// account has its own plan. Only when TWO OR MORE accounts have tagged samples is the units per 1% fitted PER ACCOUNT over that account's
// readings and the requests made while it was signed in (the account history), with the model weights in force held fixed. Only windows that
// opened after the history begins are used. A window that holds a span whose switch time is unknown is left out and counted as unattributed.
// What --apply does (0.36.21):
//   Model weights: written by --apply itself, only when the range comes from whole weekly windows (at least MIN_RANGE_WINDOWS), it leaves
//   out the weight in force, the model has at least MIN_USE_SHARE of a window's units in at least MIN_USE_WINDOWS windows, no transcript
//   was left unread, and the weight is above zero.
//   Never from mixed model generations: when the fitted windows hold two generations of any model in the fit (say opus 5.5 and
//   5.6; Sonnet, the baseline, too), every weight that would have been written is stored as a proposal instead, since one fit
//   gives them all; --accept weight:<model> puts one in force. The generation is the version in the model id.
//   Units per 1% (the default and each account's): --apply only stores a proposal (<state root>/state/plan-weights-proposal.json);
//   --accept <figures> puts exactly the stored values in force. It refuses, writing nothing, with no proposal, for a figure not in it,
//   when the value in force changed since (for a limit, also when a model weight did), or after 14 days. A run that changes a weight
//   stores no limit proposal.
// Lasting change (0.36.21): for when the limit itself changed. Each weekly window gets a figure of its own. It counts with MIN_WINDOW_READINGS
// readings and the meter at MIN_WINDOW_PCT, and not if it opened before a known limit change (option claude_accounts, limitChanges) or its
// samples name another plan than the newest window's. When the latest 3 or more counting windows, opened after the date of the figure in
// force, all lie on one side of it, outside its interval and more than 5% away, the MEDIAN of the latest 3 is PROPOSED (interval: their lowest
// and highest); accepting it keeps the old entry under `previous`. A hand-set figure is replaced only this way.
// A limit is fitted only over the windows that opened since the latest change of limit: a lasting one or one declared in claude_accounts
// (limitChanges). With fewer than MIN_LASTING_WINDOWS such windows nothing is proposed and the output says so.
// Output: one line per model and account: kept, changed or proposed, with the reason in one sentence; the same in --json.
// --days <n> (default 60; 0 = all) skips transcripts not modified in n days. Default: print the fit and what --apply would do.
// --apply writes changed model weights to <state root>/config/plan-weights.json (or the old top-level <state root>/plan-weights.json when only that
// exists; the per-user file read by hooks/lib/plan-allowance.mjs). --accept <figures> (default, account:<first 8 characters>; comma list) puts stored limits in force. --help prints this usage.

import { readFileSync, writeFileSync, readdirSync, renameSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { join, relative, basename, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readLines, readLinesCounted } from './lib/read-lines.mjs';
import { claudeDir, stateRootPath, stateRoot, configFilePath, classifyModel } from '../hooks/lib/context.mjs';
import { planWeights, unitsPerPercentFor, weeklyLimitAt } from '../hooks/lib/plan-allowance.mjs';
import { parseUsage, readSampleLines } from '../hooks/lib/plan-meter.mjs';
import { currentAccount, accountHistory, accountAt, uncertainSpans, configuredAccounts } from '../hooks/lib/account.mjs';

const H = 3600e3;
const WEEK = 7 * 86_400_000;
export const FAMILIES = ['sonnet', 'opus', 'haiku', 'fable'];
const SATURATED = 97; // readings at or above this are clipped by the limit, so they say nothing about the scale
const MIN_ROWS = 8;

// --- Reading the data ----------------------------------------------------------------------------------------------

// `gaps` collects the folders that could not be listed. A transcripts folder that does not exist at all (`root`) is no gap: there is
// nothing to read.
function walk(dir, out = [], gaps = [], root = true) {
  let es = [];
  try { es = readdirSync(dir, { withFileTypes: true }); } catch (e) {
    if (!(root && e && e.code === 'ENOENT')) gaps.push({ file: dir, reason: `folder could not be listed: ${reasonOf(e)}` });
    return out;
  }
  for (const e of es) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out, gaps, false);
    else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

// The reason, without the path Node puts in its messages: the error code and the call that failed (EPERM, open).
const reasonOf = (e) => (e && e.code ? `${e.code}${e.syscall ? ` (${e.syscall})` : ''}` : String((e && e.message) || e).replace(/'[^']*'/g, "''"));

const aliasCache = new Map();
function familyOf(model) {
  let a = aliasCache.get(model);
  if (a === undefined) {
    const c = classifyModel(model);
    a = c.known && FAMILIES.includes(c.alias) ? c.alias : '';
    aliasCache.set(model, a);
  }
  return a;
}

// The generation of a request: the version that follows the alias in its model id ('claude-opus-5-6[1m]' is 5.6), else the whole id.
// No generation is named here, so the next one is told apart without a change.
export function generationOf(model, alias) {
  const m = String(model).toLowerCase().match(new RegExp(`${alias}-(\\d{1,2})(?:-(\\d{1,2})(?!\\d))?(?!\\d)`));
  return m ? [m[1], m[2]].filter((x) => x !== undefined).join('.') : String(model);
}

const FIELDS = ['in', 'out', 'cw5', 'cw1', 'cr'];

// One line of a transcript into `recs` (requests) and `readings`. Returns false for a line that was looked at and is not valid JSON.
function takeLine(l, uses, recs, readings) {
  if (!l) return true;
  const isAsst = l.includes('"output_tokens"');
  const isUse = l.includes('get_usage');
  const isRes = !isAsst && uses.size > 0 && l.includes('"tool_result"');
  if (!isAsst && !isUse && !isRes) return true;
  let o;
  try { o = JSON.parse(l); } catch { return false; }
  if (!o || typeof o !== 'object') return true;
  const content = o.message && Array.isArray(o.message.content) ? o.message.content : null;
  if (isUse && content) {
    for (const b of content) if (b && b.type === 'tool_use' && /get_usage$/.test(String(b.name || ''))) uses.set(b.id, o.timestamp);
  }
  if (isRes && content) {
    for (const b of content) {
      if (!b || b.type !== 'tool_result' || !uses.has(b.tool_use_id)) continue;
      const r = parseUsage(b.content);
      if (!r) continue;
      const t = Date.parse(uses.get(b.tool_use_id) || o.timestamp);
      if (Number.isFinite(t)) readings.push({ t, weekly: r.weekly, fable: r.fable, fiveHour: r.fiveHour, resetMs: r.weeklyResetsAt ? Date.parse(r.weeklyResetsAt) : NaN, source: 'transcript' });
    }
  }
  if (isAsst && o.type === 'assistant') {
    const m = o.message;
    if (!m || !m.usage || !m.model || m.model === '<synthetic>') return true;
    const u = m.usage;
    const cc = u.cache_creation || {};
    const cw1 = cc.ephemeral_1h_input_tokens || 0;
    const cw5 = cc.ephemeral_5m_input_tokens || (cw1 ? 0 : (u.cache_creation_input_tokens || 0));
    const r = { t: Date.parse(o.timestamp), m: m.model, in: u.input_tokens || 0, out: u.output_tokens || 0, cw5, cw1, cr: u.cache_read_input_tokens || 0 };
    if (!Number.isFinite(r.t)) return true;
    const key = `${o.requestId || ''}|${m.id || o.uuid}`;
    const p = recs.get(key);
    if (!p) recs.set(key, r);
    else {
      for (const k of FIELDS) if (r[k] > p[k]) p[k] = r[k];
      if (r.t < p.t) p.t = r.t;
    }
  }
  return true;
}

// One pass over every transcript: { reqs: [{t, fam, in, out, cw5, cw1, cr}] sorted, readings: [...], files, gaps, invalidLines }.
// A reading from a transcript is the get_usage result: { t, weekly, fable, fiveHour, resetMs, source: 'transcript' }.
// `days` > 0 skips transcripts not modified in that many days (a weekly window is 7 days, so older files cannot matter to a
// recent fit and the scan of a large history takes many minutes). That cut-off is not a gap.
// Transcripts are read line by line (scripts/lib/read-lines.mjs), so a file of any size is counted in full. Nothing is skipped without
// a word (0.36.21): a folder that cannot be listed, a file whose date cannot be read (with `days`), or one that cannot be opened or
// read to its end is a gap, { file, session, reason }, in `gaps`; a fit made with gaps is not applied (main). A line that is not valid
// JSON is skipped as before and counted per file in `invalidLines` ({ file, session, count }); the unfinished last line of a session
// that is still running (no final newline) is normal and not counted.
// Test seams: `chunkBytes` (read size), `lineReader` (replaces readLines), `files` (a list instead of walking `projectsDir`).
export function scanTranscripts(projectsDir, { days = 0, chunkBytes, lineReader = readLines, files: given = null } = {}) {
  const recs = new Map();
  const readings = [];
  const gaps = [];
  const invalidLines = [];
  const rel = (p) => { const r = relative(projectsDir, p).split('\\').join('/'); return r === '' ? '.' : !r.startsWith('..') ? r : basename(p); };
  const where = (p) => ({ file: basename(p), session: rel(dirname(p)) });
  const cutoff = days > 0 ? Date.now() - days * 86_400_000 : 0;
  const listGaps = [];
  const all = given || walk(projectsDir, [], listGaps);
  for (const g of listGaps) gaps.push({ file: `${basename(g.file)}/`, session: rel(dirname(g.file)), reason: g.reason });
  const files = all.filter((f) => {
    if (!cutoff) return true;
    try { return statSync(f).mtimeMs >= cutoff; } catch (e) { gaps.push({ ...where(f), reason: `date could not be read: ${reasonOf(e)}` }); return false; }
  });
  for (const f of files) {
    const uses = new Map(); // tool_use id -> timestamp
    const info = {};
    let bad = 0;
    try {
      for (const l of lineReader(f, { chunkBytes, info })) {
        if (takeLine(l, uses, recs, readings) === false && !info.unterminated) bad += 1;
      }
    } catch (e) {
      gaps.push({ ...where(f), reason: `could not be read to its end: ${reasonOf(e)}` });
    }
    if (bad) invalidLines.push({ ...where(f), count: bad });
  }
  const reqs = [];
  for (const r of recs.values()) {
    const fam = familyOf(r.m);
    if (fam) reqs.push({ t: r.t, fam, gen: generationOf(r.m, fam), in: r.in, out: r.out, cw5: r.cw5, cw1: r.cw1, cr: r.cr });
  }
  reqs.sort((a, b) => a.t - b.t);
  return { reqs, readings, files: files.length, gaps, invalidLines };
}

// Readings from the samples file: the get_usage sampler's lines and the statusLine wrapper's (rate_limits.seven_day).
// Read line by line, whatever its size. A missing file is no readings; a file that cannot be read to its end is a gap, { file, session,
// reason }, pushed to `gaps` (when given) like a transcript, so main applies nothing.
export function readSamples(file, gaps = null) {
  const out = [];
  const unread = [];
  for (const line of readLinesCounted(file, { unread })) {
    if (!line.trim()) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    const t = Date.parse(j && j.ts);
    if (!Number.isFinite(t)) continue;
    if (j.source === 'get_usage' || typeof j.weekly_pct === 'number') {
      if (typeof j.weekly_pct !== 'number') continue;
      out.push({ t, weekly: j.weekly_pct, fable: j.fable_weekly_pct ?? null, fiveHour: j.five_hour_pct ?? null, resetMs: Date.parse(j.weekly_resets_at), source: 'samples', acct: typeof j.acct === 'string' && j.acct ? j.acct : null, plan: typeof j.plan === 'string' && j.plan ? j.plan : null });
    } else if (j.rate_limits && j.rate_limits.seven_day && typeof j.rate_limits.seven_day.used_percentage === 'number') {
      const ra = j.rate_limits.seven_day.resets_at;
      out.push({ t, weekly: j.rate_limits.seven_day.used_percentage, fable: null, fiveHour: null, resetMs: typeof ra === 'number' ? ra * 1000 : NaN, source: 'samples' });
    }
  }
  if (unread.length && Array.isArray(gaps)) gaps.push({ file: basename(file), session: 'plan-meter samples', reason: `could not be read to its end: ${unread[0].why}` });
  return out;
}

// Same reading from two places (the sampler's hook time vs the transcript's tool_use time): same values, same window, within 3 minutes.
export function dedupeReadings(list) {
  const sorted = [...list].sort((a, b) => a.t - b.t);
  const last = new Map();
  const out = [];
  for (const r of sorted) {
    const key = `${r.weekly}|${r.fable}|${r.fiveHour}|${Number.isFinite(r.resetMs) ? Math.round(r.resetMs / H) : ''}`;
    const prev = last.get(key);
    if (prev !== undefined && r.t - prev.t <= 3 * 60e3) {
      if (!prev.r.acct && r.acct) prev.r.acct = r.acct; // the copy that carries the account tag keeps it
      continue;
    }
    last.set(key, { t: r.t, r });
    out.push(r);
  }
  return out;
}

// --- The fit -------------------------------------------------------------------------------------------------------

function invert(A) {
  const n = A.length;
  const M = A.map((r, i) => { const x = new Float64Array(2 * n); for (let j = 0; j < n; j++) x[j] = r[j]; x[n + i] = 1; return x; });
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c];
    if (!Number.isFinite(d) || Math.abs(d) < 1e-300) return null;
    for (let j = 0; j < 2 * n; j++) M[c][j] /= d;
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c]; if (f) for (let j = 0; j < 2 * n; j++) M[r][j] -= f * M[c][j]; }
  }
  return M.map((r) => [...r.slice(n)]);
}

// OLS without intercept: { beta, rss, n } or null when singular.
export function ols(X, y) {
  const n = X.length;
  const p = X[0].length;
  const A = Array.from({ length: p }, () => new Float64Array(p));
  const b = new Float64Array(p);
  for (let i = 0; i < n; i++) for (let j = 0; j < p; j++) { b[j] += X[i][j] * y[i]; for (let k = 0; k < p; k++) A[j][k] += X[i][j] * X[i][k]; }
  const inv = invert(A);
  if (!inv) return null;
  const beta = new Array(p).fill(0);
  for (let j = 0; j < p; j++) for (let k = 0; k < p; k++) beta[j] += inv[j][k] * b[k];
  if (beta.some((v) => !Number.isFinite(v))) return null;
  let rss = 0;
  for (let i = 0; i < n; i++) { let f = 0; for (let j = 0; j < p; j++) f += beta[j] * X[i][j]; rss += (y[i] - f) ** 2; }
  return { beta, rss, n, p };
}

function priceOf() {
  const w = planWeights();
  const u = w.unit || {};
  const rho = typeof w.cacheReadFactor?.value === 'number' ? w.cacheReadFactor.value : 1;
  const k = (typeof u.inPerMTok === 'number' ? u.inPerMTok : 2) / 1e6;
  const out = typeof u.outRatio === 'number' ? u.outRatio : 5;
  const w5 = typeof u.w5 === 'number' ? u.w5 : 1.25;
  const w1 = typeof u.w1 === 'number' ? u.w1 : 2;
  const rd = (typeof u.readRatio === 'number' ? u.readRatio : 0.1) * rho;
  return { rho, units: (r) => (r.in + out * r.out + w5 * r.cw5 + w1 * r.cw1 + rd * r.cr) * k };
}

// Rows for the fit: one per weekly reading inside its window, with the Sonnet-priced units each family used since the window
// opened. Also the per-window verdicts. A window whose meter fell by more than 2 points is excluded.
export function buildRows(readings, reqs, { since = NaN } = {}) {
  const { units } = priceOf();
  const n = reqs.length;
  const t = new Float64Array(n);
  const cum = {};
  const cnt = {};
  for (const f of FAMILIES) { cum[f] = new Float64Array(n + 1); cnt[f] = new Float64Array(n + 1); }
  for (let i = 0; i < n; i++) {
    const r = reqs[i];
    t[i] = r.t;
    const u = units(r);
    for (const f of FAMILIES) { cum[f][i + 1] = cum[f][i] + (r.fam === f ? u : 0); cnt[f][i + 1] = cnt[f][i] + (r.fam === f ? 1 : 0); }
  }
  const gens = new Map(); // 'family gen' -> { fam, gen, n: requests before index i }
  reqs.forEach((r, i) => {
    if (!r.gen) return;
    const key = `${r.fam} ${r.gen}`;
    let g = gens.get(key);
    if (!g) gens.set(key, (g = { fam: r.fam, gen: r.gen, n: new Float64Array(n + 1) }));
    g.n[i + 1] = 1;
  });
  for (const g of gens.values()) for (let i = 0; i < n; i++) g.n[i + 1] += g.n[i];
  const lb = (x) => { let lo = 0; let hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < x) lo = m + 1; else hi = m; } return lo; };
  const byWin = new Map();
  for (const r of readings) {
    if (!Number.isFinite(r.resetMs) || !(r.weekly >= 0)) continue;
    if (Number.isFinite(since) && r.t < since) continue;
    const reset = Math.round(r.resetMs / H) * H;
    const start = reset - WEEK;
    if (r.t < start || r.t > reset + 60e3) continue;
    if (!byWin.has(reset)) byWin.set(reset, []);
    byWin.get(reset).push({ ...r, reset, start });
  }
  const rows = [];
  const windows = [];
  for (const [reset, list] of [...byWin].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => a.t - b.t);
    let max = -Infinity;
    let drop = null;
    for (const r of list) {
      if (max - r.weekly > 2 && !drop) drop = `meter went down ${max} -> ${r.weekly}`;
      if (r.weekly > max) max = r.weekly;
    }
    const w = { reset: new Date(reset).toISOString(), readings: list.length, used: 0, excluded: drop };
    windows.push(w);
    if (drop) continue;
    for (const r of list) {
      if (r.weekly < 1 || r.weekly >= SATURATED) continue;
      const i0 = lb(r.start);
      const i1 = lb(r.t);
      const U = {};
      const C = {};
      for (const f of FAMILIES) { U[f] = cum[f][i1] - cum[f][i0]; C[f] = cnt[f][i1] - cnt[f][i0]; }
      const G = {}; // the generations of each family behind this reading
      for (const g of gens.values()) if (g.n[i1] > g.n[i0]) (G[g.fam] ||= []).push(g.gen);
      rows.push({ t: r.t, y: r.weekly, win: reset, grp: reset, U, C, G, plan: r.plan || null });
      w.used += 1;
    }
  }
  return { rows, windows };
}

function solve(rows, fams) {
  const X = rows.map((r) => fams.map((f) => r.U[f]));
  const o = ols(X, rows.map((r) => r.y));
  if (!o || !(o.beta[0] > 0)) return null;
  return { o, weights: Object.fromEntries(fams.map((f, i) => [f, o.beta[i] / o.beta[0]])), upp: 1 / o.beta[0] };
}

function rng(seed) { // mulberry32: a fixed seed keeps the intervals the same run to run
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const quant = (a, p) => a[Math.min(a.length - 1, Math.max(0, Math.round(p * (a.length - 1))))];

// --- The weights: one rate per weekly window, a range from whole windows -------------------------------------------------
//
// A weekly window has a limit of its own (a plan change, a promotion, a step nobody announced), so a weight must not depend on one
// shared rate. Each window gets its own rate a_j: weekly % = a_j * (Sonnet units + sum of weight_f * units of family f), and the weights
// are the figures that fit all windows at once (the a_j are taken out exactly, so the error is a function of the weights alone).
// The range resamples whole windows with replacement, within each account (a window's readings are serially correlated, single readings
// are not independent: resampling them gave 1.75 to 1.80 where whole weeks gave 0.73 to 2.53). Each draw refits the weights.
//
// Too few windows for a range: a resample of k windows has C(2k-1, k) distinct outcomes: 10 for 3 windows, 35 for 4, 126 for 5. With
// fewer than 5 the 5% and 95% quantiles rest on a handful of resamples and mean nothing, so no range is printed and nothing is offered.
export const MIN_RANGE_WINDOWS = 5;
// Too little use to fit a model family. Measured 2026-12-14 on two accounts, files over 512 MB included: Sonnet and Opus carry most units,
// while haiku and fable are a few percent of a window at most or absent, and free fits gave haiku 7.18 and fable -0.98. A family can be fitted
// only when it is at least MIN_USE_SHARE of a window's units in at least MIN_USE_WINDOWS windows; otherwise it is held at its value in force.
// Why 5% in 5 windows at least: of the 13 real windows Opus is at least 21% in all 13, haiku 6% in one and at most 2.4% in the others,
// fable at most 0.7%. A family with this little use cannot be told apart from noise, so the rule keeps Opus free and holds haiku and fable.
export const MIN_USE_SHARE = 0.05;
export const MIN_USE_WINDOWS = 5;
const WEIGHT_MAX = 8;

const groupBy = (rows) => {
  const m = new Map();
  for (const r of rows) { const k = r.grp ?? r.win; if (!m.has(k)) m.set(k, { acct: r.acct || '', rows: [] }); m.get(k).rows.push(r); }
  return [...m.values()];
};

// Per family: its share of all units, and in how many windows it is at least MIN_USE_SHARE of that window's units (the window's last row holds the whole window).
export function useOf(rows, fams) {
  const last = new Map();
  for (const r of rows) {
    const k = r.grp ?? r.win;
    const t = fams.reduce((a, f) => a + r.U[f], 0);
    if (!last.has(k) || t > last.get(k).t) last.set(k, { t, U: r.U });
  }
  const out = {};
  for (const f of fams) {
    let sum = 0; let tot = 0; let windows = 0; const shares = [];
    for (const { t, U } of last.values()) { tot += t; sum += U[f]; if (t > 0) shares.push(Math.round(U[f] / t * 1000) / 1000); if (t > 0 && U[f] / t >= MIN_USE_SHARE) windows++; }
    out[f] = { share: tot > 0 ? sum / tot : 0, windows, shares: shares.sort((a, b) => b - a) };
  }
  return out;
}

// Per window, the sums the fit needs, kept once: with x = base + sum w_f u_f (base = Sonnet units plus the held families at their weights),
// the best rate is Sxy / Sxx and the window's squared error is Syy - Sxy^2 / Sxx, a function of the weights alone.
function windowSums(g, free, heldW) {
  const k = free.length;
  const s = { n: g.rows.length, yy: 0, by: 0, bb: 0, fy: new Array(k).fill(0), bf: new Array(k).fill(0), ff: Array.from({ length: k }, () => new Array(k).fill(0)) };
  for (const r of g.rows) {
    const b = r.U.sonnet + Object.keys(heldW).reduce((a, f) => a + heldW[f] * r.U[f], 0);
    s.yy += r.y * r.y; s.by += b * r.y; s.bb += b * b;
    for (let i = 0; i < k; i++) {
      const ui = r.U[free[i]];
      s.fy[i] += ui * r.y; s.bf[i] += b * ui;
      for (let j = 0; j < k; j++) s.ff[i][j] += ui * r.U[free[j]];
    }
  }
  return s;
}
function errorAt(sums, v) {
  const k = v.length;
  let e = 0;
  for (const s of sums) {
    let sxy = s.by; let sxx = s.bb;
    for (let i = 0; i < k; i++) {
      sxy += v[i] * s.fy[i]; sxx += 2 * v[i] * s.bf[i];
      for (let j = 0; j < k; j++) sxx += v[i] * v[j] * s.ff[i][j];
    }
    e += sxy > 0 && sxx > 0 ? s.yy - sxy * sxy / sxx : s.yy; // a rate cannot be negative
  }
  return e;
}

// The weights that minimise the summed error over the windows, each window's rate taken out exactly. Not alternating between rates and
// weights: Opus use moves with Sonnet use inside a window, so each round moved the weight a tiny step and the result stayed near its start.
// Search: a coarse grid over 0..WEIGHT_MAX, then a joint pattern search (all combined +-step moves) from the best grid points and from `hint`.
function minimise(sums, k, hint) {
  const per = k === 1 ? 81 : k === 2 ? 17 : k === 3 ? 9 : 5;
  const pts = [];
  const idx = new Array(k).fill(0);
  for (;;) {
    const v = idx.map((i) => WEIGHT_MAX * i / (per - 1));
    pts.push({ v, e: errorAt(sums, v) });
    let d = 0;
    while (d < k && ++idx[d] === per) idx[d++] = 0;
    if (d === k) break;
  }
  pts.sort((a, b) => a.e - b.e);
  const starts = pts.slice(0, 3).map((p) => p.v);
  if (hint) starts.push(hint.map((x) => Math.min(WEIGHT_MAX, Math.max(0, x))));
  const dirs = [];
  const total = 3 ** k;
  for (let c = 0; c < total; c++) { const d = []; let q = c; for (let i = 0; i < k; i++) { d.push((q % 3) - 1); q = Math.floor(q / 3); } if (d.some((x) => x)) dirs.push(d); }
  let best = null;
  for (const s0 of starts) {
    let v = s0; let e = errorAt(sums, v); let step = WEIGHT_MAX / (per - 1);
    while (step > 1e-5) {
      let moved = false;
      for (const d of dirs) {
        const u = v.map((x, i) => Math.min(WEIGHT_MAX, Math.max(0, x + d[i] * step)));
        const eu = errorAt(sums, u);
        if (eu < e - 1e-12) { v = u; e = eu; moved = true; }
      }
      if (!moved) step /= 2;
    }
    if (!best || e < best.e) best = { v, e };
  }
  return best;
}

function fitSums(sums, free, hint) {
  const best = minimise(sums, free.length, hint);
  return { w: Object.fromEntries(free.map((f, i) => [f, best.v[i]])), rss: best.e, n: sums.reduce((a, s) => a + s.n, 0), sums };
}

// { weights: {family: weight} for the free families, intervals: {family: [lo, hi] | null}, held: {family: reason}, windows, use, rms }.
export function fitWeights(rows, { boot = 400, current = planWeights() } = {}) {
  const fams = FAMILIES.filter((f) => rows.reduce((s, r) => s + r.U[f], 0) > 0);
  const use = useOf(rows, fams);
  const heldW = {}; const held = {}; const free = [];
  for (const f of fams) {
    if (f === 'sonnet') continue;
    if (use[f].windows >= MIN_USE_WINDOWS) { free.push(f); continue; }
    heldW[f] = typeof current.models?.[f]?.weight === 'number' ? current.models[f].weight : 1;
    held[f] = `too little use (${(use[f].share * 100).toFixed(1)}% of units; at least ${MIN_USE_SHARE * 100}% in ${use[f].windows} of ${MIN_USE_WINDOWS} windows needed)`;
  }
  const groups = groupBy(rows);
  const windows = groups.length;
  if (!free.length) return { weights: {}, intervals: {}, held, heldW, windows, use, rms: null, free };
  const sumsOf = groups.map((g) => ({ acct: g.acct, s: windowSums(g, free, heldW) }));
  const base = fitSums(sumsOf.map((x) => x.s), free, null); // the weight in force is not a start: the result must not depend on it
  const intervals = Object.fromEntries(free.map((f) => [f, null]));
  if (windows >= MIN_RANGE_WINDOWS) {
    const strata = new Map();
    for (const g of sumsOf) { if (!strata.has(g.acct)) strata.set(g.acct, []); strata.get(g.acct).push(g.s); }
    const rand = rng(20261214);
    const draws = Object.fromEntries(free.map((f) => [f, []]));
    for (let b = 0; b < boot; b++) {
      const smp = [];
      for (const list of strata.values()) for (let i = 0; i < list.length; i++) smp.push(list[Math.floor(rand() * list.length)]);
      const r = fitSums(smp, free, free.map((f) => base.w[f]));
      for (const f of free) draws[f].push(r.w[f]);
    }
    for (const f of free) if (draws[f].length >= 20) { draws[f].sort((x, y) => x - y); intervals[f] = [quant(draws[f], 0.05), quant(draws[f], 0.95)]; }
  }
  return { weights: base.w, intervals, held, heldW, windows, use, rms: Math.sqrt(base.rss / Math.max(1, base.n - groups.length - free.length)), free };
}

// The latest limit change (ms) among `changes` that is already past, or NaN. Option claude_accounts, limitChanges.
export function lastChangeOf(changes, now = Date.now()) {
  const past = (Array.isArray(changes) ? changes : []).filter((c) => Number.isFinite(c) && c <= now);
  return past.length ? Math.max(...past) : NaN;
}
// What a fit knows of a declared limit change: { from (ISO), windows (weekly windows that opened after it), firstWindow (ISO, when the first
// of them opened), need, short }. `short`: fewer windows than MIN_LASTING_WINDOWS, so no limit is proposed.
// Only COUNTING windows are measured weeks (windowFigures: enough readings, enough of the meter used, one plan): a week that has only just
// begun is not one. `readings`: the readings those windows hold, so the printed line agrees with the count.
function sinceChangeOf(chg, rows) {
  const figs = windowFigures(rows, { changes: [chg] }).filter((w) => w.counts);
  return { from: new Date(chg).toISOString(), windows: figs.length, readings: figs.reduce((s, w) => s + w.readings, 0), firstWindow: figs.length ? figs[0].opened : null, need: MIN_LASTING_WINDOWS, short: figs.length < MIN_LASTING_WINDOWS };
}

// The fit over rows: { n, windows, rms, models: {alias: {weight, interval, readings, calls, held?}}, rangeWindows, upp: {value, interval, windows, noRange}, ... }.
// `uppFrom` (ms): the units per 1% is then fitted over the windows that opened at or after it only (the figure in force came from a lasting
// change, so weeks from before it must not pull it back). The units per 1% is fitted at the weights in force. `prebuilt` ({rows, windows}):
// the rows of several accounts, each already scoped to its account (the weights are then fitted over all of them, windows resampled per account).
export function fit(readings, reqs, { boot = 400, since = NaN, uppFrom = NaN, changes = [], prebuilt = null, current = planWeights() } = {}) {
  let { rows, windows } = prebuilt || buildRows(readings, reqs, { since });
  // a window the others cannot explain: residual far above the rest (after a first fit)
  for (let pass = 0; pass < 2 && !prebuilt; pass++) {
    const fams0 = FAMILIES.filter((f) => rows.reduce((s, r) => s + r.U[f], 0) > 0);
    if (rows.length < MIN_ROWS || !fams0.includes('sonnet')) break;
    const s = solve(rows, fams0);
    if (!s) break;
    const wins = [...new Set(rows.map((r) => r.win))];
    const rmsOf = (w) => {
      const rs = rows.filter((r) => r.win === w);
      return Math.sqrt(rs.reduce((a, r) => a + (r.y - fams0.reduce((q, f, i) => q + s.o.beta[i] * r.U[f], 0)) ** 2, 0) / rs.length);
    };
    const rms = wins.map((w) => ({ w, rms: rmsOf(w) }));
    if (rms.length < 3) break;
    const sorted = rms.map((x) => x.rms).sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    const bad = rms.filter((x) => x.rms > Math.max(3, 4 * med));
    if (!bad.length) break;
    for (const b of bad) {
      const w = windows.find((x) => Date.parse(x.reset) === b.w);
      if (w) { w.excluded = `residual ${b.rms.toFixed(1)} points against a median of ${med.toFixed(1)}`; w.used = 0; }
    }
    rows = rows.filter((r) => !bad.some((b) => b.w === r.win));
  }
  if (rows.length < MIN_ROWS) return { n: rows.length, windows, enough: false };
  const fams = FAMILIES.filter((f) => rows.reduce((s, r) => s + r.U[f], 0) > 0);
  if (!fams.includes('sonnet')) return { n: rows.length, windows, enough: false };
  const fw = fitWeights(rows, { boot, current });
  const calls = (f) => groupBy(rows).reduce((s, g) => s + Math.max(...g.rows.map((r) => r.C[f])), 0);
  const models = {};
  for (const f of fams) {
    const common = { readings: rows.filter((r) => r.U[f] > 0).length, calls: calls(f), use: fw.use[f] };
    if (f === 'sonnet') models[f] = { weight: 1, interval: null, ...common };
    else if (fw.held[f]) models[f] = { weight: fw.heldW[f], interval: null, held: fw.held[f], ...common };
    else models[f] = { weight: fw.weights[f], interval: fw.intervals[f], ...common };
  }
  for (const f of fams) {
    const gens = [...new Set(rows.flatMap((r) => r.G?.[f] || []))].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    if (gens.length) models[f].generations = gens;
  }
  let upp = null;
  if (!prebuilt) {
    // Only the windows since the latest change of limit: a lasting one (uppFrom) or one the user declared (changes).
    const chg = lastChangeOf(changes);
    const cut = Math.max(Number.isFinite(uppFrom) ? uppFrom : -Infinity, Number.isFinite(chg) ? chg : -Infinity);
    const since = Number.isFinite(cut) ? rows.filter((r) => r.win - WEEK >= cut) : rows;
    const fr = fitRate(since, { boot });
    upp = fr || { value: null, interval: null, windows: 0, noRange: true }; // too few rows since: nothing to compare with
    const declared = Number.isFinite(chg) && !(Number.isFinite(uppFrom) && uppFrom > chg);
    if (declared) upp.sinceChange = sinceChangeOf(chg, since);
  }
  return {
    n: rows.length,
    enough: true,
    windows,
    rms: fw.rms,
    rangeWindows: fw.windows,
    models,
    upp,
    omitted: FAMILIES.filter((f) => !fams.includes(f)),
    perWindow: windowFigures(rows, { changes }),
  };
}

// --- Units per 1% ---------------------------------------------------------------------------------------------------------

// y = x / upp with x the plan units since the window opened (model weights in force, Sonnet-priced), no intercept: upp = sum(x^2) / sum(xy).
// The range resamples whole weekly windows with replacement. { value, interval (90%; null with fewer than MIN_RANGE_WINDOWS windows),
// n, windows, noRange } or null when there are too few rows.
export function fitRate(rows, { boot = 400 } = {}) {
  const wt = (f) => (typeof planWeights().models?.[f]?.weight === 'number' ? planWeights().models[f].weight : 1);
  const pts = rows.map((r) => ({ g: r.grp ?? r.win, x: FAMILIES.reduce((a, f) => a + wt(f) * r.U[f], 0), y: r.y })).filter((q) => q.x > 0);
  if (pts.length < MIN_ROWS) return null;
  const upp = (a) => {
    let sxy = 0; let sxx = 0;
    for (const q of a) { sxy += q.x * q.y; sxx += q.x * q.x; }
    return sxy > 0 ? sxx / sxy : null;
  };
  const value = upp(pts);
  if (!(value > 0)) return null;
  const byG = new Map();
  for (const q of pts) { if (!byG.has(q.g)) byG.set(q.g, []); byG.get(q.g).push(q); }
  const wins = [...byG.values()];
  if (wins.length < MIN_RANGE_WINDOWS) return { value, interval: null, n: pts.length, windows: wins.length, noRange: true };
  const rand = rng(20261120);
  const draws = [];
  for (let b = 0; b < boot; b++) {
    const smp = [];
    for (let i = 0; i < wins.length; i++) smp.push(...wins[Math.floor(rand() * wins.length)]);
    const v = upp(smp);
    if (v > 0) draws.push(v);
  }
  draws.sort((x, y) => x - y);
  return { value, interval: draws.length >= 20 ? [quant(draws, 0.05), quant(draws, 0.95)] : null, n: pts.length, windows: wins.length, noRange: draws.length < 20 };
}

// --- One figure per weekly window, and the lasting-change rule ---------------------------------------------------------------

// A window can carry a figure only with enough readings and enough of the meter used. Measured on the 10 windows of two accounts that reached
// 50% and did not straddle a limit change (2026-12-14, files over 512 MB included): a window's figure is carried by its highest readings, because the meter is a whole
// number of points, so a reading at 10% is off by up to 5% of itself and one at 50% by 1%. Cut at 30% of the meter, a window's figure strays
// up to 7.1% from its full value (median 3.6%); at 40% up to 4.8% (median 2.4%); at 50% median 1.8%, up to 4.8%. MIN_WINDOW_PCT is the highest reading a
// window must reach. Once it does, the number of readings hardly matters: 2 readings, the highest one included, stay within 1.5% of the
// full figure (random picks, 300 each); the first 12 readings of a window, all at the low end, do not (median 3.3%, up to 5.8%). MIN_WINDOW_READINGS = 3
// is the smallest count that leaves a second reading to check the highest one against. (An earlier guess of 8 was wrong: the windows
// that gave 11.7 and 11.9 with 6 and 7 readings opened before the account's limit change of 2026-11-26, which is why they were low.)
export const MIN_WINDOW_READINGS = 3;
export const MIN_WINDOW_PCT = 50;
// Windows that must ALL lie on the same side, outside the interval in force, before a lasting change is applied. One or two odd weeks
// (a holiday, a promotion, a changed mix) must never move the figure.
export const MIN_LASTING_WINDOWS = 3;
// A window disagrees with the figure in force only when it lies outside its interval AND more than this far from it (as a share of the figure).
// An interval is a bootstrap over readings and says how well the figure fits the weeks it came from, not how far one ordinary week strays
// from it: the shipped figure's interval is 0.7% wide, so an ordinary week already lies outside it. Real weeks do scatter: one account's six
// windows before its latest change gave 26.8 to 30.7 (2026-12-14 data, large transcripts included), so the margin only removes the smallest differences and the rule's
// protection is the run of 3 windows that must all lie on one side.
export const MIN_DISAGREEMENT = 0.05;
export const KEEP_PREVIOUS = 5;

// One figure per weekly window of `rows` (those of buildRows, already scoped): [{ reset, opened, readings, max, value, otherLimit, counts }],
// oldest first. A window measures another limit than today's, and does not count, when it opened before a known limit change that is
// already past (`changes`: the times in ms, option claude_accounts, limitChanges; not only when the change falls inside the window), or
// when its meter samples name another plan than the newest window's last sample does (or two plans inside the window). `now`: ms.
export function windowFigures(rows, { changes = [], now = Date.now() } = {}) {
  const wt = (f) => (typeof planWeights().models?.[f]?.weight === 'number' ? planWeights().models[f].weight : 1);
  const by = new Map();
  for (const r of rows) {
    const x = FAMILIES.reduce((a, f) => a + wt(f) * r.U[f], 0);
    if (!(x > 0)) continue;
    if (!by.has(r.win)) by.set(r.win, []);
    by.get(r.win).push({ r, x });
  }
  const out = [];
  const sorted = [...by].sort((a, b) => a[0] - b[0]);
  const latestPlan = sorted.length ? sorted[sorted.length - 1][1].map((p) => p.r).filter((r) => r.plan).sort((a, b) => a.t - b.t).pop()?.plan || null : null;
  for (const [win, pts] of sorted) {
    let sxy = 0; let sxx = 0; let max = 0;
    for (const { r, x } of pts) { sxy += x * r.y; sxx += x * x; if (r.y > max) max = r.y; }
    const plans = new Set(pts.map((p) => p.r.plan).filter(Boolean));
    const otherPlan = plans.size > 1 || (latestPlan !== null && plans.size === 1 && !plans.has(latestPlan));
    const otherLimit = otherPlan || changes.some((c) => c > win - WEEK && c <= now);
    const w = { reset: new Date(win).toISOString(), opened: new Date(win - WEEK).toISOString(), readings: pts.length, max, value: sxy > 0 ? sxx / sxy : null, otherLimit };
    w.counts = w.value > 0 && w.readings >= MIN_WINDOW_READINGS && w.max >= MIN_WINDOW_PCT && !otherLimit;
    out.push(w);
  }
  return out;
}

// The figure in force as the rule sees it: { value, interval, date, status, ... } -> { value, lo, hi, openedAfter, handSet, entry }.
function inForce(cur) {
  const value = cur && cur.value > 0 ? cur.value : null;
  const iv = cur && Array.isArray(cur.interval) && cur.interval.length === 2 && cur.interval.every(Number.isFinite) ? cur.interval : null;
  const d = cur && cur.date ? Date.parse(cur.date) : NaN;
  return {
    value,
    lo: iv ? Math.min(iv[0], value * (1 - MIN_DISAGREEMENT)) : value * (1 - MIN_DISAGREEMENT), // a window disagrees below this ...
    hi: iv ? Math.max(iv[1], value * (1 + MIN_DISAGREEMENT)) : value * (1 + MIN_DISAGREEMENT), // ... or above this: outside the interval AND past the margin
    after: Number.isFinite(d) ? d : -Infinity,
    handSet: !!(cur && cur.status !== undefined && cur.status !== 'measured'),
  };
}

// A figure set by hand (or any status but "measured") is not replaced by the "tighter interval" way: only the lasting-change rule can.
export const isHandSet = (cur) => inForce(cur).handSet;

// The lasting-change rule. `figures` from windowFigures, `cur` the figure in force. Of the windows that counted and OPENED after the date
// of the figure in force, take the latest ones that all lie on the same side of it (outside its interval and more than MIN_DISAGREEMENT
// from it); when there are MIN_LASTING_WINDOWS or more of them in an unbroken run (the newest window included), the new figure is the
// MEDIAN of the latest MIN_LASTING_WINDOWS windows' own figures and its interval their lowest and highest: weeks from before the change,
// which a fit over the whole run would carry along, do not pull it. `windows` is the length of the whole run; `windowsFrom` is where the
// windows behind the figure begin (the ordinary fit then uses windows from there on only).
// Returns { apply: false, reason } or { apply: true, value, interval, n, windows, from, to, windowsFrom }.
// A change that is visible but not yet lasting (the newest counting windows lie on one side, fewer than MIN_LASTING_WINDOWS of them) comes
// back as { apply: false, reason, seen: { from, windows, need, side } }: `from` is when the first of those windows opened; only when counting
// windows from before them lie on another side (with none, nothing is carried along and the ordinary fit judges as it always did). A fit over all the
// windows would then average weeks from both sides of the change, so callers propose nothing for a figure with `seen` (see changeSeenSentence).
export function lastingChange(figures, cur) {
  const f = inForce(cur);
  if (!f.value) return { apply: false, reason: 'no figure in force to compare with' };
  const wins = figures.filter((w) => w.counts && Date.parse(w.opened) > f.after);
  const side = (w) => (w.value < f.lo ? -1 : w.value > f.hi ? 1 : 0);
  const s = wins.length ? side(wins[wins.length - 1]) : 0;
  const run = [];
  if (s !== 0) for (let i = wins.length - 1; i >= 0 && side(wins[i]) === s; i--) run.unshift(wins[i]);
  if (run.length < MIN_LASTING_WINDOWS) {
    // Only a change when counting windows from the other side of the run exist too (any date: a fit over the windows would carry them along).
    const first = run.length ? Date.parse(run[0].opened) : NaN;
    const mixed = run.length > 0 && figures.some((w) => w.counts && Date.parse(w.opened) < first && side(w) !== s);
    const seen = mixed ? { from: run[0].opened, windows: run.length, need: MIN_LASTING_WINDOWS, side: s } : undefined;
    const reason = wins.length < MIN_LASTING_WINDOWS
      ? `only ${wins.length} counting window(s) opened since the figure in force (need ${MIN_LASTING_WINDOWS})`
      : `the latest ${MIN_LASTING_WINDOWS} windows do not all lie on one side of the figure in force, outside its interval and more than ${MIN_DISAGREEMENT * 100}% from it (run of ${run.length})`;
    return { apply: false, reason, ...(seen ? { seen } : {}) };
  }
  const latest = run.slice(-MIN_LASTING_WINDOWS);
  const v = latest.map((w) => w.value).sort((x, y) => x - y);
  const mid = v.length >> 1;
  const value = v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  return { apply: true, value, interval: [v[0], v[v.length - 1]], n: latest.reduce((a, w) => a + w.readings, 0), windows: run.length, from: run[0].opened, to: run[run.length - 1].opened, windowsFrom: latest[0].opened };
}

// An entry written by a lasting change (it has `windowsFrom`) rests on the median of 3 windows; the ordinary "tighter interval" way, which
// would see those same windows and overwrite it with its own fit, may touch it only once MIN_LASTING_WINDOWS further windows have opened after
// its date. Returns null when the ordinary way may go on, else the reason it may not.
export function ordinaryHeld(figures, cur) {
  if (!cur || !cur.windowsFrom) return null;
  const after = Date.parse(cur.date);
  const n = (figures || []).filter((w) => w.counts && (!Number.isFinite(after) || Date.parse(w.opened) > after)).length;
  return n >= MIN_LASTING_WINDOWS ? null : `set by a lasting change on ${String(cur.date).slice(0, 10)}: a fit that uses its windows again waits for ${MIN_LASTING_WINDOWS} further windows (${n} so far)`;
}

// The patch entry for a lasting change: the new figure, and the replaced entry kept in `previous` (newest first, KEEP_PREVIOUS of them);
// readers of the file do not use `previous`. `windowsFrom`: where the windows behind the new figure begin.
export function lastingEntry(lc, cur, today, who) {
  const old = { value: cur.value, ...(cur.interval ? { interval: cur.interval } : {}), ...(cur.date ? { date: cur.date } : {}), ...(cur.windowsFrom ? { windowsFrom: cur.windowsFrom } : {}), status: cur.status || 'configured', ...(cur.source ? { source: cur.source } : {}) };
  const day = (s) => String(s).slice(0, 10);
  return {
    value: r1(lc.value), interval: lc.interval.map(r1), status: 'measured', date: today, windowsFrom: lc.windowsFrom, n: lc.n,
    source: `calibrate-weights.mjs ${today}: lasting change of ${who}: the latest ${lc.windows} weekly windows (${day(lc.from)} to ${day(lc.to)}) all lay on one side of the figure in force (${cur.value}), outside its interval; the figure is the median of the latest ${MIN_LASTING_WINDOWS} windows' own figures (windows from ${day(lc.windowsFrom)}), the interval their lowest and highest, ${lc.n} official weekly readings, model weights as in force.`,
    previous: [old, ...(Array.isArray(cur.previous) ? cur.previous : [])].slice(0, KEEP_PREVIOUS),
  };
}


// The readings of `acct`: its own tag, else (untagged: the transcripts' get_usage results, old samples) the account the history says
// was signed in at that time. The requests: those made while it was signed in.
export function scopeToAccount(acct, readings, reqs, history) {
  return {
    readings: readings.filter((r) => (r.acct || accountAt(history, r.t)) === acct),
    reqs: reqs.filter((q) => accountAt(history, q.t) === acct),
  };
}

// One fit per account that has tagged readings: { [acct]: { enough, n, windows, unattributedWindows, upp: { value, interval } } }. Only
// windows that opened at or after the first history entry count (a request before it has no known account, so the window's units would
// be understated), and a row whose stretch of the window (opening to the reading) holds a span of unknown switch time is left out
// (`unattributedWindows` counts the windows that lost a row that way).
// `changes`: { <account id>: [limit change times in ms] } (option claude_accounts), so a window the plan changed in does not count.
// An account whose figure in force came from a lasting change (`windowsFrom`) is fitted over the windows from there on only.
export function fitAccounts(readings, reqs, history, { boot = 400, since = NaN, changes = {}, current = planWeights() } = {}) {
  const out = {};
  const start = history.length ? Date.parse(history[0].at) : Infinity;
  const spans = uncertainSpans(history);
  for (const acct of [...new Set(readings.filter((r) => r.acct).map((r) => r.acct))]) {
    const sc = scopeToAccount(acct, readings, reqs, history);
    const { rows } = buildRows(sc.readings, sc.reqs, { since });
    const own = figureInForce(current, acct);
    const lasting = own.basis === 'account' ? Date.parse(own.windowsFrom) : NaN; // only the account's own entry says where its windows begin
    const chg = lastChangeOf(changes[acct] || changes[String(acct).toLowerCase()] || []);
    const from = Math.max(Number.isFinite(lasting) ? lasting : -Infinity, Number.isFinite(chg) ? chg : -Infinity); // windows since the latest change of limit, declared or lasting
    const known = rows.filter((r) => r.win - WEEK >= start && !(r.win - WEEK < from));
    const covered = known.filter((r) => !spans.some((s) => s.from < r.t && s.to > r.win - WEEK));
    const windows = new Set(covered.map((r) => r.win)).size;
    const unattributedWindows = new Set(known.filter((r) => !covered.includes(r)).map((r) => r.win)).size;
    const f = fitRate(covered, { boot });
    const sinceChange = Number.isFinite(chg) && !(Number.isFinite(lasting) && lasting > chg) ? sinceChangeOf(chg, covered) : undefined;
    const perWindow = windowFigures(rows.filter((r) => r.win - WEEK >= start && !spans.some((s) => s.from < r.t && s.to > r.win - WEEK)), { changes: changes[acct] || changes[String(acct).toLowerCase()] || [] });
    out[acct] = f ? { enough: true, n: f.n, windows, unattributedWindows, upp: { value: f.value, interval: f.interval, windows: f.windows, noRange: f.noRange }, perWindow, ...(sinceChange ? { sinceChange } : {}) } : { enough: false, n: covered.length, windows, unattributedWindows, perWindow, ...(sinceChange ? { sinceChange } : {}) };
  }
  return out;
}

// --- Apply ---------------------------------------------------------------------------------------------------------

const width = (iv) => (Array.isArray(iv) && iv.length === 2 && iv.every(Number.isFinite) ? iv[1] - iv[0] : Infinity);
const r2 = (v) => Math.round(v * 100) / 100;
const r1 = (v) => Math.round(v * 10) / 10;

// --- What --apply does -----------------------------------------------------------------------------------------------------
//
// Model weights apply themselves, but only when all of these hold: the range comes from whole weekly windows (fitWeights), it leaves out
// the weight in force (a narrower range that still holds it changes nothing), the family has enough use to be fitted, the weight is above
// zero, and no transcript was left unread (main). Units per 1% (the default figure and each account's) only become a PROPOSAL, stored in
// the state folder; `--accept <figure>` puts a stored one in force. Every figure gets a verdict: kept, changed or proposed, and why.
const lastingWhy = (lc) => `lasting change: ${lc.windows} windows (${lc.from.slice(0, 10)} to ${lc.to.slice(0, 10)}) on one side of the value in force`;
// The one sentence for a change that is visible but not yet lasting (lastingChange's `seen`): said in the run's output, no limit proposed.
const changeSeenSentence = (seen, value) => `the limit seems to have changed on ${String(seen.from).slice(0, 10)}: ${seen.windows} ${seen.windows === 1 ? "week" : "weeks"} measured since then, ${seen.need} needed. No new limit is proposed, and the one in force (${value}) stays`;
// The sentence for a limit change the user declared (option claude_accounts, limitChanges) with too few weeks measured since it (a fit's `sinceChange`).
const changeDeclaredSentence = (sc, value) => `the limit changed on ${String(sc.from).slice(0, 10)}: ${sc.windows} ${sc.windows === 1 ? 'week' : 'weeks'} measured since then, ${sc.need} needed. No new limit is proposed, and the one in force (${value}) stays`;
const sinceNote = (sc) => (sc && !sc.short && sc.firstWindow ? ` (weeks since the change of ${String(sc.from).slice(0, 10)} only)` : '');
const excludes = (iv, v) => Array.isArray(iv) && iv.length === 2 && Number.isFinite(v) && (v < iv[0] || v > iv[1]);

export function weightVerdict(m, curWeight, windows) {
  if (m.held) return { apply: false, reason: `held: ${m.held}; the value in force stays` };
  if (!Array.isArray(m.interval)) return { apply: false, reason: `no reliable range: ${windows} windows (need ${MIN_RANGE_WINDOWS})` };
  if (!(r2(m.weight) > 0)) return { apply: false, reason: 'the fitted weight is at or below zero' };
  // A weight pinned to the search's upper bound, or a range that collapsed to a point, is a failed fit, not a measurement.
  if (r2(m.weight) >= WEIGHT_MAX) return { apply: false, reason: `the fitted weight sits on the fit's upper bound (${WEIGHT_MAX}); the value in force stays` };
  if (!(m.interval[1] - m.interval[0] > 1e-9)) return { apply: false, reason: `the range collapsed to a single point (${r2(m.interval[0])}); the value in force stays` };
  if (curWeight === null || excludes(m.interval, curWeight)) return { apply: true, reason: curWeight === null ? 'no value in force' : `the range [${r2(m.interval[0])}, ${r2(m.interval[1])}] over ${windows} windows leaves out the value in force (${curWeight})` };
  return { apply: false, reason: `the value in force (${curWeight}) fits the data: it lies inside the range [${r2(m.interval[0])}, ${r2(m.interval[1])}]` };
}

export function rateVerdict(upp, curValue) {
  if (!upp || !(upp.value > 0)) return { apply: false, reason: 'no fit' };
  if (!Array.isArray(upp.interval)) return { apply: false, reason: `no reliable range: ${upp.windows} windows (need ${MIN_RANGE_WINDOWS})` };
  if (excludes(upp.interval, curValue)) return { apply: true, reason: `the range [${r1(upp.interval[0])}, ${r1(upp.interval[1])}] over ${upp.windows} windows leaves out the value in force (${curValue})` };
  return { apply: false, reason: `the value in force (${curValue}) fits the data: it lies inside the range [${r1(upp.interval[0])}, ${r1(upp.interval[1])}]` };
}

// A proposal item is a limit ('default', 'account:<id>') or a model weight ('weight:<alias>').
const isWeight = (figure) => String(figure).startsWith('weight:');
const aliasOf = (figure) => figure.slice('weight:'.length);
const andList = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);

// The proposal items to patch shape (what typedLimitNotes and the file writer take).
export function patchOf(items) {
  const patch = {};
  for (const it of items) {
    if (isWeight(it.figure)) (patch.models ||= {})[aliasOf(it.figure)] = it.entry;
    else if (it.figure === 'default') patch.unitsPerPercent = it.entry;
    else (patch.unitsPerPercentByAccount ||= {})[it.figure.slice('account:'.length)] = it.entry;
  }
  return patch;
}

// Returns { patch (model weights to write now), proposals (units per 1% items to store), decisions, lasting }.
export function applyPlan(result, current = planWeights(), today = new Date().toISOString().slice(0, 10)) {
  const rho = typeof current.cacheReadFactor?.value === 'number' ? current.cacheReadFactor.value : 1;
  const source = `calibrate-weights.mjs ${today}: ${result.n} official weekly readings in ${result.windows.filter((w) => w.used).length} windows against local transcripts, cache reads at ${rho} x API price; 90% range from resampling whole weekly windows within each account, each with its own rate.`;
  const decisions = [];
  const patch = { models: {} };
  const proposals = [];
  const lasting = [];
  for (const [alias, m] of Object.entries(result.models)) {
    if (alias === 'sonnet') continue;
    const cur = current.models?.[alias];
    const v = weightVerdict(m, typeof cur?.weight === 'number' ? cur.weight : null, result.rangeWindows);
    const entry = v.apply ? { weight: r2(m.weight), interval: m.interval.map(r2), status: 'measured', date: today, n: m.readings, source } : null;
    // One fit gives every weight, so two generations of any model in it (the Sonnet baseline too) hold them all back: proposed.
    const mixed = v.apply && [alias, 'sonnet', ...Object.keys(result.models)].find((a) => result.models[a]?.generations?.length > 1);
    if (mixed) {
      const whose = mixed === alias ? '' : mixed === 'sonnet' ? 'Sonnet (the baseline) ' : `${mixed} (fitted together) `;
      const why = `${alias} weight not applied: the window mixes ${whose}${andList(result.models[mixed].generations)}`;
      decisions.push({ what: `models.${alias}`, kind: 'proposed', apply: false, reason: `${why} (${v.reason})` });
      proposals.push({ figure: `weight:${alias}`, old: cur?.weight ?? null, new: entry.weight, range: entry.interval, windows: result.rangeWindows, why, entry });
      continue;
    }
    decisions.push({ what: `models.${alias}`, kind: v.apply ? 'changed' : 'kept', ...v });
    if (v.apply) patch.models[alias] = entry;
  }
  if (!Object.keys(patch.models).length) delete patch.models;
  if (!result.upp) return { patch, proposals, decisions, lasting }; // several accounts: the default figure is not fitted
  const curU = current.unitsPerPercent;
  const lc = Array.isArray(result.perWindow) ? lastingChange(result.perWindow, curU) : { apply: false, reason: 'no per-window figures' };
  const held = ordinaryHeld(result.perWindow, curU);
  const vu = lc.apply ? { apply: true, reason: lastingWhy(lc) } : lc.seen ? { apply: false, reason: changeSeenSentence(lc.seen, curU?.value), changeSeen: lc.seen } : result.upp.sinceChange?.short ? { apply: false, reason: changeDeclaredSentence(result.upp.sinceChange, curU?.value), changeDeclared: result.upp.sinceChange } : isHandSet(curU) ? { apply: false, reason: `set by hand (status ${curU.status}): only a lasting change replaces it (${lc.reason})` } : held ? { apply: false, reason: held } : rateVerdict(result.upp, curU?.value);
  decisions.push({ what: 'unitsPerPercent', kind: vu.apply ? 'proposed' : 'kept', ...vu });
  if (lc.apply) {
    const entry = lastingEntry(lc, curU, today, 'the default figure');
    proposals.push({ figure: 'default', old: curU.value, new: entry.value, range: entry.interval, windows: lc.windows, windowsFrom: lc.windowsFrom, why: lastingWhy(lc), entry });
    lasting.push({ what: 'unitsPerPercent', account: null, old: curU.value, new: entry.value, windows: lc.windows, from: lc.from, to: lc.to });
  } else if (vu.apply) {
    const entry = { value: r1(result.upp.value), interval: result.upp.interval.map(r1), status: 'measured', date: today, n: result.upp.n, source };
    const sc = result.upp.sinceChange;
    proposals.push({ figure: 'default', old: curU?.value ?? null, new: entry.value, range: entry.interval, windows: result.upp.windows, ...(sc?.firstWindow ? { windowsFrom: sc.firstWindow } : {}), why: vu.reason + sinceNote(sc), entry });
  }
  return { patch, proposals, decisions, lasting };
}

// The per-account figure in force as the lasting-change rule needs it (raw entry, so its `previous` list is there): the account's own
// entry (a bare number is a hand-set figure), else the default.
export function figureInForce(current, acct) {
  const map = current.unitsPerPercentByAccount;
  const k = map && typeof map === 'object' ? Object.keys(map).find((x) => x === acct || x.toLowerCase() === String(acct).toLowerCase()) : undefined;
  const e = k === undefined ? undefined : map[k];
  if (typeof e === 'number' && e > 0) return { value: e, status: 'configured', basis: 'account' };
  if (e && typeof e === 'object' && e.value > 0) return { ...e, status: e.status || 'configured', basis: 'account' };
  const d = current.unitsPerPercent;
  return { value: d && d.value > 0 ? d.value : 28.6, interval: d?.interval, date: d?.date, windowsFrom: d?.windowsFrom, status: d?.status, source: d?.source, previous: d?.previous, basis: 'default' };
}

// The per-account units per 1% to PROPOSE. In force is the account's own entry, else the default.
export function applyAccountPlan(accounts, current = planWeights(), today = new Date().toISOString().slice(0, 10)) {
  const decisions = [];
  const proposals = [];
  const lasting = [];
  const rho = typeof current.cacheReadFactor?.value === 'number' ? current.cacheReadFactor.value : 1;
  const no = (what, reason) => decisions.push({ what, kind: 'kept', apply: false, reason });
  for (const [acct, a] of Object.entries(accounts)) {
    const what = `unitsPerPercentByAccount.${acct}`;
    const inF = figureInForce(current, acct);
    const lc = Array.isArray(a.perWindow) ? lastingChange(a.perWindow, inF) : { apply: false, reason: 'no per-window figures' };
    if (lc.apply) { // a lasting change replaces what is in force, hand-set or measured
      const entry = lastingEntry(lc, inF, today, `account ${acct.slice(0, 8)}`);
      decisions.push({ what, kind: 'proposed', apply: true, reason: lastingWhy(lc) });
      proposals.push({ figure: `account:${acct}`, old: inF.value, new: entry.value, range: entry.interval, windows: lc.windows, windowsFrom: lc.windowsFrom, why: lastingWhy(lc), entry });
      lasting.push({ what, account: acct.slice(0, 8), old: inF.value, new: entry.value, windows: lc.windows, from: lc.from, to: lc.to });
      continue;
    }
    if (lc.seen) { // the limit changed, but not for long enough to call it lasting: a fit over all windows would average both sides of the change
      decisions.push({ what, kind: 'kept', apply: false, reason: changeSeenSentence(lc.seen, inF.value), changeSeen: lc.seen });
      continue;
    }
    if (a.sinceChange?.short) { // the user declared the change, and too few weeks have been measured since it: weeks from before it would pull the figure back
      decisions.push({ what, kind: 'kept', apply: false, reason: changeDeclaredSentence(a.sinceChange, inF.value), changeDeclared: a.sinceChange });
      continue;
    }
    const held = inF.basis === 'account' ? ordinaryHeld(a.perWindow, inF) : null; // an account without its own entry is compared with the default: its figure comes from this run
    if (held) { no(what, held); continue; }
    if (!a.enough) { no(what, `only ${a.n} usable readings (need ${MIN_ROWS})`); continue; }
    if (inF.basis === 'account' && isHandSet(inF)) { no(what, `set by hand (status ${inF.status}): only a lasting change replaces it (${lc.reason})`); continue; }
    const v = rateVerdict(a.upp, inF.value);
    if (!v.apply) { no(what, v.reason); continue; }
    const entry = {
      value: r1(a.upp.value), interval: a.upp.interval.map(r1), status: 'measured', date: today, n: a.n,
      source: `calibrate-weights.mjs ${today}: ${a.n} official weekly readings in ${a.windows} windows of this account against the requests made while it was signed in, model weights as in force, cache reads at ${rho} x API price; 90% range from resampling whole weekly windows.`,
    };
    decisions.push({ what, kind: 'proposed', apply: true, reason: v.reason });
    proposals.push({ figure: `account:${acct}`, old: inF.value, new: entry.value, range: entry.interval, windows: a.windows, ...(a.sinceChange?.firstWindow ? { windowsFrom: a.sinceChange.firstWindow } : {}), why: v.reason + sinceNote(a.sinceChange), entry });
  }
  return { patch: {}, proposals, decisions, lasting };
}

// --- The stored proposal and the accept step -------------------------------------------------------------------------------

export const PROPOSAL_MAX_DAYS = 14;
export const proposalFile = () => join(stateRoot(), 'state', 'plan-weights-proposal.json');

// Replaces any earlier proposal; with nothing to propose the old one is removed (it described an older fit). Returns the file, or null.
// The model weights in force when the limits were fitted ({ alias: weight }); a limit belongs to those weights.
export const weightsOf = (current) => Object.fromEntries(Object.entries(current.models || {}).filter(([, m]) => typeof m?.weight === 'number').map(([k, m]) => [k, m.weight]));
// A figure the earlier stored proposal held and this run no longer proposes (or proposes with another value) is not simply dropped: it is
// recorded under `superseded` with the reason, so that --accept refuses it and says why. `decisions`: this run's verdicts (their reasons).
export function supersededBy(items, { file = proposalFile(), decisions = [], now = new Date() } = {}) {
  let prev = null;
  try { prev = JSON.parse(readFileSync(file, 'utf8')); } catch { /* none */ }
  if (!prev || typeof prev !== 'object') return [];
  const day = now.toISOString().slice(0, 10);
  const keep = (Array.isArray(prev.superseded) ? prev.superseded : []).filter((x) => x && typeof x.figure === 'string' && !items.some((i) => i.figure === x.figure) && (now - Date.parse(x.date)) / 86_400_000 <= PROPOSAL_MAX_DAYS);
  for (const old of Array.isArray(prev.items) ? prev.items : []) {
    const now1 = items.find((i) => i.figure === old.figure);
    if (now1 && now1.new === old.new && now1.old === old.old) continue;
    const d = decisions.find((x) => x.what === (isWeight(old.figure) ? `models.${aliasOf(old.figure)}` : old.figure === 'default' ? 'unitsPerPercent' : `unitsPerPercentByAccount.${old.figure.slice('account:'.length)}`));
    const why = now1 ? `it now proposes ${now1.new} instead of ${old.new}` : `it proposes no ${isWeight(old.figure) ? 'weight' : 'limit'} for it${d?.reason ? `: ${d.reason}` : ''}`;
    keep.push({ figure: old.figure, was: old.new, date: day, reason: `the run of ${day} supersedes this proposal: ${why}` });
  }
  return keep;
}
export function storeProposal(items, { now = new Date(), file = proposalFile(), weights = {}, superseded = [] } = {}) {
  if (!items.length && !superseded.length) { try { unlinkSync(file); } catch { /* none */ } return null; }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, date: now.toISOString(), weights, items, ...(superseded.length ? { superseded } : {}) }, null, 2)}\n`);
  renameSync(tmp, file);
  return items.length ? file : null;
}

const commandFor = (names) => (names.length ? `node scripts/calibrate-weights.mjs --accept ${names.join(',')}` : null);
export const acceptCommand = (items) => commandFor(items.filter((i) => !isWeight(i.figure)).map((i) => (i.figure === 'default' ? 'default' : `account:${i.figure.slice('account:'.length, 'account:'.length + 8)}`)));
export const acceptWeightCommand = (items) => commandFor(items.filter((i) => isWeight(i.figure)).map((i) => i.figure));

// The typed weekly limit that still wins for a figure's account (weeklyLimitAt resolves it: the account's limitChanges at today's date, its
// base limit, or the option), as { typedLimit } or {}. The default figure belongs to the account in use. Never parses settings itself.
export function typedFor(figure, value) {
  try {
    const r = weeklyLimitAt({ account: figure === 'default' ? (currentAccount() ?? null) : figure.slice('account:'.length) });
    return r && r.source === 'typed' ? { typedLimit: r.limit, typedVia: r.via, measuredLimit: Math.round(100 * (value || 0) * 1e6) / 1e6 } : {};
  } catch { return {}; }
}
const typedStays = (n) => `the typed limit of ${n} still applies, so nothing changes until the typed limit is changed or removed`;

// Writes exactly the stored entries of the named figures, with no refit. Refuses (writing nothing) when there is no proposal, a figure is
// not in it, the value in force or a model weight changed since, or the proposal is older than PROPOSAL_MAX_DAYS. Returns { ok, reason?, accepted?, file? }.
export function acceptProposal(names, { current = planWeights(), now = Date.now(), file = proposalFile(), target } = {}) {
  let prop = null;
  try { prop = JSON.parse(readFileSync(file, 'utf8')); } catch { /* none */ }
  const sup = (n) => (Array.isArray(prop?.superseded) ? prop.superseded : []).find((x) => x.figure === n || (n.startsWith('account:') && n.length >= 'account:'.length + 4 && x.figure.toLowerCase().startsWith(n.toLowerCase())));
  for (const n of names) { const x = sup(n); if (x && !(Array.isArray(prop.items) && prop.items.some((i) => i.figure === x.figure))) return { ok: false, reason: `${n} is not acceptable: ${x.reason}; run --apply again if you want a fresh proposal` }; }
  if (!prop || !Array.isArray(prop.items) || !prop.items.length) return { ok: false, reason: 'there is no stored proposal: run calibrate-weights.mjs --apply first' };
  if (!names.length) return { ok: false, reason: `name the figures to accept: ${prop.items.map((i) => i.figure.replace(/^account:(.{8}).*/, 'account:$1')).join(', ')}` };
  const ageDays = (now - Date.parse(prop.date)) / 86_400_000;
  if (!(ageDays <= PROPOSAL_MAX_DAYS)) return { ok: false, reason: `the proposal is from ${String(prop.date).slice(0, 10)}, older than ${PROPOSAL_MAX_DAYS} days: run --apply again` };
  const weights = names.filter(isWeight).length;
  if (weights && weights < names.length) return { ok: false, reason: 'accept model weights and limits in separate commands: a limit belongs to the weights it was fitted with' };
  const was = prop.weights && typeof prop.weights === 'object' ? prop.weights : null;
  const nowW = weightsOf(current);
  const moved = was ? [...new Set([...Object.keys(was), ...Object.keys(nowW)])].filter((k) => was[k] !== nowW[k]) : null;
  if (!weights && (!was || moved.length)) return { ok: false, reason: was ? `the model weights in force changed since the proposal was made (${moved.join(', ')}), and the limits were worked out with the old ones: run --apply again` : 'the proposal does not record the model weights it was fitted with: run --apply again' };
  const picked = [];
  for (const n of names) {
    const hits = prop.items.filter((i) => i.figure === n || (n.startsWith('account:') && n.length >= 'account:'.length + 4 && i.figure.toLowerCase().startsWith(n.toLowerCase())));
    if (hits.length !== 1) return { ok: false, reason: hits.length ? `${n} matches more than one stored figure: use more characters` : `${n} is not in the stored proposal (it holds: ${prop.items.map((i) => i.figure.replace(/^account:(.{8}).*/, 'account:$1')).join(', ')})` };
    const it = hits[0];
    const nowValue = isWeight(it.figure) ? current.models?.[aliasOf(it.figure)]?.weight ?? null : it.figure === 'default' ? current.unitsPerPercent?.value : figureInForce(current, it.figure.slice('account:'.length)).value;
    if (nowValue !== it.old) return { ok: false, reason: `the value in force for ${n} is ${nowValue} now, not ${it.old} as when it was proposed: run --apply again` };
    if (!picked.includes(it)) picked.push(it);
  }
  const wrote = writeUserFile(patchOf(picked), target, { replace: true });
  const left = prop.items.filter((i) => !picked.includes(i));
  // The withdrawn figures stay on record (for --accept to say why) while they are recent; the file goes only when nothing is left in it.
  const recent = (Array.isArray(prop.superseded) ? prop.superseded : []).filter((x) => x && (now - Date.parse(x.date)) / 86_400_000 <= PROPOSAL_MAX_DAYS);
  if (left.length || recent.length) { prop.items = left; if (recent.length) prop.superseded = recent; else delete prop.superseded; writeFileSync(file, `${JSON.stringify(prop, null, 2)}\n`); } else { try { unlinkSync(file); } catch { /* gone */ } }
  return { ok: true, accepted: picked.map((i) => ({ figure: i.figure, old: i.old, new: i.new, ...(isWeight(i.figure) ? {} : typedFor(i.figure, i.entry?.value)) })), file: wrote };
}

export function writeUserFile(patch, file = configFilePath('plan-weights.json', stateRoot()), { replace = false } = {}) { // where the file already is (config/ first, then the old top-level place); config/ when new
  let cur = {};
  try { cur = JSON.parse(readFileSync(file, 'utf8')); } catch { /* none yet */ }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) cur = {};
  const next = { ...cur, ...(patch.unitsPerPercent ? { unitsPerPercent: { ...(replace ? {} : cur.unitsPerPercent || {}), ...patch.unitsPerPercent } } : {}) };
  if (patch.unitsPerPercentByAccount) {
    next.unitsPerPercentByAccount = { ...(cur.unitsPerPercentByAccount || {}) };
    for (const [a, v] of Object.entries(patch.unitsPerPercentByAccount)) next.unitsPerPercentByAccount[a] = { ...(replace ? {} : next.unitsPerPercentByAccount[a] || {}), ...v };
  }
  if (patch.models) {
    next.models = { ...(cur.models || {}) };
    for (const [a, v] of Object.entries(patch.models)) next.models[a] = { ...(next.models[a] || {}), ...v };
  }
  if (typeof next.version !== 'number') next.version = 1;
  mkdirSync(join(file, '..'), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, file);
  return file;
}

// --- CLI -----------------------------------------------------------------------------------------------------------

function argOf(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

// The lasting-change lines: one per figure. A lasting change is only ever proposed.
const lastingReport = (list) => list.map((l) => ({ ...l, applied: false, proposed: true }));

// A figure this run writes (or would write) for an account whose weekly limit is typed does not count: the typed limit still wins
// (weeklyLimitAt). One entry per account, compared with the NEW figure. Accounts with no typed limit give no entry.
// `own`: the account the default figure follows (null: none known).
export function typedLimitNotes(patch, own) {
  const out = [];
  const seen = new Set();
  const add = (acct, figure, label) => {
    const key = String(acct ?? '').toLowerCase();
    if (seen.has(key) || !(figure > 0)) return;
    seen.add(key);
    let r;
    try { r = weeklyLimitAt({ account: acct ?? null }); } catch { return; }
    if (!r || r.source !== 'typed') return;
    out.push({ account: label, typedLimit: r.limit, measuredLimit: Math.round(100 * figure * 1e6) / 1e6, measuredUnitsPerPercent: figure, via: r.via });
  };
  for (const [acct, e] of Object.entries(patch.unitsPerPercentByAccount || {})) add(acct, e.value, acct.slice(0, 8));
  if (patch.unitsPerPercent) add(own, patch.unitsPerPercent.value, own ? String(own).slice(0, 8) : null);
  return out;
}
const typedLine = (n) => `${n.account ? `Account ${n.account}` : 'The account in use'}: the typed limit (${n.typedLimit} units) still wins over the new measured figure (${n.measuredLimit} units, ${n.measuredUnitsPerPercent} per 1%). Remove the typed limit and the measured figure counts.`;

// What the scan could not read, and the lines that were not JSON (0.36.21): named in the text output; --json has them as `gaps` and `invalidLines`.
function printScanNotes(scan, applyBlocked) {
  for (const g of scan.gaps) console.log(`Not read: ${g.file} in ${g.session}: ${g.reason}.`);
  for (const x of scan.invalidLines) console.log(`${x.count} line(s) in ${x.file} (${x.session}) are not valid JSON and were skipped.`);
  if (applyBlocked) console.log(applyBlocked);
}

// kept, changed or proposed (without --apply: would be changed, would be proposed)
const wordOf = (d, applying) => (d.kind === 'kept' ? 'kept' : d.kind === 'changed' ? (applying ? 'changed' : 'would be changed') : (applying ? 'proposed' : 'would be proposed'));

// Per-account lines (account ids shortened to 8 characters).
export function printAccounts(accounts, accPlan, applying) {
  for (const [acct, a] of Object.entries(accounts)) {
    const d = accPlan.decisions.find((x) => x.what === `unitsPerPercentByAccount.${acct}`);
    const cur = unitsPerPercentFor({ account: acct });
    const fit1 = d?.changeDeclared ? `no new figure (${a.sinceChange.readings ?? a.n} readings in ${a.sinceChange.windows} ${a.sinceChange.windows === 1 ? 'window' : 'windows'} since the change)` : a.enough && d?.changeSeen ? `no new figure (${a.n} readings in ${a.windows} windows, some from before the change)` : a.enough ? `${a.upp.value.toFixed(1)} ${a.upp.interval ? `[${a.upp.interval[0].toFixed(1)}, ${a.upp.interval[1].toFixed(1)}]` : '-'} from ${a.n} readings in ${a.windows} windows` : `no fit (${a.n} usable readings in ${a.windows} windows)`;
    console.log(`Account ${acct.slice(0, 8)}: units per 1% ${fit1}; in force ${cur.value} (${cur.basis}); ${d ? `${wordOf(d, applying)}: ${d.reason}` : 'kept: no fit'}${a.unattributedWindows ? `; ${a.unattributedWindows} window(s) left out as unattributed (the switch time inside them is unknown)` : ''}.`);
  }
}

// The rows of every account for the weights: each account's own readings and requests, windows from the history's start on and without a
// span of unknown switch time, tagged with the account so that a window is resampled within its account.
function pooledRows(accts, readings, reqs, history, since) {
  const start = history.length ? Date.parse(history[0].at) : Infinity;
  const spans = uncertainSpans(history);
  const rows = [];
  const windows = [];
  for (const acct of accts) {
    const sc = scopeToAccount(acct, readings, reqs, history);
    const b = buildRows(sc.readings, sc.reqs, { since });
    const mine = b.rows.filter((r) => r.win - WEEK >= start && !spans.some((s) => s.from < r.t && s.to > r.win - WEEK)).map((r) => ({ ...r, acct, grp: `${acct}|${r.win}` }));
    rows.push(...mine);
    for (const w of b.windows) windows.push({ ...w, acct, used: mine.filter((r) => r.win === Date.parse(w.reset)).length });
  }
  return { rows, windows };
}

const proposalOut = (items, file) => ({ inForce: false, stored: file, items: items.map(({ entry, ...rest }) => rest), ...(acceptCommand(items) ? { acceptCommand: acceptCommand(items) } : {}), ...(acceptWeightCommand(items) ? { acceptWeightCommand: acceptWeightCommand(items) } : {}) });
function printProposal(items, file, applying, typed = []) {
  const note = typed.length ? ` Note: ${typed.map((n) => `${n.account ? `account ${n.account}: ` : ''}${typedStays(n.typedLimit)}`).join('; ')}.` : '';
  if (!items.length) { console.log(applying ? 'No units per 1% is proposed (an earlier stored proposal, if any, can no longer be accepted).' : 'No units per 1% would be proposed.'); return; }
  if (applying) console.log(`Proposed, not in force. Stored in ${file}. To put it in force: ${[acceptCommand(items), acceptWeightCommand(items)].filter(Boolean).join(' ; and, separately, for the weights: ')}${note}`);
  else console.log(`Run again with --apply to store this as a proposal (it stays out of force until you accept it).${note}`);
}

function acceptMain(argv) {
  const names = (argOf(argv, '--accept') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const r = acceptProposal(names);
  if (argv.includes('--json')) console.log(JSON.stringify(r, null, 2));
  else if (r.ok) for (const a of r.accepted) console.log(`Accepted ${isWeight(a.figure) ? `the ${aliasOf(a.figure)} weight` : a.figure === 'default' ? 'the default figure' : `account ${a.figure.slice(8, 16)}`}: ${a.old} -> ${a.new}, written to ${r.file}.${a.typedLimit ? ` Stored, but ${typedStays(a.typedLimit)}.` : ''}`);
  else console.log(`Nothing was written: ${r.reason}.`);
  return r.ok ? 0 : 2;
}

const HELP = `usage: node calibrate-weights.mjs [--apply] [--json] [--projects <dir>] [--samples <file>] [--since <ISO date>] [--days <n>] [--boot <n>]
       node calibrate-weights.mjs --accept <default|account:xxxxxxxx>[,...] [--json]
       node calibrate-weights.mjs --accept weight:<model>[,...] [--json]
\nWithout a flag: prints the fit and what --apply would do; writes nothing.
--apply  writes a model weight only when a range from at least 5 whole weekly windows leaves out the value in force, the model has enough use and no transcript was left unread.
         While the windows mix two generations of any model in the fit (Sonnet included), every weight is only stored as a proposal.
         Units per 1% (default and per account) is only stored as a proposal; a run that changes a weight stores none.
--accept puts exactly the stored limits or weights in force (not both in one command). It refuses, writing nothing, when there is no proposal, the figure is not in it, a later run no longer proposes it (it says why), the value in force changed since (for a limit, also when a model weight did), or the proposal is older than 14 days. When a typed weekly limit applies to the account it says so: the typed limit still wins.
A limit is fitted only on windows since the account's last change of limit, a lasting one or one declared in claude_accounts (limitChanges). A change seen, or declared, with fewer than 3 counting windows since proposes nothing: the output says from when, how many windows there are since and how many are needed. A proposal stays stored after --accept while withdrawn figures remain on record.
--days   skip transcripts not modified in n days (default 60; 0 = all).`;

export function main(argv = process.argv.slice(2), opts = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(HELP); return 0; }
  if (argv.includes('--accept')) return acceptMain(argv);
  const projects = argOf(argv, '--projects') || join(claudeDir(), 'projects');
  const samplesFile = argOf(argv, '--samples') || join(stateRootPath(), 'state', 'plan-meter-samples.jsonl'); // a read: never creates the state root
  const since = argOf(argv, '--since') ? Date.parse(argOf(argv, '--since')) : NaN;
  const boot = Number(argOf(argv, '--boot')) > 0 ? Number(argOf(argv, '--boot')) : 400;
  const days = Number(argOf(argv, '--days')) >= 0 && argOf(argv, '--days') !== null ? Number(argOf(argv, '--days')) : 60;
  const scan = scanTranscripts(projects, { days, ...(opts.scan || {}) });
  // The meter samples file counts like a transcript: one that cannot be read to its end is a gap too.
  const fromSamples = readSamples(samplesFile, scan.gaps);
  // A gap (a transcript or the samples file that could not be listed, dated or read to its end) means the figures may be wrong: nothing is applied or proposed then.
  const wantApply = argv.includes('--apply');
  const apply = wantApply && scan.gaps.length === 0;
  const blockedApply = wantApply && !apply;
  const applyBlocked = blockedApply ? `--apply wrote nothing and stored no proposal: ${scan.gaps.length} transcript file(s) or folder(s) could not be read in full (listed above). Fix them and run again.` : null;
  if (!argv.includes('--json')) printScanNotes(scan, applyBlocked);
  const readings = dedupeReadings([...fromSamples, ...scan.readings]);
  const current = planWeights();
  // Accounts: only with two or more tagged accounts (one account, or none: exactly what 0.31.58 did) do the tagged samples make the history
  // (with session-sync's and the plugin's own record) and the per-account fits.
  const tagged = [...new Set(readings.filter((r) => r.acct).map((r) => r.acct))];
  const perAccount = tagged.length >= 2;
  const history = perAccount ? accountHistory({ samples: readSampleLines(samplesFile) }) : [];
  const changes = {};
  for (const c of configuredAccounts()) changes[c.id] = c.limitChanges.map((x) => x.fromMs);
  const accounts = perAccount ? fitAccounts(readings, scan.reqs, history, { boot, since, changes, current }) : {};
  let scopeNote = '';
  // Each window has a rate of its own, so the weights are fitted over the windows of all accounts, resampled within each account.
  const prebuilt = perAccount ? pooledRows(tagged, readings, scan.reqs, history, since) : null;
  if (perAccount) scopeNote = `${tagged.length} accounts have tagged readings: the model weights were fitted over the windows of all of them (each window with its own rate, resampled within its account), and the default unitsPerPercent is left alone (per-account rates below).`;
  const own = tagged.length === 1 ? tagged[0] : currentAccount(); // the account whose meter the default figure follows
  const result = fit(readings, scan.reqs, { boot, since, uppFrom: perAccount ? NaN : Date.parse(current.unitsPerPercent?.windowsFrom), changes: perAccount || !own ? [] : changes[String(own).toLowerCase()] || changes[own] || [], prebuilt, current });
  const out = {
    sources: { transcripts: scan.files, requests: scan.reqs.length, samples: fromSamples.length, transcriptReadings: scan.readings.length, readings: readings.length },
    cacheReadFactor: current.cacheReadFactor?.value ?? 1,
    ...(scan.gaps.length || scan.invalidLines.length ? { gaps: scan.gaps, invalidLines: scan.invalidLines } : {}),
    ...(applyBlocked ? { applyBlocked } : {}),
    result,
    ...(perAccount ? { accounts, accountApply: null } : {}),
  };
  const accPlan = perAccount ? applyAccountPlan(accounts, current) : { patch: {}, proposals: [], decisions: [], lasting: [] };
  if (perAccount) out.accountApply = accPlan;
  const plan = result.enough ? applyPlan(result, current) : { patch: {}, proposals: [], decisions: [], lasting: [] };
  if (result.enough) out.apply = plan;
  // A limit is fitted at the model weights in force. A run that changes a weight proposes no limit: it is worked out on the next run.
  const weightChanged = Boolean(plan.patch.models);
  const weightProposals = plan.proposals.filter((p) => isWeight(p.figure));
  const proposals = weightChanged ? weightProposals : [...plan.proposals, ...accPlan.proposals];
  if (weightChanged) {
    const because = 'a model weight changed in this run, so limits are worked out on the next run';
    for (const d of [...plan.decisions, ...accPlan.decisions]) if (d.kind === 'proposed' && !d.what.startsWith('models.')) { d.kind = 'kept'; d.apply = false; d.reason = `${because} (${d.reason})`; }
    plan.proposals = weightProposals; accPlan.proposals = []; plan.lasting = []; accPlan.lasting = [];
  }
  // The weights apply themselves (only the ones applyPlan found safe); units per 1% is stored as a proposal and stays out of force.
  if (apply && plan.patch.models) out.written = writeUserFile({ models: plan.patch.models });
  const proposalFileWritten = apply ? storeProposal(proposals.map((p) => ({ ...p })), { weights: weightsOf({ models: { ...current.models, ...plan.patch.models } }), superseded: supersededBy(proposals, { decisions: [...plan.decisions, ...accPlan.decisions] }) }) : null;
  if (apply) out.proposal = proposalOut(proposals, proposalFileWritten);
  out.lasting = lastingReport([...plan.lasting, ...accPlan.lasting]);
  out.typedLimits = typedLimitNotes(patchOf(proposals), own);
  if (!result.enough) {
    if (argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
    else {
      console.log(`Not enough usable weekly readings to fit (${result.n} rows, need ${MIN_ROWS}; ${readings.length} readings found, ${scan.reqs.length} requests). No weight was changed.`);
      printAccounts(accounts, accPlan, apply);
      for (const n of out.typedLimits) console.log(typedLine(n));
      if (apply) printProposal(proposals, proposalFileWritten, true, out.typedLimits);
    }
    return blockedApply ? 2 : proposalFileWritten ? 0 : 1;
  }
  if (argv.includes('--json')) { console.log(JSON.stringify(out, null, 2)); return blockedApply ? 2 : 0; }

  const f = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '-');
  const ivs = (iv, d = 2) => (iv ? `[${f(iv[0], d)}, ${f(iv[1], d)}]` : '-');
  const win = result.windows;
  console.log(`Plan weights fit: ${result.n} weekly readings in ${win.filter((w) => w.used).length} windows (${readings.length} distinct readings found: ${fromSamples.length} in the samples file, ${scan.readings.length} in transcripts; ${scan.reqs.length} requests from ${scan.files} transcript files). Residual sd ${f(result.rms)} points. Cache reads at ${out.cacheReadFactor} x API price.`);
  for (const w of win.filter((x) => x.excluded)) console.log(`Left out: window ending ${w.reset.slice(0, 16)}Z (${w.readings} readings): ${w.excluded}.`);
  console.log('');
  console.log('model   weight   90% range        readings  calls      in force (interval, status)       verdict');
  for (const [alias, m] of Object.entries(result.models)) {
    const cur = current.models?.[alias];
    const d = plan.decisions.find((x) => x.what === `models.${alias}`);
    const inForce = cur ? `${cur.weight} ${ivs(cur.interval, 2)} ${cur.status || ''}` : '-';
    console.log(`${alias.padEnd(7)} ${f(m.weight).padEnd(8)} ${ivs(m.interval).padEnd(16)} ${String(m.readings).padEnd(9)} ${String(m.calls).padEnd(10)} ${inForce.padEnd(33)} ${alias === 'sonnet' ? 'baseline' : d ? wordOf(d, apply) : '-'}`);
  }
  for (const a of result.omitted) console.log(`${a.padEnd(7)} no usage in the fitted windows: weight left as it is`);
  console.log('');
  for (const d of plan.decisions.filter((x) => x.what.startsWith('models.'))) console.log(`${d.what.slice(7)}: ${wordOf(d, apply)}. ${d.reason}.`);
  const cu = current.unitsPerPercent;
  const du = plan.decisions.find((x) => x.what === 'unitsPerPercent');
  console.log('');
  if (scopeNote) console.log(scopeNote);
  if (result.upp) console.log(`Units per 1% of the weekly limit (Sonnet-priced): ${f(result.upp.value, 1)} ${ivs(result.upp.interval, 1)} from ${result.upp.windows} windows; in force ${cu ? `${cu.value} ${ivs(cu.interval, 1)}` : '-'}; ${du ? `${wordOf(du, apply)}: ${du.reason}` : 'kept'}.`);
  else console.log(`Units per 1% of the weekly limit: in force ${cu ? `${cu.value} ${ivs(cu.interval, 1)}` : '-'}; default left alone.`);
  printAccounts(accounts, accPlan, apply);
  for (const n of out.typedLimits) console.log(typedLine(n));
  if (apply) console.log(out.written ? `Changed model weights written to ${out.written}.` : 'No model weight changed: no file written.');
  else if (scan.gaps.length === 0 && plan.patch.models) console.log('Run again with --apply to write the changed model weights.');
  if (apply || (scan.gaps.length === 0 && proposals.length)) printProposal(proposals, proposalFileWritten, apply, out.typedLimits);
  return blockedApply ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(); } catch (e) { console.log(`calibrate-weights failed: ${e && e.message}`); process.exitCode = 1; }
}
