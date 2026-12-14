---
id: approve-a-script-by-fingerprint-not-by-scanning-its-text
title: A gate that must know what a script does should pin a reviewed fingerprint, not scan the text
scope: [universal]
requires: {}
status: active
since: 2026-12-14
provenance: [contrib-2]
corroborated: 1
---
Proving from its text that a script never starts something heavy or dangerous is an arms race: indirection, variables and called scripts all get past a scanner.

**How to apply:**

- A person or agent reads the files, then records their names and hashes.
- While the hashes match, the lighter rule applies. Any change falls back to the strict rule until re-approved.
- Cover the files the script calls, not only the entry point.
- Choose this only where a wrong approval is cheap, and keep strict as the default for anything unlisted.

Incident: a review found six ways past a scanner that decided whether a push hook ran end-to-end tests. A stricter one grew to 690 lines and still could not judge two of its three target hooks.

Related: [[classify-by-the-import-graph-and-fail-closed-on-unknown-shapes]].
