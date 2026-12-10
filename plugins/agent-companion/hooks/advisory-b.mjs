// Advisory notes for a lead session: live sessions (F9), peer-message warning
// (F10), overdue worker (F14), shared resources line (resource queue), keep-warm (lib/keep-warm.mjs), long-run line (longRunNotices). Logic in lib/advisory-b.mjs. Never blocks, adds
// no tokens unless a note fires, starts no child process (except the detached, hidden code-graph kick when that opt-in option is on), fails open.
//   --event session-start   F9 (SessionStart)
//   --event user-prompt     F9 when the set changed, F14 (UserPromptSubmit)
//   --event tick            F14 (PostToolUse, any tool)
//   --event send            F10 (PreToolUse SendMessage)
//   --event worker-start | worker-stop   ledger (SubagentStart / SubagentStop)
//   --event task-stop       ledger stop row (PostToolUse TaskStop)

import { readStdin, opt, passthrough, callerIsSubagent, sessionIsSubagent, isCloudSession } from './lib/context.mjs';
import { briefLedgerFields } from './lib/redo-alert.mjs';
import { knowledgeSessionStart, knowledgePrompt, knowledgeAfterTool } from './lib/knowledge-hook.mjs';
import { sharedResourcesNote, ensureLauncher, capacityNote } from './lib/resource-line.mjs';
import { keepWarmToolNote, keepWarmPingNote, KEEP_WARM_MAX_DEFAULT_MIN } from './lib/keep-warm.mjs';
import {
  ledgerWrite, workerStatus, taskStopWrite, pruneState, overdueNotices, longRunNotices, cutoffNotices, logLongRunSummary, peerMessageNote, parseKnownPeers, liveSessionsNote, parseRelated, OVERDUE_DEFAULT_MINUTES,
} from './lib/advisory-b.mjs';

const i = process.argv.indexOf('--event');
const EVENT = i >= 0 ? process.argv[i + 1] : '';

function emit(hookEventName, text) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } }));
  process.exit(0);
}

try {
  const p = readStdin();
  const wantF14 = opt('overdue_worker_warning', true) && opt('overdue_worker_minutes', OVERDUE_DEFAULT_MINUTES) > 0;
  const wantF10 = opt('peer_message_warning', true);
  const wantF9 = opt('live_sessions', true);

  if (EVENT === 'worker-start' || EVENT === 'worker-stop') {
    if (EVENT === 'worker-stop') await logLongRunSummary(p); // the "why" row of a worker that passed the long-run mark (lib/long-run.mjs)
    if (wantF14 || wantF10) {
      if (EVENT === 'worker-start') ledgerWrite(p.session_id, 'start', p);
      else ledgerWrite(p.session_id, 'stop', p, Date.now(), { status: workerStatus(p), ...briefLedgerFields(p) });
    }
    passthrough();
  }
  if (EVENT === 'task-stop') {
    if (wantF14 || wantF10) taskStopWrite(p);
    passthrough();
  }
  // Knowledge action triggers (lib/knowledge-hook.mjs, docs/KNOWLEDGE.md section B): the after-tool channel also covers subagents.
  const kn = EVENT === 'tick' ? await knowledgeAfterTool(p) : EVENT === 'user-prompt' ? await knowledgePrompt(p) : EVENT === 'session-start' && !callerIsSubagent(p) ? (await knowledgeSessionStart(p)).context : '';
  // Hook cutoff notice (the dispatcher's sweep queues it when Claude Code killed a PreToolUse dispatcher and the call ran unchecked): delivered
  // once at the next tool of the same session and agent, in the lead and in a subagent. No notice queued costs one existsSync.
  const cut = EVENT === 'tick' ? cutoffNotices(p) : [];
  if (callerIsSubagent(p)) { const t = [kn, ...cut].filter(Boolean).join('\n'); if (t) emit('PostToolUse', t); passthrough(); }

  if (EVENT === 'send') {
    if (!wantF10) passthrough();
    const note = peerMessageNote(p, { knownPeers: parseKnownPeers(opt('known_peers', '')) });
    if (note) emit('PreToolUse', note);
    passthrough();
  }
  if (EVENT === 'tick' || EVENT === 'user-prompt' || EVENT === 'session-start') {
    if (EVENT === 'session-start') pruneState();
    const parts = [];
    // Keep-warm: while background helpers run, the lead is told to arm one wakeup inside its cache window
    // (after a background spawn) and, at each ping, whether to re-arm. Lead only; one small state file.
    // Not in a cloud session: a cloud run is a short-lived sandbox, so a wakeup to keep its cache warm has no use there.
    if (opt('keep_warm', true) && !sessionIsSubagent(p) && !isCloudSession()) {
      try {
        const maxMinutes = opt('keep_warm_max_minutes', KEEP_WARM_MAX_DEFAULT_MIN);
        const engineCache = opt('keep_warm_engine_cache', true) !== false;
        const n = EVENT === 'tick' ? keepWarmToolNote(p, { maxMinutes, engineCache }) : EVENT === 'user-prompt' ? keepWarmPingNote(p, { maxMinutes, engineCache }) : null;
        if (n) parts.push(n);
      } catch { /* advisory */ }
    }
    if (EVENT !== 'tick' && wantF9 && !sessionIsSubagent(p)) {
      try {
        const n = liveSessionsNote(p, { related: parseRelated(opt('related_repos', '')), mode: EVENT === 'session-start' ? 'start' : 'change' });
        if (n) parts.push(n);
      } catch { /* advisory */ }
    }
    // The machine-wide resource queue, next to the other-sessions line: shown only
    // while something is held, queued, reserved or was just cleared. SessionStart
    // also makes sure the stable launcher path exists (idempotent).
    // Not in a cloud session: there is no shared box, and no launcher is needed (the gate is off there).
    if (EVENT !== 'tick' && opt('shared_resources_line', true) && !sessionIsSubagent(p) && !isCloudSession()) {
      try {
        if (EVENT === 'session-start') await ensureLauncher();
        const n = await sharedResourcesNote(p, { mode: EVENT === 'session-start' ? 'start' : 'change' });
        if (n) parts.push(n);
        // The capacity estimate (was the capacity-probe hook) rides on the same session-start line.
        if (EVENT === 'session-start' && p.session_id) { const c = await capacityNote(); if (c) parts.push(c); }
      } catch { /* advisory */ }
    }
    // A worker past the long-run mark (150 steps, then every 100): the lead is told once per mark. Nothing here stops anything.
    if (EVENT !== 'session-start' && !sessionIsSubagent(p)) {
      try { parts.push(...longRunNotices(p)); } catch { /* advisory */ }
    }
    if (EVENT !== 'session-start' && wantF14) {
      try { parts.push(...overdueNotices(p, { minutes: opt('overdue_worker_minutes', OVERDUE_DEFAULT_MINUTES) })); } catch { /* advisory */ }
    }
    // Code graph (opt-in, lib/code-graph-nudge.mjs): lead session start only; off costs one option read and no import.
    // While the code index is on, a repo listed in code_index_projects gets no code-graph output at all (the code index wins), not even the background kick.
    if (EVENT === 'session-start' && String(opt('code_graph', 'off')).trim().toLowerCase() === 'nudge' && !callerIsSubagent(p)) {
      try {
        const { indexActiveFor } = await import('./lib/code-index-hook.mjs');
        if (!indexActiveFor(p.cwd)) {
          const { codeGraphSessionStart } = await import('./lib/code-graph-nudge.mjs');
          const cgLine = await codeGraphSessionStart(p);
          if (cgLine) parts.push(cgLine);
        }
      } catch { /* advisory */ }
    }
    if (kn) parts.push(kn);
    parts.push(...cut);
    if (parts.length) emit({ 'session-start': 'SessionStart', 'user-prompt': 'UserPromptSubmit', tick: 'PostToolUse' }[EVENT], parts.join('\n'));
  }
} catch { /* fail open */ }
passthrough();
