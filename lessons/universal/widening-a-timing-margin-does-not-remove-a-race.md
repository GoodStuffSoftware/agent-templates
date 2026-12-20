---
id: widening-a-timing-margin-does-not-remove-a-race
title: Widening a timing margin does not remove a race condition
scope: [universal]
requires: {}
status: active
since: 2026-09-28
provenance: [contrib-2]
corroborated: 1
---
A test or feature that waits N ms and assumes a scheduled callback fired is a race when nothing compares elapsed time. A bigger margin buys headroom, not a fix: failures drop at the current load and return once contention outgrows it.

**How to apply:**

- Treat "increase the timeout" as mitigation, never a fix.
- The robust fix compares a timestamp captured at both ends, removing the race outright.
- When a flake recurs after one widening, do not widen again: a failed fix is evidence against the diagnosis, so re-derive it.
- Before concluding the race is real, rule out a mid-test document reload from shared infrastructure ([[a-failing-parallel-spec-may-be-a-victim-of-the-shared-dev-server]]).

**Incident:** a long-press spec's hold was widened (100 ms to 700 ms of slack) and still flaked. The timer-race theory was later re-diagnosed: a shared dev server reloaded the page under parallel workers.
