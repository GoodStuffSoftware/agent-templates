// Standing rules — "always do X if Y" without a code change.
//
// A rule is a TEXT condition (`when`, tested against whatever is happening —
// the user's prompt, or a spawn brief) plus an optional STATE condition
// (`gate` — is the session in a shape where the rule is worth its tokens?)
// plus a directive (`then`) injected as context when both hold. Built-ins
// ship in code (defaultRules()) so wording improves with a plugin update;
// the operator's file overrides or disables any of them by id, or adds their
// own. See standing-rules.json's shape below and readRules()'s merge rule.
//
// The operator's file is UNTRUSTED INPUT, same status as any other hand-
// edited JSON this plugin reads: it will contain bad JSON, bare strings,
// rules with no `then`, scopes that do not exist, and regexes an author
// pasted in without measuring. None of that may break a turn. Every one of
// those shapes is handled in compileRule() below by being dropped or
// disabled, never thrown — see the three-line summary in the module's own
// test file for exactly which shape gets which treatment.
//
// A `when` regex is operator-authored and runs inside a hook with a 5 s timeout;
// a pathological pattern (catastrophic backtracking) could hang that hook on every
// turn. A rule never stops working because of its pattern (./regex-safety.mjs): there
// is no length limit, and a pattern that compiles but fails the slow-input trial stays
// ON, marked `timeLimited`, and is evaluated in a vm under a per-call timeout and a
// per-hook budget. Only a `when` that does not compile is off, and says why
// (`refused`), never silently.
//
// gate:'brevity' reads Workstream 1's resolveBrevity() from ./brevity.mjs.
// That file is owned by a different workstream and may not exist on disk
// yet (concurrent development), or could be broken by an in-flight edit.
// Two things follow from that: the import must not be a static top-level
// `import` (an unresolvable static import throws during module LINKING,
// before any of this module's own code — including its try/catch — has a
// chance to run, which would take every export in this file down with it);
// and matchRules() below has a frozen SYNCHRONOUS signature, while dynamic
// `import()` is unavoidably async. Those two constraints are reconciled by
// resolving the dynamic import exactly once, via top-level await, into a
// module-level binding that gateSatisfied() then reads synchronously — a
// missing or throwing brevity.mjs leaves that binding null and the gate
// degrades to "not gated" (excluded), never a throw. (A synchronous
// `require()` of an ES module was considered and rejected: it only works
// without a flag from Node 20.19/22.12 onward, and this plugin's own CI
// contract just says "Node 20" — depending on the exact patch release would
// make the gate silently inert on whichever build actually runs it.)

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modeFrom, parentOf, DEFAULT_MODE, STANDING_RULE_TEXT } from './coordinator-gate.mjs';
import { configDir, opt, stateFile, readJson, rolloutActive, writeTextAtomic, appendLog } from './context.mjs';
import { cloudRunnersRegistered, cloudRunnerForCwd, briefNamesRunnerRepo, cloudTestLineWithRunner } from './cloud-runners.mjs';
import { legacySuppressed } from './knowledge-hook-mode.mjs';
import { releaseWorkerRepeat } from './knowledge-builtins.mjs';
import { regexProblem, controlCharProblem, timeLimited, regexTest } from './regex-safety.mjs';

export const RULES_VERSION = 1;
export const SCOPES = ['user-prompt', 'always', 'session-start', 'spawn', 'event-turn'];

// User rules (an operator's own standing-rules.json entries, not built-ins) with these ids are the hand-written form of
// the knowledge check that 0.31.57 ships in the plugin. They are not merged over a built-in (there is none with these ids:
// the spawn half is a clause, the session half was dropped); effectiveRule() keeps them off while knowledge_check is on.
export const SUPERSEDED_USER_RULE_IDS = ['knowledge-check-spawn', 'knowledge-check-session'];

const DEFAULT_MAX_CHARS = 3000;
// The most the standing-rules hook emits in one injection. The harness writes additionalContext above 10000 characters
// to a file and substitutes a preview, so the option can raise the cap only up to OUTPUT_CAP_CEILING. Unset: 4000.
export const DEFAULT_OUTPUT_CAP = 4000;
export const OUTPUT_CAP_CEILING = 9500;

let resolveBrevity = null;
try {
  ({ resolveBrevity } = await import('./brevity.mjs'));
} catch {
  // Workstream 1's module is absent or broken: the 'brevity' gate below
  // degrades to "not satisfied" for every rule that declares it. Fail open
  // for the HOOK (nothing throws); fail closed for the RULE (it just does
  // not fire) — the safer direction for a feature whose entire job is to
  // stop tokens being spent, not to start spending them unexpectedly.
}

export function rulesPath() {
  return join(configDir(), 'standing-rules.json');
}

// A brief's own TYPE: operate line (line start, optional list/quote marks). worker-one-wait
// skips such a brief; worker-one-wait-operate takes it (0.31.17).
const OPERATE_DECL = String.raw`(?:^|\n)[ \t>*_-]*TYPE[ \t]*:[ \t*_]*operate(?![A-Za-z0-9_-])`;
const OPERATE_DECLARED_WHEN = OPERATE_DECL;
const OPERATE_NOT_DECLARED_WHEN = String.raw`^(?![\s\S]*${OPERATE_DECL})`;

// copyable-prompt's `when`: a REQUEST for a prompt, not any mention of one.
// A bare \bprompts?\b fired on "the prompt field is empty" and "why do
// prompts time out?". Three shapes count:
//   - a verb that asks for one, then up to three words that are not a
//     preposition, then "prompt(s)": "write me a prompt", "draft a new system
//     prompt", "craft a prompt", "prepare a prompt", "make me a prompt",
//     "send me a prompt", "write up a prompt", "rewrite this prompt", "put
//     together a prompt", "I need a prompt", "I'd like a prompt" (with any
//     apostrophe: "I’d like" too), "I would like a prompt", "can I get a
//     prompt", "could I get a prompt", "turn this into a prompt" (or a
//     brief: "write me a brief for X").
//     A bare "get" does not count: "I get a UAC prompt every time" and "why
//     do I get a prompt for my passphrase?" are about a program's prompt.
//     A verb may end a longer word ("rewrite", "regenerate", "redraft"), so
//     the pattern does not start with \b; every verb must still be followed
//     by whitespace.
//     A plumbing noun after "prompt" does not count ("create a prompt field",
//     "generate the prompt cache key", "a prompts table", "the prompt template
//     loader"), and neither does "prompt(s) to a/the ..." ("write the prompts
//     to a log file"): that names a destination, not a purpose;
//   - a turn that opens with "a prompt for" / "another prompt for" / "a
//     prompt that", unless "that" is followed by I/you/we/they ("a prompt that
//     I sent timed out"), or opens with "prompt for a/the ..." ("Prompt for
//     the reviewer"), but not "Prompt for confirmation before ...";
//   - "... prompt ... write it" within one short stretch ("what should the
//     prompt say? write it out").
// Seen elsewhere in a sentence, "a prompt for/that" is usually something a
// program shows ("the CLI shows a prompt for the password"), so it does not
// count on its own. Bounded repetition only; kept short (a
// test pins the length).
const PROMPT_VERB = '(?:write|give|[cd]raft|create|compose|generate|make|together|need|want|into|prepare|send me|c(?:an|ould) i get|(?:\\Wd|ould) like)';
const PROMPT_FILLER = '(?:(?!(?:for|to|of|[io]n)\\b)\\S+\\s+){0,3}';
const PROMPT_NOT_PLUMBING = '(?!\\s(?:field|box|input|bar|hook|cach|inject|text|table|templat|to (?:an?|the)\\b))';
export const COPYABLE_PROMPT_WHEN = [
  `${PROMPT_VERB}\\s+${PROMPT_FILLER}(?:prompts?\\b${PROMPT_NOT_PLUMBING}|brief\\sfor\\b)`,
  '^\\s*(?:an?\\S*\\sprompts?\\s(?:for|that\\s(?!(?:i|you|we|they)\\b))|prompts?\\sfor\\s(?:an?|the)\\b)',
  'prompt.{0,60}write it\\b',
].join('|');

// knowledge-check-howto: the operator asks for steps to set something up, so the lead reads the current official docs
// before answering from memory. Narrow on purpose: a question form (how do I / how to / how can we ...) with a setup
// verb close behind it, or an explicit request for steps, instructions or a walkthrough. "How does X work", "how long
// did the install take" and an instruction to DO the setup ("install the plugin") do not match. A test pins the length.
const HOWTO_VERB = '(?:set(?:ting)?[ -]?up|configur(?:e|ing)|install(?:ing)?|enabl(?:e|ing)|connect(?:ing)?|deploy(?:ing)?|upgrad(?:e|ing))\\b';
export const KNOWLEDGE_HOWTO_WHEN = `\\b(?:how\\s+(?:(?:do|can|should|would|could)\\s+(?:i|we|you)|to)|(?:steps|instructions|guide)\\s+(?:to|for)|walk\\s+me\\s+through|step[- ]by[- ]step)\\s+(?:(?!(?:know|tell|see|check|verify|handle|debug)\\b)\\S+\\s+){0,2}?${HOWTO_VERB}`;
export const KNOWLEDGE_HOWTO_TEXT = 'The user asked how to do or set something up. Before giving steps, read the current official docs (one WebFetch, or a haiku worker) and say the date you checked; do not answer from memory. Trust the user\'s screen over older steps.';

// The lead-effort-check directive. Plain and short on purpose: it is read at
// session start and has to survive a long session. Exported so the tests pin
// the exact injected wording.
//
// The target depends on the rollout: LEAD_EFFORT_CHECK_TEXT (xhigh) is the
// wording until the rollout id named by the option lead_effort_rollout_id is
// reached in the state root's config/rollout.json (an empty option: always xhigh), LEAD_EFFORT_CHECK_TEXT_HIGH from then on (the built-in
// rule below carries it as its `after` overlay). One template, so the two
// cannot drift apart. At or above the target the lead says nothing; below it
// it states the effort once and asks nothing; the text never raises to max and never suggests lowering.
// The rollout id comes from the plugin option lead_effort_rollout_id (string,
// default empty = no switch, the target stays xhigh). Never hard-coded here.
export function leadEffortRolloutId() {
  try { return String(opt('lead_effort_rollout_id', '')).trim(); } catch { return ''; }
}
export function leadEffortCheckText(level) {
  return [
    `Orchestrating (workers, reviewers, releases)? Before the first spawn and after any resume or compaction, call get_session with session_id "self" and read its effort (if the operator says it was raised, continue). A lead runs at ${level}; at ${level} or above, say nothing about effort.`,
    `Unattended (scheduledTaskId in get_session, headless or -p run): state the effort once, only if below ${level}.`,
    `Interactive and below ${level}: state once, in your first report, the effort you run at and that orchestration is tuned for ${level}; nothing is asked or held. You cannot change your own effort. Then say nothing more about effort.`,
    'Never raise to max, never lower, never suggest lowering.',
  ].join(' ');
}
export const LEAD_EFFORT_CHECK_TEXT = leadEffortCheckText('xhigh');
export const LEAD_EFFORT_CHECK_TEXT_HIGH = leadEffortCheckText('high');
// One shared object, so writeRules() sees an untouched built-in's `after` as
// unchanged (it compares by reference).
const LEAD_EFFORT_AFTER = Object.freeze({ then: LEAD_EFFORT_CHECK_TEXT_HIGH });

// The pr-wait discoverability line. The path is the REAL one, resolved here
// (CLAUDE_PLUGIN_ROOT, else this file's own location), exactly as
// hooks/git-brief.mjs does: an agent cannot expand a `<plugin>` placeholder, and
// a call that never finds the script falls back to the gh/sleep loops the line
// exists to prevent. `run_in_background` is in the line because a foreground
// Bash call is killed at 2 minutes, well short of most CI waits.
// Size: the wording WITHOUT the path is pinned at 125 characters (a test), so
// the whole line is that plus the plugin path (~70 in a typical cache install).
const PLUGIN_ROOT = (process.env.CLAUDE_PLUGIN_ROOT || fileURLToPath(new URL('../..', import.meta.url))).replace(/\\/g, '/').replace(/\/+$/, '');
export const PR_WAIT_HINT_WORDING = 'PR/CI wait: run_in_background (foreground dies at 2m), no gh/sleep loops: node "@/scripts/pr-wait.mjs" <pr|branch|sha>';
export const PR_WAIT_HINT_TEXT = PR_WAIT_HINT_WORDING.replace('@', () => PLUGIN_ROOT); // a function, so a `$` in the path is literal, not a replace pattern

// The two cloud-test rules (gate 'cloud-test-runners': the private runner registry lists a trigger for the repo of the cwd). The script path is the
// real one, as for the pr-wait line. CLOUD_TEST_WHEN: a brief that runs tests; the engine tests it case-insensitively.
export const CLOUD_TEST_WHEN = String.raw`^(?![\s\S]*\b(?:ROLE:\s*(?:reviewer|lookup)|TYPE:\s*code-review)\b)[\s\S]*?\b(?:npm\s+(?:run\s+)?test|vitest|jest|pytest|e2e|test\s+suite|run\s+the\s+tests?|(?:full|regression)\s+(?:regression\s+)?test(?:s|ing)?(?:\s+run)?)\b`;
export const CLOUD_TEST_LEAD_WORDING = [
  'Worker line "CLOUD-TEST: <branch> <sha40> [suite]" = run that repo\'s tests in a cloud session (main thread only). node "@/scripts/cloud-test.mjs" lookup <repo-dir> gives trigger ids and the suite; RemoteTrigger run with {"text":"<branch> <sha40>"} (not found: try the next trigger; one account each).',
  'Then the same script: wait <repo-dir> <branch> <sha40> --suite <name>, run_in_background (exit 0 pass, 1 fail, 2 timeout). Reply to the worker: exit code, summary line, "result committed to your branch as <oid>; merge it (git pull --no-rebase) before your next push".',
].join('\n');
export const CLOUD_TEST_LEAD_TEXT = CLOUD_TEST_LEAD_WORDING.replace(/@/g, () => PLUGIN_ROOT);
export const CLOUD_TEST_WORKER_WORDING = 'This brief runs tests. If the repo has a cloud runner (node "@/scripts/cloud-test.mjs" lookup <repo-dir> exits 0), then when you reach the point of needing a full regression test: commit, push, tell your lead the branch needs a full test with "CLOUD-TEST: <branch> <sha40> [suite]", and wait for the reply instead of running the full suite locally. The reply says the result is committed to your branch: merge it (git pull --no-rebase) before your next push. You cannot call RemoteTrigger.';
export const CLOUD_TEST_WORKER_TEXT = CLOUD_TEST_WORKER_WORDING.replace(/@/g, () => PLUGIN_ROOT);

export const EVENT_TURN_QUIET_FULL = 'Event turn: nothing here was typed by the operator (a worker result, a peer message, a CI event or a timer started it). Update your task list to the current state: the list is the status. Write one line at most, only for something new the operator needs (a failure, a result that changes the plan, a decision that is theirs; a blocker in full, once). No pasted worker or peer output. Keep working; give one full report when the job is done or the operator next writes.';
export const EVENT_TURN_QUIET_SHORT = 'Event turn: update the task list; one line at most and only if new. The full report waits for the end.';

function builtinRules() {
  return [
    {
      id: 'copyable-prompt',
      enabled: true,
      builtin: true,
      scope: 'user-prompt',
      when: COPYABLE_PROMPT_WHEN,
      then: 'The user is asking for a prompt. Put the complete prompt in ONE fenced code block with nothing else inside the fence — no commentary, no ellipses, no placeholder text unless the user asked for placeholders. Anything you want to say about the prompt goes outside the fence.',
      gate: null,
      note: "Origin: one operator's preference for getting a requested prompt as one copyable block; date not recorded.",
    },
    {
      // 0.31.57: the lead half of the shipped knowledge check (lib/knowledge-check.mjs). The spawn half is a clause added by the
      // spawn guard, not a rule. Gated on the knowledge_check option, which removes both.
      id: 'knowledge-check-howto',
      audience: 'lead',
      enabled: true,
      builtin: true,
      scope: 'user-prompt',
      gate: 'knowledge_check',
      when: KNOWLEDGE_HOWTO_WHEN,
      then: KNOWLEDGE_HOWTO_TEXT,
      note: "Origin: one operator's experience of steps given from memory that the vendor had since changed; added in 0.31.57 (docs/adr/0007-knowledge-check-by-type.md). knowledge_check: false removes it.",
    },
    {
      id: 'lead-brevity',
      audience: 'lead',
      enabled: true,
      builtin: true,
      scope: 'session-start',
      gate: 'brevity',
      when: null,
      then: 'Report at outcome level: what happened, what is next, what needs the user. Blockers in full; detail in a linked file; no recaps.',
      note: "Origin: one operator's preference for outcome-level reports (what happened, what is next, what needs the user); date not recorded.",
    },
    {
      // Disabled by default — this rule is documentation-by-example, not an
      // active directive. It exists so `rules list` shows an operator that
      // the 'spawn' scope exists at all; the real per-spawn reporting
      // contract is injected by hooks/lib/brevity.mjs (Workstream 1), not by
      // this rule. Enabling it would double up the wording brevity.mjs
      // already injects.
      id: 'agent-brevity',
      enabled: false,
      builtin: true,
      scope: 'spawn',
      gate: 'brevity',
      when: '.',
      then: '(reserved — the reporting contract is injected by hooks/lib/brevity.mjs; this rule exists so an operator can see the spawn scope in `rules list` and add their own spawn-scoped rules alongside it)',
      note: "Origin: documentation by example for the spawn scope, not a directive; the real per-spawn contract is injected by hooks/lib/brevity.mjs.",
    },
    {
      id: 'child-coordinator-messages',
      audience: 'lead',
      enabled: true,
      builtin: true,
      scope: 'session-start',
      gate: 'child_session',
      when: null,
      then: STANDING_RULE_TEXT,
      note: "Origin: a replay of three days of one operator's session messages (2026-11-11 to 11-14): status-only messages from child sessions woke the coordinator, and a tag rule lost almost nothing that mattered. Added in 0.31.53; coordinator_message_gate: off removes it.",
    },
    {
      id: 'delegate-first',
      audience: 'lead',
      enabled: true,
      builtin: true,
      scope: 'session-start',
      when: null,
      then: 'Orchestrator: reads, searches, shell, tests and self-contained edits go to subagents; you plan and decide. Max three execution calls in a row. Set each spawn\'s model; writer briefs name files and functions or line ranges.',
      gate: null,
      note: "Origin: one operator's experience that a lead doing its own reads and edits is the costly path; date not recorded.",
    },
    {
      // Guard (a)'s own doctrine (CACHE-ADVISOR-HANDOFF.md deliverable 6;
      // hooks/resume-guard.mjs is the enforcement — this rule is the
      // standing reminder that applies even where the hook cannot see far
      // enough, e.g. a cross-session peer). Refined 2026-10-06 with the
      // measured numbers (since 2026-09-01 a continued worker cost 0.11-0.16
      // units per call against 0.06-0.07 for a fresh one, because it carries
      // 157-326K of earlier context on every call; a cold resume's first call
      // cost about 8x a fresh spawn's; a warm continuation of a short
      // follow-on, 10 calls or fewer, is the only case where continuing won).
      id: 'resume-doctrine',
      audience: 'lead',
      enabled: true,
      builtin: true,
      scope: 'session-start',
      when: null,
      then: 'Continue a worker only while its cache is warm (under 5 min) and the follow-on is short (about 10 calls or fewer); else spawn fresh with a short handoff. "DONE: partial, handoff at <path>": continue fresh at the same rung from it.',
      gate: null,
      note: "Origin: measured on one operator's workstation since 2026-09-01 (a continued worker cost 0.11-0.16 plan units per call against 0.06-0.07 for a fresh one), wording refined 2026-10-06.",
    },
    {
      // The only shipped 'always'-scope rule, deliberately: it is the reason
      // gates exist at all. Silent (free) in a session that never drifts;
      // injected on the first prompt after each NEW delegation-guard.mjs
      // firing in this session, then silent again until the guard fires
      // again — a reminder a document read once cannot give, because it
      // lands right after the drift. See gate:'delegation-drift' below for
      // how "drifted since the last reminder" is decided.
      id: 'delegate-reminder',
      enabled: true,
      builtin: true,
      scope: 'always',
      gate: 'delegation-drift',
      when: null,
      then: 'Delegation reminder: this session has already run execution work on the main thread. Route the next read, search, command, test run or edit to a subagent rather than doing it here.',
      note: "Origin: one operator's experience that delegation rules stop being followed late in a long session; it fires only after a delegation-guard firing; date not recorded.",
    },
    {
      // The discoverability line for scripts/pr-wait.mjs. Gated on the pr_wait
      // option so the trial can switch it off and compare. Keep it to one
      // line: it is paid for in every session.
      id: 'pr-wait-hint',
      audience: 'lead',
      enabled: true,
      builtin: true,
      scope: 'session-start',
      gate: 'pr_wait',
      when: null,
      then: PR_WAIT_HINT_TEXT,
      note: "Origin: one operator's experience of PR and CI waits being polled; it only points at scripts/pr-wait.mjs; date not recorded.",
    },
    {
      // Cloud test runs, lead side: how to handle a worker's CLOUD-TEST: line. Silent unless the private runner registry
      // lists a trigger for the cwd's repo (gate 'cloud-test-runners'), so a repo without a runner pays nothing.
      id: 'cloud-test-lead',
      audience: 'lead',
      enabled: true,
      builtin: true,
      scope: 'session-start',
      gate: 'cloud-test-runners',
      when: null,
      then: CLOUD_TEST_LEAD_TEXT,
      note: "Origin: an operator's wish to run heavy test suites in a claude.ai cloud session instead of on the local machine; added in 0.31.88.",
    },
    {
      // Cloud test runs, worker side: a brief that runs tests offers the cloud route. Same gate.
      id: 'cloud-test-worker',
      enabled: true,
      builtin: true,
      scope: 'spawn',
      gate: 'cloud-test-runners',
      when: CLOUD_TEST_WHEN,
      then: CLOUD_TEST_WORKER_TEXT,
      note: "Origin: the worker half of cloud test runs; workers cannot call RemoteTrigger, so they ask the lead with a CLOUD-TEST: line; added in 0.31.88.",
    },
    {
      // Lead-effort check. DISABLED by default: it states a house policy
      // (an orchestrating lead runs at xhigh), and this plugin is distributed
      // publicly. An operator who wants it turns it on with
      // {"id":"lead-effort-check","enabled":true} in standing-rules.json, which
      // keeps the wording shipping from here rather than from their file.
      // The lead only informs: below the target it states its effort once in
      // its first report and carries on. It never asks and never waits, because
      // a session cannot raise its own effort.
      id: 'lead-effort-check',
      audience: 'lead',
      enabled: false,
      builtin: true,
      scope: 'session-start',
      when: null,
      then: LEAD_EFFORT_CHECK_TEXT,
      gate: null,
      note: "Origin: one operator's house policy that an orchestrating lead runs at xhigh effort, so it ships off by default.",
      // xhigh wording until the rollout id is reached, the high wording from it
      // (effectiveRule lays `after` over the rule). An id absent from
      // rollout.json counts as not reached, so the xhigh wording stays.
      activeFrom: leadEffortRolloutId() || null,
      after: leadEffortRolloutId() ? LEAD_EFFORT_AFTER : null,
    },
    {
      // The worker one-wait rule, appended to every spawn brief. The Bash-side
      // detector (hooks/poll-guard.mjs) is the enforcement; this is the up-front
      // statement, about 76 tokens per spawn (measured: line chars / 2.4 tokens), plus the read-narrowly
      // sentence merged in from the operator's worker-context-discipline rule (0.36.1).
      // No path here (it would add ~70 characters); the hook's message carries
      // the real pr-wait.mjs path. A brief declaring TYPE: operate gets the
      // variant below instead: an operate worker's job is the long operation, so
      // handing the wait back to the lead would move it to the expensive party.
      id: 'worker-one-wait',
      enabled: true,
      builtin: true,
      scope: 'spawn',
      gate: 'worker_wait',
      when: OPERATE_NOT_DECLARED_WHEN,
      then: 'One-wait rule: no sleep, poll or watch loops. One blocking call, or one run_in_background command that notifies on finish. CI: pr-wait.mjs <pr|branch|sha> in the background; never gh run watch. No interim notice for a planned wait. Never Read a whole file over about 300 lines: grep -n the names, then Read with offset and limit.',
      note: "Origin: one operator's experience of helper agents sleeping or polling for CI; enforced by hooks/poll-guard.mjs; date not recorded.",
    },
    {
      // The operate variant of worker-one-wait (0.31.17): same ban on sleep and poll
      // loops, but the worker does the wait itself in one foreground pr-wait call.
      id: 'worker-one-wait-operate',
      enabled: true,
      builtin: true,
      scope: 'spawn',
      gate: 'worker_wait',
      when: OPERATE_DECLARED_WHEN,
      then: 'One-wait rule: no sleep, poll or watch loops. PR/CI wait: you wait, in one foreground pr-wait.mjs call. Other long waits: one blocking call or one background command (run_in_background). No interim notice for a planned wait. Never Read a whole file over about 300 lines: grep -n the names, then Read with offset and limit.',
      note: "Origin: variant of worker-one-wait (0.31.17) for operate-type work, whose job is the long wait itself.",
    },
    {
      // Cache-advisor guard (b), deliverable 7. Doctrine-only text; the
      // enforcement (a per-turn hint on the actual poll) is
      // hooks/poll-guard.mjs on ScheduleWakeup/Monitor, not this rule.
      id: 'poll-guard-doctrine',
      audience: 'lead',
      enabled: true,
      builtin: true,
      scope: 'session-start',
      when: null,
      then: 'One completion wait, never per-item wakes: background work notifies on finish; arm one long fallback.',
      gate: null,
      note: "Origin: cache-advisor guard (b), because every per-item wake-up re-reads the cached context; enforced by hooks/poll-guard.mjs; date not recorded.",
    },
    {
      // The first event turn of a session gets `then`; later ones in the same session get `thenLater`.
      id: 'event-turn-quiet',
      enabled: true,
      builtin: true,
      scope: 'event-turn',
      when: null,
      then: EVENT_TURN_QUIET_FULL,
      thenLater: EVENT_TURN_QUIET_SHORT,
      gate: null,
      note: "Origin: one operator's experience of long reports on turns nobody typed; added in 0.31.51.",
    },
  ];
}

export function defaultRules() {
  return builtinRules().map((r) => ({ ...r }));
}

// Normalise + validate ONE rule into the frozen Rule shape, or null to drop
// it. Never throws: a bad `when` regex or an over-long source DISABLES the
// rule (it stays visible in `rules list`, just inert) rather than dropping
// it outright, so an operator can see and fix what they typed; a rule with
// no usable identity at all (not an object, no id, no `then`, unknown scope)
// is dropped silently because there is nothing to show them.
function compileRule(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null;
  if (typeof rule.id !== 'string' || !rule.id) return null;
  if (typeof rule.then !== 'string' || !rule.then.trim()) return null;
  if (!SCOPES.includes(rule.scope)) return null;

  const configuredOn = rule.enabled !== false;
  let enabled = configuredOn;
  let when = rule.when === undefined || rule.when === null ? null : String(rule.when);
  // A `when` that does not compile keeps the rule OFF, and `refused` carries the reason so list, show, lint and the
  // session-start notice can say so: it is never silent. A slow pattern is not refused, and loading never classifies it: ruleTimeLimited() does that on demand.
  let refused = null;
  if (when !== null) {
    const why = regexProblem(when);
    if (why) { refused = `when ${why}`; enabled = false; }
  }
  // The same check on an `after` overlay's `when`, which effectiveRule() would otherwise skip without a word.
  const afterWhen = rule.after && typeof rule.after === 'object' && typeof rule.after.when === 'string' ? rule.after.when : null;
  const ow = afterWhen !== null ? regexProblem(afterWhen) : null;

  return {
    id: rule.id,
    enabled,
    configuredOn,
    refused,
    afterRefused: ow ? `after.when ${ow}` : null,
    scope: rule.scope,
    when,
    then: rule.then,
    thenLater: typeof rule.thenLater === 'string' && rule.thenLater.trim() ? rule.thenLater : null,
    builtin: !!rule.builtin,
    // A built-in whose `then` the operator rewrote in their file: the text is the operator's (layoutRules keeps it first).
    ...(rule.operatorText === true ? { operatorText: true } : {}),
    // A user rule with the id of one the shipped knowledge check replaced (see SUPERSEDED_USER_RULE_IDS).
    superseded: !rule.builtin && SUPERSEDED_USER_RULE_IDS.includes(rule.id),
    gate: rule.gate || null,
    note: rule.note ?? null,
    audience: rule.audience === 'lead' ? 'lead' : 'all',
    // Scheduling (see effectiveRule): kept as authored so writeRules can
    // round-trip it; applied at match time, never baked in here.
    activeFrom: typeof rule.activeFrom === 'string' && rule.activeFrom.trim() ? rule.activeFrom.trim() : null,
    // Present but unusable (a number, "", true, an array): the rule must NOT run
    // as if unscheduled (effectiveRule keeps it off). null means no schedule.
    scheduleInvalid: rule.activeFrom !== undefined && rule.activeFrom !== null && !(typeof rule.activeFrom === 'string' && rule.activeFrom.trim()),
    after: rule.after && typeof rule.after === 'object' && !Array.isArray(rule.after) ? rule.after : null,
  };
}

// A scheduled rule (`activeFrom`, optionally `after`): the timestamp, or the
// change id looked up in the state root's config/rollout.json, when it takes effect
// (context.mjs "Rollout schedule"). Until then the rule is exactly as authored
// when it has an `after` overlay (the overlay is laid over it from the moment
// `activeFrom` is reached: `enabled`, `then`, `when`, `gate`), and OFF when it
// has none (it switches on at that moment). An unresolvable `activeFrom`
// counts as not reached, so a typo leaves today's behaviour. An older plugin
// ignores both keys, which is why a change that must not start early is
// written as the current behaviour plus an `after`. Returns the rule to match
// on; the input is never mutated.
export function effectiveRule(r) {
  if (r && r.scheduleInvalid) return { ...r, enabled: false };
  // The shipped knowledge check replaces these two hand-written rules: while it is on they stay in the file and in
  // `rules list` (marked superseded) but never fire, so the check is not doubled. With knowledge_check off they work as written.
  if (r && r.superseded && opt('knowledge_check', false) !== false) return { ...r, enabled: false };
  if (!r || !r.activeFrom) return r;
  const reached = rolloutActive(r.activeFrom);
  if (!r.after) return reached ? r : { ...r, enabled: false };
  if (!reached) return r;
  const o = r.after;
  const out = { ...r };
  if (typeof o.enabled === 'boolean') out.enabled = o.enabled;
  if (typeof o.then === 'string' && o.then.trim()) out.then = o.then;
  if (typeof o.gate === 'string') out.gate = o.gate || null;
  if (o.when === null || (typeof o.when === 'string' && !r.afterRefused)) { out.when = o.when; out.whenFrom = 'after'; }
  return out;
}

// Every rule the config says is on (or has an overlay for) that validation refuses: [{ id, reason }]. Empty when all is
// valid. A rule switched off on purpose (enabled:false) is not listed for its base `when`; a bad overlay always is.
export function ruleProblems(rules = readRules().rules) {
  const out = [];
  for (const r of rules) {
    if (r.refused && r.configuredOn) out.push({ id: r.id, reason: r.refused });
    if (r.afterRefused) out.push({ id: r.id, reason: r.afterRefused });
  }
  return out;
}

// Patterns that compile but cannot mean what the author wrote: a control character in `when` or `after.when` (JSON read \b as a
// backspace). [{ id, field, reason }] for every rule, on or off, built-in or the operator's; empty when clean. Kept apart from
// ruleProblems on purpose: the session-start notice counts that one as "switched on but off because validation refused it",
// and a rule with a control character still loads and runs (it just never matches). Only lint and `add` use this.
export function rulePatternFindings(rules = readRules().rules) {
  const out = [];
  for (const r of rules) {
    const fields = [['when', r.when], ['after.when', r.after && typeof r.after === 'object' ? r.after.when : null]];
    for (const [field, src] of fields) {
      const c = typeof src === 'string' ? controlCharProblem(src) : null;
      if (c) out.push({ id: r.id, field, reason: `${field} ${c.reason}` });
    }
  }
  return out;
}

// Classification runs here, on demand (the CLI marker, lint): never while rules load, never on a hook's load path.
export const ruleTimeLimited = (r) => !!r && !r.refused && typeof r.when === 'string' && timeLimited(r.when);
export const afterTimeLimited = (r) => !!r && !r.afterRefused && !!r.after && typeof r.after === 'object' && typeof r.after.when === 'string' && timeLimited(r.after.when);

// Rules that are ON but run under a time limit (a compiling pattern that failed the slow-input trial): [{ id, reason }].
export function ruleWarnings(rules = readRules().rules) {
  const out = [];
  for (const r of rules) {
    if (r.configuredOn && ruleTimeLimited(r)) out.push({ id: r.id, reason: 'when is time-limited (slow on adversarial input: each match is capped and a timeout counts as no match)' });
    if (afterTimeLimited(r)) out.push({ id: r.id, reason: 'after.when is time-limited (slow on adversarial input: each match is capped and a timeout counts as no match)' });
  }
  return out;
}

// The reason a rule is off because of validation, for list/show/test: 'invalid: ...', or null.
export const refusalNote = (r) => (r && r.refused && r.configuredOn ? `invalid: ${r.refused}` : null);

function readUserEntries() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(rulesPath(), 'utf8'));
  } catch {
    return []; // missing file, or unparseable: defaults only — never throw
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.rules)) return parsed.rules;
  return [];
}

// Built-ins, merged with the operator's file. For a user entry whose `id`
// matches a built-in, the entry is SHALLOW-MERGED over the built-in default
// (so `{"id":"copyable-prompt","enabled":false}` is a complete, minimal
// disable — every other field keeps its shipped value) and `builtin` stays
// true. An entry with an id nobody shipped is appended as a new user rule.
// Garbage — not an object, no id, no `then`, an unknown scope — is dropped
// silently at the compileRule() step; it must never break a turn.
export function readRules() {
  const builtins = defaultRules();
  const byId = new Map(builtins.map((r) => [r.id, r]));
  const order = builtins.map((r) => r.id);

  for (const raw of readUserEntries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const id = raw.id;
    if (typeof id !== 'string' || !id) continue;

    if (byId.has(id)) {
      byId.set(id, { ...byId.get(id), ...raw, id, builtin: true, ...(typeof raw.then === 'string' ? { operatorText: true } : {}) });
    } else {
      byId.set(id, { enabled: true, gate: null, note: null, when: null, ...raw, id, builtin: false });
      if (!order.includes(id)) order.push(id);
    }
  }

  const rules = order.map((id) => byId.get(id)).filter(Boolean).map(compileRule).filter(Boolean);
  return { version: RULES_VERSION, rules };
}

// Writes ONLY what the operator actually authored: a built-in that was never
// touched is not restated in the file at all (so a plugin update can still
// improve its wording), and a built-in that WAS touched is written as a
// minimal diff against defaultRules() — the same shape `readRules()` already
// accepts as a valid override. New (non-builtin) rules are written in full.
export function writeRules(cfg) {
  try {
    const rules = Array.isArray(cfg?.rules) ? cfg.rules : [];
    const builtinById = new Map(defaultRules().map((r) => [r.id, r]));
    const DIFF_KEYS = ['enabled', 'scope', 'when', 'then', 'gate', 'note', 'thenLater', 'activeFrom', 'after'];
    const out = [];

    for (const r0 of rules) {
      if (!r0 || typeof r0 !== 'object' || typeof r0.id !== 'string' || !r0.id) continue;
      // A rule whose activeFrom was unusable is written OFF, never as if unscheduled.
      const r = r0.scheduleInvalid ? { ...r0, enabled: false } : r0;
      const base = builtinById.get(r.id);
      if (base) {
        const diff = { id: r.id };
        let changed = false;
        for (const key of DIFF_KEYS) {
          const a = base[key] ?? null;
          const b = r[key] ?? null;
          if (a !== b) { diff[key] = b; changed = true; }
        }
        if (changed) out.push(diff);
      } else {
        out.push({
          id: r.id,
          enabled: r.enabled !== false,
          scope: r.scope,
          when: r.when ?? null,
          then: r.then,
          ...(r.thenLater ? { thenLater: r.thenLater } : {}),
          gate: r.gate ?? null,
          note: r.note ?? null,
          ...(r.audience === 'lead' ? { audience: 'lead' } : {}),
          ...(r.activeFrom ? { activeFrom: r.activeFrom } : {}),
          ...(r.after ? { after: r.after } : {}),
        });
      }
    }

    writeFileSync(rulesPath(), `${JSON.stringify({ version: RULES_VERSION, rules: out }, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

// The raw operator file, untouched by compileRule(): { top, rules } where `top` is the
// whole parsed object (every top-level key, known or not) and `rules` its entry array.
// A missing file is an empty document; an unparseable or oddly shaped one is a failure
// (ok:false), so a write never replaces a file this code cannot faithfully carry over.
function readRawRulesDoc() {
  let text;
  try { text = readFileSync(rulesPath(), 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, top: { version: RULES_VERSION, rules: [] } };
    return { ok: false };
  }
  // An empty file reads as "no user rules" (readUserEntries), so a write may start it afresh.
  // A BOM is not stripped: the reader does not strip it either, so a BOM file is refused here
  // rather than silently made live by a write.
  if (!text.trim()) return { ok: true, top: { version: RULES_VERSION, rules: [] } };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { ok: false }; }
  if (Array.isArray(parsed)) return { ok: true, top: { version: RULES_VERSION, rules: parsed } };
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.rules)) return { ok: true, top: parsed };
  return { ok: false };
}

// The CLI's write path: edit the operator's file as authored. `mutate(entries)` returns the
// new entry array (it may edit entries in place); every field it does not touch (activeFrom,
// after, then, any unknown key, on every rule and at top level) is written back exactly as it
// was read. Written atomically. Returns true on success.
export function editRulesFile(mutate) {
  try {
    const doc = readRawRulesDoc();
    if (!doc.ok) return false;
    const next = mutate(doc.top.rules);
    if (!Array.isArray(next)) return false;
    const top = { ...doc.top, rules: next };
    if (top.version === undefined) top.version = RULES_VERSION;
    return writeTextAtomic(rulesPath(), `${JSON.stringify(top, null, 2)}\n`) === true;
  } catch {
    return false;
  }
}

// True when the raw file already holds an entry with this id, whether or not compileRule()
// would keep it (a malformed entry is dropped from readRules() but still sits in the file).
export function hasRawRuleEntry(id) {
  const doc = readRawRulesDoc();
  return doc.ok && doc.top.rules.some((e) => e && typeof e === 'object' && !Array.isArray(e) && e.id === id);
}

// Set `enabled` on one rule, touching nothing else. An untouched built-in has no entry yet:
// it gets the minimal entry {id, enabled}.
export function setRuleEnabled(id, enabled) {
  return editRulesFile((entries) => {
    let hit = false;
    const out = entries.map((e) => {
      if (e && typeof e === 'object' && !Array.isArray(e) && e.id === id) { hit = true; return { ...e, enabled }; }
      return e;
    });
    if (!hit) out.push({ id, enabled });
    return out;
  });
}

// Append one new user rule (already shaped by the caller).
export function appendUserRule(rule) {
  return editRulesFile((entries) => [...entries, rule]);
}

// Drop every entry with this id.
export function removeRuleEntry(id) {
  return editRulesFile((entries) => entries.filter((e) => !(e && typeof e === 'object' && e.id === id)));
}

// gate:'brevity' asks whether the brevity feature resolves ON GLOBALLY —
// deliberately not per-agent-type: matchRules() never carries a
// subagent_type (a session-start or user-prompt rule has no spawn to key
// on), so this reads the same layer resolveBrevity(null) would give the
// main thread: file `global` override, then the plugin's `brevity` option.
//
// gate:'delegation-drift' asks whether THIS session has tripped
// delegation-guard.mjs since it was last reminded — `fired > reminded` in its
// delegation-streak.json entry (lib/delegation.mjs reminderDue; inlined here
// so matching rules never loads the guard's lock code). hooks/standing-rules.mjs
// catches `reminded` up (markReminded) once the reminder is injected, so it
// goes out once per firing, not on every later turn. Either field absent
// (old file, a session that never fired) reads as 0. No sessionId at all
// (CLI usage with no live session) resolves to NOT satisfied — a drift rule
// must never claim to be active when there is no session to have drifted.
// `budget` ({ until, clock }, optional) is the shared time budget of a session-start matching: the child_session gate
// stops its folder search at `until` and sets `budget.spent` ({ ms, files }) when that cut it short.
export function gateSatisfied(gate, sessionId, assumeChild = false, text = '', cwd = '', assumeRunner = false, budget = undefined) {
  if (!gate) return true;

  if (gate === 'brevity') {
    if (typeof resolveBrevity !== 'function') return false;
    try {
      return !!(resolveBrevity(null) || {}).on;
    } catch {
      return false;
    }
  }

  // gate:'pr_wait' is the pr_wait option (default on; CLAUDE_PLUGIN_OPTION_PR_WAIT=0 turns it off).
  if (gate === 'pr_wait') return opt('pr_wait', true);

  // gate:'child_session' holds while coordinator_message_gate is not off and the app's own record says another
  // session started this one. Any lookup error reads as "not a child".
  if (gate === 'child_session') {
    try {
      if (modeFrom(opt('coordinator_message_gate', DEFAULT_MODE)) === 'off') return false;
      if (assumeChild) return true; // the budget check asks for the worst case: a lead that is a child session
      if (!sessionId) return false;
      return !!parentOf(sessionId, budget ? { budget } : {});
    } catch {
      return false;
    }
  }

  // gate:'knowledge_check' is the knowledge_check option (default off), the switch for the whole shipped knowledge check.
  if (gate === 'knowledge_check') return opt('knowledge_check', false) !== false;

  // gate:'cloud-test-runners' holds while the private runner registry (config/cloud-test-runners.json) lists a trigger for the
  // repo that `cwd` belongs to (origin read from the git config files, a worktree resolving to its main repo). No cwd, a cwd
  // outside a checkout, or a missing, empty or corrupt registry closes it; it never throws. `assumeRunner` (the budget check's
  // worst case) asks only whether any runner is registered.
  // Two text fallbacks cover a lead whose cwd is outside the repo: a brief naming a registered repo (the spawn), and a worker's
  // CLOUD-TEST line (the lead's event turn).
  if (gate === 'cloud-test-runners') {
    if (assumeRunner) return cloudRunnersRegistered();
    return cloudRunnerForCwd(cwd) || briefNamesRunnerRepo(text) || cloudTestLineWithRunner(text);
  }

  // gate:'worker_wait' is the worker_wait_advisory option (default on): the same switch as the Bash hook.
  if (gate === 'worker_wait') return opt('worker_wait_advisory', true);

  if (gate === 'delegation-drift') {
    if (!sessionId) return false;
    try {
      const st = readJson(stateFile('delegation-streak.json'), {});
      const e = (st && st[sessionId]) || {};
      return (e.fired || 0) > (e.reminded || 0);
    } catch {
      return false;
    }
  }

  // gate:'release-worker-repeat' holds once an EARLIER fix-round or landing brief of this session was counted
  // (knowledge-builtins.mjs noteReleaseWorker, called by the spawn hook after it matched). Missing state reads as "no".
  if (gate === 'release-worker-repeat') return releaseWorkerRepeat(sessionId, text);

  // An unrecognised gate name is an authoring mistake, not a green light —
  // silence (excluded) is the safer default for a feature whose purpose is
  // to spend fewer tokens, not more.
  return false;
}

// Enabled, in-scope, condition-satisfied rules, in the order readRules()
// returns them (built-ins first in their shipped order, then user rules in
// file order). `when` is ignored for 'always' and 'session-start' per the
// scope semantics documented in the spec; for 'user-prompt' and 'spawn' a
// missing/invalid `when` simply never matches rather than throwing.
// A UserPromptSubmit "prompt" is not always the user's own words: the
// harness delivers cross-session messages, background-task notifications,
// agent messages and system reminders as tagged wrapper blocks in the same
// field. Their text (another agent's brief, a task summary) routinely says
// "prompt", which fired copyable-prompt on turns where the user asked for
// nothing. A user-prompt rule therefore matches only what is left once those
// blocks are removed (nested blocks included), an unterminated opening tag
// swallows the rest of the text, and a stray closing tag is dropped.
//
// Slash-command and teammate turns arrive the same way: <teammate-message>
// carries another agent's text, and <command-message>, <command-name>,
// <command-args>, <local-command-stdout> and <local-command-caveat> are the
// harness's record of a slash command and its output. None of them is the
// user asking for something in their own words.
//
// A scheduled run arrives as <scheduled-task name="..." file="...">the task's
// text</scheduled-task>. The task text was written ahead of time, not typed
// for this turn, so it is not the user's words either; words typed outside
// the wrapper still count.
const WRAPPER_TAGS = [
  'cross-session-message', 'task-notification', 'agent-message', 'system-reminder',
  'teammate-message', 'command-message', 'command-name', 'command-args',
  'local-command-stdout', 'local-command-caveat', 'side-sessions-event', 'ci-monitor-event',
  'scheduled-task',
].join('|');
// A candidate tag: "<name" or "</name" followed by whitespace or ">". An
// opening tag runs to the next ">", unless another candidate starts before
// that ">": then it is not a tag but the user's own text, typed about one
// ("the <command-args flag is ignored"), and the ">" belongs to the real tag
// that follows (a harness <system-reminder>, say). A closing tag allows only
// whitespace before its ">".
const WRAPPER_TAG_RE = new RegExp(`<(/?)(${WRAPPER_TAGS})(?=[\\s>])`, 'gi');
const SPACES_RE = /\s*/y;

// An odd number of '"' in s[from, to). Only ever called on a stretch the scan
// then moves past, so it keeps userOwnText linear.
function oddQuotes(s, from, to) {
  let odd = false;
  for (let i = from; i < to; i++) if (s.charCodeAt(i) === 34) odd = !odd;
  return odd;
}

// One left-to-right pass with a stack of open wrappers, so the cost is
// linear in the length of the text whatever the nesting. (It used to repeat
// a regex replace until nothing changed, removing one level of nesting per
// pass: about 30 s on 1 MB of nested tags, inside a UserPromptSubmit hook.)
// Same rules as before:
//   - a closing tag that matches the innermost open wrapper closes it; when
//     that empties the stack, the whole outermost block becomes one space;
//   - a closing tag for any other name, inside a wrapper, is part of that
//     wrapper's text;
//   - a closing tag outside every wrapper is dropped (one space);
//   - a wrapper still open at the end swallows the rest of the text.
// The output matches the old replace-until-stable on every input where each
// opening tag's ">" comes before the next "<". On malformed input it does
// not: the old passes replaced a removed block with a space, which could
// turn a preceding "<system-reminder" (no ">") into an opening tag. Given
// `<system-reminder<command-args>x</command-args>>write me a prompt</system-reminder>`,
// the old code removed the inner block, found a whole <system-reminder>
// block where the text had none, and was silent; this code removes only the
// <command-args> block, and the ask counts. Here a tag is only what the text
// itself spells.
//
// `strict` is for the event-turn decision, where wrongly dropping operator text
// is the worse error (their question would go unanswered). There an unclosed
// wrapper and a stray closing tag swallow nothing: only COMPLETE, properly
// closed blocks are removed. Non-strict (user-prompt rules) keeps the
// swallow-to-end on purpose, from 0.29.1: a truncated cross-session message
// that says "prompt" must not fire copyable-prompt. That is safe because the
// only effect of over-stripping there is a rule staying silent, never a claim
// that the operator typed nothing.
export function userOwnText(text, { strict = false } = {}) {
  const s = String(text ?? '');
  const stack = [];
  let out = '';
  let copied = 0; // s[copied..] is not yet in `out`
  let blockStart = 0; // where the outermost open wrapper began
  let gt = -2; // cached s.indexOf('>', ...): the scan only moves forward
  WRAPPER_TAG_RE.lastIndex = 0;
  let m = WRAPPER_TAG_RE.exec(s);
  while (m) {
    const nameEnd = m.index + m[0].length;
    const name = m[2].toLowerCase();
    if (m[1]) {
      SPACES_RE.lastIndex = nameEnd;
      SPACES_RE.exec(s);
      if (s[SPACES_RE.lastIndex] === '>') {
        const end = SPACES_RE.lastIndex + 1;
        if (stack.length === 0) {
          if (!strict) {
            out += `${s.slice(copied, m.index)} `;
            copied = end;
          }
        } else if (stack[stack.length - 1] === name) {
          stack.pop();
          if (stack.length === 0) {
            out += `${s.slice(copied, blockStart)} `;
            copied = end;
          }
        }
        WRAPPER_TAG_RE.lastIndex = end;
      } else {
        WRAPPER_TAG_RE.lastIndex = nameEnd;
      }
      m = WRAPPER_TAG_RE.exec(s);
      continue;
    }
    if (gt !== -1 && gt < nameEnd) gt = s.indexOf('>', nameEnd);
    if (gt === -1) break; // no ">" left: nothing after this can be a tag
    // The next candidate, found once and then processed in turn, so the scan
    // still only moves forward. If it starts before this tag's ">", this is
    // not a tag, unless the candidate sits inside a quoted attribute value
    // (an odd number of '"' since the tag name): a teammate's
    // summary="fixed the <system-reminder> parsing" is part of its tag.
    WRAPPER_TAG_RE.lastIndex = nameEnd;
    let next = WRAPPER_TAG_RE.exec(s);
    if (next && next.index < gt) {
      if (!oddQuotes(s, nameEnd, next.index)) { m = next; continue; }
      WRAPPER_TAG_RE.lastIndex = gt + 1;
      next = WRAPPER_TAG_RE.exec(s);
    }
    if (stack.length === 0) blockStart = m.index;
    stack.push(name);
    m = next;
  }
  if (stack.length > 0) return strict ? out + s.slice(copied) : `${out}${s.slice(copied, blockStart)} `;
  return out + s.slice(copied);
}

// An event turn: the harness started the turn itself (a background worker's result, a peer session's message, a CI
// event, a timer's system notification), so the operator typed nothing. The prompt holds no operator text once the
// wrapper blocks above are removed, and it is not empty and does carry one of the known event wrappers. A plain-text
// timer prompt (the keep-warm ping) and any turn with operator text beside the wrapper are not event turns.
const EVENT_KIND_RE = /<(?:task-notification|cross-session-message|side-sessions-event|ci-monitor-event)(?=[\s>])|\[SYSTEM NOTIFICATION - NOT USER INPUT\]/i;
// A turn is an event turn only when, after removing complete, closed wrapper blocks (strict mode: an unclosed or
// malformed tag removes nothing) and the automated banner line, only whitespace is left.
const BANNER_LINE_RE = /^[ \t]*\[SYSTEM NOTIFICATION - NOT USER INPUT\][ \t]*$/gim;
export function isEventTurn(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (!EVENT_KIND_RE.test(text)) return false;
  return userOwnText(text, { strict: true }).replace(BANNER_LINE_RE, '').trim() === '';
}

// For rules of scope 'event-turn': the first firing of a rule in a session keeps its `then`; later firings in the
// same session use its `thenLater` when it has one. "First" is a marker file per session and rule in the plugin's
// state folder; a session id that is missing, or a marker that cannot be read or written, keeps `then`. Picking
// writes nothing: the marker is written by markEventTurnTold, only once the full text has actually gone out (the
// character cap can drop it, and a dropped text must be offered again). File names are hashes of the ids, so two
// ids that would sanitise to the same string cannot share a marker.
const idHash = (x) => createHash('sha256').update(String(x)).digest('hex').slice(0, 32);
const toldMarker = (sessionId, ruleId) => join(stateFile('event-turn-told'), `${idHash(sessionId)}-${idHash(ruleId)}.seen`);
export function pickEventTurnText(rules, sessionId) {
  return rules.map((r) => {
    if (!r.thenLater || !sessionId) return r;
    try {
      if (existsSync(toldMarker(sessionId, r.id))) return { ...r, then: r.thenLater };
    } catch { /* unreadable: treat as first */ }
    return { ...r, firstEventText: true }; // the full text; marked told once it is delivered
  });
}

// After the hook has rendered and cut its output: record, for each rule that offered its full text, that the text
// is really in what goes out. Fail open: a marker that cannot be written only means the full text is offered again.
export function markEventTurnTold(rules, sessionId, delivered) {
  if (!sessionId) return;
  const out = String(delivered ?? '');
  for (const r of rules) {
    if (!r || !r.firstEventText || !out.includes(`\n- ${String(r.then || '').trim()}`)) continue;
    try {
      mkdirSync(stateFile('event-turn-told'), { recursive: true });
      writeFileSync(toldMarker(sessionId, r.id), '', { flag: 'wx' });
    } catch { /* EEXIST or unwritable: nothing to record */ }
  }
}

// Gates that read files outside the plugin's own state (the desktop app's session records, the repo's git config). At a
// session start they share one time budget, so a slow one silences only the rules behind it, never the rest.
const SLOW_GATES = new Set(['child_session', 'cloud-test-runners']);
export const SLOW_GATE_BUDGET_MS = 3000; // well under the handler's own 10 s limit

// `slow` (optional array) collects one { gate, ms, files } per slow gate whose budget ran out (the caller logs it).
// `gate` and `clock` are for tests.
export function matchRules({ scope, text, sessionId, subagent = false, assumeChild = false, cwd = '', assumeRunner = false, slow, gate = gateSatisfied, clock = Date.now } = {}) {
  if (scope === 'event-turn' && (subagent || !isEventTurn(text))) return [];
  const { rules } = readRules();
  const t0 = clock();
  const until = t0 + SLOW_GATE_BUDGET_MS;
  const noteSlow = (g, ms, files) => { if (slow && !slow.some((s) => s.gate === g)) slow.push({ gate: g, ms: Math.round(ms), files }); };
  const gateOpen = (r) => {
    const args = [r.gate, sessionId, assumeChild, r.gate === 'cloud-test-runners' ? subject : '', cwd, assumeRunner];
    try {
      if (scope !== 'session-start' || !SLOW_GATES.has(r.gate)) return gate(...args);
      if (clock() >= until) { noteSlow(r.gate, clock() - t0, 0); return false; }
      const budget = { until, clock };
      const ok = gate(...args, budget);
      if (budget.spent) noteSlow(r.gate, budget.spent.ms, budget.spent.files);
      return ok;
    } catch {
      return false; // a gate that throws silences its own rules only
    }
  };
  const replaced = legacySuppressed(); // standing rules an active knowledge record names in `legacy` (active mode only)
  const subject = scope === 'user-prompt' ? userOwnText(text) : String(text ?? '');
  return rules.map(effectiveRule).filter((r) => {
    if (!r.enabled) return false;
    if (r.scope !== scope) return false;
    if (replaced.has(r.id)) return false;
    // A worker cannot act on an orchestration rule (it cannot spawn, ask the
    // operator, or arm a wake), so a rule marked audience 'lead' stays out of a
    // subagent's session start. Unmarked rules, the operator's own included,
    // reach everyone.
    if (subagent && r.audience === 'lead') return false;
    if (!gateOpen(r)) return false;
    if (scope === 'always' || scope === 'session-start' || scope === 'event-turn') return true;
    if (typeof r.when !== 'string' || !r.when) return false;
    return regexTest(r.when, subject, `rule ${r.id} ${r.whenFrom === 'after' ? 'after.when' : 'when'}`);
  });
}

// The hook's hard output cap: the option `standing_rules_max_chars` when it is a positive number (so the option can
// raise the limit as well as lower it), else DEFAULT_OUTPUT_CAP; never above OUTPUT_CAP_CEILING.
// `sessionStart`: the session-start block alone reads standing_rules_session_start_max_chars first (when it is a
// positive number) and falls back to standing_rules_max_chars, so an unset option changes nothing.
export function sessionStartMaxChars() {
  const n = opt('standing_rules_session_start_max_chars', 0);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  const m = opt('standing_rules_max_chars', DEFAULT_MAX_CHARS);
  return Number.isFinite(m) && m > 0 ? Math.floor(m) : DEFAULT_MAX_CHARS;
}

export function outputCap({ sessionStart = false } = {}) {
  const sn = sessionStart ? opt('standing_rules_session_start_max_chars', 0) : 0;
  const n = Number.isFinite(sn) && sn > 0 ? sn : opt('standing_rules_max_chars', 0);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_OUTPUT_CAP;
  return Math.min(Math.floor(n), OUTPUT_CAP_CEILING);
}

// '' for an empty list — silence is the default state throughout this
// plugin. Otherwise a small header plus one bullet per rule's `then`,
// skipping any rule that would push past maxChars, then one closing line that
// counts the rules left out and names them (first six ids), so an operator
// whose rules outgrew the cap sees which ones instead of quietly losing them.
const BLOCK_HEADER = '\n\n[agent-companion: standing rules]';

// The one layout both renderRules and the budget report use, so they cannot disagree about what drops: each rule is a
// "\n- <then>" line, kept while the running length stays within `cap`, else dropped (and later, shorter rules may still fit).
function layoutRules(list, cap) {
  // The operator's own rules (a rule of their own, or a built-in whose text they rewrote) get their room first, in list
  // order; built-ins fill what is left, also in list order. The output keeps the list order. When everything fits this is
  // the plain in-order layout, byte for byte.
  const items = list.map((r) => {
    const line = `\n- ${String((r && r.then) || '').trim()}`;
    const id = r && typeof r.id === 'string' && r.id ? r.id : '(no id)';
    return { id, chars: line.length, line, dropped: false, operator: isOperatorRule(r) };
  });
  let used = BLOCK_HEADER.length;
  let wanted = BLOCK_HEADER.length;
  for (const pass of [true, false]) {
    for (const it of items) {
      if (it.operator !== pass) continue;
      if (used + it.chars > cap) it.dropped = true; else used += it.chars;
    }
  }
  for (const it of items) wanted += it.chars;
  return { lines: items.map(({ id, chars, line, dropped, operator }) => ({ id, chars, line, dropped, operator })), used, wanted, cap };
}

// `builtin === false` is a rule the operator wrote; a built-in with `operatorText` carries the operator's own wording.
export function isOperatorRule(r) {
  return !!r && (r.builtin === false || r.operatorText === true);
}

// Fire log (telemetry/standing-rules-fires.jsonl): one row per rule the hook laid out for injection, in the shape of
// knowledge-fires.jsonl (v, ts, session_id, agent_id, id, scope, chars) plus dropped:true (chars 0) for a rule the character
// cap cut. Append-only through the shared appendLog (fails open, nothing read), so a failure never touches the turn. Off
// switch: standing_rules_fire_log (default on). A rule refused as invalid never reaches matchRules, so it logs nothing.
export const RULE_FIRES_LOG = 'standing-rules-fires.jsonl';
export function logRuleFires({ rules, scope, cap, sessionId, agentId } = {}) {
  try {
    const list = Array.isArray(rules) ? rules : [];
    if (list.length === 0 || !opt('standing_rules_fire_log', true)) return;
    const ts = new Date().toISOString();
    const laid = layoutRules(list, typeof cap === 'number' ? cap : opt('standing_rules_max_chars', DEFAULT_MAX_CHARS));
    for (const [i, l] of laid.lines.entries()) {
      appendLog(RULE_FIRES_LOG, { ts, session_id: String(sessionId ?? ''), agent_id: agentId ? String(agentId) : '', id: l.id, scope: typeof scope === 'function' ? scope(list[i]) : scope, chars: l.dropped ? 0 : l.chars, dropped: !!l.dropped, operator: l.operator });
    }
  } catch { /* fail open */ }
}

export function renderRules(rules, { maxChars } = {}) {
  const list = Array.isArray(rules) ? rules : [];
  if (list.length === 0) return '';

  const cap = typeof maxChars === 'number' ? maxChars : opt('standing_rules_max_chars', DEFAULT_MAX_CHARS);
  const header = BLOCK_HEADER;
  const laid = layoutRules(list, cap);
  const body = laid.lines.filter((l) => !l.dropped).map((l) => l.line).join('');
  const dropped = laid.lines.filter((l) => l.dropped).map((l) => l.id);

  let out = header + body;
  if (dropped.length > 0) {
    const n = dropped.length;
    const named = dropped.slice(0, 6).join(', ') + (n > 6 ? ', ...' : '');
    out += `\n- (${n} more rule${n === 1 ? '' : 's'} dropped: over the ${cap}-char limit: ${named})`;
  }
  return out;
}

// The hook's cut of a rendered block at outputCap(). renderRules keeps the rules within its own cap and then
// appends the "(N more rules dropped ...)" note past it, so a plain slice at the same number would cut that note
// off and the operator would lose rules without being told. The note gets its own room on top of the cap.
const DROPPED_NOTE_RE = /\n- \(\d+ more rules? dropped: over the \d+-char limit: [^\n]*\)$/;
export function cutToCap(text, cap = outputCap()) {
  const s = String(text ?? '');
  const note = DROPPED_NOTE_RE.exec(s);
  if (!note) return s.slice(0, cap);
  return s.slice(0, Math.min(note.index, cap)) + note[0];
}

// ---- the session-start budget (0.31.57) -----------------------------------------------------------------------------
// The session-start block is cut at the standing_rules_session_start_max_chars budget (default: standing_rules_max_chars): the operator's own rules keep their place first, built-ins fill what is left, the output stays in rule order
// and a rule that does not fit is dropped with only a note inside the block itself. This renders the block the
// way hooks/standing-rules.mjs does, for the audiences it serves, and reports what would drop: `rules.mjs` warns after
// an edit, `rules.mjs budget` prints it, and the daily scout raises standing_rules_overflow from it.
//   lead        a lead session
//   lead-child  a lead that another session started (the worst case: it also gets child-coordinator-messages)
//   subagent    a worker whose SessionStart fires (it compacts): the rules with no `audience: lead`
export const BUDGET_AUDIENCES = ['lead', 'lead-child', 'subagent'];

export function sessionStartBudget(audience = 'lead') {
  const subagent = audience === 'subagent';
  const matched = matchRules({ scope: 'session-start', subagent, assumeChild: audience === 'lead-child', assumeRunner: true });
  const cap = Math.min(sessionStartMaxChars(), outputCap({ sessionStart: true }));
  const laid = layoutRules(matched, cap);
  return {
    audience,
    cap,
    capOption: Number(opt('standing_rules_session_start_max_chars', 0)) > 0 ? 'standing_rules_session_start_max_chars' : 'standing_rules_max_chars',
    used: laid.used,
    wanted: laid.wanted,
    headroom: cap - laid.wanted,
    rules: laid.lines.map((l) => ({ id: l.id, chars: l.chars, dropped: l.dropped })),
    dropped: laid.lines.filter((l) => l.dropped).map((l) => l.id),
  };
}

// The session-start block as the hook emits it (0.31.90). Same layout and cap as renderRules, but a rule that does not fit
// is not reported by a parenthetical at the END of the block (a lead's session start showed "(2 more rules dropped ...)"
// and nothing acted on it): the report goes FIRST, as a warning line that names every dropped rule, says the session is
// working without them and tells the lead to say so in its first report. The line rides on top of the cap (the hook cuts
// at the cap plus `extra`), so it is never the thing that gets cut. `extra` is 0 when nothing dropped.
export function renderSessionStart(matched) {
  const list = Array.isArray(matched) ? matched : [];
  const cap = sessionStartMaxChars();
  if (list.length === 0) return { text: '', cap, used: 0, wanted: 0, dropped: [], extra: 0 };
  const laid = layoutRules(list, cap);
  const dropped = laid.lines.filter((l) => l.dropped).map((l) => l.id);
  const kept = laid.lines.filter((l) => !l.dropped).map((l) => l.line).join('');
  if (dropped.length === 0) return { text: BLOCK_HEADER + kept, cap, used: laid.used, wanted: laid.wanted, dropped, extra: 0 };
  const n = dropped.length;
  const notice = `\n- WARNING, standing rules lost: ${n} session-start rule${n === 1 ? '' : 's'} dropped: over the ${cap}-char limit: ${dropped.slice(0, 12).join(', ')}${n > 12 ? ', ...' : ''}. You are working without ${n === 1 ? 'it' : 'them'}: tell the operator in your first report. Sizes: node "${PLUGIN_ROOT}/scripts/rules.mjs" budget`;
  return { text: BLOCK_HEADER + notice + kept, cap, used: laid.used, wanted: laid.wanted, dropped, extra: notice.length };
}

// The audiences whose session-start block would drop a rule right now: [] when none does.
export function sessionStartOverflow() {
  return BUDGET_AUDIENCES.map((a) => sessionStartBudget(a)).filter((b) => b.dropped.length > 0);
}

// One line per overflowing audience, for the CLI warning and the scout signal.
export function overflowLine(b) {
  const n = b.dropped.length;
  return `${b.audience}: ${n} rule${n === 1 ? '' : 's'} would drop (${b.dropped.join(', ')}); the block needs ${b.wanted} chars, the cap is ${b.cap}`;
}
