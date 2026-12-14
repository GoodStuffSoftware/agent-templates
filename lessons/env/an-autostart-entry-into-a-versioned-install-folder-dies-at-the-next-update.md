---
id: an-autostart-entry-into-a-versioned-install-folder-dies-at-the-next-update
title: An autostart entry that points into a versioned install folder dies at the next update
scope: [env:windows]
requires: { os: windows }
status: active
since: 2026-12-14
provenance: [contrib-2]
corroborated: 1
---
Packaged apps install under a folder named for their version. An autostart value or shortcut holding that full path works until the app updates, then silently starts nothing.

**How to apply:**

- Point autostart at a version-free identity: a launch by the app's ID through the shell (`explorer.exe shell:AppsFolder\{{APP_ID}}`) or a launcher that resolves the current install.
- An agent running inside a packaged app may have its per-user registry and app-data writes redirected to a private copy that Windows never reads. Make autostart changes from outside the package, and verify them there.
- Prove the fix with a real restart.

Incident: after an overnight update restart an app stayed down for over 13 hours, because its startup value named a version folder that no longer existed.
