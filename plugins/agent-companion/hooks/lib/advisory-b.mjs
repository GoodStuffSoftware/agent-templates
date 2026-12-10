// Three advisory notes for a lead session (release 0.31.15). None blocks, none
// starts a child process, every reader is bounded and fails open.
//   F9  live sessions    other sessions touched in the last 2 h, in this repo
//                        and the repos named by the option related_repos.
//   F10 peer message     SendMessage to a target that is not one of this
//                        session's own subagents, while some are running.
//   F14 overdue worker   a background subagent running past
//                        overdue_worker_minutes (default 22), once per worker.
// A small ledger (state/worker-ledger/<session>.jsonl, written on SubagentStart
// and SubagentStop) says which workers are running. Start times come from the
// spawn telemetry row when there is one, else from the ledger row.

import {
  readdirSync, readFileSync, statSync, mkdirSync, appendFileSync, writeFileSync,
  openSync, readSync, closeSync, fstatSync, existsSync, rmSync,
} from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { stateDir, telemetryDir, claudeDir, tailRecords, writeTextAtomic, appendHookTimingRows, stateRootPath, queueSafe } from './context.mjs';
import { prunePromptCacheFiles } from './prompt-cache.mjs';
import { resolveAgentTranscript, drainQueueFile } from './runaway.mjs';
import { parseStatus, lastAssistantText } from './status-line.mjs';
import { crossSessionSenders, startsWithCrossSessionMessage, TAGS } from './cross-session.mjs';

export const LIVE_WINDOW_MS = 2 * 3600 * 1000;
export const MAX_LISTED = 6;
export const OVERDUE_DEFAULT_MINUTES = 22;
const STATE_TTL_MS = 7 * 86400000;
// A start with no stop is a zombie once its subagent transcript has been idle
// this long (a crash, a resume, an interrupt at a permission prompt), or, when
// no transcript can be found, once it is this old.
export const WORKER_IDLE_MS = 15 * 60000;
export const WORKER_MAX_AGE_MS = 6 * 3600000;
// A worker whose last record is a tool_use with no result yet is blocked in one tool
// call (a test gate, a foreground Agent), not dead: it stays live up to this cap.
export const WORKER_OPEN_CALL_MS = 90 * 60000;
const PRUNE_EVERY_MS = 3600000;
const TELEMETRY_TAIL_BYTES = 256 * 1024;

const safe = (s) => String(s || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
const slugify = (p) => String(p || '').replace(/[^A-Za-z0-9]/g, '-');

function sub(name) {
  const d = join(stateDir(), name);
  mkdirSync(d, { recursive: true });
  return d;
}

function markerPath(dirName, sessionId, key) {
  const dir = join(sub(dirName), safe(sessionId));
  const h = createHash('sha1').update(String(key)).digest('hex').slice(0, 16);
  return { dir, file: join(dir, `${safe(key).slice(0, 40)}-${h}.seen`) };
}

export function hasClaim(dirName, sessionId, key) {
  try { return existsSync(markerPath(dirName, sessionId, key).file); } catch { return false; }
}

// Exclusive create: true for the one process that creates the marker.
export function claimOnce(dirName, sessionId, key) {
  try {
    const { dir, file } = markerPath(dirName, sessionId, key);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, '', { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

function pruneOld(dirName) {
  try {
    const dir = sub(dirName);
    const now = Date.now();
    for (const n of readdirSync(dir)) {
      const f = join(dir, n);
      try { if (now - statSync(f).mtimeMs > STATE_TTL_MS) rmSync(f, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  } catch { /* best effort */ }
}

// --- Worker ledger -----------------------------------------------------------
export function ledgerFile(sessionId) {
  return join(sub('worker-ledger'), `${safe(sessionId)}.jsonl`);
}

export function ledgerWrite(sessionId, ev, p, now = Date.now(), extra = {}) {
  if (!sessionId || !p || !p.agent_id) return;
  appendFileSync(ledgerFile(sessionId), `${JSON.stringify({
    at: new Date(now).toISOString(), ev, agent_id: String(p.agent_id), agent_type: p.agent_type || null, ...extra,
  })}\n`);
  pruneState(now);
}

// A stopped worker's final STATUS word (done | blocked | partial), or null when its last
// message has no STATUS line. Payload text first, else a bounded tail read of the agent
// transcript. Only the three-word status is stored, never message text.
export function workerStatus(p) {
  let text = p && typeof p.last_assistant_message === 'string' ? p.last_assistant_message : '';
  if (!text.trim()) { try { text = lastAssistantText(resolveAgentTranscript(p)); } catch { text = ''; } }
  return parseStatus(text);
}

// Drop state files older than a week. Runs from any ledger event and from
// session start, at most once an hour (a stamp file's mtime is the throttle).
export function pruneState(now = Date.now()) {
  try {
    const gate = join(stateDir(), 'advisory-prune.stamp');
    try { if (now - statSync(gate).mtimeMs < PRUNE_EVERY_MS) return; } catch { /* first run */ }
    writeFileSync(gate, String(now));
    for (const d of ['worker-ledger', 'peer-warned', 'peer-known', 'overdue-flagged', 'live-sessions', 'keep-warm', 'keep-warm-told', 'event-turn-told', 'interrupted-told', 'interrupted-scan', 'interrupt-events', 'agent-name-index']) pruneOld(d);
    prunePromptCacheFiles(STATE_TTL_MS, { now });
  } catch { /* best effort */ }
}

// PostToolUse TaskStop: tool_input.task_id is the agent id of a background
// subagent (verified against live transcripts: the id equals the subagent
// transcript file name and the ledger agent_id; shell tasks also use TaskStop
// with ids that are not in the ledger and are ignored here). SubagentStop does
// not reliably follow a TaskStop, so write the stop row here.
export function taskStopWrite(p, now = Date.now()) {
  if (!p || !p.session_id) return false;
  const resp = (p.tool_response && typeof p.tool_response === 'object') ? p.tool_response : {};
  if (resp.success === false || resp.error) return false;
  // TaskStop takes a worker's name or its agent id; the result carries the agent id.
  // Try the result id, the input as an id, then the input as a name (sidecar names).
  const workers = readWorkers(p.session_id, { now: 0 });
  const given = String((p.tool_input || {}).task_id || '').trim();
  const cands = [String(resp.task_id || '').trim(), given].filter(Boolean);
  const isRunning = (c) => workers.has(c) && workers.get(c).running;
  let id = cands.find(isRunning);
  if (!id && given && p.transcript_path) {
    // Only a running worker can be the answer, so only the sidecars of running workers are read (0.36.6; this used to read every
    // sidecar of the session). Same-named running workers are tried in id order, as the old directory listing gave them.
    try {
      const running = [...workers].filter(([, w]) => w.running).map(([i]) => i);
      const hits = [...agentNames(p.transcript_path, p.session_id, running)].filter(([, nm]) => nm === given).map(([aid]) => aid).sort();
      id = hits.find(isRunning);
    } catch { /* best effort */ }
  }
  if (!id) return false;
  const w = workers.get(id);
  ledgerWrite(p.session_id, 'stop', { agent_id: id, agent_type: w.agent_type }, now);
  return true;
}

// The subagent transcript of a worker, in the real layout or the test fixture
// layout. Null when there is none.
function subagentTranscript(transcriptPath, sessionId, id) {
  if (!transcriptPath) return null;
  const base = dirname(String(transcriptPath));
  for (const dir of [join(base, safe(sessionId), 'subagents'), join(base, 'subagents')]) {
    const f = join(dir, `agent-${safe(id)}.jsonl`);
    if (existsSync(f)) return f;
  }
  return null;
}

// Last event per agent id: Map agent_id -> { running, startedAt (ms), agent_type }.
// A start with no stop stays running only while it looks alive: its subagent
// transcript was written within WORKER_IDLE_MS, or, with no transcript found,
// it started within WORKER_MAX_AGE_MS. Crashes, resumes and interrupts at a
// permission prompt never write a stop row, so this is what ends them.
export function readWorkers(sessionId, { transcriptPath = null, now = Date.now() } = {}) {
  const out = new Map();
  if (!sessionId) return out;
  const f = join(stateDir(), 'worker-ledger', `${safe(sessionId)}.jsonl`);
  if (!existsSync(f)) return out;
  let text = '';
  try { text = readFileSync(f, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!r || !r.agent_id) continue;
    const t = Date.parse(r.at);
    if (r.ev === 'start') out.set(r.agent_id, { running: true, startedAt: t, agent_type: r.agent_type || null });
    else if (r.ev === 'stop') {
      const prev = out.get(r.agent_id);
      out.set(r.agent_id, { ...(prev || { startedAt: t, agent_type: r.agent_type || null }), running: false });
    }
  }
  for (const [id, w] of out) {
    if (!w.running) continue;
    const tf = subagentTranscript(transcriptPath, sessionId, id);
    let alive;
    if (tf) {
      // Liveness from the newest record, not the mtime (the desktop app touches idle files).
      try {
        const info = lastRecordInfo(tf);
        const last = info.ms !== null ? info.ms : statSync(tf).mtimeMs;
        const idle = now - last;
        alive = idle <= WORKER_IDLE_MS || (info.openCall && idle <= WORKER_OPEN_CALL_MS);
      } catch { alive = true; }
    }
    else alive = !Number.isFinite(w.startedAt) || now - w.startedAt <= WORKER_MAX_AGE_MS;
    if (!alive) out.set(id, { ...w, running: false });
  }
  return out;
}

// Latest spawn-telemetry start time per agent id for this session.
function telemetryStarts(sessionId) {
  const m = new Map();
  try {
    const sid = JSON.stringify(String(sessionId));
    const rows = tailRecords(join(telemetryDir(), 'subagent-starts.jsonl'), {
      bytes: TELEMETRY_TAIL_BYTES, filter: (l) => l.includes(sid),
    });
    for (const r of rows) {
      if (r.session_id !== sessionId || !r.agent_id) continue;
      const t = Date.parse(r.at);
      if (Number.isFinite(t)) m.set(r.agent_id, t);
    }
  } catch { /* fail open */ }
  return m;
}

// agent_id -> name, from the sidecars next to each subagent transcript. The
// real layout is <project>/<session>/subagents; the test-fixture layout used
// by the resume guard is <dir>/subagents.
// 0.36.5: with `ids` (an iterable of agent ids) only those sidecars are read, no directory listing: a session can hold
// thousands of them and the Agent-tool tick only needs the running workers' names. Without `ids`, every sidecar.
export function agentNames(transcriptPath, sessionId, ids = null) {
  const names = new Map();
  if (!transcriptPath) return names;
  const base = dirname(String(transcriptPath));
  const dirs = [join(base, safe(sessionId), 'subagents'), join(base, 'subagents')];
  if (ids) {
    for (const id of new Set([...ids].map(String))) {
      for (const dir of dirs) {
        for (const stem of [`agent-${safe(id)}`, safe(id)]) {
          try {
            const meta = JSON.parse(readFileSync(join(dir, `${stem}.meta.json`), 'utf8'));
            if (meta && typeof meta.name === 'string' && meta.name) names.set(id, meta.name);
          } catch { /* skip */ }
        }
      }
    }
    return names;
  }
  for (const dir of dirs) {
    let entries; try { entries = readdirSync(dir); } catch { continue; }
    for (const f of entries) {
      if (!f.endsWith('.meta.json')) continue;
      const stem = f.slice(0, -'.meta.json'.length);
      const id = stem.startsWith('agent-') ? stem.slice(6) : stem;
      try {
        const meta = JSON.parse(readFileSync(join(dir, f), 'utf8'));
        if (meta && typeof meta.name === 'string' && meta.name) names.set(id, meta.name);
      } catch { /* skip */ }
    }
  }
  return names;
}

// agent_id -> name for EVERY sidecar of the session, without re-reading the ones read before (0.36.6). A session can hold thousands
// of sidecars and each read is one slow open on a busy Windows box (about 8 ms measured, 16 s for 2000), so a full scan on every
// SendMessage timed out the hook. The index (state/agent-name-index/<session>.json: id -> name, '' for a sidecar with no name) is
// extended from one directory listing: only sidecars not yet in it are read, within `maxMs`. A sidecar is written once at spawn, so
// a cached name does not go stale. Returns { names: Map (same entries as agentNames(...) full scan), complete }: complete is false
// only when the budget ran out before every new sidecar was read (the next call carries on from where this one stopped).
export const NAME_INDEX_DIR = 'agent-name-index';
export const NAME_INDEX_BUDGET_MS = 2000;
export function agentNameIndex(transcriptPath, sessionId, { maxMs = NAME_INDEX_BUDGET_MS, now = () => Date.now() } = {}) {
  const names = new Map();
  if (!transcriptPath) return { names, complete: true };
  const base = dirname(String(transcriptPath));
  const dirs = [join(base, safe(sessionId), 'subagents'), join(base, 'subagents')];
  const file = join(sub(NAME_INDEX_DIR), `${safe(sessionId)}.json`);
  let cache = {};
  try { const j = JSON.parse(readFileSync(file, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) cache = j; } catch { /* cold */ }
  const deadline = now() + maxMs;
  const pending = [];
  const listed = new Set();
  for (const dir of dirs) {
    let entries; try { entries = readdirSync(dir); } catch { continue; }
    for (const f of entries) {
      if (!f.endsWith('.meta.json')) continue;
      const stem = f.slice(0, -'.meta.json'.length);
      const id = stem.startsWith('agent-') ? stem.slice(6) : stem;
      listed.add(id);
      if (typeof cache[id] !== 'string') pending.push([id, join(dir, f)]);
    }
  }
  let complete = true; let added = 0;
  for (const [id, f] of pending) {
    if (now() > deadline) { complete = false; break; }
    try {
      const meta = JSON.parse(readFileSync(f, 'utf8'));
      cache[id] = meta && typeof meta.name === 'string' && meta.name ? meta.name : '';
      added += 1;
    } catch { /* unreadable or half-written: tried again next call */ }
  }
  for (const id of listed) if (typeof cache[id] === 'string' && cache[id]) names.set(id, cache[id]);
  if (added) writeTextAtomic(file, JSON.stringify(cache));
  return { names, complete };
}

// --- F14 ---------------------------------------------------------------------
export function overdueNotices(p, { minutes = OVERDUE_DEFAULT_MINUTES, now = Date.now() } = {}) {
  if (!(minutes > 0)) return [];
  const workers = readWorkers(p.session_id, { transcriptPath: p.transcript_path, now });
  if (![...workers.values()].some((w) => w.running)) return [];
  const tel = telemetryStarts(p.session_id);
  let names = null;
  const out = [];
  for (const [id, w] of workers) {
    if (!w.running) continue;
    const start = tel.get(id) ?? w.startedAt;
    if (!Number.isFinite(start)) continue;
    const ran = (now - start) / 60000;
    if (!(ran > minutes)) continue;
    if (!claimOnce('overdue-flagged', p.session_id, `${id}@${start}`)) continue;
    if (!names) names = agentNames(p.transcript_path, p.session_id, [...workers].filter(([, x]) => x.running).map(([i]) => i));
    const label = names.get(id) || w.agent_type || id;
    out.push(`${label} has run ${Math.round(ran)} min, past 1.5x the 15-minute worker size. Probe its output file or worktree now and tell the operator what it is doing.`);
  }
  return out;
}

// --- Long run (0.31.50) -------------------------------------------------------
// A worker that passes the long-run mark (hooks/lib/long-run.mjs: 150 steps, then every 100) is logged to state/long-runs.jsonl by the hook
// inside the worker. A subagent hook cannot add context to its parent, so the lead hears of it HERE, in the lead's own hook, which reads that
// log: one line per worker per mark, never in the worker's context (callerIsSubagent is checked before this runs).
export const LONG_RUN_LOG = 'long-runs.jsonl';
export const LONG_RUN_NOTICE_WINDOW_MS = 6 * 3600000;
const LONG_RUN_TAIL_BYTES = 256 * 1024;

// Hook cutoff notices (lib/dispatch-run.mjs cutoffNoticeText, queued by the dispatcher's sweep into the cutoff queue, a file of its own: the
// runaway and budget notices of the lead's queue are never drained here). The lead's cutoff file for a lead payload, the agent's for a
// subagent payload, so a subagent's orphan reaches that subagent only. Called at every PostToolUse tick, so the no-notice path is one
// existsSync and nothing else. One telemetry row per notice delivered, and only for these notices.
// The queue file is named like lib/dispatch-run.mjs cutoffQueueFile (the dispatcher cannot load context.mjs before its reply, so the
// name is built twice; tests/hook-cutoff-notice.test.mjs fails when the two differ).
export function cutoffQueueFileOf(sessionId, agentId = '') {
  const base = queueSafe(sessionId);
  return join(stateRootPath(), 'state', 'runaway-queue', agentId ? `${base}.agent-${queueSafe(agentId)}.cutoff.jsonl` : `${base}.cutoff.jsonl`);
}
export function cutoffNotices(p) {
  try {
    const sid = p && p.session_id;
    if (!sid) return [];
    const agent = typeof p.agent_id === 'string' ? p.agent_id : '';
    const f = cutoffQueueFileOf(sid, agent);
    if (!existsSync(f)) return [];
    const list = drainQueueFile(f);
    if (!list.length) return [];
    const now = Date.now();
    appendHookTimingRows(list.map((text) => ({
      at: new Date(now).toISOString(), hook: 'cutoff-notice', handler: 'cutoff-notice', event: 'PostToolUse', tool: typeof p.tool_name === 'string' ? p.tool_name : null,
      call: typeof p.tool_use_id === 'string' && p.tool_use_id ? p.tool_use_id : null, session_id: String(sid), ...(agent ? { agent_id: agent } : {}),
      group: null, handlers: 0, via: 'dispatch', mode: null, outcome: 'delivered', out: true, chars: String(text).length, wall_ms: 0, t0: now, t1: now,
    })));
    return [list.slice(0, 5).join('\n') + (list.length > 5 ? `\n(+${list.length - 5} more hook cutoffs)` : '')];
  } catch { return []; }
}

export const leadLongRunText = (label, steps, minutes) =>
  `Long run: ${label} is at ${steps} steps${Number.isFinite(minutes) ? `, ${Math.max(0, Math.round(minutes))} min` : ''}. Nothing stops it.`;

export function longRunNotices(p, { now = Date.now() } = {}) {
  const sid = p && p.session_id;
  if (!sid) return [];
  const rows = tailRecords(join(stateDir(), LONG_RUN_LOG), {
    bytes: LONG_RUN_TAIL_BYTES, filter: (l) => l.includes(JSON.stringify(String(sid))),
  });
  const out = [];
  let names = null;
  for (const r of rows) {
    if (!r || r.sessionId !== sid || !r.agentId || r.kind === 'summary' || !Number.isFinite(r.steps)) continue;
    const t = Date.parse(r.ts);
    if (!Number.isFinite(t) || now - t > LONG_RUN_NOTICE_WINDOW_MS) continue;
    if (!claimOnce('long-run-told', sid, `${r.agentId}@${r.steps}`)) continue;
    if (!names) names = agentNames(p.transcript_path, sid, rows.filter((x) => x && x.agentId).map((x) => x.agentId));
    out.push(leadLongRunText(names.get(r.agentId) || r.agentType || r.agentId, r.steps, r.durationMin));
  }
  return out;
}

// SubagentStop: a worker that passed the first mark gets one summary row in the same log (the record of why it ran long, for the scout's
// listing). Called from the worker-stop event; the heavy module is loaded only when the worker really was a long run.
export async function logLongRunSummary(p) {
  try {
    if (!p || !p.agent_id) return null;
    const lr = await import('./long-run.mjs');
    if (lr.stepsSoFar(p.agent_id) < lr.LONG_RUN_FIRST) return null;
    const name = agentNames(p.transcript_path, p.session_id, [p.agent_id]).get(p.agent_id) || null;
    const row = lr.longRunSummaryRow(p, { transcript: resolveAgentTranscript(p), name });
    if (row) lr.logLongRun(row);
    return row;
  } catch { return null; }
}

// --- F10 ---------------------------------------------------------------------
const stripRef = (to) => String(to || '').trim().replace(/\s*\[[^\]]*\]\s*$/, '');

const PEER_SCAN_BYTES = 4 * 1024 * 1024;
const norm = (s) => String(s || '').trim().toLowerCase();

// Parse the known_peers option: a JSON array of names. Anything else is empty.
export function parseKnownPeers(raw) {
  try {
    const v = JSON.parse(String(raw || '').trim() || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map(norm) : [];
  } catch { return []; }
}

// Senders of cross-session messages this session has received (the `from` and
// `name` attributes), read from the tail of its transcript. A target that is in
// this set is a reply, not a stray message to a stranger.
export function receivedPeers(transcriptPath) {
  const out = new Set();
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - PEER_SCAN_BYTES);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    for (const line of buf.toString('utf8').split('\n')) {
      if (!TAGS.some((tg) => line.includes(tg))) continue;
      let rec; try { rec = JSON.parse(line); } catch { continue; }
      if (!rec || rec.type !== 'user') continue;
      const c = rec.message && rec.message.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b && b.text) || '').join('\n') : '';
      if (!startsWithCrossSessionMessage(text)) continue;
      for (const s of crossSessionSenders(text)) out.add(norm(s));
    }
  } catch { /* fail open: unknown */ } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
  return out;
}

export function peerMessageNote(p, { knownPeers = [] } = {}) {
  const to = stripRef((p.tool_input || {}).to || (p.tool_input || {}).recipient);
  if (!to || to === '*' || to.toLowerCase() === 'main') return null;
  if (knownPeers.includes(norm(to))) return null; // (b) listed in known_peers
  const workers = readWorkers(p.session_id, { transcriptPath: p.transcript_path });
  const running = [...workers].filter(([, w]) => w.running).map(([id]) => id);
  if (!running.length) return null;
  // Cheap answers first (0.36.6): an agent id of this session, or a target already warned about or known as a sender. Each is a silent
  // null with no side effect, as it was when the sidecar scan came before them.
  for (const id of workers.keys()) if (id === to) return null;
  if (hasClaim('peer-warned', p.session_id, to) || hasClaim('peer-known', p.session_id, to)) return null;
  // Own subagent by name, running or not: not a peer session. Every sidecar is consulted, through the per-session name index, so only
  // sidecars new since the last call are read. If the index could not be finished within its time budget the answer is not known:
  // stay silent (fail open) and let the next call carry on, rather than call a worker of this session a stranger.
  const { names, complete } = agentNameIndex(p.transcript_path, p.session_id);
  for (const id of workers.keys()) if (names.get(id) === to) return null;
  for (const n of names.values()) if (n === to) return null;
  if (!complete) return null;
  // (a) the target wrote to this session: sending to it is a reply.
  if (p.transcript_path && receivedPeers(p.transcript_path).has(norm(to))) { claimOnce('peer-known', p.session_id, to); return null; }
  if (!claimOnce('peer-warned', p.session_id, to)) return null;
  const list = running.map((id) => names.get(id) || workers.get(id).agent_type || id);
  return `This message goes to another session ("${to}"), not your own workers (${[...new Set(list)].join(', ')}). Fine if it is meant for a peer or coordinator; to reach a worker, use its name.`;
}

// --- F9 ----------------------------------------------------------------------
export function repoRootOf(cwd) {
  return String(cwd || '').replace(/[\\/]\.claude[\\/]worktrees[\\/].*$/i, '').replace(/[\\/]+$/, '');
}

export function parseRelated(raw) {
  if (!raw) return {};
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out = {};
    for (const [k, list] of Object.entries(v)) if (Array.isArray(list)) out[k] = list.filter((x) => typeof x === 'string' && x);
    return out;
  } catch { return {}; }
}

function readChunk(file, from, len) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, from < 0 ? size + from : from);
    const n = Math.min(len, size - start);
    if (n <= 0) return '';
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, start);
    return buf.toString('utf8');
  } catch { return ''; } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } } }
}

export function titleOf(file) {
  const tail = readChunk(file, -65536, 65536);
  let title = null;
  for (const line of tail.split('\n')) {
    if (!line.includes('"custom-title"')) continue;
    try { const r = JSON.parse(line); if (r.type === 'custom-title' && r.customTitle) title = String(r.customTitle); } catch { /* torn */ }
  }
  if (title) return title.slice(0, 60);
  const head = readChunk(file, 0, 65536);
  for (const line of head.split('\n')) {
    if (!line.includes('"type":"user"')) continue;
    try {
      const r = JSON.parse(line);
      if (r.type !== 'user') continue;
      const c = r.message && r.message.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((b) => b && b.type === 'text') || {}).text : '';
      const t = String(text || '').replace(/\s+/g, ' ').trim();
      if (t && !t.startsWith('<')) return t.slice(0, 60);
    } catch { /* torn */ }
  }
  return null;
}

// Newest record timestamp in the file tail, ms; null if none found. The mtime alone
// is not proof of life: the desktop app and orphaned CLIs touch idle transcripts.
export function lastRecordMs(file) {
  for (const len of [65536, 1048576]) { // second pass for a giant last record
    const lines = readChunk(file, -len, len).split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = /"timestamp":"([^"]+)"/.exec(lines[i]);
      if (m) { const t = Date.parse(m[1]); if (Number.isFinite(t)) return t; }
    }
  }
  return null;
}

// Newest record's time (ms, or null) and whether that record is an assistant tool_use
// that has no result yet (the worker is blocked inside a tool call).
export function lastRecordInfo(file) {
  const ms = lastRecordMs(file);
  let openCall = false;
  for (const len of [65536, 1048576]) {
    const lines = readChunk(file, -len, len).split(String.fromCharCode(10));
    let found = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i].trim();
      if (!l) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      found = true;
      const c = r && r.message && r.message.content;
      openCall = !!(r && r.type === 'assistant' && Array.isArray(c) && c.some((b) => b && b.type === 'tool_use'));
      break;
    }
    if (found) break;
  }
  return { ms, openCall };
}

function ageOf(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}

// Live sessions other than this one: [{ id, file, repo, mtime }] newest first.
export function liveSessions({ sessionId, cwd, related = {}, now = Date.now() }) {
  const root = repoRootOf(cwd);
  if (!root) return [];
  const repo = basename(root);
  const mine = slugify(root);
  const relSlugs = new Map((related[repo] || []).map((n) => [slugify(n), n]));
  const projects = join(claudeDir(), 'projects');
  let dirs; try { dirs = readdirSync(projects); } catch { return []; }
  const found = [];
  for (const d of dirs) {
    const base = d.replace(/--claude-worktrees-.*$/i, '');
    let label = null;
    if (base === mine) label = repo;
    else for (const [slug, name] of relSlugs) if (base === slug || base.endsWith(`-${slug}`)) { label = name; break; }
    if (!label) continue;
    let files; try { files = readdirSync(join(projects, d)); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const id = f.slice(0, -6);
      if (id === sessionId) continue;
      const file = join(projects, d, f);
      let m; try { m = statSync(file).mtimeMs; } catch { continue; }
      if (now - m > LIVE_WINDOW_MS) continue; // cheap pre-filter
      const last = lastRecordMs(file);
      if (last === null || now - last > LIVE_WINDOW_MS) continue;
      found.push({ id, file, repo: label, mtime: last }); // mtime field = last record time
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime);
}

// mode 'start' always reports a non-empty set; 'change' only when the set of
// ids differs from the last one reported for this session.
export function liveSessionsNote(p, { related, mode, now = Date.now() }) {
  const live = liveSessions({ sessionId: p.session_id, cwd: p.cwd || process.cwd(), related, now });
  const sig = live.map((s) => s.id).sort().join(',');
  const f = join(sub('live-sessions'), `${safe(p.session_id)}.sig`);
  let prev = null; try { prev = readFileSync(f, 'utf8'); } catch { /* none */ }
  if (prev !== sig) { try { writeFileSync(f, sig); } catch { /* ignore */ } }
  if (!live.length) return null;
  if (mode === 'change' && prev === sig) return null;
  const shown = live.slice(0, MAX_LISTED).map((s) => `"${titleOf(s.file) || s.id.slice(0, 8)}" (${s.repo}, ${ageOf(now - s.mtime)})`);
  const more = live.length > MAX_LISTED ? ` (+${live.length - MAX_LISTED} more)` : '';
  return `Other live sessions (last 2 h): ${shown.join(', ')}${more}. Before you change something one of them works on or depends on (a routine, a design, a shared file), message it and say what changes.`;
}
