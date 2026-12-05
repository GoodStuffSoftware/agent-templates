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
## Knowledge records: store, matcher and CLI

- New knowledge record store (`hooks/lib/knowledge-store.mjs`): one canonical record per rule or lesson with scope, triggers and enforcement, kept in `knowledge.json` in the config directory. Atomic writes; a store that is not valid JSON is never rewritten. Upsert never leaves two live copies (similarity 0.8 or more updates, 0.5 to 0.8 supersedes); records are retired or superseded, never deleted.
- New matcher (`hooks/lib/knowledge-match.mjs`): a pure function over a channel event that honors scope, unless, status, activeFrom and gate, with regexes compiled once and capped at 400 chars.
- New CLI `scripts/knowledge.mjs` (also `/ac knowledge`): `list`, `show`, `test`, `match`, `upsert`, `supersede`, `retire`, `restore`. `test` prints which records fire and the exact text injected or denied. Built-ins are a table in `scripts/lib/knowledge-cli.mjs`; a later command is one file in `scripts/lib/knowledge-cmds/`.
- The Module API section at the top of `docs/KNOWLEDGE.md` is the contract the other legs build against.
