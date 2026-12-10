// Live step budget (token bleed guard, phase 2, part C). Since 0.31.50 it is OFF as a cap by default (operator ruling 2026-11-10: "step
// budget is acting like a cap. We don't want cap. We just want to know when something is taking a long time"):
//   - a brief with no `BUDGET: <n>` line gets NO step note at all (the 80 / 120 and 40 / 60 notes are gone; the long-run marker at 150
//     steps, hooks/lib/long-run.mjs, is the only count-based line a worker hears, and the lead is told about it);
//   - a brief that carries its own `BUDGET: <n>` line gets ONE checkpoint note at n steps, worded as a progress marker, never a cap;
//   - with step_budget_deny on (opt-in, default off) the old cap is back: the warning at 80% of the stop, and a deny past it. The numeric
//     options step_budget_warn / _stop / _lookup_warn / _lookup_stop set that cap and apply only while step_budget_deny is on.
// The text below describes the deny, which is the opt-in.
//
// Why the cap existed. 9 in 10 helpers finish in under 80 calls and 99 in 100 in under 120
// (tasks/usage-why-2026-10-06/bleed-data-detail.md: median 37, p90 77, p99 115);
// the rest are runaways. the hard maxTurns on the agent definitions (0.31.31) was
// removed; the long-run marker (long-run.mjs) now marks 150 steps and beyond. With the deny on, this guard tells the helper to wrap up
// and then refuses everything but writing its report.
//
// Where. hooks/subagent-context.mjs (PreToolUse, no matcher, subagent only)
// calls stepBudgetCheck() on every helper tool call. The payload's agent_id is
// the counter's key; the lead (no agent_id) never reaches it. A helper whose own
// transcript cannot be found (an in-process teammate, a payload with no usable
// path) is neither counted nor capped: fail open, like every guard here.
//
// Caps, from the helper's brief (the first user message of its own transcript,
// <lead dir>/<session_id>/subagents/agent-<id>.jsonl):
//   - TYPE: lookup | research | survey | explore | verify -> warn 40, stop 60;
//   - any other TYPE, or none -> warn 80, stop 120 (the writer caps);
//   - a `BUDGET: <n>` line (10 to 9999, optional calls/steps/turns unit, nothing else on the
//     line) sets the stop value; the warning is at 80% of it.
// All five numbers are options (step_budget_*; step_budget off disables the lot).
//
// Counting. One byte appended to state/step-budget/<agent>.cnt per call; the
// file size is the count, so parallel tool calls cannot lose an increment.
// "N steps used" includes the call being made. The warning fires once (an
// exclusive-create claim, the same once-only mechanism as the context notice).
// The deny starts with the first call after the stop value has been reached:
// with a stop of 120, calls 1 to 120 run and call 121 is refused.
//
// A helper that compacts step_budget_compaction_stop times (default 3, 0 = off) is stopped the same way: the compaction
// signal subagent-context.mjs already reads is counted here (state/step-budget/<agent>.cmp),
// independent of the context notice, and a sticky marker keeps the stop on afterwards.
//
// The deny lets one kind of call through: writing a report or detail file
// (Write/Edit of a .md/.txt/.json/.csv file whose name says report, detail,
// handoff, review, summary, findings, analysis, verdict or notes), so the
// helper can still hand over what it has. It is a deny, not continue:false,
// whose scope inside a subagent is unconfirmed.

import { openSync, fstatSync, readSync, closeSync, mkdirSync, appendFileSync, statSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { opt, stateDir, stateRootPath } from './context.mjs';
import { dropIfExpired, freshSize, freshExists, sweepDir } from './state-ttl.mjs';
import { claimOnce, BOUNDARY_FRESH_TURNS } from './subagent-context.mjs';
import { briefDeclarations, declarationValue, splitBudget, briefAllowancePct, BUDGET_STEPS_SRC } from './brief-directives.mjs';
import { safe } from './runaway.mjs';
import { LONG_RUN_FIRST } from './long-run.mjs';

export const STEP_WARN_DEFAULT = 80;
export const STEP_STOP_DEFAULT = 120;
export const STEP_LOOKUP_WARN_DEFAULT = 40;
export const STEP_LOOKUP_STOP_DEFAULT = 60;
export const COMPACTION_STOP_DEFAULT = 3;
export const STEP_LOG = 'step-budget.jsonl';
export const BUDGET_MIN = 10;
export const LOOKUP_TYPES = ['lookup', 'research', 'survey', 'explore', 'verify'];
export const STOP_REASON = 'Step budget reached: write your report now and stop.';
const BRIEF_HEAD_BYTES = [64 * 1024, 1024 * 1024];

function budgetDir() { return join(stateDir(), 'step-budget'); }
function budgetDirPath() { return join(stateRootPath(), 'state', 'step-budget'); } // paths only: the sweep never creates anything

// The first user message of the helper's transcript, as text ('' when unreadable).
// Reads only the head of the file: the brief is the first record.
export function readBrief(path) {
  if (!path) return '';
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    for (const want of BRIEF_HEAD_BYTES) { // a small read first: the brief is usually well under 64 KB
      const len = Math.min(size, want);
      if (!len) return '';
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, 0);
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.includes('"type":"user"')) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec || rec.type !== 'user') continue;
        const c = rec.message?.content;
        if (typeof c === 'string') return c;
        if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
        return '';
      }
      if (len >= size) return '';
    }
    return '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

// { type: string | null, budget: number | null } from the brief's directive lines.
export function briefStepInfo(brief) {
  const decls = briefDeclarations(String(brief || ''));
  const tm = declarationValue(decls, 'TYPE', /([a-z][a-z0-9-]*)\b/.source);
  // Digits, optionally followed by a call unit, and nothing else on the line: "BUDGET: 1,000 tool calls",
  // "2.5 hours" or "30 minutes" are not step budgets and declare nothing. Under BUDGET_MIN is ignored too, except beside a
  // percent (`BUDGET: 3%, 5 calls`): a number the brief wrote next to an allowance is a step budget of that size.
  // A `BUDGET: <n>%` allowance (lib/plan-allowance.mjs) is not a step budget: its percent part is taken off the line first.
  const split = decls.BUDGET ? splitBudget(decls.BUDGET.rest) : null;
  const bm = split
    ? declarationValue({ BUDGET: { ...decls.BUDGET, rest: split.stepRest } }, 'BUDGET', BUDGET_STEPS_SRC)
    : null;
  const budget = bm ? Number(bm[1]) : null;
  const min = split && split.pct !== null ? 1 : BUDGET_MIN;
  return { type: tm ? tm[1].toLowerCase() : null, budget: budget >= min ? budget : null };
}

// A brief that gives a percent allowance (`BUDGET: 3%`) and no step value. Such a helper has NO step budget at all: no warning, no soft stop,
// no deny (step_budget_deny included), no long-run note. The allowance note it was shown says so (hooks/lib/plan-allowance.mjs).
export function briefAllowanceOnly(brief) {
  return briefStepInfo(brief).budget === null && briefAllowancePct(brief) !== null;
}

// { warn, stop, kind } for a brief. A stop <= 0 means no hard stop for the class.
// A BUDGET line replaces the stop and puts the warning at 80% of it.
export function capsFor({ type, budget }) {
  const lookup = LOOKUP_TYPES.includes(type);
  let stop = lookup ? opt('step_budget_lookup_stop', STEP_LOOKUP_STOP_DEFAULT) : opt('step_budget_stop', STEP_STOP_DEFAULT);
  let warn = lookup ? opt('step_budget_lookup_warn', STEP_LOOKUP_WARN_DEFAULT) : opt('step_budget_warn', STEP_WARN_DEFAULT);
  let kind = lookup ? 'lookup' : 'writer';
  if (budget) {
    stop = budget;
    warn = Math.max(1, Math.floor(budget * 0.8));
    kind = 'brief';
  }
  return { warn, stop, kind };
}

// Count this call and return the new total (the call itself included), or null.
export function countCall(agentId) {
  try {
    mkdirSync(budgetDir(), { recursive: true });
    const f = join(budgetDir(), `${safe(agentId)}.cnt`);
    dropIfExpired(f); // a counter past the TTL starts again at 1: the hourly sweep is not on this path
    appendFileSync(f, '.');
    return statSync(f).size;
  } catch {
    return null;
  }
}

const REPORT_NAME = /(report|detail|handoff|review|summary|findings|analysis|verdict|notes)/i;
const REPORT_EXT = /\.(md|txt|json|csv)$/i;

// May this call still run past the stop? Writing a report or detail file only.
export function isReportWrite(toolName, toolInput) {
  if (toolName !== 'Write' && toolName !== 'Edit') return false;
  const f = toolInput && typeof toolInput.file_path === 'string' ? toolInput.file_path : '';
  const name = basename(f.replace(/\\/g, '/'));
  return REPORT_EXT.test(name) && REPORT_NAME.test(name);
}

// The helper's compactions, counted here (a one-byte-per-compaction file) so the compaction
// stop does not depend on the context notice being on. A boundary is counted once, when it is just
// behind the helper (the same freshness the context notice uses); returns the count so far.
function countCompaction(agentId, sig) {
  try {
    const f = join(budgetDir(), `${safe(agentId)}.cmp`);
    if (sig && sig.boundary && sig.turnsAfterBoundary <= BOUNDARY_FRESH_TURNS
      && claimOnce(`budget-compact-${agentId}-${sig.boundary.id}`)) {
      mkdirSync(budgetDir(), { recursive: true });
      dropIfExpired(f);
      appendFileSync(f, '.');
    }
    return freshSize(f);
  } catch {
    return 0;
  }
}

const stopMarker = (agentId) => join(budgetDir(), `${safe(agentId)}.stop`);

// The compaction stop is sticky: once a helper has reached the compaction stop, every later call is stopped.
function markCompactionStop(agentId) {
  try {
    mkdirSync(budgetDir(), { recursive: true });
    writeFileSync(stopMarker(agentId), '');
  } catch { /* best effort */ }
}

// The TTL sweep of state/step-budget. No hook calls it (0.36.12): the detached child (hooks/lib/subagent-context-prune-run.mjs) runs it, at most hourly.
export function pruneStepState(now = Date.now()) {
  sweepDir(budgetDirPath(), { now });
}

export const warnText = (n, m) => `[agent-companion] ${n} of ${m} steps used: finish, write your detail file, report what is left.`;

// The checkpoint a brief asked for with its own BUDGET line, when the opt-in stop is off: a progress marker, not a cap.
export const checkpointText = (n) =>
  `[agent-companion] Step ${n}: the checkpoint your brief set. It is a progress marker, not a cap, and nothing will interrupt your run. Carry on as you were and keep your detail file current.`;

// The whole check for one helper tool call. `compactions` is how many compactions
// subagent-context.mjs has recorded for this agent (including one found on this
// very call). Returns null (nothing to do), { warn: text, row } or { deny: reason, row }.
export function stepBudgetCheck(p, { transcript, sig = null }) {
  if (!opt('step_budget', true) || !p.agent_id || !transcript) return null;
  const brief = readBrief(transcript);
  if (!brief) return null; // brief unreadable: not a helper this guard understands
  const compactions = countCompaction(p.agent_id, sig); // always counted, so the opt-in compaction stop sees every compaction
  if (briefAllowanceOnly(brief)) return null; // `BUDGET: N%` alone: nothing counts, warns, stops or denies (hooks/lib/plan-allowance.mjs)
  const info = briefStepInfo(brief);
  // No cap by default (operator ruling 2026-11-10). Without the opt-in stop, only a brief's own BUDGET line is counted, and only for its one checkpoint.
  const denyOn = opt('step_budget_deny', false);
  if (!denyOn && info.budget === null) return null;
  const caps = capsFor(info);
  const n = countCall(p.agent_id);
  if (n === null) return null;
  const base = () => ({
    at: new Date().toISOString(), session_id: p.session_id, agent_id: p.agent_id, agent_type: p.agent_type,
    tool: p.tool_name, steps: n, type: info.type, caps: { warn: caps.warn, stop: caps.stop, kind: caps.kind },
  });

  if (!denyOn) {
    // The checkpoint: once, at the brief's own step value. Skipped at the first long-run mark, where the worker already hears the neutral line.
    if (n >= info.budget && info.budget !== LONG_RUN_FIRST && claimOnce(`step-checkpoint-${p.agent_id}`)) {
      return { warn: checkpointText(n), row: { ...base(), kind: 'checkpoint' } };
    }
    return null;
  }

  // step_budget_deny on (opt-in): the old cap. A deny past the stop value and at the compaction stop; the warning at 80% of the stop.
  const compactionLimit = opt('step_budget_compaction_stop', COMPACTION_STOP_DEFAULT);
  if (compactionLimit > 0 && compactions >= compactionLimit) markCompactionStop(p.agent_id);
  const compactionStop = compactionLimit > 0 && freshExists(stopMarker(p.agent_id)); // 0 = off, also for a marker left earlier
  const stepStop = caps.stop > 0 && n > caps.stop;
  if ((stepStop || compactionStop) && !isReportWrite(p.tool_name, p.tool_input)) {
    return { deny: STOP_REASON, row: { ...base(), kind: 'stop', why: stepStop ? 'steps' : 'compactions' } };
  }
  if (caps.stop > 0 && caps.warn > 0 && caps.warn < caps.stop && n >= caps.warn && claimOnce(`step-warn-${p.agent_id}`)) {
    return { warn: warnText(n, caps.stop), row: { ...base(), kind: 'warn' } };
  }
  return null;
}
