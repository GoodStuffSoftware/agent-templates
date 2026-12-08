---
id: scope-a-broken-finding-to-the-measured-path
title: Record what you measured, not what it implies about the category — scope every finding to the path you actually touched
scope: [universal]
requires: {}
status: active
since: 2026-08-03
provenance: [contrib-2]
corroborated: 5
---
An instrument sees only the path it was built for. A second path that works shows up as silence in the first path's log, and a wrong scope closes the question where a wrong answer invites correction.

**Incident:** zero successful deliveries in a push-dispatch log was read as "capability dead fleet-wide", while a pull path that cannot appear in that log worked fine.

**How to apply:**

- Say "broken via `{{PATH}}`", never "broken". Write MEASURED (tool, version, behaviour) apart from INFERRED (untested).
- Name the places you searched before publishing a negative.
- Check for a working path before encoding a negative as data (`reachable: false`).
- Confirm negatives from the consumer side ([[verify-at-destination-prove-the-target]]).
- When the evidence is narrower than the claim, narrow the sentence: "closed within `{{DIRECTORY}}`; unverified elsewhere".
- Scope a run-history query to the leg it measures.

Related: [[proxy-mediated-liveness-measures-the-proxy]].
