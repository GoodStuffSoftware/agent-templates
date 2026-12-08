---
id: gate-the-write-not-the-aftermath
title: A check that runs after the thing it gates is decoration — assert before the write, and verify the call ORDER before the deploy
scope: [universal]
requires: {}
status: active
since: 2026-09-07
provenance: [contrib-2]
corroborated: 3
---
A check placed after the write, the commit or the deploy cannot prevent anything; it only reports damage already done.

**Incident:** an auto-resolver for a keep-both changelog merge ran its placement check after writing the file. The check threw, the shell did not stop that branch, and the merge was committed and pushed anyway.

**How to apply:**

- Order is build, assert, write, add, commit, with no commit path reachable past a failed assertion. Assert on the in-memory text: no conflict markers, every conflict line inside the intended section, everything outside it byte-identical to `{{BASE_REF}}`.
- For any new gate in a pipeline, read the invocation chain end to end and RUN it. One gate marked required ran after the deploy step, so it blocked nothing.
- A kill switch only stops what sits below it; read the handler from the top.

Related: [[an-open-ticket-is-not-clearance]].
