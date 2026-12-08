---
id: did-not-run-is-a-third-outcome
title: A check that did not run is a third outcome — never fold it into pass, and never let it sit there for months
scope: [universal]
requires: {}
status: active
since: 2026-08-17
provenance: [contrib-2]
corroborated: 3
---
Every check has three outcomes: pass, fail, did-not-run. "No failures" is also what a suite that executed nothing reports.

**Incident:** a live suite that skipped every test reported green, and a channel missing its credential counted as verified. When dormant channels finally ran, they showed defects immediately.

**How to apply:**

- Make the verdict require every check to have reported pass.
- Separate "cannot run here" (did-not-run) from "ran and failed"; never report the first as a failure either.
- Split did-not-run into not-applicable (not requested) and blocked (requested, could not run); keep blocked visible.
- Record any accepted gap in writing, with its reason.
- Carry the reason into the verdict.
- Treat a long-dormant check as unverified code and exercise it.
- Gate credentialed steps on the credential being present and emit a notice, but keep checkout and install unconditional.

Related: [[assert-the-guard-saw-something]], [[match-instrument-to-failure-class]], [[green-means-not-broken]], [[assert-the-resolved-value-not-the-declaration]].
