# ADR 0015: CPU rate control for leases

**Status:** Accepted (2026-12-10)
**Date:** 2026-12-10
**Owner:** agent-companion plugin (`plugins/agent-companion/`)
**Code:** `plugins/agent-companion/scripts/lib/win-proc.mjs` (`jobrate`), `scripts/ci-budget.mjs` (`track`), `scripts/lib/live-capacity.mjs` (`overDeclared`, `hardCapRate`), `scripts/lib/queue-alerts.mjs`.

## Context

A lease declared at 1 box unit ran a 415-file `node --test` at node's default concurrency and measured about 13 cores on a 32-core machine that was already full. [ADR 0014](0014-lease-overage-and-outside-load.md) made overage visible but left it uncharged and unenforced. Each lease already has a Job Object, which can carry a CPU rate.

## Options

| Option | What it does | Problem |
|---|---|---|
| Flag only | An alert when a warm lease is over 2x its size and 4 or more cores over. | Nothing slows the overrun. |
| Weight | While over, the lease's job gets CPU weight 1 of 9; back to 5 when under. | Acts only under contention; how strongly it yields to processes outside any job is undocumented. |
| Hard cap | The job is capped at declared plus slack. | Every thread stops for the rest of the interval: flaky timing tests, and longer holds that the stuck and max-hold rules misread. |

## Decision

Flag always; weight on Windows by default (`rules.cpu.rateControl: "weight"`); hard cap only when set to `"hard"`. Off Windows, flag only.

A warm lease is over when its busiest recent sample is more than twice its declared size and at least 4 cores above it. It is restored after two further samples that are not over. Because the busiest sample is taken over the last four, a lease that goes quiet is restored about six ticks later. A refused rate request is logged and the lease runs on at its current rate.

## Consequences

- An overrunning lease yields to other work when the machine is full and runs freely when it is not.
- Status and alerts name the action taken (`demoted (weight 1)`, `capped at N cores` or `flagged only`).
- No new timer, process or window: the decision runs in the tracking tick that already exists.
- An old cached helper that does not know `jobrate` fails soft: the lease is flagged only until the helper recompiles.
- Reversal: set `rateControl` to `"off"`; the helper then sends no rate request.

## Amendment 2026-12-12: sustained overuse only

**Problem.** The rule above judged the busiest of the last four samples. One burst (a test runner's startup, a build step) put the lease over for four ticks, then two more were needed to restore it, about 150 s. On one machine, of 247 alerts opened between 2026-12-10 and 2026-12-12, 61 had a measured use at or under the declared size when they opened and 83 at or under twice it. 112 were demoted and 135 flagged only. The median alert stayed open 116 s, the 90th percentile 155 s and the longest 35 min. Per-run history (`usage.jsonl`) agrees: of 340 runs whose maximum crossed the limit, 47 had a 90th percentile that did not.

**Rule now.**

- A lease is flagged or demoted only when its last two samples are both past the limit (more than twice declared and at least 4 cores above it). Two samples is the shortest definition that ignores a single burst: each sample already averages one tick (about 25 s), so overuse has to last about 50 s. Per-run history keeps no individual samples, so a longer window is not supported by the data; it can be raised with `sustainN` in the live-capacity settings if bursts of two ticks turn out to matter.
- A lease whose newest sample is at or under its declared size is never newly flagged.
- A flagged lease is released at the first sample at or under its declared size, which restores the neutral weight on that tick. While it stays above declared, it is held as long as the newest sample alone is past the limit, and released after two samples that are not.
- The alert records the figure that triggered it next to the current one: `ran at 21.5 cores (declared 8), now 1.4`.

Off Windows, and with `rateControl` set to `"off"`, behaviour is as before: flag and alert only, no rate request. The `hard` mode uses the same decision.

## Amendment 2026-12-12: alerts say what happened and reach sessions only when someone must act

**Problem.** Of 135 alerts that read "flagged only" on Windows, most were a reporting race: the rate request is asynchronous, the usage sidecar was written before the answer, and the opening row was never corrected. A refusal's reason went only to the wrapper's log. Two processes checking at the same moment could both pass the re-read and write a duplicate opening row (4 of 247) or resolved row (2). Alerts for runs of a known class reached every session although the owner could do nothing about them.

**Rule now.**

- The answer to a rate request is written to the lease's `.use` file (`rate`, or `rateErr` clipped to 80 characters), but only while the lease is live and only if it answers the newest request. While a request is out, `.use` carries `ratePend`. The reason is also added to the run's usage row. The alert reads `demoted`, `demotion pending` or `not demoted: <reason>`; `flagged only` is kept for rate control off and for non-Windows. The wrapper marks the pending state because a reader of the ledger cannot tell a missing answer from a request never made.
- One writer at a time: a check takes `alerts-state.lock` with an exclusive create around its read, write and append. A holder's lock is never waited for: the checker skips its turn. A lock older than 10 s is a crash and is broken. This replaces the re-read after the build, which left a window.
- An over-declared alert for a run with a class is `quiet` while busy cores are not above `overloadThreshold` (and with no cpu figure): `status` lists it, the session line does not. Without a class, or when overloaded, it reaches sessions. `alerts.jsonl` records every row.

Reversal: revert the change. The extra `.use` and state fields are ignored by older readers.
