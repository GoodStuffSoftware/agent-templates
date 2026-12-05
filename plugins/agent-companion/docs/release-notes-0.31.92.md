## Orchestration doctrine skill (containment)

- New skill `orchestration-doctrine`: the generic lead doctrine (delegation, sizing, one writer per task, write targets, batched releases, finishing and decisions, liveness and recovery) now ships in the plugin. Items the plugin hooks already enforce are listed in its section 0 and not restated.
- A user's own doctrine skill becomes a small overlay: the skill's section 8 says the overlay wins on a conflict and holds only what is particular to the user.

## Knowledge cost baseline (token budget)

- New `scripts/knowledge-cost.mjs`. `baseline [--since 14d]` measures what rule delivery costs per session today, read-only, from the telemetry directory and the Claude Code transcripts (session-start and prompt rule blocks, spawn suffixes, delta notes, and the extra turn each guard deny causes). It reports per-session median and p90 for leads and workers plus a weekly total, and writes `knowledge-baseline.json` to the plugin's local state directory (local only, never committed).
- `project --since <window>` projects the knowledge-record design's cost from `telemetry/knowledge-fires.jsonl` with the same model and compares it with the baseline. The cost model is in `scripts/lib/knowledge-cost.mjs`: cache read 0.1, cache write 1.25, prose at 2.4 chars per token, all configurable.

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
