// Code-graph hook side (opt-in, ADR docs/adr/0009-code-graph-opt-in.md). Two entry points, both in-process inside a hook
// that already runs (no process of their own):
//   codeGraphSessionStart(p)  SessionStart (advisory-b.mjs, lead): one line saying a graph exists or is building; starts the
//                             detached background build or update when the graph is missing or stale (single-flight).
//   codeGraphBeforeTool(p)    PreToolUse (subagent-context.mjs, lead and subagents): on a code search (Grep, Glob, a Bash
//                             grep/rg/find/git grep, a Read of a source file) adds one line naming the query command.
// Context only: nothing here denies or changes a tool input. Off (the default) costs one option read. Every error fails
// open to "say nothing". The cap per agent per session is the option code_graph_nudge_cap (default 3).

import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { opt, stateDir, stateFile, readJson, writeJsonAtomic } from './context.mjs';

export const NUDGE_CAP_DEFAULT = 3;
/** After a failed build or update, do not start another for this long. */
export const BACKOFF_MS = 15 * 60 * 1000;
/** Two session starts closer than this start one run (the worker takes its lock a moment after it is spawned). */
export const KICK_COOLDOWN_MS = 2 * 60 * 1000;
const NUDGE_STATE_DAYS = 7;

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'code-graph.mjs').replace(/\\/g, '/');
export const queryCommand = (term) => `node "${SCRIPT}" query "${term || '<what you are looking for>'}"`;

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

// ---------- PreToolUse nudge ----------

const clean = (s) => String(s || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);

/** Context text for this tool call, or ''. Per agent per session, at most code_graph_nudge_cap times. */
export async function codeGraphBeforeTool(p) {
  try {
    if (!isOn()) return '';
    const hit = classify(p?.tool_name, p?.tool_input);
    if (!hit) return '';
    const cap = Number(opt('code_graph_nudge_cap', NUDGE_CAP_DEFAULT));
    if (!(cap > 0)) return '';
    const cg = await load();
    const info = cg.graphInfo(p.cwd || process.cwd());
    if (!info || !info.hasGraph) return '';
    const sid = String(p.session_id || ''); const agent = p.agent_id ? String(p.agent_id) : '';
    const file = stateFile(`code-graph-nudge-${clean(sid) || 'nosession'}-${clean(agent) || 'main'}.json`);
    const st = readJson(file, null);
    const n = Number(st && st.n) || 0;
    if (info.overCap) {
      // Queries on this graph would error: never point at it. Say so once per agent per session, then stay silent.
      if (st && st.big) return '';
      writeJsonAtomic(file, { n, big: true, at: Date.now() });
      cg.logRun({ action: 'nudge', repo: info.key, outcome: 'too-large', session: sid, agent, tool: hit.tool });
      return '[code-graph] Graph too large; add excludes (option code_graph_excludes). Do not query it.';
    }
    if (n >= cap) return '';
    writeJsonAtomic(file, { n: n + 1, at: Date.now() });
    cg.logRun({ action: 'nudge', repo: info.key, outcome: 'shown', session: sid, agent, tool: hit.tool, term: hit.term, n: n + 1 });
    const lag = info.stale ? ` The graph is ${info.ageMin} min old; recent edits may be missing.` : '';
    return `[code-graph] A code graph of this repo is built. Try it before searching further: ${queryCommand(hit.term)} (capped answer, matches symbol names).${lag}`;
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

/** The session-start line, or ''. Starts the background build or update when the graph is missing or stale. */
export async function codeGraphSessionStart(p) {
  try {
    if (!isOn()) return '';
    const cwd = p?.cwd || process.cwd();
    const cg = await load();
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
    const failed = info.lastAttempt && info.lastAttempt.outcome !== 'ok' && Date.now() - Number(info.lastAttempt.at || 0) < BACKOFF_MS;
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
