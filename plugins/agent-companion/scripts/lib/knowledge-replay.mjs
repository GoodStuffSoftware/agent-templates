// Knowledge replay and miss detection (0.31.92, spec section G layer 4).
//
// READ-ONLY over the local Claude Code transcripts and telemetry/knowledge-fires.jsonl. Nothing is written and
// nothing leaves the machine; prompt and tool text is matched in memory and dropped.
//
// Pipeline: extractEvents(transcript) -> expectedFires(events, kn) -> detectMisses(expected, logRows).
//
// Fire log row (leg 2 writes it): {ts, session_id, agent_id, id, trigger, channel, enforce, chars, would_deny, shadow};
// agent_id is empty for the main thread. A log row and an expected fire are the same fact when (session, agent, id)
// agree: the hooks fire a `once` record once per (session, agent), so the comparison is per key, not per event.

import { existsSync, readFileSync } from 'node:fs';
import { readLinesCounted, unreadNote } from './read-lines.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { telemetryDir } from '../../hooks/lib/context.mjs';
import { openKnowledge, matchKnowledge } from '../../hooks/lib/knowledge-match.mjs';
import { userOwnText, isEventTurn } from '../../hooks/lib/rules.mjs';
import { buildEvent, buildSpawnEvent } from '../../hooks/lib/knowledge-hook.mjs';
import { loadUserPatterns, scoreFrustration } from '../../hooks/lib/knowledge-capture.mjs';
import { transcriptsRoot, discoverTranscripts } from './transcripts.mjs';
import { parseWindow, readJsonl } from './knowledge-cost.mjs';

export const MISS_REASONS = ['hook-not-registered', 'stale-installed-copy', 'subagent-path', 'scope-filter', 'timeout'];
export const GATE_MIN_HOURS = 24;
const RESULT_MAX = 4000;
const EVENT_TURN_TEXT_MAX = 20000; // the same cap the live hook puts on an event turn's text (hooks/lib/knowledge-hook.mjs knowledgePrompt)
// hooks/hooks.json lists the dispatcher entries only (no matchers); the per-handler matchers live in hooks/handlers.json.
const HANDLERS_JSON = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks', 'handlers.json');

const textOf = (c) => {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((b) => (typeof b === 'string' ? b : b?.type === 'text' ? b.text || '' : '')).join('\n');
};
const isToolResultOnly = (c) => Array.isArray(c) && c.length > 0 && c.every((b) => b?.type === 'tool_result');

// Stream one transcript into events (matcher input plus ts). Every event is built by the hook's own builder (buildEvent, from a
// payload shaped like the hook's: session id, cwd, agent id and type), so isSubagent, the project name and the agent id agree
// with what the hook matched. Channels: session-start (once per main transcript, at its first line), prompt and event-turn (the
// operator's turns, lead only), frustration (a prompt the capture detector scores as fired), before-tool for every tool_use,
// after-tool for its tool_result, and spawn for an Agent call (the spawner's payload, like the spawn guard's).
// unread: an array that collects { file, why } for a transcript that could not be read to its end (the events read before the error stand).
export async function extractEvents(entry, { sinceMs = -Infinity, unread, chunkBytes } = {}) {
  const events = [];
  const pending = new Map(); // tool_use id -> {tool, args}
  const isSub = entry.kind === 'subagent';
  const user = loadUserPatterns();
  let cwd = '';
  let startStamp; // undefined = no line yet; null = a first line without a timestamp
  let startCwd = '';
  const payload = () => ({ session_id: entry.sessionId, cwd, agent_id: entry.agentId || undefined, agent_type: entry.agentType });
  const make = (stamp, extra) => ({ ...buildEvent(payload(), extra), ts: stamp });
  let first = true;
  {
    for (let line of readLinesCounted(entry.path, { unread, chunkBytes })) {
      if (first) { first = false; if (line.charCodeAt(0) === 0xfeff) line = line.slice(1); }
      if (!line) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      const ts = Date.parse(r?.timestamp);
      const stamp = Number.isFinite(ts) ? ts : null;
      if (typeof r?.cwd === 'string' && r.cwd) cwd = r.cwd;
      if (startStamp === undefined) startStamp = stamp;
      if (!startCwd && cwd) startCwd = cwd;
      const inWindow = stamp == null || stamp >= sinceMs;
      const content = r?.message?.content;
      if (r?.type === 'user') {
        if (r.isMeta) continue;
        if (isToolResultOnly(content)) {
          for (const b of content) {
            const p = pending.get(b.tool_use_id);
            if (!p || !inWindow) continue;
            pending.delete(b.tool_use_id);
            events.push(make(stamp, { channel: 'after-tool', tool: p.tool, args: p.args, result: textOf(b.content).slice(0, RESULT_MAX) }));
          }
        } else if (!isSub && inWindow) {
          const raw = textOf(content);
          if (isEventTurn(raw)) { events.push(make(stamp, { channel: 'event-turn', text: raw.slice(0, EVENT_TURN_TEXT_MAX) })); continue; }
          const text = userOwnText(raw);
          if (!text.trim()) continue;
          events.push(make(stamp, { channel: 'prompt', text }));
          if (!/^\s*</.test(raw) && scoreFrustration(raw, user).fired) events.push(make(stamp, { channel: 'frustration', text }));
        }
      } else if (r?.type === 'assistant' && Array.isArray(content)) {
        for (const b of content) {
          if (b?.type !== 'tool_use') continue;
          const args = b.input && typeof b.input === 'object' ? b.input : {};
          pending.set(b.id, { tool: b.name, args });
          if (!inWindow) continue;
          events.push(make(stamp, { channel: 'before-tool', tool: b.name, args }));
          if (b.name === 'Agent' || b.name === 'Task') {
            const brief = String(args.prompt || '');
            const role = /^\s*ROLE:\s*([\w-]+)/im.exec(brief)?.[1]?.toLowerCase() || '';
            events.push({ ...buildSpawnEvent(payload(), brief, role), ts: stamp });
          }
        }
      }
    }
  }
  if (!isSub && startStamp !== undefined && (startStamp == null || startStamp >= sinceMs)) {
    const saved = cwd; cwd = startCwd;
    events.unshift(make(startStamp, { channel: 'session-start' }));
    cwd = saved;
  }
  return events;
}

// Events -> the fires the module would produce, once per (session, agent, id) unless the record repeats.
export function expectedFires(events, kn) {
  const out = [];
  const seen = new Set();
  for (const ev of events) {
    const { fires, shadow } = matchKnowledge(ev, kn, { now: ev.ts ?? undefined });
    for (const f of [...fires.map((x) => [x, false]), ...shadow.map((x) => [x, true])]) {
      const [fire, isShadow] = f;
      const key = `${ev.sessionId}|${ev.agentId || ''}|${fire.id}`;
      const every = fire.repeat === 'every';
      if (!every && seen.has(key)) continue;
      seen.add(key);
      out.push({ ts: ev.ts, session_id: ev.sessionId, agent_id: ev.agentId || '', id: fire.id, channel: fire.channel, tool: ev.tool || '', shadow: isShadow, scope_level: fire.record?.scope?.level || 'global' });
    }
  }
  return out;
}

// Which hook events register for a tool name, from the handler registry hooks/handlers.json (rows of {event, matcher?}).
// A row with no matcher covers every tool. A file in the old hooks.json shape ({hooks: {Event: [{matcher?, hooks}]}}) is
// still read, so a pre-dispatcher copy keeps working.
export function loadRegistration(file = HANDLERS_JSON) {
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    const compile = (list) => list.map((e) => (e.matcher == null || e.matcher === '' ? null : new RegExp(e.matcher)));
    if (Array.isArray(doc)) {
      const rowsOf = (event) => doc.filter((r) => r.event === event);
      return { 'before-tool': compile(rowsOf('PreToolUse')), 'after-tool': compile(rowsOf('PostToolUse')) };
    }
    const hooks = doc.hooks || {};
    return { 'before-tool': compile(hooks.PreToolUse || []), 'after-tool': compile(hooks.PostToolUse || []) };
  } catch { return null; }
}
export function toolRegistered(reg, channel, tool) {
  const list = reg?.[channel];
  if (!list) return true; // unknown: do not blame registration
  if (!list.length) return false;
  return list.some((re) => re === null || re.test(tool || ''));
}

const keyOf = (sid, aid, id) => `${sid}|${aid || ''}|${id}`;

// Compare expected fires with the log. Expected fires earlier than the first log row are skipped (the log did not
// exist yet); everything else absent from the log is a miss with a reason class.
export function detectMisses(expected, logRows, { registration = null } = {}) {
  const rows = logRows.map((r) => ({ ...r, _ts: Date.parse(r.ts ?? r.at), session_id: r.session_id ?? r.session, agent_id: r.agent_id ?? r.agent ?? '' }));
  const firstLog = rows.reduce((m, r) => (Number.isFinite(r._ts) ? Math.min(m, r._ts) : m), Infinity);
  const logKeys = new Set(rows.map((r) => keyOf(r.session_id, r.agent_id, r.id)));
  const sessionsLogged = new Set(rows.map((r) => r.session_id));
  const agentsLogged = new Set(rows.map((r) => `${r.session_id}|${r.agent_id}`));
  const expectedKeys = new Set(expected.map((e) => keyOf(e.session_id, e.agent_id, e.id)));
  const misses = []; const matched = []; let skippedBeforeLog = 0;
  for (const e of expected) {
    if (e.ts != null && e.ts < firstLog) { skippedBeforeLog += 1; continue; }
    if (logKeys.has(keyOf(e.session_id, e.agent_id, e.id))) { matched.push(e); continue; }
    let reason;
    if ((e.channel === 'before-tool' || e.channel === 'after-tool') && registration && !toolRegistered(registration, e.channel, e.tool)) reason = 'hook-not-registered';
    else if (!sessionsLogged.has(e.session_id)) reason = 'stale-installed-copy';
    else if (e.agent_id && !agentsLogged.has(`${e.session_id}|${e.agent_id}`)) reason = 'subagent-path';
    else if (e.scope_level !== 'global') reason = 'scope-filter';
    else reason = 'timeout';
    misses.push({ ...e, reason });
  }
  const extras = rows.filter((r) => !expectedKeys.has(keyOf(r.session_id, r.agent_id, r.id)))
    .map((r) => ({ ts: r.ts ?? r.at, session_id: r.session_id, agent_id: r.agent_id, id: r.id, channel: r.channel }));
  const byReason = {};
  for (const m of misses) byReason[m.reason] = (byReason[m.reason] || 0) + 1;
  return { misses, extras, matched: matched.length, skipped_before_log: skippedBeforeLog, by_reason: byReason };
}

// The whole replay. Options (all injectable for tests): root (transcripts dir), file (fires log), kn, registration.
export async function replay({ since = '7d', root, file, kn, registration, maxFiles, minHours = GATE_MIN_HOURS } = {}) {
  const { sinceMs } = parseWindow(since);
  const path = file || join(telemetryDir(), 'knowledge-fires.jsonl');
  const logPresent = existsSync(path);
  const knowledge = kn || (await openKnowledge());
  const found = discoverTranscripts(transcriptsRoot(root), { sinceMs, maxFiles: maxFiles ?? Infinity, main: true, subagents: true, workflows: false });
  const entries = Array.isArray(found) ? found : found.files || [];
  const events = [];
  const unread = [];
  for (const e of entries) events.push(...(await extractEvents(e, { sinceMs, unread })));
  const stamps = events.map((e) => e.ts).filter((t) => t != null);
  const spanHours = stamps.length ? (Math.max(...stamps) - Math.min(...stamps)) / 3_600_000 : 0;
  const byChannel = {};
  for (const e of events) byChannel[e.channel] = (byChannel[e.channel] || 0) + 1;
  const expected = expectedFires(events, knowledge);
  const logRows = logPresent ? readJsonl(path, unread).filter((r) => !(Date.parse(r.ts ?? r.at) < sinceMs)) : [];
  const res = detectMisses(expected, logRows, { registration: registration === undefined ? loadRegistration() : registration });
  const note = unreadNote(unread);
  const gate = !logPresent ? { pass: false, reason: 'knowledge-fires.jsonl is absent (shadow mode has not written it yet)' }
    : unread.length ? { pass: false, reason: `${note}; the replay is incomplete` }
    : spanHours < minHours ? { pass: false, reason: `replay covers ${spanHours.toFixed(1)}h of transcripts, the gate needs at least ${minHours}h` }
      : res.misses.length ? { pass: false, reason: `${res.misses.length} miss(es)` } : { pass: true, reason: 'zero misses over the window' };
  return {
    ...(unread.length ? { files_unread: unread.map((u) => ({ file: u.file, why: u.why })), unread_note: note } : {}),
    kind: 'knowledge-replay', window: { since }, files_read: entries.length, events: events.length, events_by_channel: byChannel, span_hours: Math.round(spanHours * 10) / 10,
    expected: expected.length, log_rows: logRows.length, matched: res.matched, skipped_before_log: res.skipped_before_log,
    misses: res.misses, extras: res.extras, by_reason: res.by_reason, gate,
  };
}
