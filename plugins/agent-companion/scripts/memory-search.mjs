#!/usr/bin/env node
// Memory search — index and rank the operator's memory corpus with BM25.
//
// Two independent scopes, searched together by default:
//   user — every *.md under ~/.claude/projects/*/memory/ (recursing into
//          archive/, etc — see hooks/lib/memory-index.mjs). This is the
//          operator's auto memory, and it lives on THIS machine only — a
//          cloud session has no such directory at all.
//   repo — the checked-out repository itself, resolved by walking up from
//          --cwd (or process.cwd()) to the nearest .git. This is the ONLY
//          scope a cloud session has, and it covers content this plugin
//          does not otherwise put in context: agent definitions (which load
//          only when that agent runs), skills (which contribute only their
//          description until invoked), nested CLAUDE.md (lazy-loaded), and
//          docs/ (not loaded at all).
//
// At ~435 user-corpus files / ~1.5MB total, and a repo scope capped at 8MB
// by default, exhaustive BM25 scoring runs comfortably inside a script
// invocation; there is no case here for an ANN index or embeddings, and this
// plugin ships zero dependencies, so BM25 is the correct answer rather than
// a compromise.
//
// Each scope's index is cached as its own JSON file in the plugin data dir
// (the repo one keyed by a hash of the repo root, so several checked-out
// repos or worktrees never share a cache) and rebuilt whenever any source
// file is newer than the cache, the file set changed, or (repo scope only)
// the glob/size config changed — see needsRebuild()/needsRepoRebuild() in
// the shared engine.
//
// Usage:
//   node memory-search.mjs "<query>"
//   node memory-search.mjs "<query>" --scope repo
//   node memory-search.mjs "<query>" --project <name>
//   node memory-search.mjs "<query>" --limit 5 --json
//   node memory-search.mjs "<query>" --rebuild
//   node memory-search.mjs --stats
//   node memory-search.mjs --stats --cwd /path/to/some/repo
//   node memory-search.mjs "<query>" --max-tokens 800   (0 = no output cap)
//   node memory-search.mjs stats [--since 7d]           (read the query log)
//
// Output is capped at memory_search_max_tokens (default 2000) and every search
// appends one row to telemetry/memory-search.jsonl; `stats` reads it back.
// Hooks do not come through here: hooks/lib/memory-brief.mjs calls the search
// engine in-process and bounds its own block (see the cap note in the docs).

const startedAt = Date.now();
// Chars per token for prose, measured for this tokenizer. The one place the
// figure lives; the cap and every token estimate in the log use it.
const CHARS_PER_TOKEN = 2.4;
const DEFAULT_MAX_TOKENS = 2000;
const LOG_NAME = 'memory-search.jsonl';
const FOLLOW_UP_WINDOW_MS = 10 * 60 * 1000;

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, opt, appendLog, telemetryDir, claudeDir } from '../hooks/lib/context.mjs';
import {
  memoryRoot, loadOrBuildIndex, search, corpusStats, indexCachePath,
  findRepoRoot, loadOrBuildRepoIndex, corpusStatsRepo, repoIndexCachePath, parseRepoGlobs,
  DEFAULT_REPO_GLOBS, DEFAULT_REPO_MAX_FILE_BYTES, DEFAULT_REPO_MAX_TOTAL_BYTES,
  breadcrumb, displayText, getMergeStatus, mergeStatusLabel, resolveMemoryScopeDir,
} from '../hooks/lib/memory-index.mjs';

// A small hand-rolled parser rather than has()/val(): this is the first
// script in the plugin that mixes a positional argument (the query) with
// value-taking flags, and has()/val() alone can't tell a flag's VALUE from a
// second positional.
function parseArgs(argv) {
  const VALUE_FLAGS = new Set(['--project', '--limit', '--scope', '--cwd', '--max-tokens', '--since']);
  const out = { flags: new Set(), values: {}, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.has(a)) { out.values[a] = argv[++i]; continue; }
    if (a.startsWith('--')) { out.flags.add(a); continue; }
    out.positional.push(a);
  }
  return out;
}

function snippet(text, max = 150) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const args = parseArgs(process.argv.slice(2));

// --- stats: read the query log back -------------------------------------
function parseSince(s) {
  const m = /^(\d+(?:\.\d+)?)\s*([mhdw])$/i.exec(String(s).trim());
  if (!m) return null;
  const MIN = 60 * 1000;
  const unit = { m: MIN, h: 60 * MIN, d: 24 * 60 * MIN, w: 7 * 24 * 60 * MIN }[m[2].toLowerCase()];
  return Number(m[1]) * unit;
}

function pct(n, d) { return d ? `${(100 * n / d).toFixed(1)}%` : 'n/a'; }

function nearestRank(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

const normPath = (p) => String(p).replace(/\\/g, '/').toLowerCase();

// Files the session's transcript Read, with the time of each Read. Main
// transcript plus any subagent transcripts beside it.
function readsInSession(sid) {
  const out = [];
  const projects = join(claudeDir(), 'projects');
  let dirs = [];
  try { dirs = readdirSync(projects); } catch { return null; }
  const paths = [];
  for (const d of dirs) {
    const main = join(projects, d, `${sid}.jsonl`);
    if (existsSync(main)) {
      paths.push(main);
      const sub = join(projects, d, sid, 'subagents');
      try { for (const f of readdirSync(sub)) if (f.endsWith('.jsonl')) paths.push(join(sub, f)); } catch { /* none */ }
    }
  }
  if (!paths.length) return null;
  for (const p of paths) {
    let text;
    try { text = readFileSync(p, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.includes('"Read"')) continue;
      try {
        const rec = JSON.parse(line);
        const t = Date.parse(rec.timestamp);
        const content = rec.message?.content;
        if (!Number.isFinite(t) || !Array.isArray(content)) continue;
        for (const b of content) {
          if (b?.type === 'tool_use' && b.name === 'Read' && b.input?.file_path) out.push({ t, file: normPath(b.input.file_path) });
        }
      } catch { /* torn or unrelated line */ }
    }
  }
  return out;
}

function runStats() {
  let sinceMs = 0;
  if (args.values['--since'] !== undefined) {
    const d = parseSince(args.values['--since']);
    if (d === null) {
      console.error(`memory-search: --since must look like 30m, 12h, 7d or 2w (got "${args.values['--since']}")`);
      process.exit(2);
    }
    sinceMs = Date.now() - d;
  }
  const file = join(telemetryDir(), LOG_NAME);
  let rows = [];
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        const t = Date.parse(r.ts);
        if (!Number.isFinite(t) || t < sinceMs) continue;
        rows.push({ ...r, _t: t });
      } catch { /* torn line */ }
    }
  } catch { /* no log yet */ }
  console.log(`memory-search query log: ${file}${args.values['--since'] ? ` (last ${args.values['--since']})` : ''}`);
  if (!rows.length) { console.log('  no logged searches in this window'); return; }
  const bySource = {};
  for (const r of rows) bySource[r.source || 'unknown'] = (bySource[r.source || 'unknown'] || 0) + 1;
  console.log(`  queries          : ${rows.length} (${Object.entries(bySource).map(([k, v]) => `${k} ${v}`).join(', ')})`);
  console.log(`  zero-hit rate    : ${pct(rows.filter((r) => !r.hits).length, rows.length)}`);
  console.log(`  truncation rate  : ${pct(rows.filter((r) => r.truncated).length, rows.length)}`);
  const toks = rows.map((r) => Number(r.returned_tokens) || 0).sort((a, b) => a - b);
  console.log(`  returned tokens  : median ${nearestRank(toks, 0.5)}, p90 ${nearestRank(toks, 0.9)}`);
  const retTok = toks.reduce((a, b) => a + b, 0);
  const baseTok = Math.ceil(rows.reduce((a, r) => a + (Number(r.baseline_chars) || 0), 0) / CHARS_PER_TOKEN);
  console.log(`  returned ${retTok} tokens versus ${baseTok} tokens in the hit files`);
  console.log('    (versus reading the hit files in full (upper bound, not a measured saving))');

  const withSid = rows.filter((r) => r.session_id);
  if (!withSid.length) {
    console.log('  follow-up read rate: unavailable: no logged row carries a session id (the Bash environment passed none)');
    return;
  }
  let eligible = 0;
  let followed = 0;
  let noTranscript = 0;
  const cache = new Map();
  for (const r of withSid) {
    if (!r.hits || !Array.isArray(r.files) || !r.files.length) continue;
    if (!cache.has(r.session_id)) cache.set(r.session_id, readsInSession(r.session_id));
    const reads = cache.get(r.session_id);
    if (!reads) { noTranscript++; continue; }
    eligible++;
    const want = new Set(r.files.map(normPath));
    if (reads.some((x) => x.t > r._t && x.t <= r._t + FOLLOW_UP_WINDOW_MS && want.has(x.file))) followed++;
  }
  const note = noTranscript ? `; ${noTranscript} more had no transcript on this machine` : '';
  console.log(`  follow-up read rate: ${pct(followed, eligible)} (${followed} of ${eligible} searches with hits were followed by a Read of a returned file within 10 minutes${note})`);
}

if (args.positional.length === 1 && args.positional[0] === 'stats') {
  runStats();
  process.exit(0);
}

const jsonOut = args.flags.has('--json');
const forceRebuild = args.flags.has('--rebuild');
const statsOnly = args.flags.has('--stats');
// --here scopes the user-scope pool to THIS session's own project, resolved
// the same way hooks/lib/memory-brief.mjs's nudge/pointers modes do (see
// resolveMemoryScopeDir() in hooks/lib/memory-index.mjs) — an EXACT match
// against the resolved directory, not the fuzzy substring --project does.
// This is the fix made reachable from the CLI: from a worktree cwd,
// --project <name> already worked by luck (a substring match against the
// whole corpus), but there was no way to ask "just my own project" and get
// the MAIN repo's store instead of the empty worktree-encoded one.
const hereFlag = args.flags.has('--here');
const projectFilter = args.values['--project'] || null;
const limit = Math.max(1, Number(args.values['--limit']) || 10);
const query = args.positional[0] || '';
const cwdArg = args.values['--cwd'] || process.cwd();
// Computed unconditionally (cheap — existsSync checks plus, at most, two
// short-timeout git calls) rather than only when --here is passed, so
// --stats can always show which store this cwd resolves to — the exact
// before/after check for the worktree-scope bug this flag exists to fix.
const hereScope = resolveMemoryScopeDir({ cwd: cwdArg, root: memoryRoot() });
if (hereFlag && hereScope.source === 'worktree-unresolved') {
  console.error('memory-search: --here: memory scope unresolved (git unavailable): this worktree\'s own '
    + 'memory could not be located, so --here searches no user memory. Retry, or drop --here.');
}

const scopeArg = (args.values['--scope'] || 'all').toLowerCase();
if (!['user', 'repo', 'all'].includes(scopeArg)) {
  console.error(`memory-search: --scope must be user, repo, or all (got "${scopeArg}")`);
  process.exit(2);
}
const wantUser = scopeArg !== 'repo';
const wantRepo = scopeArg !== 'user';

const root = memoryRoot();
const dataDirPath = dataDir();

// --- User scope --------------------------------------------------------
let userIndex = { chunks: [], files: {}, builtAt: null };
let userRebuilt = false;
if (wantUser) {
  ({ index: userIndex, rebuilt: userRebuilt } = loadOrBuildIndex({
    root, dataDirPath, forceRebuild, rebuildIfStale: true,
  }));
}

// --- Repo scope ----------------------------------------------------------
// Resolution honors the same config keys the spawn-time hook reads via
// opt() — repo scope can be turned off, and its globs/caps are tunable —
// but --cwd lets a caller (or this CLI's own tests) resolve a repo other
// than "wherever this process happens to be running", which matters for a
// hook whose cwd is the payload's cwd, not this script's own.
const repoEnabled = opt('memory_search_repo', true);
const repoGlobs = parseRepoGlobs(opt('memory_search_repo_globs', DEFAULT_REPO_GLOBS.join(',')));
const repoMaxFileBytes = Math.max(1, opt('memory_search_max_file_kb', DEFAULT_REPO_MAX_FILE_BYTES / 1024)) * 1024;
const repoMaxTotalBytes = Math.max(1, opt('memory_search_max_repo_mb', DEFAULT_REPO_MAX_TOTAL_BYTES / (1024 * 1024))) * 1024 * 1024;
const repoFound = repoEnabled ? findRepoRoot(cwdArg) : null;
// Never fetches (see the banner in hooks/lib/memory-index.mjs) — compared
// against the LOCAL copy of origin's refs, i.e. as of the last fetch/clone.
const mergeStatus = repoFound ? getMergeStatus(repoFound.root, dataDirPath) : null;

let repoIndex = null;
let repoRebuilt = false;
if (wantRepo && repoFound) {
  ({ index: repoIndex, rebuilt: repoRebuilt } = loadOrBuildRepoIndex({
    root: repoFound.root,
    dataDirPath,
    globs: repoGlobs,
    maxFileBytes: repoMaxFileBytes,
    maxTotalBytes: repoMaxTotalBytes,
    forceRebuild,
    rebuildIfStale: true,
  }));
}

function scopeLabel(h) {
  const scope = h.chunk.scope || 'user';
  if (scope === 'repo') {
    const label = mergeStatusLabel(mergeStatus);
    const tag = label ? ` [${label}]` : '';
    return { scope, place: `repo${tag} · ${h.chunk.file}` };
  }
  return { scope, place: `${h.chunk.project} · ${h.chunk.file}` };
}

// File count for hereScope.dir, from the already-loaded user index — same
// relKey-prefix counting buildMemoryNudge() uses, so --stats reports the
// exact same number a spawn's nudge line would.
function hereFileCount(index, dir) {
  if (!dir) return 0;
  let n = 0;
  for (const relKey of Object.keys(index?.files || {})) {
    if (relKey.slice(0, relKey.indexOf('/')) === dir) n++;
  }
  return n;
}

if (statsOnly) {
  if (jsonOut) {
    const out = {};
    if (wantUser) {
      out.user = {
        root, cache: indexCachePath(dataDirPath), builtAt: userIndex.builtAt, rebuilt: userRebuilt, ...corpusStats(userIndex),
        here: { ...hereScope, fileCount: hereFileCount(userIndex, hereScope.dir) },
      };
    }
    if (wantRepo) {
      out.repo = repoFound
        ? {
          root: repoFound.root,
          isWorktree: repoFound.isWorktree,
          branch: repoFound.branch,
          defaultRef: mergeStatus?.defaultRef ?? null,
          ahead: mergeStatus?.ahead ?? null,
          unmergedLabel: mergeStatusLabel(mergeStatus) || null,
          cache: repoIndexCachePath(dataDirPath, repoFound.root),
          builtAt: repoIndex.builtAt,
          rebuilt: repoRebuilt,
          ...corpusStatsRepo(repoIndex),
        }
        : { root: null, note: repoEnabled ? 'no repo found (no .git from --cwd upward)' : 'repo scope disabled (memory_search_repo=false)' };
    }
    console.log(JSON.stringify(out, null, 2));
    process.exit(0);
  }

  console.log('memory-search — two scopes');
  if (wantUser) {
    const s = corpusStats(userIndex);
    console.log(`  user scope — ${root}`);
    console.log(`    projects   : ${s.projects}`);
    console.log(`    files      : ${s.files}`);
    console.log(`    chunks     : ${s.chunks}`);
    console.log(`    source     : ${s.bytes} bytes`);
    console.log(`    index      : ${s.indexBytes} bytes (${indexCachePath(dataDirPath)})`);
    console.log(`    built      : ${userIndex.builtAt}${userRebuilt ? ' (just rebuilt)' : ' (from cache)'}`);
    console.log(`    here       : ${hereScope.dir || '(none)'} — ${hereFileCount(userIndex, hereScope.dir)} file(s) [resolved via ${hereScope.source}]`);
  }
  if (wantRepo) {
    if (!repoFound) {
      console.log(`  repo scope — ${repoEnabled ? 'no repo found upward of ' + cwdArg : 'disabled (memory_search_repo=false)'}`);
    } else {
      const s = corpusStatsRepo(repoIndex);
      console.log(`  repo scope — ${s.root}`);
      console.log(`    worktree   : ${s.isWorktree ? `yes (branch ${s.branch || '?'})` : 'no'}`);
      if (mergeStatus) {
        const label = mergeStatusLabel(mergeStatus) || 'none (up to date)';
        console.log(`    vs default : ${mergeStatus.defaultRef} — ${mergeStatus.ahead} commit(s) ahead — ${label}`);
      } else {
        console.log('    vs default : unknown (detached HEAD, no default ref found, or git error)');
      }
      console.log(`    files      : ${s.files}${s.skippedForSize ? ` (${s.skippedForSize} skipped for size)` : ''}`);
      console.log(`    chunks     : ${s.chunks}`);
      console.log(`    source     : ${s.bytes} bytes${s.truncated ? ' — TRUNCATED by the total-size cap, index is partial' : ''}`);
      console.log(`    index      : ${s.indexBytes} bytes (${repoIndexCachePath(dataDirPath, s.root)})`);
      console.log(`    built      : ${repoIndex.builtAt}${repoRebuilt ? ' (just rebuilt)' : ' (from cache)'}`);
    }
  }
  process.exit(0);
}

if (!query.trim()) {
  console.error('memory-search: need a query — node memory-search.mjs "<query>" [--scope user|repo|all] [--project x] [--here] [--limit n] [--json] [--rebuild] [--stats] [--cwd path] [--max-tokens n]  |  memory-search.mjs stats [--since 7d]');
  process.exit(2);
}

const pool = [];
if (wantUser) pool.push(...(userIndex.chunks || []));
if (wantRepo && repoIndex) pool.push(...(repoIndex.chunks || []));

// --here narrows the USER-scope half of the pool to an EXACT match against
// resolveMemoryScopeDir()'s answer — see its precedence in
// hooks/lib/memory-index.mjs. Repo-scope chunks are left alone: repo scope
// already resolves to exactly one repo for this cwd (findRepoRoot above),
// so it is already "here" by construction and has no cross-project mixing
// to narrow.
const searchPool = hereFlag
  ? pool.filter((c) => c.scope !== 'user' || c.project === hereScope.dir)
  : pool;

const hits = search(searchPool, query, { limit, projectFilter });

// The token cap. 0 (option or flag) means no cap. Whole lower-ranked hits are
// dropped; when even the top hit does not fit, its snippet line goes and its
// header line stays (snippets are one flattened line, so a line boundary is
// the only place to trim). The notice line is paid for out of the budget.
const maxTokens = (() => {
  const raw = args.values['--max-tokens'];
  const n = raw === undefined ? Number(opt('memory_search_max_tokens', DEFAULT_MAX_TOKENS)) : Number(raw);
  if (raw !== undefined && (!Number.isFinite(n) || n < 0)) {
    console.error(`memory-search: --max-tokens must be a number >= 0 (got "${raw}")`);
    process.exit(2);
  }
  return Number.isFinite(n) && n > 0 ? n : 0;
})();

function capNotice(omitted) {
  return `memory-search: ${omitted} more hit(s) left out by the ${maxTokens}-token output cap; `
    + 'raise it with --max-tokens <n> (0 = no cap) or the memory_search_max_tokens option';
}

// Fit blocks (arrays of lines, in rank order) into the char budget. Returns the
// lines to print and how many whole hits were left out.
function capBlocks(blocks) {
  if (!maxTokens) return { lines: blocks.flat(), omitted: 0 };
  const budget = Math.floor(maxTokens * CHARS_PER_TOKEN);
  const cost = (b) => b.reduce((n, l) => n + l.length + 1, 0);
  if (blocks.reduce((n, b) => n + cost(b), 0) <= budget) return { lines: blocks.flat(), omitted: 0 };
  let left = budget - (capNotice(blocks.length).length + 1);
  const lines = [];
  let kept = 0;
  for (const b of blocks) {
    if (cost(b) > left) {
      if (kept === 0) { lines.push(b[0]); kept = 1; } // top hit alone is too big: header line only
      break;
    }
    lines.push(...b);
    left -= cost(b);
    kept++;
  }
  return { lines, omitted: blocks.length - kept };
}

function hitFileInfo(h) {
  const c = h.chunk;
  if (c.scope === 'repo') {
    return { abs: repoFound ? join(repoFound.root, c.file) : null, size: repoIndex?.files?.[c.file]?.size };
  }
  return { abs: join(root, c.project, 'memory', c.file), size: userIndex.files?.[`${c.project}/${c.file}`]?.size };
}

let printed;
let shown = hits;
let omitted = 0;
if (jsonOut) {
  const toJson = (h) => {
    const { scope, place } = scopeLabel(h);
    return {
      score: h.score, scope, place, file: h.chunk.file, heading: breadcrumb(h.chunk), snippet: snippet(displayText(h.chunk)),
    };
  };
  const capped = capBlocks(hits.map((h) => [JSON.stringify(toJson(h))]));
  omitted = capped.omitted;
  shown = hits.slice(0, hits.length - omitted);
  const doc = {
    query, scope: scopeArg, project: projectFilter, here: hereFlag ? hereScope : null, limit, count: hits.length,
    hits: shown.map(toJson),
  };
  if (omitted) { doc.truncated = true; doc.omitted = omitted; doc.notice = capNotice(omitted); }
  printed = JSON.stringify(doc, null, 2);
} else if (!hits.length) {
  const hereNote = hereFlag ? ` --here=${hereScope.dir || '(none)'}` : '';
  printed = `memory-search: no matches for "${query}"${projectFilter ? ` in project~="${projectFilter}"` : ''} (scope=${scopeArg}${hereNote})`;
} else {
  const capped = capBlocks(hits.map((h) => {
    const { place } = scopeLabel(h);
    return [
      `${h.score.toFixed(3).padStart(7)}  ${place} · ${breadcrumb(h.chunk)}`,
      `        "${snippet(displayText(h.chunk))}"`,
    ];
  }));
  omitted = capped.omitted;
  shown = hits.slice(0, hits.length - omitted);
  const lines = capped.lines;
  if (omitted) lines.push(capNotice(omitted));
  printed = lines.join('\n');
}

// Query log. Fails open: nothing here may change the output or the exit code.
try {
  const files = new Map();
  for (const h of shown) {
    const { abs, size } = hitFileInfo(h);
    if (abs && !files.has(abs)) files.set(abs, Number.isFinite(size) ? size : 0);
  }
  const retChars = printed.length + 1; // console.log adds a newline
  const row = {
    ts: new Date().toISOString(),
    source: process.env.AGENT_COMPANION_MEMORY_SEARCH_SOURCE || 'cli',
    scope: scopeArg,
    query: query.slice(0, 200),
    hits: hits.length,
    returned_hits: shown.length,
    returned_chars: retChars,
    returned_tokens: Math.ceil(retChars / CHARS_PER_TOKEN),
    truncated: omitted > 0,
    baseline_chars: [...files.values()].reduce((a, b) => a + b, 0),
    files: [...files.keys()].slice(0, 20),
    duration_ms: Date.now() - startedAt,
  };
  // CLAUDE_CODE_SESSION_ID is what the Claude Code Bash tool passes (observed:
  // it names the session's transcript file); absent elsewhere, then no field.
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  if (sid) row.session_id = sid;
  appendLog(LOG_NAME, row);
} catch { /* fail open */ }

console.log(printed);
