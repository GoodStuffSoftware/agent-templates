---
id: a-packaged-app-writes-to-a-private-copy
title: "A process inside a packaged desktop app can write registry keys and profile files to a private copy the system never reads"
scope: [env:windows]
requires: {}
status: active
since: 2026-12-21
provenance: [contrib-2]
corroborated: 1
---
Windows can give a packaged (MSIX) app its own copy of the current user's registry hive and app-data folders. Processes it starts can inherit that view. A write succeeds and reads back fine from inside, while the operating system and other programs never see it.

The incident: a notification sender registered from inside a desktop agent app was invisible, and folders it created under the app-data directory existed only for that app.

**How to apply:**

- For anything the system must see (registrations, autostart entries, shared config), verify from a process outside the app.
- Write user registry values through a system service (the WMI registry provider, under the users hive) and read them back the same way.
- Install shared files in a plain folder under the user profile, not in app data.

Related: [[agent-filesystem-overlay-hides-failed-installs]].
