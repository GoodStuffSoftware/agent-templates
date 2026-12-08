---
id: a-fixed-hostname-mapped-to-a-port-is-not-bound-to-your-app
title: A fixed hostname mapped to a port number serves whichever build holds the port
scope: [universal]
requires: {}
status: active
since: 2026-11-30
provenance: [contrib-2]
corroborated: 1
---
A tunnel or proxy hostname points at a port number, not at your app. Dev servers walk to the next free port, so after a restart another build can take that port and be served under the same name, with no error. A reviewer then judges the wrong build.

**How to apply:**

- Before giving out the URL, map the port to its listening process and that process to its checkout; don't trust a recorded assignment.
- Fetch a file that exists only on your branch through the hostname to prove the build.
- Remember that builds served on one host share its browser storage.

Incident: a reviewer was sent to the usual dev hostname for a feature and got a different branch. See [[verify-actual-bound-url]].
