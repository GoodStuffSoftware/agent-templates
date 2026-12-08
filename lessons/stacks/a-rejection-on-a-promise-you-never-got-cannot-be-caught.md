---
id: a-rejection-on-a-promise-you-never-got-cannot-be-caught
title: try/catch cannot catch a rejection on a promise the library never hands you
scope: [stack:web]
requires: { stack: web }
status: active
since: 2026-11-30
provenance: [contrib-2]
corroborated: 1
---
A library can start internal work on a promise it does not return. When that one rejects, a `try`/`await`/`catch` around the public call never sees it: it reaches the global `unhandledrejection` handler and is reported as an application error.

**How to apply:**

- First confirm in the library's source that the rejected promise is detached, not a missing `await` in your code.
- If the failing condition is knowable (for example `navigator.onLine === false`), skip the call and use your fallback.
- The precheck races, because the condition can change after it. In the global handler, ignore only that exact error type and code, never the whole class.

Incident: an SDK identity call rejected inside its own storage transaction while offline. The surrounding catch never fired; a precheck narrowed the window and a one-code filter covered the rest.
