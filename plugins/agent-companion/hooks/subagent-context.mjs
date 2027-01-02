// PreToolUse (no matcher), inside a SUBAGENT only — tell it, mid-run, that its
// own context is past `subagent_context_notice_tokens` (default 110000; 0 turns
// the notice off) or that it just compacted. See lib/subagent-context.mjs for
// what is measured, why PreToolUse can reach a subagent, and the once-only
// claims.
//
// A subagent payload carries agent_id (the main thread's carries none:
// callerIsSubagent, lib/context.mjs), so the lead exits at once. The context
// notice and the ceiling never block: their only output is additionalContext.
//
// The same hook carries the optional context CEILING (lib/context-ceiling.mjs; off by default since 0.31.39): the
// first time the context of a sonnet/high-or-above or opus subagent (never
// haiku, sonnet/low or sonnet/medium) is at or past subagent_ceiling_tokens it
// is told ONCE to write a handoff file and return, so the lead starts a fresh
// worker on the same rung (a second notice only if subagent_ceiling_repeat_tokens
// is set). Gated by the rollout schedule; reuses the
// transcript reading below, so it adds no read. Advice only, never a deny.
//
// The WORKER HANDOFF LIMITS (0.31.60, lib/handoff-limit.mjs) ride on the same reading: the size notice above is the soft limit and
// repeats every subagent_context_notice_repeat_tokens (15000) while the context keeps growing; at subagent_context_hard_tokens (150000) this
// hook DENIES every call except the handoff itself (Write, Edit or Read of a file whose name contains "handoff"; Bash that is only git add,
// commit, push, status, diff or log). Switch subagent_handoff_limits, exemptions subagent_handoff_exempt_types; rows in handoff-limit.jsonl.
// This is a deny only on that setting (on by default), and every error fails open.
//
// The AUTO HANDOFF RECORD (0.31.67, lib/auto-handoff.mjs): at the first hand-off notice the hook itself writes <agent>-<id>-auto-handoff.md
// (brief, git state, edited files, test runs, last messages), refreshes it once at the first hard-stop deny, and the notices name it.
//
// The LONG-RUN marker (lib/long-run.mjs) replaces the old hard maxTurns: 150 on the agent definitions. At 150 tool calls and every further
// 100 the crossing is logged in state/long-runs.jsonl and the lead session is told once (lib/advisory-b.mjs longRunNotices, from the lead-side
// hook, never from here); the helper itself gets one neutral line at 150 that asks only that it keep its detail file current. It never denies.
//
// A brief line `BUDGET: N%` (percent of the weekly plan limit) makes the same hook add ONE allowance note at the helper's
// first call (lib/plan-allowance.mjs; option plan_allowance) and ONE notice when the helper's own spend (its transcript and
// the agents it spawned) reaches allowance_notice_pct (80) percent of the allowance and one at 100%: it should send whoever
// briefed it a short status and keep going. Advice only: nothing stops or denies on it.
//
// Each firing writes one row to telemetry subagent-context.jsonl (phase
// "mid-run") and to the agent's events file, which hooks/runaway-check.mjs
// reads at SubagentStop to tell the lead.

import './lib/compile-cache.mjs'; // first: it turns the V8 compile cache on before the modules below are loaded
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

// Loaded after the compile cache is on (a static import graph is compiled before any code runs).
const { readStdin, opt, passthrough, deny, recordDenial, callerIsSubagent, appendLog, writeAndExit } = await import('./lib/context.mjs');
const { knowledgeBeforeTool } = await import('./lib/knowledge-hook.mjs');

const IS_MAIN = (() => { try { return !!process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); } catch { return false; } })();
const DEF_SHAPE = /^(?:(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|def|fn|struct|trait)\s+)?([A-Za-z_][A-Za-z0-9_]{2,})$/;

// PreToolUse Grep (0.36.0, option code_index): a definition-shaped pattern (an identifier, or a declaration keyword plus
// one) gets up to 3 index definitions as additionalContext, logged as a rewrite row of kind grep-context. Read-only, fails open to ''.
// Narrowing the Grep to candidate files is not built (the reserved option was removed in 0.36.0).
export async function grepContext(p) {
  try {
    if (!p || p.tool_name !== 'Grep' || typeof p.tool_input?.pattern !== 'string') return '';
    const m = DEF_SHAPE.exec(p.tool_input.pattern.trim());
    if (!m) return '';
    const h = await import('./lib/code-index-hook.mjs');
    if (!h.gateOn('code_index')) return '';
    const t0 = Date.now();
    const root = h.findRoot(p.cwd || process.cwd());
    if (!root) return '';
    // Code search trial (ADR 0017): a search it counts gets no note here, so the control half gets no index text.
    if (opt('code_search_trial', false) === true) {
      const t = await import('./lib/code-search-trial.mjs');
      if (!t.eligibleGrep(p.tool_input, root, { cwd: p.cwd || process.cwd() }).skip) {
        try { h.noteNamedSymbol(String(p.session_id ?? ''), String(p.agent_id ?? ''), m[1]); } catch { /* ignore */ }
        h.logRow('code_index', 'rewrite', p, { tool: 'Grep', kind: 'grep-context', outcome: 'pass:trial', ms: Date.now() - t0 });
        return '';
      }
    }
    const r = await h.loadRepos();
    const db = await h.openIndexRo();
    if (!db) return '';
    try {
      const view = db.prepare('SELECT view_id FROM view WHERE path = ? AND state = \'live\'').get(r.normPath(root));
      if (!view) return '';
      const rows = db.prepare('SELECT vf.path AS path, s.qual AS qual, s.kind AS kind, s.start_line AS a, s.end_line AS b FROM name n JOIN symbol s ON s.name_id = n.name_id JOIN view_file vf ON vf.content_id = s.content_id WHERE n.name = ? AND vf.view_id = ? ORDER BY vf.path LIMIT 3').all(m[1], view.view_id);
      if (!rows.length) { h.logRow('code_index', 'rewrite', p, { tool: 'Grep', kind: 'grep-context', outcome: 'pass:no-definition', ms: Date.now() - t0 }); return ''; }
      const text = '[code-index] Definitions of ' + m[1] + ': ' + rows.map((x) => `${x.qual} ${x.kind} ${x.path}:${x.a}-${x.b}`).join('; ') + '.';
      h.logRow('code_index', 'rewrite', p, { tool: 'Grep', kind: 'grep-context', outcome: 'rewritten', candidates: rows.length, ms: Date.now() - t0 });
      try { h.noteNamedSymbol(String(p.session_id ?? ''), String(p.agent_id ?? ''), m[1]); } catch { /* ignore */ }
      return text;
    } finally { h.closeQuiet(db); }
  } catch { return ''; }
}
// The handler has one deadline: its row in handlers.json gives it 5 s, and a handler stopped there gives no verdict, so the call would run. A record
// write costs up to 3 s (auto-handoff.mjs), so once this much of the deadline is gone the refusal goes out without writing one.
const LOOKUP_SPENT_MS = 1500;

if (IS_MAIN) try {
  const started = Date.now();
  const spent = () => Date.now() - started > LOOKUP_SPENT_MS;
  const p = readStdin();
  // Knowledge action triggers (lib/knowledge-hook.mjs, docs/KNOWLEDGE.md section B): runs for the lead too, so the lead's early exit is below it.
  const kd = await knowledgeBeforeTool(p);
  // Code index definitions for a definition-shaped Grep: context only, never a deny.
  const cg = await grepContext(p);
  if (!callerIsSubagent(p)) {
    if (kd.deny) deny(kd.deny);
    const leadContext = [kd.context, cg].filter(Boolean).join('\n');
    if (leadContext) writeAndExit(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: leadContext } }));
    passthrough();
  }
  // Only a subagent needs the rest, so the lead's calls never load it.
  const { resolveAgentTranscript } = await import('./lib/runaway.mjs');
  const { readContextSignal, claimSignals, claimOnce, recordEvent, subagentNoticeText, noticeVariant, schedulePruneContextState } = await import('./lib/subagent-context.mjs');
  const { CEILING_DEFAULT_TOKENS, CEILING_REPEAT_DEFAULT_TOKENS, CEILING_LOG, ceilingCheck } = await import('./lib/context-ceiling.mjs');
  const { HANDOFF_LOG, handoffThreshold, warnThreshold, warnText, handoffConfig, handoffActive, noteFirst, repeatDue, hardCheck, handoffRow, denyText, noteDeny, clearDeny, streakPrefix } = await import('./lib/handoff-limit.mjs');
  const { readBrief } = await import('./lib/brief-read.mjs');
  const { writeAutoHandoff, existingAutoHandoff, recordBanned } = await import('./lib/auto-handoff.mjs');
  const { payloadDeliverable } = await import('./lib/handoff-append.mjs');
  const { longRunCheck, logLongRun } = await import('./lib/long-run.mjs');
  const { allowanceNote, allowanceWatch } = await import('./lib/plan-allowance.mjs');
  const threshold = handoffThreshold(p.agent_type); // 110000 for the lower rungs, 130000 for sonnet high/xhigh, 120000 for the opus rungs (options)
  const warnAt = warnThreshold(p.agent_type);
  const ceiling = opt('subagent_ceiling_tokens', CEILING_DEFAULT_TOKENS);
  const repeat = opt('subagent_ceiling_repeat_tokens', CEILING_REPEAT_DEFAULT_TOKENS);
  const hcfg = handoffConfig(threshold);
  const handoffOn = handoffActive(hcfg, p.agent_type); // false: switch off or an exempt agent type; the compaction note is unaffected

  const path = resolveAgentTranscript(p);
  const wantCtx = threshold > 0 || ceiling > 0 || opt('plan_allowance', true) || (handoffOn && (hcfg.hard > 0 || hcfg.held)); // the allowance note reads the model
  const sig = wantCtx ? readContextSignal(path) : null;
  const sizeLine = handoffOn ? threshold : 0;
  const kinds = threshold > 0 ? claimSignals(p.agent_id, sig, sizeLine, { fresh: true }) : [];
  const repeatNote = handoffOn && sizeLine > 0 && sig && !kinds.includes('size') && !(sig.boundary && sig.turnsAfterBoundary === 0)
    && repeatDue(p.agent_id, sig.ctx, sizeLine, hcfg.repeat);
  const nudge = ceilingCheck(p, sig, { ceiling, repeat });
  // The warn line (below the handoff line, once): keep the handoff file current. Advice only.
  const warn = handoffOn && warnAt > 0 && sig && sig.ctx >= warnAt && sig.ctx < threshold && claimOnce(`warn-${p.agent_id}`);

  const at = new Date().toISOString();
  for (const kind of kinds) {
    const row = {
      at, session_id: p.session_id, agent_id: p.agent_id, agent_type: p.agent_type, model: sig.model || null,
      kind, phase: 'mid-run', tokens: sig.ctx, threshold,
      ...(kind === 'compaction' ? { trigger: sig.boundary.trigger, pre_tokens: sig.boundary.preTokens } : {}),
    };
    appendLog('subagent-context.jsonl', row);
    recordEvent(p.agent_id, row);
  }
  if (nudge) appendLog(CEILING_LOG, nudge.row);
  if (kinds.includes('size')) { noteFirst(p.agent_id, sig.ctx); appendLog(HANDOFF_LOG, handoffRow(p, sig, 'soft', 'notice', sizeLine)); }
  if (repeatNote) appendLog(HANDOFF_LOG, handoffRow(p, sig, 'soft', 'repeat', sizeLine));
  if (warn) appendLog(HANDOFF_LOG, handoffRow(p, sig, 'warn', 'warn', warnAt));
  // The hourly state sweep (subagent-context, long-run and allowance files past their TTL), every call: with a fresh stamp this is one stat.
  // A detached child does the work: a sweep must never sit on the verdict's path.
  schedulePruneContextState();

  // The auto handoff record (0.31.67, lib/auto-handoff.mjs): written once, at the first hand-off notice; the notices below and the hard-stop
  // deny name it. Never throws; a failed write leaves the old notice wording.
  let briefText = null;
  const getBrief = () => { if (briefText === null) briefText = readBrief(path); return briefText; };
  // The worker's own record and the brief's one deliverable (0.36.23): worked out lazily and once, and only for a call the hard limit would refuse (hardCheck
  // asks), so a worker below the limit pays nothing. An error is no answer.
  const autoOn = opt('subagent_auto_handoff', true) !== false;
  const memo = {};
  const once = (key, fn) => () => { if (!(key in memo)) { try { memo[key] = fn() || null; } catch { memo[key] = null; } } return memo[key]; };
  // The brief forbids writing where the record is kept: asked whatever the auto hand-off option and the release hold say.
  const banned = once('banned', () => recordBanned(p, getBrief()));
  const ownRecord = once('record', () => (handoffOn && autoOn && !banned() ? existingAutoHandoff(p, getBrief()) : null));
  const deliverable = once('deliverable', () => payloadDeliverable(p, getBrief()));

  // The hard limit: past it, only the handoff itself goes through (lib/handoff-limit.mjs allowedAtHard), and what handoffExtra adds.
  const hard = hardCheck(p, sig, { ...hcfg, on: handoffOn }, { record: ownRecord, deliverable, platform: process.platform });
  let autoPath = null;
  try {
    // A refused call writes the record below instead (once, not twice); under the release hold it is written here, if there is time.
    if ((!hard || (hard.held && !spent())) && handoffOn && opt('subagent_auto_handoff', true) !== false && sig && (kinds.includes('size') || repeatNote)) {
      if (kinds.includes('size') && claimOnce(`auto-handoff-${p.agent_id}`)) {
        autoPath = writeAutoHandoff(p, { transcript: path, sig, threshold, hard: hcfg.hard, brief: getBrief() });
      } else autoPath = existingAutoHandoff(p, getBrief());
    }
  } catch { /* advisory */ }

  if (hard) {
    let autoAtHard = null;
    let refreshed = false; // true only on the refusal where the plugin refreshed the record
    try { // once per agent: refresh the record (the worker's next-steps lines are kept), then name it in the reason
      if (handoffOn && !hard.held && !spent() && opt('subagent_auto_handoff', true) !== false && claimOnce(`auto-handoff-hard-${p.agent_id}`)) { autoAtHard = writeAutoHandoff(p, { transcript: path, sig, threshold, hard: hcfg.hard, brief: getBrief(), refresh: true }); refreshed = !!autoAtHard; }
      if (!autoAtHard && handoffOn && !hard.held && opt('subagent_auto_handoff', true) !== false) autoAtHard = existingAutoHandoff(p, getBrief());
    } catch { /* advisory */ }
    appendLog(HANDOFF_LOG, hard.row);
    if (hard.held) { try { (await import('./lib/release-watch-state.mjs')).noteHeld(p); } catch { /* advisory */ } }
    recordDenial('handoff-hard-limit', p, hard.held ? `${p.tool_name} while the release hold is on` : `${p.tool_name} at ${sig.ctx} tokens, limit ${hcfg.hard}`, 'deny', { rule: hard.held ? 'release-hold' : 'context-limit' });
    deny(streakPrefix(noteDeny(p.agent_id)) + denyText(sig ? sig.ctx : 0, hcfg.hard, noticeVariant(getBrief(), p.agent_type), hard.why, hard.held, autoAtHard, { deliverable: hard.held ? null : deliverable(), tool: p.tool_name, refreshed, banned: !!banned() }));
  }
  if (handoffOn && sig && hcfg.hard > 0 && sig.ctx >= hcfg.hard) clearDeny(p.agent_id); // a call the limit let through ends the streak
  if (kd.deny) deny(kd.deny); // a knowledge guard or deny_first record (after the handoff limit, which never blocks the handoff itself)

  // The soft long-run note: at 150 tool calls and every further 100, once. Never denies.
  const longRun = longRunCheck(p, { transcript: path });
  if (longRun) logLongRun(longRun.row);

  // The percent allowance note (`BUDGET: N%`, lib/plan-allowance.mjs): once, at the first call. Advice only: never a deny.
  // The 80% and 100% notices of that allowance (option allowance_notice_pct, 0 = off): incremental, one send per threshold.
  const planOn = opt('plan_allowance', true);
  const noticePct = opt('allowance_notice_pct', 80);
  const allowance = planOn ? allowanceNote(p, { transcript: path, sig, noticePct }) : null;
  const nearLimit = planOn && noticePct > 0 ? allowanceWatch(p, { noticePct }) : null;

  const variant = (kinds.includes('size') || repeatNote) ? noticeVariant(getBrief(), p.agent_type) : 'writer';
  const info = { ctx: sig ? sig.ctx : undefined, hard: handoffOn ? hcfg.hard : 0, transcript: path, auto: autoPath, deliverable: (kinds.includes('size') || repeatNote) ? deliverable() : null, banned: (kinds.includes('size') || repeatNote) && !!banned() };
  const warnLine = warn ? warnText(sig.ctx, threshold, handoffOn ? hcfg.hard : 0, noticeVariant(getBrief(), p.agent_type), handoffOn && hcfg.hard > 0 ? deliverable() : null, !!banned()) : ''; // the warning names the file to write now
  const text = [warnLine, kinds.length ? subagentNoticeText(kinds, threshold, variant, info) : '', repeatNote ? subagentNoticeText(['size'], threshold, variant, info) : '', nudge ? nudge.text : '', longRun ? longRun.text : '', allowance || '', nearLimit || '', kd.context, cg]
    .filter(Boolean).join('\n');
  if (!text) passthrough();
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text },
  }));
  process.exit(0);
} catch { /* fail open */ }
if (IS_MAIN) passthrough();
