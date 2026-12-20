---
id: resume-the-same-worker-across-follow-up-rounds
title: Resume the same worker for short follow-ups while its cache is warm; a report is a checkpoint, not the end of the task
scope: [agent-process]
requires: {}
status: active
since: 2026-09-28
provenance: [contrib-2]
corroborated: 2
---
A worker's completion report is a checkpoint. Follow-ups (review findings, a scope change, a live-test failure) go to the worker that holds the design, not a fresh spawn that re-explores. Measured limit: resume only while its cache is warm (under 5 minutes) AND the follow-on is short (about 10 calls or fewer).

**Why the limit:** a continued worker re-reads its whole context every call, about 0.11 (warm) to 0.16 (cold) plan units against 0.06 to 0.07 fresh. A cold resume's first call cost about 8 times a fresh one. Re-discovery was only 1 to 4 percent of the cost.

**How to apply:**

- Brief up front: "your report is a checkpoint; expect follow-ups until I say done."
- Otherwise go fresh, with a short handoff file naming what was found and ruled out.
- A reviewer is never the writer it reviews.

Evidence limit: no matched tasks. Related: [[team-vs-subagent-gate]].
