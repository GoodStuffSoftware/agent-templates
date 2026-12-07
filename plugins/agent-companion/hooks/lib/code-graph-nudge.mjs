// Code-graph hook side (opt-in, ADR docs/adr/0009-code-graph-opt-in.md). Two entry points, both in-process inside a hook
// that already runs (no process of their own):
//   codeGraphSessionStart(p)  SessionStart (advisory-b.mjs, lead): one line saying a graph exists or is building; starts the
//                             detached background build or update when the graph is missing or stale (single-flight).
//   codeGraphBeforeTool(p)    PreToolUse (subagent-context.mjs, lead and subagents): on a code search (Grep, Glob, a Bash
//                             grep/rg/find/git grep, a Read of a source file) adds one line naming the query command.
// Context only: nothing here denies or changes a tool input. Off (the default) costs one option read. Every error fails
// open to "say nothing". The cap per agent per session is the option code_graph_nudge_cap (default 3).

import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname, basename, extname, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { opt, stateDir, stateFile, readJson, writeJsonAtomic } from './context.mjs';

export const NUDGE_CAP_DEFAULT = 3;
/** Two session starts closer than this start one run (the worker takes its lock a moment after it is spawned). */
export const KICK_COOLDOWN_MS = 2 * 60 * 1000;
const NUDGE_STATE_DAYS = 7;

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'code-graph.mjs').replace(/\\/g, '/');
/** The query command; a workspace session passes the repo's root so the command runs from any cwd. */
export const queryCommand = (term, repo) => `node "${SCRIPT}" query "${term || '<what you are looking for>'}"${repo ? ` --repo "${String(repo).replace(/\\/g, '/')}"` : ''}`;

const isOn = () => String(opt('code_graph', 'off')).trim().toLowerCase() === 'nudge';
let lib = null;
const load = async () => (lib ||= await import('../../scripts/code-graph.mjs'));

// ---------- what counts as a code search, and the agent's own term ----------

const SOURCE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.vue', '.svelte', '.py', '.java', '.kt', '.kts',
  '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.rb', '.php', '.swift', '.scala', '.dart', '.lua', '.m', '.mm', '.sh']);
const STOP = new Set(['function', 'class', 'const', 'let', 'var', 'def', 'import', 'export', 'return', 'public', 'private', 'static', 'void',
  'async', 'await', 'from', 'new', 'this', 'self', 'the', 'and', 'for', 'src', 'lib', 'test', 'tests', 'spec', 'node_modules', 'dist', 'build',
  'index', 'main', 'json', 'md', 'txt', 'yml', 'yaml', 'html', 'css', 'scss', 'xml', 'png', 'jpg', 'svg', 'log', 'tmp', 'ext']);
for (const e of SOURCE_EXT) STOP.add(e.slice(1));

/** Up to three identifier-like words from a pattern, glob or file name; '' when none. Safe to put inside double quotes. */
export function termsFrom(text, max = 3) {
  const s = String(text || '').replace(/\\[a-zA-Z]/g, ' ');
  const seen = [];
  for (const m of s.matchAll(/[A-Za-z_][A-Za-z0-9_]{2,}/g)) {
    const w = m[0];
    if (STOP.has(w.toLowerCase()) || seen.includes(w)) continue;
    seen.push(w);
    if (seen.length >= max) break;
  }
  return seen.join(' ');
}

/** Split a command line into its simple commands, quote-aware. pipeHead is false for any stage after a `|`. */
export function splitStages(cmd) {
  const stages = [];
  let cur = ''; let q = ''; let head = true;
  const push = (nextHead) => { if (cur.trim()) stages.push({ text: cur.trim(), head }); cur = ''; head = nextHead; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) { cur += c; if (c === q) q = ''; else if (c === '\\' && q === '"') cur += cmd[++i] ?? ''; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '|' && cmd[i + 1] === '|') { push(true); i++; continue; }
    if (c === '|') { push(false); continue; }
    if (c === '&' && cmd[i + 1] === '&') { push(true); i++; continue; }
    if (c === ';' || c === '\n') { push(true); continue; }
    cur += c;
  }
  push(true);
  return stages;
}

const words = (s) => [...s.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
const GREP_NAMES = new Set(['grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'ag', 'ack', 'findstr', 'select-string', 'sls']);
const GREP_VALUE_FLAGS = new Set(['-f', '-m', '-A', '-B', '-C', '-g', '-t', '-T', '-d', '--include', '--exclude', '--exclude-dir', '--max-count', '--glob', '--type',
  '--type-not', '--file', '--path', '-path', '-literalpath', '-include', '-exclude', '-context']);
const PATTERN_FLAGS = new Set(['-e', '--regexp', '-pattern']);
const WRAPPERS = new Set(['sudo', 'time', 'command', 'nohup', 'env', 'exec']);

/** { term } when the words are a grep-like search, else null. */
function grepTerm(ws) {
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    const lw = w.toLowerCase();
    if (PATTERN_FLAGS.has(lw)) return { term: termsFrom(ws[i + 1]) };
    if (GREP_VALUE_FLAGS.has(w) || (w.length > 2 && GREP_VALUE_FLAGS.has(lw))) { i++; continue; }
    if (w.startsWith('-')) continue;
    return { term: termsFrom(w) };
  }
  return { term: '' };
}

/** { term } for one simple command that is a code search, else null. */
function stageSearch(text) {
  let ws = words(text);
  while (ws.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[0]) || WRAPPERS.has(ws[0].toLowerCase()))) ws = ws.slice(1);
  if (!ws.length) return null;
  const name = basename(ws[0].replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (name === 'git') {
    let i = 1;
    while (i < ws.length && ws[i].startsWith('-')) i += (ws[i] === '-C' || ws[i] === '-c') ? 2 : 1;
    return ws[i] === 'grep' ? grepTerm(ws.slice(i + 1)) : null;
  }
  if (GREP_NAMES.has(name)) return grepTerm(ws.slice(1));
  if (name === 'find') {
    const k = ws.findIndex((w) => ['-name', '-iname', '-path', '-ipath', '-regex'].includes(w));
    return k >= 0 ? { term: termsFrom(ws[k + 1]) } : null;
  }
  return null;
}

/** { tool, term } when this tool call is a code search or a read of a source file, else null. */
export function classify(tool, input) {
  const inp = input && typeof input === 'object' ? input : {};
  if (tool === 'Grep') return { tool, term: termsFrom(inp.pattern) };
  if (tool === 'Glob') return { tool, term: termsFrom(inp.pattern) };
  if (tool === 'Read') {
    const f = String(inp.file_path || '');
    return SOURCE_EXT.has(extname(f).toLowerCase()) ? { tool, term: termsFrom(basename(f, extname(f))) } : null;
  }
  if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = String(inp.command || '');
    if (!cmd || cmd.includes('code-graph.mjs')) return null;
    for (const st of splitStages(cmd)) {
      if (!st.head && !(tool === 'PowerShell' && /^(select-string|sls)\b/i.test(st.text))) continue;
      const r = stageSearch(st.text);
      if (r) return { tool, term: r.term };
    }
  }
  return null;
}

/**
 * Absolute paths a search or read targets, resolved against cwd, so a workspace session can tell which repo it is searching.
 * Grep/Glob: the path input (and an absolute Glob pattern's fixed prefix); Read: the file; Bash/PowerShell: every argument of the
 * search command, and a `cd` target (which also becomes the base for the later commands). [] when it names none.
 */
export function searchPaths(tool, input, cwd) {
  const inp = input && typeof input === 'object' ? input : {};
  const base0 = resolve(cwd || process.cwd());
  const abs = (w, base) => {
    let s = String(w || '').replace(/^['"]|['"]$/g, '');
    if (!s || s.startsWith('-')) return null;
    if (process.platform === 'win32') s = s.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:');
    return isAbsolute(s) ? resolve(s) : resolve(base, s);
  };
  const out = [];
  const add = (w, base = base0) => { const a = abs(w, base); if (a) out.push(a); };
  if (tool === 'Grep') add(inp.path);
  else if (tool === 'Glob') {
    add(inp.path);
    const pat = String(inp.pattern || '').replace(/\\/g, '/');
    if (isAbsolute(pat) || /^\/[a-zA-Z]\//.test(pat)) add(pat.split('/').filter((seg, i, a) => !a.slice(0, i + 1).some((x) => /[*?[{]/.test(x))).join('/'));
  } else if (tool === 'Read') add(inp.file_path);
  else if (tool === 'Bash' || tool === 'PowerShell') {
    let base = base0;
    for (const st of splitStages(String(inp.command || ''))) {
      const ws = words(st.text);
      if (/^(cd|pushd|set-location|sl)$/i.test(ws[0] || '')) { const t = abs(ws[1], base); if (t) { base = t; out.push(t); } continue; }
      if (!st.head && !(tool === 'PowerShell' && /^(select-string|sls)\b/i.test(st.text))) continue;
      if (!stageSearch(st.text)) continue;
      for (const w of ws.slice(1)) add(w, base);
      add('.', base); // the search runs from here when it names no path of its own
    }
  }
  return out;
}

// ---------- PreToolUse nudge ----------

const clean = (s) => String(s || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
const tooLarge = (names) => `[code-graph] Graph too large${names ? ` for ${names}` : ''}; add excludes (option code_graph_excludes). Do not query it.`;

/** Context text for this tool call, or ''. Per agent per session, at most code_graph_nudge_cap times. */
export async function codeGraphBeforeTool(p) {
  try {
    if (!isOn()) return '';
    const hit = classify(p?.tool_name, p?.tool_input);
    if (!hit) return '';
    const cap = Number(opt('code_graph_nudge_cap', NUDGE_CAP_DEFAULT));
    if (!(cap > 0)) return '';
    const cg = await load();
    const cwd = p.cwd || process.cwd();
    // Inside a repo: that repo's graph. In a plain folder holding repos: the matching repos below it, narrowed to the one
    // the search targets when its path is inside exactly one of them.
    const ws = cg.findRepoRoot(cwd) ? null : cg.workspaceRepos(cwd);
    let infos;
    if (ws) {
      if (!ws.repos.length) return '';
      const target = cg.reposContaining(ws.repos, searchPaths(p.tool_name, p.tool_input, cwd));
      infos = (target.length ? target : ws.repos).map((r) => cg.graphInfo(r.root)).filter(Boolean);
    } else {
      const one = cg.graphInfo(cwd);
      infos = one ? [one] : [];
    }
    infos = infos.filter((i) => i.hasGraph);
    if (!infos.length) return '';
    const sid = String(p.session_id || ''); const agent = p.agent_id ? String(p.agent_id) : '';
    const file = stateFile(`code-graph-nudge-${clean(sid) || 'nosession'}-${clean(agent) || 'main'}.json`);
    const st = readJson(file, null);
    const n = Number(st && st.n) || 0;
    const big = infos.filter((i) => i.overCap);
    const ok = infos.filter((i) => !i.overCap);
    const parts = [];
    let bigSaid = !!(st && st.big);
    // Queries on an over-cap graph would error: never point at it. Say so once per agent per session, then stay silent.
    if (big.length && !bigSaid) {
      bigSaid = true;
      cg.logRun({ action: 'nudge', repo: big.map((i) => i.key).join(','), outcome: 'too-large', session: sid, agent, tool: hit.tool });
      parts.push(tooLarge(ws ? big.map((i) => basename(i.root)).join(', ') : ''));
    }
    let shown = n;
    if (ok.length && n < cap) {
      shown = n + 1;
      cg.logRun({ action: 'nudge', repo: ok.map((i) => i.key).join(','), outcome: 'shown', session: sid, agent, tool: hit.tool, term: hit.term, n: shown });
      const lag = (i) => (i.stale ? ` The graph is ${i.ageMin} min old; recent edits may be missing.` : '');
      if (!ws) parts.push(`[code-graph] A code graph of this repo is built. Try it before searching further: ${queryCommand(hit.term)} (capped answer, matches symbol names).${lag(ok[0])}`);
      else if (ok.length === 1) parts.push(`[code-graph] A code graph of ${basename(ok[0].root)} is built. Try it before searching further: ${queryCommand(hit.term, ok[0].root)} (capped answer, matches symbol names).${lag(ok[0])}`);
      else parts.push(`[code-graph] Code graphs are built for ${ok.length} repos in this workspace. Query the one you are searching in before searching further (capped answer, matches symbol names):\n${ok.slice(0, cg.WS_LIST_MAX).map((i) => `- ${basename(i.root)}: ${queryCommand(hit.term, i.root)}${lag(i)}`).join('\n')}${ok.length > cg.WS_LIST_MAX ? `\n- +${ok.length - cg.WS_LIST_MAX} more (run: node code-graph.mjs status)` : ''}`);
    }
    if (!parts.length) return '';
    writeJsonAtomic(file, { n: shown, ...(bigSaid ? { big: true } : {}), at: Date.now() });
    return parts.join('\n');
  } catch { return ''; }
}

// ---------- SessionStart note ----------

function pruneNudgeState() {
  try {
    const dir = stateDir(); const cutoff = Date.now() - NUDGE_STATE_DAYS * 24 * 60 * 60 * 1000;
    for (const f of readdirSync(dir)) {
      if (!/^code-graph-nudge-.*\.json$/.test(f)) continue;
      try { if (statSync(join(dir, f)).mtimeMs < cutoff) unlinkSync(join(dir, f)); } catch { /* gone */ }
    }
  } catch { /* advisory */ }
}

/**
 * Session start in a plain folder that holds repos: one line per matching repo (ready with its query command, building, too
 * large), and one detached worker that builds or updates the repos that need it one after another. Never blocks.
 */
async function workspaceSessionStart(cg, cwd, sid) {
  const ws = cg.workspaceRepos(cwd);
  if (!ws.repos.length) return '';
  const infos = ws.repos.map((r) => cg.graphInfo(r.root)).filter(Boolean);
  if (!infos.length) return '';
  pruneNudgeState();
  const row = (outcome, extra = {}) => cg.logRun({ action: 'session-start', repo: 'workspace', outcome, session: sid, repos: infos.length, ...extra });
  if (!cg.findBin()) {
    row('no-bin');
    return '[code-graph] code_graph is on for repos in this workspace but graphify was not found; set code_graph_bin or put graphify on PATH.';
  }
  const now = Date.now();
  const todo = infos.filter((i) => cg.needsRun(i, now));
  const wp = cg.workspacePaths(cwd);
  const recent = now - Number((readJson(wp.kick, null) || {}).at || 0) < KICK_COOLDOWN_MS;
  let kicked = false;
  let busy = cg.workspaceBusy(cwd) || recent;
  if (todo.length && !busy) {
    const r = cg.startWorkspaceBackground(cwd);
    if (r.started) { writeJsonAtomic(wp.kick, { at: now }); kicked = true; busy = true; } else if (r.reason === 'locked') busy = true;
    else row('kick-failed', { kicked: null });
  }
  const pending = (i) => i.building || (busy && cg.needsRun(i, now));
  const lines = infos.map((i) => {
    const name = basename(i.root);
    if (i.overCap && !i.excludesChanged) return `- ${name}: graph too large for graphify; add excludes (option code_graph_excludes). Do not query it.`;
    if (i.overCap) return `- ${name}: the old graph was too large to query; a rebuild with the new excludes is ${busy ? 'running' : 'pending'}. Do not query it until it is done.`;
    if (i.hasGraph) return `- ${name}: ready (built ${i.ageMin} min ago)${pending(i) ? ', a refresh is running' : ''}: ${queryCommand('', i.root)}`;
    return pending(i) ? `- ${name}: building in the background (the first build takes a few minutes); query it once it is done: ${queryCommand('', i.root)}` : `- ${name}: no graph yet`;
  });
  row(kicked ? 'building' : todo.length ? (busy ? 'building' : 'backoff') : infos.every((i) => i.overCap) ? 'too-large' : 'ready', { kicked: kicked ? 'workspace' : null });
  const more = lines.length > cg.WS_LIST_MAX ? `\n- +${lines.length - cg.WS_LIST_MAX} more repos (run: node code-graph.mjs status)` : '';
  return `[code-graph] Code graphs for repos in this workspace (before grepping a repo, query its graph; --repo picks the repo):\n${lines.slice(0, cg.WS_LIST_MAX).join('\n')}${more}`;
}

/** The session-start line, or ''. Starts the background build or update when the graph is missing or stale. */
export async function codeGraphSessionStart(p) {
  try {
    if (!isOn()) return '';
    const cwd = p?.cwd || process.cwd();
    const cg = await load();
    if (!cg.findRepoRoot(cwd)) return await workspaceSessionStart(cg, cwd, String(p?.session_id || ''));
    if (!cg.isEnabled(cwd)) return '';
    const info = cg.graphInfo(cwd);
    if (!info) return '';
    pruneNudgeState();
    const sid = String(p?.session_id || '');
    const row = (outcome, extra = {}) => cg.logRun({ action: 'session-start', repo: info.key, outcome, session: sid, stale: info.stale, reason: info.reason, ...extra });
    if (!cg.findBin()) {
      row('no-bin');
      return '[code-graph] code_graph is on for this repo but graphify was not found; set code_graph_bin or put graphify on PATH.';
    }
    const ready = (tail = '') => info.overCap
      ? '[code-graph] The old graph was too large to query; a rebuild with the new excludes is running. Do not query it until it is done.'
      : `[code-graph] A code graph of this repo is ready (built ${info.ageMin} min ago). For who-calls-what and where-is-X questions, query it before grepping: ${queryCommand('')}${tail}`;
    const building = `[code-graph] A code graph of this repo is building in the background (the first build takes a few minutes). When it is done, query it before grepping: ${queryCommand('')}`;
    // A graph over graphify's cap cannot be queried or updated: say so, start nothing, until the excludes option changes.
    if (info.overCap && !info.excludesChanged) { row('too-large', { bytes: info.bytes }); return '[code-graph] The code graph of this repo is too large for graphify to open; add excludes (option code_graph_excludes) and it rebuilds. Do not query it.'; }
    if (info.hasGraph && !info.stale) { row('ready'); return ready(); }
    if (info.building) { row('building'); return info.hasGraph ? ready(' A refresh is running.') : building; }
    const failed = info.lastAttempt && info.lastAttempt.outcome !== 'ok' && Date.now() - Number(info.lastAttempt.at || 0) < cg.BACKOFF_MS;
    const marker = join(info.dir, 'kick.json');
    const recent = Date.now() - Number((readJson(marker, null) || {}).at || 0) < KICK_COOLDOWN_MS;
    if (failed) { row('backoff'); return info.hasGraph ? ready() : ''; }
    if (recent) { row('building'); return info.hasGraph ? ready(' A refresh is running.') : building; }
    const action = info.hasGraph ? 'update' : 'build';
    const r = cg.startBackground(action, cwd);
    if (!r.started && r.reason !== 'locked') { row('kick-failed', { kicked: null }); return info.hasGraph ? ready() : ''; }
    if (r.started) writeJsonAtomic(marker, { at: Date.now(), action });
    row(info.hasGraph ? 'refreshing' : 'building', { kicked: r.started ? action : null });
    return info.hasGraph ? ready(' A refresh was started in the background.') : building;
  } catch { return ''; }
}
