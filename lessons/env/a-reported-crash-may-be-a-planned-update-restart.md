---
id: a-reported-crash-may-be-a-planned-update-restart
title: A reported crash may be a planned update restart: read the event log before diagnosing
scope: [env:windows]
requires: { os: windows }
status: active
since: 2026-12-14
provenance: [contrib-2]
corroborated: 1
---
On a machine with a history of real crashes, any overnight restart gets called another one.

**How to apply:**

- Before diagnosing, read the System log around the time. Crashes leave Kernel-Power 41, event 6008, a bugcheck or a hardware-error record. A planned restart names the process that asked for it (event 1074).
- Check the date inside each crash report. After an update, the reporting service can re-send old reports, which raises a fresh "recovered from an unexpected shutdown" prompt for a months-old crash.
- If it was an update, the fault to fix is what did not come back: autostart, services, sign-in-only scheduled tasks.

Incident: twice a "crash" on a box with known hardware trouble was the update service restarting it, once with about 160 old reports re-sent the same morning.
