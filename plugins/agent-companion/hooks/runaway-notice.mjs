// Deliver queued runaway-spawn notices to the LEAD session.
//
// hooks/runaway-check.mjs queues a one-line notice per runaway subagent,
// keyed by the lead's session_id (lib/runaway.mjs). This drains that queue
// into the lead's context via additionalContext on two events, both
// documented to add it to the model's context:
//   UserPromptSubmit     every lead prompt, including the task-notification
//                        turn that reports a background worker done;
//   PostToolUse ^Agent$  right after a FOREGROUND spawn returns (its
//                        SubagentStop has already run).
// Lead only: a payload carrying agent_id comes from inside a subagent (real
// main-thread payloads carry no agent_id and no agent_type), and is ignored —
// callerIsSubagent(), the one shared test (lib/context.mjs).
//
// The session budget advisory rides the same path (lib/session-budget.mjs):
// before draining, this hook adds up the whole session's plan units (the lead
// plus every subagent, incrementally) and, when the total has crossed another
// multiple of `session_budget_units` (default 350; 0 is off), queues one notice
// that the drain below then delivers. It only ever advises. The same call
// warns once per plan week at each percentage in `weekly_warn_pct`.
//
// A third line source, on UserPromptSubmit only: background workers an interrupt of the lead cut off (lib/interrupted-workers.mjs,
// option interrupted_worker_notice, default on), each reported once.
//
// The event name is taken from the payload. The drain's rename makes each
// notice appear exactly once. Empty stdout when there is nothing queued.
//
// Only these two points drain the lead's queue (state/runaway-queue/<session>.jsonl): runaway and session-budget notices are never
// delivered at a Bash or PowerShell PostToolUse. The hook cutoff notice (a PreToolUse dispatcher Claude Code cut off) is not in this queue: it has
// its own file, <session>[.agent-<id>].cutoff.jsonl, drained by hooks/advisory-b.mjs at each PostToolUse (lib/advisory-b.mjs cutoffNotices).

import { readStdin, passthrough, callerIsSubagent, opt, stateRootPath } from './lib/context.mjs';
import {
  flagLine as releaseWatchLine, isHoldActive, ignoredHold, IGNORED_HOLD_MESSAGE, clear as clearWatch, now as nowMs, noteShown, noteHeld, clearedNotice, markNoticed, noteCandidate, confirmCandidates,
  withdrawalLine, AUTOMATED_MARKER_RE, isEventTurn, matchHumanPrompt, promptSha, isClearText, isReopenText, reopenFlag, confirmReopen, notePendingMessages, takeOwedMessages, owedText,
} from './lib/release-watch-state.mjs';
import { unattendedReason } from '../scripts/lib/usage/surface.mjs';
import { drainNotices, renderNotices } from './lib/runaway.mjs';
import { interruptedNotices } from './lib/interrupted-workers.mjs';
import { checkSessionBudget, SESSION_BUDGET_DEFAULT_UNITS, WEEKLY_WARN_DEFAULT, BUDGET_DEADLINE_MS } from './lib/session-budget.mjs';

// One deadline over the whole hook (0.31.79), well inside its 10 s timeout: the scans below stop reading at it and the notices already computed
// are delivered (a timed-out hook delivers nothing). Env AC_RUNAWAY_DEADLINE_MS sets it for tests.
const T0 = Date.now();
const DEADLINE_MS = Number(process.env.AC_RUNAWAY_DEADLINE_MS) > 0 ? Number(process.env.AC_RUNAWAY_DEADLINE_MS) : 4000;
const DEADLINE = T0 + DEADLINE_MS;
const EVENTS = new Set(['UserPromptSubmit', 'PostToolUse']);
// hooks.json registers this script twice on UserPromptSubmit so the release flag cannot be lost to the slow scans: '--watch' runs only the
// release watch (cheap: small state files), '--no-watch' runs everything else (budget scan, interrupted workers, drain; can reach the hook timeout
// on a big session after an idle spell, and a timed-out hook shows nothing). No argument runs both (older registrations, tests).
const ONLY_WATCH = process.argv.includes('--watch');
const NO_WATCH = process.argv.includes('--no-watch');

try {
  const p = readStdin();
  if (callerIsSubagent(p)) passthrough();
  const event = EVENTS.has(p.hook_event_name) ? p.hook_event_name : null;
  if (!event) passthrough();
  if (!ONLY_WATCH) try { checkSessionBudget(p, { threshold: opt('session_budget_units', SESSION_BUDGET_DEFAULT_UNITS), weeklyWarn: opt('weekly_warn_pct', WEEKLY_WARN_DEFAULT), deadlineMs: Math.max(1, Math.min(BUDGET_DEADLINE_MS, DEADLINE - Date.now())) }); } catch { /* advisory: never in the way */ }
  const interrupted = !ONLY_WATCH && event === 'UserPromptSubmit' && opt('interrupted_worker_notice', true) ? interruptedNotices(p, { deadline: DEADLINE }) : [];
  // Release watch: the open-flag or hold line on every lead prompt. Only a typed prompt (origin human, proven by the payload or the
  // transcript) stops the hold countdown or lifts a hold; scheduled wakeups, notifications and peer messages never do.
  let watch = null;
  if (event === 'UserPromptSubmit' && !NO_WATCH) {
    try {
      if (unattendedReason({ payload: p, root: stateRootPath() }) === null) {
        const prompt = String(p.prompt || '');
        const at = nowMs();
        // The operator's words lift a hold only from a typed prompt. When the transcript record is not written yet, a candidate is
        // kept and the hold stays; the next prompt confirms it.
        const typedNow = () => (p.origin && p.origin.kind === 'human')
          || matchHumanPrompt(p.transcript_path, promptSha(prompt), at - 120e3, at + 10e3);
        const wantsClear = (isHoldActive() || !!ignoredHold()) && isClearText(prompt); // an ignored hold file is cleared by the same words (it blocks nothing; this removes it)
        const wantsReopen = isReopenText(prompt);
        // The held sessions owed a local message after ANY lift (this prompt, a confirmed candidate, the tick) are recorded by clear();
        // the first lead prompt after it claims them and is told to send them (its Stop hook blocks once until it has), like the CLI clear.
        const owedInstruction = () => {
          const owed = takeOwedMessages(p.session_id, at);
          if (!owed) return '';
          if (owed.ids.length && !notePendingMessages(p.session_id, p.transcript_path, owed.ids, at)) owed.ids = [];
          return owedText(owed);
        };
        if (wantsClear && typedNow()) {
          const cleared = clearWatch({ by: 'prompt' });
          markNoticed(p.session_id, at);
          withdrawalLine({ sessionId: p.session_id, transcriptPath: p.transcript_path, at, silent: true }); // this session typed the words: it knows
          watch = cleared && cleared.ignoredRemoved && !cleared.holdCleared
            ? `[agent-companion] ${IGNORED_HOLD_MESSAGE.charAt(0).toUpperCase()}${IGNORED_HOLD_MESSAGE.slice(1)} (it blocked nothing). No release hold was active.`
            : '[agent-companion] The release hold is lifted on the operator\'s word: new agents, heavy jobs and running workers carry on.';
          const extra = owedInstruction();
          if (extra) watch += ' ' + extra;
        } else {
          confirmCandidates({ at });                      // a candidate from an earlier turn of any session
          let reopened = !!confirmReopen({ at });         // "reopen flag" typed on an earlier turn
          // Skip only exact automated markers with no human origin in the payload; the origin or transcript check is the real gate.
          if (wantsClear || wantsReopen || (p.origin && p.origin.kind === 'human') || !AUTOMATED_MARKER_RE.test(prompt)) {
            if (wantsReopen && !reopened && typedNow()) reopened = !!reopenFlag({ at }); // typed now: the dismissal is overturned at once
            else noteCandidate({ sessionId: p.session_id, transcriptPath: p.transcript_path, prompt, payloadOrigin: p.origin, at });
          }
          const withdrawn = withdrawalLine({ sessionId: p.session_id, transcriptPath: p.transcript_path, at }); // once, after a flag or hold this session was shown is resolved
          watch = releaseWatchLine({ at, sessionId: p.session_id, cwd: p.cwd, eventTurn: isEventTurn(prompt, p.origin) });
          const flagShown = !!watch;                      // only the flag line itself starts the countdown, not a cleared, reopen or owed notice
          if (reopened) watch = ['[agent-companion] The dismissed release-watch flag is open again on the operator\'s word. Its hold countdown restarts at its next showing to a lead.', watch].filter(Boolean).join(' ');
          if (watch && wantsClear) watch += ' The "clear hold" words could not be confirmed as typed by the operator yet: ask the operator to repeat "clear hold", or run the clear command after the operator says so.';
          if (watch && isHoldActive()) noteHeld(p, at);
          if (!watch) watch = clearedNotice(p.session_id, at);
          if (!isHoldActive()) { const extra = owedInstruction(); if (extra) watch = [watch, extra].filter(Boolean).join(' '); }
          if (flagShown) noteShown(p.session_id, at);         // after the candidate: this turn's prompt was typed before the line was shown
          if (withdrawn) watch = [withdrawn, watch].filter(Boolean).join(' ');
        }
      }
    } catch { watch = null; }
  }
  const text = [watch, ...(ONLY_WATCH ? [] : [renderNotices(drainNotices(p.session_id))]), ...interrupted].filter(Boolean).join('\n');
  if (!text) passthrough();
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: event, additionalContext: text },
  }));
  process.exit(0);
} catch {
  passthrough();
}
