#!/usr/bin/env node
// Before and after figures for the one-week subagent handoff trial (0.36.24). Read-only on telemetry and transcripts; it only writes
// <state dir>/trial/handoff-trial.json. It changes no setting: the verdict says what should follow, a person or the lead acts on it.
//
//   node "<plugin root>/scripts/handoff-trial.mjs" baseline   once, at install: the before figures (the 7 days before now, or every row if the log is younger)
//   node "<plugin root>/scripts/handoff-trial.mjs" check      once 7 days have passed since the baseline: the same figures for those 7 days, and the verdict
// Options: --state <dir> (holds trial/), --telemetry <dir>, --projects <dir> (the transcripts folder), --json, --limit-ms <n> (default 100000),
// --now <ISO time> (tests), --force (baseline: overwrite an existing one).
//
// FIGURE A, re-viewed tokens per successor. handoff-file.jsonl rows name a stopped worker (agent_id) and its auto record file
// (...-<agent id 8 chars>-auto-handoff.md). The successor is a subagent of the same session whose first user message (its brief) matches one of two
// rules: (1) it holds that auto record file name; (2) it cites the path in the predecessor's own last "DONE: partial, handoff at <path>" line (the
// full path, never a bare name). Rule 2 also covers workers that ended with that line but have no record row (found from the subagent starts of
// the window). A successor counts once. The run reports how many successors each rule finds ("probable" links are not counted).
// For each successor, the tokens of the tool results of Read, Grep, Edit, MultiEdit and shell reads (cat, head, tail, sed, Get-Content) on
// files the predecessor had already read, grepped, edited or written. A Grep counts only when its path is that file itself; a shell command
// counts its whole result when any file it reads qualifies. Tokens are measured, the same way for both weeks: per result, the growth in input
// tokens (input + cache read + cache creation, less the previous turn's output) on the next assistant turn, shared among the results of that
// turn by characters and clamped to 2..5 characters per token. A result with no usable usage falls back to FALLBACK_CHARS_PER_TOKEN, the mean
// measured on the real data. Report n, mean and median.
// FIGURE B, symbol reads, per 100 workers whose transcript was read:
//   (1) calls of the code index `outline ... --symbol` in Bash or PowerShell commands;
//   (2) APPROXIMATION of "read a whole file to change one function": a Read of a code file with no offset and no limit whose result is over
//       WHOLE_READ_MIN_CHARS (10,000 characters, about 3,000 tokens), then an Edit or MultiEdit of that file in the same agent with no other
//       Read of it in between (one count per such pair).
// VERDICT: A passes at 20% or more fewer mean re-viewed tokens per successor than the baseline; B passes when symbol reads are above zero.
// A failing: switch the trial option subagent_handoff_trial off and take the record change out. B failing: take the outline text out of the
// injected line. Both weeks need at least MIN_SUCCESSORS successors. A baseline under that records "no baseline yet", and `check` measures the
// baseline week again until it qualifies; a check week under it gives no verdict (check again a week later, over the longer window); after 3
// checks with no verdict the trial ends as "inconclusive". A run the time limit stopped still counts when it has at least MIN_SUCCESSORS successors (the verdict says it was partial).
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, openSync, readSync, closeSync, renameSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir, telemetryDir, claudeDir } from '../hooks/lib/context.mjs';

// Tokens of one tool result come from the transcript: the growth in input tokens on the next assistant turn (see readTranscript), shared among
// the results that turn follows, clamped to MIN_CHARS_PER_TOKEN..MAX_CHARS_PER_TOKEN. Only a result with no usable growth (usage missing,
// context shrank, first turn) uses FALLBACK_CHARS_PER_TOKEN, the mean chars per token of the measured results on the real data (see README).
export const FALLBACK_CHARS_PER_TOKEN = 2.5;
export const MIN_CHARS_PER_TOKEN = 2;
export const MAX_CHARS_PER_TOKEN = 5;
// Figure B counts a whole-file read followed by an edit only when the read result is over this many characters (about 3,000 tokens).
export const WHOLE_READ_MIN_CHARS = 10000;
export const MIN_SUCCESSORS = 20;
export const PASS_DROP = 0.2;
export const DAY_MS = 864e5;
export const DEFAULT_LIMIT_MS = 100000;
export const CODE_EXT = new Set(['.mjs', '.js', '.ts', '.tsx', '.py', '.go', '.rs', '.java', '.cs', '.rb', '.c', '.cpp', '.h']);
const FIRST_LINE_MAX = 2 * 1024 * 1024;

export const trialFile = (stateRoot) => join(stateRoot, 'trial', 'handoff-trial.json');

// ---------- small helpers ----------
export function normPath(p) {
  let s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  s = s.replace(/^\/([a-zA-Z])\//, (_m, d) => `${d}:/`);
  return s.toLowerCase();
}
const extOf = (p) => { const m = /\.[A-Za-z0-9]+$/.exec(p); return m ? m[0].toLowerCase() : ''; };
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const round1 = (x) => Math.round(x * 10) / 10;
const tryJson = (l) => { try { return JSON.parse(l); } catch { return null; } };
const textOf = (c) => typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b === 'string' ? b : b && typeof b.text === 'string' ? b.text : '')).join('') : '';

async function eachLine(file, fn) {
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  try { for await (const line of rl) { if (line && fn(line) === false) break; } } finally { rl.close(); }
}
function readFirstLine(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(65536); let out = ''; let pos = 0;
    while (out.length < FIRST_LINE_MAX) {
      const n = readSync(fd, buf, 0, buf.length, pos); if (!n) break;
      pos += n; const chunk = buf.toString('utf8', 0, n); const nl = chunk.indexOf('\n');
      if (nl >= 0) { out += chunk.slice(0, nl); break; } out += chunk;
    }
    return out;
  } catch { return ''; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
}

// ---------- shell read commands ----------
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const GC_VALUE_FLAGS = new Set(['-totalcount', '-tail', '-head', '-first', '-last', '-encoding', '-readcount', '-delimiter', '-filter', '-include', '-exclude', '-stream']);
function tokens(seg) {
  const out = []; const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g; let m;
  while ((m = re.exec(seg))) out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  return out;
}
/** Files a shell command reads with cat, head, tail, sed or Get-Content (also gc, type). */
export function shellReadFiles(cmd) {
  const files = [];
  for (const seg of String(cmd || '').split(/\|\||&&|[|;\n]/)) {
    const t = tokens(seg.trim()); if (!t.length) continue;
    const name = basename(t[0].replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
    if (!['cat', 'head', 'tail', 'sed', 'get-content', 'gc', 'type'].includes(name)) continue;
    const args = t.slice(1); let skipScript = name === 'sed'; let skipNext = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (skipNext) { skipNext = false; continue; }
      const low = a.toLowerCase();
      if (name === 'get-content' || name === 'gc' || name === 'type') {
        if ((low === '-path' || low === '-literalpath') && args[i + 1]) { files.push(args[++i]); continue; }
        if (GC_VALUE_FLAGS.has(low)) { skipNext = true; continue; }
      }
      if ((name === 'head' || name === 'tail') && (a === '-n' || a === '-c')) { skipNext = true; continue; }
      if (a.startsWith('-') || /^[+-]?\d+$/.test(a)) continue;
      if (a === '2>&1' || a.startsWith('>') || a.startsWith('2>')) continue;
      if (skipScript) { skipScript = false; continue; }
      files.push(a);
    }
  }
  return files;
}
const SYMBOL_RE = /code-index[^\s"']*["']?\s+outline\b[^|;&\n]*--symbol\b/;
export const isSymbolRead = (cmd) => SYMBOL_RE.test(String(cmd || ''));

// ---------- one transcript ----------
const HANDOFF_DONE_RE = /DONE:\s*partial,\s*handoff at\s+(.+)/i;
/** The path in a "DONE: partial, handoff at <path>" line of a text, or null. */
export function handoffPathOf(text) {
  const m = HANDOFF_DONE_RE.exec(String(text || '')); if (!m) return null;
  const p = m[1].split(/\r?\n/)[0].trim().replace(/^[`'"*(]+/, '').replace(/[`'"*)\s.,;]+$/, '');
  return p || null;
}
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/** -> { uses: [{ id, name, files: [normalised], whole, symbol }], results: Map id -> { chars, tokens (null: no usable usage) }, first: text of the
 *  first user message, handoffPath: the path in the last "DONE: partial, handoff at" line of an assistant message (or null) }.
 *  Tokens of a result: the growth in context (input + cache read + cache creation) on the next assistant turn, less the previous turn's output,
 *  shared among the results that turn follows in proportion to their characters, clamped to 2..5 characters per token. */
export async function readTranscript(file, { results = true } = {}) {
  const uses = []; const res = new Map(); let first = null; let handoffPath = null;
  let lastId = null; let lastCtx = null; let lastOut = 0; let pending = [];
  const settle = (growth) => {
    const total = pending.reduce((a, r) => a + r.chars, 0);
    for (const r of pending) {
      if (growth != null && growth > 0 && total > 0) r.tokens = clamp((growth * r.chars) / total, r.chars / MAX_CHARS_PER_TOKEN, r.chars / MIN_CHARS_PER_TOKEN);
    }
    pending = [];
  };
  await eachLine(file, (line) => {
    const hasUse = line.includes('"tool_use"'); const hasRes = results && line.includes('"tool_result"');
    const hasUsage = results && line.includes('"usage"'); const hasDone = line.includes('DONE: partial');
    if (!hasUse && !hasRes && !hasUsage && !hasDone && first !== null) return;
    const o = tryJson(line); if (!o || !o.message) return;
    const c = o.message.content;
    if (first === null && o.type === 'user') first = textOf(c);
    if (o.type === 'assistant') {
      if (hasDone && Array.isArray(c)) for (const b of c) if (b && b.type === 'text') { const p = handoffPathOf(b.text); if (p) handoffPath = p; }
      const u = o.message.usage;
      if (results && u && typeof u === 'object') {
        const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0); const out = u.output_tokens || 0;
        if (o.message.id == null || o.message.id !== lastId) { settle(lastCtx == null ? null : ctx - lastCtx - lastOut); lastId = o.message.id; lastCtx = ctx; lastOut = out; }
        else lastOut = Math.max(lastOut, out);
      }
    }
    if (!Array.isArray(c)) return;
    for (const b of c) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_use' && b.name) {
        const inp = b.input || {}; let files = []; let symbol = false;
        if (b.name === 'Read' || b.name === 'Edit' || b.name === 'MultiEdit' || b.name === 'Write') files = [inp.file_path];
        else if (b.name === 'Grep') files = [inp.path];
        else if (SHELL_TOOLS.has(b.name)) { files = shellReadFiles(inp.command); symbol = isSymbolRead(inp.command); }
        else continue;
        uses.push({ id: b.id, name: b.name, files: files.filter(Boolean).map(normPath), whole: b.name === 'Read' && inp.offset == null && inp.limit == null, symbol });
      } else if (b.type === 'tool_result' && results && b.tool_use_id) {
        const r = { chars: textOf(b.content).length, tokens: null }; res.set(b.tool_use_id, r); pending.push(r);
      }
    }
  });
  settle(null);
  return { uses, results: res, first: first || '', handoffPath };
}

const touched = (tr) => { const s = new Set(); for (const u of tr.uses) for (const f of u.files) s.add(f); return s; };

/** What the successor spent on files the predecessor had already viewed or changed -> { tokens, measured, fallback, mChars, mTokens }. */
export function reviewedTokens(pred, succ) {
  const seen = touched(pred); let tokens = 0; let measured = 0; let fallback = 0; let mChars = 0; let mTokens = 0;
  for (const u of succ.uses) {
    if (u.name === 'Write') continue;
    if (!u.files.some((f) => seen.has(f))) continue;
    const r = succ.results.get(u.id); if (!r) continue;
    if (r.tokens != null) { tokens += r.tokens; measured++; mChars += r.chars; mTokens += r.tokens; } else { tokens += r.chars / FALLBACK_CHARS_PER_TOKEN; fallback++; }
  }
  return { tokens, measured, fallback, mChars, mTokens };
}
/** Figure B counts of one agent. A whole read counts only when its result is over WHOLE_READ_MIN_CHARS characters. */
export function symbolCounts(tr) {
  let symbol = 0; let wholeEdit = 0; const pending = new Set();
  for (const u of tr.uses) {
    if (u.symbol) symbol++;
    if (u.name === 'Read') {
      const big = ((tr.results.get(u.id) || {}).chars || 0) > WHOLE_READ_MIN_CHARS;
      for (const f of u.files) { if (u.whole && big && CODE_EXT.has(extOf(f))) pending.add(f); else pending.delete(f); }
    } else if (u.name === 'Edit' || u.name === 'MultiEdit') { for (const f of u.files) if (pending.delete(f)) wholeEdit++; }
  }
  return { symbol, wholeEdit };
}

// ---------- finding files ----------
export function indexSessions(projects) {
  const map = new Map(); // session id -> [session dirs]
  let dirs = []; try { dirs = readdirSync(projects, { withFileTypes: true }); } catch { return map; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let subs = []; try { subs = readdirSync(join(projects, d.name), { withFileTypes: true }); } catch { continue; }
    for (const s of subs) if (s.isDirectory()) { const a = map.get(s.name) || []; a.push(join(projects, d.name, s.name)); map.set(s.name, a); }
  }
  return map;
}
const agentFile = (sessions, session, agentId) => {
  for (const d of sessions.get(session) || []) { const f = join(d, 'subagents', `agent-${agentId}.jsonl`); if (existsSync(f)) return f; }
  return null;
};
const norm = (s) => String(s || '').replace(/\\/g, '/').toLowerCase();
/** The spellings of a cited handoff path to look for in a lower-cased brief (slashes collapsed): c:/dir/f.md and /c/dir/f.md. A bare name never counts. */
function citeForms(p) {
  const n = String(p || '').trim() && normPath(p).replace(/\/+/g, '/'); if (!n || !n.includes('/')) return [];
  const m = /^([a-z]):\/(.+)$/.exec(n); return m ? [n, `/${m[1]}/${m[2]}`] : [n];
}

async function jsonlRows(file, since, until, deadline, keep = () => true) {
  const rows = []; if (!existsSync(file)) return rows; let bad = 0;
  await eachLine(file, (line) => {
    if (Date.now() > deadline) return false;
    const o = tryJson(line); if (!o) { bad++; return; }
    const t = Date.parse(o.at); if (!(t >= since && t < until)) return;
    if (keep(o)) rows.push(o);
  });
  rows.bad = bad; return rows;
}

// ---------- the measurement ----------
/** Measure both figures for [from, to). -> the figures object; `partial` is true when the time limit stopped the run. */
export async function measure({ telemetry, projects, from, to, limitMs = DEFAULT_LIMIT_MS, now = Date.now() }) {
  const deadline = Date.now() + limitMs; let partial = false;
  const sessions = indexSessions(projects);
  const handoffs = await jsonlRows(join(telemetry, 'handoff-file.jsonl'), from, to, deadline, (o) => o.path && o.agent_id && o.session_id && o.found !== false);
  const byAgent = new Map(); for (const r of handoffs) byAgent.set(r.agent_id, r); // a repeated stop keeps the latest row
  const firstLineCache = new Map(); const used = new Set();
  const reviewed = []; let unmatched = 0; let noTranscript = 0;
  const rule = { record: 0, cited: 0, citedOnly: 0, both: 0, citedExtra: 0 }; const tok = { measuredResults: 0, fallbackResults: 0, mChars: 0, mTokens: 0 };
  const cachedFirst = (f) => { let t = firstLineCache.get(f); if (t === undefined) { t = norm(readFirstLine(f)).replace(/\/+/g, '/'); firstLineCache.set(f, t); } return t; };
  /** Rule 1: the successor's brief names the auto record file (`want`). Rule 2: it cites the path in the predecessor's own "DONE: partial, handoff at" line. */
  const findSuccessor = (session, agentId, want, cites) => {
    let byRecord = null; let byCited = null;
    for (const d of sessions.get(session) || []) {
      const dir = join(d, 'subagents'); let names = []; try { names = readdirSync(dir); } catch { continue; }
      for (const n of names) {
        if (!/^agent-.+\.jsonl$/.test(n) || n === `agent-${agentId}.jsonl`) continue;
        const f = join(dir, n); if (used.has(f)) continue; const t = cachedFirst(f);
        const cited = cites.some((c) => t.includes(c));
        if (!byRecord && want && t.includes(want)) byRecord = { f, cited, viaRecord: true }; else if (!byCited && cited) byCited = { f, cited: true, viaRecord: false };
      }
    }
    return byRecord || byCited;
  };
  const scoreSuccessor = async (pred, hit, extra) => {
    try {
      const succ = await readTranscript(hit.f, { results: true });
      const rv = reviewedTokens(pred, succ); used.add(hit.f); reviewed.push(rv.tokens);
      tok.measuredResults += rv.measured; tok.fallbackResults += rv.fallback; tok.mChars += rv.mChars; tok.mTokens += rv.mTokens;
      if (hit.viaRecord) { rule.record++; if (hit.cited) { rule.cited++; rule.both++; } } else { rule.cited++; if (extra) rule.citedExtra++; else rule.citedOnly++; }
    } catch { unmatched++; }
  };
  for (const r of byAgent.values()) {
    if (Date.now() > deadline) { partial = true; break; }
    const predFile = agentFile(sessions, r.session_id, r.agent_id);
    if (!predFile) { noTranscript++; continue; }
    let pred; try { pred = await readTranscript(predFile, { results: false }); } catch { unmatched++; continue; }
    const hit = findSuccessor(r.session_id, r.agent_id, norm(basename(String(r.path).replace(/\\/g, '/'))), citeForms(pred.handoffPath));
    if (!hit) { unmatched++; continue; }
    await scoreSuccessor(pred, hit, false);
  }
  const starts = await jsonlRows(join(telemetry, 'subagent-starts.jsonl'), from, to, deadline, (o) => o.agent_id && o.session_id);
  if (Date.now() > deadline) partial = true;
  starts.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  let workers = 0; let symbol = 0; let wholeEdit = 0; const seenAgents = new Set(); const extraPreds = [];
  for (const s of starts) {
    if (seenAgents.has(s.agent_id)) continue; seenAgents.add(s.agent_id);
    if (Date.now() > deadline) { partial = true; break; }
    const f = agentFile(sessions, s.session_id, s.agent_id); if (!f) continue;
    try {
      const tr = await readTranscript(f, { results: true }); const c = symbolCounts(tr); workers++; symbol += c.symbol; wholeEdit += c.wholeEdit;
      // a worker that ended "DONE: partial, handoff at <path>" with no auto record row: its successor can still be found by the cited path
      if (tr.handoffPath && !byAgent.has(s.agent_id)) extraPreds.push({ session: s.session_id, agent: s.agent_id, pred: { uses: tr.uses }, cites: citeForms(tr.handoffPath) });
    } catch { /* unreadable transcript: not counted */ }
  }
  for (const e of extraPreds) {
    if (Date.now() > deadline) { partial = true; break; }
    const hit = findSuccessor(e.session, e.agent, '', e.cites);
    if (hit) await scoreSuccessor(e.pred, hit, true);
  }
  const per100 = (n) => workers ? round1((n * 100) / workers) : 0;
  return {
    from: new Date(from).toISOString(), to: new Date(to).toISOString(), measuredAt: new Date(now).toISOString(), partial,
    A: {
      tokenMethod: { measuredResults: tok.measuredResults, fallbackResults: tok.fallbackResults, fallbackCharsPerToken: FALLBACK_CHARS_PER_TOKEN, measuredCharsPerToken: tok.mTokens ? round1(tok.mChars / tok.mTokens) : null },
      matched: rule,
      n: reviewed.length, meanTokens: round1(reviewed.length ? reviewed.reduce((a, b) => a + b, 0) / reviewed.length : 0), medianTokens: round1(median(reviewed)), handoffRows: byAgent.size, noTranscript, noSuccessor: unmatched, badLines: handoffs.bad || 0,
    },
    B: { startsInWindow: seenAgents.size, workers, symbolReads: symbol, symbolReadsPer100: per100(symbol), wholeReadThenEdit: wholeEdit, wholeReadThenEditPer100: per100(wholeEdit) },
  };
}

// ---------- verdict ----------
/** A baseline counts with at least MIN_SUCCESSORS successors, also when the time limit stopped the run (the figures are then partial); otherwise it is "no baseline yet". */
export const baselineQualified = (b) => !!b && !!b.A && b.A.n >= MIN_SUCCESSORS && b.A.meanTokens > 0;
export function verdictOf(baseline, check) {
  const out = { at: check.measuredAt, status: 'no-verdict', A: null, B: null, follows: [] };
  const partialNote = check.partial || baseline?.partial ? ' The time limit stopped a run, so a figure is partial.' : '';
  if (check.partial && !(check.A && check.A.n >= MIN_SUCCESSORS)) { out.reason = 'The time limit stopped the run, so the figures are partial. Check again a week later.'; return out; }
  if (!baselineQualified(baseline)) { out.reason = `No baseline yet: the week before the trial had ${baseline && baseline.A ? baseline.A.n : 0} successors${baseline && baseline.partial ? ' (partial run)' : ''}, and ${MIN_SUCCESSORS} are needed. No verdict: check again a week later.`; return out; }
  if (check.A.n < MIN_SUCCESSORS) { out.reason = `Only ${check.A.n} successors in the window, fewer than ${MIN_SUCCESSORS}. No verdict: check again a week later.`; return out; }
  const change = (check.A.meanTokens - baseline.A.meanTokens) / baseline.A.meanTokens;
  const aPass = change <= -PASS_DROP; const bPass = check.B.symbolReads > 0;
  out.A = { pass: aPass, baselineMean: baseline.A.meanTokens, checkMean: check.A.meanTokens, change: Math.round(change * 1000) / 1000, needed: -PASS_DROP };
  out.B = { pass: bPass, symbolReads: check.B.symbolReads };
  out.status = aPass && bPass ? 'pass' : 'fail';
  out.follows.push(aPass ? 'A passed: keep the trial option subagent_handoff_trial and the record change.' : 'A failed: switch the trial option subagent_handoff_trial off and take the record change out.');
  out.follows.push(bPass ? 'B passed: keep the outline text in the injected line.' : 'B failed: take the outline text out of the injected line.');
  out.reason = `Mean re-viewed tokens per successor went from ${baseline.A.meanTokens} to ${check.A.meanTokens} (${(change * 100).toFixed(1)}%); symbol reads ${check.B.symbolReads}.${partialNote}`;
  return out;
}

// ---------- state file ----------
export function readTrial(stateRoot) { try { return JSON.parse(readFileSync(trialFile(stateRoot), 'utf8')); } catch { return null; } }
function writeTrial(stateRoot, data) {
  const f = trialFile(stateRoot); mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n'); renameSync(tmp, f);
}
/** Is a check due? Baseline exists, 7 days passed, no final verdict, and no check in the last 6 days. */
export function checkDue(trial, now = Date.now()) {
  if (!trial || !trial.baseline) return false;
  if (now - Date.parse(trial.baseline.measuredAt) < 7 * DAY_MS) return false;
  if (trial.verdict && trial.verdict.status !== 'no-verdict') return false;
  if (trial.check && now - Date.parse(trial.check.measuredAt) < 6 * DAY_MS) return false;
  return true;
}

const MAX_CHECKS = 3; // a trial that still has no verdict after this many checks ends as "inconclusive"
export async function runBaseline(o) {
  const now = o.now ?? Date.now(); const existing = readTrial(o.state);
  if (existing && existing.baseline && !o.force) return { ok: false, message: 'A baseline already exists; use --force to replace it.', trial: existing };
  const baseline = await measure({ ...o, from: now - 7 * DAY_MS, to: now + 1, now });
  const trial = { schema: 1, baseline, baselineStatus: baselineQualified(baseline) ? 'ready' : 'no baseline yet', check: null, verdict: null };
  writeTrial(o.state, trial); return { ok: true, trial };
}
export async function runCheck(o) {
  const now = o.now ?? Date.now(); const trial = readTrial(o.state);
  if (!trial || !trial.baseline) return { ok: false, message: 'No baseline yet: run baseline first.' };
  const start = Date.parse(trial.baseline.measuredAt);
  if (now - start < 7 * DAY_MS) return { ok: false, message: 'Fewer than 7 days since the baseline.', trial };
  if (!baselineQualified(trial.baseline)) { // keep trying: measure the same week again until it qualifies
    const b = trial.baseline; const again = await measure({ ...o, from: Date.parse(b.from), to: Date.parse(b.to), now: start });
    trial.baseline = { ...again, measuredAt: b.measuredAt }; trial.baselineStatus = baselineQualified(trial.baseline) ? 'ready' : 'no baseline yet';
  }
  const check = await measure({ ...o, from: start, to: Math.min(now, start + 7 * DAY_MS * (trial.check ? 2 : 1)) + 1, now });
  trial.check = check; trial.verdict = verdictOf(trial.baseline, check);
  trial.checks = (trial.checks || 0) + 1;
  if (trial.verdict.status === 'no-verdict' && trial.checks >= MAX_CHECKS) { // stop re-measuring the same data for ever
    trial.verdict.status = 'inconclusive'; trial.verdict.reason += ` Inconclusive after ${trial.checks} checks: the trial stops here.`;
  }
  writeTrial(o.state, trial); return { ok: true, trial };
}

/** The weekly hook-in: start `check` when it is due. Fails soft; never throws. */
export function runTrialCheck({ now = Date.now(), state = null, spawnFn = spawnSync } = {}) {
  try {
    const root = state || stateDir(); if (!checkDue(readTrial(root), now)) return false;
    spawnFn(process.execPath, [fileURLToPath(import.meta.url), 'check', '--state', root], { stdio: 'ignore', windowsHide: true, timeout: 5 * 60 * 1000 });
    return true;
  } catch { return false; }
}

// ---------- command line ----------
export function parseArgs(argv) {
  const o = { cmd: null, json: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true; else if (a === '--force') o.force = true;
    else if (['--state', '--telemetry', '--projects', '--limit-ms', '--now'].includes(a)) o[a.slice(2).replace(/-(.)/g, (_m, c) => c.toUpperCase())] = argv[++i];
    else if (!a.startsWith('--') && !o.cmd) o.cmd = a;
  }
  return o;
}
function summary(t) {
  const f = (x, l) => `${l}: ${x.from.slice(0, 10)} to ${x.to.slice(0, 10)}${x.partial ? ' (partial)' : ''}\n  A re-viewed tokens per successor: n ${x.A.n} (by record name ${x.A.matched.record}, by cited handoff path ${x.A.matched.cited}), mean ${x.A.meanTokens}, median ${x.A.medianTokens}\n  B per 100 workers (${x.B.workers} read): symbol reads ${x.B.symbolReadsPer100}, whole-file read then edit ${x.B.wholeReadThenEditPer100}`;
  const lines = [f(t.baseline, 'baseline')]; if (!baselineQualified(t.baseline)) lines.push(`  no baseline yet: ${t.baseline.A.n} successors, ${MIN_SUCCESSORS} needed`); if (t.check) lines.push(f(t.check, 'check'));
  if (t.verdict) lines.push(`verdict: ${t.verdict.status}. ${t.verdict.reason}`, ...t.verdict.follows);
  return lines.join('\n');
}
export async function main(argv) {
  const a = parseArgs(argv);
  if (a.cmd !== 'baseline' && a.cmd !== 'check') { process.stderr.write('usage: handoff-trial.mjs baseline|check [--state <dir>] [--telemetry <dir>] [--projects <dir>] [--json] [--limit-ms <n>]\n'); return 2; }
  const o = {
    state: a.state || stateDir(), telemetry: a.telemetry || telemetryDir(), projects: a.projects || join(claudeDir(), 'projects'),
    limitMs: a.limitMs ? Number(a.limitMs) : DEFAULT_LIMIT_MS, now: a.now ? Date.parse(a.now) : undefined, force: a.force,
  };
  const r = a.cmd === 'baseline' ? await runBaseline(o) : await runCheck(o);
  if (a.json) process.stdout.write(JSON.stringify(r.trial ? { ok: r.ok, message: r.message, ...r.trial } : r, null, 2) + '\n');
  else process.stdout.write((r.message ? `${r.message}\n` : '') + (r.trial ? summary(r.trial) + '\n' : ''));
  return r.ok ? 0 : 1;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { process.stderr.write(`handoff-trial: ${e.message}\n`); process.exit(1); });
