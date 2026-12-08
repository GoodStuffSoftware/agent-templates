// npm library watch: has a library we depend on or evaluated shipped a new minor or major release, been deprecated, moved its
// repository or vanished from the registry, and is there a package we have not seen that fits our optimization areas?
//
// Shape (mirrors lib/release-watch.mjs): at most one network run per 24 hours, GETs to registry.npmjs.org only, no package
// code downloaded or executed, no auth, nothing about the user in a query (the queries are the fixed list of the config).
// Offline or any network error: status 'unreachable', no throw.
//
// Resilience: every request is tolerant. A failed or rate-limited package or query is skipped; the rest of the run and its
// baselines are kept. Searches run one at a time, SEARCH_GAP_MS apart. A 429 honours Retry-After up to RETRY_AFTER_MAX_MS
// (one retry), else the request is skipped; a run that saw any 429 schedules its next attempt RATE_LIMIT_RETRY_MS out
// instead of 24 hours. The whole run is capped at TOTAL_CAP_MS: what is left is abandoned (kept for the next run).
//
// Registry API used (npm registry docs, checked 2026-12-07):
//   GET /-/v1/search?text=<qualifiers>&size=N -> { objects: [{ downloads:{weekly}, flags:{insecure}, package:{name,version,
//        description,keywords,date,links:{repository}} }] }. Qualifiers used: keywords:a (a space is AND, `,` OR, `+` AND inside
//        one value), not:deprecated. (`score.detail` is clamped to 1 and useless for ranking.)
//   GET /<name>/latest (scoped: @scope%2Fname) -> { version, deprecated?: string, repository?: string|{url} }
//
// Discovery precision. The registry does the first cut (the keywords: qualifiers). On top of that a hit must have:
//   weekly downloads between minWeeklyDownloads and maxWeeklyDownloads (infrastructure packages are not candidates), a scope
//   not in excludeScopes, a release within maxAgeDays, a repository link, not flagged insecure, and a match: the query's
//   tokens (whole tokens of its keywords: values and plain words, minus the generic stoplist) found as WHOLE tokens in the
//   package name or keywords (never in the description: that is a tie-break only), at least minQueryMatch of them, at least one.
// Ranking: match score, then downloads. At most maxNewPerRun new packages per run (firstRunMaxNew on the first run).
//
// Events: 'version' (minor or major bump of a watchlist package; patch bumps are silent), 'deprecated', 'repo' (repository
// changed, compared after normalising the URL form), 'unpublished' (a watchlist package returns 404), 'new' (discovery).
// First sight of a watchlist package is its baseline: no event.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSemver, stateFile, stateRoot, configFilePath, appendLog } from '../../hooks/lib/context.mjs';

export const REGISTRY = 'https://registry.npmjs.org';
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const RATE_LIMIT_RETRY_MS = 60 * 60 * 1000;
export const FETCH_TIMEOUT_MS = 5000;
export const TOTAL_CAP_MS = 10000;
export const SEARCH_GAP_MS = 300;
export const RETRY_AFTER_MAX_MS = 5000;
export const MARKER = '[oss-watch]';
const MAX_EVENTS_KEPT = 100;
const PKG_CONCURRENCY = 3;
const DAY = 24 * 60 * 60 * 1000;

export const DEFAULTS = Object.freeze({
  minWeeklyDownloads: 50, maxWeeklyDownloads: 1000000, maxAgeDays: 180, minQueryMatch: 0.75, searchSize: 20,
  maxNewPerRun: 3, firstRunMaxNew: 5, maxFlagLines: 5,
});
// Words too generic to count toward a query match (a package that matches only on these is not on topic).
export const DEFAULT_STOPLIST = Object.freeze(['code', 'coding', 'agent', 'agents', 'llm', 'ai', 'context', 'plugin', 'plugins', 'tool', 'tools', 'cli', 'js', 'node']);

const shippedConfigPath = () => join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'oss-watch.json');
const readJsonFile = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const uniq = (a) => [...new Set(a.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))];

// npm's own rule for new names: lowercase, url-safe, optional @scope/, at most 214 characters.
const NAME_RE = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
export const validPackageName = (n) => typeof n === 'string' && n.length <= 214 && NAME_RE.test(n);

// Shipped defaults, then the user's file (<state root>/config/oss-watch.json): lists are added together, thresholds replace key by key.
export function loadConfig({ shipped = shippedConfigPath(), user } = {}) {
  const a = readJsonFile(shipped) || {};
  const b = readJsonFile(user === undefined ? configFilePath('oss-watch.json', stateRoot()) : user) || {};
  return {
    watchlist: uniq([...(a.watchlist || []), ...(b.watchlist || [])]).filter(validPackageName),
    queries: uniq([...(a.queries || []), ...(b.queries || [])]),
    thresholds: { ...DEFAULTS, ...(a.thresholds || {}), ...(b.thresholds || {}) },
  };
}

export const statePath = () => stateFile('oss-watch.json');
export function readState(file = statePath()) {
  const s = readJsonFile(file);
  return {
    attemptedAt: 0, watch: {}, seen: {}, events: [], acks: {}, extra: [],
    ...(s && typeof s === 'object' ? s : {}),
  };
}
export function writeState(state, file = statePath()) {
  try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(state)); } catch { /* fail open */ }
}

// ---- urls and names ----------------------------------------------------------------------------------------------
export function packageUrl(name) {
  if (!validPackageName(name)) throw new Error(`not a valid npm package name: ${String(name).slice(0, 60)}`);
  return `${REGISTRY}/${encodeURIComponent(name).replace(/^%40/, '@')}/latest`;
}
export const searchUrl = (text, size) => `${REGISTRY}/-/v1/search?text=${encodeURIComponent(text)}&size=${size}`;

// One form for a repository URL: https://host/path, lowercase, no .git, no trailing slash, no fragment, no www.
export function normaliseRepo(u) {
  if (typeof u !== 'string') return '';
  let s = u.trim().toLowerCase().replace(/^git\+/, '').replace(/#.*$/, '');
  if (!s) return '';
  const gh = s.match(/^(github|gitlab|bitbucket):(.+)$/);
  if (gh) s = `https://${gh[1]}.${gh[1] === 'bitbucket' ? 'org' : 'com'}/${gh[2]}`;
  else if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(s)) s = `https://github.com/${s}`; // npm's bare "owner/repo" shorthand
  else {
    const scp = s.match(/^(?:[a-z0-9_.-]+@)?([a-z0-9.-]+):(?!\/\/)(.+)$/); // git@host:owner/repo
    if (scp) s = `https://${scp[1]}/${scp[2]}`;
    else s = s.replace(/^(?:ssh|git|git\+ssh|http|https):\/\/(?:[^@/]+@)?/, 'https://').replace(/^([a-z0-9.-]+)(:\d+)?\//, 'https://$1/');
  }
  return s.replace(/^https:\/\/www\./, 'https://').replace(/\.git$/, '').replace(/\/+$/, '');
}

export const repoOf = (doc) => {
  const r = doc && doc.repository;
  return normaliseRepo(typeof r === 'string' ? r : r && r.url);
};

// 'major' | 'minor' | null (patch, equal, older, or not semver).
export function bumpKind(from, to) {
  const a = parseSemver(from); const b = parseSemver(to);
  if (!a || !b) return null;
  if (b[0] !== a[0]) return b[0] > a[0] ? 'major' : null;
  if (b[1] !== a[1]) return b[1] > a[1] ? 'minor' : null;
  return null;
}

// ---- discovery matching ------------------------------------------------------------------------------------------
const tokens = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// The tokens a query asks for: those of its `keywords:` values and its plain words; other qualifiers (not:, scope:) are not topics.
export function queryTokens(query) {
  const out = [];
  for (const part of String(query).toLowerCase().split(/\s+/).filter(Boolean)) {
    const q = part.match(/^([a-z-]+):(.*)$/);
    if (q && q[1] !== 'keywords') continue;
    out.push(...tokens(q ? q[2] : part));
  }
  return [...new Set(out)];
}

// null when the hit does not match the query, else a score: the share of the query's significant tokens found as whole tokens in the
// package name or keywords, plus 0.1 x the same share in the description (a tie-break, never enough to match on its own).
export function matchScore(pkg, query, th = DEFAULTS) {
  const stop = new Set([...DEFAULT_STOPLIST, ...(Array.isArray(th.stoplist) ? th.stoplist : [])].map((w) => String(w).toLowerCase()));
  const sig = queryTokens(query).filter((t) => !stop.has(t));
  if (!sig.length) return null;
  const have = new Set([...tokens(pkg.name), ...(pkg.keywords || []).flatMap(tokens)]);
  const inDesc = new Set(tokens(pkg.description));
  const hit = sig.filter((t) => have.has(t));
  if (!hit.length) return null; // no discriminating token in the name or keywords
  const share = hit.length / sig.length;
  if (share < th.minQueryMatch) return null;
  return share + 0.1 * (sig.filter((t) => inDesc.has(t)).length / sig.length);
}

// Does a search hit pass the thresholds for the query that found it? Returns the match score, or null.
export function scoreHit(obj, query, nowMs, th) {
  const p = obj && obj.package;
  if (!p || !p.name) return null;
  const weekly = obj.downloads && Number(obj.downloads.weekly);
  if (!(weekly >= th.minWeeklyDownloads)) return null;
  if (th.maxWeeklyDownloads && weekly > th.maxWeeklyDownloads) return null;
  const scope = p.name.startsWith('@') ? p.name.split('/')[0].toLowerCase() : '';
  if (scope && (th.excludeScopes || []).some((s) => String(s).toLowerCase() === scope)) return null;
  const when = Date.parse(p.date);
  if (!(when > 0) || nowMs - when > th.maxAgeDays * DAY) return null;
  if (!(p.links && p.links.repository)) return null;
  if (obj.flags && obj.flags.insecure) return null;
  return matchScore(p, query, th);
}
export const passesThreshold = (obj, query, nowMs, th) => scoreHit(obj, query, nowMs, th) !== null;

// ---- tolerant requests -------------------------------------------------------------------------------------------
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function retryAfterMs(res) {
  let v = null;
  try { v = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null; } catch { v = null; }
  if (v == null || v === '') return null;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

// One request. Returns { status: 'ok', doc } | { status: 'missing' } | { status: 'failed' } | { status: 'abandoned' }.
// ctx: { fetchFn, timeoutMs, deadline, now, sleep, rateLimited }.
async function request(ctx, url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = ctx.deadline - ctx.now();
    if (left <= 0) return { status: 'abandoned' };
    let res;
    try {
      res = await ctx.fetchFn(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(Math.max(1, Math.min(ctx.timeoutMs, left))) });
    } catch { return { status: 'failed' }; }
    if (!res) return { status: 'failed' };
    if (res.status === 429) {
      ctx.rateLimited = true;
      const wait = retryAfterMs(res);
      if (attempt === 0 && wait != null && wait <= RETRY_AFTER_MAX_MS && wait < ctx.deadline - ctx.now()) { await ctx.sleep(wait); continue; }
      return { status: 'failed' };
    }
    if (res.status >= 500) return { status: 'failed' };
    if (!res.ok) return { status: 'missing' }; // 404 and friends: this package, not the registry
    try { return { status: 'ok', doc: await res.json() }; } catch { return { status: 'failed' }; }
  }
  return { status: 'failed' };
}

async function inChunks(items, n, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += n) out.push(...(await Promise.all(items.slice(i, i + n).map(fn))));
  return out;
}

// ---- the run -----------------------------------------------------------------------------------------------------
// Returns { status: 'ok' | 'skipped' | 'unreachable', events }. `force` ignores the daily cadence.
// `report`: 'scout' returns every event the scout has not reported yet (including ones a manual run found) and marks them reported;
// 'manual' (default) returns only this run's events and leaves them for the scout.
export async function runOssWatch({
  fetchFn = globalThis.fetch, nowMs = Date.now(), force = false, config, stateFilePath, timeoutMs = FETCH_TIMEOUT_MS, totalMs = TOTAL_CAP_MS,
  searchGapMs = SEARCH_GAP_MS, sleepFn = realSleep, clock = Date.now, report = 'manual',
} = {}) {
  const state = readState(stateFilePath);
  const scoutView = () => {
    const out = state.events.filter((e) => !e.scouted);
    state.events = state.events.map((e) => (e.scouted ? e : { ...e, scouted: true }));
    return out;
  };
  if (!force && nowMs - (state.attemptedAt || 0) < CHECK_INTERVAL_MS) {
    if (report !== 'scout') return { status: 'skipped', events: [] };
    const pending = scoutView();
    if (pending.length) writeState(state, stateFilePath);
    return { status: 'skipped', events: pending };
  }
  const cfg = config || loadConfig();
  const th = { ...DEFAULTS, ...cfg.thresholds };
  const at = new Date(nowMs).toISOString();
  const events = [];
  const watchNames = uniq([...cfg.watchlist, ...state.extra]).filter(validPackageName);
  const ctx = { fetchFn, timeoutMs, deadline: clock() + totalMs, now: clock, sleep: sleepFn, rateLimited: false };
  if (typeof fetchFn !== 'function') return { status: 'unreachable', events: [], reason: 'no fetch' };
  let okCount = 0; let failCount = 0; let abandoned = 0;
  const tally = (r) => { if (r.status === 'ok' || r.status === 'missing') okCount++; else if (r.status === 'failed') failCount++; else abandoned++; return r; };

  const docs = await inChunks(watchNames, PKG_CONCURRENCY, async (name) => [name, tally(await request(ctx, packageUrl(name)))]);
  for (const [name, r] of docs) {
    const prev = state.watch[name];
    if (r.status === 'missing') {
      if (!(prev && prev.missing)) events.push({ at, kind: 'unpublished', pkg: name, from: prev ? prev.version : null, to: null });
      state.watch[name] = { ...(prev || { version: '', deprecated: 0, repo: '' }), missing: 1 };
      continue;
    }
    const doc = r.status === 'ok' ? r.doc : null;
    if (!doc || !doc.version) continue;
    const repo = repoOf(doc);
    const deprecated = typeof doc.deprecated === 'string' && doc.deprecated ? doc.deprecated : '';
    if (prev && !prev.missing) {
      const kind = bumpKind(prev.version, doc.version);
      if (kind) events.push({ at, kind: 'version', pkg: name, from: prev.version, to: doc.version, bump: kind });
      if (deprecated && !prev.deprecated) events.push({ at, kind: 'deprecated', pkg: name, from: null, to: deprecated.slice(0, 120) });
      const prevRepo = normaliseRepo(prev.repo);
      if (repo && prevRepo && repo !== prevRepo) events.push({ at, kind: 'repo', pkg: name, from: prevRepo, to: repo });
    }
    // a regression (older latest) is stored too, so a later re-publish of the same minor is not reported twice
    state.watch[name] = { version: doc.version, deprecated: deprecated ? 1 : 0, repo: repo || (prev && prev.repo) || '' };
  }

  // searches: serial, spaced
  const found = new Map(); // name -> { obj, score }
  let firstSearch = true;
  for (const q of cfg.queries) {
    if (!firstSearch && searchGapMs > 0) await sleepFn(searchGapMs);
    firstSearch = false;
    const r = tally(await request(ctx, searchUrl(q, th.searchSize)));
    if (r.status === 'abandoned') break;
    if (r.status !== 'ok') continue;
    for (const obj of (r.doc && Array.isArray(r.doc.objects) ? r.doc.objects : [])) {
      const name = obj && obj.package && obj.package.name;
      if (!name || watchNames.includes(name) || state.seen[name]) continue;
      const score = scoreHit(obj, q, nowMs, th);
      if (score === null) continue;
      const cur = found.get(name);
      if (!cur || score > cur.score) found.set(name, { obj, score });
    }
  }
  const cap = Object.keys(state.seen).length === 0 ? th.firstRunMaxNew : th.maxNewPerRun;
  const ranked = [...found.values()]
    .sort((x, y) => (y.score - x.score) || ((y.obj.downloads.weekly || 0) - (x.obj.downloads.weekly || 0)))
    .slice(0, cap);
  for (const { obj } of ranked) {
    state.seen[obj.package.name] = at;
    events.push({ at, kind: 'new', pkg: obj.package.name, from: null, to: obj.package.version, weekly: obj.downloads.weekly });
  }

  // Every request failed: nothing learned, nothing replaced; only the attempt time moves.
  const total = okCount + failCount + abandoned;
  const retryHourly = ctx.rateLimited;
  const nextAttemptStamp = retryHourly ? nowMs - CHECK_INTERVAL_MS + RATE_LIMIT_RETRY_MS : nowMs;
  if (total > 0 && okCount === 0) {
    writeState({ ...readState(stateFilePath), attemptedAt: nextAttemptStamp }, stateFilePath);
    return { status: 'unreachable', events: [], reason: ctx.rateLimited ? 'HTTP 429' : 'no request succeeded', rateLimited: ctx.rateLimited };
  }
  state.attemptedAt = nextAttemptStamp;
  state.events = [...state.events, ...events.map((e) => ({ ...e, acked: false, scouted: false }))].slice(-MAX_EVENTS_KEPT);
  const returned = report === 'scout' ? scoutView() : events;
  writeState(state, stateFilePath);
  return { status: 'ok', events: returned, skippedRequests: failCount + abandoned, rateLimited: ctx.rateLimited };
}

// ---- reporting ---------------------------------------------------------------------------------------------------
// One flag line per event; the marker is what the ledger counts as this feature's cost.
export function flagLine(e) {
  if (e.kind === 'version') return `${MARKER} ${e.pkg} ${e.from} -> ${e.to} (${e.bump || 'new release'})`;
  if (e.kind === 'deprecated') return `${MARKER} ${e.pkg} is deprecated: ${e.to}`;
  if (e.kind === 'repo') return `${MARKER} ${e.pkg} moved its repository: ${e.from} -> ${e.to}`;
  if (e.kind === 'unpublished') return `${MARKER} ${e.pkg} is unpublished or renamed (404 on the registry)`;
  return `${MARKER} new package ${e.pkg}${e.to ? ` ${e.to}` : ''}${e.weekly ? ` (${e.weekly} downloads/week)` : ''}`;
}

// At most maxFlagLines lines, then one "N more" line naming the CLI. Returns { text, shown } (shown = events printed).
export function flagReport(events, { maxLines = DEFAULTS.maxFlagLines, cli = 'node scripts/oss-watch.mjs list' } = {}) {
  const lines = events.slice(0, maxLines).map(flagLine);
  if (events.length > maxLines) lines.push(`${MARKER} ${events.length - maxLines} more: ${cli}`);
  return { text: lines.join('\n'), shown: Math.min(events.length, maxLines) };
}

// One telemetry row per event: {at, kind, pkg, from, to, shown}.
export function logEvents(events, shownCount, append = appendLog) {
  events.forEach((e, i) => append('oss-watch.jsonl', { at: e.at, kind: e.kind, pkg: e.pkg, from: e.from ?? null, to: e.to ?? null, shown: i < shownCount }));
}

// The scout detector section: null when off, suppressed or nothing to report, else { text, shown, events }. detect.mjs wraps it in a
// try/catch; `enabled` is the oss_watch option, `suppressed` the scout_suppress kinds.
export async function ossWatchDetector({ enabled = true, suppressed = new Set(), nowMs = Date.now(), append = appendLog, ...run } = {}) {
  if (!enabled || suppressed.has('oss_watch')) return null;
  const r = await runOssWatch({ ...run, nowMs, report: 'scout' });
  if (!r.events.length) return null;
  const rep = flagReport(r.events);
  logEvents(r.events, rep.shown, append);
  return { text: rep.text, shown: rep.shown, events: r.events };
}

// ---- ack ---------------------------------------------------------------------------------------------------------
export const DECISIONS = ['adopt', 'evaluate', 'ignore'];
const COUNTED = ['adopt', 'evaluate'];
// Only a package that was flagged or is watched can be acked. At most one adopt or evaluate row per package reaches the metric.
export function ack(pkg, decision, { nowMs = Date.now(), stateFilePath, append = appendLog, config } = {}) {
  if (!pkg || !DECISIONS.includes(decision)) throw new Error(`ack <pkg> ${DECISIONS.join('|')}`);
  if (!validPackageName(pkg)) throw new Error(`not a valid npm package name: ${String(pkg).slice(0, 60)}`);
  const state = readState(stateFilePath);
  const cfg = config || loadConfig();
  const known = state.events.some((e) => e.pkg === pkg) || pkg in state.seen || pkg in state.watch || state.extra.includes(pkg) || cfg.watchlist.includes(pkg);
  if (!known) throw new Error(`${pkg} was never flagged and is not on the watchlist; nothing to acknowledge`);
  const counted = (state.counted || []).includes(pkg); // adopt or evaluate already reached the metric for this package
  state.acks[pkg] = decision;
  state.seen[pkg] = state.seen[pkg] || new Date(nowMs).toISOString();
  state.events = state.events.map((e) => (e.pkg === pkg ? { ...e, acked: true } : e));
  // a library we chose to adopt or evaluate is watched from now on (version, deprecation, repository)
  if (COUNTED.includes(decision) && !state.extra.includes(pkg)) state.extra.push(pkg);
  const countsNow = COUNTED.includes(decision) && !counted;
  if (countsNow) state.counted = [...(state.counted || []), pkg];
  writeState(state, stateFilePath);
  if (decision === 'ignore' || countsNow) append('oss-watch.jsonl', { at: new Date(nowMs).toISOString(), kind: 'ack', pkg, decision });
  return state;
}

// Events not yet acked, newest last.
export const pendingEvents = (state) => state.events.filter((e) => !e.acked);
