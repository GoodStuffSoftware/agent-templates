---
id: a-failing-parallel-spec-may-be-a-victim-of-the-shared-dev-server
title: A spec that fails "randomly" in a parallel suite may be a victim of the shared dev server's dependency re-optimization
scope: [universal]
requires: {}
status: active
since: 2026-10-05
provenance: [contrib-2]
corroborated: 1
---
Parallel end-to-end workers often share ONE dev server. When any spec lazily imports a dependency the server has not bundled yet, it re-optimizes and pushes a full-document reload to every connected page, including specs in other workers that imported nothing. Those specs fail on timing or a missing element, only when scheduled beside the trigger, so they look like flakes.

**How to apply:**

- Before fixing a parallel-only failure, ask: did the document reload mid-test, and did a DIFFERENT worker trigger it? Compare dependency-bundle hashes across one test's network log.
- Pre-declare or pre-warm lazily imported dependencies so discovery finishes before the suite starts.
- Never widen a timeout first ([[widening-a-timing-margin-does-not-remove-a-race]]).
- The reload fires once per server lifetime: failures byte-identical across retries point elsewhere.

**Incident:** a long-press spec cost three sessions under timer, onboarding and reload-call-site theories; the cause was a lazily imported charting library discovered mid-run.
