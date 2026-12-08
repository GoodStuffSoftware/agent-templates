---
id: warm-a-shared-download-once-before-parallel-workers-boot
title: Fetch a download-on-first-use tool once, before parallel workers boot
scope: [universal]
requires: {}
status: active
since: 2026-11-30
provenance: [contrib-2]
corroborated: 1
---
A tool that downloads its runtime on first use works on a warm machine and can fail on a cold one: several parallel workers start the download together, each inside a startup timeout sized for a warm boot. It shows up on fresh runners and after a tool version change, and a retry often passes, so it reads as flakiness.

**How to apply:**

- In the suite's global setup, download each such artifact once, one at a time, before any worker starts.
- A fresh-environment preflight step helps, but keep the fix in the setup so every cold machine gets it.
- Don't rely on a boot retry or a wider timeout: both hide the contention.

Incident: parallel end-to-end workers fetched an emulator archive on a fresh cloud runner and the first attempt failed at boot. See [[a-default-timeout-shorter-than-cold-start-manufactures-flakes]].
