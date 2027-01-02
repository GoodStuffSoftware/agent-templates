// Shared helpers for the code index hooks (hooks/code-store.mjs and the read, grep and Bash hooks): option gates, a read-only DB open that
// fails open, telemetry/code-index.jsonl rows, detached hidden CLI kicks, per-view debounce stamps, dirty marks and the small
// per-agent state file ("named symbols").
//
// Hook rules (plan 1.7): no WASM, no parse, no process except the detached hidden kick, SQLite read-only with a 50 ms busy timeout,
// every error fails open. This module statically imports only node builtins and context.mjs; db.mjs and repos.mjs load on demand
// (loadDb / loadRepos), so a hook whose feature is off pays nothing.
//
// Test seam: when AC_CODE_INDEX_KICK_LOG names a file, kickCli appends the argument list as a JSON line there instead of spawning.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { appendLog, opt, stateDir } from './context.mjs';

const CLI = fileURLToPath(new URL('../../scripts/code-index.mjs', import.meta.url));

/** True when every named option is on. A missing option reads as off. */
export function gateOn(...names) {
  try { return names.every((n) => opt(n, false) === true); } catch { return false; }
}

/** <state>/state/code-index (not created here). */
export function indexDir() { return join(stateDir(), 'code-index'); }

/** A grep operand that names logs, env or config files: the index does not answer for those (bash-tail's grep rewrite and the code search trial). */
export const CI_LOGS_CONFIG = /(^|[\\/])(logs?|\.env)([\\/]|$)|\.(log|json|ya?ml|toml|ini|cfg|conf|env|properties|lock)$/i;

let _repos;
/** repos.mjs (hashId, normPath, readHead, gitDirs), loaded once. */
export async function loadRepos() { return (_repos ??= await import('../../scripts/lib/code-index/repos.mjs')); }
let _db;
export async function loadDb() { return (_db ??= await import('../../scripts/lib/code-index/db.mjs')); }

/** Folder names that identify the repo at or above `cwd`: its own, plus the main checkout's when it is a linked worktree. [] outside a repo. Read-only .git files. */
export function repoNamesFor(cwd) {
  let d = String(cwd || '');
  for (let i = 0; d && i < 40; i++) {
    const dotGit = join(d, '.git');
    if (existsSync(dotGit)) {
      const names = [basename(d)];
      try {
        if (statSync(dotGit).isFile()) { // linked worktree: .git is a file "gitdir: <main>/.git/worktrees/<name>"
          const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
          const gd = m ? resolve(d, m[1].trim()) : '';
          const common = gd && existsSync(join(gd, 'commondir')) ? resolve(gd, readFileSync(join(gd, 'commondir'), 'utf8').trim()) : '';
          if (common) names.push(basename(dirname(common)));
        }
      } catch { /* the folder name alone */ }
      return names;
    }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return [];
}

/** Is the repo at or above `cwd` listed in code_index_projects (case-insensitive prefix of its folder name or of the main checkout's)? Empty list = no repo. */
export function projectListed(cwd) {
  try {
    const wanted = String(opt('code_index_projects', '')).split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (!wanted.length) return false;
    return repoNamesFor(cwd).some((n) => wanted.some((w) => n.toLowerCase().startsWith(w)));
  } catch { return false; }
}

/** True when the code index is on (code_store and code_index) and the repo at or above `cwd` is in code_index_projects: the code index serves it. */
export function indexActiveFor(cwd) { return gateOn('code_store', 'code_index') && projectListed(cwd); }

/**
 * Nearest folder at or above `start` that holds a .git entry, else null. Scoped by default: while code_index is on, a repo that
 * code_index_projects does not list gives null, so every code_index path (grep context, read narrowing, Bash rewrite) stays inside
 * the list. Index upkeep passes { unscoped: true }.
 */
export function findRoot(start, { unscoped = false } = {}) {
  try {
    let d = String(start || '');
    if (!d) return null;
    for (let i = 0; i < 40; i++) {
      if (existsSync(join(d, '.git'))) {
        if (!unscoped && opt('code_index', false) === true && !projectListed(d)) return null;
        return d;
      }
      const up = dirname(d);
      if (up === d) return null;
      d = up;
    }
  } catch { /* fail open */ }
  return null;
}

/** Stable per-view key (16 hex): the telemetry hash of the normalised view path. */
export async function viewKey(root) { const r = await loadRepos(); return r.hashId(r.normPath(root)); }

/** Read-only code.db handle (busy timeout 50 ms), or null when it is missing, old or unreadable. Caller closes it. */
export async function openIndexRo() {
  try {
    const m = await loadDb();
    const p = join(indexDir(), 'code.db');
    if (!existsSync(p)) return null;
    return m.openCodeDb({ path: p, readOnly: true, busyTimeoutMs: 50 });
  } catch { return null; }
}

export function closeQuiet(db) { try { db && db.close(); } catch { /* ignore */ } }

/** One telemetry/code-index.jsonl row. `p` is the hook payload (session and agent ids). */
export function logRow(feature, action, p, fields = {}) {
  try {
    appendLog('code-index.jsonl', {
      ts: new Date().toISOString(), session_id: String(p?.session_id ?? ''), session: String(p?.session_id ?? ''),
      agent: String(p?.agent_id ?? ''), feature, action, ...fields,
    });
  } catch { /* telemetry never changes a hook */ }
}

const AGENT_ID_OK = /^[A-Za-z0-9_-]{1,64}$/;
/** True for an agent id that is safe to put on a command line and in a telemetry row. */
export const validAgentId = (id) => AGENT_ID_OK.test(String(id ?? ''));
/** A command-position call of the query CLI: `node <path>/code-index.mjs search|outline`, at the start or after ; & | ( or a newline. */
const CI_QUERY_CALL = /(^|[;&|(\n])(\s*(?:[A-Za-z_]\w*=\S*\s+)*node(?:\.exe)?\s+(?:"[^"\n]*code-index\.mjs"|'[^'\n]*code-index\.mjs'|[^\s"'|;&()]*code-index\.mjs)\s+(?:search|outline))(?=\s|$)/g;

/** True when index `idx` of `s` lies inside a quoted string (a plain left-to-right scan; a backslash escapes outside single quotes). */
function inQuotes(s, idx) {
  let q = '';
  for (let i = 0; i < idx; i++) {
    const c = s[i];
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === '\\') { i++; continue; }
    if (q === '"') { if (c === '"') q = ''; continue; }
    if (c === '"' || c === "'") q = c;
  }
  return q !== '';
}

/**
 * Put the calling worker's id on a code index query call, so the CLI's telemetry row can say who asked (the environment of a Bash call
 * carries the session id only, and every worker of a session shares it). Inserts ` --agent-id <id>` after `search` or `outline` in each
 * call of the CLI that stands in command position outside any quotes. Nothing else changes: the flag is read by the CLI and by no one else.
 * Returns the new command, or null when there is nothing to tag or any doubt (no valid id, a heredoc, already tagged, a call only
 * mentioned in text). Pure string work, no I/O.
 */
export function tagAgentId(command, agentId) {
  try {
    const c = String(command ?? ''); const id = String(agentId ?? '');
    if (!AGENT_ID_OK.test(id) || !c.includes('code-index.mjs') || c.includes('<<') || c.includes('--agent-id')) return null;
    const spots = [];
    for (const m of c.matchAll(CI_QUERY_CALL)) {
      const start = m.index + m[1].length;
      if (!inQuotes(c, start)) spots.push(start + m[2].length);
    }
    if (!spots.length) return null;
    let out = c;
    for (const at of spots.reverse()) out = `${out.slice(0, at)} --agent-id ${id}${out.slice(at)}`;
    return out;
  } catch { return null; }
}

/** Start `node scripts/code-index.mjs <args>` detached and hidden; returns true when started (or logged under the test seam). */
export function kickCli(args, { cwd } = {}) {
  try {
    const stub = process.env.AC_CODE_INDEX_KICK_LOG;
    if (stub) { appendFileSync(stub, JSON.stringify(args) + '\n'); return true; }
    if (!existsSync(CLI)) return false;
    const child = spawn(process.execPath, [CLI, ...args], { detached: true, windowsHide: true, stdio: 'ignore', cwd: cwd || undefined });
    child.on('error', () => { /* a failed kick is never an error for the hook */ });
    child.unref();
    return true;
  } catch { return false; }
}

/**
 * True for a throwaway copy of a repository: a folder under the system temp folder with an `ac-review-` segment (the review runner's
 * worktrees). The main checkout's own kick covers the same repository, so hooks start no build, sweep or refill from such a copy.
 * Searching from it is not affected (this only gates kicks).
 */
export function isThrowawayCopy(root) {
  try {
    const norm = (x) => resolve(String(x)).replace(/\\/g, '/').toLowerCase();
    const r = norm(root), t = norm(tmpdir()).replace(/\/+$/, '') + '/';
    return r.startsWith(t) && r.slice(t.length).split('/').some((seg) => seg.startsWith('ac-review-'));
  } catch { return false; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

/**
 * Is a symbol fill unfinished with no driver alive? Two small file reads, no process, no store: pending-refill.json names a dead pid
 * (the driver was stopped mid-fill), or there is no live marker and fill-state.json (written by the driver when it stopped with files
 * still waiting, whatever the reason; removed when nothing is left) says so. A marker being written, or alive, means a driver is on it.
 */
export function fillUnfinished() {
  try {
    const dir = indexDir();
    let m = null;
    try { m = JSON.parse(readFileSync(join(dir, 'pending-refill.json'), 'utf8')); } catch (e) { if (existsSync(join(dir, 'pending-refill.json'))) return false; }
    if (m) return !pidAlive(m.pid);
    try { return JSON.parse(readFileSync(join(dir, 'fill-state.json'), 'utf8')).unfinished === true; } catch { return false; }
  } catch { return false; }
}

/** A branch landed (pr-wait merged, git-brief landed): drop its non-main views. code_store gates it; never throws. */
export function kickLanded(branch) {
  try {
    const b = String(branch || '').trim();
    if (!b || b.startsWith('-') || !gateOn('code_store')) return false;
    return kickCli(['sweep', '--landed', b]);
  } catch { return false; }
}

const safe = (s) => String(s).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);

/**
 * true when `name`/`key` last fired more than `ms` ago (or never); the stamp is touched in the same call, so concurrent hooks
 * may both pass once, which only costs a second single-flight kick.
 */
export function debounce(name, key, ms, now = Date.now()) {
  try {
    const dir = join(indexDir(), 'stamps');
    const f = join(dir, `${safe(name)}-${safe(key)}`);
    let age = Infinity;
    try { age = now - statSync(f).mtimeMs; } catch { /* no stamp yet */ }
    if (age < ms) return false;
    mkdirSync(dir, { recursive: true });
    try { utimesSync(f, new Date(now), new Date(now)); } catch { writeFileSync(f, String(now)); }
    return true;
  } catch { return false; }
}

/**
 * Does the checkout at `root` (a worktree) still lack its own view while its repository is indexed and not excluded? One read-only store query
 * with the 50 ms busy timeout, no process. False on any doubt (no store, a view exists, repo unknown or excluded, any error): the hook then starts nothing.
 */
export async function needsOwnView(root) {
  let db = null;
  try {
    db = await openIndexRo();
    if (!db) return false;
    const nv = await import('../../scripts/lib/code-index/new-views.mjs');
    return nv.viewNeed(db, root).state === 'needs-view';
  } catch { return false; } finally { closeQuiet(db); }
}

/** The viewNeed state of `root` read on an open read-only handle ('needs-view', 'not-indexed', 'excluded', 'has-view', ...); 'not-indexed' on any error. */
export async function needsOwnViewIn(db, root) {
  try { return (await import('../../scripts/lib/code-index/new-views.mjs')).viewNeed(db, root).state; } catch { return 'not-indexed'; }
}

/** Age in ms of a file in the index dir, or Infinity when it does not exist. */
export function ageMs(name, now = Date.now()) {
  try { return now - statSync(join(indexDir(), name)).mtimeMs; } catch { return Infinity; }
}

/** Append one root-relative path to dirty/<view key>.jsonl: {"path":"a/b.mjs"} per line. */
export function appendDirty(key, relPath, now = Date.now()) {
  try {
    const dir = join(indexDir(), 'dirty');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `${safe(key)}.jsonl`), JSON.stringify({ path: relPath }) + '\n');
    return true;
  } catch { return false; }
}

function agentFile(sid, aid) {
  const h = createHash('sha256').update(`${sid}\0${aid || ''}`).digest('hex').slice(0, 16);
  return join(indexDir(), 'agents', `${h}.json`);
}

/** Per-agent state: { symbols: string[] (names the agent searched for, newest last, max 5) }. */
export function readAgentState(sid, aid) {
  try {
    const o = JSON.parse(readFileSync(agentFile(sid, aid), 'utf8'));
    return { symbols: Array.isArray(o.symbols) ? o.symbols : [] };
  } catch { return { symbols: [] }; }
}

export function writeAgentState(sid, aid, state) {
  try {
    const f = agentFile(sid, aid);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ symbols: (state.symbols || []).slice(-5) }));
    return true;
  } catch { return false; }
}

/** Record a symbol name the agent searched for (read-cap's narrowing reads it back). */
export function noteNamedSymbol(sid, aid, name) {
  const s = readAgentState(sid, aid);
  s.symbols = [...s.symbols.filter((x) => x !== name), String(name)];
  return writeAgentState(sid, aid, s);
}

export const namedSymbols = (sid, aid) => readAgentState(sid, aid).symbols;

/** The file paths a Pre/PostToolUse edit payload touches (Edit, Write, MultiEdit: file_path; NotebookEdit: notebook_path). */
export function editedPath(p) {
  const i = p?.tool_input;
  const f = i && (i.file_path || i.notebook_path);
  return typeof f === 'string' && f ? f : null;
}

/** Hook entry guard: run `main` only when this file is the process script (so tests can import the handlers). */
export function isMain(metaUrl) {
  try { return !!process.argv[1] && realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]); } catch { return false; }
}
