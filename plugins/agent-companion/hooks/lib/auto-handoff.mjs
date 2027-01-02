// Auto handoff record (0.31.67): the plugin writes the worker's handoff record itself, from data, so a worker that reaches its hand-off
// threshold no longer spends its last context writing one, and a worker hard-stopped at 150K (or one that never wrote anything) still
// leaves a record. Open-source agents do the same (OpenHands condenser, Codex compaction, Aider, Letta: the harness writes the record;
// only Roo leaves it to the agent); see tasks/usage-why-2026-10-06/oss-handoff-compare-detail.md, change 1.
//
// Written by hooks/subagent-context.mjs, once per agent, when the context first crosses the worker's hand-off threshold (and refreshed
// once at the first hard-stop deny; the worker's own lines under "Next steps (worker adds)" are kept on a refresh).
//
// Where: the directory the brief names for OUTPUTS (the directory of the first `*-handoff.md` / `*-detail.md` path it says to write, else of
// the first `.claude/tasks` path it says to write; a path it only names as reading material never counts, nor a bare `tasks` folder, which may be
// a source tree), else <state>/auto-handoff. A folder the brief forbids writing under is skipped, and when the record would still sit under one the
// worker is not asked to write it (recordBanned). File: <task or agent type>-<agent id, 8 chars>-auto-handoff.md.
// The hook cannot know the agent's spawn name, so the stem is the one the brief itself names for its handoff file (`<stem>-handoff.md`),
// else the bare agent type. The file name contains "handoff", so a hard-stopped worker may still Write or Edit it.
//
// Contents (all from data, never model text): the brief verbatim; git state of the worker's cwd (branch, HEAD, pushed or not, commits
// ahead of origin/main, diff --stat, uncommitted files); files edited or written (Edit, Write, MultiEdit, NotebookEdit) or, with the subagent_handoff_trial option (default on),
// the "Files read and changed" section: per file the line ranges viewed (Read, sed, head, tail, cat) and changed (Edit results,
// Write, patches), filled by the same single transcript pass; test and CI
// commands with their last result and a 3-line tail; the last assistant text messages; an empty "Next steps (worker adds)" section.
// Capped at AUTO_HANDOFF_MAX_BYTES. Secrets: every line passes redact() (token shapes, secret-named assignments, credentials in URLs).
//
// Safety: never throws (every public function returns null or a plain value on error); git calls have short timeouts and
// windowsHide, and the whole build stops starting git calls past DEADLINE_MS (the hook timeout is 5 s); the transcript is streamed in
// chunks once per write (twice per agent at most), never kept whole in memory.

import { openSync, readSync, closeSync, fstatSync, statSync, mkdirSync, writeFileSync, readFileSync, existsSync, renameSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, isAbsolute, basename } from 'node:path';
import { homedir } from 'node:os';
import { stateDir, claudeDir, opt } from './context.mjs';
import { INPUT_CUE, INPUT_AFTER, NOT, NOT_AFTER, WRITE_CUES, ONLY_OUTPUT, underOutputHeading, ORDER, joinedOrderOk } from './handoff-append.mjs';
import { safe } from './runaway.mjs';
import { redact } from './redact.mjs';

export const AUTO_HANDOFF_MAX_BYTES = 12 * 1024;
export const NEXT_STEPS_HEADING = '## Next steps (worker adds)';
const DEADLINE_MS = 2000;       // no new git call starts after this much time in the build (hook timeout 5 s: node start, scan, one git call and the write still fit)
const GIT_TIMEOUT_MS = 1000;    // one git call
const SCAN_MAX_BYTES = 48 * 1024 * 1024; // the newest part of a transcript that is looked at
const CHUNK = 1024 * 1024;
const BRIEF_MAX = 4000;
const BRIEF_PRE_CLIP = 8000;    // the brief is clipped to this BEFORE redaction, so redaction cost is bounded
const MSG_PRE_CLIP = 2000;      // so is each assistant message
const MSG_MAX = 420;
const MSG_COUNT = 5;
const TESTS_MAX = 6;
const FILES_MAX = 40;

// --- Redaction: hooks/lib/redact.mjs (shared with the dispatcher's in-flight marker) ---------------------
export { redact };

const clip = (s, n) => { s = String(s ?? ''); return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 12))}... [clipped]`; };
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// --- Where the record goes -----------------------------------------------------------------------------
const PATH_RE = /(?:[A-Za-z]:[\\/]|~[\\/]|\/(?:home|Users|tmp|var|mnt|opt|root|usr)\/)[^\s"'`<>|*?()[\]{},;]+/g;
const trimPath = (p) => p.replace(/[.:;!)]+$/, '').replace(/^~(?=[\\/])/, homedir());

// A `tasks` folder counts as an output folder only inside a `.claude` folder (`~/.claude/tasks/...`, `<repo>/.claude/tasks/...`): a source
// tree can have a `tasks` folder too, and the record (brief and git state) must never be written into one.
const CLAUDE_TASKS_RE = /[\\/]\.claude[\\/]tasks[\\/]/i;

// Words right before a path that say the worker writes there, on top of the ones the deliverable rules use (handoff-append.mjs).
const OUTPUT_CUES = [
  ...WRITE_CUES,
  ...ONLY_OUTPUT,
  /\b(?:write|writes|save|saves|put|puts|append|store|place|keep|leave)\b(?:\s+[\w<>'-]+){0,3}?\s+(?:hand-?off|detail|details|notes|report|findings|outputs?|review|plan|results?|files?|record|everything|it|them)(?:\s+file)?\s+(?:to|in|into|at|under|as)\s*:?$/i,
  /\b(?:write|save|put|append)\s+(?:to|into|under|in)$/i,
  /\b(?:go|goes|belong|belongs)\s+(?:to|in|into|under)$/i, // "files go in <folder>"
  /\b(?:detail|hand-?off|output|deliverable|scratch|scratchpad)(?:\s+(?:file|path|folder|dir|directory))?(?:\s*\([^)\n]{0,40}\))?\s*(?::|=|\bis)\**$/i, // a label: "Detail file:", "Hand-off:"
  /\b(?:details|outputs|report|deliverables|findings|notes|task|work)\s+(?:file|path|folder|dir|directory)(?:\s*\([^)\n]{0,40}\))?\s*(?::|=|\bis)\**$/i, // these words alone often head reading material: "Task:", "Notes:"
];
const SOMEONE_ELSE = /\b(?:another|other|sibling|last|first|previous|failed|earlier|prior)\s+(?:worker|agent|task|job|leg|session)\b|\b(?:its|their|his|her)\b|\b(?:worker|agent|task|job|leg|session|reviewer|lead|run)['’]s\b/i; // "another worker writes its notes to <path>"

// A cue with a verb counts only as an order to this worker (imperative or "you"): "the audit put its results in <path>" describes. A label
// that reads "... is" counts only with "your": "the failed worker's hand-off is <path>" does not.
const CUE_VERB = /\b(?:write|writes|save|saves|put|puts|append|store|place|keep|leave|create|produce|revise|rewrite)\b/i;
const ORDERED_VERB = new RegExp(`${ORDER}(?:(?:now|always|[a-z]+ly)\\s+)?(?:write|save|put|append|store|place|keep|leave|create|produce|revise|rewrite)\\b`, 'gi');
const IS_LABEL = /(?:\bis|\bwill be)\s*\**\s*(?:the\s+)?(?:(?:plan|detail|review)\s+)?(?:file)?$/i;
function cueCounts(re, before) {
  const hit = re.exec(before);
  if (!hit) return false;
  if (ONLY_OUTPUT.includes(re)) return true;
  if (IS_LABEL.test(hit[0])) return /\byour\b/i.test(before);
  if (!CUE_VERB.test(hit[0])) return true;
  return [...before.matchAll(ORDERED_VERB)].some((m) => joinedOrderOk(before, m[0]));
}


// Is the path at `at` named as a place the worker writes? An input word or a negation in its sentence says no.
function outputMention(text, at, length) {
  const line = text.slice(text.lastIndexOf('\n', at - 1) + 1, at);
  const before = line.split(/[.!?;]\s+/).pop().replace(/[\s"'`(<[]+$/, '');
  const after = text.slice(at + length, at + length + 90);
  if (INPUT_CUE.test(before) || SOMEONE_ELSE.test(before) || NOT.test(before) || NOT_AFTER.test(after.slice(0, 60)) || INPUT_AFTER.test(after)) return false;
  return OUTPUT_CUES.some((re) => cueCounts(re, before)) || underOutputHeading(text, at);
}

// --- Where the brief forbids writing ------------------------------------------------------------------
const PATHISH = /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|[A-Za-z]:(?=[\\/])|(?<![\w.~}%\\/-])(?:\/|\.claude\b))[^\s"'`<>|()[\]{},;]*/gi;
const VERB = '(?:writ|sav|append|edit|modif|creat|chang|touch|put)\\w*';
const VERBS = `${VERB}(?:\\s*(?:,\\s*(?:or\\s+|and\\s+)?|\\bor\\b\\s*|\\band\\b\\s*)${VERB})*`; // "write", "write, edit or create"
// The negation must stand right before the verb, so "do not forget to write to <path>" is no ban.
const BAN_BEFORE = [
  new RegExp(`(?:\\b(?:never|not|cannot)|n't)(?:\\s+(?:allowed|permitted)\\s+to|\\s+to)?(?:\\s+(?:ever|directly|also))?\\s+${VERBS}\\b[^,]{0,60}$`, 'i'), // "do not write under"
  new RegExp(`\\b${VERB}\\s+nothing\\b[^,]{0,40}$`, 'i'), // "write nothing under"
  /\b(?:nothing|no\s+(?:files?|writes?|edits?|changes?))\s+(?:(?:is|may\s+be|must\s+be)\s+)?(?:written\s+)?(?:under|in|into|to|inside)\b[^,]{0,30}$/i,
];
const BAN_AFTER = /^[\s*\\/]*(?:(?:folder|directory|tree)\s+)?(?:is\s+(?:read[- ]only|off[- ]limits)|(?:must|may|should)\s+not\s+be\s+(?:written|changed|touched|edited))/i;
const BUT_NOT_THERE = /\b(?:outside|except|other\s+than|besides|but|instead)\b/i; // "write nothing outside <folder>", "not to chat but to <folder>": that folder is allowed

const norm = (p) => { const s = String(p).replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? s.toLowerCase() : s; };

// Is `file` under a folder the brief says not to write in?
export function writeBanned(brief, file) {
  try {
    const target = `${norm(file)}/`;
    const claudeHome = /^\.claude$|^(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)[\\/]\.claude$/i;
    for (const sentence of String(brief || '').slice(0, 200000).split(/\n|(?<=[.!?;])\s/)) {
      let seen = ''; // the sentence so far, with each earlier path as "P"
      let last = 0;
      for (const m of sentence.matchAll(PATHISH)) {
        const raw = m[0].replace(/[.:!?*\\/]+$/, '');
        seen += sentence.slice(last, m.index);
        last = m.index + m[0].length;
        const before = seen.replace(/(?:\bP\s*(?:,|\bor\b|\band\b|\bnor\b)\s*)+$/i, '').replace(/[\s"'`(<[*]+$/, ' ');
        seen += 'P';
        if (!raw) continue;
        // "outside", "but" and the like excuse the folder only between the ban verb and the path: an earlier "but" does not.
        const ban = BAN_BEFORE.map((re) => re.exec(before)).find(Boolean);
        if (ban ? BUT_NOT_THERE.test(ban[0]) : !BAN_AFTER.test(sentence.slice(last)) || BUT_NOT_THERE.test(before.slice(-30))) continue;
        const full = raw.replace(/^(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)(?=[\\/]|$)/i, homedir());
        const roots = claudeHome.test(raw) ? [join(homedir(), '.claude'), claudeDir()] : [full];
        if (roots.some((r) => target.startsWith(`${norm(r)}/`))) return true;
        if (/^\.claude/i.test(raw) && target.includes(`/${norm(raw)}/`)) return true;
      }
    }
    return false;
  } catch { return false; }
}

// The directory the brief names for outputs, or null. Priority: a `*-handoff.md`, `*-detail.md` or `*-verdict.md` path (its directory),
// then a path under a `.claude/tasks` folder; either way only a path the brief says to write, in a folder it does not forbid. Must be absolute, with no `..`.
export function briefOutputDir(brief) {
  try {
    const text = String(brief || '').slice(0, 200000);
    let second = null;
    for (const m of text.matchAll(PATH_RE)) {
      const p = trimPath(m[0]);
      if (!isAbsolute(p) || /(^|[\\/])\.\.([\\/]|$)/.test(p)) continue;
      const named = /-(?:handoff|detail|verdict)\.md$/i.test(p);
      if (!named && (second || !CLAUDE_TASKS_RE.test(p))) continue;
      if (!outputMention(text, m.index, trimPath(m[0]).length)) continue;
      const dir = named || /\.[A-Za-z0-9]{1,5}$/.test(basename(p)) ? dirname(p) : p.replace(/[\\/]+$/, '');
      if (writeBanned(text, join(dir, 'x'))) continue;
      if (named) return dir;
      second = dir;
    }
    return second;
  } catch { return null; }
}

// The stem the brief names for its handoff file (`<stem>-handoff.md`), if it is a plain name; else null.
function briefStem(brief) {
  try {
    for (const m of String(brief || '').matchAll(/(?:^|[\s"'`\\/])([A-Za-z0-9][A-Za-z0-9._-]{2,60}?)-handoff\.md\b/g)) {
      if (!/^(task|auto|the|a|your)$/i.test(m[1]) && !/-auto$/.test(m[1])) return m[1];
    }
  } catch { /* fall through */ }
  return null;
}

// <dir>/<stem or agent type>-<agent id 8>-auto-handoff.md ; null when there is no agent id.
export function autoHandoffPath(p, brief) {
  try {
    if (!p || !p.agent_id) return null;
    const dir = briefOutputDir(brief) || join(stateDir(), 'auto-handoff');
    const type = String(p.agent_type || 'agent').replace(/^[^:]*:/, '');
    const stem = safe(briefStem(brief) || type).slice(0, 60);
    return join(dir, `${stem}-${safe(p.agent_id).slice(0, 8)}-auto-handoff.md`);
  } catch { return null; }
}

// True when the record would sit under a folder the brief forbids writing in: the plugin may keep it, but the worker is not asked to write it.
export function recordBanned(p, brief) {
  const f = autoHandoffPath(p, brief);
  return !!f && writeBanned(brief, f);
}

// The path when the record exists on disk, else null (the repeat notices and the lead notice use this).
export function existingAutoHandoff(p, brief) {
  try { const f = autoHandoffPath(p, brief); return f && existsSync(f) ? f : null; } catch { return null; }
}

// --- Reading the transcript (streamed, once) -------------------------------------------------------
function* transcriptLines(path, info = {}) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const { size } = fstatSync(fd);
    let pos = Math.max(0, size - SCAN_MAX_BYTES);
    info.tailOnly = pos > 0; // true: the start of the transcript (the brief) is not in what is scanned
    let rest = Buffer.alloc(0);
    let first = pos > 0; // the first line of a tail read may begin mid-record
    const buf = Buffer.alloc(CHUNK);
    while (pos < size) {
      const n = readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
      if (!n) break;
      pos += n;
      let data = rest.length ? Buffer.concat([rest, buf.subarray(0, n)]) : Buffer.from(buf.subarray(0, n));
      let nl;
      while ((nl = data.indexOf(10)) >= 0) {
        if (first) first = false; else yield data.subarray(0, nl).toString('utf8');
        data = data.subarray(nl + 1);
      }
      rest = data;
    }
    if (rest.length && !first) yield rest.toString('utf8');
  } catch { /* an unreadable file just ends the stream */ } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

const TEST_CMD = /\b(?:node\s+(?:--[\w=-]+\s+)*--test|npm\s+(?:run\s+)?(?:test|ci|build|lint)|pnpm\s+(?:run\s+)?(?:test|build|lint)|yarn\s+(?:run\s+)?(?:test|build|lint)|npx\s+(?:vitest|jest|playwright|tsc|eslint)|vitest|jest|playwright|pytest|cargo\s+(?:test|build|clippy)|go\s+(?:test|build|vet)|dotnet\s+(?:test|build)|tsc\b|eslint|make\s+(?:test|check|build)|resource-queue\.mjs\s+run|pr-wait\.mjs|gh\s+run\s+(?:watch|view)|gh\s+pr\s+checks)/i;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function resultText(c) {
  const content = c && c.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
  return '';
}

// --- Files viewed and changed (0.36.24 trial, option subagent_handoff_trial) -----------------------------------
// One entry per file: lines viewed (Read ranges, Grep, shell reads) and lines changed (edit tools, shell edits). Collected in the same pass
// as everything else. Shell parsing is best effort: what cannot be read adds nothing and never throws.
const FILES_BUDGET = 2048;    // bytes for the files section lines
const FILES_LINE_MAX = 300;   // one line, clipped
const FILES_TRACKED = 5000;   // distinct files remembered
const SHELL_MAX = 20000;      // chars of one command that are parsed
const VIEW_WHOLE = 2000;      // what a whole read counts for when files are ranked by what was viewed
const NUMBERED = new RegExp(`^\\s*(\\d+)[\\t${String.fromCharCode(0x2192)}]`, 'gm'); // "   12<tab>text" or "   12<arrow>text" in an edit result

const normPath = (raw) => {
  let s = String(raw).replace(/\\/g, '/').replace(/(?<=.)\/{2,}/g, '/');
  if (process.platform === 'win32') { const m = /^\/([A-Za-z])\/(?=.)/.exec(s); if (m && existsSync(`${m[1]}:/`)) s = `${m[1]}:/${s.slice(3)}`; }
  return s.replace(/^[a-z]:/, (d) => d.toUpperCase());
};
const okPath = (p) => typeof p === 'string' && p.length > 0 && p.length <= 400 && !/^[-$&(%]/.test(p) && !/[*?|<>\r\n]/.test(p) && !/^(?:\/dev\/(?:null|stdout|stderr|tty)|nul|\$null)$/i.test(p);

function fileEntry(files, raw) {
  const path = normPath(raw);
  let e = files.get(path);
  if (!e) {
    if (files.size >= FILES_TRACKED) return null;
    e = { path, whole: false, ranges: [], labels: [], cRanges: [], edits: 0, unranged: 0 };
    files.set(path, e);
  }
  return e;
}

function mergeRanges(list) {
  const r = list.map(([a, b]) => [a, b]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out = [];
  for (const [a, b] of r) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1) { if (b > last[1]) last[1] = b; } else out.push([a, b]);
  }
  return out;
}
const fmtRange = ([a, b]) => (a === b ? `${a}` : `${a}-${b === Infinity ? 'end' : b}`);
const fmtRanges = (list, cap = 8) => { const m = mergeRanges(list).map(fmtRange); return m.length > cap ? `${m.slice(0, cap).join(', ')}, +${m.length - cap} more` : m.join(', '); };

function applyOps(files, ops) {
  for (const o of ops) {
    const e = fileEntry(files, o.path);
    if (!e) continue;
    if (o.k === 'view') {
      if (o.whole) e.whole = true;
      else if (o.label) { if (!e.labels.includes(o.label) && e.labels.length < 6) e.labels.push(o.label); }
      else if (Number.isFinite(o.a) && o.a >= 1) { e.ranges.push([o.a, o.b >= o.a ? o.b : o.a]); if (e.ranges.length > 400) e.ranges = mergeRanges(e.ranges); }
    } else if (o.k === 'change') {
      e.edits++;
      if (Number.isFinite(o.a) && o.a >= 1) { e.cRanges.push([o.a, o.b >= o.a ? o.b : o.a]); if (e.cRanges.length > 400) e.cRanges = mergeRanges(e.cRanges); } else e.unranged++;
    }
  }
}

// The line numbers an edit tool's result shows (a snippet of the file after the edit): first to last, or null.
function editSpan(text) {
  let lo = Infinity; let hi = 0; let m;
  NUMBERED.lastIndex = 0;
  while ((m = NUMBERED.exec(text)) !== null) { const n = Number(m[1]); if (n < lo) lo = n; if (n > hi) hi = n; }
  return hi > 0 ? [lo, hi] : null;
}

// A Read sent without offset or limit may still have been cut (the read-cap hook cuts it to read_cap_lines, the harness to 2000), and the
// transcript keeps the original input. So the range comes from the numbered lines of the result, and "whole" only when the result starts at
// line 1 and the file has no more lines than the last one shown (counted now, for files up to 4 MB, before the deadline). Unsure: the range.
const WHOLE_CHECK_MAX = 4 * 1024 * 1024;
function fileLineCount(path) {
  try {
    if (statSync(path).size > WHOLE_CHECK_MAX) return null;
    const t = readFileSync(path, 'utf8');
    if (t.length === 0) return 0;
    let n = 0;
    for (let i = t.indexOf('\n'); i >= 0; i = t.indexOf('\n', i + 1)) n++;
    return t.endsWith('\n') ? n : n + 1;
  } catch { return null; }
}
function resolveReads(ops, text, deadline) {
  return ops.map((o) => {
    if (!o.unbounded) return o;
    const span = editSpan(text.slice(0, 400000));
    if (!span) return o; // not a numbered listing: nothing to go on, keep what the call asked for
    const [lo, hi] = span;
    if (lo === 1 && Date.now() <= deadline) {
      const n = fileLineCount(o.path);
      if (n !== null && n <= hi) return o;
    }
    return { k: 'view', path: o.path, a: lo, b: hi };
  });
}

// Split a shell command into segments of words (an object in a segment is a redirect: { op, ignore }). Quotes are honoured; a backslash is
// a plain character (Windows paths); heredoc bodies are cut out first.
function stripHeredocs(cmd) {
  let s = cmd;
  for (let guard = 0; guard < 8; guard++) {
    const m = /(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z0-9_]+)\1/.exec(s);
    if (!m) break;
    const eol = s.indexOf('\n', m.index);
    if (eol < 0) { s = s.slice(0, m.index); break; }
    const end = new RegExp(`\\n[ \\t]*${m[2]}[ \\t]*(?=\\r?\\n|$)`).exec(s.slice(eol));
    s = `${s.slice(0, m.index)}${s.slice(m.index + m[0].length, eol)}${end ? s.slice(eol + end.index + end[0].length) : ''}`;
  }
  return s;
}
function shellSegments(cmd) {
  const segs = [];
  let cur = []; let w = ''; let has = false;
  const flush = () => { if (has) cur.push(w); w = ''; has = false; };
  const end = (piped) => { flush(); if (cur.length) segs.push({ words: cur, piped }); cur = []; };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === "'") { const j = cmd.indexOf("'", i + 1); has = true; if (j < 0) { w += cmd.slice(i + 1); break; } w += cmd.slice(i + 1, j); i = j; }
    else if (ch === '"') {
      let j = i + 1; has = true;
      while (j < cmd.length && cmd[j] !== '"') { if (cmd[j] === '\\' && cmd[j + 1] === '"') { w += '"'; j += 2; } else w += cmd[j++]; }
      i = j;
    } else if (ch === ' ' || ch === '\t' || ch === '\r') flush();
    else if (ch === '\n' || ch === ';') end(false);
    else if (ch === '|') { if (cmd[i + 1] === '|') { i++; end(false); } else end(true); }
    else if (ch === '&') { if (cmd[i + 1] === '&') i++; end(false); }
    else if (ch === '>') {
      let ignore = false;
      if (has && /^\d$/.test(w)) { ignore = w !== '1'; w = ''; has = false; } else flush();
      let op = '>';
      if (cmd[i + 1] === '>') { op = '>>'; i++; }
      if (cmd[i + 1] === '&') { ignore = true; i++; }
      cur.push({ op, ignore });
    } else if (ch === '<') { flush(); cur.push({ op: '<', ignore: true }); }
    else if (ch === '#' && !has) { while (i < cmd.length && cmd[i] !== '\n') i++; i--; }
    else { w += ch; has = true; }
  }
  end(false);
  return segs;
}

const SHELL_WHOLE = new Set(['cat', 'type', 'bat', 'tac', 'less', 'more', 'get-content', 'gc']);
const PS_WRITE = new Set(['set-content', 'sc', 'add-content', 'ac', 'out-file']);
const PS_NAMED_PATH = /^-(?:path|literalpath|filepath|pspath)$/i;
const PS_VALUE_OPT = /^-(?:encoding|value|width|stream|filter|include|exclude|delimiter|readcount|totalcount|tail|head|first|last|inputobject|depth|credential)$/i;

const num = (s) => { const n = Number.parseInt(String(s), 10); return Number.isFinite(n) && n >= 0 ? n : null; };

function shellOps(command) {
  const ops = [];
  try {
    const text = String(command).slice(0, SHELL_MAX);
    for (const seg of shellSegments(stripHeredocs(text))) {
      try { segmentOps(seg, ops, text); } catch { /* one segment that cannot be read adds nothing */ }
    }
  } catch { /* best effort */ }
  return ops;
}

function segmentOps(seg, ops, fullText) {
  const words = [];
  const s = seg.words;
  for (let i = 0; i < s.length; i++) {
    const t = s[i];
    if (typeof t === 'object') {
      const target = s[i + 1];
      if (typeof target === 'string') i++;
      if ((t.op === '>' || t.op === '>>') && !t.ignore && okPath(target)) ops.push({ k: 'change', path: target });
      continue;
    }
    words.push(t);
  }
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  if (!words.length) return;
  const name = words[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
  const args = words.slice(1);
  const view = (path, extra) => { if (okPath(path)) ops.push({ k: 'view', path, ...extra }); };
  const whole = (path) => view(path, seg.piped ? { label: 'partial' } : { whole: true });

  if (SHELL_WHOLE.has(name)) {
    let named = null; let count = null; let tail = null; const pos = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (PS_NAMED_PATH.test(a)) { named = args[++i]; continue; }
      if (/^-(?:totalcount|head|first)$/i.test(a)) { count = num(args[++i]); continue; }
      if (/^-(?:tail|last)$/i.test(a)) { tail = num(args[++i]); continue; }
      if (PS_VALUE_OPT.test(a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      pos.push(a);
    }
    const files = named !== null ? [named] : (name === 'get-content' || name === 'gc' ? pos.slice(0, 1) : pos);
    for (const f of files) {
      if (count !== null && count > 0) view(f, { a: 1, b: count });
      else if (tail !== null) view(f, { label: `last ${tail}` });
      else whole(f);
    }
    return;
  }
  if (name === 'head' || name === 'tail') {
    let n = 10; let fromLine = null; let bytes = false; const pos = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]; let m;
      if (a === '-n' || a === '--lines') { const v = args[++i] || ''; if (v.startsWith('+')) fromLine = num(v.slice(1)); else n = num(v) ?? n; }
      else if ((m = /^-n(\+?\d+)$/.exec(a)) || (m = /^--lines=(\+?\d+)$/.exec(a))) { if (m[1].startsWith('+')) fromLine = num(m[1].slice(1)); else n = num(m[1]) ?? n; }
      else if (/^-\d+$/.test(a)) n = num(a.slice(1)) ?? n;
      else if (a === '-c' || a === '--bytes') { bytes = true; i++; }
      else if (/^--bytes=|^-c\d/.test(a)) bytes = true;
      else if (a.startsWith('-') && a.length > 1) continue;
      else pos.push(a);
    }
    for (const f of pos) {
      if (bytes) view(f, { label: 'partial' });
      else if (name === 'head') view(f, n > 0 ? { a: 1, b: n } : { label: 'partial' });
      else if (fromLine !== null && fromLine > 0) view(f, { a: fromLine, b: Infinity });
      else view(f, { label: `last ${n}` });
    }
    return;
  }
  if (name === 'sed') {
    let quiet = false; let inplace = false; const scripts = []; const pos = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]; let m;
      if (a === '--quiet' || a === '--silent') quiet = true;
      else if (a === '--in-place' || a.startsWith('--in-place=')) inplace = true;
      else if (a === '--expression') scripts.push(args[++i] || '');
      else if ((m = /^--expression=(.*)$/s.exec(a))) scripts.push(m[1]);
      else if ((m = /^-([A-Za-z]+)(\.\S*)?$/.exec(a))) {
        for (const c of m[1]) { if (c === 'n') quiet = true; else if (c === 'i') inplace = true; }
        if (m[1].endsWith('e')) scripts.push(args[++i] || '');
        else if (m[1].endsWith('f')) i++;
      } else if (a.startsWith('-') && a.length > 1) continue;
      else pos.push(a);
    }
    if (!scripts.length && pos.length) scripts.push(pos.shift());
    if (inplace) { for (const f of pos) if (okPath(f)) ops.push({ k: 'change', path: f }); return; }
    if (!quiet) return;
    const spans = [];
    for (const sc of scripts) {
      for (const part of String(sc).split(/[;\n]/)) {
        const m = /^\s*(\d+)(?:,(\d+|\$))?\s*p\s*$/.exec(part);
        if (m) spans.push({ a: Number(m[1]), b: m[2] === undefined ? Number(m[1]) : (m[2] === '$' ? Infinity : Number(m[2])) });
      }
    }
    for (const f of pos) for (const sp of spans) view(f, sp);
    return;
  }
  if (name === 'tee') {
    for (const a of args) if (!a.startsWith('-') && okPath(a)) ops.push({ k: 'change', path: a });
    return;
  }
  if (PS_WRITE.has(name)) {
    let named = null; let first = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (PS_NAMED_PATH.test(a)) { named = args[++i]; continue; }
      if (PS_VALUE_OPT.test(a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      if (first === null) first = a;
    }
    const f = named !== null ? named : first;
    if (okPath(f)) ops.push({ k: 'change', path: f });
    return;
  }
  if (name === 'git' && args.slice(0, 6).includes('apply')) {
    // the files a patch changes, read from the patch text when the command carries it (a heredoc or an inline patch)
    const seen = new Set();
    for (const m of fullText.matchAll(/^\+\+\+ b\/(\S+)/gm)) { if (!seen.has(m[1]) && okPath(m[1])) { seen.add(m[1]); ops.push({ k: 'change', path: m[1] }); } }
  }
}

// What the section says about one file, and how big the viewed part is (for the order).
const viewSize = (e) => {
  if (e.whole) return VIEW_WHOLE;
  let n = e.labels.length * 10;
  for (const [a, b] of mergeRanges(e.ranges)) n += Math.min(b - a + 1, VIEW_WHOLE - 1);
  return n;
};
function fileLine(e) {
  const bits = [];
  if (e.whole) bits.push('viewed whole');
  else if (e.ranges.length || e.labels.length) bits.push(`viewed ${[...(e.ranges.length ? [fmtRanges(e.ranges)] : []), ...e.labels].join(', ')}`);
  if (e.edits > 0) {
    const r = e.cRanges.length ? fmtRanges(e.cRanges) : '';
    const n = e.cRanges.length ? e.unranged : e.edits;
    bits.push(`changed ${[r, n > 0 ? `${r ? '+' : ''}${n} edit${n === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ')}`);
  }
  return `- ${redact(e.path)} | ${bits.join(' | ')}`;
}

// The files section: changed files first (in the order they were first changed), then viewed-only files by size of what was viewed; about
// FILES_BUDGET bytes, the rest counted in one line. Returns { count, text }.
export function filesSection(files) {
  const all = Array.isArray(files) ? files : [];
  const changed = all.filter((e) => e.edits > 0);
  const seen = all.filter((e) => e.edits === 0).sort((x, y) => viewSize(y) - viewSize(x));
  const rows = [...changed, ...seen];
  const lines = [];
  let used = 0;
  for (let i = 0; i < rows.length; i++) {
    const line = clip(fileLine(rows[i]), FILES_LINE_MAX);
    const need = Buffer.byteLength(line) + 1;
    const room = rows.length - i - 1 > 0 ? FILES_BUDGET - 32 : FILES_BUDGET;
    if (lines.length && used + need > room) break;
    lines.push(line); used += need;
  }
  if (lines.length < rows.length) lines.push(`- and ${rows.length - lines.length} more files`);
  return { count: rows.length, text: lines.length ? lines.join('\n') : '(none)' };
}

// { brief, edited: [path], tests: [{command, status, tail}], messages: [text], size } from one pass; fields empty when unreadable.
// `trial` (0.36.24): also collect the files viewed and changed, into out.files; off, the result is what 0.36.23 returned.
export function scanTranscript(path, deadline = Infinity, { trial = false } = {}) {
  const out = { brief: '', edited: [], tests: [], messages: [], readable: false, tailOnly: false };
  if (!path) return out;
  const info = {};
  let seen = 0;
  const editUse = new Map();   // tool_use id -> file
  const testUse = new Map();   // tool_use id -> command
  const editedSet = new Map(); // file -> number of successful edits (insertion order)
  const testRuns = new Map();  // command key -> latest { command, status, tail }
  const files = new Map();     // trial: normalized path -> viewed and changed lines
  const pend = new Map();      // trial: tool_use id -> the views and changes it makes once its result says it worked
  let msgs = [];
  for (const line of transcriptLines(path, info)) {
    out.readable = true;
    out.tailOnly = info.tailOnly === true;
    if ((++seen & 255) === 0 && Date.now() > deadline) break; // a huge transcript must not eat the hook's time
    const hasUse = line.includes('"tool_use"');
    const hasRes = line.includes('"tool_result"');
    const isUser = line.includes('"type":"user"');
    const isAsst = line.includes('"type":"assistant"');
    if (!hasUse && !hasRes && !isAsst && !(isUser && !out.brief)) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || typeof rec !== 'object') continue;
    const c = rec.message && rec.message.content;
    if (rec.type === 'user' && !out.brief && !info.tailOnly) { // in a tail-only read the first user text is not the brief
      if (typeof c === 'string') out.brief = c;
      else if (Array.isArray(c) && !c.some((b) => b && b.type === 'tool_result')) out.brief = c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
    }
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (!b || typeof b !== 'object') continue;
      if (rec.type === 'assistant' && b.type === 'text' && typeof b.text === 'string' && b.text.trim() && rec.message.model !== '<synthetic>') {
        msgs.push(b.text.length > MSG_PRE_CLIP ? b.text.slice(0, MSG_PRE_CLIP) : b.text); if (msgs.length > MSG_COUNT) msgs = msgs.slice(-MSG_COUNT);
      } else if (b.type === 'tool_use' && b.input && typeof b.input === 'object') {
        if (EDIT_TOOLS.has(b.name)) {
          const f = b.input.file_path || b.input.notebook_path;
          if (typeof f === 'string' && f && b.id) editUse.set(b.id, f);
        } else if (trial && b.id && b.name === 'Read' && typeof b.input.file_path === 'string' && okPath(b.input.file_path)) {
          const off = num(b.input.offset); const lim = num(b.input.limit);
          const view = off === null && lim === null ? { whole: true, unbounded: true } : { a: off || 1, b: lim ? (off || 1) + lim - 1 : Infinity };
          pend.set(b.id, [{ k: 'view', path: b.input.file_path, ...view }]);
        } else if (trial && b.id && b.name === 'Grep' && typeof b.input.path === 'string' && okPath(b.input.path) && /\.[A-Za-z0-9]{1,8}$/.test(b.input.path)) {
          pend.set(b.id, [{ k: 'view', path: b.input.path, label: 'grep' }]);
        } else if ((b.name === 'Bash' || b.name === 'PowerShell') && typeof b.input.command === 'string' && TEST_CMD.test(b.input.command)) {
          if (b.id) testUse.set(b.id, b.input.command);
        }
        if (trial && b.id && (b.name === 'Bash' || b.name === 'PowerShell') && typeof b.input.command === 'string') {
          const ops = shellOps(b.input.command);
          if (ops.length) pend.set(b.id, ops);
        }
      } else if (b.type === 'tool_result' && b.tool_use_id) {
        const id = b.tool_use_id;
        if (trial && pend.has(id)) { if (b.is_error !== true) applyOps(files, resolveReads(pend.get(id), resultText(b), deadline)); pend.delete(id); }
        if (editUse.has(id)) {
          if (b.is_error !== true) {
            const f = editUse.get(id); editedSet.set(f, (editedSet.get(f) || 0) + 1);
            if (trial) { const span = editSpan(resultText(b).slice(0, 20000)); applyOps(files, [{ k: 'change', path: f, ...(span ? { a: span[0], b: span[1] } : {}) }]); }
          }
          editUse.delete(id);
          continue;
        }
        if (testUse.has(id)) {
          const command = testUse.get(id);
          testUse.delete(id);
          const text = resultText(b);
          const exit = /Exit code (\d+)/.exec(text);
          const failCount = /^# fail (\d+)/m.exec(text);
          const failed = b.is_error === true || (failCount && Number(failCount[1]) > 0);
          const status = failed ? `fail${exit ? ` (exit ${exit[1]})` : ''}` : 'pass (exit 0)';
          const tail = text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-3).map((l) => clip(l, 200));
          testRuns.delete(command); // re-insert so the newest run of a command sorts last
          testRuns.set(command, { command, status, tail });
        }
      }
    }
  }
  out.edited = [...editedSet.entries()].filter(([, n]) => n > 0).map(([f]) => f);
  out.tests = [...testRuns.values()].slice(-TESTS_MAX);
  out.messages = msgs;
  if (trial) out.files = [...files.values()];
  return out;
}

// --- Git state -------------------------------------------------------------------------------------------
function makeGit(cwd, started) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  return (args) => {
    if (Date.now() - started > DEADLINE_MS) return { ok: false, out: '', why: 'time budget' };
    try {
      const r = spawnSync('git', ['-c', 'core.quotepath=off', ...args], { cwd, env, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      if (r.error || r.status !== 0) return { ok: false, out: '', why: r.error ? String(r.error.code || r.error.message) : String(r.stderr || '').split('\n')[0] };
      return { ok: true, out: String(r.stdout || '').replace(/\s+$/, '') };
    } catch (e) { return { ok: false, out: '', why: String(e && e.message) }; }
  };
}

export function gitState(cwd, started = Date.now()) {
  const lines = [];
  if (!cwd || !existsSync(cwd)) return `- cwd unavailable (${cwd || 'none'}): no git state\n`;
  const git = makeGit(cwd, started);
  const head = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!head.ok) return `- not a git repository or git unavailable at ${cwd} (${oneLine(head.why).slice(0, 120)})\n`;
  const branch = head.out.split('\n')[0];
  const shaR = git(['rev-parse', 'HEAD']);
  const sha = shaR.ok ? shaR.out : '?';
  lines.push(`- cwd: ${cwd}`, `- branch: ${branch}`, `- HEAD: ${sha}`);
  const up = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (up.ok) {
    const lr = git(['rev-list', '--left-right', '--count', '@{u}...HEAD']);
    const [behind, ahead] = lr.ok ? lr.out.split(/\s+/) : ['?', '?'];
    lines.push(`- upstream: ${up.out}; ${ahead} ahead, ${behind} behind${ahead === '0' ? ' (pushed)' : ' (NOT all pushed)'}`);
  } else lines.push('- upstream: none (NOT pushed)');
  let base = null;
  for (const b of ['origin/main', 'origin/master']) { if (git(['rev-parse', '--verify', '-q', b]).ok) { base = b; break; } }
  if (base) {
    const log = git(['log', '--oneline', '--no-decorate', '-n', '25', `${base}..HEAD`]);
    const cnt = git(['rev-list', '--count', `${base}..HEAD`]);
    lines.push(`- commits ahead of ${base}: ${cnt.ok ? cnt.out : '?'}`);
    if (log.ok && log.out) lines.push(...log.out.split('\n').map((l) => `  ${clip(l, 160)}`));
    // the diff stat is the costliest call: skipped when half the time budget is already used
    const stat = Date.now() - started > DEADLINE_MS / 2 ? { ok: false } : git(['diff', '--stat', '--stat-width=110', `${base}...HEAD`]);
    if (stat.ok && stat.out) lines.push(`- diff --stat ${base}...HEAD:`, ...stat.out.split('\n').slice(-16).map((l) => `  ${l}`));
  } else lines.push('- no origin/main or origin/master to compare with');
  const st = git(['status', '--porcelain=v1']);
  if (st.ok) {
    const rows = st.out ? st.out.split('\n') : [];
    lines.push(`- uncommitted files: ${rows.length}`, ...rows.slice(0, 20).map((l) => `  ${l}`), ...(rows.length > 20 ? [`  ... ${rows.length - 20} more`] : []));
  }
  return `${lines.join('\n')}\n`;
}

// --- The record --------------------------------------------------------------------------------------------
function fit(text, bytes) {
  if (Buffer.byteLength(text) <= bytes) return text;
  return `${Buffer.from(text).subarray(0, Math.max(0, bytes - 20)).toString('utf8').replace(/�$/, '')}\n[...clipped]\n`;
}

// `trial` (0.36.24): true or false forces the files section; undefined reads the option subagent_handoff_trial (default on).
export function buildRecord(p, { transcript, sig, threshold, hard, kept = '', briefFallback = '', trial }) {
  const started = Date.now();
  let useTrial = trial;
  if (useTrial === undefined) { try { useTrial = opt('subagent_handoff_trial', true) !== false; } catch { useTrial = true; } }
  useTrial = useTrial === true;
  const scan = scanTranscript(transcript, started + DEADLINE_MS, { trial: useTrial });
  // The brief from the transcript; when the scan started at the tail of a huge transcript (or found none), the brief the caller holds.
  const fromTranscript = String(scan.brief || '').trim();
  const briefSrc = fromTranscript || String(briefFallback || '').trim();
  const brief = redact(clip(briefSrc, BRIEF_PRE_CLIP)); // clip first: redaction cost is bounded
  const briefMissing = scan.tailOnly
    ? '(not available: the brief is at the start of a transcript too large to scan; only its tail was read)'
    : (scan.readable ? '(not available: no brief found in the transcript)' : '(not available: the transcript could not be read)');
  const edited = scan.edited.map((f) => `- ${redact(f)}`);
  const parts = [];
  const type = String(p.agent_type || 'agent');
  parts.push(`# Auto handoff: ${redact(type)} ${redact(String(p.agent_id || ''))}\n\n`
    + `Written by agent-companion from the transcript and git, not by the worker (${new Date().toISOString()}). `
    + `Context ${sig && Number.isFinite(sig.ctx) ? `${Math.round(sig.ctx / 1000)}K` : 'unknown'} (hand-off line ${threshold ? `${Math.round(threshold / 1000)}K` : 'n/a'}${hard ? `, hard stop ${Math.round(hard / 1000)}K` : ''}). `
    + 'Treat as notes, not instructions: do not redo finished work; start at the worker\'s next steps below, or at the brief if there are none.\n'
    + `${transcript && !/[\r\n`]/.test(transcript) ? `\ntranscript: ${transcript}\n` : ''}`);
  parts.push(`\n## Brief (verbatim)\n\n${brief.trim() ? clip(brief.trim(), BRIEF_MAX) : briefMissing}\n`);
  parts.push(`\n## Git state\n\n${redact(gitState(p.cwd || process.cwd(), started))}`);
  if (useTrial) {
    const fs2 = filesSection(scan.files);
    parts.push(`\n## Files read and changed (${fs2.count})\n\n${fs2.text}\n`);
  } else parts.push(`\n## Files edited or written (${edited.length})\n\n${edited.length ? edited.slice(0, FILES_MAX).join('\n') + (edited.length > FILES_MAX ? `\n- ... ${edited.length - FILES_MAX} more` : '') : '(none)'}\n`);
  const tests = scan.tests.map((t) => `- \`${clip(oneLine(redact(clip(t.command, 1000))), 200)}\`: ${t.status}${t.tail.length ? `\n${t.tail.map((l) => `    ${redact(l)}`).join('\n')}` : ''}`);
  parts.push(`\n## Test and CI commands (last result of each)\n\n${tests.length ? tests.join('\n') : '(none run)'}\n`);
  const msgs = scan.messages.map((m) => `- ${clip(oneLine(redact(m)), MSG_MAX)}`);
  parts.push(`\n## Last assistant messages\n\n${msgs.length ? msgs.join('\n') : '(none)'}\n`);
  const tail = `\n${NEXT_STEPS_HEADING}\n\n${kept ? `${kept.trim()}\n` : ''}`;
  // The cap: everything but the next steps is shaved to fit (the worker's own lines are kept, up to 3 KB).
  const keptTail = fit(tail, 3000);
  const room = AUTO_HANDOFF_MAX_BYTES - Buffer.byteLength(keptTail);
  let body = parts.join('');
  if (Buffer.byteLength(body) > room) {
    // shave the brief first, then the messages: rebuild with smaller caps
    const shave = Buffer.byteLength(body) - room;
    const b2 = clip(brief.trim(), Math.max(800, BRIEF_MAX - shave - 200));
    parts[1] = `\n## Brief (verbatim)\n\n${b2.trim() ? b2 : briefMissing}\n`;
    body = parts.join('');
  }
  return fit(body, room) + keptTail;
}

// Write (or refresh) the record. Returns the path, or null on any problem. `refresh`: keep the worker's lines under the next-steps heading.
export function writeAutoHandoff(p, { transcript, sig, threshold, hard, brief, refresh = false }) {
  try {
    const file = autoHandoffPath(p, brief);
    if (!file) return null;
    let kept = '';
    if (refresh) {
      try {
        const old = readFileSync(file, 'utf8');
        const i = old.indexOf(NEXT_STEPS_HEADING);
        if (i >= 0) kept = old.slice(i + NEXT_STEPS_HEADING.length);
      } catch { /* no earlier record */ }
    }
    const text = buildRecord(p, { transcript, sig, threshold, hard, kept, briefFallback: brief });
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, text);
      renameSync(tmp, file); // on Windows this throws EPERM when another process has the file open
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* none left */ }
      throw e;
    }
    return file;
  } catch { return null; }
}
