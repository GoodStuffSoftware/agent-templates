// Grammar and web-tree-sitter runtime distribution for the code index (ADR 0011, plan 1.2).
// The plugin ships zero npm dependencies. When the feature is on, the pinned tarballs are fetched from
// registry.npmjs.org, verified against the sha512 pinned in config/code-index-grammars.json, and only
// the allow-listed files are extracted (*.wasm and queries/tags.scm from grammars; the listed files from the runtime)
// into <state>/code-index/grammars/<pkg>@<ver>/. Temp dir then rename; nothing is executed at fetch time.
// Any failure returns { ok:false, error } so the caller indexes that language identifiers-only and retries next build.
import { readFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync, openSync, writeSync, closeSync, statSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stateDir } from '../../../hooks/lib/context.mjs';
import { verifyIntegrity, extractTarGz, TarError } from './tar.mjs';
import { breakStale } from './db.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const CONFIG_PATH = join(HERE, '..', '..', '..', 'config', 'code-index-grammars.json');
export const REGISTRY = 'https://registry.npmjs.org';
export const FETCH_TIMEOUT_MS = 60_000;
export const MAX_DOWNLOAD = 48 * 1024 * 1024; // largest pinned tarball is under 5 MB
const MARKER = '.verified';
const PKG_RE = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/;
const VER_RE = /^\d+\.\d+\.\d+$/;
const INTEG_RE = /^sha512-[A-Za-z0-9+/]{86}==$/;
const SAFE_FILE_RE = /^[A-Za-z0-9._-]+$/;

// ---- config ---------------------------------------------------------------------------------------------------------

function fail(msg) { throw new Error(`code-index-grammars: ${msg}`); }

function checkPin(p, where) {
  if (!p || typeof p !== 'object') fail(`${where}: not an object`);
  if (typeof p.package !== 'string' || !PKG_RE.test(p.package)) fail(`${where}: bad package name`);
  if (typeof p.version !== 'string' || !VER_RE.test(p.version)) fail(`${where}: version must be an exact x.y.z`);
  if (typeof p.integrity !== 'string' || !INTEG_RE.test(p.integrity)) fail(`${where}: integrity must be sha512-<base64>`);
  if (p.maxInflated !== undefined && !(Number.isInteger(p.maxInflated) && p.maxInflated > 0 && p.maxInflated <= 512 * 1024 * 1024)) {
    fail(`${where}: maxInflated must be a positive integer up to 512 MiB`);
  }
}

// Validate the parsed config; throws on a bad shape. Returns the object unchanged.
export function validatePins(cfg) {
  if (!cfg || typeof cfg !== 'object' || cfg.schema !== 1) fail('schema must be 1');
  if (cfg.registry !== REGISTRY) fail(`registry must be ${REGISTRY}`);
  const rt = cfg.runtime;
  checkPin(rt, 'runtime');
  if (!Array.isArray(rt.files) || !rt.files.length || !rt.files.every((f) => typeof f === 'string' && SAFE_FILE_RE.test(f))) fail('runtime.files must be plain top-level file names');
  for (const k of ['entry', 'wasm']) if (typeof rt[k] !== 'string' || !rt.files.includes(rt[k])) fail(`runtime.${k} must be one of runtime.files`);
  if (!cfg.grammars || typeof cfg.grammars !== 'object' || !Object.keys(cfg.grammars).length) fail('grammars is empty');
  const seenExt = new Map();
  for (const [id, g] of Object.entries(cfg.grammars)) {
    if (!/^[a-z0-9-]+$/.test(id)) fail(`grammar id ${JSON.stringify(id)}`);
    checkPin(g, `grammars.${id}`);
    if (!g.languages || typeof g.languages !== 'object' || !Object.keys(g.languages).length) fail(`grammars.${id}: languages is empty`);
    for (const [lang, l] of Object.entries(g.languages)) {
      if (!/^[a-z0-9-]+$/.test(lang)) fail(`grammars.${id}: language ${JSON.stringify(lang)}`);
      if (!l || typeof l.wasm !== 'string' || !/^[A-Za-z0-9._-]+\.wasm$/.test(l.wasm)) fail(`grammars.${id}.${lang}: wasm must be a top-level *.wasm name`);
      if (!Array.isArray(l.extensions) || !l.extensions.length || !l.extensions.every((e) => typeof e === 'string' && /^\.[a-z0-9+_-]+$/i.test(e))) fail(`grammars.${id}.${lang}: bad extensions`);
      for (const e of l.extensions) {
        if (seenExt.has(e)) fail(`extension ${e} claimed by ${seenExt.get(e)} and ${lang}`);
        seenExt.set(e, lang);
      }
    }
  }
  return cfg;
}

export function loadPins(path = CONFIG_PATH) {
  return validatePins(JSON.parse(readFileSync(path, 'utf8')));
}

// ---- lookup (offline, no side effects) ------------------------------------------------------------------------------

// { language, grammar } for a file extension (".ts"), or null.
export function languageForExtension(ext, cfg = loadPins()) {
  const e = String(ext || '').toLowerCase();
  if (e === '.vue') return { language: 'vue', grammar: 'javascript' }; // script blocks only; parse.mjs picks the JavaScript or TypeScript grammar
  for (const [id, g] of Object.entries(cfg.grammars)) {
    for (const [language, l] of Object.entries(g.languages)) if (l.extensions.includes(e)) return { language, grammar: id };
  }
  return null;
}

/** Bump when a query file or the extraction rules change: it is part of content.parser (the `+qN` at its end). */
export const QUERY_REV = 2;
/**
 * A language whose queries changed later has its own revision here; every other language stays on QUERY_REV, so a change to one language
 * never makes another language's stored rows old. A stored row of such a language with a lower revision is read again by the refill (indexer.mjs).
 * cpp 3: calls written `Ns::fn()` and template calls (`make<T>()`, `obj.tmpl<T>()`) are stored.
 */
export const LANGUAGE_QUERY_REV = { cpp: 3 };
export const queryRevOf = (language) => LANGUAGE_QUERY_REV[language] ?? QUERY_REV;

let pluginVersionCache;
/** This copy's plugin version, reduced to characters that are safe in a stored name and a LIKE pattern ('unknown' when unreadable). */
export function pluginVersion() {
  if (pluginVersionCache === undefined) {
    try { pluginVersionCache = String(JSON.parse(readFileSync(join(HERE, '..', '..', '..', '.claude-plugin', 'plugin.json'), 'utf8')).version || '').replace(/[^0-9A-Za-z.-]/g, '') || 'unknown'; }
    catch { pluginVersionCache = 'unknown'; }
  }
  return pluginVersionCache;
}

export function languages(cfg = loadPins()) {
  const out = [];
  for (const [id, g] of Object.entries(cfg.grammars)) for (const language of Object.keys(g.languages)) out.push({ language, grammar: id });
  return out;
}

export function grammarsRoot(dir) { return dir || join(stateDir(), 'code-index', 'grammars'); }
function pkgFolder(p) { return `${p.package.replace('/', '__')}@${p.version}`; }
export function pinDir(pin, root) { return join(grammarsRoot(root), pkgFolder(pin)); }

function readyDir(pin, root) {
  const d = pinDir(pin, root);
  try { return readFileSync(join(d, MARKER), 'utf8').trim() === pin.integrity ? d : null; } catch { return null; }
}

// Paths of an already-fetched grammar, or null. No network.
export function installedGrammar(id, { cfg = loadPins(), dir } = {}) {
  const g = cfg.grammars[id];
  if (!g) return null;
  const d = readyDir(g, dir);
  if (!d) return null;
  const langs = {};
  for (const [lang, l] of Object.entries(g.languages)) {
    langs[lang] = join(d, l.wasm);
    if (!existsSync(langs[lang])) return null; // a marker without its file (damaged or half-copied folder) does not count as installed
  }
  const tags = join(d, 'queries', 'tags.scm');
  return { id, dir: d, wasm: langs, tags: existsSync(tags) ? tags : null };
}

// Paths of an already-fetched runtime, or null. `entry` is a file path; use pathToFileURL(entry).href to import it.
export function installedRuntime({ cfg = loadPins(), dir } = {}) {
  const rt = cfg.runtime;
  const d = readyDir(rt, dir);
  if (!d || !existsSync(join(d, rt.entry)) || !existsSync(join(d, rt.wasm))) return null;
  return { dir: d, entry: join(d, rt.entry), entryUrl: pathToFileURL(join(d, rt.entry)).href, wasm: join(d, rt.wasm), version: rt.version };
}

// ---- fetch ----------------------------------------------------------------------------------------------------------

export function tarballUrl(pin, registry = REGISTRY) {
  const base = pin.package.includes('/') ? pin.package.split('/')[1] : pin.package;
  return `${registry}/${pin.package}/-/${base}-${pin.version}.tgz`;
}

// AGENT_COMPANION_GRAMMAR_FETCH_NO_NET=1 keeps the index text-only without a network call: the real fetch is refused, an injected one (tests) is not.
export const noNet = (env = process.env) => !!env.AGENT_COMPANION_GRAMMAR_FETCH_NO_NET && env.AGENT_COMPANION_GRAMMAR_FETCH_NO_NET !== '0';

async function download(url, { fetchImpl, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  if (!url.startsWith(`${REGISTRY}/`)) throw new Error('refusing a non-registry url');
  if (!fetchImpl) {
    if (noNet()) throw new Error('downloads switched off (AGENT_COMPANION_GRAMMAR_FETCH_NO_NET)');
    fetchImpl = globalThis.fetch;
  }
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (!res.ok) throw new Error(`http ${res.status}`);
  const len = Number(res.headers && res.headers.get && res.headers.get('content-length'));
  if (len > MAX_DOWNLOAD) throw new Error('download too large');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_DOWNLOAD) throw new Error('download too large');
  return buf;
}

// Fetch + verify + extract one pin into its folder. allow(rel) picks the files. Returns the folder.
async function fetchPin(pin, allow, opts) {
  const root = grammarsRoot(opts.dir);
  const final = pinDir(pin, root);
  const buf = opts.tarball ? opts.tarball : await download(tarballUrl(pin), opts);
  verifyIntegrity(buf, pin.integrity);
  const tmp = `${final}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(dirname(final), { recursive: true });
    mkdirSync(tmp, { recursive: true });
    const written = extractTarGz(buf, tmp, allow, pin.maxInflated ? { maxInflated: pin.maxInflated } : {});
    if (!written.length) throw new TarError('empty', 'no allowed files in tarball');
    writeFileSync(join(tmp, MARKER), `${pin.integrity}\n`);
    rmSync(final, { recursive: true, force: true });
    renameSync(tmp, final);
  } catch (e) {
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
    throw e;
  }
  return final;
}

// Make sure one grammar (by config id) is present and verified. opts: { cfg, dir, fetchImpl, timeoutMs, tarball (tests) }.
// Resolves { ok:true, ...installedGrammar } or { ok:false, error }; never throws.
export async function ensureGrammar(id, opts = {}) {
  try {
    const cfg = opts.cfg || loadPins();
    const g = cfg.grammars[id];
    if (!g) return { ok: false, error: `unknown grammar ${id}` };
    let have = installedGrammar(id, { cfg, dir: opts.dir });
    if (!have) {
      const wasms = new Set(Object.values(g.languages).map((l) => l.wasm));
      await fetchPin(g, (rel) => wasms.has(rel) || rel === 'queries/tags.scm', { ...opts, cfg });
      have = installedGrammar(id, { cfg, dir: opts.dir });
    }
    if (!have) return { ok: false, error: 'extracted folder not ready' };
    for (const [lang, p] of Object.entries(have.wasm)) if (!existsSync(p)) return { ok: false, error: `${lang}: wasm missing from package` };
    return { ok: true, ...have };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200) };
  }
}

// Same for the web-tree-sitter runtime.
export async function ensureRuntime(opts = {}) {
  try {
    const cfg = opts.cfg || loadPins();
    const rt = cfg.runtime;
    let have = installedRuntime({ cfg, dir: opts.dir });
    if (!have) {
      const files = new Set(rt.files);
      await fetchPin(rt, (rel) => files.has(rel), { ...opts, cfg });
      have = installedRuntime({ cfg, dir: opts.dir });
    }
    if (!have) return { ok: false, error: 'extracted folder not ready' };
    return { ok: true, ...have };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200) };
  }
}

// Fetch every grammar listed (default: all) and the runtime. Returns { runtime, grammars: {id: result} }.
export async function ensureAll(ids, opts = {}) {
  const cfg = opts.cfg || loadPins();
  const want = ids || Object.keys(cfg.grammars);
  const runtime = await ensureRuntime({ ...opts, cfg });
  const grammars = {};
  for (const id of want) grammars[id] = await ensureGrammar(id, { ...opts, cfg });
  return { runtime, grammars };
}

// ---- what is installed, and the retry rules for fetching the rest ---------------------------------------------------
// The worker (index-worker.mjs) calls ensureGrammarsBackoff before a build and after the small jobs. It is the only caller outside tests:
// no hook waits on it. One shared state file and one lock file under the grammars folder keep several sessions and worktrees from fetching
// at once or in a loop: a failed run (offline, bad hash, 404) sets the next try 10 minutes out, doubling to a 6 hour cap.

export const FETCH_BACKOFF_BASE_MS = 10 * 60 * 1000;
export const FETCH_BACKOFF_CAP_MS = 6 * 3600 * 1000;
export const FETCH_LOCK_STALE_MS = 10 * 60 * 1000;
export const FETCH_BUDGET_MS = 4 * 60 * 1000; // one run stops starting new downloads after this
const statePath = (root) => join(grammarsRoot(root), 'fetch-state.json');
const lockPath = (root) => join(grammarsRoot(root), 'fetch.lock');
const delayFor = (n) => (n > 0 ? Math.min(FETCH_BACKOFF_CAP_MS, FETCH_BACKOFF_BASE_MS * 2 ** (n - 1)) : 0);

/** The fetch state: { failures, lastAttempt, nextAt, errors: {id: message}, lastOk } (zeros when never tried). Never throws. */
export function readFetchState(dir) {
  try {
    const s = JSON.parse(readFileSync(statePath(dir), 'utf8'));
    return { failures: Number(s.failures) || 0, lastAttempt: Number(s.lastAttempt) || 0, nextAt: Number(s.nextAt) || 0, lastOk: Number(s.lastOk) || 0, errors: s.errors && typeof s.errors === 'object' ? s.errors : {} };
  } catch { return { failures: 0, lastAttempt: 0, nextAt: 0, lastOk: 0, errors: {} }; }
}

function writeFetchState(dir, st) {
  try {
    mkdirSync(grammarsRoot(dir), { recursive: true });
    const tmp = `${statePath(dir)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(st));
    renameSync(tmp, statePath(dir));
  } catch { /* best effort: a lost state only costs one more attempt */ }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

function takeFetchLock(dir, now) {
  const p = lockPath(dir);
  mkdirSync(grammarsRoot(dir), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(p, 'wx');
      try { writeSync(fd, JSON.stringify({ pid: process.pid, at: now })); } finally { closeSync(fd); }
      return true;
    } catch (e) {
      if (e?.code !== 'EEXIST') return false;
      // Read the lock BEFORE judging it and hand that read to breakStale (db.mjs, the same helper the store lock uses): it removes the file only
      // while it still holds those bytes, so two processes that both found it stale cannot delete each other's fresh lock.
      let raw = null;
      try { raw = readFileSync(p, 'utf8'); } catch { continue; } // gone in between: take it on the next attempt
      let held = null;
      try { held = JSON.parse(raw); } catch { /* being written, or junk */ }
      let fresh = false;
      if (held) fresh = pidAlive(held.pid) && now - Number(held.at || 0) < FETCH_LOCK_STALE_MS;
      else { try { fresh = now - statSync(p).mtimeMs < 5000; } catch { fresh = false; } }
      if (fresh) return false;
      breakStale(p, raw);
    }
  }
  return false;
}

// Leftovers of a run that died between extract and rename (<pkg>@<ver>.tmp-<pid>-<ms>): never read as installed, only disk. Called under the lock.
function sweepTmpFolders(dir, now) {
  try {
    for (const e of readdirSync(grammarsRoot(dir), { withFileTypes: true })) {
      if (!e.isDirectory() || !/\.tmp-\d+-\d+$/.test(e.name)) continue;
      const at = Number(e.name.split('-').pop());
      if (now - at > FETCH_LOCK_STALE_MS) rmSync(join(grammarsRoot(dir), e.name), { recursive: true, force: true });
    }
  } catch { /* best effort */ }
}

function dropFetchLock(dir) {
  try {
    const held = JSON.parse(readFileSync(lockPath(dir), 'utf8'));
    if (held.pid === process.pid) rmSync(lockPath(dir), { force: true });
  } catch { /* gone */ }
}

/**
 * What is on disk, no network: { runtime: bool, grammars: {id: bool}, languages: [language ids whose grammar and the runtime are ready], missing: [ids], complete, state }.
 * `languages` is what the parser can actually use now.
 */
export function grammarStatus({ cfg = loadPins(), dir } = {}) {
  const runtime = !!installedRuntime({ cfg, dir });
  const grammars = {};
  const languages = [];
  for (const [id, g] of Object.entries(cfg.grammars)) {
    const have = !!installedGrammar(id, { cfg, dir });
    grammars[id] = have;
    if (have && runtime) languages.push(...Object.keys(g.languages));
  }
  // .vue files need the JavaScript grammar, and the TypeScript one for a block with lang="ts": ready only when both are.
  if (languages.includes('javascript') && languages.includes('typescript')) languages.push('vue');
  const missing = [...(runtime ? [] : ['runtime']), ...Object.keys(grammars).filter((id) => !grammars[id])];
  return { runtime, grammars, languages, missing, complete: !missing.length, state: readFetchState(dir) };
}

/**
 * Fetch what is missing, at most once per backoff window and once at a time across processes. opts: { cfg, dir, now, force, fetchImpl, budgetMs, timeoutMs, tarball (tests) }.
 * Resolves { ran, reason: 'complete'|'off'|'backoff'|'locked'|'fetched'|'failed', installed: [ids newly installed], failed: {id: message}, nextAt?, status }. Never throws.
 * Failure of one package does not stop the others, except the runtime: without it nothing is usable, so the run ends there.
 */
export async function ensureGrammarsBackoff(opts = {}) {
  const now = opts.now ?? Date.now();
  try {
    const cfg = opts.cfg || loadPins();
    const o = { ...opts, cfg };
    const before = grammarStatus({ cfg, dir: opts.dir });
    if (before.complete) return { ran: false, reason: 'complete', installed: [], failed: {}, status: before };
    // Downloads switched off: nothing to try, so no lock, no failure record and no back-off to wait out after the switch is removed.
    if (!opts.fetchImpl && !opts.tarball && noNet()) return { ran: false, reason: 'off', installed: [], failed: {}, status: before };
    if (!opts.force && now < before.state.nextAt) return { ran: false, reason: 'backoff', installed: [], failed: {}, nextAt: before.state.nextAt, status: before };
    if (!takeFetchLock(opts.dir, now)) return { ran: false, reason: 'locked', installed: [], failed: {}, status: before };
    const failed = {};
    const installed = [];
    try {
      sweepTmpFolders(opts.dir, now);
      // Another process may have finished while this one waited for the lock.
      const again = grammarStatus({ cfg, dir: opts.dir });
      const budget = opts.budgetMs ?? FETCH_BUDGET_MS;
      const t0 = Date.now();
      if (!again.runtime) {
        const r = await ensureRuntime(o);
        if (r.ok) installed.push('runtime'); else failed.runtime = r.error;
      }
      if (!failed.runtime) {
        for (const id of Object.keys(cfg.grammars)) {
          if (again.grammars[id]) continue;
          if (Date.now() - t0 > budget) { failed[id] = 'time budget used up; next run continues'; continue; }
          const r = await ensureGrammar(id, o);
          if (r.ok) installed.push(id); else failed[id] = r.error;
        }
      }
      const bad = Object.keys(failed).length;
      const st = readFetchState(opts.dir);
      const next = bad
        ? { failures: st.failures + 1, lastAttempt: now, nextAt: now + delayFor(st.failures + 1), lastOk: st.lastOk, errors: failed }
        : { failures: 0, lastAttempt: now, nextAt: 0, lastOk: now, errors: {} };
      writeFetchState(opts.dir, next);
      return { ran: true, reason: bad ? 'failed' : 'fetched', installed, failed, nextAt: next.nextAt || undefined, status: grammarStatus({ cfg, dir: opts.dir }) };
    } finally { dropFetchLock(opts.dir); }
  } catch (e) {
    return { ran: false, reason: 'failed', installed: [], failed: { _: String((e && e.message) || e).slice(0, 200) } };
  }
}

// ---- languages whose parser would not load (written by the refill slice, read by the status line) ---------------------------------------
// A refill slice that meets a parser that does not load (runtime or grammar) stops work on that language and records why here, so `status` can
// say it. One file next to fetch-state.json: { <language>: { reason, at } }. Cleared for a language when a file of it parses again.

const parseStatePath = (dir) => join(grammarsRoot(dir), 'parse-state.json');

/** { <language>: { reason, at } } for the languages the last refill could not load a parser for. Never throws. */
export function readParseFailures(dir) {
  try {
    const s = JSON.parse(readFileSync(parseStatePath(dir), 'utf8'));
    const out = {};
    if (s && typeof s === 'object') for (const [k, v] of Object.entries(s)) if (v && typeof v.reason === 'string') out[k] = { reason: v.reason.slice(0, 160), at: Number(v.at) || 0 };
    return out;
  } catch { return {}; }
}

/** Record (set: {language: reason}) and clear (clear: [language]) parser load failures. Best effort; never throws. */
export function writeParseFailures(dir, { set = {}, clear = [] } = {}, now = Date.now()) {
  try {
    const cur = readParseFailures(dir);
    for (const l of clear) delete cur[l];
    for (const [l, reason] of Object.entries(set)) cur[l] = { reason: String(reason).slice(0, 160), at: now };
    if (!Object.keys(cur).length) { rmSync(parseStatePath(dir), { force: true }); return; }
    mkdirSync(grammarsRoot(dir), { recursive: true });
    const tmp = `${parseStatePath(dir)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(cur));
    renameSync(tmp, parseStatePath(dir));
  } catch { /* best effort */ }
}
