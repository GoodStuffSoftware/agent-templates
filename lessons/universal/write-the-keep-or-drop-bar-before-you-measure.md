---
id: write-the-keep-or-drop-bar-before-you-measure
title: "Write down the number that decides keep or drop before you run the measurement"
scope: [universal]
requires: {}
status: active
since: 2026-12-21
provenance: [contrib-2]
corroborated: 1
---
Once a result is on screen, almost any number can be argued as good enough. Fix the decision rule first: the measure, the threshold, and what each side of it means.

The incident: a proposed hook had a minimum saving written down before the first query. A replay of real records came in below it, so the hook was not built, although the builder's earlier estimate had looked worth having.

**How to apply:**

- Record measure, threshold and both outcomes in the decision log before the first query.
- Prefer a replay of recorded real cases over an estimate.
- Test on cases the builder has not seen; a builder's own test set is not independent.
- If the range is wide or the sample small, say so beside the verdict and name the rerun that would change it.

Related: [[a-test-written-from-the-fix-agrees-with-itself]], [[calibrate-a-bound-against-the-real-distribution]].
