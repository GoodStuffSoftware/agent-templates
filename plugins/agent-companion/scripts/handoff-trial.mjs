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
// (...-<agent id 8 chars>-auto-handoff.md). The successor is a subagent of the same session whose first user message (its brief) holds that
// file name. For each successor, the size of the tool results of Read, Grep, Edit, MultiEdit and shell reads (cat, head, tail, sed, Get-Content)
// on files the predecessor had already read, grepped, edited or written, in characters, divided by CHARS_PER_TOKEN. A Grep counts only when its
// path is that file itself; a shell command counts its whole result when any file it reads qualifies. Report n, mean and median.
// FIGURE B, symbol reads, per 100 workers whose transcript was read:
//   (1) calls of the code index `outline ... --symbol` in Bash or PowerShell commands;
//   (2) APPROXIMATION of "read a whole file to change one function": a Read of a code file with no offset and no limit, then an Edit or
//       MultiEdit of that file in the same agent with no other Read of it in between (one count per such pair).
// VERDICT: A passes at 20% or more fewer mean re-viewed tokens per successor than the baseline; B passes when symbol reads are above zero.
// A failing: switch the trial option subagent_handoff_trial off and take the record change out. B failing: take the outline text out of the
// injected line. Fewer than MIN_SUCCESSORS successors in the week: no verdict, check again a week later (the window then runs from the
// baseline to now).
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, openSync, readSync, closeSync, renameSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir, telemetryDir, claudeDir } from '../hooks/lib/context.mjs';

export const CHARS_PER_TOKEN = 2.4;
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
/** -> { uses: [{ id, name, files: [normalised], whole, symbol }], results: Map id -> chars, first: text of the first user message }. */
export async function readTranscript(file, { results = true } = {}) {
  const uses = []; const res = new Map(); let first = null;
  await eachLine(file, (line) => {
    const hasUse = line.includes('"tool_use"'); const hasRes = results && line.includes('"tool_result"');
    if (!hasUse && !hasRes && first !== null) return;
    const o = tryJson(line); if (!o || !o.message) return;
    const c = o.message.content;
    if (first === null && o.type === 'user') first = textOf(c);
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
        res.set(b.tool_use_id, textOf(b.content).length);
      }
    }
  });
  return { uses, results: res, first: first || '' };
}

const touched = (tr) => { const s = new Set(); for (const u of tr.uses) for (const f of u.files) s.add(f); return s; };

/** Characters the successor spent on files the predecessor had already viewed or changed. */
export function reviewedChars(pred, succ) {
  const seen = touched(pred); let chars = 0;
  for (const u of succ.uses) {
    if (u.name === 'Write') continue;
    if (u.files.some((f) => seen.has(f))) chars += succ.results.get(u.id) || 0;
  }
  return chars;
}
/** Figure B counts of one agent. */
export function symbolCounts(tr) {
  let symbol = 0; let wholeEdit = 0; const pending = new Set();
  for (const u of tr.uses) {
    if (u.symbol) symbol++;
    if (u.name === 'Read') { for (const f of u.files) { if (u.whole && CODE_EXT.has(extOf(f))) pending.add(f); else pending.delete(f); } }
    else if (u.name === 'Edit' || u.name === 'MultiEdit') { for (const f of u.files) if (pending.delete(f)) wholeEdit++; }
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
  const firstLineCache = new Map();
  const reviewed = []; let unmatched = 0; let noTranscript = 0;
  for (const r of byAgent.values()) {
    if (Date.now() > deadline) { partial = true; break; }
    const want = norm(basename(String(r.path).replace(/\\/g, '/')));
    const predFile = agentFile(sessions, r.session_id, r.agent_id);
    if (!predFile) { noTranscript++; continue; }
    let succFile = null;
    for (const d of sessions.get(r.session_id) || []) {
      const dir = join(d, 'subagents'); let names = []; try { names = readdirSync(dir); } catch { continue; }
      for (const n of names) {
        if (!/^agent-.+\.jsonl$/.test(n) || n === `agent-${r.agent_id}.jsonl`) continue;
        const f = join(dir, n); let t = firstLineCache.get(f);
        if (t === undefined) { t = norm(readFirstLine(f)); firstLineCache.set(f, t); }
        if (t.includes(want)) { succFile = f; break; }
      }
      if (succFile) break;
    }
    if (!succFile) { unmatched++; continue; }
    try {
      const pred = await readTranscript(predFile, { results: false });
      const succ = await readTranscript(succFile, { results: true });
      reviewed.push(reviewedChars(pred, succ) / CHARS_PER_TOKEN);
    } catch { unmatched++; }
  }
  const starts = await jsonlRows(join(telemetry, 'subagent-starts.jsonl'), from, to, deadline, (o) => o.agent_id && o.session_id);
  if (Date.now() > deadline) partial = true;
  starts.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  let workers = 0; let symbol = 0; let wholeEdit = 0; const seenAgents = new Set();
  for (const s of starts) {
    if (seenAgents.has(s.agent_id)) continue; seenAgents.add(s.agent_id);
    if (Date.now() > deadline) { partial = true; break; }
    const f = agentFile(sessions, s.session_id, s.agent_id); if (!f) continue;
    try { const c = symbolCounts(await readTranscript(f, { results: false })); workers++; symbol += c.symbol; wholeEdit += c.wholeEdit; } catch { /* unreadable transcript: not counted */ }
  }
  const per100 = (n) => workers ? round1((n * 100) / workers) : 0;
  return {
    from: new Date(from).toISOString(), to: new Date(to).toISOString(), measuredAt: new Date(now).toISOString(), charsPerToken: CHARS_PER_TOKEN, partial,
    A: { n: reviewed.length, meanTokens: round1(reviewed.length ? reviewed.reduce((a, b) => a + b, 0) / reviewed.length : 0), medianTokens: round1(median(reviewed)), handoffRows: byAgent.size, noTranscript, noSuccessor: unmatched, badLines: handoffs.bad || 0 },
    B: { startsInWindow: seenAgents.size, workers, symbolReads: symbol, symbolReadsPer100: per100(symbol), wholeReadThenEdit: wholeEdit, wholeReadThenEditPer100: per100(wholeEdit) },
  };
}

// ---------- verdict ----------
export function verdictOf(baseline, check) {
  const out = { at: check.measuredAt, status: 'no-verdict', A: null, B: null, follows: [] };
  if (check.partial) { out.reason = 'The time limit stopped the run, so the figures are partial. Check again a week later.'; return out; }
  if (check.A.n < MIN_SUCCESSORS) { out.reason = `Only ${check.A.n} successors in the window, fewer than ${MIN_SUCCESSORS}. No verdict: check again a week later.`; return out; }
  if (!baseline || !(baseline.A.meanTokens > 0)) { out.reason = 'The baseline has no successors to compare with. No verdict.'; return out; }
  const change = (check.A.meanTokens - baseline.A.meanTokens) / baseline.A.meanTokens;
  const aPass = change <= -PASS_DROP; const bPass = check.B.symbolReads > 0;
  out.A = { pass: aPass, baselineMean: baseline.A.meanTokens, checkMean: check.A.meanTokens, change: Math.round(change * 1000) / 1000, needed: -PASS_DROP };
  out.B = { pass: bPass, symbolReads: check.B.symbolReads };
  out.status = aPass && bPass ? 'pass' : 'fail';
  out.follows.push(aPass ? 'A passed: keep the trial option subagent_handoff_trial and the record change.' : 'A failed: switch the trial option subagent_handoff_trial off and take the record change out.');
  out.follows.push(bPass ? 'B passed: keep the outline text in the injected line.' : 'B failed: take the outline text out of the injected line.');
  out.reason = `Mean re-viewed tokens per successor went from ${baseline.A.meanTokens} to ${check.A.meanTokens} (${(change * 100).toFixed(1)}%); symbol reads ${check.B.symbolReads}.`;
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

export async function runBaseline(o) {
  const now = o.now ?? Date.now(); const existing = readTrial(o.state);
  if (existing && existing.baseline && !o.force) return { ok: false, message: 'A baseline already exists; use --force to replace it.', trial: existing };
  const baseline = await measure({ ...o, from: now - 7 * DAY_MS, to: now + 1, now });
  const trial = { schema: 1, baseline, check: null, verdict: null };
  writeTrial(o.state, trial); return { ok: true, trial };
}
export async function runCheck(o) {
  const now = o.now ?? Date.now(); const trial = readTrial(o.state);
  if (!trial || !trial.baseline) return { ok: false, message: 'No baseline yet: run baseline first.' };
  const start = Date.parse(trial.baseline.measuredAt);
  if (now - start < 7 * DAY_MS) return { ok: false, message: 'Fewer than 7 days since the baseline.', trial };
  const check = await measure({ ...o, from: start, to: Math.min(now, start + 7 * DAY_MS * (trial.check ? 2 : 1)) + 1, now });
  trial.check = check; trial.verdict = verdictOf(trial.baseline, check);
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
  const f = (x, l) => `${l}: ${x.from.slice(0, 10)} to ${x.to.slice(0, 10)}${x.partial ? ' (partial)' : ''}\n  A re-viewed tokens per successor: n ${x.A.n}, mean ${x.A.meanTokens}, median ${x.A.medianTokens}\n  B per 100 workers (${x.B.workers} read): symbol reads ${x.B.symbolReadsPer100}, whole-file read then edit ${x.B.wholeReadThenEditPer100}`;
  const lines = [f(t.baseline, 'baseline')]; if (t.check) lines.push(f(t.check, 'check'));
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
