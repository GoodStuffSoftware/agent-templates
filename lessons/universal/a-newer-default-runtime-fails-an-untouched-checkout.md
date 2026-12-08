---
id: a-newer-default-runtime-fails-an-untouched-checkout
title: When many tests fail on an untouched checkout, check the machine's default runtime version before calling them regressions — pin the runtime per command, never switch it machine-wide
scope: [universal]
requires: {}
status: active
since: 2026-12-07
provenance: [contrib-2]
corroborated: 1
---
A machine's default runtime can move to a newer major than the project was tested on; new built-in globals can shadow the test environment's stand-ins (a built-in storage global replacing a simulated browser's), failing a cluster of tests on code nobody touched.

**Trigger:** a failure cluster sharing one API that also appears on the base branch.

**How to apply:**

- Print the runtime version and run the same tests on an untouched base checkout before debugging a "regression". Same failures = environmental; record the list once for every worker.
- Re-run under the known-good runtime by prefixing PATH with its full install path for that one command. Never use a version manager's global switch: it changes every concurrent session on the box.
- Porting the code to the new runtime is separate, tracked work.

Incident: a builder burned its context chasing 35 such failures.
