## Node version pin

The repo now pins Node in `.node-version` (26); local development and CI both read it.

## delta note and leak check

- The "added since this session started" note no longer cuts a rule mid-sentence. Whole rules that fit the note cap are listed; a rule that does not fit is dropped whole and named by id ("+N more: <ids>, see /ac rules show <id>").
- Leak check is clean (0 warnings): seven long lessons under lessons/universal were trimmed to the brevity cap (and their stale baseline entries removed), and a machine-structure phrase in the plugin manifest was generalized.

## release-watch and guards

- A review spawn denied by the review-round guard now also writes a spawns.jsonl row (denied: true, denied_by: review-round, with the reason), so telemetry and the release watch see the attempt. The row carries no tool_use_id: nothing ran.
- The release watch leaves out of its worker metrics any window worker with no spawn row (it cannot be attributed to a release); the count is reported as noSpawnRow and usage still includes it. Skipped when no spawn row has a tool_use_id at all, and for workers under five minutes old.
- The hook-outage detector now reads only tool-hook telemetry (bash-exit, spawns, subagent-starts). Session-level rows such as hook-timing no longer hide an outage.
- release_watch_hold_scope is guarded like clearing a hold: a subagent running settings.mjs set or unset on it is denied; it is the operator's to change.
- The session catch-up note now keeps the standing rules block inside its cap, "+N more" tail included: rules get room before memory, CLAUDE.md and directive lines, whole rules are fitted greedily in priority order, a long id list ends at an id boundary with an ellipsis, and a rule dropped for room stays unseen so a later delta delivers it.
- Four lessons trimmed for the 150-word check got their lost guidance back (resolve at the layer that resolves, the result-banner tell, name the controls that bound the cost and add a failing test, a split bullet).
- The parity run no longer aborts when neither a link nor a copy of node can be made for the hidden-claude PATH; it warns and drops that directory, as before.
- Fix round, release watch: the spawn-row exclusion now applies to both the since and the baseline window and looks only at spawn rows inside the window. A worker whose meta has no toolUseId keeps its time-based attribution instead of being dropped (the 0.31.71 per-version test expectation changed for this reason). The five-minute age exemption is kept and documented. When most since-window workers have no spawn row, the check row and `status` show the count ("no spawn row for N of M workers") and a notify-only `spawn-row-gap` flag is raised, so a broken spawn hook is no longer a silent shrink to insufficient-data.
- Fix round, hold guard: a subagent running settings.mjs set or unset is now denied for every option that cancels or weakens a release-watch hold: `release_watch_hold_scope`, `release_watch_hold_minutes`, `release_watch_hold_min_events` and `release_watch_hold_min_n`. The main thread is unchanged. `release_watch` was deliberately left unguarded because it is the changelog scout switch, not a hold control.
- Fix round, denied review rounds: the `denied: true` spawns.jsonl row no longer carries `change_key` (it is derived from the brief, and spawns.jsonl is uploaded when telemetry is on; review-rounds.jsonl keeps it, local only). The scout (`detect.mjs`) and the spawn audit (`checks.mjs`) no longer count a denied row as a spawn. The coverage check still counts it on purpose: it asks whether the guard is recording, and each denial matches a transcript Agent call.
- Fix round, readers: these spawns.jsonl readers now skip a denied review-round row (it is not a spawn): the usage telemetry reader and the release event in usage events, the decision register, the model-mismatch scan, and the release watch (spawn count, active hours, lead-hours). Left alone because a denied row cannot be counted there or the question is whether the guard ran: coverage, the guard-recording check, the hook-outage detector, session churn (no task type), and the tool_use_id lookups.
- Fix round, tests: the hook-outage fixture's `bash-exit.jsonl` rows now use the row shape the bash-exit hook really writes; a denied second review by the lead (`lead-second-review`) is tested like the subagent one.
