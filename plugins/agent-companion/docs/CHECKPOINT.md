# Session checkpoint (0.31.97)

A checkpoint offloads a main session's durable state into files that already exist, verifies them, and leaves a small marker so the state survives a compaction or an account switch. There is no new store: the marker holds pointers only.

## Flow

1. A trigger asks the session to run the `checkpoint` skill: a whole-line `CHECKPOINT: account switch (session-sync)` in a prompt, a `mark_chapter` call (phase boundary, debounced), or the operator by hand.
2. The skill runs `scripts/checkpoint.mjs record` (data record, `state/auto-handoff/lead-<sid8>-auto-handoff.md`, secrets redacted), rewrites `<scratchpad>/SESSION-STATE.md` whole, routes new decisions, rules and facts to the decision log, `remember` and project memory, then runs `checkpoint.mjs write`.
3. `write` verifies every named file (exists, is a file, non-empty, not whitespace-only, written since `--since`; the skill passes the time it started, so a file from an earlier run fails; the 30 minute default applies only when `--since` is omitted). On failure it exits 2 and the previous marker stays untouched. On success it writes the marker atomically and prints `CHECKPOINT ok ...` and `COMPACT: safe=.. worthwhile=..`.
4. Compaction: PreCompact prints one pointer line into the summary instructions. SessionStart(`compact`) injects the marker's pointers and the tail of the state file.

An agent cannot run `/compact`; the operator or autocompact does.

## Marker

`<state root>/state/checkpoints/<session id>.json`, exactly these keys in this order:

```json
{"v":1,"at":"2026-12-06T15:04:05.123Z","reason":"account-switch","files":["<SESSION-STATE.md>","<lead record>"],"summaryChars":2140}
```

`reason` is `account-switch` or `phase-boundary`. `files[0]` is always the state file; `summaryChars` is its length. A stale `at` means "not ready".

## Trigger line

```
CHECKPOINT: account switch (session-sync)
```

It must open the message: a whole line within the first 8 lines (the cross-session wrapper puts one tag line above the body), outside a code fence, and not a `- ` bullet. Leading spaces, tabs, `>`, `*`, `_` and backtick are allowed; trailing spaces, tabs, `*`, `_`, backtick and CRLF are allowed. So a wrapped cross-session message matches, and a pasted doc, a fenced copy, a bullet or a quoted mention does not. Only the first 64K characters of a prompt are read. Subagents are never nudged, and no checkpoint hook prints anything in a subagent.

## Files (under `plugins/agent-companion/`)

- `hooks/checkpoint-trigger.mjs`: one entry, `--event prompt|chapter|precompact|compact`; fails open (silence, exit 0); main session only.
- `hooks/hooks.json`: UserPromptSubmit, PostToolUse `mark_chapter`, PreCompact `manual|auto`, SessionStart `compact`.
- `scripts/checkpoint.mjs` and `scripts/lib/checkpoint.mjs`: `record`, `write`, `status`, `advise`; the helpers.
- `skills/checkpoint/SKILL.md`: the procedure (loads only when called).
- `shims/global-hooks/agent-companion-reinject.mjs`: the optional shim finds the scratchpad by marker, then by session id under `<tmp>/claude/*/<sid>/scratchpad`.
- Telemetry: `telemetry/checkpoint.jsonl` (one row per successful `write`).

## Options (`plugin.json`)

| Option | Default | Meaning |
|---|---|---|
| `checkpoint` | true | Master switch for the triggers and the re-inject. |
| `checkpoint_compact_min_tokens` | 140000 | Context size from which `/compact` is "worthwhile". Measured on one machine (250K window, about 92K after compaction, 2026-10-18); change it for yours. |
| `checkpoint_phase_min_minutes` | 20 | A phase nudge is skipped while the marker is younger than this. |
| `checkpoint_reinject_chars` | 3000 | Cap on the state text re-injected after compaction. Ceiling 9000; the whole injection (pointers included, at most 10 files) stays under 9,800 characters because Claude Code caps hook context at 10,000. |

## Limits

- Re-injection only uses a marker no older than 24 hours.
- A missing state file means pointers only. Over the cap, the END of the state file is kept.
- No marker means no PreCompact line and no re-injection; the plugin never writes one by itself.
- Always-on cost is the skill listing line (about 45 tokens); everything else is per checkpoint.
