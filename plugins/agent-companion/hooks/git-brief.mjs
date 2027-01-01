// SessionStart and SubagentStart: put ONE line of git state in the agent's
// context so it does not spend turns on `git status` / `git fetch` /
// `git rev-list` to find out where it is. The line comes from
// scripts/git-brief.mjs, which also carries the freshness and timeout policy
// for the fetch the script run does (5 minutes; 1.5 s cap; never prompts);
// this hook itself never fetches (0.31.61).
//
// Selected by argv, like subagent-brevity.mjs: `--event session-start` or
// `--event subagent-start`. The main session gets it at every SessionStart
// source (startup, resume, clear, compact: after a compaction the old line is
// gone and the state has moved on).
//
// git_brief_scope (default "main") says who gets the line: the main session only,
// or "all" (workers too, at SubagentStart). With the scope unset, git_brief set to
// true by the operator keeps giving it to workers, as it did before the scope
// existed. The default is main only: measured on the operator machine in
// December 2026, held out against on, -0.07% of a week of usage (low confidence)
// against a 0.15% cost.
//
// git_brief (default true) is the trial switch: `false`, or
// CLAUDE_PLUGIN_OPTION_GIT_BRIEF=0 in the environment, or a feature holdout
// for the session, makes this hook do nothing at all (no git call, no output,
// no telemetry row). The hook reads its payload before it asks for the option,
// because the holdout is decided from the payload's session id.
//
// Telemetry, telemetry/git-brief.jsonl: one `inject-session` or
// `inject-subagent` row per run, with the characters injected (0 when there
// was nothing to say: not a repository, an error), whether a fetch ran, the
// duration, the start-up latency, and `outcome` / `fetch_outcome` /
// `fetch_age_ms` / `steps_ms` (docs/TELEMETRY.md), so "no line" separates a
// non-repository from a git error or a timeout. The script's own CLI runs
// write `run` / `landed` rows.
//
// Fails open: any error prints nothing and exits 0.

import { readStdin, opt, explainOption, passthrough, appendLog, sessionIsSubagent } from './lib/context.mjs';
import { gitBrief, briefTelemetry, CACHE_TTL_MS, HOOK_DEADLINE_MS } from '../scripts/git-brief.mjs';

// Workers get the line only when the operator asked for it: the scope says "all", or git_brief was
// switched on by hand before the scope existed (a default or a holdout is not the operator's ask).
function workersToo() {
  const scope = String(opt('git_brief_scope', '')).trim().toLowerCase();
  if (scope) return scope === 'all';
  const set = explainOption('git_brief');
  return set.source !== 'default' && set.source !== 'holdout' && !set.empty;
}

const startMs = Math.round(process.uptime() * 1000);
const argv = process.argv.slice(2);
const evIdx = argv.indexOf('--event');
const EVENT = evIdx >= 0 ? argv[evIdx + 1] : undefined;

try {
  // The payload first: opt() decides the feature holdout from the session id readStdin() saw, so an
  // opt('git_brief') before it never sees a held-out session (0.36.20).
  const p = readStdin();
  if (!opt('git_brief', true)) passthrough();
  if (EVENT !== 'session-start' && EVENT !== 'subagent-start') passthrough();
  if (EVENT === 'subagent-start' && !workersToo()) passthrough();
  // SessionStart also fires inside a subagent that compacts; the lead's line is
  // not re-injected there (the subagent-start event already gave it one).
  if (EVENT === 'session-start' && sessionIsSubagent(p)) passthrough();
  const t0 = Date.now();
  const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd();
  // Local state only (no fetch: a script run fetches), answered from a
  // per-worktree cache for CACHE_TTL_MS, one deadline of HOOK_DEADLINE_MS.
  const res = gitBrief({ cwd, fetch: false, cacheTtlMs: CACHE_TTL_MS, deadlineMs: HOOK_DEADLINE_MS });

  const text = res.line ? `Git: ${res.line}` : '';

  appendLog('git-brief.jsonl', {
    at: new Date().toISOString(),
    session_id: String(p.session_id ?? ''),
    agent_type: p.agent_type,
    event: EVENT === 'session-start' ? 'inject-session' : 'inject-subagent',
    chars: text.length,
    fetched: res.fetched,
    duration_ms: Date.now() - t0,
    cache: res.cache,
    // Process start to the hook's first line (node start-up and imports): the
    // part of the start-up cost the duration above does not include.
    start_ms: startMs,
    ...briefTelemetry(res),
  });

  if (!text) passthrough();
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: EVENT === 'session-start' ? 'SessionStart' : 'SubagentStart',
      additionalContext: text,
    },
  }));
  process.exit(0);
} catch {
  passthrough(); // never break a session
}
