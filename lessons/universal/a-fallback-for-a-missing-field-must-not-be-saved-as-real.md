---
id: a-fallback-for-a-missing-field-must-not-be-saved-as-real
title: A fallback for a missing field must not be saved back as the real value
scope: [universal]
requires: {}
status: active
since: 2026-11-30
provenance: [contrib-2]
corroborated: 1
---
When a load path finds a field absent and substitutes an estimate, the next save must not record the substitute's empty default as if it were real. An absent field means "unknown, keep estimating"; a saved empty collection means "known: none". Once a save turns the first into the second, the next load takes the exact path with wrong data.

**How to apply:**

- Keep "unknown" distinct through load and save: leave the field absent until it is really known.
- Bound the estimate by what is possible (never below zero, never above the limit on what it counts).
- Test two cycles, not one: load without the field, save, load again.

Incident: a resume with no record of assisted moves used a fallback count, then saved an empty set. The next resume trusted it and credited assisted moves to the user.
