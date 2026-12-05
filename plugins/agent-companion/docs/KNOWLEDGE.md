# Knowledge records: rules and lessons that fire on the action they govern

Build spec for agent-companion 0.31.92. Approved by the operator 2026-12-05. All parts ship in ONE release on branch `release/0.31.92` (legs push only there; merge, never rebase; `git pull --no-rebase origin release/0.31.92` before every push). This file is public-safe; leg 1 commits it as `plugins/agent-companion/docs/KNOWLEDGE.md` and later legs edit that copy to match what was built.

## Problem (measured)

- Rules are delivered per channel (session start, prompt, spawn brief, event turn) under char caps. Measured on a real install: lead session start 2957/3400, child lead 3311/3400, one spawn brief 4131/4200; a brief that matches every keyword wants 12,438 chars and drops 4+ whole rules. `lib/session-delta.mjs` slices rule text at 400 chars, so rules arrive cut mid-sentence.
- A rule read hours before the action it governs gets ignored (IFScale; Lost in the Middle; context-curation work showing irrelevant rules lower compliance).
- Learning has no scope. A global operator preference lands in whichever project's memory the session ran in. The same rule lives in up to four stores and drifts. Nothing in the plugin promotes a project lesson to global or proposes generic lessons to the public library.

## Goals

1. One canonical record per rule or lesson, with scope, triggers and enforcement.
2. Rules fire on the action they govern (before or after a tool call), not by channel.
3. Capture happens in hooks at fixed moments (operator "remember"-type words, frustration phrases, worker `LESSON:` lines, repeated guard refusals) through one upsert path that never creates a second live copy.
4. Promotion from data. Supersede or retire, never delete.
5. Engine, schema and tooling ship in the plugin; records live in user data.

Prior art: claude-reflect (correction-phrase capture, queue, scope pick, dedupe), Graphiti/ACE (supersede with history, delta updates), Kiro/Cursor/Claude Code `paths:` (scoped rules), OpenAI Agents SDK tool guardrails / ADK before_tool_callback (rules at the tool call), oh-my-claudecode (shadow/active/off hook modes). Nobody combines them or dedupes across stores.

## A. Record store and CLI (leg 1)

File: `<agent-companion config dir>/knowledge.json` (same directory resolution and env overrides as `standing-rules.json`). Shape `{"version": 1, "records": [...]}`. Atomic writes (temp file + rename). Refuse to write when the existing file is not valid JSON with a `records` array, and leave it untouched (same as the rules CLI). Keep fields the CLI does not own.

Record fields:

- `id`: kebab-case, unique among live records.
- `text`: imperative directive. Validator error above 600 chars.
- `kind`: `rule` | `lesson` | `preference`.
- `scope`: `{level: "global" | "project" | "role", projects?: [glob over project name or cwd], roles?: ["lead","worker","writer","reviewer","fixer","lander","docs","lookup","operate","other"]}`. Main thread = `lead`; any subagent = `worker` plus its brief `ROLE:`.
- `triggers`: array of any of
  - `{on:"session-start"}` (reserved for a very small core)
  - `{on:"prompt", match:"<regex>"}`
  - `{on:"before-tool", tool:"<regex over tool name>", args?:"<regex over a canonical one-line string of the tool input>"}`
  - `{on:"after-tool", tool, args?, result?:"<regex>"}`
  - `{on:"spawn", match?:"<regex over brief>", roles?:[...]}` (conduct a subagent needs before its first tool call)
  - `{on:"event-turn"}`
  - `{on:"frustration"}` (fires alongside the refinement check, section C)
  - empty array = recall only: searchable, never injected.
- `enforce`: `guard` | `remind` | `inform`.
  - `guard` (before-tool only): deny every matching call unless `unless` matches the args. Deny reason = record text.
  - `remind`: inject the text, grouped, once per (session, agent): on before-tool as PreToolUse `additionalContext` beside the call (no extra model turn); on other triggers as context. A record with `deny_first: true` instead denies the first matching call once per (session, agent) per group, reason = the grouped texts plus "Retry the same call unchanged and it runs." Use `deny_first` only when the rule must change the action itself: each deny costs a whole extra model turn (section H).
  - `inform`: inject as context, never deny.
- `unless?`: regex (guard escape).
- `repeat?`: `once` (default: once per session per agent) | `every`.
- `gate?`: existing gate names, same semantics as standing rules.
- `status`: `active` | `shadow` | `pending` | `superseded` | `retired`.
- `supersedes?: [id]`, `superseded_by?: id`, `valid_from`, `valid_to` (ISO UTC).
- `source`: `{by: "operator"|"agent"|"builtin"|"import", at: ISO, project?, session?, quote?: <=200 chars}`.
- `activeFrom` / `after`: same semantics as standing rules (rollout.json change ids).
- `legacy?`: id of the `standing-rules.json` rule this record replaces.

Built-in records ship in plugin code (generic only); user records live in the file; a user record with a built-in's id overrides it.

Compatibility: `standing-rules.json` stays as it is and is still read by every installed copy (CLI cache, desktop copy and marketplace clone can lag a version; an older copy must keep today's behaviour). The new engine treats a legacy rule as superseded when an active record names it in `legacy`. Nothing in this release rewrites `standing-rules.json` except the existing rules CLI.

Validation: every regex <= 400 chars and compiled once per load; a bad record is dropped with a telemetry row and never breaks a turn.

CLI `scripts/knowledge.mjs`, also routed as `/ac knowledge ...`:

- `list [--scope] [--status]`, `show <id>`
- `test "<text>"` and `test --tool <name> --args '<json>' [--role] [--project]`: which records fire and the exact injected or deny text.
- `match "<text>"`: ranked existing records and memory files (reuse the memory-search BM25 code), same-trigger-family boost, scores shown.
- `upsert --text ... [--kind] [--scope json] [--triggers json] [--enforce] [--source json]`: if a live record overlaps above the threshold, update it (same meaning) or supersede it (meaning changed: new record, old one gets `superseded_by`); otherwise add. Prints the action and id. Two live records on one trigger family with overlapping text must never result.
- `supersede <old> <new>`, `retire <id>`, `restore <id>`.

Commands added by later legs: `promote`, `demote`, `lint`, `ignored`, `digest`, `export-public` (leg 4); `import-legacy` (leg 6).

## B. Action triggers in hooks (leg 2)

- Before-tool: inside the existing PreToolUse path. Do not add a new node process per tool call when a dispatcher already runs. Measure the added p95 latency on a warm call (target <= 30 ms) and report it. Group every `remind` record matching one call into one injection (one deny for `deny_first` records), once per (session id, agent id) per group key. `guard` records deny each match unless `unless`. Hooks fire inside subagents: use the hook input's agent id/type when present, so each worker gets its own once.
- After-tool: PostToolUse `additionalContext`, at most 1500 chars per call, whole records only.
- Spawn: the brief suffix carries only records with a `spawn` trigger whose roles/match fit the brief (role from its `ROLE:` header). Records with tool triggers are not copied into briefs; they fire inside the subagent.
- Session start: only `session-start` records whose scope matches, target <= 800 chars, plus one pointer line saying rules fire when you take the action they govern and naming `/ac knowledge`.
- Scope filter on every channel: project level matches the project name or cwd glob; role level matches lead vs worker and the brief role.
- Delta note (`lib/session-delta.mjs`): stop re-sending rule text; list changed record ids with "/ac knowledge show <id>". Remove the 400-char slice.
- Budgets: rule text is never cut mid-sentence. When a whole record is dropped for budget, write a telemetry row naming the record ids and channel.
- Shadow mode: setting `knowledge_actions`: `shadow` | `active` | `off`, plugin default `shadow`, plus rollout change id `knowledge-actions-active` (rollout.json) that switches shadow to active at its timestamp; a missing id means not reached. In shadow every would-be deny or injection writes a row to `telemetry/knowledge-fires.jsonl` (ts, session, agent, record ids, trigger, action, would_deny) and nothing is denied or injected; legacy channel delivery continues unchanged. When active, legacy rules superseded by active records stop their old-channel delivery.

## C. Capture and refinement (leg 3)

- Plugin skill `remember`: description triggers on remember, from now on, always, never, note that, make it a rule, don't forget. Procedure: classify (rule, lesson, preference vs plain fact). Plain facts go to the project's Claude Code auto-memory as today. Others: `knowledge.mjs match`, then `upsert` with scope chosen from data (operator words such as always, every agent, all projects, everywhere, from now on -> global; text naming one project's own paths or names -> project; role words -> role), trigger = the action it governs (tool + args) when one exists, else spawn/role, else session-start only for true core; `enforce` = guard when the rule is checkable from the tool input, else remind. Report one line: id, scope, trigger, and updated / superseded / added. It carries the generic "where does a rule go" ladder.
- Plugin skill `refine` (the refinement check in full): name what went wrong in one line, `knowledge.mjs match` it, if a record governs it run `knowledge.mjs ignored <id>` and fix the behaviour now, if none capture it through `remember`.
- One UserPromptSubmit detector (cheap regex, configurable patterns: built-in defaults plus user additions in settings):
  - remember words -> inject <= 200 chars: load the remember skill before acting.
  - frustration phrases -> inject <= 350 chars pointing at the refine check, and write a telemetry row (ts, session, matched pattern ids, prompt excerpt <= 120 chars, local only).
  - Frustration scoring: weighted patterns with a threshold. Families: repeated instruction ("I told you", "I already said", "how many times", "again" only combined with another signal), blame questions ("why are you", "why did you", "why are the rules being ignored"), negation corrections ("no, I said", "that's not what I asked", "I never agreed"), escalation words ("madness", "ridiculous", "flooding"), runs of all-caps words, repeated "!!" or "??". Tests: >= 20 positive and >= 20 negative synthetic prompts; negatives include ordinary "again", "why does X work", "no rush".
- Worker `LESSON:` lines: the brief contract asks workers to add `LESSON: <one line>` for a generalizable learning; a PostToolUse on Agent (or SubagentStop) harvests them into `pending` records (source agent).
- Repeated guard refusals: the same guard denying the same agent type >= 3 times in 7 days -> a `pending` record proposing a brief clause or a tuned guard.

## D. Promotion, lint, digest, public path (leg 4)

- `promote <id> --to global [--reason]`, `demote <id>`: supersede chain, logged, undoable.
- Cross-project recurrence: a project-level record whose match score against a record or memory file in another project is above the threshold is promoted to global automatically and the project copies are superseded.
- Pending agent-sourced records activate on a second independent source or when the lead activates them; otherwise they retire after 30 days (kept).
- `ignored <id> [--note]`: telemetry row. Two or more in 14 days -> the digest proposes an enforce upgrade (inform -> remind; remind -> guard when a checkable args regex exists).
- `lint`: overlaps (two live records, same trigger family, similarity above threshold), stale project copies of a global record, invalid regexes, over-length text, triggers that can never fire.
- `digest [--since 7d]`: promotions, supersedes, ignored counts, overlap flags, proposed upgrades. Wired into the existing calibration scout run; one session-start line when it has items.
- `export-public [--dry-run]`: generic global records, sanitized (paths, names, project names, emails, ids stripped) and run through the repo leak check; writes proposals to a user-data file only, never to a repo.

## E. Containment (leg 5)

A generic orchestration doctrine skill ships in the plugin, derived from the operator's user-level doctrine skill: generic judgement only, every private detail removed, leak-check clean. Rewriting the user skill into an overlay is an operate step after install, not part of the build.

## F. Built-in records and migration (leg 6)

- `import-legacy [--dry-run] [--map <file>]`: converts `standing-rules.json` rules into records (scope/when/gate/audience/activeFrom/after mapped), writes `legacy` links; `--map` applies a hand-made id -> triggers/enforce mapping for rules whose best trigger is a tool.
- Convert the built-in standing rules into built-in records with tool triggers; merge duplicates; keep ids stable via `legacy`.
- New generic guard record: killing a process by image or name (`taskkill /IM`, `pkill`, `killall`, `Stop-Process -Name`) -> deny, kill by PID.
- Trigger examples: doctrine primer and effort check on the first Agent spawn; look-before-asking and decide-from-data on AskUserQuestion; resume doctrine on SendMessage to a worker; coordinator message format on SendMessage to the parent; scheduled-task reporting on RemoteTrigger or create_scheduled_task; artifact layout on Artifact; landing and merged-worktree cleanup after a merge; post-release watch after a plugin install; doctrine-change release check on an Edit under hooks/; PR wait and one-wait on Bash sleep or watch loops; build once on git push; browser tabs on tabs_create.

## G. Trigger testing and miss detection (leg 7; layers 1-2 also apply inside every leg)

Goal: no trigger event is silently missed. Six layers:

1. Fixture coverage (unit): every built-in record and every trigger type has at least one fixture that fires and one that must not. A coverage test fails when a built-in record has none. Records may carry `examples: {fire: [...], skip: [...]}`; `lint` runs them for user records too.
2. Hook contract tests (integration): run the real hook entry points as child processes with real-shaped inputs for every event (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, SubagentStart/SubagentStop, Agent spawn), in main-thread and subagent shapes (with agent id/type), on Windows locally and Linux in CI. Assert the exact deny or inject output and the telemetry rows. Include a slow regex near the timeout and a broken config file; neither may break the turn.
3. Heartbeat and canary: every hook entry point writes a cheap per-event counter even when nothing matches. The audit and the digest flag any event type with zero invocations in a window where sessions ran, and any installed copy (CLI cache, desktop copy, marketplace clone) older than the release that defines the records.
4. Replay (misses in real use): `knowledge.mjs replay [--since 7d]` reads local session transcripts read-only (nothing leaves the machine), extracts prompts, tool calls (with agent ids) and spawn briefs, runs the matcher offline and compares the expected fires with `knowledge-fires.jsonl`. It reports misses (expected, not logged), extras, and a reason class for each miss: hook not registered for that tool, subagent path, timeout, stale installed copy, scope filter.
5. Skill triggers (model behaviour): evals in the plugin's existing `evals/` format. The remember skill fires on each remember phrase family; a frustration prompt leads to the refine check; an unrelated prompt fires neither. These need model runs, so they run in a cloud session (the cloud test runner), never on the operator's machine.
6. Live check after install (lead): one fresh session exercises each trigger type once (remember phrase, frustration phrase, a matched before-tool call in the main thread and in a worker, an after-tool, a spawn) and confirms the telemetry rows.

Gate: shadow mode does not switch to active until layers 1-5 pass and a replay over at least 24 hours of real use shows zero misses. The `knowledge-actions-active` rollout time is set only after that replay.

## H. Token budget (the release must save tokens, net)

Cost model (prose tokens ~ chars / 2.4): static text is paid on every turn it stays in context (as cache reads); a spawn suffix is paid per worker (a cache write, then a read on every worker turn); an injection is paid once, then carried; a deny costs a whole extra model turn (the full context re-read plus the retried call), which in a long lead session can exceed the cost of carrying the rule all session.

1. Baseline before the build (leg 1, read-only, from existing telemetry and local transcripts): per session and per worker, rule-delivery chars by channel (session start, prompt rules, spawn suffix, delta note, event turn), turns per session and context size, giving today's rule-delivery cost per session in token-equivalents.
2. Shadow projection: every would-fire row carries its chars and whether it would deny. `knowledge.mjs cost --since <window>` projects the new cost per session (static + injections + deny turns at measured context sizes) against the baseline.
3. Gate: going active also requires the projection to be at or below the baseline. Records whose deny cost outweighs their carry cost switch to injection automatically and are listed.
4. Caps: at most 3 `deny_first` denies per session per agent, then inject only. The remember and refine skill bodies stay under 2 KB each; the detector injects at most 350 chars and only when it fires.
5. After going live, the weekly digest reports rule-delivery tokens and deny turns per session against the baseline. A worse week flags the top-cost records with a proposed change (inject instead of deny, narrow the trigger, retire).

Savings are counted net of extra turns and rework, never as chars removed.

## Conventions for every leg

- Do not edit README.md, CHANGELOG.md, TELEMETRY.md or DEFAULTS-ENVIRONMENT.md; append user-facing notes for your leg to `plugins/agent-companion/docs/release-notes-0.31.92.md` under your own heading (a final docs leg composes the rest and deletes that file).
- Run only the tests for files you touched; the lead runs the full suite once for the release.
- Public repo: nothing private in files or commit messages (no operator names, personal paths, account ids, private project names).
- Out of scope: rewriting the operator's own files; deleting anything (supersede or retire only).
