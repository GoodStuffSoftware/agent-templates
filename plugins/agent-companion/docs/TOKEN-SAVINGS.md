# Token savings: every feature in one place

This lists the agent-companion features that cut token use or rework, grouped by how they save. Each row gives the option names, what the feature does, its default, how to turn it off, the measured effect and the script that measures it.

How to read it:

- **Off** is the setting that disables the feature: `node scripts/settings.mjs set <option> <value>` (or the plugin option of the same name). `settings.mjs list --all` shows every option with its current value.
- **Measured** figures are "measured on the maintainer's setup", over the date range given (the inventory was taken 2026-12-07). They are one machine's numbers, not a promise. "Not measured" means no saving was computed, even where a log exists.
- **Report** names the script that measures the feature. "Log only, no report script yet" means a telemetry file exists but nothing summarises it. Row formats are in [TELEMETRY.md](TELEMETRY.md); defaults and where they come from are in [DEFAULTS-ENVIRONMENT.md](DEFAULTS-ENVIRONMENT.md).
- A count of denials is how often a guard fired, not tokens saved.

## 1. Smaller input (context kept out)

Everything in context is re-read on each turn, so a token kept out saves many times over.

| Feature and options | What it does | Default | Off | Measured (maintainer's setup) | Report |
|---|---|---|---|---|---|
| Bash output tail: `bash_tail`, `bash_tail_permission_modes`, `max_wrapped_command_chars` | Known long-running commands (test, build, install) write to a file; only the last 20-60 lines come back. | on, in bypassPermissions only | `bash_tail` false | 14 days: 62 commands wrapped, 1,102,569 bytes produced, 92,930 chars returned, 1,009,639 chars kept out | `bash-tail-report.mjs` |
| Subagent Read cap: `read_cap`, `read_cap_lines` (300) | A Read with no limit of a file over 300 lines is rewritten to a 300-line read. | on | `read_cap` false | Not measured. About 21 worker runs hit the handoff limit on 2026-11-21, mostly through whole-file reads. | Log only, no report script yet |
| Read dedupe: `read_dedupe` | Denies a repeat Read of unchanged lines already in context (2000+ chars, under 30 minutes). | on | `read_dedupe` false | 2026-10-04 to 2026-12-07: 239 denials, 440,875 chars avoided. Before the build: 654 repeat reads in 7 days. | Log only, no report script yet (`read-dedupe.jsonl`) |
| Shell-read guard, read budget, outline: `read_budget`, `read_budget_lines` (400) | `cat`, `sed -n` or `head` of one file counts as a Read on the same ledger, with a per-file line budget and an outline on the first big read. | on | `read_budget` false | 2,356 outlines and 442 nudges logged. In a 38-writer sample, shell reads were 22% of writer context. | Log only, no report script yet |
| Lean ladder workers: ladder agent `disallowedTools`, no Skill listing | The worker rungs drop Artifact, desktop MCP servers, browsers and Skill, so each spawn starts smaller. | on (shipped agents) | Edit the agent files | Subagent startup about 30K tokens under 0.31.2; the per-feature saving is not isolated. See [lean-verification](lean-verification). | Not measured |
| Git brief: `git_brief` | One line of git state at session and subagent start, replacing git status and fetch calls. | on (trial) | `git_brief` false | Before the build: about 5,100 read-only git Bash calls and 882 fetches in 7 days. Effect since is not reported. | Log only, no report script yet (`git-brief.jsonl`) |
| Subagent memory budget: `memory_budget`, `memory_budget_tokens` (3000) | Caps the memory index text shown to workers and flags memory a worker cannot reach. | on | `memory_budget` false | Not measured | Not measured |
| Memory search: `memory_search`, `memory_search_max_tokens` (2000), `memory_brief`, `memory_brief_mode` | BM25 search over memory with a capped answer; optionally one spawn-time line pointing workers at it. | search off, brief off | leave both false | 2 queries, median 1,136 tokens returned, 2,272 returned against 12,606 in the files hit. That is an upper bound, not a saving. | `memory-search.mjs stats` |
| Code graph: `code_graph`, `code_graph_projects`, `code_graph_excludes`, `code_graph_nudge_cap` | A graph query in place of Grep or Glob sweeps, with a capped nudge line. See [ADR 0009](../../../docs/adr/0009-code-graph-opt-in.md). | off | `code_graph` off | Not measured: 0 nudges, 3 queries so far | `code-graph.mjs stats` |
| Standing rules: `standing_rules` and `standing_rules_*` | Re-injects a rule only when its condition fires, instead of always-on text. | on | `standing_rules` false | Budget checked at 0.31.57; fires are logged; the saving is not measured. | Log only, no report script yet (`standing-rules-fires.jsonl`) |

## 2. Fewer turns and less waiting

| Feature and options | What it does | Default | Off | Measured (maintainer's setup) | Report |
|---|---|---|---|---|---|
| Poll guard: `poll_guard`, `poll_guard_*` | Advisory on short or no-op ScheduleWakeup and Monitor polling. | on | `poll_guard` false | 64 guard rows logged | `poll-guard-report.mjs` (printed nothing on this setup) |
| Worker one-wait guard: `worker_wait_advisory`, `worker_wait_guard`, `worker_wait_rewrite` | A worker's first sleep or poll loop gets a hint; a repeat within 15 minutes is denied or rewritten to one background wait. | on, deny-repeat | `worker_wait_guard` off | 1,466 denials; the 15-minute window was sized from 87 observed gaps | Log only, no report script yet (`worker-wait.jsonl`) |
| PR and CI wait: `pr_wait`, `wait_loop_cap_minutes` (60) | `pr-wait.mjs` is one blocking call in place of poll loops. | on | `pr_wait` false | Not measured | Log only, no report script yet (`pr-wait.jsonl`) |
| Resume guard: `resume_guard`, `resume_guard_min_tokens` (50000) | Warns before messaging a stopped worker whose prompt cache has expired, since the whole context would be rewritten (150-330K tokens). | on | `resume_guard` false | A cold resume costs about 8 times a fresh worker on its first call (0.71-1.03 units against 0.08-0.10). | Not measured |
| Keep-warm: `keep_warm` (max 180 minutes) | Keeps the lead's 1-hour cache warm while helpers run. | on | `keep_warm` false | Not measured | Log only, no report script yet (`prompt-cache-keep-warm.jsonl`) |
| Question dialog gate: `question_dialog` | Refuses blocking dialogs where a question in the closing message does the job. | auto | `question_dialog` off | Not measured | Not measured |
| Resource queue and gate: `resource_gate` | Heavy commands go through the resource queue; rewritten, not denied. See [resource-queue.md](resource-queue.md). | deny (rewrite when configured) | `resource_gate` off | Not summarised | Log only, no report script yet (`resource-gate.jsonl`) |
| Review recursion and round guards | Stop review loops. | on | See the Features table in the README | 3 and 12 denials | Not measured |
| Step budget: `step_budget` | Warns, then stops, a runaway step count. | on | `step_budget` false | 149 denials | Log only, no report script yet |

## 3. Cheaper model

| Feature and options | What it does | Default | Off | Measured (maintainer's setup) | Report |
|---|---|---|---|---|---|
| Delegation guard: `delegation_guard`, `delegation_threshold` (4), `delegation_guard_scope` | The main thread's 4th execution-class call in a row is warned about (or denied in `block` mode) and pointed at a ladder rung, so work moves to cheaper models. | warn | `delegation_guard` off | 3,289 denials since 2026-08-29; the saving is not measured. | Log only, no report script yet |
| Inherit guard: `inherit_guard` | A spawn with no model, from a premium lead, is warned about or refused. | warn | No off value: `warn` is the lowest setting, `block` the strictest | 19 denials on the maintainer's setup (set to block there) | Log only, no report script yet |
| Spawn guard family: `premium_cap` (2), `warrant_required`, `type_line_required`, `fit_guard`, `fit_over_autofix`, `effort_fit_policy`, `project_route_guard`, `project_effort_fill`, `opus_writer_policy`, `lookup_role_policy` | Cap premium fan-out, require a TYPE line, fix over- and under-sized spawns, keep Opus off writers. | mostly on, deny or autofix | Each option's own off value; see the Features table | Denials: fit 141, type line required 70, warrant 45, premium cap 18, routing autofix 17, Opus code edit 2. | Log only, no report script yet |
| Routing table and recommend: `routing_profile`, `/ac recommend` | Picks the lowest sufficient model and effort per task type. See [ROUTING.md](ROUTING.md). | on | `routing_profile` false | Judged net of rework: extra effort on writers did not cut rework, while Sonnet reviewers at high effort found more defects per review than lower effort. | Not measured |
| API credits for reviews and workers: `api_review_route`, `api_credits_review_ratio` | Reviews run on separate API credits instead of the plan, saving plan units. | off | `api_review_route` off | Live 2026-11-01: a small review cost about $0.005 on Haiku and $0.06 on Sonnet. The plan-unit saving is not stated. | Not measured |
| Self-review parity | Every writer gets a reviewer at least as strong as its own tier or the floor. See [SELF-REVIEW.md](SELF-REVIEW.md). | on | See SELF-REVIEW.md | About 1.05 reviewers per writer; Sonnet at high effort found 1.23 defects per review against 0.67. | Not measured |
| Resume against fresh doctrine | Continue a worker only while its cache is warm (under 5 minutes) and short; else start fresh. | doctrine | n/a | A continued worker costs about 2x per call; the first call after a cold resume about 8x. | Not measured |

## 4. Smaller output and less rework

| Feature and options | What it does | Default | Off | Measured (maintainer's setup) | Report |
|---|---|---|---|---|---|
| Brevity contract: `brevity`, `brevity_peer`, `brevity_reinforce`, `brevity_stop_gate` | A reporting contract appended to every spawn brief. | on, stop gate off | `brevity` false | No saving stated | `brevity.mjs` (reports configuration only) |
| Coordinator message gate: `coordinator_message_gate` | A child's message to its coordinator needs a tag line. | block | `coordinator_message_gate` off | Not measured | Log only, no report script yet |
| Scope tripwire: `scope_tripwire` | Denies unrequested new files. | on | `scope_tripwire` false | 113 denials | Log only, no report script yet |
| Redo alert: `redo_alert` | Flags repeated redo. | on | `redo_alert` false | 391 rows | Log only, no report script yet |
| Runaway check: `runaway_turns` (300), `runaway_usd` | Flags a runaway spawn to the lead. | on | Set the limits to 0 | Not measured | Log only, no report script yet |
| Knowledge check: `knowledge_check` | One web check before the first edit for build-type tasks. See [ADR 0007](../../../docs/adr/0007-knowledge-check-by-type.md). | on | `knowledge_check` false | Not measured | `knowledge-cost.mjs` (printed no data for 14 days) |
| Knowledge capture and actions: `knowledge_capture`, `knowledge_actions` | LESSON lines become records that fire on the matching action. See [KNOWLEDGE.md](KNOWLEDGE.md). | capture on, actions in shadow | `knowledge_capture` false | Shadow fires logged; net token saving not measured | Log only, no report script yet |
| Struggle detector: `struggle_detector` | Alerts when corrections repeat. | on | `struggle_detector` false | Not measured | Not measured |
| Command guards: python stdin, kill by name, env dump, push delete | Deny known costly-failure commands. | deny | Each guard's own option | Denials: python stdin 1,194, push delete 251, kill by name 103, env dump 90 | Log only, no report script yet |
| Main-checkout guard | Denies edits in the shared main checkout. | on | See the README | 1 denial | Log only, no report script yet |
| Namegate, ladder check, capacity probe: `namegate`, `namegate_autofill`, `ladder_check`, `capacity_probe` | Name autofill, broken-ladder detection, a concurrency estimate at session start. | on | Each option false | Not measured | Not measured |

## 5. Context ceilings and compaction

| Feature and options | What it does | Default | Off | Measured (maintainer's setup) | Report |
|---|---|---|---|---|---|
| Worker handoff: `subagent_handoff_limits`, `subagent_context_notice_tokens`, `subagent_auto_handoff` | A notice near 110K tokens, an automatic handoff record, and a hard deny past 150K. Calls past 150K were about 40% of subagent cost. | on | `subagent_handoff_limits` false | 2026-11-21 onward: 6,353 rows, 87 hard-limit denials; 21% of workers finished within 5 turns of the notice. | Log only, no report script yet (`handoff-limit.jsonl`) |
| Subagent ceiling: `subagent_ceiling_tokens` | The older nudge. | 0 (off) | already off | Lead handoffs saved nothing against compaction (2026-10-09). | Not measured |
| Auto-compact window: `api_auto_compact_window` and the harness `autoCompactWindow` | Workers compact at about 217K tokens with a 250000 window. | 250000 | Set a different window | A 183000 trial raised compactions 15x (26 to 407 a week) with no saving and was reverted. | Cache advisor (`cache-advisor.mjs`) |
| Main compact floor: `main_compact_floor_tokens` | Lets the main session compact later (needs function hooks). | 0 (off) | already off | Was 367000 from 2026-10-06 to 2026-11-17, then switched off. | Not measured |
| Session checkpoint: `checkpoint`, `checkpoint_auto_precompact`, `checkpoint_compact_min_tokens` (140000) | Saves durable state before compaction and re-injects it after. See [CHECKPOINT.md](CHECKPOINT.md). | on | `checkpoint` false | Not measured | Log only, no report script yet |
| Cache advisor: `cache_advisor_max_ms` | Reports whether the 1-hour cache pays for itself. | report only | n/a | Global 1-hour cache: -0.46% and -0.85% of API cost (break-even); workers stay on 5 minutes. | `cache-ttl.mjs` and the cache advisor |

## Cost side: the plugin's own hook overhead

The hooks are not free. Measured on the maintainer's setup over 7 days: 50,656 hook processes for 7,249 tool calls. A Bash call starts about 6.9 hook processes, with a median CPU time of 682 ms. Hook notices are display-only, so they add no plan units. The script is `hook-timing.mjs`. Count this against the savings above when judging whether a guard is worth keeping.
