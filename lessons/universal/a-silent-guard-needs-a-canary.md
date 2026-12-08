---
id: a-silent-guard-needs-a-canary
title: A guard whose success signal is the absence of events needs a canary — sustained zero is ambiguous, not good news
scope: [universal]
requires: {}
status: active
since: 2026-08-31
provenance: [contrib-1, contrib-2]
corroborated: 3
---
A guard measured by non-events (denials, violations, alerts) reads zero both when it works and when it stopped matching.

**Incident:** enforcement hooks keyed on tool names that changed between platform versions matched nothing, allowed everything, and showed zero denials, exactly what a well-behaved team also shows.

**How to apply:**

- Ship a canary: a scheduled probe that commits a known violation and asserts the guard fired, with the denial's content checked. Run it after every platform or dependency upgrade.
- A sustained zero triggers the canary; it never closes the ticket.
- Before concluding a collection path is broken, list its deliberate suppressors (excluded IPs, environment gates, consent, identity requirements) and choose a probe that evades them.
- Before reporting "no errors in X", enumerate what actually reaches X: classify every catch block as captured, user-visible only, or swallowed.
Related: [[fail-open-on-the-action-never-on-the-record]], [[grep-the-shipped-artifact-not-the-docs]], [[assert-the-guard-saw-something]].
