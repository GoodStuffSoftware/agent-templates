// Grammar and web-tree-sitter runtime distribution for the code index (ADR 0011, plan 1.2).
// The plugin ships zero npm dependencies. When the feature is on, the pinned tarballs are fetched from
// registry.npmjs.org, verified against the sha512 pinned in config/code-index-grammars.json, and only
// the allow-listed files are extracted (*.wasm and queries/tags.scm from grammars; the listed files from the runtime)
// into <state>/code-index/grammars/<pkg>@<ver>/. Temp dir then rename; nothing is executed at fetch time.
// Any failure returns { ok:false, error } so the caller indexes that language identifiers-only and retries next build.
import { readFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stateDir } from '../../../hooks/lib/context.mjs';
import { verifyIntegrity, extractTarGz, TarError } from './tar.mjs';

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
  for (const [id, g] of Object.entries(cfg.grammars)) {
    for (const [language, l] of Object.entries(g.languages)) if (l.extensions.includes(e)) return { language, grammar: id };
  }
  return null;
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
  for (const [lang, l] of Object.entries(g.languages)) langs[lang] = join(d, l.wasm);
  const tags = join(d, 'queries', 'tags.scm');
  return { id, dir: d, wasm: langs, tags: existsSync(tags) ? tags : null };
}

// Paths of an already-fetched runtime, or null. `entry` is a file path; use pathToFileURL(entry).href to import it.
export function installedRuntime({ cfg = loadPins(), dir } = {}) {
  const rt = cfg.runtime;
  const d = readyDir(rt, dir);
  if (!d) return null;
  return { dir: d, entry: join(d, rt.entry), entryUrl: pathToFileURL(join(d, rt.entry)).href, wasm: join(d, rt.wasm), version: rt.version };
}

// ---- fetch ----------------------------------------------------------------------------------------------------------

export function tarballUrl(pin, registry = REGISTRY) {
  const base = pin.package.includes('/') ? pin.package.split('/')[1] : pin.package;
  return `${registry}/${pin.package}/-/${base}-${pin.version}.tgz`;
}

async function download(url, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  if (!url.startsWith(`${REGISTRY}/`)) throw new Error('refusing a non-registry url');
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
