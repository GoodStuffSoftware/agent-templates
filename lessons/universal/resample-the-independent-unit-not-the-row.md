---
id: resample-the-independent-unit-not-the-row
title: "An uncertainty range built from correlated rows is far too tight: resample the independent unit"
scope: [universal]
requires: {}
status: active
since: 2026-12-21
provenance: [contrib-2]
corroborated: 1
---
Rows from the same week, session or user move together. Resampling rows as if each were independent produces a narrow range that looks trustworthy.

The incident: an automatic weekly refit trusted a range a few percent wide and changed a setting. Resampling whole weeks gave a range several times wider than the change, so the data could not support it.

**How to apply:**

- Name the unit that varies independently (week, session, account) and bootstrap over that.
- Check the range against held-out units before an automated job acts on it.
- Let an automatic writer apply a change only when the honest range excludes the current value.

Related: [[agreement-between-agents-who-share-a-method-is-one-observation]], [[calibrate-a-bound-against-the-real-distribution]].
