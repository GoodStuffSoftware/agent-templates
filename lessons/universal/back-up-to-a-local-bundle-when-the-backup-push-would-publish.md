---
id: back-up-to-a-local-bundle-when-the-backup-push-would-publish
title: When a push gate refuses a backup ref, back up to a verified local bundle, not around the gate
scope: [universal, stack:git]
requires: {}
status: active
since: 2026-12-14
provenance: [contrib-2]
corroborated: 1
---
A "push a backup ref before deleting" rule collides with a leak scan when the old branch holds private content. Bypassing the scan publishes it.

**How to apply:**

- Write the refs to a local bundle outside the repo: `git bundle create {{PATH}}.bundle {{BRANCH}}...`
- Run `git bundle verify {{PATH}}.bundle`, and confirm with `git bundle list-heads` that each branch and tip is listed, before deleting anything.
- Record the bundle path and the restore command: `git fetch {{PATH}}.bundle refs/heads/{{BRANCH}}:refs/heads/{{BRANCH}}`.
- A bundle is one local copy: keep it somewhere that is itself backed up.
- A bundle does not satisfy a guard that requires a pushed backup ref: get an explicit exception.

Incident: a cleanup of old branches on a public repo had 52 backup pushes refused for private names and paths. One verified bundle backed them all up with nothing published.

Related: [[a-state-tool-answers-about-its-own-clone]], [[promoter-strategy-must-match-target-history]], [[guard-hooks-deny-teach-ack]].
