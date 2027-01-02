# Telemetry format

`agent-companion` writes newline-delimited JSON. **These files are a public
contract.** Other tools read them, so the format is versioned and changes
follow the rules below.

## Location

Durable telemetry and state live under a fixed **state root**, separate from
the plugin data directory a plugin uninstall deletes:

```text
${AGENT_COMPANION_STATE_DIR}                      # override, mostly for tests
  or ${CLAUDE_CONFIG_DIR}/agent-companion          # override
  or ~/.claude/agent-companion                     # normal default
```

`state/` holds live SQLite files (`state/code-index/transcripts.db` with its `-wal` and `-shm` files, and `code.db`). Keep it out of file-sync tools, and never point `AGENT_COMPANION_STATE_DIR` at a synced folder (including one under `~/.claude` that a sync tool covers).

```text
~/.claude/agent-companion/
  README.txt                    # what this dir is, written on first use
  telemetry/
    spawns.jsonl                 # one record per subagent spawn (append-only)
    subagent-starts.jsonl        # one record per subagent actually starting
    denials.jsonl                 # one record per guard firing
    question-dialog.jsonl         # one row per question dialog the plugin turned away (question_dialog)
    review-rounds.jsonl           # one row per review spawn the round guard judged (review_round_guard)
    resource-gate.jsonl           # one row per resource-gate decision (denied, hinted, rewritten)
    unknown-agent-types.jsonl    # harness drift signal
    struggle.jsonl               # one row per scored operator prompt (scores only; struggle detector)
    compactions.jsonl             # one row per compaction (time, session, auto or manual)
    fixtures.jsonl                # every row from a test/verify session (see Fixtures below)
  state/
    baseline.json                 # last-seen harness version + counters
    scout-latest.json            # most recent calibration-scout result (overwritten each run)
    scout-history.jsonl          # append-only: one line per scout run
    daily-checkup-history.jsonl  # append-only: one line per closed 08:00Z day (plan usage, spawns, nudges, active changes)
    daily-checkup.json           # the checkup's scan state: byte offsets per transcript, hourly unit buckets, and with option `claude_accounts` set `fine` (units by minute of each hour, so a switch inside an hour splits it; pruned with the hours) (rebuilt on loss)
    daily-checkup-seen.bin       # request, compaction and spawn ids already counted (8-byte hash + minute stamp each)
    decision-register-state.json  # decision register: streaks, frozen baselines, changelog hits, flags, seen and shown keys (derived; schema in README "Decision register")
    decision-register-details.md  # decision register: one section per open flag, written when a flag appears
    version-notice-state.json    # per-session plugin-staleness notice state, and each session's plugin-load time (loadedAt, loadedAtFrom)
    process-loads/                # one <pid>.json per Claude Code process: when it loaded its plugins, the session it runs now, and a SessionEnd "resume" it just raised
    dispatch-spill/               # spill-*.txt: the part of a merged hook context that passed the 10,000-character cap; files older than 7 days are removed on the next spill
    dispatch-inflight/            # <pid>-<ms>.json: one marker per running dispatcher, removed when it has printed its reply; a marker whose process is gone becomes an `aborted` hook-timing row on the next run
    ladder-rewrites.json          # per session: when the guard began recording every spawn (armedAt), the pending spawns, and whether the harness ignored a rewrite
    upload-state.json            # telemetry-upload cursor (opt-in feature)
    import-cursors.json          # legacy-import cursors, keyed by source file path
    migrated.json                 # written once, after the first legacy import
    model-tiers.json             # operator override (optional)
    agent-types/                  # one <type>-<hash>.seen marker file per seen unknown type
    sync.lock                     # transient; held only during an import
  migration/
    backup-<UTC stamp>/<legacy dir name>/...   # verbatim copy of each legacy dir's durable
                                                # files, taken before the FIRST import
```

**A plugin uninstall deletes `~/.claude/plugins/data/agent-companion-<marketplace>/`
only.** Nothing under `~/.claude/agent-companion/` is touched by an uninstall.
That is the whole point of this location. Two uninstalls in the same week
(2026-09-12 and 2026-09-18) destroyed telemetry history under the old
location before this change; this directory exists so that cannot happen
again.

**To reset all history:** delete `~/.claude/agent-companion/` entirely. The
plugin recreates it (empty) on next use.

**Still in the plugin data directory** (disposable, regenerable caches:
these do NOT need to survive an uninstall): `memory-index.json`,
`memory-index-repo-*.json`, `memory-merge-status-*.json`,
`refactor-prompt.md`, `transcript-harvest/`. See the README "State" table for
the full list.

## Recovering pre-0.17.0 history (the legacy import)

Before 0.17.0, durable state lived in the plugin data directory, split across
however many `agent-companion*` sibling directories a machine had accumulated
(one per marketplace, plus `-inline` for a dev load). See the "THREE
resolvers" problem this version fixes. `hooks/lib/state-sync.mjs`
(`syncLegacy()`) imports that history into the new location:

- **Runs automatically** from the `scout-surface.mjs` SessionStart hook
  (before it reads anything), and at the start of `scripts/detect.mjs` and
  `scripts/audit.mjs`. Also available directly: `node scripts/state-sync.mjs
  [--json]`.
- **Idempotent and incremental.** A cursor per source file
  (`state/import-cursors.json`, keyed by absolute path: `{offset, size,
  head}`) means only new lines are read on later runs. The cursor resets if a
  source file shrank below the stored offset or its head hash changed (e.g.
  a reinstall recreated it).
- **Locked.** `state/sync.lock`, held for the duration of one sync; a lock
  older than 60s is treated as abandoned and taken over. A locked run returns
  immediately (`{skipped: 'locked'}`) rather than waiting.
- **Non-destructive.** A source file is never deleted, truncated, or
  modified. A session still running an old plugin copy can keep appending to
  it; a later sync just picks up the increment.
- **Deduplicated.** Spawns/denials/subagent-starts dedup on the sha1 of the
  trimmed raw line. `unknown-agent-types.jsonl` dedups on `agent_type`,
  keeping the earliest row and creating that type's marker file.
- **Backed up once.** Before the very first import, every legacy dir's
  durable files (the 4 streams, plus `baseline.json`, `scout-latest.json`,
  `version-notice-state.json`, `model-tiers.json`, `upload-state.json` when
  present) are copied verbatim to `migration/backup-<stamp>/<dirname>/`.
- **State-file merge rules** (first import only): `baseline.json` and
  `scout-latest.json` take whichever source has the greatest `checkedAt`;
  `version-notice-state.json` merges per-session keys, newest entry wins;
  `model-tiers.json` copies the most recently modified source, only if the
  destination doesn't already have one; `upload-state.json`'s offsets are set
  to the post-merge line counts, so already-imported history is never
  re-sent by an opt-in upload. `premium-window.json` and
  `delegation-streak.json` are never imported: short-lived rolling state
  that is fine to start fresh.
- **Fails open everywhere.** Any exception returns `{skipped: 'error:
  <message>'}`. A SessionStart hook must never block or throw because history
  recovery had a bad day.

Not built (out of scope for this change, tracked as a possible follow-up):
**backfilling days lost before this version shipped** from transcripts.
The coverage check (below) can tell you a day was silent, but it cannot
recreate a spawn row that was never written anywhere.

## Fixtures

A session whose `session_id` matches `/^(canary|verify-|test-|fixture-)/i` is
never treated as real activity:

- **`canary...`** rows are dropped entirely: a guard-canary probe (see
  `checks.mjs`'s `guard-canary` check) must not inflate the very metric it is
  checked against. Unchanged from before this version.
- **`verify-...`, `test-...`, `fixture-...`** rows are recorded, but into
  `telemetry/fixtures.jsonl` (never a production stream) with a `stream`
  field naming which stream they would have gone to. This closes the exact
  bug that motivated this change: a verification run's session ids
  (`verify-opt-case-test-1`, `verify-nudge-session`) once landed directly in
  production `spawns.jsonl`.

This applies at every write path (`appendLog`, `recordDenial`,
`noteAgentType`) and during the legacy import.

## Versioning

Every emitted record carries `v`, the schema version that wrote it.

- **Additive changes** (a new optional field) keep `v` the same. Consumers
  MUST tolerate unknown fields rather than rejecting the record.
- **Breaking changes** (removing a field, changing a type, changing the
  meaning of an existing field) increment `v`.
- Consumers MUST skip records whose major version they do not understand
  rather than guessing. Misreading a record is worse than ignoring it: a
  wrong number on a dashboard is acted on, a missing one is investigated.

Current version: **2**. Records written before versioning was introduced have
no `v` field; treat a missing `v` as version 0 and read it as version 1 with
fields possibly absent. **v1's `effort` field held the CALLER's effort**
(ambiguous: see below); v2 replaces it with `caller_effort` /
`spawn_effort` / `spawn_effort_source`, which say explicitly whose effort is
whose.

## Files

### `spawns.jsonl`: one record per subagent spawn, written before it starts

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when the spawn was requested |
| `session_id` | string | the session that requested it |
| `guard_version` | string \| null | the plugin version of the spawn-guard copy that wrote this row (its own `plugin.json`). Rows written before this field existed have no key at all |
| `guard_source` | `cache` \| `checkout` \| `bundle` \| null | where that copy runs from: `cache` is an installed copy under the plugin cache (current or orphaned), `checkout` a source work tree with a `.git` entry (the operator's own tree, never judged stale), `bundle` anywhere else, such as an app-extracted desktop bundle (a `--plugin-dir` copy that is not a work tree also counts as `bundle`). Before round 3 every copy outside the cache was written as `checkout` |
| `loaded_at` | ISO 8601 string \| null | when this session last loaded its plugins, from a trusted source only: self-update's per-session record when it came from a startup, a fresh-process resume, an in-process /resume (the process's own load time) or a /reload-plugins marker; else this process's own load record (`CLAUDE_PID`), only while that record says the process is running this session; else null, never "now". The scout judges a session against what was installed at this time |
| `guard_scope` | string \| null | the install scope that applies to the spawn's cwd in `installed_plugins.json`: `user`, or `project:<hash>` / `local:<hash>` (first 12 hex of sha256 of the normalised project path, never the path); null when nothing is installed. The daily scout compares `guard_version` against the version installed for this scope (`stale_copy_loaded`, `session_outdated`) |
| `silent_fixes` | string[] \| null | what the guard fixed or logged without a message on this spawn (0.31.36): `background_set`, `role_inserted:<role>`, `fit_over_rewrite:<from>-><to>`, `fit_under_logged`, `foreground_logged`, `effort_filled:<effort>` (`project_effort_fill`), `background_by_harness` (0.31.40: the desktop app or VS Code from 2.1.302 backgrounds the spawn itself, so `foreground_guard` set nothing); `effort_fit_rewrite:<from>-><to>` (0.31.61, `effort_fit_policy`: effort one step above the table rewritten to its rung), `lookup_role_rewrite:<from>-><to>` and `lookup_role_logged:<model>/<effort>` (0.31.61, `lookup_role_policy`: a `ROLE: lookup` spawn under another TYPE, rewritten or logged only); null when none |
| `fit_before_fix` | `over` \| null | `over` when an over-provisioned ladder rung was rewritten (`fit_over_autofix`): `fit` then holds the grade after the rewrite, and `subagent_type_rewritten_to` and `model` the rung that runs; null otherwise |
| `subagent_type_rewritten_to` | string \| null | the ladder rung best-fit autofill rewrote a general-purpose (or unnamed) spawn to, so its effort is pinned too (`fit_autofill_ladder`); null when not rewritten. `subagent_type` keeps the type as the caller wrote it |
| `spawned_by_agent_type` | string | what requested it: `main`, `subagent`, `teammate`, … |
| `model` | string | the requested model, or the literal `(inherited)` |
| `model_declared` | string or null | the model named at the spawn site, if any |
| `model_definition` | string or null | the model named in the agent definition frontmatter, if any |
| `model_autofilled` | boolean | the guard set `model` from the routing table because the spawn named none and declared a weight |
| `inherited` | boolean | true only when neither the spawn nor the definition named a model, the real hazard |
| `subagent_type` | string \| null | the named agent type, if one was given |
| `run_in_background` | boolean \| null | `tool_input.run_in_background`; null when unset |
| `isolation` | string \| null | `tool_input.isolation`; null when unset |
| `name` | string \| null | `tool_input.name`; null when unset |
| `team_name` | string \| null | `tool_input.team_name`; null when unset |
| `desc_sha` | string \| null | first 16 hex chars of sha256(`tool_input.description`): **hashed, never stored raw**. Join to a transcript by hashing its description the same way |
| `desc_len` | number \| null | the description's length, or null |
| `caller_is_subagent` | boolean | true when the payload carries `agent_id` (the caller is itself a subagent) |
| `caller_agent_id` | string \| null | `agent_id` of the caller, when it is a subagent |
| `caller_model` | string \| null | the CALLER's own model, read from the last assistant record of the caller's transcript (bounded tail-read). The harness writes the CURRENT assistant turn to the transcript only after PreToolUse hooks return, so this is the model of the caller's PREVIOUS turn. When the last 128 KB holds no model (a large attachment at the end), the lead's lookup reads back up to 4 MB, so the null rate is lower from 0.36.25. A spawn made on a session's very first turn therefore logs `null`, and a `/model` switch shows up one turn late. |
| `caller_effort` | string \| null | the CALLER's effort, what v1's `effort` field held |
| `spawn_effort` | string \| null | the SPAWNED agent's own effort: the agent definition's frontmatter effort if it has one; null if the resolved model takes no effort parameter (a legacy id such as Haiku 4.5; every current tier takes one); otherwise the caller's effort (built-in types run at the caller's effort) |
| `spawn_effort_source` | `definition` \| `guard-fill` \| `inherited` \| `none` | which rule produced `spawn_effort`. `guard-fill` (`project_effort_fill`): a project agent named a model but no effort, or a built-in type (0.31.43) was spawned with no effort, and the guard set the spawn's `effort` from the routing table or the model's default; `silent_fixes` then holds `effort_filled:<effort>` and `effort_definition` is null |
| `effective_effort` | string \| null | what will ACTUALLY run: the agent definition's own effort when it names one (same value as `spawn_effort` in that case); otherwise `"inherited(<parent session's effort, or 'unknown'>)"`. CORRECTED 2026-09-23: an earlier version of this field recorded a model API default (`"unset(model-default:<level>)"`) for the no-effort case: per Claude Code's sub-agents docs (code.claude.com/docs/en/sub-agents), a definition with no `effort` frontmatter actually **inherits the orchestrating session's current effort**, not any model default, so that was wrong. `null` when the resolved model takes no effort parameter at all (haiku). Exists so a later join against a transcript's `output_tokens` can compute tokens-per-effort per model: transcripts do not record effort themselves. |
| `effort_definition` | string \| null | the effort named in the agent definition, if any |
| `declared_weight` | 1-5 or null | task weight declared in the brief (`WEIGHT:` or `WARRANT: weight N`). Every brief declaration (`TYPE:`, `WEIGHT:`, `WARRANT:`, `KIND:`, `CONSEQUENCE:`, `WRITER:`) is read only from a line of its own, which may be list-marked (`-`, `*`) and/or markdown-bold (`**TYPE:** x`); the same words mid-sentence are prose, not declarations, and so is any line inside fenced code, indented code (4+ columns) or a `>` blockquote. The first line declaring each label wins, whether or not its value is valid (`WEIGHT: 9` declares no weight, and a later `WEIGHT:` line does not replace it) |
| `declared_kind` | string or null | task kind declared in the brief (`KIND:`) |
| `declared_consequence` | string or null | consequence declared in the brief (`CONSEQUENCE:` routine, elevated, critical) |
| `fit` | `over`, `under`, `fit`, `unknown`, or null | the spawn compared to the routing table for its declared weight; null when no weight was declared. A parity-sized type (`code-review`) with a usable `WRITER:` line is compared to its parity route (the writer's model and effort, after the floors; effort above it is `fit`, never `over`). With no writer, one declared `CONSEQUENCE: critical` is `under` below the F1 floor (opus/xhigh) and null otherwise |
| `fit_expected` | string or null | what the table routed that weight to, e.g. `sonnet/high`; for a review with a writer, its parity route; for the critical parity case above, the F1 floor it fell below |
| `fit_route` | string or null | the route the fit verdict was judged against, as `<model>/<effort>`: the TYPE's route, or the lookup route when the brief declared `ROLE: lookup` under another TYPE and the guard judged it that way (`fit_expected` still names the TYPE's route). Null when no route was in play. Count spawns on a cheap model from this field, falling back to `fit_expected` on older rows. Absent on rows written before 0.31.87 |
| `lookup_routed` | boolean | true when the fit was judged against the lookup route (`fit_route`) instead of the TYPE's own. Absent on rows written before 0.31.87 |
| `rung_override` | boolean | true when the brief stated its rung (`Rung: <why>`) and the guard honoured it: an over-provision it would otherwise have rewritten or noted was accepted. The `haiku_fit_leak` scout signal does not count these rows, and the haiku-trial leak note is not shown for them. Absent on rows written before 0.31.87 |
| `routed` | boolean | true when the spawn's model came from a routing choice: the model a resolved route names (or one the guard filled in from it), a ladder rung's or other agent definition's own pin (not overridden by a different model on the spawn), or a reviewer on its parity route (its `WRITER:`'s model after the floors, never merely the raw writer's). false when the model was inherited from the lead or set per-spawn with no route naming it, and always false for fable (nothing routes to fable, whatever pinned it) and for a model the tier table does not know. A provenance fact, broader than the premium cap's exemptions: the cap still counts `ac-opus-max`, another plugin's agent and a definition named like a built-in type, all of which are `routed`. Absent on rows written before 0.29.19 |
| `declared_writer` | string or null | the brief's `WRITER:` line resolved to `<model>/<effort>` (just `<model>` when no effort is stated or the effort could not be read), whether it was written that way (`opus/xhigh`, `opus xhigh`, `opus at xhigh`) or as an agent name read from its definition; null when there is no such line, it could not be used, or the brief's `TYPE:` is not parity-sized (the line is read only on a review). Only the resolved pair is logged, never the line's text. A writer inferred from the caller is in `inferred_writer`, never here |
| `inferred_writer` | string or null | for a parity-sized review spawned by a subagent with no `WRITER:` line: the writer read from the caller's own definition (`agent_type` -> its agent file's `model`/`effort`), as `<model>/<effort>` or just `<model>`; null when a `WRITER:` line was present, the caller is the main thread, or nothing could be inferred (a built-in or missing `agent_type`, a definition that pins no model or `model: inherit`, or the caller's own transcript shows it running on a different model than its definition). A definition with no effort takes the effort the caller was seen running at, when known. Absent on rows written before the self-review change (2026-09-28) |
| `tool_use_id` | string \| null | the `Agent` call's own id (the PreToolUse payload's `tool_use_id`). The harness names the same id in the spawned agent's sidecar (`<session>/subagents/agent-<agent_id>.meta.json`, `toolUseId`), which is how a later spawn by that agent finds this row. null when the payload carried none. Absent on rows written before 2026-09-28 |
| `parent_agent_id` | string \| null | the agent that made this spawn: the same value as `caller_agent_id`, named for lineage; null for the main thread. Absent on rows written before 2026-09-28 |
| `self_review` | boolean | a parity-sized review spawned by a subagent whose own spawn row was FOUND and declares a type listed in `selfReview.types`: a writer reviewing its own work, the population the self-review flow is measured on. Absent on rows written before 2026-09-28 |
| `review_by_subagent` | boolean | the broad count: a parity-sized review spawned by a subagent whose own row is not positively a review (found or not, any writer type). Absent on rows written before 2026-09-28 |
| `review_route`, `review_route_reason` | string \| null | a review spawn: `api` or `subagent`, and why (`api`, `plan-alternation`, `plan-cap`, `high-risk`, `caller-no`, `caller-no-first`, `caller-no-ignored` (rows of 0.31.75 to 0.36.17), `needs-run`, `caller-plan`, `governor-fallback`, `unknown-target`, `error`, `repeat`, `off`, `no-range`, `ambiguous-range`; option `api_review_route`, 0.31.63); null for any other spawn |
| `self_review_expected` | boolean \| null | for a spawn whose `TYPE:` is listed in `config/model-tiers.json` `selfReview.types`: true when the spawned definition carries the generated self-review protocol, or the guard appended it to the brief, and the brief has no `REVIEW: lead` line; false when it opted out, or the writer is a built-in type (or a pair no rung matches) that gets no protocol; null for any other type, and for an agent file this plugin does not generate (a project agent may carry its own wording) |
| `self_review_arm` | string (absent when off) | only while `self_review_holdout_rate` is above 0: `held`, `control` or `excluded:<why>` (`non-writer`, `plan-leg`, `review-lead`, `critical-change`, `novel-design`, `consequence-critical`, `risk-high`, `tier-gates`, `no-protocol`, `no-id`). The first matching reason wins. A held writer is told to spawn no reviewer unless its stated risk is high, and to return `REVIEW: held-out` |
| `self_review_rate` | number (absent when off) | the rate the arm was drawn at, clamped to 0 to 0.5 |
| `self_review_injected` | boolean | the protocol was appended to this writer's brief: a listed type on a ladder rung whose definition does not carry it, sized to the rung that matches what runs; since 0.31.13 also a listed type on a project-pinned agent whose file holds no protocol block, sized to the pair its pin runs. Absent on rows written before 2026-09-28 |
| `project_pinned` | boolean | the spawn is project-pinned and the `project_pins` option is on: `subagent_type` is a bare-named project agent (`<project>/.claude/agents`, the working directory or a parent up to the first `.git`, at most 8 levels) or user agent (`~/.claude/agents`) that is not a built-in type or a ladder rung, and whose definition sets a model the tier table knows and/or an effort level it knows (`model: inherit` does not count). A pinned spawn is not judged by task weight: no best-fit deny, no over/under/parity/WRITER notes, no WARRANT requirement, no model autofill or rung swap. `fit` and `fit_expected` are still recorded for it, so the table-versus-pin comparison stays measurable; the `spawn-audit` check counts these rows apart instead of warning on them. Another plugin's `<plugin>:<agent>` is never pinned. Absent on rows written before 0.31.13 |
| `pin_scope` | string \| null | `project` or `user`: the agents folder the pinning definition was read from; null when not pinned |
| `pin_fields` | string \| null | `model`, `effort` or `model+effort`: which fields the definition pins; null when not pinned |
| `pin_model_overridden` | boolean | the spawn is pinned and its `model` parameter names a different tier alias than the definition's `model:` (the parameter wins in the harness). The guard adds one non-blocking note and rewrites nothing. False when not pinned or when no parameter was passed |
| `cwd` | string \| null | the spawner's working directory when the hook ran, as a path key (`path:` and 12 hex of a hash of the normalised path; the row never carries the path itself). Equal keys mean the same folder. The lead's shell may have moved away from the project; a subagent's cwd is its own. Absent on rows written before 0.31.22 |
| `project_root` | string \| null | path key of the nearest folder at or above `cwd` (at most 8 levels) holding a `.git`, else of the session's project folder (`project_dir_env`), else null |
| `project_dir_env` | string \| null | path key of `CLAUDE_PROJECT_DIR` as the harness gave it to the hook, else null. Its `.claude/agents` is searched after the cwd chain and before the user folder (it fills a miss; a project the cwd chain finds wins), so a lead whose cwd moved to a folder with no `.git` still resolves the session project's agents. `project_root` differing from `project_dir_env` shows a moved cwd |
| `caller_tool_use_id` | string \| null | for a parity-sized review spawned by a subagent: the caller's own Agent call id, from its sidecar. Joins the review's row to its writer's row (that row's `tool_use_id`) from `spawns.jsonl` alone; null when not looked up or the sidecar names none |
| `consequence_from_caller` | boolean | `declared_consequence` "critical" was taken from the caller's own spawn row (its `TYPE:` preset is critical, e.g. `critical-change`), so F1 floors the review; the brief stated no `CONSEQUENCE:` line. Absent on rows written before 2026-09-28 |
| `caller_row_found` | boolean \| null | for a parity-sized review spawned by a subagent: whether the caller's own spawn row was found (caller `agent_id` -> sidecar `toolUseId` -> the row with that `tool_use_id` in the same session, rows agreeing on `declared_type`); null when not looked up |
| `caller_declared_type` | string \| null | that row's `declared_type`, when found. A parity-sized value here is what the `review-recursion` deny fires on |
| `declared_type` | string or null | the task type named on the brief's `TYPE:` line (a `config/model-tiers.json` `taskTypes` name, or an unknown name exactly as written, lower-cased; with several `TYPE:` lines, only the first counts, known or not); null when the brief names none or its first `TYPE:` value is not a name. Only the name is logged, never brief text. When set, `declared_weight`/`declared_kind`/`declared_consequence` are filled from that type's preset where the brief did not state them |
| `declared_type_resolved` | string or null | the canonical task type the brief's `TYPE:` alias resolved to (for example `bugfix` -> `debug-root-cause`, see `taskTypeAliases` in `config/model-tiers.json`); null when the raw `declared_type` is already the canonical name or is unknown. `declared_type` itself carries the raw value as written |
| `declared_role` | string or null | the role named on the brief's first `ROLE:` line: `reviewer`, `fixer`, `lander`, `writer`, `docs`, `lookup`, `operate` or `other` (lower-cased); null when the brief has none or its first `ROLE:` value is not one of those. Measurement only: nothing routes or gates on it. A null here is what `role_line_nudge` reacts to |
| `declared_risk` | `low` \| `mid` \| `high` \| null | the change risk named on the brief's first `RISK:` line (0.31.50): the self-review protocol puts it on the reviewer's brief after `TYPE`, `WRITER` and `ROLE`. Read like the other brief lines (a `RISK:` inside a fenced block, quote or comment is ignored); null when the brief has none or its first `RISK:` value is not one of the three. Measurement only: nothing routes or gates on it |
| `project_tier` | `push` \| `risk` \| `gates` \| null | the project tier of the spawning session's folder (0.31.50; `/ac tier`), the change-risk table that decides what each risk needs before it lands. Named `project_tier` because `tier` already means a model tier in this plugin. Null when it could not be resolved. No project name or path is stored |
| `tier_source` | `assigned` \| `default` \| `none` \| null | where `project_tier` came from (0.31.50): `assigned` (the user gave this project a tier), `default` (no entry for it; the default tier applies) or `none` (no project was resolved, see `project_source`; the default tier applies); null when it could not be resolved. The three values and their meaning do not change when the project comes from the brief: a project named by the brief gets `assigned` or `default` from the same lookup a session inside that repo gets |
| `project_source` | `cwd` \| `brief` \| `none` \| null | where the project came from (0.31.51): `cwd` (the spawning session's folder is inside a repo), `brief` (it is not, and the absolute paths in the brief point at exactly one repo: paths that exist and are not under the Claude config folder, a worktree counting as its main repo, a repo under the session folder preferred over one elsewhere; the tier then comes from that repo's entry), or `none` (the folder is not in a repo and the brief names no repo, or several: the default tier applies). Null when it could not be resolved. A session inside a repo never reads the brief |
| `lead_effort_live` | string or null | the main session's live effort at this spawn (the hook payload's `effort.level`, lower-cased), recorded only while the `lead-effort-check` rule is enabled and `lead_effort_live_check` is not false; null for a subagent's spawns, canary probes and whenever the check is off. Same value as `caller_effort` where recorded; kept separate so the check can be read on its own. The row is written on every main-session spawn; the once-per-session note (live below target) is delivered with the first allowed one only (the above-target operator message was dropped in 0.31.36), and neither changes any allow, deny or rewrite |
| `lead_effort_target` | `xhigh` \| `high` \| null | the lead-effort target the live value was compared with: `xhigh` before the rollout id named by the plugin option `lead_effort_rollout_id` is reached in the state root's `rollout.json` (or when the option is empty or the id is absent), `high` from it; null exactly when `lead_effort_live` is null because the check did not run |
| `fit_trial` | boolean | true when the fit judgement used a shipped ROUTING TRIAL (`taskTypes.<type>.override`) rather than the plain grid; equivalent to `route_layer == "trial"` |
| `route_layer` | `profile` \| `trial` \| `grid` \| null | which layer of `resolveRoute()` answered for this spawn (see docs/adr/0003-per-user-routing-profiles.md §2): a per-user routing-profile row, the shipped trial, or the grid (which includes reviewer parity). null when no route was resolved (no TYPE or WEIGHT declared, `fit_guard` off, or a parity type with no usable `WRITER:` line). `profile` means a row of the operator's routing profile won (`routing_profile` on, the row applicable). Only the enum is logged, never a row's content |
| `route_profile_rev` | number or null | the routing-profile `revision` behind a `profile` answer; null for every other layer (including when a profile exists but its row did not win) |
| `memory_addition_here_source` | string \| null | which precedence candidate `resolveMemoryScopeDir()` used: `env:CLAUDE_CODE_PROJECT_DIR_NAME`, `settings:autoMemoryDirectory`, `worktree-main`, `literal`, or `none`. A worktree spawn showing `worktree-main` here is the worktree-scope bug fix (see hooks/lib/memory-index.mjs) working as intended: `literal` on a worktree spawn would mean it regressed. |
| `gate1_mode` | `off` \| `fix` \| `block` | the configured `foreground_guard` mode at spawn time (`warn`, the pre-0.31.36 name, reads as `fix`) |
| `gate1_applicable` | boolean | true when the caller is the main session (`caller_is_subagent` false) and `run_in_background` is not `true`, the raw population Gate 1 considers, before the exemption |
| `gate1_exempt` | boolean | applicable, but excused: the resolved `model` (post-autofill) classifies as the plugin's own cheapest known tier (haiku) per `config/model-tiers.json` |
| `gate1_action` | `none` \| `fix` \| `block` | what THIS spawn actually got, after mode and exemption: `fix` when `run_in_background: true` was set through updatedInput (0.31.36; `silent_fixes` has `background_set`); `none` when not applicable, exempt, mode is `off`, a `FOREGROUND:` justification, an explicit `run_in_background: false` or a teammate spawn; `block` when denied |
| `gate2_fired` | boolean | `name` and `isolation` were both set. Telemetry only since 0.31.7: the lead-facing notice ("an ordinary subagent, not a teammate") was wrong on desktop and is gone |
| `gate3_fired` | boolean | neither `name` nor `isolation` was set (after namegate's own autofill, if any: see `gate4_action`): this spawn shares the lead's own working tree and has no address to re-brief it later |
| `gate4_applicable` | boolean | main-session caller, `run_in_background` explicitly `true` (or just set by the foreground fix, 0.31.36), no `name`, and `namegate` is on: the population namegate (track "namegate", operator decision 2026-09-25) considers |
| `gate4_action` | `none` \| `hint` \| `autofill` | what THIS spawn actually got: `none` when not applicable; `hint` when applicable but `namegate_autofill` is off; `autofill` when the guard set `name` via `updatedInput` |
| `name_autofilled` | boolean | `gate4_action === 'autofill'`: namegate set the spawn's name via `updatedInput` |
| `name_effective` | string \| null | what the spawn actually ran under: `name` as declared, or namegate's autofilled name when `name_autofilled` is true |

**`model: "(inherited)"` is the field that matters most.** It means no model
was specified, so the spawn silently ran at the *lead's* tier. That is the
mechanism behind unexamined premium fan-out, and it is invisible in any cost
report that groups only by resolved model name.

Canary probes (session ids beginning `canary`) are deliberately **not**
recorded. Fixture/verification sessions (`verify-`, `test-`, `fixture-`) are
recorded, but into `telemetry/fixtures.jsonl` instead. See Fixtures above.

### `review-verdicts.jsonl`: one record per reviewer result with a verdict

Written by `hooks/review-verdict.mjs` when a spawn whose brief declares
`ROLE: reviewer` or `TYPE: code-review` returns a result with a `VERDICT:`
line. Two paths, one row format:

- Foreground (PostToolUse on `^Agent$`): the result comes back with the call.
- Background (0.31.14): a background spawn's PostToolUse carries the launch
  acknowledgement (`tool_response` with `isAsync`, `status: "async_launched"`,
  `agentId`), not the result. For a reviewer spawn the hook remembers the
  launch in `state/review-agents/<agent_id>.json` (session, spawn
  `tool_use_id`, name, declared type and role; files older than 7 days are
  pruned). The `SubagentStop` event (same hook, `--event stop`) carries
  `agent_id` and `last_assistant_message`, and `agent_transcript_path` as a
  fallback (its last assistant message is read when the payload message has no
  verdict). Only agents with a remembered reviewer launch are read; every other
  stop is ignored.

A spawn gets at most one row, whichever path records it first. A result with
no readable verdict writes no row (a later stop of the same agent, after a
continuation, can still record one). Both paths respect `spawn_telemetry`,
run no child process and never write to stdout. The decision register's
`readSpawnRows()` folds each row into the spawns.jsonl row with the same
`session_id` and `tool_use_id` as `review_verdict`, the field the metric
`reviewFixShareByLeadEffort` reads (which counts `declared_type: code-review`
rows only).

| field | type | meaning |
|---|---|---|
| `v`, `at` | number, ISO 8601 | schema version; when the result returned |
| `session_id` | string | the spawning session |
| `review_of_tool_use_id` | string \| null | the Agent call that spawned the reviewer; joins to `spawns.jsonl` `tool_use_id` |
| `name` | string \| null | the reviewer's declared name |
| `review_verdict` | `PASS` \| `FIX` \| `BLOCK` | normalized; wordings such as `APPROVE WITH FIXES`, `REQUEST CHANGES`, `FAIL` map to `FIX` |
| `review_verdict_raw` | string | the verdict text as written, first 80 characters |
| `reviewed_model`, `reviewed_effort` | string \| null | the writer under review, parsed from the brief's `WRITER:` line as spawn-guard does (0.31.17); null when absent or unusable. Rows before 0.31.17 carry none |
| `reviewer_model`, `reviewer_effort` | string \| null | the reviewer's own model and effort from its spawns row (0.31.17); null when the row was not found |
| `reviewed_branch` | string \| null | the first `feat\|fix\|chore\|docs\|refactor\|release\|wip/<name>` token in the reviewer's brief (0.31.17); null when the brief names none. Background reviewers carry it from the launch record. Rows before 0.31.17 carry none |
| `post_pass_defect` | null | always null on the row itself (unknown); rows are append-only and never rewritten. The signal lives in `review-outcomes.jsonl` (below) and is folded in at read time (0.31.17) |
| `declared_type`, `declared_role` | string \| null | the brief's `TYPE:` and `ROLE:` |
| `caller_effort`, `caller_is_subagent`, `caller_tool_use_id` | copied | from the reviewer's own spawns.jsonl row; null when that row was not found |
| `declared_risk`, `project_tier`, `tier_source`, `project_source` | string \| null | copied from the reviewer's own spawns.jsonl row, for a foreground and a background reviewer alike (0.31.50; `project_source` 0.31.51): the change risk its brief stated, the project's tier and where it came from, and whether the project came from the session folder, the brief or neither; null when that row was not found |
| `reason`, `detail`, `repo`, `cwd`, `diffLines`, `diffFiles`, `turnCap`, `turnsUsed` | string \| number | on `source: api-review` rows that exited 4 (0.36.1): `reason` is a code (`max_turns`, `too_large`, `range_head`, `brief_file`, `diff_unreadable`, `no_verdict`, `hung`, `refusal` (the model declined), `timeout` (the review ran out of time), `spend_cap`, `unavailable`, `other`), `detail` the full text; `repo` is owner/name of the origin remote (null when unknown), `cwd` the review directory; the diff size and turn cap appear once the diff was read, `turnsUsed` when a run started |
| `route`, `route_reason` | string \| null | where the review ran and why (0.31.63): `route` is `api` or `subagent`, `route_reason` one of `api`, `plan-alternation`, `plan-cap`, `high-risk`, `caller-no`, `caller-no-first`, `caller-no-ignored` (rows of 0.31.75 to 0.36.17), `needs-run`, `caller-plan`, `governor-fallback`, `unknown-target`, `error`, `repeat`, `off`, `no-range`, `ambiguous-range`; copied from the spawn row's `review_route` and `review_route_reason`. Each API review also writes one row of its own (`source: api-review`, `route: api`, `review_id`, `diff_ref`, `model`, `ok`, `exit`, `brief_hash`; a run that ends with a verdict adds the verdict fields, so it is the review's verdict row; a failed run has `ok: false` and is not counted in the share) from `scripts/api-review.mjs`; `api-credits.mjs status` counts the share from those rows. Those rows also carry `target_tried` (the org the review first aimed at), `target_used` (the org that ran it; null when none did) and `failover_reason` (why it moved on: `workspace_limit`, `org_spend_cap`, `credit`, `budget`, `pace_cap`, `tripped`, `no_key` or `capped`; null when no failover happened) |
| `spawn_row_found` | boolean | whether that row was found |
| `source` | `post-tool-use` \| `subagent-stop` | which path recorded it: foreground result or background SubagentStop (0.31.14; absent on rows written by 0.31.13, which are all `post-tool-use`) |
| `agent_id` | string \| null | the background reviewer's agent id; null on the foreground path (0.31.14; absent on older rows) |

### `review-outcomes.jsonl`: a defect found after a PASS (0.31.17)

Written by the same hook, in the same call, with no git and no child process. When a new verdict row is
`FIX` or `BLOCK` and has a `reviewed_branch`, a bounded tail read of `review-verdicts.jsonl` (across
sessions, 7 days) finds the most recent earlier `PASS` row on that branch that has no outcome row yet;
if one exists, one row is appended here. At most one outcome row per PASS.

| field | type | meaning |
|---|---|---|
| `v`, `at` | number, ISO 8601 | schema version; when the later FIX/BLOCK returned |
| `session_id`, `review_of_tool_use_id` | string | the PASS row's keys (joins to `spawns.jsonl` and `review-verdicts.jsonl`) |
| `reviewed_branch` | string | the branch |
| `post_pass_defect` | `true` | a defect was found after the PASS |
| `evidence` | `later-fix-verdict` | the only source today (a fix-commit source is a possible follow-on, kept out of hooks because it needs git) |
| `evidence_ref` | string | `review_of_tool_use_id` of the FIX/BLOCK row |

The decision register's `readSpawnRows()` reads this file once per evaluation and sets
`post_pass_defect: true` on the PASS reviewer's spawn row; absent means unknown, not clean. The signal is
an upper bound, not a verdict-quality judgement: it also fires for a re-review after unrelated edits to
the branch, and it misses briefs that name no branch.

The usage report gives the rate as `review.postPassDefect`, beside the FIX share (`review.fixShare`): of the
PASS verdicts from the day one week before the report day that name a branch, one per branch (the latest),
the share with an outcome row, split by reviewed model and effort. The one-week lag gives a defect time to show up. With no such PASS
verdict the figure is a gap.

### `subagent-starts.jsonl`: one record per subagent actually starting

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when it started |
| `session_id` | string | owning session |
| `agent_id` | string | harness agent id |
| `agent_type` | string | resolved agent type |
| `effort` | string \| null | the effort the harness reported AT SubagentStart (the started subagent's own, once resolved, distinct from `caller_effort` on `spawns.jsonl`, which is the CALLER's) |
| `transcript_path` | string \| null | the payload's transcript path, when present |
| `agent_transcript_path` | string \| null | the payload's agent-specific transcript path, when present |
| `rewrite_ignored` | string, only when set | the ladder rung the spawn guard rewrote this spawn to, when this start is positively tied to that rewritten spawn and shows it ran as its original type instead (the session had been recording every spawn for at least 3 minutes, so no other spawn of that type was unaccounted for; otherwise nothing is written; a repeat start of an agent_id that already started in this session, as when a worker is continued with SendMessage, is never flagged and changes nothing); the guard then stops rewriting for the rest of that session (`state/ladder-rewrites.json`) |

Pairing this against `spawns.jsonl` shows requested-versus-started. A spawn
with no corresponding start was denied or failed.

### `coordinator-messages.jsonl`: one record per gated coordinator message

Written by `hooks/coordinator-gate.mjs` (option `coordinator_message_gate`, 0.31.53) when a child session sends to its coordinator. Never the message text.

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when the decision was made |
| `session_id` | string | the sending (child) session |
| `tool_name` | string | `SendMessage` or `mcp__ccd_session_mgmt__send_message` |
| `mode` | string | `block` or `warn` (`off` writes nothing) |
| `decision` | string | `allow` (tagged), `warn` (untagged, sent anyway; the default mode) or `deny` (untagged, `block` mode) |
| `tag` | string or null | the tag the message opened with, upper case; null when untagged |
| `target` | string | how the coordinator was addressed: `session-id`, `address` or `name` |

### `denials.jsonl`: one record per guard firing

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when the guard fired |
| `session_id` | string | session it fired in |
| `agent_type` | string \| absent | the payload's `agent_type`; absent on a main-thread call, which carries none |
| `agent_id` | string \| absent | the payload's `agent_id`, present only on a row written for a subagent's own call (0.31.35), so a test probe's rows can be told apart from a lead's |
| `tool_name` | string \| null | the tool the call was for (`Agent`, `Bash`, …) |
| `tool_use_id` | string \| null | the hook input's `tool_use_id`, which ties the row to the call in the transcript; null when the CLI build sends none |
| `rule` | string | which rule of the guard matched; the guard name when it has only one. See the table below |
| `tip_merged` | boolean \| null \| absent | `push-delete` rows only. True: every deleted branch's tip was already in the remote's default branch (a false catch). False: at least one was not. Null: not known (`--prune`, `--mirror`, a variable, a tag, the default branch itself, a ref this clone does not have, more than one deleting push in the command, `--git-dir`, `--work-tree`, `GIT_DIR=`, `GIT_WORK_TREE=` or `pushd`, or no time left after the merged-branch check). Read from local tracking refs, without a fetch |
| `monitor_hash` | string \| null \| absent | `poll-guard` rows only. The first 16 hex characters of the SHA-1 of the Monitor command, never the command itself; null on a `ScheduleWakeup` row and on a Monitor call with no command. A later row with the same hash and another `tool_use_id` means the warned loop was armed again. Only calls the guard flags write a row, so a re-arm it did not flag does not show |
| `guard` | string | `delegation`, `fit`, `warrant`, `premium-cap`, `foreground`, `inherit` (`inherit_guard: block`), `review-recursion` (a reviewer spawning a reviewer, `review_recursion_guard`), `type-required` (a ladder-rung spawn with no `TYPE:`, `WEIGHT:` or `KIND:` line, `type_line_required`), or `python-stdin` (a Bash call that would start Python reading its program from a NUL stdin, `python_stdin_guard`; `outcome: "warn"` in warn mode, `"rewrite"` when an empty heredoc on `python3 -` was corrected to `python3 -c ''` instead of refused; `detail` is the command text, cut with the rest at 300 chars), `push-delete` (a Bash or PowerShell `git push` that deletes remote refs without `# guard-ack: destructive-git`; `detail` is the command text), `opus-code-edit` (0.31.61: an Opus subagent declaring `ROLE: operate` or `other` tried to Write or Edit a code file in a git repo; `opus_writer_policy`; `detail` is the path), or `worker-wait` (a subagent's repeat sleep, poll or watch loop within `worker_wait_repeat_window_minutes` of its previous match, `worker_wait_guard: deny-repeat`; `detail` names the match kind and the window, not the command), `kill-by-name` (a Bash or PowerShell call that kills processes by image name: `taskkill` without `/PID` or with `/IM`, `pkill`, `killall`, `Stop-Process -Name`, and the like, `kill_by_name_guard`; `outcome: "warn"` in warn mode; `detail` is the command text, cut at 300 chars), `plugin-uninstall` (`claude plugin uninstall`, `remove` or `rm` in any wrapper; no switch; `detail` is the command text), `routing-autofix` (0.31.35, `project_route_guard`; also carries `subagent_type`, `declared_type`, `from_model`, `to_model`; `outcome` `autofix` when a project agent pinned to Opus was silently rewritten to the table's model for its `TYPE:`, `warn` in warn mode, `untyped` when the brief had no usable `TYPE:` and was left alone; `detail` names the agent, the type and the models), `gh-watch` (0.36.16, `gh_watch_guard`: a second `gh run watch` or `gh pr checks --watch` on a target another call is already watching, or two watches of one target in one command; `detail` names which, never the command), `poll-guard` (0.31.61: the advisory poll-guard fired on a subagent wait loop; `outcome: "warn"`), `resume-guard` (0.31.61: the resume guard fired; `outcome: "warn"`), or `env-dump` (a bulk environment dump or the printing of a secret-named variable, `env_dump_guard`; `outcome: "warn"` in warn mode; `detail` is the kind and the program word only, such as `secret: echo`: not the command, no inline literal and never an environment value) |
| `outcome` | string | `deny`, `autofix`, `untyped` or `note` for the guards named above, or `warn` for a `delegation_guard: warn` firing (the guard matched and did not stop the call). A consumer counting blocked calls filters on `deny`; any row proves the guard still fires |
| `detail` | string | short reason, truncated to 300 chars. A `delegation` row ends with the scope and what the call's env said for `CLAUDE_CODE_SESSION_ATTENDED` (`scope attended, attended 1`) |

Rows written before 0.36.30 have no `tool_use_id`, `rule`, `tip_merged` or `monitor_hash`.

The `rule` values of guards with more than one:

| `guard` | `rule` |
|---|---|
| `push-delete` | `--delete`, `-d`, `--prune`, `--mirror`, `empty-source`, `empty-variable-source` |
| `kill-by-name` | the killing form, such as `taskkill`, `pkill` or `Stop-Process -Name` |
| `env-dump` | `dump`, `secret` |
| `gh-watch` | `same-command`, `claimed-target` |
| `busy-loop` | `loop-` and the kind |
| `poll-guard` | `monitor-loop-` and the loop kind, or the advice kind |
| `worker-wait` | `repeat-wait` |
| `python-stdin` | `python-stdin`, `rewrite-failed` |
| `main-checkout` | the signal that marked the checkout |
| `opus-code-edit` | `role-` and the declared role |
| `scope-tripwire` | `lookup` or `writer` |
| `handoff-hard-limit` | `context-limit`, `release-hold` |
| `resume-guard` | `idle-past-ttl`, `release-hold` |
| `review-round` | `second-subagent-review`, `fix-round-review`, `lead-second-review` |
| `routing-autofix` | `project-pin` |

**A consumer must not treat a zero count here as good news.** A guard that
has silently stopped matching (after a harness rename, say) produces
exactly the same zero as a guard with nothing to deny. Zero denials across a
period of real spawn activity is a reason to run the canary, not a reason to
relax. See "Enforcement-silent coverage" below for the automated version of
this check.

Canary and fixture/verification sessions are excluded the same way as
`spawns.jsonl`, see Fixtures above.

#### How the release watch reads delegation denials

Since 0.36.20 the post-release watch counts every `delegation` row with
`outcome: "deny"` and divides it by the clock hours in which a lead was
active, the same rule for the window and for the baseline. A session counts
as active in an hour when that hour holds one of these rows of its own:

| source | row that shows the lead working |
|---|---|
| `spawns.jsonl` | a spawn row that is not a denied one |
| `denials.jsonl` | any row with no `agent_id` (the lead's own call, whatever the guard) |
| `git-brief.jsonl` | an `inject-session` event (a prompt) |
| `bash-exit.jsonl` | a row with `caller_is_subagent: false` |

A worker's own rows never count as the lead working. A log that does not
reach back to the start of the baseline is left out of both sides, and the
metric row says so.

### `session-budget.jsonl`: one record per session budget notice

Written when the plan units a whole session has used (the lead plus every
subagent) cross another multiple of `session_budget_units`
(`hooks/lib/session-budget.mjs`). One row per notice the lead is queued; a
total that skips several multiples at once still writes one.

A weekly plan warning (`weekly_warn_pct`) writes a row with `event` `weekly_warn`: `at`, `session_id`, `threshold_pct`, and
`week_pct` (the plan meter figure).

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when the crossing was seen |
| `session_id` | string | the lead session |
| `event` | string | `crossing` |
| `units` | number | the session's plan units at that moment (tokens at Sonnet 5 rates times the model's weight in `config/plan-weights.json`) |
| `level` | number | the multiple of the threshold just passed, in units |
| `threshold` | number | `session_budget_units` as set |
| `week_pct` | number | `units` as a percentage of the week, 100 x the units per 1% of the account in use (below; by default `unitsPerPercent` in `config/plan-weights.json`, plus the per-user override) |
| `units_per_pct` | number | the units per 1% that `week_pct` used |
| `rate_basis` | string | where that rate came from: `account` (an entry in `unitsPerPercentByAccount`), `plan` (`unitsPerPercentByPlan`) or `default` |
| `transcripts` | number | transcripts read: the lead's plus its subagents' |
| `scan_complete` | boolean | false when the scan stopped at its deadline and `units` is a lower bound |
| `estimated_turns` | number | requests counted at their own API list price because their weight in `config/plan-weights.json` is not measured (status `assumed` or `estimated`: haiku, fable) |
| `unpriced_turns` | number | requests on a model with no price at all, counted as zero |
| `by_account` | array | only with option `claude_accounts` set: `[{ id, units }]`, the session's units by the account active when each message was sent (`id` null = no listed account); the state file then also keeps `acct` (units by account) and `ts` (timestamp of the open request) |

### `compactions.jsonl`: one record per compaction

Written at SessionStart after a compaction has happened, so a failed or cancelled one is not recorded.

| Field | Meaning |
|---|---|
| `at` | ISO time |
| `session_id` | Session that compacted |
| `trigger` | `auto` or `manual` |

### `subagent-context.jsonl`: one record per subagent context notice

Written when a subagent's own context passes `subagent_context_notice_tokens`
(default 110000 since 0.31.54: the worker is told to commit and push its WIP,
write `<task>-handoff.md` and return `DONE: partial, handoff at <path>`)
or the subagent has just compacted. Each kind fires once per subagent (a
compaction once per compaction).

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when it fired |
| `session_id` | string | the lead session |
| `agent_id` | string | the subagent |
| `agent_type` | string \| absent | the subagent's type |
| `model` | string \| null | the model of its latest request |
| `kind` | string | `size` (past the threshold) or `compaction` (a `compact_boundary` just behind it) |
| `phase` | string | `mid-run`: injected into the subagent by the PreToolUse hook. `stop`: the hook never saw it (it crossed on the subagent's last turn, or it made no tool call), found at SubagentStop, so the subagent was not told |
| `tokens` | number | the subagent's context size at its latest request (input + cache read + cache write) |
| `threshold` | number | the handoff line for this agent type: `subagent_context_notice_tokens` as set, `subagent_context_notice_high_tokens` (default 130000 since 0.31.65) for `ac-sonnet-high` and `ac-sonnet-xhigh`, or `subagent_context_notice_opus_tokens` (default 120000 since 0.31.66) for the `ac-opus-*` rungs |
| `trigger`, `pre_tokens` | string, number; `compaction` only | the boundary's `compactMetadata.trigger` (`auto` or `manual`) and the context it held before compacting |

### `context-ceiling.jsonl`: one record per context-ceiling nudge

Written by `hooks/subagent-context.mjs` each time it tells a sonnet/high-or-above or opus subagent to write a handoff file and return (`subagent_ceiling_tokens`, default 0 = off since 0.31.39, so no rows unless it is set above 0), once per worker (a second row only if `subagent_ceiling_repeat_tokens` is set; default 0 = off). Haiku, sonnet/low and sonnet/medium are never nudged and write no row. Nothing is written while the rollout gate is closed (`rollout.json`, change id `context-ceiling`).

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | string | UTC time of the nudge (ISO 8601) |
| `session_id` | string | the lead's session |
| `agent_type` | string | the subagent's type |
| `agent_id` | string | the subagent |
| `model` | string or null | model of the subagent's latest request |
| `tokens` | number | the subagent's context size at its latest request (input + cache read + cache write) |
| `tier` | number | 1 first nudge, 2 the second and last (only when the repeat option is set) |
| `rung_class` | string | `sonnet-high+` or `opus` |
| `ceiling`, `repeat` | number | the two thresholds as set |

### `handoff-limit.jsonl`: one record per handoff notice, repeat, hard deny and end-of-run request (0.31.60)

Written by `hooks/subagent-context.mjs` (and, for `end-block` and `return`, `hooks/runaway-check.mjs`) for the worker handoff limits (README, "Worker handoff"). Subagents only; never the lead. No rows while `subagent_handoff_limits` is off.

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | string | UTC time (ISO 8601) |
| `session_id` | string | the lead's session |
| `agent_id`, `agent_type` | string | the subagent and its type |
| `model` | string or null | model of its latest request |
| `tokens` | number | its context size at that request (input + cache read + cache write) |
| `limit` | string | `soft`, `hard`, or `warn` (0.31.65: the once-only warn line, `subagent_context_warn_tokens`) |
| `limit_tokens` | number | that limit as set |
| `action` | string | `notice` (first soft notice), `warn` (0.31.65: keep-the-handoff-file-current line, below the handoff line; not counted as a notice), `repeat` (a later one, every +`subagent_context_notice_repeat_tokens`), `deny` (hard limit, with `tool`), `end-block` (the one end-of-run request to write the handoff), `end` (0.36.23: a worker stopped at the hard limit has ended; see `deliverable`), `return` (0.31.61: the worker ended with `DONE: partial, handoff at <path>` and the lead was told, once, to spawn a fresh worker; since 0.36.20 also when it closed with `STATUS: partial` and a `Handoff:` line naming a `.md` file it wrote itself, whatever the file's name, but only for a worker that was near a limit (a `warn`, `soft`, `hard` or `end-block` row of its own, or its context at the warn line); the exact words need no such sign, and this row itself never counts as one (README, "Worker handoff", "What counts as handed off"); `limit` is `soft`, `tokens` is null when the transcript had no reading) |
| `tool` | string | only on `deny`: the tool that was denied |
| `deliverable` | string | only on `end` (0.36.23, limit `hard`): one row when a worker that was stopped at the hard limit ends. `present` or `missing` says whether the one file its brief names exists at that moment, `unknown` when the brief names no single file. No path or brief text is stored |

**Planned handoffs in release-watch (0.36.20).** The post-release check reads each finished worker's transcript and this log. A partial worker that handed off as its ending is a planned handoff: it is left out of the partial share (neither partial nor in the count of workers) and shown as `planned` beside it. A worker that hit a soft, hard or end-block limit of its own (a row here, not the `return` row) and wrote a handoff file as its last work counts even when its closing message gives no path. A worker whose handoff write failed, that never wrote the file it declared, that did work after its closing report, or that stopped at the lead's own line with prose only stays partial. The rule is in the README ("What counts as handed off"); the measured effect is in the 0.36.20 changelog.

### `handoff-file.jsonl`: one record per report that declares a handoff file (0.36.21)

Written by `hooks/runaway-check.mjs` at SubagentStop, only when the worker's closing report declares a `.md` file (the exact `DONE: partial, handoff at <path>` words or a `Handoff:` label). One stat of that file, no scan. Release-watch reads it to count a handoff the transcript does not show being written (a write by inline Python or by a script). Fields: `at`, `session_id`, `agent_id`, `agent_type`, `path` (as the report gave it), `found` (the file exists), `changed` (its modified time is from the worker's start to 5 seconds after its end), `mtime`, `start`. For the plugin's own automatic record, `changed` also needs a modified time later than the file's creation time, because the plugin writes that file itself during the run. Only `changed: true` counts, and release-watch uses it only when at least one write-capable call of the worker that is not a plain look (a program, `cp`, a script) names the file; a Read, `cat` or `tail` does not, nor does a change by someone else. A missing row means the transcript alone decides.

### `long-runs.jsonl` (in `state/`, not `telemetry/`): one record per long-run crossing, plus one summary per ended long run

Written by `hooks/lib/long-run.mjs` when a subagent's tool-call count first reaches 150 and each further 100. It is a record, not a cap: nothing is stopped. Fields: `ts` (ISO), `sessionId`, `agentId`, `agentType` (string or null), `steps` (number), `startedAt` (ISO or null, the transcript's first timestamp), `durationMin` (number or null), `description` (first line of the brief, or null), `transcriptPath` (string or null). The lead session is told once per crossing from this log (the `Long run: ...` line, never shown to the worker).

When a worker that passed the first mark ends, one more row is appended with `kind` `summary`: `ts`, `sessionId`, `agentId`, `agentType`, `name` (string or null), `type` (the brief's `TYPE:`, or null), `rung` (number or null), `steps` (number), `minutes` (number or null), `toolCounts` (object, tool name to calls), `failedCommands` (number, Bash results flagged as errors), `briefChars` (number). `scripts/long-runs.mjs` and the scout's informational `long_runs` signal (last 24 hours) read both kinds and show the summary beside the crossing.

### `step-budget.jsonl` (no longer written)

The worker step limit was removed in 0.36.27. Nothing writes or reads this file now; rows from older versions can stay where they are.

### `mcp-failure.jsonl`: removed in 0.36.18

Nothing writes this file any more. The MCP failure hint it served was removed in 0.36.18 because it never spoke: of 178 rows from 2026-12-04 to 2026-12-13, none had `told` true (see [Removed features](../README.md#removed-features)). An existing file stays on disk, nothing reads it, and you can delete it.

### `bash-exit.jsonl`: Bash exit status

One row per Bash call, written by `hooks/bash-exit.mjs` (record only; nothing is printed or blocked).
Registered on `PostToolUse` (success: `exit` 0) and `PostToolUseFailure` (the `error` string begins
`Exit code N`), both `^Bash$`. Source: the Claude Code hooks documentation (PostToolUse fires only on
success; PostToolUseFailure carries `error` and `is_interrupt`); not confirmed by a live run, so a
PostToolUse payload with an error or a non-zero exit field is also read as a failure. Option
`bash_exit_telemetry`, off too when `spawn_telemetry` is off.

| field | type | meaning |
|---|---|---|
| `v`, `at` | number, ISO 8601 | schema version, when written |
| `session_id`, `agent_id`, `agent_type` | string, string \| null, string \| null | who ran it |
| `caller_is_subagent` | boolean | |
| `runner` | string \| null | known long-runner named by `hooks/lib/bash-tail.mjs` `analyze` |
| `cmd_key` | string | first 12 hex of sha1 of the normalised command (whitespace collapsed, leading `cd <path> &&`, trailing `2>&1` and `\| tail`/`\| head` dropped; a bash-tail rewrite is unwrapped first). No command text is stored. Count "same gate failed N times in a row" by grouping on `session_id` + `cmd_key` |
| `exit` | number \| null | exit code; null for an interrupt or an unparseable failure |
| `failed` | boolean | `exit` is non-zero, or the failure had no parseable code |
| `interrupted` | true \| absent | the call was aborted |

### `hook-timing.jsonl`: hook process timing

One row per hook process, appended by the process itself as it exits (the exit listener in
`hooks/lib/context.mjs`; no extra process, nothing printed, no effect on the hook's decision, output
or exit code, every failure silent). Option `hook_timing_telemetry` (default on). Fixture and canary
sessions are not recorded. Bounded: at 8 MB the rotated files shift up one place
(`hook-timing.1.jsonl` to `.2`, and so on up to `.5`; the oldest is dropped) and the live file becomes `.1`, so
5 x 8 MB of history survives a rotation, at most about 48 MB on disk. That is over 5 hours at the measured peak of 350
rows a minute (2026-12-10; the watch checks look back 4 hours). `scripts/hook-timing.mjs` and the release watch read all
of the files. Read with `node scripts/hook-timing.mjs`.

| field | type | meaning |
|---|---|---|
| `v`, `at` | number, ISO 8601 | schema version, when the process exited |
| `hook` | string | the hook script's name, without `.mjs` |
| `event` | string \| null | `hook_event_name` from the hook input; null for a hook that read no input |
| `tool` | string \| null | `tool_name` from the input; null for events that have none |
| `call` | string \| null | `tool_use_id` from the input; the key that groups the processes of one tool call (Pre and Post share it); null when the input has none |
| `session_id` | string | the session |
| `cpu_ms` | number | the process's own CPU time, user plus system, from `process.cpuUsage()`; Node's startup is in it |
| `wall_ms` | number | process start to exit (`performance.now()` since Node's time origin); the OS creating the process is not in it |
| `t0`, `t1` | number | start and exit as epoch milliseconds; the report reads them to tell parallel from sequential |
| `hook_version` | string \| null | the plugin version of the copy that wrote the row (its own `plugin.json`, read once per module instance: a dispatcher worker thread reads it once more), on every row including the dispatcher's. Split a window by release with it instead of by install time. Rows written before 0.36.10 have no key at all |

The row is written after both clocks are read, so the write is not in the figures.

Since 0.36.4 most hooks run inside a dispatcher process ([ADR 0013](../../../docs/adr/0013-hook-dispatcher.md)), and a handler that ran there carries five more fields. A handler row's `cpu_ms` is its worker thread's CPU, not the process's.

| field | type | meaning |
|---|---|---|
| `via` | string \| absent | `dispatch` when the dispatcher ran the handler or wrote the row; absent for a standalone hook process |
| `handler` | string | the handler's id in `hooks/handlers.json`; on a handler row only |
| `out` | boolean | the handler printed something; `false` is a no-op run, the input for cutting handlers that never say anything |
| `outcome` | string | `ok`, `timeout` (cut at its own timeout), `crash` (output over the cap, or the worker did not start), `exit:<n>` (a non-zero exit code), `aborted` (0.36.4: a row with `hook: "dispatch-aborted"`, written by a later dispatcher for a dispatcher that started and never printed a reply: killed by Claude Code's hook timeout, or ended by the V8 abort in ADR 0013; `t0` and `t1` are its start, `pid` its process id; since 0.36.16 a PreToolUse one of these also queues a cut-off notice, below), `queued` or `delivered` (0.36.16: rows with `hook: "cutoff-notice"`, below) |
| `chars` | number | characters the handler printed |

The dispatcher also writes one row per run with `hook: "dispatch"`. It has the common fields above, with `cpu_ms` and `wall_ms` for the whole process, plus `via`, `group` (which of an event's dispatchers ran), `handlers` (started), `emitters` (printed something), `chars` (printed after merging), `over` (the merged text passed the 10,000-character cap), `spilled` (set only when a merged context went over the cap: the characters saved to a file under `state/dispatch-spill/` and named in a pointer line at the end of the inline text), `spill_failed` (the characters that did not fit and could not be saved, when the file could not be written), `conflict` (handlers that both changed the tool input), `mode` (`threads` or `processes`, from `hook_dispatch_mode`), `exit`, and `deadline`, `skipped` and `forced` when set (`forced`: a handler's worker thread was still alive 150 ms after the reply was printed, stuck in a native call, so the dispatcher ended itself by force with exit code 1; the reply was already out). A handler the dispatcher ended itself (timeout, crash) gets its row from the dispatcher, with `cpu_ms` 0.

**Cut-off notice rows (0.36.16).** When a later dispatcher finds a PreToolUse dispatcher that was killed before it replied, the tool call ran without those checks. The sweep queues one notice for that session (and agent) in `state/runaway-queue/<sid>[.agent-<id>].cutoff.jsonl` and writes a row with `hook: "cutoff-notice"`, `handler: "cutoff-notice"`, `outcome: "queued"`, `event` and `tool` of the cut call, `chars` the notice length and `wall_ms` 0. The next PostToolUse of that session or agent delivers it (`hooks/advisory-b.mjs`) and writes a second row, `outcome: "delivered"`. The notice names the hook, the tool and a redacted 60-character head of the command, and says it was stopped after N seconds by a stall or an abort. A `queued` with no `delivered` is a session that made no further tool call. Counting `outcome: "aborted"` rows still counts every killed or aborted dispatcher; the cut-off rows count the notices.

### `slow-hook.jsonl` and `hook-slow-daily.json`: slow hook runs (0.36.21)

When the dispatcher takes over 2 seconds, or ends a handler at its time-out, the time was spent waiting, not computing. Two causes fit: waiting on file access (disk, antivirus), or waiting for the processor or for memory. `slow-hook.jsonl` keeps what is needed to tell them apart, for slow runs only. A fast run writes nothing, starts no process, and costs a few microseconds (one 50 ms timer, cleared at the end; timed in-process, 0.002 ms a run). The dispatcher's reply and exit code are the same with or without it, and every failure of the record is silent. `AC_SLOW_HOOK_RECORD=0` switches it off. Bounded: at 256 KiB the file moves to `slow-hook.1.jsonl` (about 1,000 records each).

| `kind` | when it is written | fields beyond the common ones |
|---|---|---|
| `probe` | the run reaches 2 s and is still going (from a timer in the main thread; handlers run in worker threads or child processes) | `timer_late_ms` (the worst lateness of a 50 ms timer so far), `file_ms` (one read of a small file, timed), `cpu_ms`, `free_mb`, `total_mb`, `load1` (not on Windows), `running` (handlers still going), `slowest` (the slowest finished handler) |
| `cutoff` | 500 ms before the hook's own time-out, if handlers are still running | `limit_s`, `running`: the handlers Claude Code is about to kill. Its kill leaves no code behind, so this is the only record of what was cut off |
| `end` | after the reply, for a run over 2 s or with a handler ended at its time-out | `slowest` (`handler`, `ms`), `cutoff` (handlers ended at their time-out), `deadline` and `forced` when set |

Every record has `at`, `kind`, `id` (one per dispatcher run: the three kinds of one run share it), `version`, `event`, `group`, `session_id` and `wall_ms` (since the process started). An example probe:

```json
{"at":"2026-12-14T10:00:02.015Z","kind":"probe","id":"4120-1765706400000","version":"0.36.21","event":"PreToolUse","group":null,"session_id":"…","wall_ms":2003.2,"timer_late_ms":4.1,"file_ms":412.6,"cpu_ms":310.5,"free_mb":9120,"total_mb":65400,"running":["pretooluse.bash-tail"],"slowest":{"handler":"pretooluse.spawn-guard","ms":380.2}}
```

How the two causes are told apart. The timer and the read are both in the main thread, which is free while handlers run elsewhere. A slow read (`file_ms` 50 or more) with a timely timer (`timer_late_ms` under 100) is waiting on files. A late timer with a quick read is waiting for the processor or memory. Both slow, neither slow, or a run with no probe (the main thread was blocked, so only the `end` record exists) is unclear. `node scripts/hook-timing.mjs` prints one line with the three counts for its window.

`hook-slow-daily.json` keeps one row per day, plugin version and handler, so versions can be compared after `hook-timing.jsonl` (about 5 hours) has rolled over: `[day, version, handler, runs, runs over 2 s, time-outs, slowest ms]`, 60 days, a few hundred kilobytes at most. The dispatcher's own rows count under the handler name `(dispatch)`, and a dispatcher found aborted counts as a time-out there. It is built from the rotated timing files, each counted once (told apart by its first line, so a file moving from `.1` to `.2` is not counted again), about an hour after its rows were written. The live file is not counted.

Who builds it. Never a hook: counting one full timing file takes about 50 ms, so a hook only checks, at rotation, that the file it is about to overwrite is already counted, and when it is not, renames it to `hook-timing.parked.<n>.jsonl` (at most 3 at a time) so no row is lost. The release watch tick (every 10 minutes) and `node scripts/hook-timing.mjs` do the counting, take a lock (`hook-slow-daily.lock`, taken over after 30 s) so two processes never write at once, replace the summary as a whole, and remove the parked files they counted. No new scheduled job. Without either running, up to 3 parked files wait and a fourth rotation drops the oldest, as before.

### `memory-search.jsonl`: one record per memory search

Appended by `scripts/memory-search.mjs` after each search. A write failure is silent and never changes the output or exit code. Read with `node scripts/memory-search.mjs stats [--since 7d]`.

| field | type | meaning |
|---|---|---|
| `v`, `ts` | number, ISO 8601 | schema version, when the search ran |
| `source` | string | `cli`, or the name in `AGENT_COMPANION_MEMORY_SEARCH_SOURCE` |
| `scope` | string | `user`, `repo` or `all` |
| `query` | string | the query, first 200 characters |
| `hits`, `returned_hits` | number | hits found; hits printed after the token cap |
| `returned_chars`, `returned_tokens` | number | size of what was printed; tokens estimated at 2.4 characters each |
| `truncated` | boolean | the cap dropped at least one hit |
| `baseline_chars` | number | total size of the files the printed hits came from: what reading them in full would cost (an upper bound, not a saving) |
| `files` | string[] | those files (at most 20), for the follow-up read check |
| `duration_ms` | number | wall time of the search |
| `session_id` | string \| absent | `CLAUDE_CODE_SESSION_ID` from the Bash tool environment, when set |

### `code-graph.jsonl`: retired (0.36.21)

The opt-in code graph was removed in 0.36.21 and nothing writes this file any more. An existing `telemetry/code-graph.jsonl` stays where it is for ledger history.

### `code-index.jsonl`: the code index and the code store (0.36.0)

The hooks write rows only while their option is on (`code_store`, `code_index`, and `code_index_read_narrow` for the Read rows). `scripts/code-index.mjs` writes a row for every run, whatever the options say. Rows come from the hooks and from the CLI. A write failure is silent and never changes behaviour. The feature ledger reads it (see [CODE-INDEX.md](CODE-INDEX.md)). The code graph's own file is retired: see [`code-graph.jsonl`: retired](#code-graphjsonl-retired-03621).

Every row carries `ts` (ISO 8601), `session` and `session_id` (the same value), `agent` (hook rows: `""` for the lead, else the subagent id; the CLI rows listed under [who asked and where the answer came from](#who-asked-and-where-the-answer-came-from) carry `agent` too: the worker's id, or `null`; other CLI rows carry none), `feature` (`code_index`, or `code_search_trial` for the [search trial rows](#code-search-trial-rows)) and `action`. Paths and branch names are never written in clear where a hash does the job: `hashId` is the first 16 hex characters of a SHA-256.

| `action` | other fields | meaning |
|---|---|---|
| `line` | `where` (`session-start` or `spawn`), `chars` | the plugin added its one line to the context: the session-start line from `hooks/code-store.mjs`, or the spawn line in a subagent brief. `chars` is its size. |
| `rewrite` | `tool` (`Bash`, `Read`, `Grep`), `kind` (`grep-compat`, `read-narrow`, `grep-context`), `outcome`, `ms`; also `candidates` (files the index offered), `fresh` (Bash rewrites), `path` (`read-narrow`, a `hashId` of the file) | a hook looked at a tool call. `outcome` is `rewritten`, or `pass:<reason>` when the call ran as written. The reasons are listed below. A rewrite that passes the hook can still fall back at run time: that is a `fallback-exec` row. |
| `query` | `kind` (`def`, `refs`, `text`, `file`, `transcript`, `memory`, `any`, or `grep`), `scope`, `hits`, `ambiguous`, `empty`, `has_more`, `out_chars`, `budget`, `ms`, `source` (`cli` or `rewrite`); since 0.36.21 an answer that came from the names in a several-word search also has `name_fallback` (`answered` when the names found something, `empty` when they did not) and `names` (how many names were searched; `code-index.mjs stats` counts both); and, since 0.36.20, `agent`, `folder`, `from`, `kick`, `wait_ms`, `wait_why` (below; a transcript search carries `agent` only) | one answer from `code-index.mjs search` or from a rewritten grep. |
| `outline` | `outcome`, `out_chars`, `ms`; `agent`, `folder`, `from`, `kick`, `wait_ms`, `wait_why` (below) | one answer from `code-index.mjs outline` (0.36.20). Its own action, so the query counts of the ledger do not change. |
| `fallback-exec` | `reason`; `agent`, `folder`, `from` (always `none`), `kick` (below) | a rewritten grep could not be answered and ran the original command. `reason` is listed below the table. |
| `shadow` | `result` (`match` or `mismatch`), `missing` | the check of one rewrite in 20: the real grep ran in the background and its lines were compared with the index answer, order-insensitively. `missing` is the number of real-grep lines the index answer lacked. |
| `index` | `kind` (`build`, `catchup`, `view`, `gc`, `ingest`), `files`, `bytes`, `ms`, `outcome` | one upkeep run. `outcome` is `ok`, `partial`, `errors`, `kicked` (a background build was started) or a reason it did not run (for example a held lock). |
| `sweep` | `views_dropped`; `views`, `changes` (views the sweep handled itself; a view deferred to the worker counts in neither), `full_passes` (whole-view passes handed to the background worker), `deferred` (views deferred to that worker), `landed_replayed` (queued `--landed` requests replayed; only when above 0), `busy` (1 when the index write lock was busy and some writes were left for the next sweep; only then) (a normal sweep); `landed` (a `hashId` of the branch, for `sweep --landed`), `busy` (1 when the lock was busy and the request was queued for the next sweep) | the sweep dropped views of branches that landed or were removed. |
| `anchor` | `memory` (a `hashId`), `old`, `new` | a memory anchor was added or its state changed (`fresh`, `changed`, `stale`, `moved`, `missing`, `path-only`). |

Lesson recall was removed in 0.36.27. Its old `recall` rows are ignored.

#### Code search trial rows

Written while `code_search_trial` and `code_index` are on: one row per search for plain code names, with `feature: "code_search_trial"` and `action: "search"`. What counts as a search: [CODE-INDEX.md](CODE-INDEX.md#search-trial). The rows stay on this machine. Failed PowerShell searches are not logged.

| Fields | Meaning |
|---|---|
| `ts`, `session_id`, `agent_id`, `agent_type` | join to the transcript; `agent_id` is empty for the lead |
| `arm`, `arm_key`, `trial_version`, `plugin_version` | the half (`served` or `control`) and the rules it was chosen under |
| `search_id`, `tool_use_id`, `repeat_of_search_id` | the search, and the earlier call it repeats |
| `event` | `post`, or `failed` (a Bash call that exited non-zero) |
| `tool`, `form`, `list`, `query`, `names` | what was searched; `query` is capped at 300 characters |
| `names_matched` | the names the index knows; one is enough for an answer, and the added text lists only these |
| `exact_definition` | `true` when a searched name equals (ignoring case) the name of a definition in a place of an unchanged file that the answer holds or would hold, `false` when the lookup ran and none did, `null` when no lookup ran or it did not finish |
| `eligible`, `in_comparison` | whether the row counts |
| `index_state`, `index_hits`, `index_paths`, `index_paths_total` | what the index found; up to 20 repo-relative paths |
| `grep_paths`, `grep_paths_total` | what the search itself found, up to 20 paths |
| `would_serve`, `would_reason`, `served` | `served` is true only in the served half when there was an answer |
| `added_chars`, `added_ms`, `lookup_ms` | size of the added text; time for the whole hook and for the lookup |

`would_reason` is `none`, `stale`, `dirty`, `stale_file` (every place found is in a file changed since it was indexed), `no_view`, `no_index`, `no_match`, `error`, `timeout` or `failed_call_no_delivery`. Some rows are logged only, with `eligible: false`, `in_comparison: false`, no `arm` and no lookup: `filters_command_output` (a grep that only filters a command's output), `form:git-grep`, `form:findstr`, `form:select-string`, `count_only` and `files_without_match`.

#### Who asked and where the answer came from

Since 0.36.20 a `query`, `outline` or `fallback-exec` row from the CLI says which worker asked, in which folder, and whether the answer came from that folder's own index or from the main checkout's copy. The goal is to count later how often a worker got an answer from the wrong copy.

| Field | Values |
|---|---|
| `agent` | the worker's id, or `null` |
| `folder` | a hash of the checkout the command ran in (see below) |
| `from` | `own` (the folder's own view), `main-copy` (the answer said it came from the main checkout's copy), `none` (nothing answered) |
| `kick` | what asking for the folder's own view came to: `started`, or the reason nothing started (for example `pending`: a job is already running, `paused`: asked within the last 3 minutes, `has-view`, `not-indexed`, `excluded`, `throwaway`, `off`); `null` when it was not asked |
| `wait_ms` | how long the command waited for a new view, 0 when it did not wait |
| `wait_why` | present only when it waited: `view` (the view came), `limit` (the wait ran out), `job-ended` (the job ended without a view: it failed, was killed, or stopped on a busy lock or its time limit), `no-view-expected:<state>`, `error` |

A field that does not apply to a row is left out (a rewritten grep has no wait, for example).

- **How the agent id gets there.** A command's environment carries the session id only, the same for every worker of a session, so the command cannot read its worker's id. The Bash hook (`bash-tail.mjs`) sees the id in its payload and adds `--agent-id <id>` after `search` or `outline` in an unquoted `node <path>/code-index.mjs` call that stands at the start of a command or after `&&`, `;` or a pipe; a rewritten grep gets it after `--orig`. It is string work only, with no file or process access, and the command does the same as before. The CLI checks the id again (letters, digits, `_` and `-`, up to 64 characters).
- **When it is `null`.** The lead's own calls (the payload has no agent id); `code_index` off, or a permission mode the Bash hook does not act in (`bash_tail_permission_modes`); a call another rewrite already owns (the resource gate's queue wrap comes first and the tag is skipped); a call written so the hook cannot read it (a shell function around it, a loop variable after `search`, the command held in a variable, a quoted mention, a heredoc). Never guessed. In four days of real worker transcripts about 95 percent of the real calls had a form the hook tags.
- **From the folder hash back to a folder.** `folder` is the first 16 hex characters of the SHA-256 of the checkout path (forward slashes, no trailing slash, lower case on Windows). It cannot be reversed; hash the candidates and compare. For each line of `git worktree list`: `node -e "import('<plugin>/scripts/lib/code-index/repos.mjs').then(m=>console.log(m.hashId(process.argv[1])))" <folder>`. A worktree that has been removed cannot be matched that way.

Example `query` row, a worker's first search in a new worktree that waited 1.2 seconds and was answered from the main checkout's copy: `{"action":"query","agent":"wk-2","folder":"<16 hex>","from":"main-copy","kick":"pending","wait_ms":1204,"wait_why":"limit","kind":"text","scope":"here","hits":1,...,"ms":1290,"source":"cli"}`.

`pass:` reasons on `rewrite` rows, as the code writes them. `kind: "grep-context"` (`subagent-context.mjs`): `no-definition`, and `trial` (the [search trial](#code-search-trial-rows) counts this search, so no note is added). `kind: "grep-compat"` (`bash-tail.mjs`): `findstr` and `git-<subcommand>` (`git-grep`), `parse` (the command is not a simple grep or rg line the index can answer), `pattern` (the pattern is not a whole word or fixed string), `logs-config` (an operand is a log, config or lock file, or a `logs` or `.env` folder), `no-repo` (no git root, or the repo is not listed in `code_index_projects`), `no-index`, `not-indexed`, `stale` (the repo's HEAD moved since the last sync), `dirty` (files edited since the last sync), `shadow-disabled` (two shadow mismatches in 24 hours switched rewrites off for that repo). `kind: "read-narrow"` (`read-cap.mjs`): `no-index`, `not-indexed`, `symbol-not-in-file` (the symbol searched for is not defined in the file being read).

Two further pass reasons are decided when the rewritten command runs, so they appear as the `reason` of a `fallback-exec` row, not as a `rewrite` outcome: `pass:unindexed-in-scope` (a file in the grep's scope is not in the index) and `pass:tokenizer-old` (the store was built by an older tokenizer). The other `fallback-exec` reasons are `no index`, `not in an indexed view`, `index partial` (the view's build or catch-up is unfinished), `not handled: <why>` and `error: <message>`.

`shadow` rows run only where a bash can be found. On Windows that is Git Bash at its default install path; without it no shadow row is written, and rewrites go unchecked.

`stats [--since 7d]` of `code-index.mjs` prints counts per action, query latency p50 and p95, and the fallback reasons. The ledger turns the same rows into guard rates: fallback, widen, shadow mismatches and the pass-through reasons.

### `bash-tail.jsonl`: the Bash output tail

Three kinds of row, told apart by `event`. Read with `node scripts/bash-tail-report.mjs`.
`wrapped` and `skipped` are written by the PreToolUse hook (`hooks/bash-tail.mjs`);
`result` is written by the rewritten command itself, in the shell, when the
command finishes (so it is absent for a run that is still going, was killed, or
ran in a fixture session, whose results are kept out of this file).

| field | type | on | meaning |
|---|---|---|---|
| `v` | number | all | schema version |
| `at` | ISO 8601 string | all | when it was written |
| `event` | `wrapped` \| `skipped` \| `result` | all | |
| `id` | string | `wrapped`, `result` | the run's id; the output file is `<id>.log`. Joins a `wrapped` row to its `result` |
| `session_id`, `agent_type`, `caller_is_subagent` | string, string \| absent, boolean | `wrapped`, `skipped` | who ran it |
| `runner` | string | `wrapped`, `skipped` | the known runner that matched, e.g. `npm test`, `cargo build` |
| `command_chars` | number | `wrapped` | length of the original command (the command text is never logged) |
| `reason` | string | `skipped` | why a known runner was left alone: comma-separated blockers (`pipe`, `redirect`, `background`, `subshell`, `substitution`, `unterminated`, `output-flag`, `compound`, `shell-word:<word>`, `never-ends:<what>` for a dev server, watcher or interactive command anywhere in the chain, `other-command:<name>` for a chain segment that is not a known runner) or `permission_mode:<mode>` or `permission-rule:deny` / `permission-rule:ask` (a settings rule could match the original or a helper the wrapper adds) |
| `step`, `wrapped_chars` | string, number | `skipped` with reason `size-cap` | where the cap applied and how long the command was. `step: 'final'` (0.36.11) is the check on the final command after every rewrite has run (the command is sent as the caller wrote it); `diff-cap` is the diff cap's own check; a row with no `step` is the output tail's check. `wrapped_chars` is the length that went over `max_wrapped_command_chars` |
| `rc` | number | `result` | the command's exit status |
| `lines`, `bytes` | number | `result` | what the command wrote (stdout and stderr merged) |
| `shown_chars` | number | `result` | characters returned to context: the whole output for a short run, header plus tail otherwise |
| `truncated` | 0 \| 1 | `result` | 1 when the tail form was returned |

The effect for a review: `sum(bytes) - sum(shown_chars)` is what stayed out of
context, per wrapped run. Characters, not tokens; convert with a measured ratio.

### `resource-gate.jsonl`: the resource gate

Written by `hooks/bash-tail.mjs` (the gate is its first step) when a heavy Bash command is refused, hinted or rewritten for the machine-wide resource queue (`resource_gate`, default `deny`). Nothing is written for a command that is not heavy. The command text is not stored. Spec: [resource-queue.md](resource-queue.md).

| field | type | meaning |
|---|---|---|
| `at` | ISO 8601 string | when it was written |
| `session_id` | string | the session |
| `agent_type` | string \| null | the caller's agent type |
| `caller_is_subagent` | boolean | whether a subagent made the call |
| `event` | string | `denied`, `hinted` or `rewritten`; or `worktree-remove-denied` / `worktree-remove-rewritten` (the junction-safe `git worktree remove` step, option `worktree_remove_safe`, same file); or `wait-cap-rewritten` (a background wait loop got a deadline, option `wait_loop_cap_minutes`; rows carry `tool`, `command_chars`, `count` = loops capped, `cap_minutes`); or `busy-loop-denied` / `busy-loop-warned` (a loop that waits and re-checks was refused, or noted under `poll_guard_busy_loop: warn`; rows carry `tool`, `command_chars`, `count` = loops found, `kind`). Since 0.36.6 `busy-loop-rewritten` rows are no longer written: the pause rewrite is gone, and the older rows in the file stay as they were |
| `mode` | string | the gate mode in force when it fired (`deny`, `rewrite` or `hint`); absent on `worktree-remove-*` rows |
| `classes` | string[] | the rules-file classes the command matched (`e2e`, `vitest-full`, `lint` ...); absent on `worktree-remove-*` rows |
| `tool` | string | `Bash` or `PowerShell`; `rewritten` and `worktree-remove-*` rows |
| `command_chars` | number | length of the command |
| `count` | number | `worktree-remove-rewritten` rows only: how many `git worktree remove` calls were rewritten |
| `kind` | string | `busy-loop-*` rows only: `loop-<what>` with what the loop waited on: `output`, `ci`, `process`, `file`, `agent` or `generic`; `loop-follow` (0.36.11) for a `tail -f`, `Get-Content -Wait` or `docker logs -f` that nothing ends; `loop-timer` (0.36.13) for `sleep infinity`, a background whole-command `sleep N` and a follow of `/dev/null` or `nul` without `--pid` |
| `run_in_background` | boolean | `rewritten` rows only |

The queue itself keeps its own log of cleared leases, `clears.jsonl`, in the ledger directory (machine-wide, outside this folder; see resource-queue.md, "The clears log").

### `git-brief.jsonl`: the git brief (trial)

One row per hook injection and one per script run (`hooks/git-brief.mjs`, `scripts/git-brief.mjs`). Written through the same `appendLog` as every other stream, so fixture and canary sessions land in `fixtures.jsonl`. With `git_brief` off the hook writes nothing; a script run still logs.

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when it was written |
| `session_id` | string | the session (the hook's payload; for a script run, `CLAUDE_SESSION_ID` when the shell has it, else `""`) |
| `agent_type` | string \| absent | the subagent's type; absent for the main session and for script runs |
| `event` | `inject-session` \| `inject-subagent` \| `run` \| `landed` | a SessionStart injection, a SubagentStart injection, a script run with no subcommand, a `landed` run |
| `chars` | number | characters injected (the whole additionalContext text) or returned (stdout, newline included); 0 when there was nothing to say (not a repository, an error) |
| `fetched` | boolean | whether this run attempted a fetch (false when one ran inside the 5-minute window, when none is possible, or with `--no-fetch`); since 0.31.61 the hook never fetches (`fetched` false on injection rows), the script run and `landed` still do |
| `cache` | `miss` \| `hit` \| `none` | 0.31.61, injection rows: the per-worktree cache of the stable fields (20 s, keyed on HEAD, ref tip, index mtime, origin ref; `uncommitted` and `unpushed` are recomputed on every hit with one `git status`) answered (`hit`), was rebuilt (`miss`), or there was no repository (`none`) |
| `duration_ms` | number | wall time of the git work |
| `start_ms` | number \| absent | injection rows only: process start to the hook's first line (node start-up and imports), the part of the start-up cost `duration_ms` leaves out |
| `outcome` | string | `ok`, `not-repo`, `no-default-branch` (landed only), `no-target` (landed only), `partial` (0.31.61: the 1.5 s hook deadline hit and the line carries `?` fields), `git-error`, `timeout` (the run's deadline or a git step's timeout hit), `error`. Separates "nothing to say" (`chars` 0, `not-repo`) from "could not say" |
| `fetch_outcome` | string | `ok`, `fail`, `timeout`, `fresh-skip` (a fetch inside the 5-minute window, injection only), `no-remote`, `skipped` (`--no-fetch`, or no fetch was asked for) |
| `fetch_age_ms` | number \| null | how old the previous fetch stamp was before this run; null when there was none |
| `steps_ms` | object | wall time per git subcommand (`fetch`, `rev-list`, ...), summed when one ran twice |
| `answer` | `YES` \| `NOT` \| `UNKNOWN` \| absent | `landed` rows only: the verdict printed |
| `target_hash` | string \| absent | `landed` rows only: first 8 hex characters of the SHA-256 of the target argument (the argument itself is never logged) |
| `stamp_age_ms` | number \| null \| absent | `landed` rows only: the age of the last successful fetch as of the answer; 0 right after a fetch that succeeded, null when none did |
| `rechecked_after_NOT` | boolean \| absent | `landed` rows only: the answer was NOT and a fresh fetch had just succeeded, so the NOT is not a stale one |

The review: `sum(chars)` over `inject-*` rows is the context added per session and subagent; a drop in Bash `git status` / `git fetch` / `git rev-list` calls per agent (counted from transcripts) with the switch on, against off, is what it bought. `fetched` and `fetch_outcome` over `inject-*` rows show how often the 5-minute window absorbed the fetch and how often a fetch failed or timed out, and `duration_ms` plus `start_ms` the start-up cost. A `landed` run always fetches, so `answer` over `landed` rows with `rechecked_after_NOT` true is the rate of a NOT that survived a fresh fetch; with `fetch_outcome` not `ok` the line carries a staleness note.

### `read-dedupe.jsonl`: the Read dedupe

Written by the hook (`hooks/read-dedupe.mjs`): a row per denial, per denied
request that was repeated and ran, per repeat-eligible read that was allowed
(the denominator of the denial rate), and per lock that could not be taken. A
first read, and a read of a changed file, writes nothing. The path is never
logged, only a hash. State is one file per (session, agent), so agents never
contend for a lock.

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when it was written |
| `session_id` | string | the session |
| `agent_id` | string | the agent's id, `main` for the lead thread |
| `agent_type` | string \| absent | the subagent's type, when the payload names one |
| `tool_use_id` | string \| absent | the tool call's id, to join with a transcript |
| `hook_event` | `pre` \| `post` \| `invalidate` \| `reset` | which registration wrote the row; a `lock-timeout` can come from any of them |
| `path_hash` | string | first 12 hex characters of the SHA-256 of the normalised absolute path; one file keeps one hash across rows; empty for a `reset` |
| `range` | string | the lines the request covered, `first-last`, clamped to the file's length |
| `est_chars_avoided` | number | `deny`: estimated characters the denied read would have returned (lines x (average line length + 7)); every other outcome: 0 |
| `est_chars` | number \| absent | the same estimate, kept on `allow` and `retry-ran` rows too: what that read cost, or would have cost had it been denied |
| `outcome` | `deny` \| `retry-ran` \| `allow` \| `lock-timeout` | `deny`: the read was refused. `retry-ran`: the same request came again after a denial and ran. `allow`: a repeat-eligible read ran (see `allow_reason`). `lock-timeout`: the state lock was not taken within its wait, the hook failed open (for a `post`, a read went unrecorded) |
| `deny_chars` | number \| absent | `deny` only: characters of the denial text the model received, outline included (the cost side of `est_chars_avoided`) |
| `age_ms` | number \| absent | `deny`, `allow` (repeat-eligible) and `retry-ran`: the time since the file's original read was recorded |
| `deny_at` | ISO 8601 string \| absent | `retry-ran` only: when the denial that was retried happened |
| `allow_reason` | string \| absent | `allow` only: `aged` (the record outlived the age cap), `uncovered` (the lines were not all in earlier reads), `small` (under the size threshold). Rows written before 0.31.48 may also carry `builtin-last` (the exact repeat of the last read, then left to Claude Code's own stub, removed in 2.1.317) |
| `read_index` | number \| absent | how many Reads this agent had made in the session, counting this one: how deep into its session the event fell (the PreToolUse count, so absent on `post`, `invalidate` and `reset` rows) |
| `lock_wait_ms` | number | time spent waiting for the state lock |
| `duration_ms` | number | wall time of the hook, process start to the row |
| `transcript_bytes` | number \| absent | the size of the agent's transcript file at that moment: how deep into the session the read fell |
| `source` | `shell` \| absent | `shell`: the row came from `hooks/bash-read.mjs` (a `sed -n`, `cat`, `head`, `tail`, `Get-Content` or `awk` read) rather than from a Read; it shares the Read's per-agent ledger |
| `reason` | `covered` \| `cap` \| absent | `deny` rows of the shell hook: which rule refused (`covered`: already in context; `cap`: over `read_cap_lines`). Rows written before 0.36.22 may also say `budget` (a retired per-file budget); they count for nothing |

The `outline` outcome marks a whole-file read of a file over 400 lines that ran and carried its outline; ranged reads never get one. An outline sent with a denial is counted in that row's `deny_chars`. Rows written before 0.36.22 may also hold a `nudge` outcome or a `lines_read` field from the retired budget; nothing reads them.

The effect for a review: `sum(est_chars_avoided) - sum(deny_chars)` is what stayed
out of context, a ceiling, because a `retry-ran` row means the agent did not have
the content after all. `retry-ran` / `deny` is the false-denial rate to watch;
`deny` / (`deny` + `allow`) is how much of the repeat-eligible reads the rule
caught, and `allow_reason` says where the rest slipped through. Any `lock-timeout`
row is a miss to count: with per-agent state files it should be rare. The toggle
is `read_dedupe`.

### `struggle.jsonl`: the struggle detector

Written by `hooks/struggle-detector.mjs` through the shared log writer: one row per operator prompt that was scored (a task notification, a pasted block and a message from another session are not scored and write nothing). Scores only; no prompt text is stored here or in the detector state (`state/struggle/<hash of session>.json` keeps scores, fire positions and hashed sentence stems).

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `ts` | ISO 8601 string | when it was written |
| `session_id` | string | the session |
| `n` | number | how many operator prompts the detector has counted in the session, counting this one |
| `score` | number | this prompt's score (strong +2, weak +1, repeat +2, correction after a lead question +1) |
| `flagged` | number | how many of the last 6 counted prompts scored 2 or more |
| `fired` | boolean | whether the detector spoke (false for an unattended run, which is scored and logged only) |
| `effort` | string \| null | the lead's effort when it fired, else null |

The toggle is `struggle_detector`.

### `pr-wait.jsonl`: the PR and CI wait script

Two rows per run of `scripts/pr-wait.mjs`, both written by the script itself: a `start` row as the wait begins and an `end` row when it exits. A `start` with no matching `end` is a run killed outright (a foreground call cut at the harness's two-minute limit, for one): that is the signal that the hint's `run_in_background` advice was not followed. A usage error exits before the wait begins and writes only an `end` row. Written whether or not the `pr_wait` hint option is on: that option only hides the discoverability line. A fixture session's row goes to `fixtures.jsonl`, as for every stream.

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when the row was written |
| `event` | `start` \| `end` | which row |
| `session_id` | string \| absent | the session, from `CLAUDE_SESSION_ID` or `CLAUDE_CODE_SESSION_ID` when the harness exports one |
| `mode` | `pr` \| `run` \| `commit` | `--run` selects `run`; a commit sha, `--sha`, or a branch with no open PR selects `commit` (all workflow runs of the commit) |
| `target_hash` | string \| absent | first 8 hex characters of the SHA-256 of the PR or branch argument; absent on a usage error. The argument itself is never logged |
| `repo_hash` | string \| absent | the same hash of the repository (`owner/name`), once known |
| `timeout_ms` | number | `start` only: the wait's overall timeout |
| `polls` | number | `end` only: gh calls made while waiting, a retried failure counting. A PR poll is three calls (`pr view`, check runs, commit status), a `--run` poll one |
| `cycles` | number | `end` only: rounds of polling. `polls` / `cycles` is the gh cost of one round |
| `settle_waits` | number | `end` only: rounds spent holding a green result until it was stable, under the settle rule (the same check set on two polls at least `PR_WAIT_SETTLE_MS` apart, default 20000) |
| `duration_ms` | number | `end` only: wall time from start to exit |
| `outcome` | string | `end` only: `passed`, `failed`, `merged`, `closed`, `no-checks` (no check appeared within the grace period: nothing was observed, nothing failed), `timeout`, `rate-limited` (0.36.16: the GitHub API budget ran out and resets after the deadline), `gh-error`, `usage`, `interrupted`, `help` (`--help`) |
| `exit_code` | number | `end` only: 0 passed or merged (or no checks), 1 failed or closed, 2 timeout, 3 usage or gh error, 4 rate-limited, 130 interrupted |
| `rate_waits` | number | `end` only, 0.36.16: sleeps taken because the remaining API budget was under the floor of 300, or because a 403 or 429 arrived while it was above (a secondary limit: 60 s) |
| `attached` | boolean | `end` only, 0.36.16: this run waited on the answer of another `pr-wait` already watching the same target and did not poll itself. Only a final answer (exit 0 or 1) is shared; after a timeout, rate limit or gh error the attacher takes over under its own deadline |
| `head_sha` | string \| absent | `end` only: the head commit the verdict is bound to (a later push restarts the wait) |
| `error_class` | `permanent` \| `transient` \| absent | `end` only, on exit 3: `permanent` will not heal (no gh, not a repository, no such PR), `transient` is a retry budget used up |

The effect for a review: each `end` row stands for `polls` gh calls that never reached the model, and one tool call in place of the repeated `gh` and sleep calls an agent would otherwise have made. Compare transcript counts of those calls with the hint on and off. A `passed` PR row always has `settle_waits` of at least 1 (the first green round only starts the clock); a high count means the check set kept changing, which is the late-registering check the settle rule exists for. `start` rows with no `end` count the runs the harness cut off. Since 0.36.16, `rate_waits` above 0 and `outcome: rate-limited` count the waits the API budget shaped, and `attached` rows are polling that one owner did for several waiters. With the gh watch guard's `deny` rows in `worker-wait.jsonl`, these measure the avoided rate-limit exhaustion.

### `review-rounds.jsonl`: review spawns the round guard judged

Written by `hooks/lib/sg-review-rounds.mjs` (0.31.90, option `review_round_guard`). One row per review spawn the guard let through (`TYPE: code-review` or `ROLE: reviewer`; written when the spawn is actually allowed, so a review denied later by the premium cap leaves none, and the API route's `API: no` retry of a counted review writes no counted row (0.36.19: it writes one uncounted `api-retry` row, so a free decline is spent once the retry has run); a guard deny writes its `denied` row at once): `at`, `session_id`, `side` (`lead` or `subagent`), `caller_agent_id`, `change_key` (`branch:<name>` or `pr:<n>`: from a `REVIEW-OF:` line, a diff range's right-hand side, the branch next to the review wording, or the one branch or PR named; null when no confident change), `brief_hash` (0.36.19: the brief with its `API:` marker lines removed, hashed: the key that joins a review to the API runner's declined verdict), `scope_key` and `scope_paths` (0.36.19: the file list the brief named by a `FILES:` / `SCOPE:` / `PATHS:` line, an `ONLY these paths [under <folder>]:` line or a `git diff ... -- <paths>` pathspec; lower-case, forward slashes, folders with a trailing `/`, wildcards kept; absent when the brief names no readable list, which counts as the whole change; local only), `action` (`allowed`, `re-review-allowed`, `split-review-allowed`, `decline-retry-allowed`, `api-retry`, `warned`, `denied`; `split-review-allowed`: a repeat review whose file list shares no file with the list of any earlier review of the change, so the reviewers of one release can split the files; `decline-retry-allowed`: the one free retry of a review the API runner declined for size, nothing spent: same brief hash, this session's own row before the decline, and no row of that brief since), `reason` (for `warned` and `denied`: `second-subagent-review`, `fix-round-review`, `lead-second-review`), `re_review_reason` (the brief's `RE-REVIEW:` text) and `counted` (true for rows that count toward the one-review limit). A deny or warning also writes a `denials.jsonl` row, guard `review-round`.

Since 0.31.91 a guard deny also writes a `spawns.jsonl` row so the attempt is visible there: `at`, `session_id`, the running-copy stamp, `subagent_type`, `spawned_by_agent_type`, `caller_is_subagent`, `caller_agent_id`, `denied: true`, `denied_by: "review-round"` and `denied_reason` (the same `reason` as above). It has no `tool_use_id` (nothing ran) and no `change_key` (that is derived from the brief and `spawns.jsonl` is uploaded when telemetry is on; `review-rounds.jsonl` keeps it, local only). A denied row is not a spawn: the usage telemetry reader and the release event in usage events, the decision register, the model-mismatch scan, the scout, the spawn audit and the release-watch spawn metrics (spawn count, active hours, lead-hours) skip it. The release-watch hook-outage detector, the guard-coverage check and the guard-recording check still count it on purpose (they ask whether the hooks and the guard ran, and each denial matches a transcript Agent call), as do session churn (it has no task type) and the `tool_use_id` lookups.

### `question-dialog.jsonl`: a question dialog turned away

Written by `hooks/question-dialog.mjs` (0.31.51, option `question_dialog`) each time it refuses a main-session `AskUserQuestion` dialog, so the scout can count them later. One row per refusal; nothing for a dialog that was allowed. Its own stream, not `denials.jsonl`: a row there would count as a guard denial and hide a silent spawn guard from the zero-denials canary.

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when the dialog was turned away |
| `session_id` | string | the session |
| `rule` | string | which rule fired, the first that held in this order: `helpers` (this session has helpers running), `live-sessions` (another session was active on this machine in the last two hours), `peer-message` (this session has received a message from another session), or `end-turn` (`question_dialog: end-turn`) |
| `n` | number | what the rule counted: helpers running, other live sessions, distinct senders heard from; `0` for `end-turn` |
| `mode` | string | the option's value when it fired (`auto` or `end-turn`; any other value reads as `auto`) |
| `permission_mode` | string \| null | the payload's permission mode (`default`, `acceptEdits`, `auto`, `dontAsk`, `bypassPermissions`; never `plan`, which is always allowed) |

### `worker-wait.jsonl`: the worker one-wait rule

Written by `hooks/poll-guard.mjs` on a subagent's Bash or PowerShell call that looks like a wait loop (`gh pr checks`, `gh run watch`, a `sleep` of 5 s or more, a `while`/`until` loop that sleeps or polls). One row per match, not only the first; the command text is not stored. The lead's own calls write nothing. Toggles: `worker_wait_advisory` (all of it) and `worker_wait_guard` (`hint`, `deny-repeat` default, `off`); under `deny-repeat` a repeat by the same agent in the same session within `worker_wait_repeat_window_minutes` (default 15) of its previous match is refused and also written to `denials.jsonl` (guard `worker-wait`). Since 0.31.79 a repeat Bash wait is instead rewritten by `hooks/bash-tail.mjs` to run in the background (option `worker_wait_rewrite`, default true) when that hook will rewrite it; only a repeat it will not rewrite (PowerShell, a heavy or long-running command, a deny or ask rule) is refused.

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `ts` | ISO 8601 string | when it was written |
| `session_id` | string \| null | the session |
| `agent_id` | string | the worker |
| `agent_type` | string \| null | the worker's agent type |
| `tool` | string | `Bash` or `PowerShell` |
| `kind` | string | `loop`, `gh-check`, `sleep` or `gh-watch` (0.36.16: a row of the gh watch guard) |
| `first` | boolean | whether this was the worker's first match (the first hint) |
| `action` | string | `hint` (the notice was given), `deny` (the call was refused), `stand-down` (a repeat that `bash-tail.mjs` rewrote to run in the background; not a refusal, and not counted as one by release-watch) or `silent` (`worker_wait_guard: hint`, a repeat after the first hint), or `rewrite` (`kind: gh-watch` only: the call ran with `--interval 30` added or raised). Absent on rows written before 0.31.23 |
| `predicate_error` | string | optional; present when the shared stand-down predicate failed to load or threw, so the refusal was kept. The error text |

**`kind: gh-watch` rows (0.36.16, option `gh_watch_guard`, `deny` default or `off`)** come from the gh watch guard, for the lead and every subagent, not only workers: a `deny` row is a `gh run watch` or `gh pr checks --watch` refused because another call holds a fresh claim on the same repo and run or PR (or the command holds two watches of one target); a `rewrite` row is a watch that ran with the silent `--interval 30` floor. The release watch counts the denies apart from polling waste, under `ghwatch:`.

Count matches per week against the 1,145 worker poll requests that cost 2.6% of the weekly limit in one measured week.

### `api-task/runs.jsonl` (in `state/`, not `telemetry/`): the scheduled-task API fallback (0.31.81)

Written by `scripts/lib/api-task.mjs` (`api-task.mjs sweep` and `run`): one row per decision to run or refuse an opted-in scheduled task. Fields: `t` (ISO), `task` (string), `slot` (ISO of the scheduled slot, or null), `action` (`run` or `refuse`), `outcome` (the worker's status: `done`, `failed`, `stopped_budget`, `stopped_turns`, `refused_budget`, `refused_key`, `refused_workspace`, `refused_model`, `refused_auth`, `refused_target`; or `refused_needs` for a task that needs connectors, a browser or web tools, `refused_no-task-file`, `refused_cwd`), `target` (`primary` or the named target that ran it; null on a refusal), `model` (string or null), `usd` (number, four decimals), `reason` (string, at most 300 characters; worker notes such as a capped target are appended in brackets). A row identical to the task's previous row (apart from `t`) is not written again, so a task refused every sweep is logged once. `--dry-run` writes nothing. There is no `v` field.

Two sibling paths under `state/api-task/`: `claims/<task>@<slotMs>` (JSON `{t, pid}`, written before a run so a slot never runs twice; removed when the run was refused or failed having spent nothing) and `results/<task>@<slotMs>.txt` (the run's final text). The spend of a run is not written here: it is booked turn by turn in the api-credits ledger under category `workers`.

### `release-watch-checks.jsonl` (in `state/`, not `telemetry/`): flag outcomes (0.36.30)

The release watch's own log. Each flag episode has one outcome, taken from its latest verdict:

| `outcome` | meaning |
|---|---|
| `acted` | a lead judged the flag real. Only these count as acted on |
| `dismissed` | a lead judged it false |
| `answered` | the operator replied to it or cleared its hold and nobody judged it |
| `open` | no verdict yet, a reopened dismissal included |

The `verdict`, `dismiss` and `reopen` rows carry `outcome`. Older rows have none; `release-watch.mjs status` works it out from the verdict, so they count the same way. `status` prints how many flags were acted on, and `status --json` has `outcomes`: `{flags, acted, dismissed, answered, open, actedShare}`, where `actedShare` is `acted / flags` to three decimals, or null with no flags.

### `prompt-audits.json` (in `state/`, not `telemetry/`): audit run counts (0.36.30)

Written by `scout-ack.mjs prompt-audited <set>... [--found N] [--fixed N]`. Beside the last audit of each set (`sets`), `runs` keeps the newest 200 runs:

| field | type | meaning |
|---|---|---|
| `at` | ISO 8601 string | when the run was recorded |
| `sets` | array | the set ids recorded |
| `found` | number or null | problems found in the whole run; null when not given |
| `fixed` | number or null | problems fixed; null when not given |

A record written before 0.36.30 has no `runs`.

### Resource queue grant rows (`grants.jsonl` in the queue's ledger directory, 0.36.30)

The queue's grant rows gained two fields. The others are listed in [resource-queue.md](resource-queue.md#the-grants-log).

| field | type | meaning |
|---|---|---|
| `overlapRuns` | number or null | heavy runs already running at the grant |
| `freeRamMb` | number or null | free memory at the grant, MB |

Null means the value could not be read. Rows written before 0.36.30 have neither field.

### `scope-tripwire.jsonl`: the new-file tripwire

Written by `hooks/scope-tripwire.mjs` when a helper's Write of a new file the brief does not name reaches a threshold: a row for the note and for each deny. Nothing for files under the threshold, for the lead, or for a brief the tripwire does not judge. Toggles: `scope_tripwire`, `scope_tripwire_lookup_deny`, `scope_tripwire_writer_note`, `scope_tripwire_writer_deny`, `scope_tripwire_mode`.

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when it was written |
| `session_id` | string \| null | the lead's session |
| `action` | string | `note` or `deny` |
| `mode` | string | `warn`, only on a note that `scope_tripwire_mode` `warn` sent in place of a deny |
| `kind` | string | `lookup` or `writer` (from the brief's `TYPE:`, else `ROLE:`) |
| `count` | number | unrequested new files this helper has now tried to create |
| `file` | string | the path, normalised and lowercased |
| `agent_id`, `agent_type` | string | the helper |

### `standing-rules.jsonl`: session-start rules lost to the budget (0.31.90)

Written by `hooks/standing-rules.mjs` at a session start whose rule block did not fit the session-start budget (`standing_rules_session_start_max_chars`, else `standing_rules_max_chars`). The same session also gets a "WARNING, standing rules lost" line first in its rule block. Nothing is written when every rule fits.

A second kind of row, `session-start-gate-slow`, is written when a rule's gate ran out of its time budget at a session start. Gates that read files outside the plugin's own state (`child_session`, which looks the session up in the desktop app's records, and `cloud-test-runners`) share a budget of 3 seconds, and the records lookup also stops after 400 files or 2 seconds. A gate that runs out only silences the rules behind it; every other rule prints. The row has `session_id`, `gate`, `ms` (time spent) and `files` (records read); nothing is written when no gate runs out.

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when it was written |
| `session_id` | string | the session |
| `event` | string | `session-start-overflow` |
| `audience` | string | `lead` or `subagent` (a worker that compacts) |
| `cap` | number | the budget in characters |
| `wanted` | number | characters every matching rule would take |
| `delivered` | number | characters that fit |
| `dropped` | string[] | ids of the rules that did not reach the session |

### `regex-timeouts.jsonl`: a time-limited pattern hit its cap (0.31.93)

Written by `hooks/lib/regex-safety.mjs` (shared `appendLog`, append-only, a failed write is ignored) when a standing rule's `when` or `after.when`, or a knowledge record's trigger, `unless` or `after.unless`, is time-limited (it compiles but failed the slow-input trial, short and long probes, twice in a row) and one evaluation either ran past the per-call cap or found the per-hook evaluation budget already spent (classification trials are never charged to it). That evaluation counts as no match. A safe pattern writes a row only if its direct test throws (`error`, no match).

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `ts` | ISO 8601 string | when |
| `where` | string | the exact field: `rule <id> when`, `rule <id> after.when` (the effective pattern came from the overlay), `knowledge <id> triggers[<n>].<field>` or `knowledge <id> unless` |
| `pattern_chars` | number | length of the pattern source |
| `pattern_sha1` | string | first 10 hex chars of the source's SHA-1 (the pattern itself is not logged) |
| `input_chars` | number | length of the text it was run on |
| `reason` | string | `timeout` (the 50 ms per-call cap), `budget` (the 1 s per-hook evaluation budget was spent, so it did not run) or `error` (a direct test of a safe pattern threw) |
| `ms` | number | time spent on this evaluation; 0 for `budget` |

### Usage analysis day results: unread transcripts

A day result in `state/usage-analysis/` is marked `incomplete` (files, fields, why, the unread files) when a lead transcript could not be read. Only the lead compaction counts are too low then; every other figure reads other files. The summary line, the report, the latest file, the status file and the scheduled run's JSON each add one short note, and nothing when no file is unread. The note is not part of the text a session gets at its start. A recompute that changes a headline figure adds an entry to `valueHistory` (`was`, `now`) and the summary says "was X, now Y" once. The trailing-7 figure, the only combined figure that reads the lead compaction counts, names the incomplete days it uses in `combinedIncomplete`. Days stored by older code carry only the count and are reported the same way.

### `standing-rules-fires.jsonl`: every standing rule injected (0.31.93)

Written by `hooks/standing-rules.mjs` (session-start, user-prompt) and the spawn guard (`hooks/lib/sg-finish.mjs`), one row per rule laid out for injection, same shape as `knowledge-fires.jsonl`. Append-only, nothing read, a failed write is ignored. A rule refused as invalid is never matched and writes nothing; a turn that injects nothing writes nothing. There is no rotation (the knowledge fire log has none either). Off: option `standing_rules_fire_log` (default on).

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `ts` | ISO 8601 string | one stamp per injection |
| `session_id` | string | the session |
| `agent_id` | string | the agent that wrote the row: empty for the main thread; on a spawn row it is the spawning agent (whose spawn the rule was injected into), not the worker being started |
| `id` | string | the rule |
| `scope` | string | `session-start`, `always`, `user-prompt`, `event-turn` or `spawn` |
| `chars` | number | characters the rule added (its `"\n- "` line); 0 when dropped |
| `dropped` | boolean | true when the character cap (`standing_rules_max_chars`, or the session-start cap) cut the rule. The operator's own rules are placed before built-in ones, so a built-in rule is cut first |
| `operator` | boolean | true when the rule or its wording is the operator's own (rows before 0.36.21 lack it) |

### Knowledge records: files written (0.31.92)

The knowledge-record hooks and commands (`docs/KNOWLEDGE.md`) write the files below. All are written locally. `knowledge-frustration.jsonl` holds a short excerpt of the operator's prompt; read it before sharing it. Every row is JSON, one per line unless the name ends `.json`. Rows from fixture sessions are not written.

In `telemetry/`:

| file | written by | content |
|---|---|---|
| `knowledge-fires.jsonl` | the knowledge hook, every fire (shadow or live) | `ts`, `session_id`, `agent_id` (empty for the main thread), `id` (the record), `trigger` (the tool, the trigger regex or the channel, at most 80 chars), `channel` (`session-start`, `prompt`, `event-turn`, `before-tool`, `after-tool`, `spawn`), `enforce`, `chars`, `would_deny`, `shadow` |
| `knowledge-hook-events.json` | the knowledge hook, one beat per event type and plugin version at most once a minute | `{ v: 1, days: { "YYYY-MM-DD": { "<event>": { n, last, vers: { "<plugin version>": n } } } } }`, the last days only. `n` counts recorded beats, not events. The digest reads it to find an event type that never ran or a hook copy older than the plugin |
| `knowledge-errors.jsonl` | the knowledge hook on any error (it then injects and denies nothing) | `ts`, `session_id`, `agent_id`, `channel`, `error` (at most 300 chars) |
| `knowledge-budget-drops.jsonl` | the knowledge hook when the character budget dropped records | `ts`, `session_id`, `agent_id`, `channel`, `dropped` (ids), `shadow` |
| `knowledge-drops.jsonl` | the store when a record in `knowledge.json` is invalid and left out | `at`, `event: "record-dropped"`, `id`, `errors`, `source_file` |
| `knowledge-frustration.jsonl` | the capture hook, one row per frustration hit | `ts`, `session_id`, `patterns` (ids), `score`, `excerpt` (at most 120 chars), `records`, `dropped`, `shadow` |
| `knowledge-capture-errors.jsonl` | the capture hook on any error (it then captures nothing) | `ts`, `session_id`, `where`, `error` (at most 200 chars) |
| `knowledge-promotions.jsonl` | `knowledge.mjs promote`, `demote` | `action` (`promote`, `demote`; files from before 2026-12-13 also hold `activate`, `auto-promote`, `pending-activate` and `pending-retire`), `id`, and `from`, `reason` or `restored` where they apply |
| `knowledge-ignored.jsonl` | `knowledge.mjs ignored <id>` | `id`, optional `note` and `session_id` |

In `state/`:

| file | written by | content |
|---|---|---|
| `knowledge-deny-overrides.json` | `knowledge.mjs cost` | `{ v: 1, updated, ids: [...] }`: `deny_first` records whose deny turns cost more than carrying their text. The hook injects these instead of denying. Cumulative; remove an id by hand to undo. Guards are never listed |
| `knowledge-cost-latest.json` | `knowledge.mjs cost project` (the projection file) | the last projection, small: `measured_at`, `window`, `sessions_compared`, `vs_baseline`, per-audience medians and deny turns per session, `weekly_total_units`, `top_records`, `inject_instead` (per-record deny versus carry cost). The weekly digest reads it instead of scanning transcripts |
| `knowledge-baseline.json` | `knowledge.mjs cost baseline` | today's measured rule-delivery cost per session (lead and worker medians and p90, weekly total) |
| `knowledge-public-proposals.json` | `knowledge.mjs export-public` | sanitized proposals from active global records; never written into a repo |
| `knowledge-digest-shown.json` | the session-start digest line | what was last shown, so the line appears once per session and only when its text changed |
| `ledger/repeats-<date>.json` | the weekly background run, before the feature ledger | the repeat list of that week: at most ten problems that two or more lead sessions reported, with counts, cost and a suggested fix ([KNOWLEDGE.md](KNOWLEDGE.md#the-repeat-list)) |
| `ledger/repeats-failed.json` | the weekly background run, when the repeat list failed | time and reason; the scout shows one sentence from it; the next good run removes it ([KNOWLEDGE.md](KNOWLEDGE.md#the-repeat-list)) |
| `knowledge-drops-seen.json` | the store | which dropped records were already logged, so `knowledge-drops.jsonl` gets one row per record |

Beside `knowledge.json` in `config/`: `knowledge-lessons.jsonl`, one row per `LESSON:` line of a worker (`at`, `session`, `agent_id`, `agent_type`, `project`, `text`, `role` when the worker's brief has a `ROLE:` line, and `record` for a moved old record), and `knowledge-fixes.jsonl`, one row per fix recorded with `knowledge.mjs repeats --fixed`. No hook reads them back.

### `unknown-agent-types.jsonl`: harness drift signal

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when it was seen |
| `agent_type` | string | an agent type not in the known set |

Guards **allow** unrecognised agent types (never break a worker) but record
them here, at most once per type: a `state/agent-types/<type>-<hash>.seen`
marker (created with an atomic `wx` open) makes the dedup race-free: several
hook processes racing on the same brand-new type can no longer produce more
than one row for it. A new entry means the harness introduced something the
guards do not yet classify: enforcement may be quietly narrower than
intended.

### `opus-writer-rewrites.jsonl`: the no-Opus-writers rewrite

Written by `hooks/spawn-guard.mjs` (`hooks/lib/opus-writer.mjs`) once per spawn it rewrote from Opus to the Sonnet writer rung, as the spawn is allowed (a spawn the guard then denies writes nothing). Nothing for a spawn it left alone (a reviewer, lookup, docs, operate, design or root-cause-only spawn, a writer already off Opus, or `opus_writer_policy: "allow"`). The spawn's own row in `spawns.jsonl` also carries `silent_fixes: ["opus_writer_rewrite:<from>-><to>"]`.

| field | type | meaning |
|---|---|---|
| `v` | number | schema version |
| `at` | ISO 8601 string | when it was written |
| `session_id` | string | the lead's session |
| `agent` | string \| null | the spawn's `name` (else its `description`) |
| `from` | string | `<subagent_type or (none)>/<model>` before the rewrite; the model is the call's `model`, else the definition's, else `inherited` |
| `to` | string | `<subagent_type>/sonnet` after it (the type is unchanged when only the `model` parameter could be changed) |
| `declared_type` | string \| null | the brief's `TYPE:` (canonical name) |
| `declared_role` | string \| null | the brief's `ROLE:` |
| `basis` | `role` \| `type` | why the brief counted as a writer's: a writer `ROLE:` line, or no usable `ROLE:` and a writing `TYPE:` |
| `via` | `opus_model` \| `opus_agent` \| `inherited` | why the spawn would have run on Opus |

### `fixtures.jsonl`: every row from a fixture/verification session

Same record shape as whichever stream it would have gone to, plus a `stream`
field naming that stream (`spawns.jsonl`, `denials.jsonl`,
`subagent-starts.jsonl`, or `unknown-agent-types.jsonl`). Never read by any
audit or scout check: it exists purely so a verification run leaves a trail
without ever touching production numbers.

### `baseline.json`: last-seen state for drift detection

Not append-only. Holds the last observed Claude Code version and rolling
counters. Rewritten each run of the calibration scout. Has exactly ONE writer
path now (`stateFile('baseline.json')`), used identically by
`scripts/detect.mjs` and the `harness-drift` audit check, so the two can no
longer disagree about what the baseline is.

**`ciStatusCache`** (object, keyed by `<owner>/<repo>` lowercased:
`scripts/lib/ci-status.mjs`'s `repoCacheKey()`): the `main_ci_red` signal's
own 10-minute cache, written by `scripts/detect.mjs`'s `ci_status_signal`
check and read (cache only, never a `gh` call) by `hooks/scout-surface.mjs`'s
SessionStart note. Each entry:

| field | type | meaning |
|---|---|---|
| `checkedAt` | ISO 8601 string | when this entry was last written |
| `ok` | boolean | `false` means `gh` was missing/unauthenticated/erroring (offline included) for this repo this run: `red`/`workflows` are absent |
| `red` | boolean | present when `ok` is true: whether at least one active workflow's latest completed run on the default branch is in a red streak |
| `workflows` | array | present when `ok` is true: the RED workflows only (never the green ones), each `{ name, redSince, latestUrl, failingRunCount, boundedByPage }` (see `checkRepoCiStatus()` in `scripts/lib/ci-status.mjs`) |

Entries persist across runs within the 10-minute TTL; a stale entry is
replaced (not merged) on the next check, whether that check succeeds or
degrades. Safe to delete like the rest of this file: the next run rebuilds
whatever entries it covers.

### `scout-history.jsonl`: append-only scout run history

One line per `scripts/detect.mjs` run: the same object written to
`scout-latest.json` at that moment, which is itself overwritten every run and
keeps no history of its own.

### `daily-checkup-history.jsonl`: append-only, one line per closed day

Written by `scripts/daily-checkup.mjs` (the scout starts it in the background; see the README, Daily checkup). A day runs 08:00Z to 08:00Z and is named by its start date. No model call; the numbers come from the local transcripts. Fields:

| field | meaning |
|---|---|
| `v`, `day`, `from`, `to` | schema version, the day's start date, its UTC bounds |
| `computedAt`, `dataThrough` | when the line was written, and the newest request it saw (a line written before `to` is partial) |
| `limitUnits`, `targetPct` | one account's weekly limit, and `daily_pace_target_pct`. The limit is the mean of the `claude_accounts` budgets in force at the end of the day (the shared budget when they are equal), else as `weekly_limit_units` says. The day figure is divided by it unless `dayLimitUnits` is present |
| `dayLimitUnits` | the divisor of the day figure when `claude_accounts` budgets differ: each account's units are measured over its own limit, and units no listed account owns over `limitUnits`. Present only when it differs from `limitUnits` |
| `units`, `pct` | main, subagent and total: plan units and percent of the weekly limit |
| `vsTargetPct` | total percent minus the target |
| `weeks` | Only with option `claude_accounts` set: one entry per account (`id`, `label`, `start`, `units`, `limitUnits`, `pctSoFar`, `elapsedPct`, `paceAtResetPct`, `partial`, and `dayUnits`, the day's own units for that account), each message counted for the account active when it was sent (an hour a switch falls in is split by minute; `fine`, below). |
| `unattributed` | Only with `weeks`, and only when above 0: `{ units, pct, from }`, the units (since the earliest account week start `from`) in hours no switch history covers or on an account the option does not list, and `pct` of `limitUnits`. They are in no account's week. |
| `week` | `start` (the Friday 16:00Z reset), `units`, `pctSoFar` at the end of the day, `elapsedPct` of the week, `paceAtResetPct` (so far over the elapsed share), `partial` (the scan began after the week did). With `claude_accounts` budgets set, `units` covers every account and the percentages are of all their limits added up, recorded as `week.limitUnits` when that differs from `limitUnits` |
| `spawns` | `total`, and `byType`, `byRole`, `byRung`: per class `n` (subagent files whose first prompt is in the day), `units` (consumed in the day) and `unitsPerSpawn`. Type and role come from the prompt's `TYPE:`/`ROLE:` lines (`none` when absent), the rung from the agent type (`sonnet/high`, `opus/medium`, `haiku`, else the type name) |
| `subagent` | `compactions`, `compactionsPer100Spawns`, `unitsOver150k` and `shareOver150kPct` (of subagent units, requests with more than 150K context: a fixed line, kept so the series stays comparable), and since 0.31.24 `ceilingTokens`, `unitsOverCeiling` and `shareOverCeilingPct` (the same share over the active context ceiling, option `subagent_ceiling_tokens`, default 0 = off since 0.31.39; an option that is not positive measures against 175000). `ceilingTokens` is the line the day was counted against; it and the share are `null` when the day's hours were counted against more than one ceiling (the option changed) or come from a state written before 0.31.24 |
| `ceilingNudges` | rows of `telemetry/context-ceiling.jsonl` in the day (0 when the log is missing) |
| `limit` | `hits` and `firstAt`: the synthetic "hit your ... limit" messages in the day's transcripts, each counted once (`hits` 0 and `firstAt` null when none). A day with 0 units and `hits` above 0 is a usage lockout, not a scan gap. Records written before 0.31.12 have no `limit` field and are not rewritten |
| `changes` | `active` (`{id, activeFrom}` for every `rollout.json` entry in force by the end of the day) and `switchedOn` (ids whose time fell inside the day); both empty without a rollout file |
| `scanFrom` | where the scan began (the first run looks back at most 8 days) |

### New in 0.35.0: rows that give a feature a metric

These files exist so the feature ledger can count a saving, a benefit or a holdout outcome for features that had none (ADR 0010, addendum 2026-12-07). Each row has `v` and `at` like the files above. Nothing here stores a command, a path or file text; every stored path is hashed (12 hex characters of a SHA-256). Which feature reads which file is in the registry (`benefit.source`), not here.

#### `read-cap.jsonl`: a Read cut to the cap

Written by `hooks/read-cap.mjs` when a Read with no limit of a long file is rewritten to `read_cap_lines`.

| field | type | meaning |
|---|---|---|
| `session_id`, `agent_id` | string | who read |
| `path_hash` | string | first 12 hex characters of the SHA-256 of the normalised path, the same hash as `read-dedupe.jsonl`, so a later re-read can be joined |
| `file_lines` | number | lines in the file |
| `capped_to` | number | lines the rewritten read returned |

Kept-out estimate: `max(0, file_lines - capped_to)` lines, minus what the same agent read of that file beyond the cap later (from `read-dedupe.jsonl`).

#### `api-reviews.jsonl`: a review routed to API credits

Written by `scripts/api-review.mjs`, one row per review, beside the `source: api-review` row in `review-verdicts.jsonl`.

| field | type | meaning |
|---|---|---|
| `session_id` | string | the session that asked |
| `route` | string | `api` |
| `target_tried`, `target_used` | string | names of the API organisation tried first and the one that ran (never a key); they differ after a failover |
| `model` | string | model the review ran on |
| `usd` | number | cost in dollars (reported beside the saving, not netted) |
| `in_tok`, `out_tok` | number | input and output tokens |
| `risk` | string | the RISK tier of the change |
| `plan_equiv_units` | null | always null when written; the ledger fills the plan-equivalent units from the transcript scan |

#### `allowance.jsonl`: the plan allowance line and where the worker ended

Written by `allowanceWatch` in `hooks/lib/plan-allowance.mjs` (called from `hooks/subagent-context.mjs`) on a mark crossing and at each 10-point step, and by `allowanceFinal` (called from `hooks/runaway-check.mjs` at SubagentStop), whose final row meters the worker's last turn.

| field | type | meaning |
|---|---|---|
| `session_id`, `agent_id` | string | the worker |
| `allowance_pct` | number | the share of the weekly limit its BUDGET line allowed |
| `notice_80`, `notice_100` | boolean \| null | whether the 80% and 100% notices were shown; `notice_80` is null when `allowance_notice_pct` is 100 or more (not applicable) |
| `final_pct` | number | percent of the worker's own allowance used when the row was written |

Overrun is `final_pct > 100`. `plan_allowance` has no holdout.

#### `ladder-check.jsonl`: the ladder check

Written by `hooks/ladder-check.mjs` at session start. A problem row is written only when its `kind` or `problem` differs from that project's last row; a `none` row is always written and ends the run.

| field | type | meaning |
|---|---|---|
| `session_id` | string | the session |
| `project` | string | 12 hex characters of the project path hash |
| `problem` | string | 12 hex characters of a hash of the problem found |
| `kind` | `missing` \| `broken` \| `stale-copy` \| `none` | what was found; `none` means the ladder was fine |
| `told` | boolean | whether a notice went to the lead |

The benefit is the rows with `kind` other than `none`.

#### `self-update.jsonl`: the stale-copy check

Written by `hooks/self-update.mjs`: a session-load row at session start, and a notice row each time the stale-copy notice is shown (at session start or on a prompt).

| field | type | meaning |
|---|---|---|
| `session_id` | string | the session |
| `project` | string | `path:` plus 12 hex characters of the project path hash |
| `running` | string | the plugin version this session loaded |
| `installed` | string | the newest installed version |
| `shown` | boolean | whether the stale-copy notice was shown |
| `recovered` | boolean | true when a `shown: true` stale row comes before the project's last row where `running` equals `installed`; the lookback survives a resume row |

Notice rows have `at`, `session_id`, `project`, `running`, `installed` and `shown` (always true) as above, plus these. `running` and `installed` are this plugin's versions. A notice shown at session start has a load row too, so filter on `kind` when counting session checks.

| field | type | meaning |
|---|---|---|
| `kind` | string | `notice`; load rows have no `kind` |
| `copy` | `plugin` \| `global` | which copy showed the notice |
| `self` | boolean | whether the notice named this plugin |
| `notified` | array | `{plugin, installed}` for each plugin the notice named |

#### `artifact-watch.jsonl`: follow-up rows

`hooks/artifact-watch.mjs` also writes a row when an ArtifactComments listing shows a watch that had raised an alert in `state/artifact-watch-alerts.jsonl` is connected again.

| field | type | meaning |
|---|---|---|
| `session_id`, `url` | string | the watch (`url` is the artifact URL) |
| `alert_at` | ISO 8601 string | when the alert was raised |
| `relisted_at` | ISO 8601 string | when the listing showed it again |
| `connected` | boolean | the listing's `connected` value |

A row with `connected: true` counts as a failed watch caught and repaired.

#### `oss-watch.jsonl`: the npm library watch

Written by the daily scout (`scripts/detect.mjs`, section 1e2) through `scripts/lib/oss-watch.mjs`, and by `node scripts/oss-watch.mjs ack`. A manual `run` writes no rows. Nothing is injected into a session; the flags live in the scout report only.

| field | type | meaning |
|---|---|---|
| `at` | ISO 8601 string | when the event was found (ack rows: when it was recorded) |
| `kind` | string | `version`, `deprecated`, `repo`, `unpublished`, `new` (a package not seen before), or `ack` |
| `pkg` | string | the npm package name |
| `from`, `to` | string or null | the old and new value (version, repository URL, deprecation text); null on `new` and `ack` rows |
| `shown` | boolean | whether the flag line was printed (the rest fall into the "N more" line); absent on `ack` rows |
| `decision` | string | `ack` rows only: `adopt`, `evaluate` or `ignore` |

The benefit counter counts `ack` rows with `adopt` or `evaluate`, at most one per package.

#### `checkpoint.jsonl`: no restore rows

Restore rows were dropped before release (nothing read them, and the marker was an absolute path). Only the save rows written by `scripts/checkpoint.mjs` remain. The holdout counter `post_compact_rereads` is counted from transcripts, not from this file.

#### `status-checks.jsonl`: the window check

Written by `hooks/window-check.mjs`, a PreToolUse check on Write and Edit. A row is written only when a note is shown or a finding is resolved, not on every run. Rows from the removed `chip` and `publish` checks (cut in 0.36.1, removed in 0.36.18) may still be in an old file; they are ignored.

| field | type | meaning |
|---|---|---|
| `session_id` | string | the session |
| `check` | string | `window` |
| `path_hash` | string | hash of the file the check looked at |
| `shown` | boolean | whether a note was shown |
| `resolved` | boolean | set when a later Write or Edit of the same file leaves the whole file with a `child_process` call and no unhidden spawn (an Edit also needs an unhidden spawn before it) |

`resolved` can under-count: an Edit whose `old_string` is not found, or a Write that removes `child_process`, does not resolve. A Write or Edit of a file that was never flagged reads no state.

#### Changes to existing files

- `resource-gate.jsonl` is unchanged. The gate's benefit is not read from it: the ledger reads the resource queue's `grants.jsonl` and counts only grants that were actually blocked (`limiting` non-empty and the total of `waitedBy` at least 1000 ms). `grants.jsonl` keeps 20 rotated generations of 512 KB each (about 40 days; it kept one before), so a 28-day window is covered; rotation is in `scripts/lib/resource-rules.mjs` (`appendRotatingJsonl`, `keep`). See docs/resource-queue.md.
- `denials.jsonl`: a new `guard` value, `routine-pin` (written by `hooks/cloud-routine-pin.mjs`): a routine create or update with no model pin was denied.

## Held notices (`telemetry/notice-hold.jsonl`)

Written by the dispatcher when `notice_hold` is on. Every row has `v`, `at`, `session_id` and a `kind`:

| `kind` | meaning | extra fields |
|---|---|---|
| `hold` | a paused-worker notice was held (no model turn) | `why`, `agent_id` (`agent_ids` when several), `contextTokens` (the lead's context), `chars` |
| `let-through` | a prompt that was not held went on as usual | `why` (the reason), as above |
| `handover` | held texts were handed over with a prompt | `batch`, `count` (texts), `repeated`, `spilled`, `chars` |
| `confirmed` | handed-over texts were seen in the transcript | `count` |
| `dropped` | a text was given up after repeated tries without confirmation | `why`, `batch`, `count`, `attempts` |

The feature ledger reads this file (`scripts/feature-ledger.mjs`, row `notice_hold`): the saving per held notice is `contextTokens` at the cache-read price. The handed-over text is charged once, as a cost, through its text marker, so it is not subtracted again.

## Spawn nesting depth: NOT logged, and why

`spawns.jsonl` does not carry a `depth` field (how many spawn-levels deep this
subagent is: 0 for a main-session spawn, 1 for a subagent's own spawn, and so
on). This was checked against the actual PreToolUse payload rather than
assumed missing:

- The payload carries `agent_id` (set only when the CALLER is itself a
  subagent) and, via `callerTranscriptPath()`, at most ONE level of nested
  transcript path (`<dirname>/<basename>/subagents/agent-<id>.jsonl`). That
  scheme has no slot for a grandparent id: a subagent-of-a-subagent's
  transcript path does not encode its own caller's caller, so the path alone
  cannot be walked upward to recover full lineage.
- `caller_is_subagent` (already logged) is therefore only a **1-bit**
  signal ("this spawn's caller was itself a subagent"), not a depth count.
  A caller at depth 1 and a caller at depth 4 both log `caller_is_subagent:
  true` with nothing to tell them apart.
- No other field in the PreToolUse payload (`p`) carries an integer depth,
  a parent chain, or a session-lineage id at all.

**What would be needed:** either (a) the harness adding a `depth` (or
`agent_depth`) integer to the PreToolUse payload directly, so this hook could
log it verbatim with no inference, or (b) the harness encoding full lineage
in the transcript path scheme (e.g. `.../subagents/agent-<id>/subagents/agent-<id2>.jsonl`)
so `callerTranscriptPath()` could walk it and count segments. Neither exists
in the harness surface this plugin can observe today (checked 2026-09-23).
Tracked as a gap, not silently worked around with a value that looks like
depth but is not one.

**Update 2026-09-28.** The harness now writes a sidecar next to each
subagent transcript, `<session>/subagents/agent-<agent_id>.meta.json`, that
names the `Agent` call which started it (`toolUseId`), its `spawnDepth`, and
for a nested agent its `parentAgentId`. The spawn guard reads only
`toolUseId` from it (the `review_recursion_guard` lookup); the calibration scout also reads its `model` to tell what a web-fetch spawn ran and logs every
spawn's own `tool_use_id`, so a row can be joined to the agent it started.
Logging depth itself from the sidecar is still open.

## Enforcement-silent coverage

`spawns.jsonl` going quiet looks identical whether nothing was spawned or the
guard stopped recording (a renamed matcher, an exception before the append, a
config flag flipped off). `scripts/lib/coverage.mjs`'s `telemetryCoverage()`
answers this independently, by counting real `Agent` tool_use calls in
session transcripts (ground truth the guard cannot influence) and comparing
against `spawns.jsonl` day by day:

- `status: 'silent'`: transcripts show spawns that day, `spawns.jsonl` has
  none.
- `status: 'partial'`: `spawns.jsonl` has fewer than half of what transcripts
  show (`coverage_partial_ratio`, default 0.5).
- `status: 'ok'` or `'idle'` otherwise. **Today is never reported as
  `silent`** (marked `partialDay: true` instead). A day still in progress is
  not evidence.

Surfaced two ways: the `telemetry-coverage` audit check (`node
scripts/audit.mjs --only telemetry-coverage`), and the `enforcement_silent`
scout signal in `scripts/detect.mjs`. Neither has a file or byte limit; the
scout reads the newest files first under a 60 s time limit so its quiet-day
fast path stays fast. When the time limit leaves files out, the days they could
still add to are `status: 'unknown'` (never a signal) and the output says
what was left out (`scope.sentence`).

## Reading these files

- Treat every line as independent. A truncated final line is possible if a
  hook was interrupted; skip unparseable lines rather than failing the whole
  file.
- Never assume the files exist. Absence means no hook has fired yet, which
  is *not* the same as "no activity", and should be reported as unknown
  rather than zero.
- These files are per machine. Aggregating across machines is the consumer's
  job; nothing here is deduplicated or synchronised.
- **No rotation or size cap.** `spawns.jsonl`, `denials.jsonl`,
  `subagent-starts.jsonl`, and `unknown-agent-types.jsonl` grow unbounded
  forever: nothing in this plugin trims them. Worth knowing before treating
  this directory as permanent infrastructure on a long-lived machine.

## Stability promise

Fields documented above will not be removed or repurposed within a major
version. Anything not documented here is internal and may change without
notice.

## Feature holdout (`telemetry/holdout.jsonl`)

A small share of sessions run with one feature stepped down one level from its effective value, so the feature ledger can compare a feature's saving or benefit against sessions where it ran lower (ADR 0010). The step is part of the registry (`holdout` in `scripts/lib/feature-registry.mjs`): the delegation guard goes block to warn, or warn to off; a feature whose holdout mode is a single value (off) goes on to off. Per feature and independently, a session is held out when a sha256 of `session_id`, the feature id and the fixed salt `ac-holdout-v1` falls below `holdout_rate` (default 0.10 from 0.35.0, was 0.05; shipped value; clamped to 0 to 0.5; 0 disables holdouts). Subagents share the parent session id, so a whole session, workers included, sits in one arm. `holdout_features` (default from 0.35.0: every registry feature that declares a `holdout` except `self_review_parity`, which stays out while the per-spawn self-review hold-out, `self_review_holdout_rate`, runs; see ADR 0010) lists the features the rate applies to. Only token-class features that carry a `holdout` mode can be listed; safety guards never are.

A session is ELIGIBLE for a listed feature when the step-down value differs from the base (the effective value without a holdout; a base already off has nothing lower) and the base comes from the default or the feature is listed in `holdout_override_explicit` (default empty; listing it is your consent). An explicitly empty setting counts as unset, so as default. Ineligible sessions get no row and no override. The model is never told it is held out.

At SessionStart, once per session and eligible feature, one row is appended: `{v:2, rev, at, session_id, project, feature, arm, base, mode, rate, features, persisted}`. `rate` is the `holdout_rate` in force, `features` the feature names listed in `holdout_features` (only names the registry knows), and `persisted` is false when the saved configuration alone (the settings home and the settings files) would give other settings, as with an environment or project override; older rows have none of the three. `base` is the effective value without a holdout, `mode` the value the session runs with. `arm` is `holdout` when the hash is below `holdout_rate` (the override applies, `mode` is the step-down) and `control` otherwise (`mode` equals `base`), so the ledger compares exactly the eligible sessions. `rev` is 2 on rows written by hooks that read the session id before they ask for their option. `git_brief` and `struggle_detector` did not until then, so their held-out sessions were never held back; the ledger leaves out every row of those two features without `rev` 2 (both arms) and says how many.

What the ledger counts of a session. The row's `at` is the moment the session was put in its arm: the first row ever for that feature and session, even when a resume row falls inside the window and the first one does not. A session counts from `at` if it began then (its first call ever is not earlier than `at`, give or take two minutes; again the first call of the whole transcript, not the first inside the window). A session that was already running carries the feature's rules in its context, in the held-out arm too, so it counts only from its first compaction after `at`, the main session and its workers alike. Usage, corrections, denies, outcome counters and review rows before that moment are dropped. A session with no such moment (running, never compacted since; no transcript; no activity after the moment) is left out, and each trial lists how many were left out and why (`left_out` in the ledger, and in the status reason). The ledger reads a session's holdout rows only when it has one inside the window, plus its first row ever.

A change of the hold-out settings cuts a session. The side is worked out on every hook call, so changing `holdout_rate` or `holdout_features` can move a running session while its first row keeps the old side. A session keeps the side of its first row and counts only up to the first change after it, whether or not its own side changed; nothing after that goes to either group. A session that would only start counting later is left out. The settings journal records only a digest of all options, so the ledger dates changes from the hold-out rows:

- rows that record their settings: the first row that shows different ones. Rows that match the saved configuration are compared with each other across projects. Rows that do not (`persisted` false) are compared only within their project, and a change there cuts only that project's such sessions.
- a session whose side differs between two of its rows (such changes within ten minutes count as one).
- older rows without settings that the next recorded saved settings, or the saved configuration when the ledger runs, contradict (the side at that rate is the other one, or the feature is no longer listed): just after the last such row.

The saved configuration is read only for a window that ends at the present, and never from the ledger's own environment. A feature the registry no longer holds out never counts as removed from the list. A project that switches from the saved settings to an override of its own is not dated from its rows.

Both groups need the minimum. Only sessions from projects that have sessions in both groups count (the interval uses no others), and the held-out group and the normal group each need 30 of them (`paired` in the ledger holds the two counts). A trial decided by a rate, such as review fixes per review, counts the reviewed sessions of projects that have reviewed sessions in both groups; the minimum, the reason, the status line, the page and the interval all use that one set, and so does its count of sessions with an event (at least 5 are needed). Below that the status is `unproven`, as for too few held-out sessions, and the reason shows both counts (`30 held-out and 2 normal sessions, 30 of each needed`). Without this, 30 held-out sessions against 2 normal ones, with no real effect, read "loses" 9% of the time and "wins" 24% of the time.

The code index trial does not use the rules above yet: it counts a session whole, from its first call, and does not tally sessions left out. Until it does, it says `cant-tell` with that reason and is never mature, whatever the sample.

The two arms must lose about the same share of their sessions: a feature can change when a session compacts, so the sessions that stay can differ by arm. The status reason shows both shares (`share left out: treated 40% (24 of 60), control 12% (7 of 60)`; `left_out.share` in the ledger). When they differ by more than chance (a two-proportion z test, 1.96) the trial says `cant-tell` with that reason and gives no verdict, however large the sample.

A trial also says `cant-tell` when its sample cannot show an effect of the size that matters (`power` in the ledger). The smallest difference a sample can show is the half-width of its 90% interval. The size that matters is the larger of the feature's measured cost and its estimated saving per session; with neither, 2% of a normal session's usage (also for a trial an outcome counter drives, whose own mean is only part of a session). If the smallest visible difference is larger than that size, the trial reports it, the size, and how many held-out sessions it would take (no number when that is over ten times the planned sample). Whole-session usage varies far more than most features' cost, so at today's spread no running trial can reach a verdict, and the status stays `cant-tell` until the measure improves. `cant-tell` is in neither deprecation chain: it counts neither for nor against a feature. When the difference seen is clearly outside chance (its 99% interval does not touch 0) and more than twice the size that matters, the status carries a note that someone should look for the reason (`needs_look` in the ledger, "Needs a look" on the page); nothing is marked automatically. A trial driven by a counter also says `cant-tell` while fewer than 5 sessions, both arms together, recorded an event (`TRIAL_MIN_EVENT_SESSIONS`; "the event was seen in N sessions; at least 5 are needed"), because a counter at 0 in nearly every session gives an interval with no width that would pass for a precise one; so does any interval without width, and neither shows a smallest difference.
