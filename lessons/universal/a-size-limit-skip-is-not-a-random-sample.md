---
id: a-size-limit-skip-is-not-a-random-sample
title: "A reader that skips what exceeds its size limit reports a biased number or a false absence: count what it skipped"
scope: [universal]
requires: {}
status: active
since: 2026-12-21
provenance: [contrib-2]
corroborated: 1
---
Readers cap what they open: a file-size limit, a last-N-bytes window. What falls outside is the unusual part, so the result is biased, and "not found" means "unknown".

Two incidents: a usage calibration skipped the very large transcripts and fitted a weight far too low; a guard that read only the tail of a log found no model name when one huge record filled the window, and let the call through.

**How to apply:**

- Make the reader report what it skipped or truncated, and show that beside the result.
- When a window holds no match, widen it before deciding; a gate treats a still-empty result as cannot-determine.
- Before acting on a fitted number, rerun it with the limit removed.

Related: [[never-aggregate-over-an-unpaginated-fetch]], [[an-absence-is-evidence-only-if-the-window-could-have-produced-one]].
