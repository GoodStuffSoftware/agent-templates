# ADR 0013: one hook dispatcher process per event

**Status:** Accepted (2026-12-09). This file holds the part of the decision that guards the worker-thread runner; the rest of the dispatcher design (registry, merge rules, equivalence tests) is described in the headers of the files under Code.
**Date:** 2026-12-09
**Owner:** agent-companion plugin (`plugins/agent-companion/`)
**Code:** `plugins/agent-companion/hooks/dispatch.mjs`, `hooks/lib/dispatch-run.mjs`, `hooks/lib/dispatch-match.mjs`, `hooks/lib/dispatch-merge.mjs`, `hooks/lib/dispatch-spill.mjs`, `hooks/handlers.json`, `tests/dispatch-worker-safety.test.mjs`.

## Decision

Claude Code starts one process per hook event. That process, `hooks/dispatch.mjs`, reads the hook JSON once, picks the rows of `hooks/handlers.json` for the event and runs each handler script in its own worker thread (`hook_dispatch_mode` set to `processes`: its own child process). It merges the replies the way Claude Code merges separate hooks and prints one result.

## Worker entry modules

**The bug.** A worker thread aborts the whole process when it is stopped, by `process.exit()` or `worker.terminate()`, while it runs the body of an entry module that has no top-level await of its own and imports a module that does, directly or through other modules. V8 runs such an entry's body from `SourceTextModule::AsyncModuleExecutionFulfilled`; a termination there trips a check and the process dies with `Check failed: !is_null()` (Node 26) or `Check failed: (location_) != nullptr` (Node 22 and 24), exit code 3 (0x80000003) on Windows, 134 on Linux. The upstream report is [nodejs/node#67550](https://github.com/nodejs/node/issues/67550), with the same assertion reached through `process.exit()` in [nodejs/node#43182](https://github.com/nodejs/node/issues/43182). The V8 fix is on main and, when this was written, not in any 22, 24 or 26 release. A bootstrap shim that loads the handler with `await import()` does not help: it still aborts (tried on Node 26.13.1).

**What it hit.** `hooks/session-delta.mjs` has the shape: no top-level await, and it imports `lib/rules.mjs` and `lib/knowledge-hook-mode.mjs`, which both have one. Every path of it ends in `process.exit(0)`. In threads mode that killed the dispatcher on every SessionStart and every UserPromptSubmit. Run on its own, or in `processes` mode, the script is fine, because `process.exit()` on a main thread is a real exit.

**The rule.** A handler script that has a top-level-await module anywhere under it needs top-level await of its own, or `"isolate": "process"` on every one of its rows in `hooks/handlers.json`. With its own, V8 runs the body as an async function and a stop there is handled. `session-delta.mjs` now starts with `await null;` and a comment that says why.

**The isolate field.** A row may carry `"isolate": "process"`. `dispatch-run.mjs` then starts that row as a child process in every mode. No row needs it today. It is for a handler that cannot be restructured.

**The guard.** No code in the dispatcher can catch the abort, since it kills the process before any JavaScript runs. The guard is a test, `tests/dispatch-worker-safety.test.mjs`. It parses the static import graph of every script in `handlers.json` with V8's own parser (`vm.SourceTextModule#hasTopLevelAwait`, in the child `tests/helpers/tla-graph.cjs`) and fails, naming the script and the modules it reaches, for any script that breaks the rule. The same file runs safe fixture handlers and the real session-delta rows through the dispatcher in threads mode, and runs the unsafe shape once in a child to show that the abort still happens on this Node (it skips itself on a Node that has the fix).

**What stays open.** A `worker.terminate()` from a timeout or deadline that lands while a library with no top-level await of its own, but with an async dependency, is evaluating its body would hit the same check. Those bodies are declarations that run in microseconds, and a terminate fires after 5 s or more, so the guard does not cover it. When a Node release with the V8 fix is the minimum supported one, the rule and the field can go.
