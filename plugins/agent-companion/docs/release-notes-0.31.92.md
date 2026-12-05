## Orchestration doctrine skill (containment)

- New skill `orchestration-doctrine`: the generic lead doctrine (delegation, sizing, one writer per task, write targets, batched releases, finishing and decisions, liveness and recovery) now ships in the plugin. Items the plugin hooks already enforce are listed in its section 0 and not restated.
- A user's own doctrine skill becomes a small overlay: the skill's section 8 says the overlay wins on a conflict and holds only what is particular to the user.

## Knowledge cost baseline (token budget)

- New `scripts/knowledge-cost.mjs`. `baseline [--since 14d]` measures what rule delivery costs per session today, read-only, from the telemetry directory and the Claude Code transcripts (session-start and prompt rule blocks, spawn suffixes, delta notes, and the extra turn each guard deny causes). It reports per-session median and p90 for leads and workers plus a weekly total, and writes `knowledge-baseline.json` to the plugin's local state directory (local only, never committed).
- `project --since <window>` projects the knowledge-record design's cost from `telemetry/knowledge-fires.jsonl` with the same model and compares it with the baseline. The cost model is in `scripts/lib/knowledge-cost.mjs`: cache read 0.1, cache write 1.25, prose at 2.4 chars per token, all configurable.
