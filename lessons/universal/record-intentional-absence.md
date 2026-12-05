---
id: record-intentional-absence
title: Record a deliberate removal where the next session will look, or someone restores it as a fix
scope: [universal]
requires: {}
status: active
since: 2026-07-27
provenance: [contrib-2]
corroborated: 3
---
A deliberate removal (a service from autostart, a job from a scheduler, a check from a pipeline) leaves only an absence, which looks like breakage. The next session restores it as a fix.

**Incident:** a flag was dropped at its call sites as log-noise tidy-up; it zeroed telemetry for a whole signed-out population while every test stayed green.

**How to apply:**
- In the same change, write a note where someone debugging that surface will read it (operational notes or agent memory, not only a commit or ledger): what was removed, why, what to do instead, and how to reverse. Phrase it as "if `{{THING}}` is missing from `{{STANDING_SET}}`, that is intentional; do not re-add it."
- Keep a reversible snapshot and name it; list what deliberately stays.
- For data with no source, stamp a typed sentinel rather than deleting.

Related: [[no-stall-decision-protocol]].
