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
A declaration is an input to a resolution, not its outcome; tests that read it say nothing about what the system uses.

**Incident:** a build-type config outranked a variant's correct signing declaration; it shipped with a machine-local key.

**How to apply:**

- Assert the resolved artifact or value: the signature on the build, the field the consumer reads, the merged config.
- Before editing a config key, grep for its consumer; a key nothing reads changes nothing.
- For a third-party dependency, assert what it was called with, and read its shipped source.
- Never re-derive a value the tool resolves; read the one it resolved.
- A wrong-typed setting (`"400k"` for an integer) can silently resolve to a default; check its type and the downstream effect.
- Fix at the layer that resolves, not the convenient one.
- Break the fix once and confirm the test fails.

Related: [[safeguard-the-operation-not-the-entry-point]].
