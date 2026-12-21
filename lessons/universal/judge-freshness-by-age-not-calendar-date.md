---
id: judge-freshness-by-age-not-calendar-date
title: "Judge whether an input is fresh by its age, not by whether it carries today's date"
scope: [universal]
requires: {}
status: active
since: 2026-12-21
provenance: [contrib-2]
corroborated: 1
---
A check such as "the payload is from today's UTC date" fails for any job that runs after that day boundary, although the payload is only hours old. The job then redoes work, or rejects good input.

The incident: a fallback task checked an upstream run's output against today's date. The upstream run often finished before midnight UTC and the check ran after it, so the task rewrote output that had already been used.

**How to apply:**

- Compare timestamps: fresh means younger than a stated maximum age, set from the producer's schedule plus margin.
- Before changing the threshold, replay the old and new rule over recorded days.
- Check what the relaxed rule lets downstream steps do; a publish step may still require today's date.

Related: [[bucket-by-the-other-systems-calendar]] (reconciliation, where calendar days do matter).
