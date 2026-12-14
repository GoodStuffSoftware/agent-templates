#!/usr/bin/env node
// code-graph.mjs: opt-in code graph through the open-source graphify tool, as a CLI and a library.
// Design, forks and measured cost: docs/adr/0009-code-graph-opt-in.md.
//
//   node code-graph.mjs status [--repo PATH] [--cwd D] [--json]
//   node code-graph.mjs build  [--repo PATH] [--cwd D] [--background]
//   node code-graph.mjs update [--repo PATH] [--cwd D] [--background]
//   node code-graph.mjs query "<question>" [--repo PATH | --all] [--cwd D] [--budget N]
//     --repo PATH names a repo outright (an alias of --cwd). From a plain folder that holds repos (not itself in a git repo),
//     status lists each matching repo below it, and query takes --all to ask each of them.
//   node code-graph.mjs stats [--since 7d]     nudges, queries and the follow-up rate, read from the telemetry log
//
// Library for hooks (never spawns, reads config and one small state file):
//   isEnabled(cwd) -> boolean        graphInfo(cwd) -> null (off or not listed) | info object
//   startBackground(action, cwd)     -> { started, reason } (one detached, hidden, single-flight run)
//
// Rules this file keeps:
//   - Off means zero work and zero output: no file read beyond the option, no process, no telemetry row.
//   - Graphs live under <state root>/state/code-graph/<key>/, never inside the repo (GRAPHIFY_OUT points there).
//   - A build or update is never on a hook's critical path: it runs detached and hidden, single-flight per graph
//     through a lock file, through the machine resource queue when it is present, else at low priority.
//   - Fail open: a missing exe, a failed build or a held lock prints one line and exits 0.

import {
  existsSync, readFileSync, writeFileSync, mkdirSync, openSync, closeSync, appendFileSync, statSync,
  readdirSync, renameSync, unlinkSync, writeSync, rmSync,
} from 'node:fs';
import { join, dirname, basename, resolve, delimiter, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { setPriority, constants as osConstants } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { indexActiveFor } from '../hooks/lib/code-index-hook.mjs';
import { opt, appendLog, stateDir, telemetryDir, stateRootPath, homeRoot } from '../hooks/lib/context.mjs';
import { spawnSyncHidden } from './lib/proc.mjs';
import { isMain } from './lib/is-main.mjs';
import { parseSince, pct, readLogRows, sessionTranscripts, toolUses } from './lib/stats-helpers.mjs';
import { unreadNote } from './lib/read-lines.mjs';

const SELF = fileURLToPath(import.meta.url);
const IS_WIN = process.platform === 'win32';

// A graph older than this counts as stale even when HEAD has not moved (uncommitted edits do not move HEAD).
export const STALE_AFTER_MIN = Number(process.env.CODE_GRAPH_STALE_MIN) > 0 ? Number(process.env.CODE_GRAPH_STALE_MIN) : 30;
// A lock older than this is broken even when its pid looks alive (a reused pid).
const LOCK_MAX_MS = 2 * 60 * 60 * 1000;
// Longest one graphify run may take once it has started.
const RUN_MAX_MS = 45 * 60 * 1000;
// Characters per token for capping query output. Prose and code average about 2.4 on the current tokenizer
// (the same figure scripts/lib/knowledge-cost.mjs uses).
export const CHARS_PER_TOKEN = 2.4;
export const DEFAULT_QUERY_BUDGET = 2000;
// Units asked of the resource queue: what the measured build of a 1,600-file repo used.
const QUEUE_BOX_UNITS = 4;
const LOG_MAX_BYTES = 1024 * 1024;

// ---------- identity: which repo, which graph (file reads only) ----------

/** Walk up from cwd to the nearest folder holding .git (a folder, or a file in a linked worktree). */
export function findRepoRoot(cwd) {
  let dir = resolve(cwd || process.cwd());
  for (let i = 0; i < 64; i++) {
    try { if (existsSync(join(dir, '.git'))) return dir; } catch { /* keep walking */ }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

function readText(p) { try { return readFileSync(p, 'utf8'); } catch { return ''; } }

/** { gitDir, commonDir } for a repo root; a linked worktree has a .git file naming its own gitdir and a commondir. */
function gitDirs(root) {
  const dotGit = join(root, '.git');
  let st;
  try { st = statSync(dotGit); } catch { return null; }
  if (st.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(readText(dotGit));
  if (!m) return null;
  const gitDir = isAbsolute(m[1]) ? m[1] : resolve(root, m[1]);
  const c = readText(join(gitDir, 'commondir')).trim();
  return { gitDir, commonDir: c ? (isAbsolute(c) ? c : resolve(gitDir, c)) : gitDir };
}

/** The commit HEAD points at, from files only: '' when unreadable. */
export function readHead(root) {
  const d = gitDirs(root);
  if (!d) return '';
  const head = readText(join(d.gitDir, 'HEAD')).trim();
  const m = /^ref:\s*(\S+)/.exec(head);
  if (!m) return head;
  const ref = m[1];
  for (const base of [d.gitDir, d.commonDir]) {
    const v = readText(join(base, ref)).trim();
    if (v) return v;
  }
  const packed = readText(join(d.commonDir, 'packed-refs'));
  for (const line of packed.split(/\r?\n/)) {
    const pm = /^(\S+)\s+(\S+)$/.exec(line);
    if (pm && pm[2] === ref) return pm[1];
  }
  return '';
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'repo';
const normPath = (p) => (IS_WIN ? resolve(p).toLowerCase() : resolve(p));

/** { root, names, key }: names are the root's folder name and, in a linked worktree, the main checkout's. */
export function repoIdentity(cwd) {
  const root = findRepoRoot(cwd);
  if (!root) return null;
  const names = [basename(root)];
  const d = gitDirs(root);
  if (d && normPath(d.commonDir) !== normPath(join(root, '.git'))) names.push(basename(dirname(d.commonDir)));
  const hash = createHash('sha1').update(normPath(root)).digest('hex').slice(0, 8);
  return { root, names, key: `${slug(names[names.length - 1])}-${hash}` };
}

// ---------- options ----------

const listOf = (v) => String(v || '').split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);

const matchesProjects = (names, wanted) => names.some((n) => wanted.some((w) => n.toLowerCase().startsWith(w)));

/** Is the code graph on for the repo around cwd? Reads options and .git files only; never spawns. */
export function isEnabled(cwd) {
  try {
    if (String(opt('code_graph', 'off')).trim().toLowerCase() !== 'nudge') return false;
    const wanted = listOf(opt('code_graph_projects', ''));
    if (wanted.length === 0) return false;
    const id = repoIdentity(cwd);
    if (!id) return false;
    return matchesProjects(id.names, wanted);
  } catch { return false; }
}

// ---------- workspace folders: a session cwd that is not in a repo but holds repos ----------
//
// A session often starts in a plain folder (not a git repo) that holds several repos, for example <workspace>/repos/<repo>.
// workspaceRepos finds the repos up to WS_MAX_DEPTH levels below that folder whose names match code_graph_projects (the same
// prefix match as isEnabled, on the folder name and the main checkout's name). The walk is bounded (a directory cap, hidden
// and tool folders skipped, no descent into any repo) and its result is cached per folder, so a hook pays one small file read.
// Prior art for the bounded scan: VS Code's git.repositoryScanMaxDepth and git.repositoryScanIgnoredFolders settings.

export const WS_MAX_DEPTH = 2;
/** Most directories one workspace scan examines; a bigger tree is scanned only this far and flagged capped. */
export const WS_SCAN_MAX_DIRS = 300;
/** A cached resolution older than this is rescanned (a repo cloned into the folder shows up within this time). */
export const WS_CACHE_MS = 10 * 60 * 1000;
/** Most repos a nudge or session-start line lists by name; the rest are counted ("+N more"). */
export const WS_LIST_MAX = 6;
/** After a failed build or update, do not start another for this long. */
export const BACKOFF_MS = 15 * 60 * 1000;

/** The files that belong to one workspace folder, under <state>/code-graph/. */
export function workspacePaths(cwd) {
  const dir = join(stateDir(), 'code-graph');
  const h = createHash('sha1').update(normPath(cwd)).digest('hex').slice(0, 10);
  return { dir, cache: join(dir, `workspace-${h}.json`), lock: join(dir, `workspace-${h}.lock.json`), kick: join(dir, `workspace-${h}-kick.json`) };
}

/**
 * Bounded walk below base for git repos whose names match `wanted` (already lower-cased entries).
 * { repos: [{ root, name, key }], scanned, capped }. Never enters a repo (matched or not), a hidden folder or a tool folder.
 */
export function scanWorkspace(base, wanted, { maxDirs = WS_SCAN_MAX_DIRS, maxDepth = WS_MAX_DEPTH } = {}) {
  const repos = [];
  let scanned = 0;
  let capped = false;
  let level = [resolve(base)];
  for (let depth = 1; depth <= maxDepth && level.length && !capped; depth++) {
    const next = [];
    for (const dir of level) {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || SCAN_SKIP.has(e.name)) continue;
        if (scanned >= maxDirs) { capped = true; break; }
        scanned++;
        const child = join(dir, e.name);
        let isRepo = false;
        try { isRepo = existsSync(join(child, '.git')); } catch { /* unreadable: not a repo */ }
        if (isRepo) {
          const id = repoIdentity(child);
          if (id && matchesProjects(id.names, wanted)) repos.push({ root: id.root, name: basename(id.root), key: id.key });
        } else if (depth < maxDepth) next.push(child);
      }
      if (capped) break;
    }
    level = next;
  }
  repos.sort((a, b) => a.root.localeCompare(b.root));
  return { repos, scanned, capped };
}

/**
 * The matching repos below cwd when cwd itself is not inside a git repo; empty when the option is off, nothing is listed, cwd is
 * in a repo, or nothing matches. Cached per folder (WS_CACHE_MS, and until code_graph_projects changes). Never spawns.
 * { repos, cached, capped }
 */
export function workspaceRepos(cwd, opts = {}) {
  const r = workspaceReposAll(cwd, opts);
  // The code index wins: a repo it serves (code_store and code_index on, repo in code_index_projects) gets no code graph.
  return { ...r, repos: r.repos.filter((x) => !indexActiveFor(x.root)) };
}

function workspaceReposAll(cwd, { now = Date.now(), maxDirs = WS_SCAN_MAX_DIRS, refresh = false } = {}) {
  const none = { repos: [], cached: false, capped: false };
  try {
    if (String(opt('code_graph', 'off')).trim().toLowerCase() !== 'nudge') return none;
    const wanted = listOf(opt('code_graph_projects', ''));
    if (wanted.length === 0) return none;
    const base = resolve(cwd || process.cwd());
    if (findRepoRoot(base)) return none;
    const wp = workspacePaths(base);
    const wantedKey = wanted.join(',');
    const c = refresh ? null : readJson(wp.cache);
    if (c && c.wanted === wantedKey && Array.isArray(c.repos) && now - Number(c.at || 0) < WS_CACHE_MS && now >= Number(c.at || 0)) {
      if (c.repos.every((r) => existsSync(join(r.root, '.git')))) return { repos: c.repos, cached: true, capped: !!c.capped };
    }
    const s = scanWorkspace(base, wanted, { maxDirs });
    try { writeJsonAtomic(wp.cache, { at: now, wanted: wantedKey, base, repos: s.repos, scanned: s.scanned, capped: s.capped }); } catch { /* cache is advisory */ }
    return { repos: s.repos, cached: false, capped: s.capped };
  } catch { return none; }
}

/** The repos in `repos` that contain one of the absolute paths; a path outside every repo selects nothing. */
export function reposContaining(repos, absPaths) {
  const sep = (p) => normPath(p).replace(/\\/g, '/').replace(/\/+$/, '');
  const hit = new Set();
  for (const p of absPaths) {
    const n = sep(p);
    for (const r of repos) { const root = sep(r.root); if (n === root || n.startsWith(`${root}/`)) hit.add(r.root); }
  }
  return repos.filter((r) => hit.has(r.root));
}

/** Does a session start need to run a build or update for this graph? (Missing or stale, not over the cap, not running, not backing off.) */
export function needsRun(info, now = Date.now()) {
  if (!info) return false;
  if (info.overCap && !info.excludesChanged) return false;
  if (info.hasGraph && !info.stale) return false;
  if (info.building) return false;
  const la = info.lastAttempt;
  return !(la && la.outcome !== 'ok' && now - Number(la.at || 0) < BACKOFF_MS);
}

/** Is a workspace worker (one build after another) running for this folder? */
export function workspaceBusy(cwd) { return !!lockHolder(workspacePaths(resolve(cwd || process.cwd()))); }

// ---------- excludes: what the graph leaves out (kept in options and the state dir, never in the repo) ----------
//
// Mechanism: graphify's own `extract --exclude <gitignore-style pattern>` flag. It is anchored at the scan root, wins over
// .gitignore and .graphifyignore, and graphify persists it in the graph's own out dir (our state dir), so later `update`
// runs reuse it. Nothing is written into the repo: no .graphifyignore, no .git/info/exclude edit.

/** Directories the nested-repo scan never enters (never source, often huge). */
const SCAN_SKIP = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv']);
/** Most directories the nested-repo scan visits; a repo larger than this is scanned only this far. */
export const SCAN_MAX_DIRS = 50000;

/**
 * Parse the code_graph_excludes option: entries split on ";" or a line break, each "dir" (every repo) or
 * "project:dir" (repos whose name starts with project). Paths are relative to the repo root.
 */
export function parseExcludes(raw) {
  const out = [];
  for (const part of String(raw || '').split(/[;\r\n]+/)) {
    let s = part.trim();
    if (!s) continue;
    let project = '';
    const m = /^([A-Za-z0-9_.-]+):(?![\\/])(.*)$/.exec(s);
    if (m) { project = m[1].toLowerCase(); s = m[2].trim(); }
    s = s.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!s || s.startsWith('!') || s.startsWith('#') || /(^|\/)\.\.(\/|$)/.test(s) || /^[A-Za-z]:/.test(s)) continue;
    out.push({ project, dir: s });
  }
  return out;
}

/** The directories (as written) the code_graph_excludes option names for this repo. */
export function userExcludeDirs(id, raw = opt('code_graph_excludes', '')) {
  const names = id.names.map((n) => n.toLowerCase());
  return parseExcludes(raw)
    .filter((e) => !e.project || names.some((n) => n.startsWith(e.project)))
    .map((e) => e.dir);
}

const escapeGlob = (s) => s.replace(/[\\*?[\]]/g, '\\$&');
/** A root-anchored directory pattern for graphify's --exclude. A user entry may carry its own globs; a found path is literal. */
const patternFor = (dir, literal) => `/${literal ? escapeGlob(dir) : dir}/`;

/**
 * Every subdirectory below root that is itself a git repo or worktree (holds a .git file or folder), as repo-relative
 * posix paths. Does not enter one it finds, nor a directory in `skip` (exact relative paths already excluded).
 */
export function findNestedRepos(root, skip = new Set(), maxDirs = SCAN_MAX_DIRS) {
  const found = [];
  const queue = [''];
  let visited = 0;
  while (queue.length && visited < maxDirs) {
    const rel = queue.shift();
    visited++;
    let entries;
    try { entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true }); } catch { continue; }
    if (rel && entries.some((e) => e.name === '.git')) { found.push(rel); continue; }
    for (const e of entries) {
      if (!e.isDirectory() || SCAN_SKIP.has(e.name)) continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (skip.has(child)) continue;
      queue.push(child);
    }
  }
  return found.sort();
}

const hashOf = (patterns) => (patterns.length ? createHash('sha1').update(JSON.stringify([...patterns].sort())).digest('hex').slice(0, 12) : '');
/** Hash of the configured part only: cheap (no directory walk), so a hook can tell the option changed. */
export function userExcludesHash(id) { return hashOf(userExcludeDirs(id).map((d) => patternFor(d, false))); }

/**
 * What the next full build leaves out: { user, auto, patterns, hash, userHash }. user = the option's directories, auto =
 * nested repos and worktrees found by walking the repo. patterns are the --exclude values. Walks the repo: not for hooks.
 */
export function excludePlan(id) {
  const user = userExcludeDirs(id);
  const auto = findNestedRepos(id.root, new Set(user.filter((d) => !/[*?[]/.test(d))))
    .filter((d) => !user.includes(d));
  const patterns = [...user.map((d) => patternFor(d, false)), ...auto.map((d) => patternFor(d, true))];
  return { user, auto, patterns, hash: hashOf(patterns), userHash: userExcludesHash(id) };
}

// ---------- the graph size cap ----------

const MIB = 1024 * 1024;
/** graphify's cap on graph.json (GRAPHIFY_MAX_GRAPH_BYTES: bytes, or N MB / N GB; default 512 MiB), read as graphify reads it. */
export function graphCapBytes(env = process.env) {
  const raw = String(env.GRAPHIFY_MAX_GRAPH_BYTES || '').trim().toUpperCase();
  if (!raw) return 512 * MIB;
  let mult = 1; let text = raw;
  if (text.endsWith('GB')) { mult = 1024 * MIB; text = text.slice(0, -2).trim(); } else if (text.endsWith('MB')) { mult = MIB; text = text.slice(0, -2).trim(); }
  const v = /^[+-]?\d+$/.test(text) ? Number(text) : NaN;
  return Number.isFinite(v) && v > 0 ? v * mult : 512 * MIB;
}
const mb = (n) => `${Math.round(n / MIB)} MB`;
/** The one plain sentence for a graph graphify will not open. */
export const tooLargeLine = (bytes, cap) => `graph too large (${mb(bytes)}; graphify refuses graphs over ${mb(cap)}, so queries would error); add excludes: set code_graph_excludes to the directories sessions never edit`;

// ---------- state on disk ----------

export function graphPaths(key) {
  const dir = join(stateDir(), 'code-graph', key);
  return {
    dir,
    out: join(dir, 'out'),
    graph: join(dir, 'out', 'graph.json'),
    state: join(dir, 'state.json'),
    lock: join(dir, 'lock.json'),
    log: join(dir, 'build.log'),
  };
}

function readJson(p) { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } }

function writeJsonAtomic(p, obj) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj));
  renameSync(tmp, p);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

function lockHolder(paths, now = Date.now()) {
  const l = readJson(paths.lock);
  if (!l) return null;
  if (!pidAlive(l.pid) || now - Number(l.at || 0) > LOCK_MAX_MS) return null;
  return l;
}

/**
 * What a hook needs to know, from config and one small state file. Returns null when the graph is off for this
 * repo. Never spawns. { enabled, name, root, key, dir, graphPath, hasGraph, builtAt, builtHead, head, stale,
 * reason, ageMin, building, lastAttempt }
 */
export function graphInfo(cwd, now = Date.now()) {
  try {
    if (!isEnabled(cwd)) return null;
    const id = repoIdentity(cwd);
    if (!id) return null;
    const paths = graphPaths(id.key);
    const st = readJson(paths.state) || {};
    let hasGraph = false;
    let bytes = 0;
    try { const s = statSync(paths.graph); bytes = s.size; hasGraph = !!st.builtAt && s.isFile(); } catch { /* none */ }
    const head = readHead(id.root);
    const ageMin = hasGraph ? Math.round((now - st.builtAt) / (60 * 1000)) : null;
    const capBytes = graphCapBytes();
    const overCap = hasGraph && bytes > capBytes;
    // The configured excludes changed since the build (cheap check: the option only, no directory walk).
    const excludesChanged = hasGraph && (st.userExcludesHash || '') !== userExcludesHash(id);
    let reason = '';
    if (!hasGraph) reason = 'no-graph';
    else if (excludesChanged) reason = 'excludes';
    else if (head && st.builtHead !== head) reason = 'head-moved';
    else if (ageMin > STALE_AFTER_MIN) reason = 'age';
    return {
      enabled: true,
      name: id.names[id.names.length - 1],
      root: id.root,
      key: id.key,
      dir: paths.dir,
      graphPath: paths.graph,
      hasGraph,
      builtAt: hasGraph ? st.builtAt : null,
      builtHead: hasGraph ? (st.builtHead || '') : '',
      head,
      stale: reason !== '',
      reason,
      ageMin,
      building: !!lockHolder(paths, now),
      lastAttempt: st.lastAttempt || null,
      bytes: hasGraph ? bytes : 0,
      capBytes,
      overCap,
      excludesChanged,
      excluded: hasGraph && st.excluded ? st.excluded : null,
    };
  } catch { return null; }
}

// ---------- telemetry ----------

/** Append one row to telemetry/code-graph.jsonl. Fails open. A row may carry its own session (a hook knows it). */
export function logRun(row) {
  try {
    const r = { ts: new Date().toISOString(), ...row };
    if (!r.session && process.env.CLAUDE_CODE_SESSION_ID) r.session = process.env.CLAUDE_CODE_SESSION_ID;
    if (r.session && !r.session_id) r.session_id = r.session;
    appendLog('code-graph.jsonl', r);
  } catch { /* fail open */ }
}

// ---------- finding graphify ----------

function versionDirsDesc(parent) {
  try {
    return readdirSync(parent).filter((n) => /^python\d/i.test(n))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((n) => join(parent, n));
  } catch { return []; }
}

/** Folders where pip --user puts console scripts. */
export function pythonScriptDirs(env = process.env) {
  const home = homeRoot();
  const out = [];
  if (IS_WIN) {
    const roaming = env.APPDATA || join(home, 'AppData', 'Roaming');
    const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    for (const d of versionDirsDesc(join(roaming, 'Python'))) out.push(join(d, 'Scripts'));
    for (const d of versionDirsDesc(join(local, 'Programs', 'Python'))) out.push(join(d, 'Scripts'));
  } else {
    out.push(join(home, '.local', 'bin'));
    try {
      const lib = join(home, 'Library', 'Python');
      for (const v of readdirSync(lib).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) out.push(join(lib, v, 'bin'));
    } catch { /* not macOS */ }
  }
  return out;
}

const EXE_NAMES = IS_WIN ? ['graphify.exe', 'graphify.cmd', 'graphify.bat'] : ['graphify'];

/** The graphify executable: the option, then PATH, then the Python user Scripts folders. { path, source } or null. */
export function findBin(env = process.env) {
  const configured = String(opt('code_graph_bin', '') || '').trim();
  if (configured && existsSync(configured)) return { path: configured, source: 'option' };
  const pathDirs = String(env.PATH || env.Path || '').split(delimiter).filter(Boolean);
  for (const d of pathDirs) for (const n of EXE_NAMES) { const p = join(d, n); if (existsSync(p)) return { path: p, source: 'PATH' }; }
  for (const d of pythonScriptDirs(env)) for (const n of EXE_NAMES) { const p = join(d, n); if (existsSync(p)) return { path: p, source: 'python-scripts' }; }
  return null;
}

const quoteForShell = (a) => (/[\s"&|<>^%]/.test(a) ? `"${String(a).replace(/"/g, '""')}"` : String(a));

/** { file, args, shell } that runs the exe: a script file runs under node, a .cmd or .bat through the shell. */
export function commandFor(bin, args) {
  if (/\.(mjs|cjs|js)$/i.test(bin)) return { file: process.execPath, args: [bin, ...args], shell: false };
  if (IS_WIN && /\.(cmd|bat)$/i.test(bin)) return { file: quoteForShell(bin), args: args.map(quoteForShell), shell: true };
  return { file: bin, args, shell: false };
}

function graphifyEnv(paths) {
  return { ...process.env, GRAPHIFY_OUT: paths.out, GRAPHIFY_NO_TIPS: '1', GRAPHIFY_NO_CTA: '1' };
}

function binVersion(bin) {
  try {
    const c = commandFor(bin, ['--version']);
    const r = spawnSyncHidden(c.file, c.args, { encoding: 'utf8', timeout: 15 * 1000, shell: c.shell });
    const m = /(\d+\.\d+\.\d+)/.exec(`${r.stdout || ''} ${r.stderr || ''}`);
    return m ? m[1] : '';
  } catch { return ''; }
}

// ---------- the resource queue ----------

/** The queue CLI to wrap a run in, or null: the stable launcher, else the plugin's own script; null when opted out. */
export function queueScript(env = process.env) {
  if (env.RESOURCE_QUEUE === '0' || env.CI_LOCAL_LOCK === '0') return null;
  const launcher = join(stateRootPath(), 'bin', 'resource-queue.mjs');
  if (existsSync(launcher)) return launcher;
  const sibling = join(dirname(SELF), 'resource-queue.mjs');
  return existsSync(sibling) ? sibling : null;
}

/** The process to start for one graphify run: through the queue when present, else direct. */
export function planRun(bin, args, env = process.env) {
  const c = commandFor(bin, args);
  const q = queueScript(env);
  if (q) {
    const argv = c.shell ? [`${c.file} ${c.args.join(' ')}`] : [c.file, ...c.args];
    return { queued: true, file: process.execPath, args: [q, 'run', '--resource', `box:${QUEUE_BOX_UNITS}`, '--label', 'code-graph', '--', ...argv], shell: false };
  }
  return { queued: false, ...c };
}

// ---------- build and update ----------

function takeLock(paths) {
  mkdirSync(paths.dir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(paths.lock, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      closeSync(fd);
      return true;
    } catch (e) {
      if (e?.code !== 'EEXIST') return false;
      if (lockHolder(paths)) return false;
      try { unlinkSync(paths.lock); } catch { /* another process broke it first */ }
    }
  }
  return false;
}

function dropLock(paths) {
  const l = readJson(paths.lock);
  if (l && l.pid === process.pid) { try { unlinkSync(paths.lock); } catch { /* gone */ } }
}

function openLog(paths) {
  mkdirSync(paths.dir, { recursive: true });
  try { if (statSync(paths.log).size > LOG_MAX_BYTES) writeFileSync(paths.log, ''); } catch { /* new file */ }
  return openSync(paths.log, 'a');
}

function runChild(plan, env, logFd) {
  return new Promise((resolveRun) => {
    let child;
    try {
      child = spawn(plan.file, plan.args, { env, windowsHide: true, shell: plan.shell, stdio: ['ignore', logFd, logFd] });
    } catch (e) { resolveRun({ code: 127, error: String(e?.message || e) }); return; }
    if (!plan.queued) { try { setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ } }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, RUN_MAX_MS);
    child.on('error', (e) => { clearTimeout(timer); resolveRun({ code: 127, error: String(e?.message || e) }); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolveRun({ code: code ?? (signal ? 1 : 0) }); });
  });
}

/**
 * Run one build or update in this process (the foreground path, and the body of the detached worker).
 * Returns { outcome, line, durationMs }; outcome is one of ok, failed, locked, no-bin, off, no-repo.
 * Fail open: never throws.
 */
export async function runAction(action, cwd) {
  const t0 = Date.now();
  const done = (r) => ({ durationMs: Date.now() - t0, ...r });
  try {
    if (!isEnabled(cwd)) return done({ outcome: 'off', line: '' });
    const id = repoIdentity(cwd);
    if (!id) return done({ outcome: 'no-repo', line: 'code-graph: no git repo here' });
    const paths = graphPaths(id.key);
    const bin = findBin();
    if (!bin) {
      const r = done({ outcome: 'no-bin', line: 'code-graph: graphify not found (set code_graph_bin, or put it on PATH)' });
      logRun({ action, repo: id.key, durationMs: r.durationMs, outcome: r.outcome });
      return r;
    }
    if (!takeLock(paths)) {
      const r = done({ outcome: 'locked', line: `code-graph: another ${action} is running for ${id.names[id.names.length - 1]}; skipped` });
      logRun({ action, repo: id.key, durationMs: r.durationMs, outcome: r.outcome });
      return r;
    }
    let result;
    const logFd = openLog(paths);
    try {
      const prev = readJson(paths.state) || {};
      const head = readHead(id.root);
      const ex = excludePlan(id);
      const hadGraph = existsSync(paths.graph);
      let bytes = 0;
      try { bytes = hadGraph ? statSync(paths.graph).size : 0; } catch { /* gone */ }
      const overCap = bytes > graphCapBytes();
      // Rebuild only when a pattern was added since the last full build, or a configured one was dropped: a nested repo that
      // disappeared (a removed worktree) changes nothing graphify reads, so worktree churn does not force full builds.
      const prevAll = Array.isArray(prev.excludePatterns) ? new Set(prev.excludePatterns) : null;
      const curAll = new Set(ex.patterns);
      const changed = prevAll
        ? ex.patterns.some((p) => !prevAll.has(p)) || (prev.userPatterns || []).some((p) => !curAll.has(p))
        : ex.hash !== (prev.excludesHash || '');
      if (overCap && !changed) {
        // graphify cannot open this graph to update it, and a rebuild with the same excludes would be the same size.
        result = done({ outcome: 'too-large', line: `code-graph: ${tooLargeLine(bytes, graphCapBytes())}` });
        logRun({ action, repo: id.key, durationMs: result.durationMs, outcome: result.outcome, bytes });
        return result;
      }
      // An update reuses the excludes graphify stored at the last full build, so a changed list needs a fresh full build.
      const full = action === 'build' || !hadGraph || changed;
      const keep = `${paths.out}.prev`;
      const swapped = full && hadGraph && changed;
      if (swapped) { // keep the working graph aside until the new one is built; a failed build puts it back
        try { rmSync(keep, { recursive: true, force: true }); renameSync(paths.out, keep); } catch { rmSync(paths.out, { recursive: true, force: true }); }
      }
      const args = full ? ['extract', id.root, '--code-only', ...ex.patterns.flatMap((p) => ['--exclude', p])] : ['update', id.root];
      mkdirSync(paths.out, { recursive: true });
      const plan = planRun(bin.path, args);
      appendFileSync(paths.log, `\n--- ${new Date().toISOString()} ${full ? 'build' : 'update'} ${plan.queued ? '(queued)' : '(direct, low priority)'}; excludes: ${ex.user.length} configured, ${ex.auto.length} nested repos ---\n`);
      const run = await runChild(plan, graphifyEnv(paths), logFd);
      const ms = Date.now() - t0;
      if (run.code === 0 && existsSync(paths.graph)) {
        writeJsonAtomic(paths.state, {
          ...prev, root: id.root, builtAt: Date.now(), builtHead: head, action: full ? 'build' : 'update', durationMs: ms,
          lastAttempt: { at: Date.now(), outcome: 'ok' },
          userExcludesHash: ex.userHash,
          ...(full ? { excludesHash: ex.hash, excludePatterns: ex.patterns.slice(0, 500), userPatterns: ex.user.map((d) => patternFor(d, false)), excluded: { user: ex.user.slice(0, 30), auto: ex.auto.slice(0, 30), autoCount: ex.auto.length } } : {}),
        });
        if (swapped) rmSync(keep, { recursive: true, force: true });
        let line = `code-graph: ${full ? 'build' : 'update'} ok in ${(ms / 1000).toFixed(1)}s (${paths.graph})`;
        try { const sz = statSync(paths.graph).size; if (sz > graphCapBytes()) line += `; ${tooLargeLine(sz, graphCapBytes())}`; } catch { /* gone */ }
        result = done({ outcome: 'ok', line });
      } else {
        if (swapped && existsSync(keep)) { try { rmSync(paths.out, { recursive: true, force: true }); renameSync(keep, paths.out); } catch { /* best effort */ } }
        writeJsonAtomic(paths.state, { ...prev, lastAttempt: { at: Date.now(), outcome: 'failed', code: run.code } });
        result = done({ outcome: 'failed', line: `code-graph: ${action} failed (exit ${run.code}${run.error ? `, ${run.error}` : ''}); see ${paths.log}` });
      }
    } finally {
      try { closeSync(logFd); } catch { /* closed */ }
      dropLock(paths);
    }
    logRun({ action, repo: id.key, durationMs: result.durationMs, outcome: result.outcome });
    return result;
  } catch (e) {
    return done({ outcome: 'failed', line: `code-graph: ${action} failed (${String(e?.message || e).slice(0, 120)})` });
  }
}

/**
 * Start a build or update as a detached, hidden process and return at once. Single-flight: when a run holds the
 * lock nothing starts. Never spawns when off. { started, reason, line }
 */
export function startBackground(action, cwd) {
  try {
    if (!isEnabled(cwd)) return { started: false, reason: 'off', line: '' };
    const id = repoIdentity(cwd);
    if (!id) return { started: false, reason: 'no-repo', line: 'code-graph: no git repo here' };
    const paths = graphPaths(id.key);
    if (lockHolder(paths)) return { started: false, reason: 'locked', line: `code-graph: a run is already in progress for ${id.names[id.names.length - 1]}` };
    mkdirSync(paths.dir, { recursive: true });
    const child = spawn(process.execPath, [SELF, '_worker', action, '--cwd', id.root], {
      detached: true, windowsHide: true, stdio: 'ignore', env: process.env,
    });
    child.on('error', () => {});
    child.unref();
    logRun({ action, repo: id.key, durationMs: 0, outcome: 'started', background: true });
    return { started: true, reason: 'started', line: `code-graph: ${action} started in the background (log ${paths.log})` };
  } catch (e) {
    return { started: false, reason: 'failed', line: `code-graph: could not start (${String(e?.message || e).slice(0, 120)})` };
  }
}

/**
 * Start one detached, hidden worker that builds or updates the matching repos below a workspace folder one after another
 * (never in parallel). Single-flight per folder. { started, reason, line }
 */
export function startWorkspaceBackground(cwd) {
  try {
    const base = resolve(cwd || process.cwd());
    const ws = workspaceRepos(base);
    if (!ws.repos.length) return { started: false, reason: 'no-repo', line: 'code-graph: no matching repo below this folder' };
    const wp = workspacePaths(base);
    if (lockHolder(wp)) return { started: false, reason: 'locked', line: 'code-graph: a workspace run is already in progress' };
    mkdirSync(wp.dir, { recursive: true });
    const child = spawn(process.execPath, [SELF, '_worker_ws', '--cwd', base], { detached: true, windowsHide: true, stdio: 'ignore', env: process.env });
    child.on('error', () => {});
    child.unref();
    logRun({ action: 'workspace', repo: 'workspace', durationMs: 0, outcome: 'started', background: true, repos: ws.repos.length });
    return { started: true, reason: 'started', line: `code-graph: build started in the background for ${ws.repos.length} repo(s) below this folder, one at a time` };
  } catch (e) {
    return { started: false, reason: 'failed', line: `code-graph: could not start (${String(e?.message || e).slice(0, 120)})` };
  }
}

/** The body of the workspace worker: each matching repo that needs it, in turn, through the one build path (runAction). */
export async function runWorkspace(cwd) {
  const base = resolve(cwd || process.cwd());
  const wp = workspacePaths(base);
  if (!takeLock(wp)) return [];
  const results = [];
  try {
    for (const r of workspaceRepos(base, { refresh: true }).repos) {
      const info = graphInfo(r.root);
      if (!needsRun(info)) continue;
      try { writeJsonAtomic(wp.lock, { ...(readJson(wp.lock) || {}), at: Date.now() }); } catch { /* the lock ages out on its own */ }
      results.push({ repo: r.name, ...(await runAction(info.hasGraph ? 'update' : 'build', r.root)) });
    }
  } finally { dropLock(wp); }
  return results;
}

// ---------- query ----------

/** Cap text at budgetTokens of output; cuts at a line break and says how much was cut. */
export function capOutput(text, budgetTokens) {
  const max = Math.max(200, Math.floor(budgetTokens * CHARS_PER_TOKEN));
  if (text.length <= max) return text;
  const cut = text.lastIndexOf('\n', max);
  const head = text.slice(0, cut > max / 2 ? cut : max);
  return `${head}\n[code-graph: output cut by ${text.length - head.length} characters to fit the ${budgetTokens}-token budget]`;
}

export function runQuery(question, cwd, budget = DEFAULT_QUERY_BUDGET) {
  const t0 = Date.now();
  const info = graphInfo(cwd);
  if (!info) return { outcome: 'off', text: '' };
  const fin = (outcome, text) => { logRun({ action: 'query', repo: info.key, durationMs: Date.now() - t0, outcome }); return { outcome, text }; };
  const bin = findBin();
  if (!bin) return fin('no-bin', 'code-graph: graphify not found (set code_graph_bin, or put it on PATH)');
  if (!info.hasGraph) return fin('no-graph', 'code-graph: no graph built yet; run: node code-graph.mjs update --background');
  if (info.overCap) return fin('too-large', `code-graph: ${tooLargeLine(info.bytes, info.capBytes)}`);
  const paths = graphPaths(info.key);
  const c = commandFor(bin.path, ['query', question, '--budget', String(budget), '--graph', paths.graph]);
  const r = spawnSyncHidden(c.file, c.args, { env: graphifyEnv(paths), encoding: 'utf8', timeout: 60 * 1000, maxBuffer: 16 * 1024 * 1024, shell: c.shell, cwd: info.root });
  if (r.error) return fin('failed', `code-graph: query failed (${String(r.error.message || r.error).slice(0, 120)})`);
  const text = `${r.stdout || ''}${r.status === 0 || !r.stderr ? '' : r.stderr}`.trim();
  return fin(r.status === 0 ? 'ok' : `exit-${r.status}`, capOutput(text || 'code-graph: no output', budget));
}

// ---------- status ----------

export function statusInfo(cwd) {
  const id = repoIdentity(cwd);
  const info = graphInfo(cwd);
  if (!info) return { enabled: false, repo: id ? id.names[id.names.length - 1] : null };
  const bin = findBin();
  return { ...info, bin: bin ? { ...bin, version: binVersion(bin.path) } : null };
}

function statusLines(s) {
  if (!s.enabled) return [`code-graph: off for ${s.repo || 'this folder'} (needs code_graph=nudge and the repo in code_graph_projects)`];
  const lines = [
    `code-graph: enabled for ${s.name} (key ${s.key})`,
    `bin: ${s.bin ? `${s.bin.path} (${s.bin.source}${s.bin.version ? `, ${s.bin.version}` : ''})` : 'not found'}`,
    `graph: ${s.hasGraph ? `${s.graphPath} (${mb(s.bytes)})` : 'none yet'}`,
  ];
  if (s.overCap) lines.push(`WARNING: ${tooLargeLine(s.bytes, s.capBytes)}`);
  if (s.hasGraph) lines.push(`built: ${new Date(s.builtAt).toISOString()} (${s.ageMin} min ago) at HEAD ${String(s.builtHead).slice(0, 8) || 'unknown'}`);
  if (s.excluded) {
    lines.push(`excludes at last build: ${s.excluded.user.length} configured${s.excluded.user.length ? ` (${s.excluded.user.join(', ')})` : ''}, ${s.excluded.autoCount ?? s.excluded.auto.length} nested repos or worktrees${s.excluded.auto.length ? ` (${s.excluded.auto.slice(0, 5).join(', ')}${(s.excluded.autoCount ?? s.excluded.auto.length) > 5 ? ', ...' : ''})` : ''}`);
  }
  lines.push(`HEAD now: ${String(s.head).slice(0, 8) || 'unknown'}`);
  lines.push(`stale: ${s.stale ? `yes (${s.reason})` : 'no'}${s.building ? '; a run is in progress' : ''}`);
  if (s.lastAttempt && s.lastAttempt.outcome !== 'ok') lines.push(`last attempt: ${s.lastAttempt.outcome} at ${new Date(s.lastAttempt.at).toISOString()}`);
  return lines;
}

// ---------- stats ----------

/** How many of an agent's next tool calls count as "followed" after a nudge. */
export const FOLLOW_UP_CALLS = 5;
const QUERY_CALL = /code-graph\.mjs["']?\s+query\b/;

const countBy = (rows, key) => rows.reduce((m, r) => { const k = r[key] || 'unknown'; m[k] = (m[k] || 0) + 1; return m; }, {});
const listCounts = (m) => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');

/** Of the nudge rows, how many were followed by a code-graph query from the same agent within FOLLOW_UP_CALLS tool calls. */
export function followUps(nudges, unread = []) {
  let eligible = 0; let followed = 0; let noTranscript = 0;
  const sessions = new Map(); const calls = new Map();
  for (const r of nudges) {
    if (!r.session) { noTranscript++; continue; }
    if (!sessions.has(r.session)) sessions.set(r.session, sessionTranscripts(r.session));
    const file = (sessions.get(r.session) || []).find((f) => f.agent === (r.agent || ''));
    if (!file) { noTranscript++; continue; }
    if (!calls.has(file.file)) calls.set(file.file, toolUses(file.file, unread));
    const list = calls.get(file.file);
    let at = -1;
    for (let i = 0; i < list.length; i++) if (list[i].t <= r._t + 2 * 1000) at = i; else break;
    eligible++;
    if (list.slice(at + 1, at + 1 + FOLLOW_UP_CALLS).some((u) => /^(Bash|PowerShell)$/.test(u.name) && QUERY_CALL.test(String(u.input.command || '')))) followed++;
  }
  return { eligible, followed, noTranscript };
}

/** Text lines for `stats`. since is the raw --since text or ''. */
export function statsLines(rows, since, unreadLogs = []) {
  const lines = [`code-graph telemetry: ${join(telemetryDir(), 'code-graph.jsonl')}${since ? ` (last ${since})` : ''}`];
  const unread = [...unreadLogs];
  const noted = (out) => { const n = unreadNote(unread); return n ? [...out, `  ${n}`] : out; };
  if (!rows.length) return noted([...lines, '  no logged rows in this window']);
  const starts = rows.filter((r) => r.action === 'session-start');
  const kicks = rows.filter((r) => r.outcome === 'started' && r.background);
  const nudges = rows.filter((r) => r.action === 'nudge');
  const queries = rows.filter((r) => r.action === 'query');
  lines.push(`  session-start notes: ${starts.length}${starts.length ? ` (${listCounts(countBy(starts, 'outcome'))})` : ''}`);
  lines.push(`  background starts  : ${kicks.length}${kicks.length ? ` (${listCounts(countBy(kicks, 'action'))})` : ''}`);
  lines.push(`  nudges             : ${nudges.length}${nudges.length ? ` (${listCounts(countBy(nudges, 'tool'))}) in ${new Set(nudges.map((r) => r.session)).size} session(s), ${new Set(nudges.map((r) => r.agent || 'main')).size} agent(s)` : ''}`);
  const ms = queries.map((r) => Number(r.durationMs) || 0).sort((a, b) => a - b);
  lines.push(`  queries            : ${queries.length}${queries.length ? ` (${listCounts(countBy(queries, 'outcome'))}; median ${ms[Math.floor(ms.length / 2)]} ms)` : ''}`);
  if (!nudges.length) { lines.push('  follow-up rate     : n/a (no nudges)'); return noted(lines); }
  const f = followUps(nudges, unread);
  const note = f.noTranscript ? `; ${f.noTranscript} more had no transcript on this machine` : '';
  lines.push(`  follow-up rate     : ${pct(f.followed, f.eligible)} (${f.followed} of ${f.eligible} nudges were followed by a code-graph query from the same agent within ${FOLLOW_UP_CALLS} tool calls${note})`);
  return noted(lines);
}

// ---------- CLI ----------

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cwd') o.cwd = argv[++i];
    else if (a === '--repo') o.repo = argv[++i];
    else if (a === '--all') o.all = true;
    else if (a === '--since') o.since = argv[++i];
    else if (a === '--budget') o.budget = Number(argv[++i]);
    else if (a === '--background') o.background = true;
    else if (a === '--json') o.json = true;
    else o._.push(a);
  }
  return o;
}

export async function main(argv) {
  const o = parseArgs(argv);
  const cmd = o._[0];
  const cwd = o.repo || o.cwd || process.cwd(); // --repo <path> names a repo (or any folder in it) outright, from any cwd
  const say = (s) => { if (s) process.stdout.write(`${s}\n`); };
  if (cmd === 'status') {
    const t0 = Date.now();
    const ws = findRepoRoot(cwd) ? null : workspaceRepos(cwd);
    if (ws && ws.repos.length) { // a workspace folder: the status of each matching repo below it
      const all = ws.repos.map((r) => statusInfo(r.root));
      if (o.json) say(JSON.stringify(all));
      else all.forEach((s, i) => { if (i) say(''); for (const l of statusLines(s)) say(l); });
      logRun({ action: 'status', repo: 'workspace', durationMs: Date.now() - t0, outcome: 'ok', repos: all.length });
      return 0;
    }
    const s = statusInfo(cwd);
    if (s.enabled) logRun({ action: 'status', repo: s.key, durationMs: Date.now() - t0, outcome: 'ok' });
    if (o.json) say(JSON.stringify(s));
    else for (const l of statusLines(s)) say(l);
    return 0;
  }
  if (cmd === 'build' || cmd === 'update') {
    if (o.background) { say(startBackground(cmd, cwd).line); return 0; }
    say((await runAction(cmd, cwd)).line);
    return 0;
  }
  if (cmd === '_worker_ws') { await runWorkspace(cwd); return 0; }
  if (cmd === '_worker') {
    await runAction(o._[1] === 'build' ? 'build' : 'update', cwd);
    return 0;
  }
  if (cmd === 'stats') {
    let sinceMs = 0;
    const unreadLogs = [];
    if (o.since !== undefined) {
      const d = parseSince(o.since);
      if (d === null) { process.stderr.write('code-graph: --since must look like 30m, 12h, 7d or 2w\n'); return 2; }
      sinceMs = Date.now() - d;
    }
    for (const l of statsLines(readLogRows('code-graph.jsonl', sinceMs, unreadLogs), o.since || '', unreadLogs)) say(l);
    return 0;
  }
  if (cmd === 'query') {
    const q = o._.slice(1).join(' ').trim();
    if (!q) { process.stderr.write('usage: code-graph.mjs query "<question>" [--repo PATH | --all] [--budget N] [--cwd D]\n'); return 2; }
    const budget = Number.isFinite(o.budget) && o.budget > 0 ? o.budget : DEFAULT_QUERY_BUDGET;
    const ws = findRepoRoot(cwd) ? null : workspaceRepos(cwd);
    if (ws && ws.repos.length) {
      // A workspace folder holds several repos: --all asks each in turn; a lone match is used; else name one with --repo.
      if (o.all) {
        const each = Math.max(300, Math.floor(budget / ws.repos.length));
        for (const r of ws.repos) { say(`## ${r.name}`); say(runQuery(q, r.root, each).text); }
        return 0;
      }
      if (ws.repos.length === 1) { say(runQuery(q, ws.repos[0].root, budget).text); return 0; }
      process.stderr.write(`code-graph: this folder holds ${ws.repos.length} repos; pick one with --repo <path>, or use --all:\n${ws.repos.map((r) => `  ${r.root}`).join('\n')}\n`);
      return 2;
    }
    say(runQuery(q, cwd, budget).text);
    return 0;
  }
  process.stderr.write('usage: code-graph.mjs status|build|update|query|stats ... [--cwd D] [--repo PATH] [--all] [--background] [--json] [--budget N] [--since 7d]\n');
  return 2;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => process.exit(c), () => process.exit(0));
}
