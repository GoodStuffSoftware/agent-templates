# ADR 0013: one hook dispatcher process per event

**Status:** Accepted (2026-12-09). This file holds the parts of the decision that guard the worker-thread runner (worker entry modules, a stuck worker, the abort trace); the rest of the dispatcher design (registry, merge rules, equivalence tests) is described in the headers of the files under Code.
**Date:** 2026-12-09
**Owner:** agent-companion plugin (`plugins/agent-companion/`)
**Code:** `plugins/agent-companion/hooks/dispatch.mjs`, `hooks/lib/dispatch-run.mjs`, `hooks/lib/dispatch-match.mjs`, `hooks/lib/dispatch-merge.mjs`, `hooks/lib/dispatch-spill.mjs`, `hooks/handlers.json`, `tests/dispatch-worker-safety.test.mjs`, `tests/dispatch-sync-calls.test.mjs`, `tests/helpers/tla-graph.cjs`.

## Decision

Claude Code starts one process per hook event. That process, `hooks/dispatch.mjs`, reads the hook JSON once, picks the rows of `hooks/handlers.json` for the event and runs each handler script in its own worker thread (`hook_dispatch_mode` set to `processes`: its own child process). It merges the replies the way Claude Code merges separate hooks and prints one result.

## Worker entry modules

**The bug.** A worker thread aborts the whole process when it is stopped, by `process.exit()` or `worker.terminate()`, while it runs the body of an entry module that has no top-level await of its own and imports a module that does, directly or through other modules. V8 runs such an entry's body from `SourceTextModule::AsyncModuleExecutionFulfilled`; a termination there trips a check and the process dies with `Check failed: !is_null()` (Node 26) or `Check failed: (location_) != nullptr` (Node 22 and 24), exit code 3 (0x80000003) on Windows, 134 on Linux. The upstream report is [nodejs/node#67550](https://github.com/nodejs/node/issues/67550), with the same assertion reached through `process.exit()` in [nodejs/node#43182](https://github.com/nodejs/node/issues/43182). The V8 fix is on main and, when this was written, not in any 22, 24 or 26 release. A bootstrap shim that loads the handler with `await import()` does not help: it still aborts (tried on Node 26.13.1).

**What it hit.** `hooks/session-delta.mjs` has the shape: no top-level await, and it imports `lib/rules.mjs` and `lib/knowledge-hook-mode.mjs`, which both have one. Every path of it ends in `process.exit(0)`. In threads mode that killed the dispatcher on every SessionStart and every UserPromptSubmit. Run on its own, or in `processes` mode, the script is fine, because `process.exit()` on a main thread is a real exit.

**The rule.** A handler script that has a top-level-await module anywhere under it needs top-level await of its own, or `"isolate": "process"` on every one of its rows in `hooks/handlers.json`. With its own, V8 runs the body as an async function and a stop there is handled. `session-delta.mjs` now starts with `await null;` and a comment that says why.

**The isolate field.** A row may carry `"isolate": "process"`. `dispatch-run.mjs` then starts that row as a child process in every mode. No row needs it today. It is for a handler that cannot be restructured.

**The guard.** No code in the dispatcher can catch the abort, since it kills the process before any JavaScript runs. The guard is a test, `tests/dispatch-worker-safety.test.mjs`. It parses the static import graph of every script in `handlers.json` with V8's own parser (`vm.SourceTextModule#hasTopLevelAwait`, in the child `tests/helpers/tla-graph.cjs`) and fails, naming the script and the modules it reaches, for any script that breaks the rule. The same file runs safe fixture handlers and the real session-delta rows through the dispatcher in threads mode, and runs the unsafe shape once in a child to show that the abort still happens on this Node (it skips itself on a Node that has the fix).

**What stays open.** A `worker.terminate()` from a timeout or deadline that lands while a library with no top-level await of its own, but with an async dependency, is evaluating its body would hit the same check. Those bodies are declarations that run in microseconds, and a terminate fires after 5 s or more, so the guard does not cover it. When a Node release with the V8 fix is the minimum supported one, the rule and the field can go.

## A stuck worker

**The problem.** A handler that calls `spawnSync`, `execSync` or another blocking native call and outlives its row timeout cannot be stopped: `worker.terminate()` does not interrupt the call. The dispatcher still answers at its self-deadline with what the other handlers produced, but `process.exit()` joins every worker thread, so the process then waits for the stuck one. Measured on Windows with Node 26: a handler that runs a 30 s child under a 2 s row timeout, next to a handler that denies, kept the process open for 30.4 s with exit code 0, and `process.reallyExit()` waited just as long. Claude Code waits for the hook process to end, so a stuck handler held up the tool call until the process ended.

**The primary defence is a test.** `tests/dispatch-sync-calls.test.mjs` walks the import graph of every handler script in `hooks/handlers.json` and fails for any `spawnSync`, `execSync` or `execFileSync` call that does not pass a `timeout` below the shortest timeout of the rows that reach it, unless every one of those rows has `"isolate": "process"`. It reads literal timeouts and constants; a call whose bound it cannot read is a failure with the file and line. The scan follows imports, which is wider than what a handler calls, so a call that sits in a reached file but that no hook path runs (a command-line tool that shares a library file with a handler) is in an allow list in the test, keyed by file and function with the reason, and the test fails when an entry goes stale or its stated bound stops holding. Every site reachable today is already bounded, so the scan changed no handler. No cap in the worker preload was needed: the scan sees every call site, and a preload cap would have hidden an unbounded call instead of fixing it.

**The last resort is a forced exit.** `hooks/dispatch.mjs` writes the reply and waits until it is handed to the OS. If a worker thread is still alive after a grace period of 700 ms (`FORCE_EXIT_GRACE_MS`, which also covers the dispatcher's own timing rows), it ends the process with `process.kill(process.pid, 'SIGKILL')`. A kill is the only in-process exit that does not join the threads: on Windows it returned in about 0.6 s. A run with no live worker still ends with `process.exit()`. Measured with the same fixture after the change: the reply arrived whole (300 KB in the test) and the process ended about 0.7 s later, at 4.8 s instead of 30.4 s. A child the stuck handler started keeps running until it ends by itself; the dispatcher does not track it.

**Why the exit code is 1, and why that is safe.** A kill ends with the platform's kill code (1 on Windows, 137 elsewhere), never 0 or 2. The hooks reference ([code.claude.com/docs/en/hooks](https://code.claude.com/docs/en/hooks), "Exit code output", the row for a JSON object that passes schema validation, column "Any other exit code") says: "Success. Claude Code ignores the exit code, and the fields alone decide." So the reply already on stdout keeps every guard's decision, including a deny. The only exit-2 verdict that ever came from a handler would be a handler that exited 2 with no JSON, and no handler does that; if one ever does, the forced exit would turn it into code 1, so such a handler needs `"isolate": "process"`.

**The `onFailure` caveat.** The same page adds that for hooks with `"onFailure": "block"` "the run counts as a failure instead", and a failure there blocks the action (a command that fails to start, an exit code other than 0 or 2, a timeout, or invalid output). A dispatcher entry with that field would turn every forced exit into a blocked tool call. No entry in `hooks/hooks.json` sets it, and `tests/dispatch-worker-safety.test.mjs` fails if one does. Anyone who wants a blocking dispatcher entry has to choose between that and the forced exit.

**Rejected.**

| Option | Why not |
|---|---|
| `process.exit()` or `process.reallyExit()` with the stuck thread | Both wait for the thread (30 s measured). |
| A supervisor process that starts the dispatcher and ends when the reply is read | About 125 ms of extra start-up per event, on every event, to cover a case the scan already prevents. |
| A preload that wraps `spawnSync` in every worker | It hides an unbounded call instead of showing it, and misses other blocking calls (sync file reads on a dead network path). |

## The abort trace

A dispatcher that dies without running any JavaScript (the V8 abort above, a kill by the harness or the user) used to leave nothing behind, so a lost hook was invisible. Each dispatcher now writes a small marker file, `telemetry/dispatch-inflight/<pid>-<ms>.json` in the state directory (event, tool, call, session, handler ids, mode), before it starts the handlers, and removes it once the reply is flushed. After its own reply, the next dispatcher looks at the markers of others: one whose process is gone (and older than 2 s, in case it is still exiting), or older than 2 minutes, becomes a `hook-timing.jsonl` row `{ hook: "dispatch-aborted", via: "dispatch", outcome: "aborted" }` and the file is removed. `node scripts/hook-timing.mjs` counts these under their outcome. The sweep runs after the reply, so only the marker write is on the path of a hook; its cost is in the table below. A forced exit is not an abort: its marker is already cleared and its dispatch row carries `forced: true`.

| Step | Median | p95 | Max |
|---|---|---|---|
| Marker write (12 handlers, before the handlers start) | 0.4 ms | 0.8 ms | 1.4 ms |
| Marker removal (after the reply) | 0.15 ms | 0.35 ms | 0.7 ms |

These are in-process timings over 500 runs on Windows (Node 26), the first of each batch included. Tests: `tests/dispatch-worker-safety.test.mjs` runs a dispatcher that kills itself mid-run and checks the aborted row, and unit-tests the sweep.

**Top-level `process.exit` in a library.** The abort above can also be reached when a library module imported by a handler runs `process.exit()` at the top level, because that stops the worker while the module graph is still being evaluated. `tests/helpers/tla-graph.cjs` now also lists, for every handler script, the modules reachable by a literal relative import (static or dynamic) with such a statement. One exists: `hooks/lib/context.mjs`, whose last top-level line exits when the process is a reviewer session running a hook that is switched off for reviewers. The dispatcher does not start those hooks in a reviewer session (`REVIEWER_OFF_HOOKS`), so the guard never ends a worker there. The test allows exactly that line, and fails for any other top-level exit or when the line goes away.
