## Orchestration doctrine skill (containment)

- New skill `orchestration-doctrine`: the generic lead doctrine (delegation, sizing, one writer per task, write targets, batched releases, finishing and decisions, liveness and recovery) now ships in the plugin. Items the plugin hooks already enforce are listed in its section 0 and not restated.
- A user's own doctrine skill becomes a small overlay: the skill's section 8 says the overlay wins on a conflict and holds only what is particular to the user.

## Knowledge cost baseline (token budget)

- New `scripts/knowledge-cost.mjs`. `baseline [--since 14d]` measures what rule delivery costs per session today, read-only, from the telemetry directory and the Claude Code transcripts (session-start and prompt rule blocks, spawn suffixes, delta notes, and the extra turn each guard deny causes). It reports per-session median and p90 for leads and workers plus a weekly total, and writes `knowledge-baseline.json` to the plugin's local state directory (local only, never committed).
- `project --since <window>` projects the knowledge-record design's cost from `telemetry/knowledge-fires.jsonl` with the same model and compares it with the baseline. The cost model is in `scripts/lib/knowledge-cost.mjs`: cache read 0.1, cache write 1.25, prose at 2.4 chars per token, all configurable.

### Leg 3: capture and refinement

- New skills `remember` and `refine` (each under 1.5 KB). `remember` classifies what the operator said and stores it with `knowledge.mjs upsert` (an overlapping record is updated or superseded, never duplicated); `refine` runs the match, `ignored` and capture steps when something went wrong.
- New hook `knowledge-capture.mjs` (UserPromptSubmit and SubagentStop), kill switch plugin option `knowledge_capture`. On a prompt it detects remember words (injects at most 200 chars pointing at `remember`) and frustration phrases (weighted families: repeated instruction, blame questions, negation corrections, escalation words, all-caps runs, repeated `!!`/`??`; injects at most 350 chars pointing at `refine`, plus any `{on:"frustration"}` records that fit). Quoted text and code are ignored. Each frustration hit writes one local row to `telemetry/knowledge-frustration.jsonl` (time, session, pattern ids, excerpt of at most 120 chars). Users add patterns in `config/knowledge-patterns.json` (`{"remember": [regex], "frustration": [{"re": regex, "w": weight}]}`).
- When a worker's final message holds `LESSON: <one line>`, the line becomes a `pending` lesson record (source agent). Three or more refusals by the same guard of the same agent type in 7 days become one `pending` proposal record (checked at most hourly). Both use the store's single upsert path, so a repeat updates the one record.
- Any error captures nothing and writes one row to `telemetry/knowledge-capture-errors.jsonl`.
### Leg 6 (built-in records and migration)

- 13 built-in knowledge records ship in `hooks/lib/knowledge-builtins.mjs`, each short and carrying examples that fire and near-misses that must not. New generic guard: killing a process by image or name (`taskkill /IM`, `pkill`, `killall`, `Stop-Process -Name`) is denied; kill the PID instead. Reminders on the action they govern: poll and watch loops, `AskUserQuestion`, resuming a worker, messaging the parent, scheduled tasks, artifacts, merges, plugin installs, edits under `hooks/`, `git push`, browser tabs.
- Batched-release record `batched-release-one-worker`: when a lead spawns a SECOND fix-round or landing worker in a session, it injects the rule (one whole-diff review, then ONE worker for the fix round and the landing, a context-overflow handoff continues as one fresh worker with all remaining scope, no separate lander). It uses the new gate `release-worker-repeat` (rules.mjs). The spawn hook must call `noteReleaseWorker(sessionId, briefText)` (knowledge-builtins.mjs) AFTER it has matched, so the first such brief is counted and the second fires.
- `knowledge.mjs import-legacy [--apply] [--map <file>] [--no-memory]`: converts the operator's own `standing-rules.json` rules (built-in ids are skipped, the built-in records cover them) and feedback memory files into records. Dry run by default; `--apply` writes through the store API. Idempotent (a rule already named by a record's `legacy`, or an existing id, is skipped). Imported rules carry `legacy`, so the old rule counts as superseded and is not delivered twice. Memory files become recall-only records.
## Knowledge records: store, matcher and CLI

- New knowledge record store (`hooks/lib/knowledge-store.mjs`): one canonical record per rule or lesson with scope, triggers and enforcement, kept in `knowledge.json` in the config directory. Atomic writes; a store that is not valid JSON is never rewritten. Upsert never leaves two live copies (similarity 0.8 or more updates, 0.5 to 0.8 supersedes); records are retired or superseded, never deleted.
- New matcher (`hooks/lib/knowledge-match.mjs`): a pure function over a channel event that honors scope, unless, status, activeFrom and gate, with regexes compiled once and capped at 400 chars.
- New CLI `scripts/knowledge.mjs` (also `/ac knowledge`): `list`, `show`, `test`, `match`, `upsert`, `supersede`, `retire`, `restore`. `test` prints which records fire and the exact text injected or denied. Built-ins are a table in `scripts/lib/knowledge-cli.mjs`; a later command is one file in `scripts/lib/knowledge-cmds/`.
- The Module API section at the top of `docs/KNOWLEDGE.md` is the contract the other legs build against.

### Leg 4

- New `knowledge.mjs promote <id> --to global` (project or role record becomes a global one, the original is superseded), `promote <id> --to active` (the lead activates a pending agent record) and `demote <id>` (retire the global record, restore the original). Each is logged to `telemetry/knowledge-promotions.jsonl`.
- `promote --auto [--dry-run]` promotes a project record that recurs in another project (a second record, or a memory file) and runs the pending sweep: a second independent source activates a pending agent record; one with no second source after 30 days is retired (kept in the file).
- New `ignored <id> [--note]` logs a row to `telemetry/knowledge-ignored.jsonl`; two or more in 14 days let the digest propose an enforce upgrade.
- Helpers `scripts/lib/knowledge-lifecycle.mjs`, `knowledge-lint.mjs` and `knowledge-public.mjs`. The public-path helper reuses the plugin leak scanner (paths, handle, derived project names) plus an email check, and never writes into a repo.
- New `lint [--scope] [--json]` (overlaps, stale project copies of a global record, invalid regexes, over-length text, triggers that never fire, failing examples; exit 1 on any error).
- New `digest [--since 7d] [--line] [--json]`: promotions, ignored counts, overlap flags, proposed enforce upgrades (two ignores in 14 days: inform to remind, remind to guard only with a checkable args regex). At session start (`hooks/scout-surface.mjs`) it shows one line of at most 300 chars (about 125 tokens), once per session and only when the text changed since last shown. Nothing is added when there is nothing to say.
- New `export-public [--dry-run]`: sanitized proposals from active global records, written only to `knowledge-public-proposals.json` in the state dir. Machine paths, emails and private project names are rewritten to placeholders; a record whose trigger regex carries a leak is refused.

### Leg 7

- New `knowledge.mjs replay [--since 7d] [--root <dir>] [--file <fires log>] [--min-hours 24] [--gate] [--json]`: reads local transcripts read-only, runs the matcher offline and reports expected fires missing from `telemetry/knowledge-fires.jsonl`, each miss with a reason class (hook not registered, stale installed copy, subagent path, scope filter, timeout) and the extras. `--gate` exits 1 unless the log exists, the transcripts span at least 24 hours and there are zero misses. Expected fires before the first log row are not counted.
- New `knowledge.mjs cost [project|baseline] [--gate]` (section H): `baseline` measures today's rule-delivery cost, `project` prices the shadow fire log against it. `--gate` exits 1 when the projection is above the baseline, or when either side is missing.
- Tests: `knowledge-replay.test.mjs` and `knowledge-cost-cmd.test.mjs` on synthetic transcripts and logs (`tests/fixtures/knowledge/replay/`).
- Skill-trigger evals: three new cases under `evals/` (`knowledge-remember-fires`, `knowledge-frustration-refine`, `knowledge-unrelated-neither`) check that remember phrasing loads `remember`, a frustration prompt loads `refine`, and an unrelated prompt loads neither. They need model runs and are not run in the suite.
- Skill-trigger evals (section G layer 5) are not added yet: the `evals/` format is one directory per case and `evals-suite.test.mjs` pins the exact five-case list, so the new cases need that list widened (proposal sent to the lead).

### Leg 8

- The scope tripwire now treats a brief path written as a glob (`*` within a segment, `**` across segments) or with a `<placeholder>` segment as naming the files it covers. A pattern never matches outside its directory, and a bare `*` names nothing.

### Leg 2: action triggers in hooks

- Knowledge records now fire when the action they govern happens. One shared module, `hooks/lib/knowledge-hook.mjs`, serves six channels from hook processes that already run on each event, so there is no new hook entry and no extra node process per tool call: `session-start`, `prompt` and `event-turn` and `after-tool` through `hooks/advisory-b.mjs`, `before-tool` through `hooks/subagent-context.mjs` (its main-thread early exit now comes after the knowledge step, so the lead is covered on every tool call), and `spawn` through `hooks/lib/sg-finish.mjs`. The prompt channel gets text already stripped by `userOwnText`. Frustration is delivered by the capture hook (leg 3).
- New plugin option `knowledge_actions` (`off`, `shadow`, `active`; default `shadow`). In shadow the hooks decide and log but inject and deny nothing. The rollout change id `knowledge-actions-active` turns the default into `active` once its date is reached. A standing rule that an active record names in `legacy` stops firing in active mode only (`matchRules`).
- Fire log: one row per fire in `telemetry/knowledge-fires.jsonl`, shadow or live, with `ts`, `session_id`, `agent_id` (empty for the main thread), `id`, `trigger`, `channel`, `enforce`, `chars`, `would_deny` and `shadow`; `scripts/lib/knowledge-cost.mjs` reads it for the projection. Errors go to `knowledge-errors.jsonl` and records dropped by the character budget to `knowledge-budget-drops.jsonl`.
- Guard denies and `deny_first` denies share one cap of 3 per agent per session; after that the record's text is injected instead. Remind never denies. A hook error fails open: no injection and no deny. Nothing is injected when nothing fires.
- Spawn: the built-in batched-release record fires on the second fix-round or landing brief of a session, not the first and not an ordinary leg brief.
- `loadKnowledge` and `openKnowledge` take `{ builtins: false }` to leave the built-in records out, and `AGENT_COMPANION_KNOWLEDGE_BUILTINS=off` does the same for a test that spawns a process. The knowledge CLI, matcher and store tests use it, because the built-in records now appear in an otherwise empty store.
- Tests: `knowledge-hook.test.mjs` (every channel fires and near-misses in shadow and active mode, the shared cap, fail-open, fire-log fields, legacy suppression), `knowledge-hook-spawn.test.mjs`, `knowledge-hook-latency.test.mjs` (p95 at most 30 ms for 200 records).

## Fix round (whole-diff review)

- Shadow mode is inert for capture: with `knowledge_actions` at `shadow` the capture hook writes its rows but injects nothing. Guards always deny, never carry; the store sees the built-in records; one hook owns frustration; the remember pointer matches on stricter phrasing.
- Cost baseline counts in-window turns only, so a long session no longer inflates the baseline.
- `release-worker-repeat` is keyed by release, and a handoff continuation of the same worker is not counted as a second worker.
- The scope tripwire needs a path separator or a file extension before a word counts as a path, and anchors the path to the working directory or repo root.
- `export-public` whitelists the trigger keys it exports, scans the whole proposal (not only the text), reads the operator's token file and dev roots when it checks for leaks.
- Section H gate: `cost --gate` compares projected and legacy delivery over the same sessions.
- Section F conversion: the built-in standing rules (`child-coordinator-messages`, `cloud-test-lead`, `delegate-first`, `pr-wait-hint`) become knowledge records with `legacy` links, so the old rule is superseded in active mode; skill descriptions are shorter; an always-on budget test caps what is paid every session.
- The session catch-up note lists changed knowledge records and drops legacy rules that an active record replaced.
- Hook heartbeat (spec G.3): every hook event updates `telemetry/knowledge-hook-events.json` (per day, per event: count, last time, count per plugin version), so the digest tells "hook never ran" from "hook matched nothing". A repeat beat for the same event and version inside 60 seconds is skipped, which keeps hook latency at about 3 ms p95 (about 20 ms with a write on every event; budget 30 ms). A failed or racing write loses a beat and nothing else.
- Deny overrides (spec H.3): `knowledge.mjs cost` writes the ids of `deny_first` records whose deny turns cost more than carrying their text to `state/knowledge-deny-overrides.json`; the hook then injects those instead of denying. Guards are never listed. `cost` reports the per-record deny versus carry cost (`inject_instead`) and saves the last projection to `state/knowledge-cost-latest.json` for the digest.
- Digest: heartbeat flags (an expected event type with no beat in the window, a hook copy older than the plugin) and one weekly cost line from the saved projection, with tests.
- Replay parity (spec G layer 4): `knowledge-replay` builds its events with the hook's own builder (`buildEvent`, `buildSpawnEvent`, exported by `hooks/lib/knowledge-hook.mjs`), not a copy, and covers the session-start, event-turn and frustration channels; the report counts `events_by_channel`.
- `docs/KNOWLEDGE.md` corrected: section F uses `--apply` (not `--dry-run`), and the B delta note, D digest wiring, H.3 and G.3 notes match the code.
- Worker contract: one added line, "A reusable rule learned: one `LESSON: <rule>` line.", so a worker states a reusable rule in a form `knowledge-capture` harvests. Cost: 54 characters on every spawn that carries the contract (the contract stays under its 800 character bound, now 797).
- Tests: the import test lists the built-in legacy ids it now supersedes; the spawn test names the same release in the landing brief; heartbeat, digest, cost and replay-parity tests added.
