---
id: assert-the-resolved-value-not-the-declaration
title: Assert the value the system resolves, not the one you declared — precedence rules, unread flags, and unforwarded arguments live in the gap
scope: [universal]
requires: {}
status: active
since: 2026-08-17
provenance: [contrib-2]
corroborated: 5
---
A declaration is an input to a resolution, not its outcome. Tests that read the declaration say nothing about what the system uses.

**Incident:** a build variant declared the right signing identity, but a build-type config outranked it and the variant shipped signed with a machine-local key. Every test pinned the declaration.

**How to apply:**
- Assert the resolved artifact or value: the signature actually on the build, the field the consumer reads, the merged effective config.
- Before editing a config key, grep for its consumer; a key nothing reads changes nothing.
- For a third-party dependency, assert what it was called with, and read its shipped source.
- A wrong-typed setting (`"400k"` for an integer) can silently resolve to a default. Check type against schema and verify the downstream effect.
- Break the fix once and confirm the test fails.

Related: [[safeguard-the-operation-not-the-entry-point]].
