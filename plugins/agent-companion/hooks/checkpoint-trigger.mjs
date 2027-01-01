// Session checkpoint triggers. One entry, four events (told apart by --event):
//   prompt      UserPromptSubmit: a whole-line "CHECKPOINT: account switch (session-sync)" asks the main session to run
//               the checkpoint skill (additionalContext, about 60 tokens)
//   chapter     PostToolUse mark_chapter: a phase-boundary nudge, debounced by the marker's age
//   precompact  PreCompact: writes a fresh record and refreshes the marker with no model step (option checkpoint_auto_precompact),
//               then prints one stdout line pointing the summary at the marker and the state file
//   compact     SessionStart(compact): re-inject the marker's pointers and the tail of its state file, only when the
//               marker's first file is a SESSION-STATE.md (otherwise nothing; the last-compaction time is still kept)
// The two compaction events also carry the note for a session that keeps auto-compacting (scripts/lib/compact-loop.mjs),
// which has its own option and works with checkpoint off.
// Main session only. Fails open: any error is silence (exit 0, no output). The marker contract and the helpers live in
// scripts/lib/checkpoint.mjs; docs/CHECKPOINT.md (stage 3) describes the whole flow.
//
// Options: checkpoint (default true), checkpoint_auto_precompact (true), checkpoint_phase_min_minutes (20), checkpoint_reinject_chars (3000, ceiling 9000).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readStdin, opt, passthrough, sessionIsSubagent } from './lib/context.mjs';
import { parseTrigger, readMarker, markerPath, autoPrecompact, writeLastCompact } from '../scripts/lib/checkpoint.mjs';
import { pendingCompaction, recordPending, loopNote } from '../scripts/lib/compact-loop.mjs';

const REINJECT_DEFAULT = 3000;
const REINJECT_CEILING = 9000;
const MARKER_MAX_AGE_MS = 24 * 3600 * 1000;
const PROMPT_SCAN_BYTES = 64 * 1024;
const INJECT_TOTAL_MAX = 9800; // Claude Code caps hook context at 10,000 characters
const INJECT_MAX_FILES = 10;
const INJECT_PATH_MAX = 200;
// The script the skill runs, resolved from this hook's own location, so the nudge works on any install.
const SCRIPT = fileURLToPath(new URL('../scripts/checkpoint.mjs', import.meta.url));

function eventArg() {
  const i = process.argv.indexOf('--event');
  return i >= 0 ? String(process.argv[i + 1] || '') : '';
}

function emit(hookEventName, text) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } }));
  process.exit(0);
}

const isStateFile = (f) => String(f).split(/[\\/]/).pop().toLowerCase() === 'session-state.md';

const ageMs = (m) => {
  const t = Date.parse(m && m.at);
  return Number.isFinite(t) ? Date.now() - t : Infinity;
};

function onPrompt(p) {
  if (sessionIsSubagent(p)) return;
  const prompt = typeof p.prompt === 'string' ? p.prompt.slice(0, PROMPT_SCAN_BYTES) : '';
  if (parseTrigger(prompt) !== 'account-switch') return;
  const sid = String(p.session_id || '');
  const tp = typeof p.transcript_path === 'string' ? p.transcript_path : '';
  emit('UserPromptSubmit',
    `[agent-companion] CHECKPOINT requested by session-sync (reason account-switch). Run the checkpoint skill now, before other work: session ${sid}, transcript ${tp}, checkpoint.mjs at ${SCRIPT} (use this path as the skill's script). End with its CHECKPOINT and COMPACT lines.`);
}

function onChapter(p) {
  if (sessionIsSubagent(p)) return;
  if (!/^mcp__ccd_session__mark_chapter$/.test(String(p.tool_name || ''))) return;
  const sid = String(p.session_id || '');
  if (!sid) return;
  const min = Number(opt('checkpoint_phase_min_minutes', 20));
  const m = readMarker(sid);
  if (m && ageMs(m) < (Number.isFinite(min) ? min : 20) * 60000) return;
  emit('PostToolUse',
    `[agent-companion] Phase boundary: run the checkpoint skill (reason phase-boundary, session ${sid}, checkpoint.mjs at ${SCRIPT}).`);
}

function onPrecompact(p) {
  if (sessionIsSubagent(p)) return;
  const sid = String(p.session_id || '');
  if (sid && opt('checkpoint_auto_precompact', true)) {
    try {
      const tp = typeof p.transcript_path === 'string' ? p.transcript_path : '';
      autoPrecompact({ sid, cwd: typeof p.cwd === 'string' && p.cwd ? p.cwd : undefined, transcript: tp || undefined });
    } catch { /* fail open: the old marker stays */ }
  }
  const m = sid ? readMarker(sid) : null;
  if (!m || !Array.isArray(m.files) || !m.files.length) return;
  const kind = String(m.files[0]).toLowerCase().endsWith('session-state.md') ? 'state file' : 'record';
  process.stdout.write(`Keep verbatim in the summary: session checkpoint ${markerPath(sid)} (written ${m.at}); ${kind} ${m.files[0]}.\n`);
  process.exit(0);
}

function checkpointText(p) {
  const sid = String(p.session_id || '');
  // A compaction really happened: only now does "since the last compaction" move (a PreCompact
  // that failed or was cancelled must not downgrade a model-run marker).
  if (sid) writeLastCompact(sid);
  const m = sid ? readMarker(sid) : null;
  if (!m || !Array.isArray(m.files) || !m.files.length) return;
  if (ageMs(m) > MARKER_MAX_AGE_MS) return;
  // Text goes back only when the first file is a SESSION-STATE.md (by file name, any folder, slash or case).
  // The automatic record is already covered by the summary: sending it back was never read.
  if (!isStateFile(m.files[0])) return;
  let cap = Number(opt('checkpoint_reinject_chars', REINJECT_DEFAULT));
  if (!Number.isFinite(cap) || cap <= 0) cap = REINJECT_DEFAULT;
  cap = Math.min(cap, REINJECT_CEILING);
  const lines = [`[agent-companion: checkpoint ${m.at}, reason ${m.reason}] Durable state was offloaded before this compaction:`];
  const short = (f) => { const t = String(f); return t.length > INJECT_PATH_MAX ? `${t.slice(0, INJECT_PATH_MAX)}...` : t; };
  for (const f of m.files.slice(0, INJECT_MAX_FILES)) lines.push(`- ${short(f)}`);
  if (m.files.length > INJECT_MAX_FILES) lines.push(`- ... and ${m.files.length - INJECT_MAX_FILES} more`);
  try {
    const text = readFileSync(String(m.files[0]), 'utf8');
    if (text.trim()) {
      // The whole injection stays under INJECT_TOTAL_MAX: the tail gets what the pointers leave.
      const used = lines.join('\n').length + 80 + INJECT_PATH_MAX;
      const room = Math.max(0, Math.min(cap, INJECT_TOTAL_MAX - used));
      const tail = text.length > room ? text.slice(text.length - room) : text;
      if (tail) lines.push(`--- ${short(m.files[0])} (SESSION-STATE, last ${tail.length} chars) ---`, tail);
    }
  } catch { /* pointers only */ }
  return lines.join('\n');
}

function onCompact(p, checkpoint) {
  if (sessionIsSubagent(p)) return;
  if (p.source !== undefined && p.source !== 'compact') return;
  let text;
  try { text = checkpoint ? checkpointText(p) : undefined; } catch { /* the note still goes out */ }
  let note;
  try { recordPending(String(p.session_id || '')); } catch { /* fail open */ }
  try { note = loopNote(String(p.session_id || '')); } catch { /* fail open */ }
  const both = [text, note].filter(Boolean).join('\n\n');
  if (both) emit('SessionStart', both);
}

try {
  const p = readStdin();
  if (p && typeof p === 'object') {
    const ev = eventArg();
    const checkpoint = opt('checkpoint', true);
    if (ev === 'precompact' && !sessionIsSubagent(p)) {
      try { pendingCompaction(String(p.session_id || ''), p.trigger); } catch { /* fail open */ }
    }
    if (ev === 'compact') onCompact(p, checkpoint);
    else if (!checkpoint) { /* nothing else to do */ }
    else if (ev === 'prompt') onPrompt(p);
    else if (ev === 'chapter') onChapter(p);
    else if (ev === 'precompact') onPrecompact(p);
  }
} catch { /* fail open */ }
passthrough();
