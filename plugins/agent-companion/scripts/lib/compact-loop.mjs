// One note for a session that keeps auto-compacting, and the record behind it. hooks/checkpoint-trigger.mjs calls
// recordCompaction() at PreCompact (the only event that says whether the compaction is automatic or manual) and
// loopNote() at SessionStart(compact), where text can reach the agent. State is one small file per session, so a new
// session starts at zero; telemetry/compactions.jsonl is the record the usage metric reads.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { opt, appendLog, stateDir } from '../../hooks/lib/context.mjs';

export const LOOP_COUNT = 3;
export const LOOP_WINDOW_MS = 3600 * 1000;
export const QUIET_HOURS_DEFAULT = 4;
export const COMPACTIONS_LOG = 'compactions.jsonl';

const safeSid = (sid) => String(sid).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
export const loopStatePath = (sid) => join(stateDir(), 'compact-loop', `${safeSid(sid)}.json`);

function readState(sid) {
  try {
    const s = JSON.parse(readFileSync(loopStatePath(sid), 'utf8'));
    return { auto: Array.isArray(s.auto) ? s.auto.filter(Number.isFinite) : [], last: s.last, notedAt: Number(s.notedAt) || 0 };
  } catch { return { auto: [], last: null, notedAt: 0 }; }
}

function writeState(sid, s) {
  const p = loopStatePath(sid);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(s));
}

export function recordCompaction(sid, trigger, now = Date.now()) {
  if (!sid) return;
  const kind = trigger === 'manual' ? 'manual' : 'auto';
  appendLog(COMPACTIONS_LOG, { at: new Date(now).toISOString(), session_id: sid, trigger: kind });
  const s = readState(sid);
  s.auto = s.auto.filter((t) => now - t < LOOP_WINDOW_MS);
  if (kind === 'auto') s.auto.push(now);
  s.last = kind;
  writeState(sid, s);
}

export const noteText = (n) => `[agent-companion] This session has auto-compacted ${n} times in the last hour. What each reload puts back (loaded skills, the summary, tool and agent listings, instructions) takes most of the window, and screenshots and large reads in this session fill the rest. Move computer use and large reads to a short-lived worker that returns text, and load only the skills and tools the current step needs.`;

// The note, or null. Marks the session as told, so at most one goes out per quiet window.
export function loopNote(sid, now = Date.now()) {
  if (!sid) return null;
  const hours = Number(opt('compact_loop_note_hours', QUIET_HOURS_DEFAULT));
  if (!(hours > 0)) return null;
  const s = readState(sid);
  if (s.last !== 'auto') return null;
  const n = s.auto.filter((t) => now - t < LOOP_WINDOW_MS).length;
  if (n < LOOP_COUNT || (s.notedAt && now - s.notedAt < hours * 3600 * 1000)) return null;
  s.notedAt = now;
  writeState(sid, s);
  return noteText(n);
}
