---
id: write-merge-rules-from-real-samples
title: "Do not write merge or reconciliation rules for inputs you have never seen: ship add-only and hold the rest"
scope: [universal]
requires: {}
status: active
since: 2026-12-21
provenance: [contrib-2]
corroborated: 1
---
Rules for combining updates, corrections and refunds of the same record depend on how the real messages look. Written from imagination, they pass review and still corrupt data in some arrival order.

The incident: an email importer went through four rounds of rules for combining several messages about one order, and each stored wrong data in some sequence, before any real message had been read.

**How to apply:**

- First version only adds records; it never changes or deletes one.
- Hold anything ambiguous (updates, refunds) for a person, visibly.
- After the first real run, write rules only for the cases that actually occurred, using those samples as fixtures.
- Repeated review rounds that each find a new bad sequence are the signal to stop and collect data.

Related: [[gate-review-rounds-on-blocking-findings-not-round-count]].
