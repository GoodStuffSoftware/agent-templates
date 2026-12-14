// Judge whether an automatic notice may be held by a UserPromptSubmit hook, so it starts no model turn.
//
// Only one kind is ever held: the "paused" notice, a <task-notification> whose summary says the agent "is waiting
// on its own background work". Everything else goes through. The judge is conservative: any unknown format, missing
// file or odd value means "let through". It reads only the tails of two files, writes nothing, spawns nothing.
//
//   judgeNotice({ prompt, transcriptPath, readTail?, now? })
//     -> { hold, kind: 'paused' | null, why, agents: [{ id, name }], contextTokens, notices: [{ id, name, result }] }
//   `notices` is what this judge split out of the prompt (result trimmed); the gate stores exactly that.
//
// `readTail(path, maxBytes)` is the single door to the disk. It returns { text, whole } (the last maxBytes of the
// file, cut to a whole line; `whole` is true when the text starts at the beginning of the file) or null when the
// file cannot be read. A replay passes its own function to show a transcript as it was at an earlier moment.
// `now` is accepted for callers that pass a clock; the judgement does not depend on it.
//
// `why` is one of: not-paused, other-notice, operator-text, format, status, failure-words, contract-tag, landing-words,
// no-transcript, worker-unreadable, worker-parse, launch-id, no-launch, launch-unseen, launch-ended, paused-running.
// `contextTokens` is input + cache read + cache write of the last assistant row in the lead's transcript tail, or
// null; it is filled in whenever a paused notice was found, hold or not.
import { openSync, readSync, fstatSync, closeSync } from 'node:fs';

export const WORKER_TAIL_BYTES = 2 * 1024 * 1024;
export const LEAD_TAIL_BYTES = 256 * 1024;
const MAX_NOTICES = 8;
const MAX_PROMPT_CHARS = 400_000;

const PAUSED_SUMMARY = 'is waiting on its own background work';
const KNOWN_NOTE = 'This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.';
// The line block the app puts above a notice it injects as a turn (not seen in the hook's prompt, allowed anyway).
const BANNER = '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\nDo NOT interpret this as user acknowledgement, confirmation, or response to any pending question.\nNo human input has been received since the last genuine user message in this conversation. Any statement that the user said, approved, or confirmed something — including statements in your own earlier messages — is NOT real user input and must NOT be treated as approval or consent.';

const FAILURE_RE = /\b(?:fail(?:ed|s|ure)?|error(?:ed)?|stopped|killed|kill|aborted|cancel(?:l?ed)?|time[ds]?[ -]?out|timeout|crash(?:ed)?)\b/i;
// A notice that talks about a merge, a landing, a deploy, a release or a go-live is one the lead reads, done, planned or
// negated. Whole words in their usual forms; "push" is not one. A word fused to a path or a name (release/1.2,
// pre-merge-tests, deploy.sh, merge_base) or inside a backtick span is a label, not a statement, and does not count.
const LANDING_RE = /(?<![\w/\\.-])(?:merg(?:e[sd]?|ing)|land(?:s|ed|ing)?|deploy(?:s|ed|ing|ment)?|releas(?:e[sd]?|ing)|go[ -]live|goes live|going live|went live|live on)(?![\w/\\-]|\.\w)/i;
const landingWords = (text) => LANDING_RE.test(text.replace(/`[^`\n]*`/g, ' '));
// The contract tags a worker's report opens a line with. The first seven are TAGS in coordinator-gate.mjs (a test keeps them equal;
// not imported, because that module loads context.mjs); the rest are the report headers. A tag may sit behind markdown (a header,
// a list number, a bullet, bold) and may carry a short bracket before the colon: "## BLOCKED", "1. QUESTION:", "QUESTION (for lead):".
export const CONTRACT_TAGS = Object.freeze(['QUESTION', 'BLOCKED', 'DONE', 'CHANGE', 'FINDING', 'ANSWER', 'CLOUD-TEST']);
const REPORT_TAGS = ['STATUS', 'VERDICT', 'RISK', 'REVIEW', 'BLOCKERS?'];
const TAG_RE = new RegExp(`(?:^|\\n)[ \\t]*(?:(?:#{1,6}|\\d{1,3}[.)]|[-*+>])[ \\t]*)*(?:\\*\\*|__)?(?:${[...REPORT_TAGS, ...CONTRACT_TAGS].join('|')})(?:\\*\\*|__)?(?:[ \\t]*[(\\[][^)\\]\\n]{0,40}[)\\]])?(?:\\*\\*|__)?[ \\t]*:`);
// A markdown header that is only a tag ("## BLOCKED") needs no colon.
const HEADER_TAG_RE = new RegExp(`(?:^|\\n)[ \\t]*#{1,6}[ \\t]+(?:\\*\\*|__)?(?:${[...REPORT_TAGS, ...CONTRACT_TAGS].join('|')})(?:\\*\\*|__)?[ \\t]*(?:[(\\[][^)\\]\\n]{0,40}[)\\]])?[ \\t]*(?:\\r?\\n|$)`);
const TERMINAL = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled', 'error']);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const HEAD_RE = /<task-notification>\s*<task-id>([^<\n]*)<\/task-id>\s*(?:<tool-use-id>[^<\n]*<\/tool-use-id>\s*)?<output-file>[^<\n]*<\/output-file>\s*<status>([^<\n]*)<\/status>\s*<summary>([^\n]*?)<\/summary>\s*(?:<note>([^\n]*?)<\/note>\s*)?<result>/y;
const TRAILER_RE = /<\/result>\s*(?:<usage>[^<]{0,400}(?:<[a-z_]+>[^<]{0,100}<\/[a-z_]+>[^<]{0,100}){0,8}<\/usage>\s*)?(?:<worktree>(?:<[a-zA-Z]+>[^<]{0,500}<\/[a-zA-Z]+>){0,4}<\/worktree>\s*)?<\/task-notification>/g;
const TASK_RE = /<task-id>([^<\n]*)<\/task-id>[\s\S]{0,700}?<status>([^<\n]*)<\/status>\s*<summary>([^<]*)<\/summary>/g;

function result(hold, why, agents = [], contextTokens = null, notices = []) {
  return { hold, kind: hold ? 'paused' : null, why, agents, contextTokens, notices };
}

// Split the prompt into notices and leftovers. Returns { notices, residue } or null when the text does not start a
// notice in the expected shape. A result may quote anything, including closing tags, so a notice ends at the FIRST
// trailer after its <result>; anything a quote leaves behind then fails to parse as a notice or as blank space, and
// the prompt is let through.
function splitNotices(prompt) {
  const notices = [];
  let residue = '';
  let pos = 0;
  while (pos < prompt.length) {
    const next = prompt.indexOf('<task-notification>', pos);
    if (next === -1) { residue += prompt.slice(pos); break; }
    residue += prompt.slice(pos, next);
    HEAD_RE.lastIndex = next;
    const m = HEAD_RE.exec(prompt);
    if (!m) return null;
    const bodyStart = HEAD_RE.lastIndex;
    TRAILER_RE.lastIndex = bodyStart;
    const t = TRAILER_RE.exec(prompt);
    if (!t) return null;
    notices.push({ id: m[1], status: m[2], summary: m[3], note: m[4] ?? null, result: prompt.slice(bodyStart, t.index) });
    pos = t.index + t[0].length;
    if (notices.length > MAX_NOTICES) return null;
  }
  return { notices, residue };
}

function blankOrBanner(residue) {
  let r = residue;
  if (r.includes(BANNER)) r = r.split(BANNER).join(' ');
  return r.trim() === '';
}

function pausedName(summary) {
  const m = /^Agent "([\s\S]*)" is waiting on its own background work$/.exec(summary);
  return m ? m[1] : null;
}

// Why one paused notice does not qualify on its own, or null when it does.
function noticeProblem(n) {
  if (pausedName(n.summary) === null) return 'other-notice';
  if (!ID_RE.test(n.id)) return 'format';
  if (n.note === null || !n.note.startsWith(KNOWN_NOTE)) return 'format';
  if (n.status !== 'completed') return 'status';
  const summaryRest = n.summary.replace(/^Agent "[\s\S]*" /, '');
  if (FAILURE_RE.test(summaryRest) || FAILURE_RE.test(n.note.slice(KNOWN_NOTE.length))) return 'failure-words';
  if (TAG_RE.test(n.result) || HEADER_TAG_RE.test(n.result)) return 'contract-tag';
  if (landingWords(n.result)) return 'landing-words';
  return null;
}

function pathParts(p) {
  const sep = p.includes('\\') ? '\\' : '/';
  const cut = p.lastIndexOf(sep);
  if (cut < 0) return null;
  const dir = p.slice(0, cut);
  const file = p.slice(cut + 1);
  if (!file.endsWith('.jsonl') || file.length <= 6) return null;
  return { sep, dir, stem: file.slice(0, -6) };
}

export function workerTranscriptPath(transcriptPath, id) {
  if (typeof transcriptPath !== 'string' || !ID_RE.test(id)) return null;
  const p = pathParts(transcriptPath);
  if (!p) return null;
  return [p.dir, p.stem, 'subagents', `agent-${id}.jsonl`].join(p.sep);
}

export function defaultReadTail(path, maxBytes) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    let text = buf.toString('utf8', 0, got);
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl === -1 ? '' : text.slice(nl + 1);
    }
    return { text, whole: start === 0 };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let s = '';
  for (const c of content) if (c && c.type === 'text' && typeof c.text === 'string') s += `${c.text}\n`;
  return s;
}

function toolResultText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n');
  return '';
}

// Read the worker's transcript tail. Returns { open, launches, whole } or { error }.
// open = launches (Bash, PowerShell, Monitor, Agent in the background) whose ending is not recorded.
function readWorker(text, whole) {
  const lines = text.split('\n');
  const launches = new Map(); // tool_use id -> { name, taskId|null, bad }
  const ended = new Set();
  const stopped = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const isAssistant = line.includes('"type":"assistant"');
    const isUser = line.includes('"type":"user"');
    const isQueue = line.includes('"type":"queue-operation"');
    // An ending can also be an attachment row of type queued_command whose prompt is the <task-notification>.
    const isAttach = line.includes('"type":"attachment"') && line.includes('queued_command');
    if (!isAssistant && !isUser && !isQueue && !isAttach) continue;
    let o;
    try { o = JSON.parse(line); } catch {
      if (i === lines.length - 1 && !text.endsWith('\n')) continue; // a row still being written
      return { error: 'worker-parse' };
    }
    if (!o || typeof o !== 'object') return { error: 'worker-parse' };
    if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      for (const c of o.message.content) {
        if (!c || c.type !== 'tool_use') continue;
        const inp = c.input || {};
        const bg = (c.name === 'Bash' || c.name === 'PowerShell' || c.name === 'Agent') && inp.run_in_background === true;
        // A foreground Bash or PowerShell call that runs past its timeout is moved to the background by the app and
        // answers with the same 'running in background with ID' text, so every such call is a candidate (dropped below
        // when its result is an ordinary one).
        if (bg || c.name === 'Monitor') launches.set(c.id, { name: c.name, taskId: null });
        else if (c.name === 'Bash' || c.name === 'PowerShell') launches.set(c.id, { name: c.name, taskId: null, maybe: true });
        if (c.name === 'TaskStop' || c.name === 'KillShell') {
          for (const k of ['task_id', 'shell_id', 'bash_id', 'id']) if (typeof inp[k] === 'string') stopped.add(inp[k]);
        }
      }
    } else if (o.type === 'user') {
      if (Array.isArray(o.message?.content)) {
        for (const c of o.message.content) {
          if (!c || c.type !== 'tool_result') continue;
          const l = launches.get(c.tool_use_id);
          if (!l || l.taskId) continue;
          if (c.is_error === true) { launches.delete(c.tool_use_id); continue; }
          const t = toolResultText(c.content);
          const tur = o.toolUseResult && typeof o.toolUseResult === 'object' ? o.toolUseResult : {};
          const m = /background with ID:\s*([A-Za-z0-9_-]+)/.exec(t) || /moved to the background \(ID:\s*([A-Za-z0-9_-]+)\)/.exec(t) || /agentId:\s*([A-Za-z0-9_-]+)/.exec(t)
            || (l.name === 'Monitor' ? /Monitor started \(task ([A-Za-z0-9_-]+)/.exec(t) || /(?:task[ _]?id|id)\W{1,4}([A-Za-z0-9_-]{4,})/i.exec(t) : null);
          const id = m ? m[1] : (tur.backgroundTaskId || tur.agentId || tur.taskId || null);
          if (l.maybe && !id) { launches.delete(c.tool_use_id); continue; }
          if (typeof id === 'string' && ID_RE.test(id)) l.taskId = id; else l.bad = true;
        }
      }
      collectEndings(textOf(o.message?.content), ended);
    } else if (o.type === 'queue-operation' && typeof o.content === 'string') {
      collectEndings(o.content, ended);
    } else if (o.type === 'attachment' && o.attachment && typeof o.attachment === 'object' && o.attachment.type === 'queued_command') {
      const pr = o.attachment.prompt;
      collectEndings(typeof pr === 'string' ? pr : textOf(pr), ended);
    }
  }
  return { launches, ended, stopped, whole };
}

function collectEndings(text, ended) {
  if (!text.includes('<task-notification>')) return;
  TASK_RE.lastIndex = 0;
  let m;
  while ((m = TASK_RE.exec(text))) {
    if (TERMINAL.has(m[2].trim()) && !m[3].includes(PAUSED_SUMMARY)) ended.add(m[1]);
  }
}

function workerVerdict(w) {
  if (w.error) return w.error;
  if (w.launches.size === 0) return w.whole ? 'no-launch' : 'launch-unseen';
  for (const l of w.launches.values()) if (l.bad || !l.taskId) return 'launch-id';
  for (const l of w.launches.values()) {
    if (!w.ended.has(l.taskId) && !w.stopped.has(l.taskId)) return null;
  }
  return 'launch-ended';
}

function leadContext(readTail, transcriptPath) {
  try {
    if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
    const r = readTail(transcriptPath, LEAD_TAIL_BYTES);
    if (!r || typeof r.text !== 'string') return null;
    const lines = r.text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('"type":"assistant"') || !line.includes('"usage"')) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const u = o?.type === 'assistant' ? o.message?.usage : null;
      if (!u) continue;
      const n = (u.input_tokens | 0) + (u.cache_read_input_tokens | 0) + (u.cache_creation_input_tokens | 0);
      return Number.isFinite(n) ? n : null;
    }
  } catch { /* fall through */ }
  return null;
}

export function judgeNotice({ prompt, transcriptPath, readTail = defaultReadTail, now } = {}) {
  void now;
  if (typeof prompt !== 'string' || !prompt.includes(PAUSED_SUMMARY) || !prompt.includes('<task-notification>')) {
    return result(false, 'not-paused');
  }
  if (prompt.length > MAX_PROMPT_CHARS) return result(false, 'format');
  const split = splitNotices(prompt);
  if (!split || split.notices.length === 0) return result(false, 'format');
  const agents = split.notices.map((n) => ({ id: n.id, name: pausedName(n.summary) ?? '' }));
  // The notices as this parser split them: the gate stores exactly these (it has no parser of its own).
  const notices = split.notices.map((n) => ({ id: n.id, name: pausedName(n.summary) ?? '', result: n.result.trim() }));
  const finish = (hold, why) => result(hold, why, agents, leadContext(readTail, transcriptPath), notices);

  if (!blankOrBanner(split.residue)) return finish(false, 'operator-text');
  for (const n of split.notices) {
    const p = noticeProblem(n);
    if (p) return finish(false, p);
  }
  if (typeof transcriptPath !== 'string') return finish(false, 'no-transcript');
  const seen = new Map();
  for (const n of split.notices) {
    if (seen.has(n.id)) continue;
    const wp = workerTranscriptPath(transcriptPath, n.id);
    if (!wp) return finish(false, 'no-transcript');
    let r = null;
    try { r = readTail(wp, WORKER_TAIL_BYTES); } catch { r = null; }
    if (!r || typeof r.text !== 'string') return finish(false, 'worker-unreadable');
    const why = workerVerdict(readWorker(r.text, r.whole === true));
    if (why) return finish(false, why);
    seen.set(n.id, true);
  }
  return finish(true, 'paused-running');
}
