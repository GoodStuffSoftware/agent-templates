---
name: checkpoint
description: Use on a "CHECKPOINT:" line, at a phase boundary, or before /compact or an account switch: offloads durable session state into existing memory, verifies it, says if /compact is worthwhile.
---

# checkpoint

Main sessions only. A subagent never checkpoints; its handoff record already exists.

1. Note the start time first: `date -u +%Y-%m-%dT%H:%M:%SZ` (call it START). Resolve the plugin root; a nudge that names `checkpoint.mjs at <path>` gives the script path directly, so use that and skip this:
   `AC="$(ls -d "$HOME"/.claude/plugins/marketplaces/*/plugins/agent-companion 2>/dev/null | head -1)"`
   `[ -n "$AC" ] || AC="$(ls -d "$HOME"/.claude/plugins/cache/*/agent-companion/* 2>/dev/null | tail -1)"`
   `echo "$AC/scripts/checkpoint.mjs"` (in the same call, so the path is printed)
   Shell variables do not carry over between tool calls: in steps 2 and 5 write the literal path printed here (or the one the nudge names) in place of `<checkpoint.mjs path>`, never `$AC`.
   The session id is the `<uuid>` folder in your scratchpad path, or the one in the nudge.
2. Write the data record: `node <checkpoint.mjs path> record --session <sid> --cwd <cwd>`
3. Rewrite `<scratchpad>/SESSION-STATE.md` whole, as current state rather than a log, in 60 lines or fewer:
   - the done-condition;
   - open decisions and their owners;
   - open tasks and next steps;
   - running agents (name, task);
   - branches, PRs and SHAs in flight;
   - non-obvious facts learned this phase;
   - pointers (files and handoffs).
   With no scratchpad, write it in the project's usual handoff location.
4. Route only items that are new since the last checkpoint, by kind:
   - a decision goes to the decision log your instructions name (date, project, choice, why, how to reverse);
   - a rule ("always/never") goes to the `remember` skill;
   - a non-obvious fact goes to the project's auto-memory file, plus its index line;
   - nothing new means nothing is written.
   For an account switch, do this inline; a lead that batches bookkeeping to a scribe may do so at a phase boundary.
5. Verify and mark: `node <checkpoint.mjs path> write --since <START> --reason <account-switch|phase-boundary> --state <SESSION-STATE path> --file <each file written in step 4>`
   `--since` makes a file older than this run fail. On exit 2, fix the files it lists and rerun. Never hand-write the marker.
6. Reply with the script's last two lines (`CHECKPOINT ok ...`, `COMPACT: ...`). Do not run /compact yourself; the operator or autocompact does.
