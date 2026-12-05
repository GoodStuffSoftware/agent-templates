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
On a long command, a closed output stream (a pipe consumer that left, or a background wrapper) makes it die after its work looks finished, and exit codes mislead both ways.

**Incident:** a push ran a 12-25 minute pre-push gate to green, then died on a broken pipe. The gate passed and the ref never moved.

**How to apply:**
- Never read exit 0 as success or a broken-pipe exit as failure. Verify at the destination: compare `git ls-remote --heads origin {{BRANCH}}` with `git rev-parse HEAD` and report MATCH or DOES NOT MATCH.
- If the gate was green but the ref did not move, just push again; a tree-hash cache makes the retry fast.
- Redirect long commands to a file; run the slow gate alone, then push.
- On Windows, a script may crash at teardown after printing success; parse the verdict from stdout.

Related: [[verify-at-destination-prove-the-target]], [[green-means-not-broken]].
