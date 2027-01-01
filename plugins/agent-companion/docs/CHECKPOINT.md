# Session checkpoint (0.31.97, automatic PreCompact checkpoint 0.31.98)

A checkpoint offloads a main session's durable state into files that already exist, verifies them, and leaves a small marker so the state survives a compaction or an account switch. There is no new store: the marker holds pointers only.

## Flow

1. A trigger asks the session to run the `checkpoint` skill: a whole-line `CHECKPOINT: account switch (session-sync)` in a prompt, a `mark_chapter` call (phase boundary, debounced), or the operator by hand.
2. The skill runs `scripts/checkpoint.mjs record` (data record, `state/auto-handoff/lead-<sid8>-auto-handoff.md`, secrets redacted), rewrites `<scratchpad>/SESSION-STATE.md` whole, routes new decisions, rules and facts to the decision log, `remember` and project memory, then runs `checkpoint.mjs write`.
3. `write` verifies every named file (exists, is a file, non-empty, not whitespace-only, written since `--since`; the skill passes the time it started, so a file from an earlier run fails; the 30 minute default applies only when `--since` is omitted). On failure it exits 2 and the previous marker stays untouched. On success it writes the marker atomically and prints `CHECKPOINT ok ...` and `COMPACT: safe=.. worthwhile=..`.
4. Compaction: PreCompact first saves a checkpoint by itself (see Automatic checkpoint at PreCompact), then prints one pointer line into the summary instructions. SessionStart(`compact`) injects the marker's pointers, and the tail of the state file only when `SESSION-STATE.md` is the marker's first file.

An agent cannot run `/compact`; the operator or autocompact does.

## Marker

`<state root>/state/checkpoints/<session id>.json`, exactly these keys in this order:

```json
{"v":1,"at":"2026-12-06T15:04:05.123Z","reason":"account-switch","files":["<SESSION-STATE.md>","<lead record>"],"summaryChars":2140}
```

`reason` is `account-switch`, `phase-boundary` or `pre-compact` (the automatic one). `files[0]` is `SESSION-STATE.md` when the marker lists one (`summaryChars` is its length); a `pre-compact` marker made when no fresh state file exists lists only the lead record, so `files[0]` is the record and `summaryChars` is 0. The PreCompact pointer line says "state file" or "record" to match. Only a model-run checkpoint counts as verified for `checkpoint.mjs advise` (`safe=yes`); a `pre-compact` marker does not. A stale `at` means "not ready".

## Automatic checkpoint at PreCompact

Every compaction of a main session (manual or auto) saves a checkpoint with no model step, so the summary always points at a marker. Never in a subagent. In order:

1. Write a fresh lead data record with the same builder as `checkpoint.mjs record` (secrets redacted), and verify it was written in this run.
2. Read the marker. If a model-run checkpoint wrote it since this session's last compaction (or ever, if it has not compacted), it is richer: keep its `reason` and files, add the record, set `at` to now. If any older file is gone or empty, fall back to the next case.
3. Otherwise write a marker with `reason` `pre-compact` listing `SESSION-STATE.md` (only if it was modified since the last compaction, and first when present) and the record.
4. Any failure keeps the old marker; the hook still exits 0 and prints the pointer line for whatever marker exists.

The time of the last compaction is kept in `state/checkpoints/<session id>.compacted` (one ISO timestamp, written by SessionStart(`compact`), i.e. only after a compaction completed, so a PreCompact that fails or is cancelled does not move it; a missing file reads as "never compacted"; not part of the marker). Time: the build streams at most the newest 48 MB of the transcript and starts no git call after 2 s. Measured on a 242 MB transcript (about 200K tokens of context): 0.78 to 1.04 s per hook run, so the PreCompact hook timeout is 10 s. Only the tail is read: on a transcript over 48 MB the record has no brief (it says so), and the last messages, edited files and test results come from the newest 48 MB.

Off with the option `checkpoint_auto_precompact` (default true): behaviour as before (only a model-run checkpoint writes a marker).

## Trigger line

```text
CHECKPOINT: account switch (session-sync)
```

It must open the message: a whole line within the first 8 lines (the cross-session wrapper puts one tag line above the body), outside a code fence, and not a `"- "` bullet. Leading spaces, tabs, `>`, `*`, `_` and backtick are allowed; trailing spaces, tabs, `*`, `_`, backtick and CRLF are allowed. So a wrapped cross-session message matches, and a pasted doc, a fenced copy, a bullet or a quoted mention does not. Only the first 64K characters of a prompt are read. Subagents are never nudged, and no checkpoint hook prints anything in a subagent.

## Files (under `plugins/agent-companion/`)

- `hooks/checkpoint-trigger.mjs`: one entry, `--event prompt|chapter|precompact|compact`; fails open (silence, exit 0); main session only.
- `hooks/hooks.json`: UserPromptSubmit, PostToolUse `mark_chapter`, PreCompact `manual|auto` (timeout 10 s), SessionStart `compact`.
- `scripts/checkpoint.mjs` and `scripts/lib/checkpoint.mjs`: `record`, `write`, `status`, `advise`; the helpers.
- `skills/checkpoint/SKILL.md`: the procedure (loads only when called).
- `shims/global-hooks/agent-companion-reinject.mjs`: the optional shim finds the scratchpad by marker, then by session id under `<tmp>/claude/*/<sid>/scratchpad`.
- Telemetry: `telemetry/checkpoint.jsonl` (one save row per successful `write`; restore rows are not written).

## Options (`plugin.json`)

| Option | Default | Meaning |
|---|---|---|
| `checkpoint` | true | Master switch for the triggers and the re-inject. |
| `checkpoint_auto_precompact` | true | Save a record and refresh the marker at every compaction, no model step. Needs `checkpoint` on. |
| `checkpoint_compact_min_tokens` | 140000 | Context size from which `/compact` is "worthwhile". Measured on one machine (250K window, about 92K after compaction, 2026-10-18); change it for yours. |
| `checkpoint_phase_min_minutes` | 20 | A phase nudge is skipped while the marker is younger than this. |
| `checkpoint_reinject_chars` | 3000 | Cap on the state text re-injected after compaction (only when `SESSION-STATE.md` is the marker's first file). Ceiling 9000; the whole injection (pointers included, at most 10 files) stays under 9,800 characters because Claude Code caps hook context at 10,000. |

## Repeated compaction note

After 3 automatic compactions within an hour, the session start that follows adds one note: move computer use and large reads to a short-lived worker that returns text. Manual compactions do not count, each session is counted on its own, and `compact_loop_note_hours` (default 4, `0` is off) is the gap before another note. It works with `checkpoint` off. A compaction that is cancelled after its PreCompact event still counts.

## Limits

- Re-injection only uses a marker no older than 24 hours, and only when its first file is named `SESSION-STATE.md` (any folder, slash direction or letter case). When the first file is the automatic record, the summary already covers it, so nothing is added.
- A missing state file means pointers only (when `SESSION-STATE.md` is first). Over the cap, the END of the state file is kept.
- With `checkpoint_auto_precompact` off, no marker means no PreCompact line and no re-injection. With it on, the first compaction writes one.
- A `pre-compact` marker carries the record (a data record from the transcript and git) and, when it changed, SESSION-STATE.md; it has no decisions the model never wrote down.
- Always-on cost is the skill listing line (about 45 tokens); everything else is per checkpoint.
