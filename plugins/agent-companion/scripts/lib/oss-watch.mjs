// npm library watch: has a library we depend on or evaluated shipped a new minor or major release, been deprecated or
// moved its repository, and is there a package we have not seen that fits our feature areas?
//
// Shape (mirrors lib/release-watch.mjs): at most one network run per 24 hours (success or failure alike), a hard per-request
// timeout, GETs to registry.npmjs.org only, no package code downloaded or executed, no auth, nothing about the user in a
// query (the queries are the fixed keyword list of the config). Offline or any network error: status 'unreachable', no throw.
//
// Registry API used (npm registry docs, checked 2026-12-07):
//   GET /-/v1/search?text=<words>&size=N  -> { objects: [{ downloads:{weekly}, flags:{insecure}, searchScore,
//        package:{name,version,description,keywords,date,links:{repository}} }] }
//        (`score.detail` is clamped to 1 and useless for ranking; downloads.weekly is what ranks)
//   GET /<name>/latest (scoped: @scope%2Fname) -> { version, deprecated?: string, repository?: string|{url} }
//
// Thresholds for a NEW package (config thresholds, defaults in config/oss-watch.json): weekly downloads >= 150 (below that
// a package has no users: the search returns hundreds of one-person experiments), last published within 180 days (a code
// index that is not maintained is not worth a look), a repository link (we read source before adopting), not flagged
// insecure, and at least 75% of the query's words in name, description and keywords (the search is fuzzy; this keeps a
// package that matched on one stray word out).
//
// Events: 'version' (minor or major bump of a watchlist package; patch bumps are silent), 'deprecated', 'repo' (repository
// changed), 'new' (discovery). First sight of a watchlist package is its baseline: no event.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSemver, stateFile, stateRoot, configFilePath, appendLog } from '../../hooks/lib/context.mjs';

export const REGISTRY = 'https://registry.npmjs.org';
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const FETCH_TIMEOUT_MS = 5000;
export const MARKER = '[oss-watch]';
const MAX_EVENTS_KEPT = 100;
const CONCURRENCY = 6;
const DAY = 24 * 60 * 60 * 1000;

export const DEFAULTS = Object.freeze({
  minWeeklyDownloads: 150, maxAgeDays: 180, minQueryMatch: 0.75, searchSize: 20, maxNewPerRun: 10, maxFlagLines: 5,
});

const shippedConfigPath = () => join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'oss-watch.json');
const readJsonFile = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const uniq = (a) => [...new Set(a.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))];

// Shipped defaults, then the user's file (<state root>/config/oss-watch.json): lists are added together, thresholds override.
export function loadConfig({ shipped = shippedConfigPath(), user } = {}) {
  const a = readJsonFile(shipped) || {};
  const b = readJsonFile(user === undefined ? configFilePath('oss-watch.json', stateRoot()) : user) || {};
  return {
    watchlist: uniq([...(a.watchlist || []), ...(b.watchlist || [])]),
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

// ---- registry reads ----------------------------------------------------------------------------------------------
class Unreachable extends Error {}

async function getJson(fetchFn, url, timeoutMs) {
  let res;
  try { res = await fetchFn(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) }); } catch (e) { throw new Unreachable(String((e && e.name) || 'fetch failed')); }
  if (!res || res.status >= 500 || res.status === 429) throw new Unreachable(`HTTP ${res ? res.status : '?'}`);
  if (!res.ok) return null; // 404 and friends: this package, not the registry
  try { return await res.json(); } catch { return null; }
}

export const packageUrl = (name) => `${REGISTRY}/${String(name).startsWith('@') ? String(name).replace('/', '%2F') : name}/latest`;
export const searchUrl = (text, size) => `${REGISTRY}/-/v1/search?text=${encodeURIComponent(text)}&size=${size}`;

export const repoOf = (doc) => {
  const r = doc && doc.repository;
  const u = typeof r === 'string' ? r : r && r.url;
  return typeof u === 'string' ? u.replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git:\/\//, 'https://').trim().toLowerCase() : '';
};

// 'major' | 'minor' | null (patch, equal, older, or not semver).
export function bumpKind(from, to) {
  const a = parseSemver(from); const b = parseSemver(to);
  if (!a || !b) return null;
  if (b[0] !== a[0]) return b[0] > a[0] ? 'major' : null;
  if (b[1] !== a[1]) return b[1] > a[1] ? 'minor' : null;
  return null;
}

// Does a search hit pass the thresholds for the query that found it?
export function passesThreshold(obj, query, nowMs, th) {
  const p = obj && obj.package;
  if (!p || !p.name) return false;
  if (!((obj.downloads && Number(obj.downloads.weekly)) >= th.minWeeklyDownloads)) return false;
  const when = Date.parse(p.date);
  if (!(when > 0) || nowMs - when > th.maxAgeDays * DAY) return false;
  if (!(p.links && p.links.repository)) return false;
  if (obj.flags && obj.flags.insecure) return false;
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${p.name} ${p.description || ''} ${(p.keywords || []).join(' ')}`.toLowerCase();
  return words.length > 0 && words.filter((w) => hay.includes(w)).length / words.length >= th.minQueryMatch;
}

async function inChunks(items, n, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += n) out.push(...(await Promise.all(items.slice(i, i + n).map(fn))));
  return out;
}

// ---- the run -----------------------------------------------------------------------------------------------------
// Returns { status: 'ok' | 'skipped' | 'unreachable', events: [new events of this run] }. `force` ignores the daily cadence.
export async function runOssWatch({ fetchFn = globalThis.fetch, nowMs = Date.now(), force = false, config, stateFilePath, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const state = readState(stateFilePath);
  if (!force && nowMs - (state.attemptedAt || 0) < CHECK_INTERVAL_MS) return { status: 'skipped', events: [] };
  const cfg = config || loadConfig();
  const th = { ...DEFAULTS, ...cfg.thresholds };
  state.attemptedAt = nowMs; // success or failure: the cadence holds either way
  const at = new Date(nowMs).toISOString();
  const events = [];
  const watchNames = uniq([...cfg.watchlist, ...state.extra]);
  try {
    const docs = await inChunks(watchNames, CONCURRENCY, async (name) => [name, await getJson(fetchFn, packageUrl(name), timeoutMs)]);
    for (const [name, doc] of docs) {
      if (!doc || !doc.version) continue;
      const prev = state.watch[name];
      const repo = repoOf(doc);
      const deprecated = typeof doc.deprecated === 'string' && doc.deprecated ? doc.deprecated : '';
      if (prev) {
        const kind = bumpKind(prev.version, doc.version);
        if (kind) events.push({ at, kind: 'version', pkg: name, from: prev.version, to: doc.version, bump: kind });
        if (deprecated && !prev.deprecated) events.push({ at, kind: 'deprecated', pkg: name, from: null, to: deprecated.slice(0, 120) });
        if (repo && prev.repo && repo !== prev.repo) events.push({ at, kind: 'repo', pkg: name, from: prev.repo, to: repo });
      }
      // a regression (older latest) is stored too, so a later re-publish of the same minor is not reported twice
      state.watch[name] = { version: doc.version, deprecated: deprecated ? 1 : 0, repo: repo || (prev && prev.repo) || '' };
    }
    const found = new Map();
    const hits = await inChunks(cfg.queries, CONCURRENCY, async (q) => [q, await getJson(fetchFn, searchUrl(q, th.searchSize), timeoutMs)]);
    for (const [q, res] of hits) {
      for (const obj of (res && Array.isArray(res.objects) ? res.objects : [])) {
        const name = obj && obj.package && obj.package.name;
        if (!name || watchNames.includes(name) || state.seen[name] || found.has(name)) continue;
        if (passesThreshold(obj, q, nowMs, th)) found.set(name, obj);
      }
    }
    const ranked = [...found.values()].sort((x, y) => (y.downloads.weekly || 0) - (x.downloads.weekly || 0)).slice(0, th.maxNewPerRun);
    for (const obj of ranked) {
      state.seen[obj.package.name] = at;
      events.push({ at, kind: 'new', pkg: obj.package.name, from: null, to: obj.package.version, weekly: obj.downloads.weekly });
    }
  } catch (e) {
    if (!(e instanceof Unreachable)) throw e;
    // nothing from this run is kept (a half-read registry would swallow events); only the attempt time moves
    writeState({ ...readState(stateFilePath), attemptedAt: nowMs }, stateFilePath);
    return { status: 'unreachable', events: [], reason: e.message };
  }
  state.events = [...state.events, ...events.map((e) => ({ ...e, acked: false }))].slice(-MAX_EVENTS_KEPT);
  writeState(state, stateFilePath);
  return { status: 'ok', events };
}

// One flag line per event; the marker is what the ledger counts as this feature's cost.
export function flagLine(e) {
  if (e.kind === 'version') return `${MARKER} ${e.pkg} ${e.from} -> ${e.to} (${e.bump || 'new release'})`;
  if (e.kind === 'deprecated') return `${MARKER} ${e.pkg} is deprecated: ${e.to}`;
  if (e.kind === 'repo') return `${MARKER} ${e.pkg} moved its repository: ${e.from} -> ${e.to}`;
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

// ---- ack ---------------------------------------------------------------------------------------------------------
export const DECISIONS = ['adopt', 'evaluate', 'ignore'];
export function ack(pkg, decision, { nowMs = Date.now(), stateFilePath, append = appendLog } = {}) {
  if (!pkg || !DECISIONS.includes(decision)) throw new Error(`ack <pkg> ${DECISIONS.join('|')}`);
  const state = readState(stateFilePath);
  state.acks[pkg] = decision;
  state.seen[pkg] = state.seen[pkg] || new Date(nowMs).toISOString();
  state.events = state.events.map((e) => (e.pkg === pkg ? { ...e, acked: true } : e));
  // a library we chose to adopt or evaluate is watched from now on (version, deprecation, repository)
  if ((decision === 'adopt' || decision === 'evaluate') && !state.extra.includes(pkg)) state.extra.push(pkg);
  writeState(state, stateFilePath);
  append('oss-watch.jsonl', { at: new Date(nowMs).toISOString(), kind: 'ack', pkg, decision });
  return state;
}

// Events not yet acked, newest last.
export const pendingEvents = (state) => state.events.filter((e) => !e.acked);
