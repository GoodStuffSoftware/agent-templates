// SubagentStop — flag a runaway spawn.
//
// A subagent that ran past `runaway_turns` API turns (default 300) or
// `runaway_usd` price-derived dollars (default 40; either <= 0 turns that half
// off) gets (a) one row in runaway.jsonl beside spawns.jsonl, and (b) a
// one-line notice QUEUED for the lead session, which hooks/runaway-notice.mjs
// drains into the lead's context on its next prompt (a background worker's
// task notification included) or right after a foreground Agent call
// returns. See lib/runaway.mjs for why the notice is not emitted from this
// event, and for the bounded read (tail window, assistant lines only) that
// keeps this hook cheap on every subagent end.
//
// Transcript path, first found wins (lib/runaway.mjs resolveAgentTranscript):
// the payload's agent_transcript_path; the path derived from the lead's
// transcript_path, <dir>/<session_id>/subagents/agent-<agent_id>.jsonl; this
// agent's SubagentStart row in subagent-starts.jsonl.
//
// The same event also closes the subagent-context notice (lib/subagent-context.mjs):
// a worker that was told mid-run its context passed `subagent_context_notice_tokens`
// or that it compacted gets one more line in the lead's notice here, next to
// the runaway flag. A worker the PreToolUse hook never caught (it crossed on
// its last turn, or made no tool call) is read once more and recorded with
// phase "stop".
//
// Silent on every path except one: a worker past the soft limit that ends with no completed STATUS and no handoff file gets ONE
// `decision: block` asking it to write the handoff first (handoffStopGuard below; once per agent id). Fails open.

import { readStdin, opt, passthrough, appendLog, parseSemver, semverBelow, sessionBuildVersion, tailRecords } from './lib/context.mjs';
import {
  HANDOFF_LOG, handoffThreshold, handoffConfig, handoffActive, handoffReturnPath, handoffReturn, nearLimit, handoffContinueText, finalIsComplete, readHandoffEvidence, endGuardText, handoffRow,
} from './lib/handoff-limit.mjs';
import { declaredHandoffPath } from './lib/handoff-final.mjs';
import { handoffFileRow, HANDOFF_FILE_LOG } from './lib/handoff-file.mjs';
import { noticeVariant } from './lib/subagent-context.mjs';
import { readBrief } from './lib/brief-read.mjs';
import { existingAutoHandoff, recordBanned } from './lib/auto-handoff.mjs';
import { payloadDeliverable } from './lib/handoff-append.mjs';
import {
  measureTranscript, runawayReasons, claimAgentOnce, queueNotice, resolveAgentTranscript, pruneRunawayState,
  RUNAWAY_DEFAULT_TURNS, RUNAWAY_DEFAULT_USD,
} from './lib/runaway.mjs';
import {
  CONTEXT_DEFAULT_TOKENS, readContextSignal, claimSignals, claimOnce, recordEvent, readEvents, fmtTokens,
} from './lib/subagent-context.mjs';

function runawayCheck(p, path) {
  const turns = opt('runaway_turns', RUNAWAY_DEFAULT_TURNS);
  const usd = opt('runaway_usd', RUNAWAY_DEFAULT_USD);
  if (!(turns > 0) && !(usd > 0)) return;

  const m = measureTranscript(path);
  const reasons = runawayReasons(m, { turns, usd });
  if (!reasons.length) return;
  if (!claimAgentOnce(p.agent_id || path)) return;

  appendLog('runaway.jsonl', {
    at: new Date().toISOString(),
    session_id: p.session_id,
    agent_id: p.agent_id,
    agent_type: p.agent_type,
    model: m.model || null,
    turns: m.turns,
    usd: Math.round(m.usd * 100) / 100,
    usd_basis: 'price-derived',
    unpriced_turns: m.unpricedTurns,
    partial: m.partial,
    transcript_bytes: m.bytes,
    thresholds: { turns, usd },
    reasons,
  });

  // No session id: no lead to deliver to (an `unknown` queue would be drained
  // by whichever other session also lacked one). The row above still stands.
  if (p.session_id) {
    const who = `${p.agent_type || 'subagent'}${p.agent_id ? ` (${String(p.agent_id).slice(0, 12)})` : ''}`;
    const unpriced = m.unpricedTurns ? `; ${m.unpricedTurns} turn(s) on a model with no price, so no dollar figure for them` : '';
    queueNotice(p.session_id, `[agent-companion] runaway spawn: ${who} was at ${reasons.join(', ')} when it stopped`
      + `${m.partial ? ' (lower bound: transcript tail only)' : ''}${unpriced}. Check it was not looping or mis-sized before resuming or re-spawning it; row in runaway.jsonl.`);
  }
  pruneRunawayState();
}

// Subagent context events -> one lead notice line. Events recorded mid-run by
// hooks/subagent-context.mjs are reported here; a signal nobody caught yet is
// read from the transcript now and recorded with phase "stop". Each event is
// reported to the lead once, however often the worker stops (SendMessage
// continues it and it stops again).
function contextCheck(p, path) {
  const threshold = handoffThreshold(p.agent_type);
  if (!(threshold > 0) || !p.agent_id) return;

  const sig = readContextSignal(path);
  const hc = handoffConfig(threshold); // switch off or an exempt agent type: no size notice (the compaction note stays)
  const kinds = claimSignals(p.agent_id, sig, handoffActive(hc, p.agent_type) ? threshold : 0, { fresh: false });
  const at = new Date().toISOString();
  for (const kind of kinds) {
    const row = {
      at, session_id: p.session_id, agent_id: p.agent_id, agent_type: p.agent_type, model: sig.model || null,
      kind, phase: 'stop', tokens: sig.ctx, threshold,
      ...(kind === 'compaction' ? { trigger: sig.boundary.trigger, pre_tokens: sig.boundary.preTokens } : {}),
    };
    appendLog('subagent-context.jsonl', row);
    recordEvent(p.agent_id, row);
  }

  const fresh = readEvents(p.agent_id).filter((e) => claimOnce(`reported-${p.agent_id}-${e.kind}-${e.at}`));
  if (!fresh.length || !p.session_id) return;
  const who = `${p.agent_type || 'subagent'}${p.agent_id ? ` (${String(p.agent_id).slice(0, 12)})` : ''}`;
  const parts = [];
  if (fresh.some((e) => e.kind === 'compaction')) parts.push('compacted');
  const size = fresh.find((e) => e.kind === 'size');
  if (size) parts.push(`passed ${fmtTokens(size.threshold)} tokens of context (${fmtTokens(size.tokens)} at its last call)`);
  if (!size) { // a compaction alone is routine (workers compact and keep going): say so, advise nothing
    queueNotice(p.session_id, `[agent-companion] subagent context: ${who} ${parts.join(' and ')}; row in subagent-context.jsonl.`);
    return;
  }
  const told = fresh.every((e) => e.phase === 'mid-run') ? 'it was told mid-run to hand off' : 'it was not reached mid-run';
  let rec = null; // 0.31.67: the plugin-written record (lib/auto-handoff.mjs): the continuation is briefed from it even when the worker wrote nothing
  try { if (opt('subagent_auto_handoff', true) !== false) rec = existingAutoHandoff(p, readBrief(path)); } catch { /* advisory */ }
  const recLine = rec && !/[\r\n`]/.test(rec) ? ` The auto handoff record is at ${rec}: brief the continuation from it (its brief, git state, edited files and test runs, plus the worker's next steps if it added any).` : '';
  queueNotice(p.session_id, `[agent-companion] subagent context: ${who} ${parts.join(' and ')}; ${told}.${recLine} `
    + 'If it returned "DONE: partial, handoff at <path>", start a fresh worker on the same rung from that file (not a resume); otherwise brief ONE fresh same-rung worker with the whole remaining build scope (code, tests, fixes, landing), told to read only what the handoff or brief names; never split the remaining build across several writers. Review stays its own separate agent. Row in subagent-context.jsonl.');
}

// A worker that ended with "DONE: partial, handoff at <path>" (the handoff the context notice and the hard limit ask for): tell the lead,
// once, to spawn a fresh worker of the same agent type and model at once with that file as its brief. Same delivery as the lines above
// (queued here, drained into the lead's context on its next prompt, a background worker's task notification included, or right after a
// foreground Agent call returns: hooks/runaway-notice.mjs). Never blocks the worker's own end.
// 0.36.20: the worker's closing line may be "STATUS: partial. Handoff at <path>" (the reporting contract's first line wins over the exact words), so a message
// that names a handoff .md is read together with the worker's own writes (readHandoffEvidence). A message that names none costs nothing extra.
const namesHandoff = (msg) => /handoff[^\r\n]*\.md/i.test(String(msg || ''));
function evidenceFor(p, path) {
  const brief = readBrief(path);
  const ev = readHandoffEvidence(path, brief);
  try { if (opt('subagent_auto_handoff', true) !== false) ev.addOwn(existingAutoHandoff(p, brief)); } catch { /* advisory */ }
  return ev;
}
function handoffReturnCheck(p, path) {
  if (!p.agent_id || !p.session_id) return;
  if (!namesHandoff(p.last_assistant_message)) return;
  const r = handoffReturn(p.last_assistant_message, p.cwd, evidenceFor(p, path));
  if (!r) return;
  let model = null; let sig = null;
  try { sig = readContextSignal(path); model = (sig || {}).model || null; } catch { /* the type alone is enough */ }
  // 0.36.20: only the exact DONE words stand alone; any other form must come from a worker that was near a limit.
  if (r.form !== 'exact' && !nearLimit(p, sig && sig.ctx)) return;
  const file = r.path;
  if (!claimOnce(`handoff-return-${p.agent_id}`)) return;
  try { // one row per continuation the lead is told to spawn (action `return`; tokens null when the transcript has no reading)
    appendLog(HANDOFF_LOG, handoffRow(p, sig || {}, 'soft', 'return', handoffThreshold(p.agent_type)));
  } catch { /* logging never blocks the notice */ }
  queueNotice(p.session_id, handoffContinueText(p.agent_type, p.agent_id, file, model));
}

// 0.36.26: Claude Code 2.1.354 and later ignore a SubagentStop block on a worker that reports through SubagentHandback (a worker that ends in plain text can still be
// blocked). The `end-block` row says the worker was asked, so it is written only when the ask can land; the returned verdict is the same either way. A transcript with no
// readable build, or whose last turn is not a handback, keeps logging as before.
const HANDBACK_BLOCK_IGNORED_FROM = [2, 1, 354];
function blockCanTakeEffect(path) {
  try {
    const build = parseSemver(sessionBuildVersion(path));
    if (!build || semverBelow(build, HANDBACK_BLOCK_IGNORED_FROM)) return true;
    const last = tailRecords(path, { filter: (line) => line.includes('"type":"assistant"') }).pop();
    const content = last && last.message && last.message.content;
    const viaHandback = Array.isArray(content) && content.some((b) => b && b.type === 'tool_use' && b.name === 'SubagentHandback');
    return !viaHandback;
  } catch { return true; }
}

// The one thing this hook can say to a worker: a worker past the soft limit that ends with no completed STATUS and no handoff file is
// asked ONCE to write the handoff first (decision: block, then it ends again). The claim per agent id means a second end is never blocked.
function handoffStopGuard(p, path) {
  const soft = handoffThreshold(p.agent_type);
  const hc = handoffConfig(soft);
  if (!p.agent_id || !(soft > 0) || !handoffActive(hc, p.agent_type)) return null;
  const msg = typeof p.last_assistant_message === 'string' ? p.last_assistant_message : '';
  if (finalIsComplete(msg)) return null;
  const sig = readContextSignal(path);
  if (!sig || typeof sig.ctx !== 'number' || sig.ctx < soft) return null;
  const ev = evidenceFor(p, path); // the same reading the lead's notice uses: a handed-off final message, or a handoff file the worker wrote, ends the guard
  if (namesHandoff(msg) && handoffReturnPath(msg, p.cwd, ev)) return null;
  if (ev.written.size > 0) return null;
  const brief = readBrief(path);
  if (opt('subagent_auto_handoff', true) !== false && recordBanned(p, brief)) return null; // the brief forbids writing there: the final reply is the handoff
  if (!claimOnce(`handoff-end-block-${p.agent_id}`)) return null;
  if (blockCanTakeEffect(path)) appendLog(HANDOFF_LOG, handoffRow(p, sig, 'soft', 'end-block', soft));
  const deliverable = payloadDeliverable(p, brief);
  return { decision: 'block', reason: endGuardText(noticeVariant(brief, p.agent_type), opt('subagent_auto_handoff', true) !== false ? existingAutoHandoff(p, brief) : null, deliverable) };
}

// 0.36.21: a report that gives a handoff file is checked once, here, while the run has just ended: was the file changed during the run? The result is stored (handoff-file.jsonl)
// so the count in release-watch gives the same answer whenever it runs. One stat; a report that names no file costs one regex.
function handoffFileCheck(p, path) {
  if (!p.agent_id || typeof p.last_assistant_message !== 'string') return;
  const declared = declaredHandoffPath(p.last_assistant_message);
  if (!declared) return;
  const row = handoffFileRow(p, declared, path);
  if (row) appendLog(HANDOFF_FILE_LOG, row);
}

try {
  const p = readStdin();
  const path = resolveAgentTranscript(p);
  try { handoffFileCheck(p, path); } catch { /* fail open */ }
  try { handoffReturnCheck(p, path); } catch { /* fail open */ }
  try { runawayCheck(p, path); } catch { /* fail open */ }
  try { contextCheck(p, path); } catch { /* fail open */ }
  try { // 0.35.0: meter the worker's last turn and write its final allowance row (loaded here, so a load error cannot break this hook)
    if (opt('plan_allowance', true)) (await import('./lib/plan-allowance.mjs')).allowanceFinal(p, { noticePct: opt('allowance_notice_pct', 80) });
  } catch { /* fail open */ }
  try {
    const blockOut = handoffStopGuard(p, path);
    if (blockOut) { process.stdout.write(JSON.stringify(blockOut)); process.exit(0); }
  } catch { /* fail open */ }
  try { // 0.36.23: a worker that was stopped at the hard limit leaves one end row (deliverable present / missing / unknown), once; none for a worker never stopped
    if (p.agent_id) {
      const { hadHardDeny, hardEndRow } = await import('./lib/hard-end.mjs');
      if (hadHardDeny(p.agent_id) && claimOnce(`hard-end-${p.agent_id}`)) { // the claim is taken only for a stopped worker
        const hc = handoffConfig(handoffThreshold(p.agent_type));
        const row = hardEndRow(p, readContextSignal(path), readBrief(path), hc.hard, { stopped: true });
        if (row) appendLog(HANDOFF_LOG, row);
      }
    }
  } catch { /* fail open */ }
} catch { /* fail open */ }
passthrough();
