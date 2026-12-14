---
id: a-setting-that-hides-a-signal-must-hide-everything-derived-from-it
title: A setting that hides a signal must hide everything derived from it
scope: [universal]
requires: {}
status: active
since: 2026-12-14
provenance: [contrib-2]
corroborated: 1
---
When a mode hides feedback (right or wrong, score, status), list every output computed from the hidden value: totals, sounds, locks, auto-advance, completion events, and what is restored after a reload. Each one can give the answer away.

**How to apply:**

- Search every reader of the hidden value, not only the component that draws it.
- Make derived outputs depend on what the user can see (field filled), not on the truth (field valid).
- Test the pair: with the setting on, a right and a wrong action must look identical, including after a reload. Then turn it off and check the true values appear.

Incident: an interactive exercise hid its error marks, but a stalled counter, locked correct fields, auto-advance and a completion sound still showed which entries were wrong. Removing the penalty alone fixed only one of them.
