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
