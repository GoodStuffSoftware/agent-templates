---
id: exit-code-void-when-output-stream-closes
title: A long command's exit code carries no information once something closed its output stream — verify the effect, not the summary
scope: [universal]
requires: {}
status: active
since: 2026-08-10
provenance: [contrib-2]
corroborated: 2
---
A long command whose output stream closes (pipe consumer left, background wrapper) can die after its work looks finished; exit codes mislead both ways.

**Incident:** a push's 12-25 minute gate passed, then the push died on a broken pipe; the ref never moved.

**How to apply:**

- Never read exit 0 as success. Verify at the destination: compare `git ls-remote --heads origin {{BRANCH}}` with `git rev-parse HEAD`; report MATCH or DOES NOT MATCH.
- Gate green, ref unmoved: push again; a tree-hash cache makes it fast.
- Tell: was the result banner printed? Printed, then the transfer died: the remote hung up. No banner: your harness ceiling killed it mid-run.
- Run the slow gate alone, redirected to a file, then push.
- On Windows a script may crash at teardown after printing success; parse the verdict from stdout.

Related: [[verify-at-destination-prove-the-target]], [[green-means-not-broken]].
