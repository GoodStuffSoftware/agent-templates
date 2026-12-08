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
A deliberate removal (a service, a job, a check) leaves only an absence, which looks like breakage. The next session restores it as a fix.

**Incident:** a flag was removed as log-noise tidy-up; telemetry for a signed-out population went to zero while every test stayed green.

**How to apply:**

- In the same change, write a note where someone debugging that surface will read it (not only a commit): what was removed, why, what to do instead, how to reverse. Phrase it "if `{{THING}}` is missing from `{{STANDING_SET}}`, that is intentional; do not re-add it."
- Name the controls that already bound the cost (dedup window, sampling rate, rate limit) as the correct target.
- Add a test that fails if the flag is removed.
- Keep a reversible snapshot; list what deliberately stays.
- For data with no source, stamp a typed sentinel rather than deleting.

Related: [[no-stall-decision-protocol]].
