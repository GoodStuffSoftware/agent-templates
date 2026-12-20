# Knowledge records: rules and lessons that fire on the action they govern

Build spec for agent-companion 0.31.92. Approved by the operator 2026-12-05. All parts ship in ONE release on branch `release/0.31.92` (legs push only there; merge, never rebase; `git pull --no-rebase origin release/0.31.92` before every push). This file is public-safe; leg 1 commits it as `plugins/agent-companion/docs/KNOWLEDGE.md` and later legs edit that copy to match what was built.

Changed on 2026-12-13 by [ADR 0016](../../../docs/adr/0016-lessons-are-a-list-not-rules.md): only the operator's own words become a record that is delivered, and a worker's `LESSON:` line goes into a log for the maintainer ([The repeat list](#the-repeat-list)). The sections below describe the result.

## Module API (leg 1, built; legs 2-7 build only against this section)

Everything below exists on `release/0.31.92`. Paths are relative to `plugins/agent-companion/`. No function here throws into a hook (store writers throw `KnowledgeError` only inside `editKnowledge`, which returns `{ok:false, reason}`). Import the matcher and store from hooks as `./lib/knowledge-match.mjs` and `./lib/knowledge-store.mjs`.

### Calling pattern for a hook

```js
import { openKnowledge, matchKnowledge, renderInjection, denyText } from './lib/knowledge-match.mjs';
const kn = await openKnowledge();                       // once per hook process; loads records, attaches the gate checker if a record has a gate
const { fires, shadow } = matchKnowledge(event, kn);    // pure; fires = active records, shadow = status:'shadow' records
const { text, included, dropped } = renderInjection(fires, { maxChars: 1500 });   // whole records only; log `dropped` ids to telemetry
```

The caller owns everything around the match: the `knowledge_actions` setting and the `knowledge-actions-active` rollout (operator vs shadow vs active vs off), once-per-(session, agent) markers, `deny_first` counters and caps, legacy-rule suppression, telemetry rows, and the hook output JSON.

### hooks/lib/knowledge-match.mjs

- `openKnowledge({force?}) -> Promise<{records, dropped, fileState, path, gateCheck}>`. Built-ins merged with `knowledge.json`, every record validated. `gateCheck` is `rules.mjs` `gateSatisfied` when any record has `gate`, else `null`. Never rejects.
- `matchKnowledge(event, kn, {gateCheck?, now?}) -> {fires: Fire[], shadow: Fire[]}`. `kn` is the object from `openKnowledge()` or `{records}`; `now` is a Date, ISO string or epoch ms (default: the clock, or `AGENT_COMPANION_FAKE_NOW`). Records keep file order. Honors `scope`, `triggers`, `unless` (guard only), `status`, `activeFrom`/`after`, `valid_from`/`valid_to` and `gate`. A record with no triggers (recall only) never fires; `pending`, `superseded`, `retired` never fire. A `guard` record fires on `before-tool` only, and not when its `unless` matches the args.
- Event: `{channel, tool?, args?, result?, text?, agentId?, agentType?, isSubagent?, role?, project?, cwd?, sessionId?}`.
  - `channel`: `session-start` | `prompt` | `before-tool` | `after-tool` | `spawn` | `event-turn` | `frustration`. Any other value returns no fires.
  - `tool`: tool name (before/after-tool). `args`: the tool input object or an already-flat string (before/after-tool). `result`: the tool result text (after-tool; cut to 4000 chars).
  - `text`: for `prompt` the prompt text ALREADY stripped with `userOwnText()` (`hooks/lib/rules.mjs`); for `spawn` the brief text.
  - `isSubagent`: false or absent = main thread = `lead`; true = `worker` plus `role`. `role`: the brief `ROLE:` value (`writer`, `reviewer`, ...). A `spawn` event describes the subagent about to start, so it is always `worker` + `role` whatever the caller is.
  - `project` (project name) and `cwd`: a scope project glob matches the name, any single cwd segment (glob without `/`), or the whole cwd (glob with `/`; `**` spans folders), case-insensitive. `sessionId` is passed to the gate check. `agentId` and `agentType` are carried for the caller's markers; the matcher does not read them.
  - `session-start` and `frustration` records fire whenever the channel matches (the caller decides that the event happened). An `event-turn` trigger does too, unless it carries a `match` regex, which then runs over the turn text (capped at 20000 chars). `prompt` and `spawn` use their `match` regex over `text` (a `spawn` trigger without `match` fits every brief; its `roles` is checked against `worker` + `role`). `before-tool` and `after-tool` use `tool` over the tool name, `args` over `canonicalArgs(args)`, and (after-tool) `result` over `result`.
- Fire: `{id, record, text, enforce, kind, channel, trigger, deny, denyFirst, repeat, chars}`. `text` and `enforce` are the effective values after an `after` overlay. `deny` = a guard record that fires (deny the call, reason = `text`). `denyFirst` = a `remind` record with `deny_first` on a before-tool call. `repeat` = `'once'` (default) or `'every'`. `trigger` = the trigger object that matched.
- `renderInjection(fires, {maxChars=1500, prefix=''}) -> {text, included: id[], dropped: id[], chars}`: one `- text` line per record; whole records only (a record that does not fit goes to `dropped`, never cut).
- `denyText(fires, {retry=false}) -> string`: record texts, one per line; `retry` appends `RETRY_LINE` ("Retry the same call unchanged and it runs.") for `deny_first` groups. `groupKey(fires) -> string`: sorted ids joined with `+` (the "once per group" marker key). `RETRY_LINE` is exported.
- `canonicalArgs(input) -> string`: the one-line form the `args` regex runs on. A string is whitespace-collapsed; an object lists string values of `command, file_path, path, pattern, url, query, subagent_type, description, prompt` (in that order) first, then the other keys sorted as `key=value` (non-strings as JSON); at most 4000 chars. So a Bash call is its command text first.
- `compileRegex(src) -> RegExp|null` (case-insensitive, cached, null only when the source does not compile; no length limit; matching goes through `regexTest` of `hooks/lib/regex-safety.mjs`, which runs a time-limited pattern in a `vm` under a 50 ms cap and a 1 s per-hook budget), `eventRoles(event) -> string[]`, `inScope(record, event) -> boolean`, `projectMatches(globs, project, cwd)`, `effectiveRecord(record, now) -> record|null` (null = the schedule holds it off).
- `checkExamples(record) -> {ok, failures: [{kind, example, reason}]}`: runs the record's `examples: {fire: [...], skip: [...]}` through the matcher alone (status forced active; gate, schedule and validity window ignored; scope and triggers under test). An example is a string (prompt or spawn text, for the record's first trigger) or an event object (`{tool, args, ...}`; tool triggers need the object form); missing event fields default from the record's scope (first literal project, first role). `lint` (leg 4) and the layer-1 tests call this.

### hooks/lib/knowledge-store.mjs

- Constants: `KNOWLEDGE_VERSION`, `TEXT_MAX` 600, `QUOTE_MAX` 200, `KINDS`, `ENFORCE_LEVELS`, `STATUSES`, `LIVE_STATUSES` (`active`, `shadow`, `pending`), `ROLES`, `TRIGGER_ONS` (= `CHANNELS`), `SCOPE_LEVELS`, `REPEATS`, `SOURCE_BY`, `OVERLAP_THRESHOLD` 0.5, `UPDATE_THRESHOLD` 0.8. `class KnowledgeError`.
- `knowledgePath() -> string` (`<config dir>/knowledge.json`). `readKnowledgeFile(file?) -> {state: 'missing'|'empty'|'ok'|'invalid', doc, reason?, error?}` (raw, unvalidated). A file that exists but cannot be read is `missing` with `error` set to the code, so loading rules for a session fails open; `editKnowledge` refuses it (`1 file not read: <name> (<code>); nothing was written`) instead of writing from an empty list.
- `validateRecord(raw) -> {ok, errors: string[], record|null}`. The normalised copy keeps unknown fields; defaults: `kind` rule, `enforce` inform (a missing `enforce` is `inform`), `status` active, `scope` global, `triggers` []. `scheduleInvalid` is set when `activeFrom` is present but blank.
- `loadKnowledge({force?}) -> {records, dropped: [{id, errors}], fileState, path}`: sync, memoised on the file's mtime and size; built-ins first (`knowledge-builtins.mjs` `builtinRecords()`, filled by leg 6); a user record with a built-in's id is shallow-merged over it. Bad records are dropped (one row per distinct file state in `knowledge-drops.jsonl`); a duplicate id keeps the first.
- `isLive(record)`, `supersededLegacyIds(records) -> Set<string>` (the `legacy` ids of ACTIVE records; a hook applies it only when `knowledge_actions` is active).
- `editKnowledge(mutate) -> {ok:true, result} | {ok:false, reason}`: lock, read, `mutate(rawRecords)` edits the array in place and returns a result, atomic write. Refuses (file untouched) when the file is not valid JSON with a `records` array; keeps unknown fields and records the validator would drop. All writes go through it.
- Lifecycle helpers, each called INSIDE an `editKnowledge` mutate on the raw array; each throws `KnowledgeError` (nothing written) on a refusal:
  - `upsertInto(records, incoming, {mode='auto'|'add'|'update'|'supersede', now?}) -> {action: 'added'|'updated'|'superseded', id, supersededId?, overlap?}`. `incoming`: `{text, id?, kind?, scope?, triggers?, enforce?, unless?, repeat?, deny_first?, gate?, legacy?, examples?, activeFrom?, after?, source?, status?}`. Overlap >= 0.8 updates the existing live record (a second source is added to its `corroboration`); 0.5 to 0.8 (or the same trigger family at a lower boost threshold) supersedes it (new record; the old one gets `status: superseded`, `superseded_by`, `valid_to`; the new one inherits the old fields the caller did not give and lists the old id in `supersedes`); otherwise it adds. A new record starts `active`. An operator write onto a record an agent wrote (same id, overlap, or `--mode update`) takes it over: it becomes the operator's and `active`. An agent report is refused. Never leaves two live overlapping copies.
  - `supersedeIn(records, oldId, newId) -> {id, supersededId}`, `retireIn(records, id) -> {id}` (remembers `retired_from`), `restoreIn(records, id) -> {id, status}` (refused when it would leave two live overlapping copies).
  - `similarity(a, b) -> 0..1` (token Jaccard), `findOverlaps(records, candidate) -> [{id, record, score, overlaps}]`, `overlapScore`, `triggerFamilies`, `sharesFamily`, `slugFor(text, takenSet) -> id`, `isKebab(s)`.
- One-shot write: `editKnowledge((recs) => upsertInto(recs, {text, triggers, source: {by:'operator', at}}))`. An agent report is never a record: `upsertInto` throws for `source.by === 'agent'` and the CLI logs it as a lesson.

### CLI: scripts/knowledge.mjs (later legs add subcommands without touching a shared switch)

`scripts/knowledge.mjs` only calls `main()` from `scripts/lib/knowledge-cli.mjs`. The eight built-ins are a table (`BUILTIN_COMMANDS`) inside `knowledge-cli.mjs`, not one file each. At start-up `loadCommands()` also imports every `scripts/lib/knowledge-cmds/*.mjs`. A later leg adds a command by adding ONE new file there that exports `command`. A file that fails to load, exports no well-formed `command`, or reuses a built-in or earlier name is skipped with a line on stderr:

```js
export const command = {
  name: 'lint',                       // the subcommand word; unique across built-ins and files
  summary: 'one line for --help',
  usage: 'lint [--scope s] [--json]',
  booleans: ['json'],                 // flags that take no value (every other --flag takes the next word; --flag=value also works)
  async run({ args, flags, json, out, err }) { /* ... */ return 0; },   // args = positionals after the command; flags = {name: string|true}; returns the exit code
};
```

`json` is true when `--json` was given. `out(line)` and `err(line)` print one line. The loader requires `command.name` (string) and `command.run` (function); `summary`, `usage` and `booleans` are optional. A non-integer return from `run` counts as 0; a throw prints `knowledge <name>: <message>` and exits 2. `scripts/lib/knowledge-cli.mjs` exports `BUILTIN_COMMANDS`, `COMMAND_DIR`, `loadCommands(dir = COMMAND_DIR) -> Promise<Map<name, command>>`, `main(argv, io?) -> Promise<exit code>`, `parseArgs(argv, booleans) -> {args, flags}`, `parseJsonFlag(value, label)`, `fmtRecord(record, width?)`, `triggerSummary(record)` and `scopeSummary(record)`. Built-in commands: `list`, `show`, `test`, `match`, `upsert`, `supersede`, `retire`, `restore`. `/ac knowledge <args>` runs `node scripts/knowledge.mjs <args>`. Telemetry rows for fires (`telemetry/knowledge-fires.jsonl`) belong to leg 2.

## Problem (measured)

- Rules are delivered per channel (session start, prompt, spawn brief, event turn) under char caps. Measured on a real install: lead session start 2957/3400, child lead 3311/3400, one spawn brief 4131/4200; a brief that matches every keyword wants 12,438 chars and drops 4+ whole rules. `lib/session-delta.mjs` slices rule text at 400 chars, so rules arrive cut mid-sentence.
- A rule read hours before the action it governs gets ignored (IFScale; Lost in the Middle; context-curation work showing irrelevant rules lower compliance).
- Learning has no scope. A global operator preference lands in whichever project's memory the session ran in. The same rule lives in up to four stores and drifts. Nothing in the plugin promotes a project lesson to global or proposes generic lessons to the public library.

## Goals

1. One canonical record per rule or lesson, with scope, triggers and enforcement.
2. Rules fire on the action they govern (before or after a tool call), not by channel.
3. Capture happens in hooks at fixed moments (operator "remember"-type words, frustration phrases, worker `LESSON:` lines). What the operator says goes through one upsert path that never creates a second live copy; what a worker reports goes into the lesson log.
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
  - `{on:"event-turn"}` (optional `match`)
  - `{on:"frustration"}` (fires alongside the refinement check, section C)
  - empty array = recall only: searchable, never injected.
- `enforce`: `guard` | `remind` | `inform`.
  - `guard` (before-tool only): deny every matching call unless `unless` matches the args. Deny reason = record text.
  - `remind`: inject the text, grouped, once per (session, agent): on before-tool as PreToolUse `additionalContext` beside the call (no extra model turn); on other triggers as context. A record with `deny_first: true` instead denies the first matching call once per (session, agent) per group, reason = the grouped texts plus "Retry the same call unchanged and it runs." Use `deny_first` only when the rule must change the action itself: each deny costs a whole extra model turn (section H).
  - `inform`: inject as context, never deny.
- `unless?`: regex (guard escape).
- `repeat?`: `once` (default: once per session per agent) | `every`.
- `gate?`: existing gate names, same semantics as standing rules.
- `status`: `active` | `shadow` | `pending` | `superseded` | `retired`. Nothing writes `pending` any more; it is still read, because older stores hold it.
- `supersedes?: [id]`, `superseded_by?: id`, `valid_from`, `valid_to` (ISO UTC).
- `source`: `{by: "operator"|"builtin"|"import", at: ISO, project?, session?, quote?: <=200 chars}`. `upsert` refuses a record without `by`, and sends one with `by: "agent"` to the lesson log. Older stores hold records with `by: "agent"`; they are never delivered, and `archive-lessons` moves them out.
- `activeFrom` / `after`: same semantics as standing rules (rollout.json change ids).
- `legacy?`: id of the `standing-rules.json` rule this record replaces.

Built-in records ship in plugin code (generic only); user records live in the file; a user record with a built-in's id overrides it.

Compatibility: `standing-rules.json` stays as it is and is still read by every installed copy (CLI cache, desktop copy and marketplace clone can lag a version; an older copy must keep today's behaviour). The new engine treats a legacy rule as superseded when an active record names it in `legacy`. Nothing in this release rewrites `standing-rules.json` except the existing rules CLI.

Validation: a regex (trigger patterns, `unless`, `after.unless`) has no length limit and is never refused for being slow. Only a source that does not compile drops the record (with a telemetry row; it never breaks a turn), and every CLI write path (`upsert`, `remember`) refuses to save one, naming the field and the syntax error. A pattern that compiles but is slow on adversarial input is time-limited. Classification is lazy (only when a pattern is about to be evaluated): a static check clears most patterns with no trial; the rest run a trial (41-character probes at 25 ms each, plus about 2K and 20K character probes at 50 ms each, two consecutive failures needed), cached once per machine in `state/regex-trials.json`. A time-limited record stays on, each evaluation runs under a 50 ms cap and a 1 s evaluation-only budget per hook process (trial time is not charged), a timeout is no match and writes a `regex-timeouts.jsonl` row (docs/TELEMETRY.md). `list` and `show` mark such a record `[time-limited]`; `lint` reports it as a warning (`time-limited`), not a failure. For a hand-edited non-compiling pattern it is never silent (since 0.31.93): `list` and `show` print `off (invalid: <reason>)`, `lint` lists it and exits 1, and the main session gets a one-line notice at session start.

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
- Delta note (`lib/session-delta.mjs`): stop re-sending rule text; list changed record ids with "/ac knowledge show <id>". The 400-char slice is gone; in active mode the delta also drops legacy rules that an active record replaces.
- Budgets: rule text is never cut mid-sentence. When a whole record is dropped for budget, write a telemetry row naming the record ids and channel.
- Modes: setting `knowledge_actions`: `operator` | `shadow` | `active` | `off`, plugin default `operator`. `operator` delivers the records with `source.by` set to `operator`, as text only: a `guard` or `deny_first` record puts its text beside the call and refuses nothing; built-in and imported records only write rows. The rollout change id `knowledge-actions-active` (rollout.json) switches `shadow` to `active` at its timestamp; a missing id means not reached. In shadow every would-be deny or injection writes a row to `telemetry/knowledge-fires.jsonl` (ts, session, agent, record ids, trigger, action, would_deny) and nothing is denied or injected; legacy channel delivery continues unchanged. When active, legacy rules superseded by active records stop their old-channel delivery.

## C. Capture and refinement (leg 3)

- Plugin skill `remember`: description triggers on remember, from now on, always, never, note that, make it a rule, don't forget. Procedure: classify (rule, lesson, preference vs plain fact). Plain facts go to the project's Claude Code auto-memory as today. Others: `knowledge.mjs match`, then `upsert` with scope chosen from data (operator words such as always, every agent, all projects, everywhere, from now on -> global; text naming one project's own paths or names -> project; role words -> role), trigger = the action it governs (tool + args) when one exists, else spawn/role, else session-start only for true core; `enforce` = guard when the rule is checkable from the tool input, else remind. Report one line: id, scope, trigger, and updated / superseded / added. It carries the generic "where does a rule go" ladder.
- Plugin skill `refine` (the refinement check in full): name what went wrong in one line, `knowledge.mjs match` it, if a record governs it run `knowledge.mjs ignored <id>` and fix the behaviour now, if none capture it through `remember`.
- One UserPromptSubmit detector (cheap regex, configurable patterns: built-in defaults plus user additions in settings):
  - remember words -> inject <= 200 chars: load the remember skill before acting.
  - frustration phrases -> inject <= 350 chars pointing at the refine check, and write a telemetry row (ts, session, matched pattern ids, prompt excerpt <= 120 chars, local only).
  - Frustration scoring: weighted patterns with a threshold. Families: repeated instruction ("I told you", "I already said", "how many times", "again" only combined with another signal), blame questions ("why are you", "why did you", "why are the rules being ignored"), negation corrections ("no, I said", "that's not what I asked", "I never agreed"), escalation words ("madness", "ridiculous", "flooding"), runs of all-caps words, repeated "!!" or "??". Tests: >= 20 positive and >= 20 negative synthetic prompts; negatives include ordinary "again", "why does X work", "no rush".
- Worker `LESSON:` lines: the brief contract asks a worker for one `LESSON: <command or file, what went wrong, what works>` line about a failure others will hit. The SubagentStop hook writes it to the lesson log, never to the rule store.

## D. Promotion, lint, digest, public path (leg 4)

- `promote <id> --to global [--reason]`, `demote <id>`: supersede chain, logged, undoable. `promote` refuses a record with `source.by` set to `agent`.
- Nothing is promoted or activated by itself. A lesson from a worker becomes a rule only when the operator says so, through the `remember` skill.
- `ignored <id> [--note]`: telemetry row. Two or more in 14 days -> the digest proposes an enforce upgrade (inform -> remind; remind -> guard when a checkable args regex exists).
- `lint`: overlaps (two live records, same trigger family, similarity above threshold), stale project copies of a global record, invalid regexes, over-length text, triggers that can never fire.
- `digest [--since 7d]`: promotions, supersedes, ignored counts, overlap flags, proposed upgrades. Wired into the scout-surface session start: one line, once per session and not again while its text is unchanged, when it has items. It also carries the hook heartbeat flags (G.3) and the weekly cost line (H.5).
- `export-public [--dry-run]`: generic global records that no agent wrote, sanitized (paths, names, project names, emails, ids stripped) and run through the repo leak check; writes proposals to a user-data file only, never to a repo.

## E. Containment (leg 5)

A generic orchestration doctrine skill ships in the plugin, derived from the operator's user-level doctrine skill: generic judgement only, every private detail removed, leak-check clean. Rewriting the user skill into an overlay is an operate step after install, not part of the build.

## F. Built-in records and migration (leg 6)

- `import-legacy [--apply] [--map <file>]`: dry run by default (prints the plan); `--apply` writes. Converts `standing-rules.json` rules into records (scope/when/gate/audience/activeFrom/after mapped), writes `legacy` links; `--map` applies a hand-made id -> triggers/enforce mapping for rules whose best trigger is a tool.
- Convert the built-in standing rules into built-in records with tool triggers; merge duplicates; keep ids stable via `legacy`.
- New generic guard record: killing a process by image or name (`taskkill /IM`, `pkill`, `killall`, `Stop-Process -Name`) -> deny, kill by PID.
- Trigger examples: doctrine primer and effort check on the first Agent spawn; look-before-asking and decide-from-data on AskUserQuestion; resume doctrine on SendMessage to a worker; coordinator message format on SendMessage to the parent; scheduled-task reporting on RemoteTrigger or create_scheduled_task; artifact layout on Artifact; landing and merged-worktree cleanup after a merge; post-release watch after a plugin install; doctrine-change release check on an Edit under hooks/; PR wait and one-wait on Bash sleep or watch loops; build once on git push; browser tabs on tabs_create.

## G. Trigger testing and miss detection (leg 7; layers 1-2 also apply inside every leg)

Goal: no trigger event is silently missed. Six layers:

1. Fixture coverage (unit): every built-in record and every trigger type has at least one fixture that fires and one that must not. A coverage test fails when a built-in record has none. Records may carry `examples: {fire: [...], skip: [...]}`; `lint` runs them for user records too.
2. Hook contract tests (integration): run the real hook entry points as child processes with real-shaped inputs for every event (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, SubagentStart/SubagentStop, Agent spawn), in main-thread and subagent shapes (with agent id/type), on Windows locally and Linux in CI. Assert the exact deny or inject output and the telemetry rows. Include a slow regex near the timeout and a broken config file; neither may break the turn.
3. Heartbeat and canary: every hook entry point records a cheap per-event beat even when nothing matches (`telemetry/knowledge-hook-events.json`: per day, per event type, the count of recorded beats and the plugin version of the hook copy that ran; at most one write per event type and version per minute so the hook stays inside its latency budget, so it proves liveness, not volume; a failed or racing write loses a beat and never a tool call). The audit and the digest flag any event type with zero invocations in a window where sessions ran, and any installed copy (CLI cache, desktop copy, marketplace clone) older than the release that defines the records.
4. Replay (misses in real use): `knowledge.mjs replay [--since 7d]` reads local session transcripts read-only (nothing leaves the machine), extracts prompts, tool calls (with agent ids) and spawn briefs, runs the matcher offline and compares the expected fires with `knowledge-fires.jsonl`. It reports misses (expected, not logged), extras, and a reason class for each miss: hook not registered for that tool, subagent path, timeout, stale installed copy, scope filter.
5. Skill triggers (model behaviour): evals in the plugin's existing `evals/` format. The remember skill fires on each remember phrase family; a frustration prompt leads to the refine check; an unrelated prompt fires neither. These need model runs, so they run in a cloud session (the cloud test runner), never on the operator's machine.
6. Live check after install (lead): one fresh session exercises each trigger type once (remember phrase, frustration phrase, a matched before-tool call in the main thread and in a worker, an after-tool, a spawn) and confirms the telemetry rows.

Gate: the mode does not switch to `active` until layers 1-5 pass and a replay over at least 24 hours of real use shows zero misses. The `knowledge-actions-active` rollout time is set only after that replay.

## H. Token budget (the release must save tokens, net)

Cost model (prose tokens ~ chars / 2.4): static text is paid on every turn it stays in context (as cache reads); a spawn suffix is paid per worker (a cache write, then a read on every worker turn); an injection is paid once, then carried; a deny costs a whole extra model turn (the full context re-read plus the retried call), which in a long lead session can exceed the cost of carrying the rule all session.

1. Baseline before the build (leg 1, read-only, from existing telemetry and local transcripts): per session and per worker, rule-delivery chars by channel (session start, prompt rules, spawn suffix, delta note, event turn), turns per session and context size, giving today's rule-delivery cost per session in token-equivalents.
2. Shadow projection: every would-fire row carries its chars and whether it would deny. `knowledge.mjs cost --since <window>` projects the new cost per session (static + injections + deny turns at measured context sizes) against the baseline.
3. Gate: going active also requires the projection to be at or below the baseline. Records whose deny cost outweighs their carry cost switch to injection automatically and are listed: `cost` computes the cost per record, lists the `deny_first` records whose denies cost more than carrying their text once (`inject_instead`), and writes those ids to the state file `knowledge-deny-overrides.json`, which the hook honours by injecting instead of denying. Only `deny_first` records are switched; a `guard` denies every match and is never listed.
4. Caps: at most 3 `deny_first` denies per session per agent, then inject only. The remember and refine skill bodies stay under 2 KB each; the detector injects at most 350 chars and only when it fires.
5. After going live, the weekly digest reports rule-delivery tokens and deny turns per session against the baseline. A worse week flags the top-cost records with a proposed change (inject instead of deny, narrow the trigger, retire); the digest reads the last `cost` projection (`knowledge-cost-latest.json`), so it never scans transcripts at session start.

Savings are counted net of extra turns and rework, never as chars removed.

## Conventions for every leg

- Do not edit README.md, CHANGELOG.md, TELEMETRY.md or DEFAULTS-ENVIRONMENT.md; append user-facing notes for your leg to `plugins/agent-companion/docs/release-notes-0.31.92.md` under your own heading (a final docs leg composes the rest and deletes that file).
- Run only the tests for files you touched; the lead runs the full suite once for the release.
- Public repo: nothing private in files or commit messages (no operator names, personal paths, account ids, private project names).
- Out of scope: rewriting the operator's own files; deleting anything (supersede or retire only).

## The repeat list

A worker's `LESSON:` line is not a rule. It goes into a log, `knowledge-lessons.jsonl`, beside `knowledge.json`. Nothing reads the log back into a brief or a session. A plain script, with no model call, turns the repeats into a list that the maintainer reads when planning a release.

How the list is built (`scripts/lib/knowledge-repeats.mjs`):

- It takes the log rows of the last 28 days. Rows that `archive-lessons` moved from the rule store count by their `at`.
- Two rows are alike when they share words that are rare in the log, so a shared "run" or "file" counts for little. A row joins the group it is most like on average, which keeps one odd report from tying two problems together.
- A group becomes an item only when at least two different lead sessions reported it. Several workers of one session count as one lead. Reports without a session never count as an extra lead. At most ten items stay, ordered by leads and then reports.
- Each item has a short key, up to three reports, the number of leads and reports, first and last date, projects, a likely cost per week and a suggested permanent fix.
- An item is marked `operator only` when one of its reports names a way past a guard, or when at least half of them are about a guard, hook or permission.
- The cost is reports per week times 0.13 units, shown as a share of one account's weekly limit (28.6 units are 1%). A log younger than 28 days counts over its own age, at least one week. Both numbers were measured by the maintainer on 2026-12-13 over 14 days of transcripts on one Windows machine. The figure is a lower bound: most cases of a mistake are never reported.
- The weekly background run (`scripts/weekly-ledger-run.mjs`) writes `<state>/ledger/repeats-<date>.json` and then starts the feature ledger. A failure in the list never stops the ledger, and a failed run writes no list. It leaves a small note, `<state>/ledger/repeats-failed.json`, with the time and the reason; the scout shows one sentence from it (signal `repeat_list_failed`) until the next good run removes it. The session that starts the run does not wait for it. A ledger built while some files could not be read is marked incomplete in its totals, is skipped as earlier history, and leaves a second note, `<state>/ledger/ledger-incomplete.json`; the scout shows one sentence from it (signal `ledger_incomplete`) until a complete run removes it.

Commands:

```text
node scripts/knowledge.mjs repeats [--days n] [--json]
node scripts/knowledge.mjs repeats --fixed <key> --how "<what was done>"
node scripts/knowledge.mjs archive-lessons [--apply | --undo] [--store <file>]
```

`repeats --fixed` records a permanent fix in `knowledge-fixes.jsonl` beside the log. A fixed item leaves the list. It comes back, marked "came back after the fix of <date>", when two leads report it again later. The last line of the list says how many fixes are recorded.

`archive-lessons` moves every record with `source.by` set to `agent` out of the rule store into the log, whatever its status. Without a flag it is a dry run that prints counts and sizes. `--apply` first writes a backup folder next to the store, then moves the records; the other records stay exactly as they are. `--undo` puts them back and keeps everything added since. Use `--store <file>` to try it on a copy.

A missing log or fixes file counts as no data. The rule store follows the same rule when `archive-lessons` runs, and any rule edit refuses an unreadable store the same way. A file that exists but cannot be read (locked, no permission, a folder in its place) is named with its error code, the command exits 1, and nothing is written or moved: `repeats` prints no list, `repeats --fixed` records no fix, and `archive-lessons` makes no backup folder and changes no file.

Rule for this part: if the list has led to no permanent fix within four weeks of the release of 0.36.20, the capture part is removed too, including the `LESSON:` line in worker briefs.
