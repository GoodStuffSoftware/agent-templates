---
id: ask-the-interpreter-what-changed-instead-of-pattern-reading-the-source
title: To learn what a change does, ask the system that interprets it instead of pattern-reading the source
scope: [universal]
requires: {}
status: active
since: 2026-12-14
provenance: [contrib-2]
corroborated: 1
---
A gate or test picker that reads change text with regular expressions must know every statement form. Each form it misses is a silent skip.

**How to apply:**

- If a real engine for the language is cheap to run, apply the old and new versions to throwaway instances and compare the resulting state (for a database: the two catalogs).
- The same applies to configs, schemas and build graphs: compare the resolved output, not the source diff.
- A state comparison sees only what it snapshots. List what that leaves out (data changes, runtime settings) and treat those as unknown, which selects more, never less.

Incident: three reviews in a row found statement forms a pattern-based migration reader misread (several names in one statement, an edited role switch). Each would have skipped a test that breaks.

Related: [[prove-a-changed-file-classifier-on-a-real-branch]], [[classify-by-the-import-graph-and-fail-closed-on-unknown-shapes]].
