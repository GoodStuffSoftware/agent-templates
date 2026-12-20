---
id: heartbeat-over-time-box
title: Abort on actual blockers, not elapsed wall-clock time
scope: [agent-process]
requires: {}
status: active
since: 2026-06-12
provenance: [contrib-2]
corroborated: 4
---
Ask workers to report at natural phase transitions and before blocking calls, not at wall-clock intervals. Wall-clock aborts ("stuck for 5 minutes") fire on slow-but-progressing work (builds, uploads, suites). Abort on real blockers: an unresolvable error, a repeated denial, a missing prerequisite. Leave time estimates out of briefs; they bias scope.

**How to apply:**

- Use progress markers (log lines) for long child processes, not a fixed timeout.
- Never time-box provisioning below its real cost: a two-minute timeout killed a workspace's post-checkout hook, leaving a dependency built empty. Five later failures were misread as unrelated.
- A worker message is not free: it woke an idle lead 68 percent of the time, about 0.09 plan units a wake (one fleet). Brief: "message the lead only when blocked or needing a decision; your final message is the report." Use a progress file for the rest.
