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
