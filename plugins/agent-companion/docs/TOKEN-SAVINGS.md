# Token savings: every feature in one place

This lists the agent-companion features that cut token use or rework, grouped by how they save. Each row gives the option names, what the feature does, its default, how to turn it off, the measured effect and the script that measures it.

How to read it:

- **Off** is the setting that disables the feature: `node scripts/settings.mjs set <option> <value>` (or the plugin option of the same name). `settings.mjs list --all` shows every option with its current value.
- **Measured** figures are "measured on the maintainer's setup", over the date range given (the inventory was taken 2026-12-07). They are one machine's numbers, not a promise. "Not measured" means no saving was computed, even where a log exists.
- **Report** names the script that measures the feature. "Log only, no report script yet" means a telemetry file exists but nothing summarises it. Row formats are in [TELEMETRY.md](TELEMETRY.md); defaults and where they come from are in [DEFAULTS-ENVIRONMENT.md](DEFAULTS-ENVIRONMENT.md).
- A count of denials is how often a guard fired, not tokens saved.
- **Metric** names (0.35.0, ADR 0010 addendum): *estimator* = a saving computed from data, *holdout* = measured against sessions with the feature stepped down, *benefit* = incidents caught (safety features, never held out), *proposed* = the ledger report suggests deprecating or merging it; only the maintainer removes anything. Figures are shares of usage, not tokens.

## 1. Smaller input (context kept out)

Everything in context is re-read on each turn, so a token kept out saves many times over.

| Feature and options | What it does | Default | Off | Measured (maintainer's setup) | Report |
|---|---|---|---|---|---|
| Bash output tail: `bash_tail`, `bash_tail_permission_modes`, `max_wrapped_command_chars` | Known long-running commands (test, build, install) write to a file; only the last 20-60 lines come back. | on, in bypassPermissions only | `bash_tail` false | 14 days: 62 commands wrapped, 1,102,569 bytes produced, 92,930 chars returned, 1,009,639 chars kept out | `bash-tail-report.mjs` |
| Subagent Read cap: `read_cap`, `read_cap_lines` (300) | A Read with no limit of a file over 300 lines is rewritten to a 300-line read. | on | `read_cap` false | Metric: estimator, from the new `read-cap.jsonl` (lines cut beyond the cap, minus later re-reads of the same file). First result in about 1 week. Background: about 21 worker runs hit the handoff limit on 2026-11-21. | Feature ledger |
| Read dedupe: `read_dedupe` | Denies a repeat Read of unchanged lines already in context (2000+ chars, under 30 minutes). | on | `read_dedupe` false | 2026-10-04 to 2026-12-07: 239 denials, 440,875 chars avoided. Before the build: 654 repeat reads in 7 days. | Log only, no report script yet (`read-dedupe.jsonl`) |
| Shell-read guard, read budget, outline: `read_budget`, `read_budget_lines` (400) | `cat`, `sed -n` or `head` of one file counts as a Read on the same ledger, with a per-file line budget and an outline on the first big read. | on | `read_budget` false | 2,356 outlines and 442 nudges logged. In a 38-writer sample, shell reads were 22% of writer context. | Log only, no report script yet |
| Lean ladder workers: ladder agent `disallowedTools`, no Skill listing | The worker rungs drop Artifact, desktop MCP servers, browsers and Skill, so each spawn starts smaller. | on (shipped agents) | Edit the agent files | Subagent startup about 30K tokens under 0.31.2; the per-feature saving is not isolated. See [lean-verification](lean-verification). | Not measured |
| Git brief: `git_brief` | One line of git state at session and subagent start, replacing git status and fetch calls. | on (trial) | `git_brief` false | Before the build: about 5,100 read-only git Bash calls and 882 fetches in 7 days. Metric: holdout, git-state Bash calls per session. | Feature ledger (`git-brief.jsonl`) |
| Memory search: `memory_search`, `memory_search_max_tokens` (2000), `memory_brief`, `memory_brief_mode` | BM25 search over memory with a capped answer; optionally one spawn-time line pointing workers at it. | search off, brief off | leave both false | 2 queries, median 1,136 tokens returned, 2,272 returned against 12,606 in the files hit. That is an upper bound, not a saving. Metric for the spawn pointer: holdout, memory-file reads and worker usage per spawn. The CLI search itself is a deprecate candidate under 10 non-test queries in 28 days. | `memory-search.mjs stats`, feature ledger |
| Code graph: `code_graph`, `code_graph_projects`, `code_graph_excludes`, `code_graph_nudge_cap` | A graph query in place of Grep or Glob sweeps, with a capped nudge line. Not applied to a repo listed in `code_index_projects`. See [ADR 0009](../../../docs/adr/0009-code-graph-opt-in.md). | off | `code_graph` off | Not measured: 0 nudges, 3 queries so far | `code-graph.mjs stats` |
| Code index: `code_store`, `code_index`, `code_index_projects`, `code_index_budget_tokens` (1500), `code_index_read_narrow` | One capped answer from a local index of definitions and text across projects, in place of Grep, Glob and Read sweeps. A whole-word or fixed-string `grep` in Bash is silently answered from the index; a Read of a big file can be narrowed to the symbol just searched for (off by default). Needs Node with `node:sqlite`. See [CODE-INDEX.md](CODE-INDEX.md). | off | `code_index` false | Not measured yet. Metric: holdout, discovery tokens per session (results of Grep, Glob, Read, search-shaped shell calls and index calls, plus the feature's own lines), treated against control with a 90% bootstrap, also by repo size. Guards (activity, not benefit): fallback, widen and shadow mismatch rates, pass-through reasons. | Feature ledger (`code-index.jsonl`), `code-index.mjs stats` |
| Lesson recall: `lesson_recall` | Before an Edit or Write on a file that has memory lessons anchored to it, adds those lessons as context (at most 600 characters, once per file per agent per session). Anchors are written by `code-index.mjs anchor`. Needs `code_store`. | off | `lesson_recall` false | Not measured yet. Metric: holdout, rework per edited file that has an anchored lesson: extra edits to the file plus failing test or build runs soon after. Reads `unproven` until anchors exist on files agents edit. | Feature ledger (`code-index.jsonl`, `recall` rows) |
| Standing rules: `standing_rules` and `standing_rules_*` | Re-injects a rule only when its condition fires, instead of always-on text. | on | `standing_rules` false | Budget checked at 0.31.57; fires are logged; the saving is not measured. | Log only, no report script yet (`standing-rules-fires.jsonl`) |

## 2. Fewer turns and less waiting

| Feature and options | What it does | Default | Off | Measured (maintainer's setup) | Report |
|---|---|---|---|---|---|
| Poll guard: `poll_guard`, `poll_guard_*` | Advisory on short or no-op ScheduleWakeup and Monitor polling. | on | `poll_guard` false | 64 guard rows logged. Metric: holdout, no-op wakes per session. | `poll-guard-report.mjs`, feature ledger |
| Worker one-wait guard: `worker_wait_advisory`, `worker_wait_guard`, `worker_wait_rewrite` | A worker's first sleep or poll loop gets a hint; a repeat within 15 minutes is denied or rewritten to one background wait. | on, deny-repeat | `worker_wait_guard` off | 1,466 denials; the 15-minute window was sized from 87 observed gaps | Log only, no report script yet (`worker-wait.jsonl`) |
| GitHub watch guard and pr-wait back-off: `gh_watch_guard` (deny), `pr_wait` | A second `gh run watch` or `gh pr checks --watch` on a target already being watched is refused, and a watch gets a 30 s interval floor. `pr-wait.mjs` backs off on a low API limit and shares one wait per target. | on, deny | `gh_watch_guard` off | Not measured yet. Avoids GitHub rate-limit exhaustion (13 parallel watchers on one run emptied the REST limit) and the retries and rework it caused. Metric: `gh-watch` deny rows in `worker-wait.jsonl` and `rate_waits`, `attached` and `rate-limited` rows in `pr-wait.jsonl`. | Log only, no report script yet; release watch (`ghwatch:`) |
| PR and CI wait: `pr_wait`, `wait_loop_cap_minutes` (60) | `pr-wait.mjs` is one blocking call in place of poll loops. | on | `pr_wait` false | Metric: estimator, polls avoided per `pr-wait.jsonl` end row times the mean cost of a poll. | Feature ledger (`pr-wait.jsonl`) |
| Resume guard: `resume_guard`, `resume_guard_min_tokens` (50000) | Warns before messaging a stopped worker whose prompt cache has expired, since the whole context would be rewritten (150-330K tokens). | on | `resume_guard` false | A cold resume costs about 8 times a fresh worker on its first call (0.71-1.03 units against 0.08-0.10). Proposed: deprecate (0 warn rows since 2026-11-09; the doctrine it enforced was reversed). | Feature ledger |
| Keep-warm: `keep_warm` (max 180 minutes) | Keeps the lead's 1-hour cache warm while helpers run. | on | `keep_warm` false | Metric: estimator, idle gaps over 60 minutes bridged by a ping that were followed by a real turn, times the avoided cache rebuild minus the ping cost. | Feature ledger (`prompt-cache-keep-warm.jsonl`) |
| Question dialog gate: `question_dialog` | Refuses blocking dialogs where a question in the closing message does the job. | auto | `question_dialog` off | Metric: holdout, minutes messages sat queued behind an open dialog. | Feature ledger |
| Resource queue and gate: `resource_gate` | Heavy commands go through the resource queue; rewritten, not denied. See [resource-queue.md](resource-queue.md). | deny (rewrite when configured) | `resource_gate` off | Reclassified as a safety feature (machine contention). Metric: benefit, heavy runs serialized (`queued` rows with `wait_ms` above 0). | Feature ledger (`resource-gate.jsonl`) |
| Review recursion and round guards | Stop review loops. | on | See the Features table in the README | 3 and 12 denials | Not measured |
| Step budget: `step_budget` | Warns, then stops, a runaway step count. | on | `step_budget` false | 149 denials | Log only, no report script yet |
| Notice hold: `notice_hold` | Holds the notice a lead gets when a worker pauses on its own background work (no model turn) and hands its text over with the next prompt that runs. | on | `notice_hold` false | Metric: estimator, from `notice-hold.jsonl`: the lead's context not re-read per held notice (`contextTokens` at the cache-read price). The handed-over text is not subtracted here: it is charged once, as a cost, through its text marker. Counts are measured: notices held, let through by reason, texts handed over, dropped or never confirmed; the saving is priced, so it reads as an estimate. | Feature ledger (printed under the table) |

## 3. Cheaper model

| Feature and options | What it does | Default | Off | Measured (maintainer's setup) | Report |
|---|---|---|---|---|---|
| Delegation guard: `delegation_guard`, `delegation_threshold` (4), `delegation_guard_scope` | The main thread's 4th execution-class call in a row is warned about (or denied in `block` mode) and pointed at a ladder rung, so work moves to cheaper models. | warn | `delegation_guard` off | 3,289 denials since 2026-08-29; the saving is not measured. | Log only, no report script yet |
| Inherit guard: `inherit_guard` | A spawn with no model, from a premium lead, is warned about or refused. | warn | No off value: `warn` is the lowest setting, `block` the strictest | 19 denials on the maintainer's setup (set to block there) | Log only, no report script yet |
| Spawn guard family: `premium_cap` (2), `warrant_required`, `type_line_required`, `fit_guard`, `fit_over_autofix`, `effort_fit_policy`, `project_route_guard`, `project_effort_fill`, `opus_writer_policy`, `lookup_role_policy` | Cap premium fan-out, require a TYPE line, fix over- and under-sized spawns, keep Opus off writers. | mostly on, deny or autofix | Each option's own off value; see the Features table | Denials: fit 141, type line required 70, warrant 45, premium cap 18, routing autofix 17, Opus code edit 2. | Log only, no report script yet |
| Routing table and recommend: `routing_profile`, `/ac recommend` | Picks the lowest sufficient model and effort per task type. See [ROUTING.md](ROUTING.md). | on | `routing_profile` false | Judged net of rework: extra effort on writers did not cut rework, while Sonnet reviewers at high effort found more defects per review than lower effort. | Not measured |
| API credits for reviews and workers: `api_review_route`, `api_credits_review_ratio` | Reviews run on separate API credits instead of the plan, saving plan units. | off | `api_review_route` off | Live 2026-11-01: a small review cost about $0.005 on Haiku and $0.06 on Sonnet. Metric: estimator, plan units of an equivalent plan review per API review (`api-reviews.jsonl`), dollars shown beside. | Feature ledger |
| Self-review parity | Every writer gets a reviewer at least as strong as its own tier or the floor. See [SELF-REVIEW.md](SELF-REVIEW.md). | on | See SELF-REVIEW.md | About 1.05 reviewers per writer; Sonnet at high effort found 1.23 defects per review against 0.67. Metric: holdout, review FIX rate and post-pass defects per writer. | Feature ledger |
| Resume against fresh doctrine | Continue a worker only while its cache is warm (under 5 minutes) and short; else start fresh. | doctrine | n/a | A continued worker costs about 2x per call; the first call after a cold resume about 8x. | Not measured |

## 4. Smaller output and less rework

| Feature and options | What it does | Default | Off | Measured (maintainer's setup) | Report |
|---|---|---|---|---|---|
| Brevity contract: `brevity`, `brevity_peer`, `brevity_reinforce`, `brevity_stop_gate` | A reporting contract appended to every spawn brief. | on, stop gate off | `brevity` false | No saving stated | `brevity.mjs` (reports configuration only) |
| Coordinator message gate: `coordinator_message_gate` | A child's message to its coordinator needs a tag line. | block | `coordinator_message_gate` off | Metric: estimator, final denies times a coordinator wake-up's cost (`coordinator-messages.jsonl`). | Feature ledger |
| Scope tripwire: `scope_tripwire` | Denies unrequested new files. | on | `scope_tripwire` false | 113 denials | Log only, no report script yet |
| Redo alert: `redo_alert` | Flags repeated redo. | on | `redo_alert` false | 391 rows. Metric: holdout, further same-type spawns after the alert. | Feature ledger |
| Runaway check: `runaway_turns` (300), `runaway_usd` | Flags a runaway spawn to the lead. | on | Set the limits to 0 | Proposed: merge. The recorder moves into telemetry; the lead notice joins the session budget notice. | Feature ledger |
| Knowledge check: `knowledge_check` | One web check before the first edit for build-type tasks. See [ADR 0007](../../../docs/adr/0007-knowledge-check-by-type.md). | on | `knowledge_check` false | Metric: holdout, review blockers and partials per builder worker. | `knowledge-cost.mjs`, feature ledger |
| Knowledge capture and actions: `knowledge_capture`, `knowledge_actions` | The operator's own rules are shown at the matching action. Workers' LESSON lines become a weekly list of repeated problems for a permanent fix. See [KNOWLEDGE.md](KNOWLEDGE.md). | capture on, actions `operator` | `knowledge_capture` false | Metric: holdout, operator corrections per 100 prompts; permanent fixes recorded with `knowledge.mjs repeats --fixed`. | Feature ledger |
| Struggle detector: `struggle_detector` | Alerts when corrections repeat. | on | `struggle_detector` false | Metric: holdout, flagged prompts after a fire and corrections per session. | Feature ledger |
| Command guards: python stdin, kill by name, env dump, push delete | Deny known costly-failure commands. | deny | Each guard's own option | Denials: python stdin 1,194, push delete 251, kill by name 103, env dump 90 | Log only, no report script yet |
| Main-checkout guard | Denies edits in the shared main checkout. | on | See the README | 1 denial | Log only, no report script yet |
| Namegate, ladder check, capacity probe: `namegate`, `namegate_autofill`, `ladder_check`, `capacity_probe` | Name autofill, broken-ladder detection, a concurrency estimate at session start. | on | Each option false | `namegate`: estimator, autofilled workers later addressed by name times a fresh spawn's startup cost. `ladder_check`: reclassified as safety, benefit = broken or stale ladders caught (`ladder-check.jsonl`). `capacity_probe`: merged into `resource_gate` in 0.36.1 (the line rides on the session-start resource line; the option is a deprecated no-op). | Feature ledger |

## 5. Context ceilings and compaction

| Feature and options | What it does | Default | Off | Measured (maintainer's setup) | Report |
|---|---|---|---|---|---|
| Worker handoff: `subagent_handoff_limits`, `subagent_context_notice_tokens`, `subagent_auto_handoff` | A notice near 110K tokens, an automatic handoff record, and a hard deny past 150K. Calls past 150K were about 40% of subagent cost. | on | `subagent_handoff_limits` false | 2026-11-21 onward: 6,353 rows, 87 hard-limit denials; 21% of workers finished within 5 turns of the notice. | Log only, no report script yet (`handoff-limit.jsonl`) |
| Subagent ceiling: `subagent_ceiling_tokens` | The older nudge. | 0 (off) | already off | Lead handoffs saved nothing against compaction (2026-10-09). | Not measured |
| Auto-compact window: `api_auto_compact_window` and the harness `autoCompactWindow` | Workers compact at about 217K tokens with a 250000 window. | 250000 | Set a different window | A 183000 trial raised compactions 15x (26 to 407 a week) with no saving and was reverted. | Cache advisor (`cache-advisor.mjs`) |
| Session checkpoint: `checkpoint`, `checkpoint_auto_precompact`, `checkpoint_compact_min_tokens` (140000) | Saves durable state before compaction and re-injects it after. See [CHECKPOINT.md](CHECKPOINT.md). | on | `checkpoint` false | Metric: holdout, files re-read within 20 turns after a compaction (counted from transcripts; `checkpoint.jsonl` holds save rows only). | Feature ledger |
| Cache advisor: `cache_advisor_max_ms` | Reports whether the 1-hour cache pays for itself. | report only | n/a | Global 1-hour cache: -0.46% and -0.85% of API cost (break-even); workers stay on 5 minutes. | `cache-ttl.mjs` and the cache advisor |

## 6. Other features with a metric from 0.35.0

Features that have no row above, or that moved class. Same metric names as the legend.

| Feature | Class | Metric |
|---|---|---|
| Plan allowance: `plan_allowance` | token | No holdout. Benefit: workers whose `final_pct` stayed at or under 100 (overrun is `final_pct > 100`; rows in `allowance.jsonl`, see TELEMETRY.md). The meter itself is telemetry. |
| Project tier: `project_tier` | token | Estimator: low-risk writer spawns that skipped a reviewer times a review's cost. Guardrail: high-risk landings without review must be 0. |
| Session signals: `session_signals` (absorbs scout surface) | token | No holdout; the corrections counter is a report-only placeholder (`session-signals.jsonl`, see TELEMETRY.md). |
| Artifact watch, self-update, routine pins, window check | safety | Benefit: incidents caught (`artifact-watch.jsonl`, `self-update.jsonl`, `routine-pin` denials, `status-checks.jsonl`). Never held out. |
| Daily ops, memory vault | infrastructure | Inject no text; excluded from the deprecation rule. |

## Removed in 0.36.18

Four features were removed because the ledger found no measured saving or benefit for any of them. Settings that still name their options are read without an error and change nothing ([Removed features](../README.md#removed-features) lists the options).

| Feature | Last state | What the measurements showed |
|---|---|---|
| Subagent memory budget (`memory_budget`) | A no-op since 0.36.1 | On the maintainer's setup it ran at every session start, with an average of 42 ms of CPU and no text added (50 runs in 25 sessions, 2026-12-12 to 2026-12-13). |
| Status checks (`publish_check`, `chip_check`) | No-ops since 0.36.1 | No run in that window. `window_check` is a separate safety check and stays. |
| MCP failure hint (`mcp_failure_*`) | Live until 0.36.17 | 178 failed MCP calls from 2026-12-04 to 2026-12-13, and the hint was given on none of them. Each failure cost one hook process, about 86 ms of CPU (9 runs). |
| Main compact floor (`main_compact_floor_tokens`) | Off since 2026-11-17 (367000 from 2026-10-06) | No saving was measured while it was on. Claude Code's own compact window does the job. |

What the removal saves: no tokens and no wait worth counting. In the feature ledger (2026-11-14 to 2026-12-11) the four features together cost 0.0023% of usage (0.0017% from memory budget, 0.0006% from status checks, none from the other two). Read as a share of one account's weekly limit, that is at most 0.0023%, about 0.07 plan units a week (1% of the weekly limit is 28.6 units), and part of that window is from before the 0.36.1 no-ops. In hook time: the session-start handler ran in parallel with the others and was never the slowest, so it added no wait; it took about 0.08 s of CPU per session (42 ms a run, two runs a session). The MCP failure hook took about 1.5 s of CPU a day at the 18 failures a day measured. The change also removes one hook registration (the `PostToolUseFailure` entry for `^mcp__`, a process of its own per failure) and leaves about 470 fewer lines of code and 320 fewer lines of tests.

## Cost side: the plugin's own hook overhead

The hooks are not free. Measured on the maintainer's setup over 7 days: 50,656 hook processes for 7,249 tool calls. A Bash call starts about 6.9 hook processes, with a median CPU time of 682 ms. Hook notices are display-only, so they add no plan units. The script is `hook-timing.mjs`. Count this against the savings above when judging whether a guard is worth keeping.

Since 0.36.4 a dispatcher runs the handlers of an event in one process ([ADR 0013](../../../docs/adr/0013-hook-dispatcher.md)), so those figures describe the 0.36.3 and earlier layout. The new figures are modelled, not measured: from the same peak window (about 1.2 Bash calls a second) the plan expects a Bash call to start 2 of our Node processes instead of about 7 to 10, and our Node starts to fall from about 13 a second to about 3 (about 70 to 77%). The measured 8.5 to 10.3 starts a second before the change comes from hook-timing rows. The measured figure after install (processes per tool call from `hook-timing.mjs`, and a process-start census) replaces the modelled one in this paragraph once taken.
