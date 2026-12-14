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
// account has its own plan. Only when TWO OR MORE accounts have tagged samples is the units per 1% fitted PER ACCOUNT (one parameter,
// the model weights in force held fixed) over that account's readings and the requests made while it was signed in (the account
// history); --apply writes it to unitsPerPercentByAccount only with 3+ windows behind it and an interval whose relative width is no
// wider than the figure in force (the default, for an account with no entry yet). The all-readings fit is then narrowed to the
// current account and unitsPerPercent (the default) is not overwritten. With one account, or none, nothing here changes from 0.31.58:
// no account line, no account output, no account entry.
// Only windows that opened after the history begins are used (earlier requests cannot be attributed). A window that holds a span whose
// switch time is unknown (the account was seen as A, then as B, with nothing dated in between: hooks/lib/account.mjs) is left out of
// the per-account fits and counted as unattributed, never guessed.
// Lasting change (0.36.21): a second way to apply, for when the limit itself changed. Each weekly window of an account (of the default figure
// when one account, or none, has tagged samples) gets a figure of its own. A window counts with MIN_WINDOW_READINGS readings and the meter
// at MIN_WINDOW_PCT; it does not count if it opened before a known limit change (option claude_accounts, limitChanges) or its samples name
// another plan than the newest window's. When the latest 3 or more counting windows, opened after the date of the figure in force, all lie on
// one side of it, outside its interval and more than 5% away, `--apply` writes the MEDIAN of the latest 3 (interval: their lowest and highest)
// and keeps the old entry under `previous` (last 5; readers ignore it); `windowsFrom` marks where those windows begin. This replaces a hand-set
// figure too. A hand-set figure (status not "measured") is never replaced by the tighter-interval way. An entry with `windowsFrom` is touched
// by the tighter-interval way only once 3 further windows have opened after its date, and that fit uses the windows from `windowsFrom` on.
// --days <n> (default 60; 0 = all) skips transcripts not modified in n days. Default: print the fit. --apply writes <state root>/config/plan-weights.json (or updates the old top-level <state root>/plan-weights.json when only that exists; the per-user file read by
// hooks/lib/plan-allowance.mjs), only for figures whose interval is TIGHTER than the one now in force (shipped plus user file).

import { readFileSync, writeFileSync, readdirSync, renameSync, mkdirSync, statSync } from 'node:fs';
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
    if (fam) reqs.push({ t: r.t, fam, in: r.in, out: r.out, cw5: r.cw5, cw1: r.cw1, cr: r.cr });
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
      rows.push({ t: r.t, y: r.weekly, win: reset, U, C, plan: r.plan || null });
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

// The fit over rows: { n, windows, rms, models: {alias: {weight, interval, readings, calls}}, upp: {value, interval}, excludedWindows }.
// `uppFrom` (ms): the units per 1% is then fitted over the windows that opened at or after it only (the figure in force came from a lasting
// change, so weeks from before it must not pull it back); the model weights are still fitted over all rows.
export function fit(readings, reqs, { boot = 400, since = NaN, uppFrom = NaN, changes = [] } = {}) {
  let { rows, windows } = buildRows(readings, reqs, { since });
  // a window the others cannot explain: residual far above the rest (after a first fit)
  for (let pass = 0; pass < 2; pass++) {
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
  const base = solve(rows, fams);
  if (!base) return { n: rows.length, windows, enough: false };
  const draws = Object.fromEntries(fams.map((f) => [f, []]));
  const uppDraws = [];
  const rand = rng(20261103);
  for (let b = 0; b < boot; b++) {
    const s = [];
    for (let i = 0; i < rows.length; i++) s.push(rows[Math.floor(rand() * rows.length)]);
    const r = solve(s, fams);
    if (!r) continue;
    for (const f of fams) draws[f].push(r.weights[f]);
    uppDraws.push(r.upp);
  }
  const iv = (a) => (a.length >= 20 ? (a.sort((x, y) => x - y), [quant(a, 0.05), quant(a, 0.95)]) : null);
  const calls = (f) => [...new Set(rows.map((r) => r.win))].reduce((s, w) => {
    const rs = rows.filter((r) => r.win === w);
    return s + Math.max(...rs.map((r) => r.C[f]));
  }, 0);
  let uppOwn = null;
  if (Number.isFinite(uppFrom)) {
    const fr = fitRate(rows.filter((r) => r.win - WEEK >= uppFrom), { boot });
    uppOwn = fr ? { value: fr.value, interval: fr.interval } : { value: base.upp, interval: null }; // too few rows since: nothing to replace the figure with
  }
  const models = {};
  for (const f of fams) {
    models[f] = { weight: base.weights[f], interval: f === 'sonnet' ? null : iv(draws[f]), readings: rows.filter((r) => r.U[f] > 0).length, calls: calls(f) };
  }
  return {
    n: rows.length,
    enough: true,
    windows,
    rms: Math.sqrt(base.o.rss / Math.max(1, base.o.n - base.o.p)),
    models,
    upp: uppOwn || { value: base.upp, interval: iv(uppDraws) },
    omitted: FAMILIES.filter((f) => !fams.includes(f)),
    perWindow: windowFigures(rows, { changes }),
  };
}

// --- Units per 1% for one account ----------------------------------------------------------------------------------------

// y = x / upp with x the plan units since the window opened (model weights in force, Sonnet-priced), no intercept: upp = sum(x^2) / sum(xy).
// { value, interval (90% bootstrap, null when thin), n } or null when there are too few rows.
export function fitRate(rows, { boot = 400 } = {}) {
  const wt = (f) => (typeof planWeights().models?.[f]?.weight === 'number' ? planWeights().models[f].weight : 1);
  const pts = rows.map((r) => ({ x: FAMILIES.reduce((a, f) => a + wt(f) * r.U[f], 0), y: r.y })).filter((q) => q.x > 0);
  if (pts.length < MIN_ROWS) return null;
  const upp = (a) => {
    let sxy = 0; let sxx = 0;
    for (const q of a) { sxy += q.x * q.y; sxx += q.x * q.x; }
    return sxy > 0 ? sxx / sxy : null;
  };
  const value = upp(pts);
  if (!(value > 0)) return null;
  const rand = rng(20261120);
  const draws = [];
  for (let b = 0; b < boot; b++) {
    const smp = [];
    for (let i = 0; i < pts.length; i++) smp.push(pts[Math.floor(rand() * pts.length)]);
    const v = upp(smp);
    if (v > 0) draws.push(v);
  }
  draws.sort((x, y) => x - y);
  return { value, interval: draws.length >= 20 ? [quant(draws, 0.05), quant(draws, 0.95)] : null, n: pts.length };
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
export function lastingChange(figures, cur) {
  const f = inForce(cur);
  if (!f.value) return { apply: false, reason: 'no figure in force to compare with' };
  const wins = figures.filter((w) => w.counts && Date.parse(w.opened) > f.after);
  if (wins.length < MIN_LASTING_WINDOWS) return { apply: false, reason: `only ${wins.length} counting window(s) opened since the figure in force (need ${MIN_LASTING_WINDOWS})` };
  const side = (w) => (w.value < f.lo ? -1 : w.value > f.hi ? 1 : 0);
  const s = side(wins[wins.length - 1]);
  const run = [];
  if (s !== 0) for (let i = wins.length - 1; i >= 0 && side(wins[i]) === s; i--) run.unshift(wins[i]);
  if (run.length < MIN_LASTING_WINDOWS) return { apply: false, reason: `the latest ${MIN_LASTING_WINDOWS} windows do not all lie on one side of the figure in force, outside its interval and more than ${MIN_DISAGREEMENT * 100}% from it (run of ${run.length})` };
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
    const from = own.basis === 'account' ? Date.parse(own.windowsFrom) : NaN; // only the account's own entry says where its windows begin
    const known = rows.filter((r) => r.win - WEEK >= start && !(r.win - WEEK < from));
    const covered = known.filter((r) => !spans.some((s) => s.from < r.t && s.to > r.win - WEEK));
    const windows = new Set(covered.map((r) => r.win)).size;
    const unattributedWindows = new Set(known.filter((r) => !covered.includes(r)).map((r) => r.win)).size;
    const f = fitRate(covered, { boot });
    const perWindow = windowFigures(rows.filter((r) => r.win - WEEK >= start && !spans.some((s) => s.from < r.t && s.to > r.win - WEEK)), { changes: changes[acct] || changes[String(acct).toLowerCase()] || [] });
    out[acct] = f ? { enough: true, n: f.n, windows, unattributedWindows, upp: { value: f.value, interval: f.interval }, perWindow } : { enough: false, n: covered.length, windows, unattributedWindows, perWindow };
  }
  return out;
}

// --- Apply ---------------------------------------------------------------------------------------------------------

const width = (iv) => (Array.isArray(iv) && iv.length === 2 && iv.every(Number.isFinite) ? iv[1] - iv[0] : Infinity);
const r2 = (v) => Math.round(v * 100) / 100;
const r1 = (v) => Math.round(v * 10) / 10;

// The figures --apply would write: only those whose new interval is tighter than the one in force (shipped plus user file).
// --apply only TIGHTENS: a figure replaces the one in force only when its interval is narrower, it overlaps the interval in force (a
// fit that lands far outside what is in force is shown, not applied) and the fit rests on at least MIN_APPLY_WINDOWS weekly windows
// (rows inside one window are serially correlated, so their bootstrap interval is too tight).
export const MIN_APPLY_WINDOWS = 3;
const overlaps = (a, b) => !Array.isArray(b) || b.length < 2 || (Array.isArray(a) && a.length >= 2 && a[0] <= b[1] && b[0] <= a[1]);
export function applyPlan(result, current = planWeights(), today = new Date().toISOString().slice(0, 10)) {
  const rho = typeof current.cacheReadFactor?.value === 'number' ? current.cacheReadFactor.value : 1;
  const source = `calibrate-weights.mjs ${today}: ${result.n} official weekly readings in ${result.windows.filter((w) => w.used).length} windows against local transcripts, cache reads at ${rho} x API price; 90% bootstrap interval.`;
  const decisions = [];
  const patch = { models: {} };
  const usedWindows = result.windows.filter((w) => w.used).length;
  const verdict = (newI, curI) => {
    if (usedWindows < MIN_APPLY_WINDOWS) return { apply: false, reason: `only ${usedWindows} window(s) behind the fit (need ${MIN_APPLY_WINDOWS})` };
    if (!(width(newI) < width(curI))) return { apply: false, reason: 'interval not tighter than the one in force' };
    if (!overlaps(newI, curI)) return { apply: false, reason: 'interval does not overlap the one in force' };
    return { apply: true, reason: 'interval tighter' };
  };
  for (const [alias, m] of Object.entries(result.models)) {
    if (alias === 'sonnet') continue;
    const cur = current.models?.[alias];
    const v = verdict(m.interval, cur?.interval);
    decisions.push({ what: `models.${alias}`, ...v });
    if (v.apply) {
      patch.models[alias] = { weight: r2(m.weight), interval: m.interval.map(r2), status: 'measured', date: today, n: m.readings, source };
    }
  }
  const curU = current.unitsPerPercent;
  const lc = Array.isArray(result.perWindow) ? lastingChange(result.perWindow, curU) : { apply: false, reason: 'no per-window figures' };
  const vu = lc.apply ? { apply: true, reason: 'lasting change' } : isHandSet(curU) ? { apply: false, reason: `set by hand (status ${curU.status}): only a lasting change replaces it (${lc.reason})` } : ordinaryHeld(result.perWindow, curU) ? { apply: false, reason: ordinaryHeld(result.perWindow, curU) } : verdict(result.upp.interval, curU?.interval);
  decisions.push({ what: 'unitsPerPercent', ...vu });
  const lasting = [];
  if (lc.apply) {
    patch.unitsPerPercent = lastingEntry(lc, curU, today, 'the default figure');
    lasting.push({ what: 'unitsPerPercent', account: null, old: curU.value, new: patch.unitsPerPercent.value, windows: lc.windows, from: lc.from, to: lc.to });
  } else if (vu.apply) patch.unitsPerPercent = { value: r1(result.upp.value), interval: result.upp.interval.map(r1), status: 'measured', date: today, source };
  if (!Object.keys(patch.models).length) delete patch.models;
  return { patch, decisions, lasting };
}

// The per-account figures --apply would write, held to the same bar as the global figure: at least MIN_APPLY_WINDOWS windows behind the
// fit and an interval TIGHTER than the one in force. In force is the account's own entry, else the default (another plan is EXPECTED to
// land far from the default, so there is no overlap test, and the widths are compared relative to their value: a figure of 14 and one
// of 28 are compared by how sure they are, not by their size). A thin fit (few windows, no or a wide interval) is shown, not written.
const relWidth = (iv, value) => (value > 0 ? width(iv) / value : Infinity);
// The figure in force for an account as the lasting-change rule needs it (raw entry, so its `previous` list is there): the account's own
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

export function applyAccountPlan(accounts, current = planWeights(), today = new Date().toISOString().slice(0, 10)) {
  const decisions = [];
  const patch = {};
  const lasting = [];
  const rho = typeof current.cacheReadFactor?.value === 'number' ? current.cacheReadFactor.value : 1;
  for (const [acct, a] of Object.entries(accounts)) {
    const what = `unitsPerPercentByAccount.${acct}`;
    const inF = figureInForce(current, acct);
    const lc = Array.isArray(a.perWindow) ? lastingChange(a.perWindow, inF) : { apply: false, reason: 'no per-window figures' };
    if (lc.apply) { // a lasting change replaces what is in force, hand-set or measured, and does not wait for a tighter interval
      decisions.push({ what, apply: true, kind: 'lasting', reason: 'lasting change' });
      (patch.unitsPerPercentByAccount ||= {})[acct] = lastingEntry(lc, inF, today, `account ${acct.slice(0, 8)}`);
      lasting.push({ what, account: acct.slice(0, 8), old: inF.value, new: patch.unitsPerPercentByAccount[acct].value, windows: lc.windows, from: lc.from, to: lc.to });
      continue;
    }
    const held = inF.basis === 'account' ? ordinaryHeld(a.perWindow, inF) : null; // an account without its own entry is compared with the default: its figure comes from this run
    if (held) { decisions.push({ what, apply: false, reason: held }); continue; }
    if (!a.enough) { decisions.push({ what, apply: false, reason: `only ${a.n} usable readings (need ${MIN_ROWS})` }); continue; }
    if (a.windows < MIN_APPLY_WINDOWS) { decisions.push({ what, apply: false, reason: `only ${a.windows} window(s) behind the fit (need ${MIN_APPLY_WINDOWS})` }); continue; }
    const cur = inF.basis === 'account' ? inF : unitsPerPercentFor({ account: acct }); // the entry in `current` itself (same as the file read in use)
    if (inF.basis === 'account' && isHandSet(inF)) { decisions.push({ what, apply: false, reason: `set by hand (status ${inF.status}): only a lasting change replaces it (${lc.reason})` }); continue; }
    if (!(relWidth(a.upp.interval, a.upp.value) < relWidth(cur.interval, cur.value))) {
      decisions.push({ what, apply: false, reason: `interval not tighter than the ${cur.basis === 'account' ? 'one in force' : 'default'}` });
      continue;
    }
    decisions.push({ what, apply: true, reason: cur.basis === 'account' ? 'interval tighter' : 'no figure for this account yet, interval tighter than the default' });
    (patch.unitsPerPercentByAccount ||= {})[acct] = {
      value: r1(a.upp.value), ...(a.upp.interval ? { interval: a.upp.interval.map(r1) } : {}), status: 'measured', date: today, n: a.n,
      source: `calibrate-weights.mjs ${today}: ${a.n} official weekly readings in ${a.windows} windows of this account against the requests made while it was signed in, model weights as in force, cache reads at ${rho} x API price; 90% bootstrap interval.`,
    };
  }
  return { patch, decisions, lasting };
}

export function writeUserFile(patch, file = configFilePath('plan-weights.json', stateRoot())) { // where the file already is (config/ first, then the old top-level place); config/ when new
  let cur = {};
  try { cur = JSON.parse(readFileSync(file, 'utf8')); } catch { /* none yet */ }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) cur = {};
  const next = { ...cur, ...(patch.unitsPerPercent ? { unitsPerPercent: { ...(cur.unitsPerPercent || {}), ...patch.unitsPerPercent } } : {}) };
  if (patch.unitsPerPercentByAccount) {
    next.unitsPerPercentByAccount = { ...(cur.unitsPerPercentByAccount || {}) };
    for (const [a, v] of Object.entries(patch.unitsPerPercentByAccount)) next.unitsPerPercentByAccount[a] = { ...(next.unitsPerPercentByAccount[a] || {}), ...v };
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

// The lasting-change lines: one per figure, "applied" once written, else "would be applied".
const lastingReport = (list, applied) => list.map((l) => ({ ...l, applied }));
const lastingLine = (l) => `${l.account ? `Account ${l.account}` : 'Default figure'}: ${l.old} -> ${l.new} from ${l.windows} windows (${l.from.slice(0, 10)} to ${l.to.slice(0, 10)}), lasting change ${l.applied ? 'applied' : 'would be applied'}.`;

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

// Per-account lines (account ids shortened to 8 characters).
function printAccounts(accounts, accPlan, applying) {
  for (const [acct, a] of Object.entries(accounts)) {
    const d = accPlan.decisions.find((x) => x.what === `unitsPerPercentByAccount.${acct}`);
    const cur = unitsPerPercentFor({ account: acct });
    const fit1 = a.enough ? `${a.upp.value.toFixed(1)} ${a.upp.interval ? `[${a.upp.interval[0].toFixed(1)}, ${a.upp.interval[1].toFixed(1)}]` : '-'} from ${a.n} readings in ${a.windows} windows` : `no fit (${a.n} usable readings in ${a.windows} windows)`;
    console.log(`Account ${acct.slice(0, 8)}: units per 1% ${fit1}; in force ${cur.value} (${cur.basis}); ${d && d.apply ? (applying ? 'written' : 'would be written') : `not written: ${d ? d.reason : 'no fit'}`}${a.unattributedWindows ? `; ${a.unattributedWindows} window(s) left out as unattributed (the switch time inside them is unknown)` : ''}.`);
  }
}

export function main(argv = process.argv.slice(2), opts = {}) {
  const projects = argOf(argv, '--projects') || join(claudeDir(), 'projects');
  const samplesFile = argOf(argv, '--samples') || join(stateRootPath(), 'state', 'plan-meter-samples.jsonl'); // a read: never creates the state root
  const since = argOf(argv, '--since') ? Date.parse(argOf(argv, '--since')) : NaN;
  const boot = Number(argOf(argv, '--boot')) > 0 ? Number(argOf(argv, '--boot')) : 400;
  const days = Number(argOf(argv, '--days')) >= 0 && argOf(argv, '--days') !== null ? Number(argOf(argv, '--days')) : 60;
  const scan = scanTranscripts(projects, { days, ...(opts.scan || {}) });
  // The meter samples file counts like a transcript: one that cannot be read to its end is a gap too.
  const fromSamples = readSamples(samplesFile, scan.gaps);
  // A gap (a transcript or the samples file that could not be listed, dated or read to its end) means the figures may be wrong: nothing is applied then.
  const wantApply = argv.includes('--apply');
  const apply = wantApply && scan.gaps.length === 0;
  const blockedApply = wantApply && !apply;
  const applyBlocked = blockedApply ? `--apply wrote nothing: ${scan.gaps.length} transcript file(s) or folder(s) could not be read in full (listed above). Fix them and run again.` : null;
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
  let fitReadings = readings;
  let fitReqs = scan.reqs;
  let scopeNote = '';
  if (perAccount) { // two meters in one regression would mean nothing: fit the model weights on the account in use
    const mine = currentAccount() || [...readings].reverse().find((r) => r.acct)?.acct;
    const sc = scopeToAccount(mine, readings, scan.reqs, history);
    fitReadings = sc.readings; fitReqs = sc.reqs;
    scopeNote = `${tagged.length} accounts have tagged readings: the model weights were fitted on account ${String(mine).slice(0, 8)} only, and the default unitsPerPercent is left alone (per-account rates below).`;
  }
  const own = tagged.length === 1 ? tagged[0] : currentAccount(); // the account whose meter the default figure follows
  const result = fit(fitReadings, fitReqs, { boot, since, uppFrom: perAccount ? NaN : Date.parse(current.unitsPerPercent?.windowsFrom), changes: perAccount || !own ? [] : changes[String(own).toLowerCase()] || changes[own] || [] });
  const out = {
    sources: { transcripts: scan.files, requests: scan.reqs.length, samples: fromSamples.length, transcriptReadings: scan.readings.length, readings: readings.length },
    cacheReadFactor: current.cacheReadFactor?.value ?? 1,
    ...(scan.gaps.length || scan.invalidLines.length ? { gaps: scan.gaps, invalidLines: scan.invalidLines } : {}),
    ...(applyBlocked ? { applyBlocked } : {}),
    result,
    ...(perAccount ? { accounts, accountApply: null } : {}),
  };
  const accPlan = perAccount ? applyAccountPlan(accounts, current) : { patch: {}, decisions: [], lasting: [] };
  if (perAccount) out.accountApply = accPlan;
  if (!result.enough) {
    const wrote = apply && accPlan.patch.unitsPerPercentByAccount ? writeUserFile(accPlan.patch) : null;
    if (wrote) out.written = wrote;
    out.lasting = lastingReport(accPlan.lasting, apply && !!wrote);
    out.typedLimits = typedLimitNotes(accPlan.patch, own);
    if (argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
    else {
      console.log(`Not enough usable weekly readings to fit (${result.n} rows, need ${MIN_ROWS}; ${readings.length} readings found, ${scan.reqs.length} requests). ${wrote ? 'Wrote the per-account rates only.' : 'Nothing changed.'}`);
      printAccounts(accounts, accPlan, apply);
      for (const l of out.lasting) console.log(lastingLine(l));
      for (const n of out.typedLimits) console.log(typedLine(n));
    }
    return blockedApply ? 2 : wrote ? 0 : 1;
  }
  const plan = applyPlan(result, current);
  if (perAccount) { delete plan.patch.unitsPerPercent; plan.decisions = plan.decisions.filter((d) => d.what !== 'unitsPerPercent'); plan.lasting = []; }
  out.apply = plan;
  const patchAll = { ...plan.patch, ...accPlan.patch };
  if (apply && (patchAll.models || patchAll.unitsPerPercent || patchAll.unitsPerPercentByAccount)) out.written = writeUserFile(patchAll);
  out.lasting = lastingReport([...plan.lasting, ...accPlan.lasting], !!out.written);
  out.typedLimits = typedLimitNotes(patchAll, own);
  if (argv.includes('--json')) { console.log(JSON.stringify(out, null, 2)); return blockedApply ? 2 : 0; }

  const f = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '-');
  const ivs = (iv, d = 2) => (iv ? `[${f(iv[0], d)}, ${f(iv[1], d)}]` : '-');
  const win = result.windows;
  console.log(`Plan weights fit: ${result.n} weekly readings in ${win.filter((w) => w.used).length} windows (${readings.length} distinct readings found: ${fromSamples.length} in the samples file, ${scan.readings.length} in transcripts; ${scan.reqs.length} requests from ${scan.files} transcript files). Residual sd ${f(result.rms)} points. Cache reads at ${out.cacheReadFactor} x API price.`);
  for (const w of win.filter((x) => x.excluded)) console.log(`Left out: window ending ${w.reset.slice(0, 16)}Z (${w.readings} readings): ${w.excluded}.`);
  console.log('');
  console.log('model   weight   90% interval     readings  calls      in force (interval, status)       change');
  for (const [alias, m] of Object.entries(result.models)) {
    const cur = current.models?.[alias];
    const d = plan.decisions.find((x) => x.what === `models.${alias}`);
    const inForce = cur ? `${cur.weight} ${ivs(cur.interval, 2)} ${cur.status || ''}` : '-';
    console.log(`${alias.padEnd(7)} ${f(m.weight).padEnd(8)} ${ivs(m.interval).padEnd(16)} ${String(m.readings).padEnd(9)} ${String(m.calls).padEnd(10)} ${inForce.padEnd(33)} ${alias === 'sonnet' ? 'baseline' : d && d.apply ? 'tighter' : 'no'}`);
  }
  for (const a of result.omitted) console.log(`${a.padEnd(7)} no usage in the fitted windows: weight left as it is`);
  const cu = current.unitsPerPercent;
  const du = plan.decisions.find((x) => x.what === 'unitsPerPercent');
  console.log('');
  if (scopeNote) console.log(scopeNote);
  console.log(`Units per 1% of the weekly limit (Sonnet-priced): ${f(result.upp.value, 1)} ${ivs(result.upp.interval, 1)}; in force ${cu ? `${cu.value} ${ivs(cu.interval, 1)}` : '-'}; ${perAccount ? 'default left alone' : du && du.apply ? 'tighter' : 'not tighter'}.`);
  printAccounts(accounts, accPlan, apply);
  for (const l of out.lasting) console.log(lastingLine(l));
  for (const n of out.typedLimits) console.log(typedLine(n));
  if (apply) console.log(out.written ? `Wrote the tighter figures to ${out.written}.` : 'Nothing is tighter than what is in force: no file written.');
  else if (scan.gaps.length === 0 && (patchAll.models || patchAll.unitsPerPercent || patchAll.unitsPerPercentByAccount)) console.log('Run again with --apply to write the tighter figures to the per-user file.');
  return blockedApply ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(); } catch (e) { console.log(`calibrate-weights failed: ${e && e.message}`); process.exitCode = 1; }
}
