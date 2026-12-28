---
id: a-verify-verdict-can-predate-the-change
title: A verification tool can answer from its cache, so check when the verdict was computed before quoting it after a change
scope: [universal]
requires: {}
status: active
since: 2026-12-28
provenance: [contrib-2]
corroborated: 1
---
Right after a successful deploy, three calls to a release-verification tool all returned a red verdict computed BEFORE the deploy. It still showed the old version and two checks as not run. The deploy's own verify step had already passed.

**Why:** a stale red raises a false alarm or reads as a failed release. A stale green hides a real failure, which is worse.

**How to apply:**

- Read the verdict's computed-at time and cache flag first. If it is older than the change, it says nothing about the change.
- Calling again is not a refresh if the cache has not expired: force a recompute, or quote a check that ran after the change and say the standalone verdict was stale.
- When you build such a tool, have a deploy invalidate the cached verdict and print its age.

Related: [[a-green-deploy-is-not-a-live-feature]], [[a-version-bump-does-not-invalidate-every-cache]].
