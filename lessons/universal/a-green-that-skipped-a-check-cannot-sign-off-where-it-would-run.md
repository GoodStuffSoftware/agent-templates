---
id: a-green-that-skipped-a-check-cannot-sign-off-where-it-would-run
title: A green run that skipped a check must not satisfy a gate that would have run it
scope: [universal]
requires: {}
status: active
since: 2026-11-30
provenance: [contrib-2]
corroborated: 1
---
Reusing a passing result (a shared signoff, a per-commit CI status, a cache) assumes the earlier run checked what the reusing gate would check. Once any check is conditional on OS, environment or flag, a green from the narrower run is a different result under the same name.

**How to apply:**

- When you make a check conditional, find every consumer of that run's green in the same change.
- A run that skipped checks does not publish the shared signoff, and consumers refuse its green with a named reason.
- Pin both sides with tests: the skip condition, and the refusal to bank it.

Incident: screenshot comparisons were switched off on one OS. A pre-push gate still accepted a green cloud run from that OS as a reason to skip the local suite, which would have left the images uncompared. See [[derived-evidence-cannot-satisfy-a-gate-that-requires-observed-evidence]].
