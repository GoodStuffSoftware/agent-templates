---
id: a-minifier-can-drop-the-standard-css-declaration
title: A CSS minifier can drop the standard declaration when a hand-written vendor-prefixed twin follows it, so write the standard one only
scope: [stack:css]
requires: {}
status: active
since: 2026-12-28
provenance: [contrib-2]
corroborated: 1
---
A frosted-glass overlay shipped without its blur. The source had `backdrop-filter` followed by a hand-written `-webkit-backdrop-filter`; the production minifier (lightningcss) kept only the prefixed line, at any browser target. `filter` behaved the same. Engines that need the standard name then got nothing. The source looked right in review.

**How to apply:**

- Write only the standard property and set the build's browser targets, so the tool adds prefixes.
- Check the BUILT CSS, not the source: a build-only step that fails when a required declaration is missing keeps the next one out.
- When a style works in source and not in production, grep the built file for the property before debugging the component.

Related: [[grep-the-shipped-artifact-not-the-docs]].
