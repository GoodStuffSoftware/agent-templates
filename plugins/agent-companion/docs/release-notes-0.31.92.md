## Orchestration doctrine skill (containment)

- New skill `orchestration-doctrine`: the generic lead doctrine (delegation, sizing, one writer per task, write targets, batched releases, finishing and decisions, liveness and recovery) now ships in the plugin. Items the plugin hooks already enforce are listed in its section 0 and not restated.
- A user's own doctrine skill becomes a small overlay: the skill's section 8 says the overlay wins on a conflict and holds only what is particular to the user.

## Knowledge cost baseline (token budget)

- New `scripts/knowledge-cost.mjs`. `baseline [--since 14d]` measures what rule delivery costs per session today, read-only, from the telemetry directory and the Claude Code transcripts (session-start and prompt rule blocks, spawn suffixes, delta notes, and the extra turn each guard deny causes). It reports per-session median and p90 for leads and workers plus a weekly total, and writes `knowledge-baseline.json` to the plugin's local state directory (local only, never committed).
- `project --since <window>` projects the knowledge-record design's cost from `telemetry/knowledge-fires.jsonl` with the same model and compares it with the baseline. The cost model is in `scripts/lib/knowledge-cost.mjs`: cache read 0.1, cache write 1.25, prose at 2.4 chars per token, all configurable.

### Leg 6 (built-in records and migration)

- 13 built-in knowledge records ship in `hooks/lib/knowledge-builtins.mjs`, each short and carrying examples that fire and near-misses that must not. New generic guard: killing a process by image or name (`taskkill /IM`, `pkill`, `killall`, `Stop-Process -Name`) is denied; kill the PID instead. Reminders on the action they govern: poll and watch loops, `AskUserQuestion`, resuming a worker, messaging the parent, scheduled tasks, artifacts, merges, plugin installs, edits under `hooks/`, `git push`, browser tabs.
- Batched-release record `batched-release-one-worker`: when a lead spawns a SECOND fix-round or landing worker in a session, it injects the rule (one whole-diff review, then ONE worker for the fix round and the landing, a context-overflow handoff continues as one fresh worker with all remaining scope, no separate lander). It uses the new gate `release-worker-repeat` (rules.mjs). The spawn hook must call `noteReleaseWorker(sessionId, briefText)` (knowledge-builtins.mjs) AFTER it has matched, so the first such brief is counted and the second fires.
- `knowledge.mjs import-legacy [--apply] [--map <file>] [--no-memory]`: converts the operator's own `standing-rules.json` rules (built-in ids are skipped, the built-in records cover them) and feedback memory files into records. Dry run by default; `--apply` writes through the store API. Idempotent (a rule already named by a record's `legacy`, or an existing id, is skipped). Imported rules carry `legacy`, so the old rule counts as superseded and is not delivered twice. Memory files become recall-only records.
## Knowledge records: store, matcher and CLI

- New knowledge record store (`hooks/lib/knowledge-store.mjs`): one canonical record per rule or lesson with scope, triggers and enforcement, kept in `knowledge.json` in the config directory. Atomic writes; a store that is not valid JSON is never rewritten. Upsert never leaves two live copies (similarity 0.8 or more updates, 0.5 to 0.8 supersedes); records are retired or superseded, never deleted.
- New matcher (`hooks/lib/knowledge-match.mjs`): a pure function over a channel event that honors scope, unless, status, activeFrom and gate, with regexes compiled once and capped at 400 chars.
- New CLI `scripts/knowledge.mjs` (also `/ac knowledge`): `list`, `show`, `test`, `match`, `upsert`, `supersede`, `retire`, `restore`. `test` prints which records fire and the exact text injected or denied. Built-ins are a table in `scripts/lib/knowledge-cli.mjs`; a later command is one file in `scripts/lib/knowledge-cmds/`.
- The Module API section at the top of `docs/KNOWLEDGE.md` is the contract the other legs build against.
