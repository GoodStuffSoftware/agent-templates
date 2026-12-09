# ADR 0014: lease overage and outside load

**Status:** Accepted (2026-12-09)
**Date:** 2026-12-09
**Owner:** agent-companion plugin (`plugins/agent-companion/`)
**Code:** `plugins/agent-companion/scripts/ci-budget.mjs` (`ourCpu`, status), `scripts/lib/queue-alerts.mjs`, `hooks/lib/resource-gate.mjs` (`withTestConcurrency`), `scripts/resource-queue.mjs` (`AC_RESOURCE_BOX`).

## Context

A lease is charged at most its declared box. A whole-directory `node --test` declared at 8 box units measured 14.95 cores, so status called 7 of our own cores "outside load": 24 shown, about 17 real. Admission works from external = busy minus charged, and counts only the part above the budget's headroom (cores minus budget).

## Options

| Option | What it does | Problem |
|---|---|---|
| A | Outside = busy minus measured; charge unchanged (still capped at declared). | The number is honest, but on the measured day admission would have freed 7 box units on a machine already overrun. |
| B | Admission stays on busy minus charged. Status and alerts show each lease's overage and a true outside-load figure separately. | An overrunning job still slows admission, but only by the part above the headroom. |
| C | Charge = max(capped measure, measured), so the cap is lifted and an overrunning lease pays for itself; outside = busy minus measured. | Changes `charge()` and `measureOf()` and everything that reads them (backfill, shadow math, live tests): a high-risk change of its own, made before there is data. |

## Decision

Option B for 0.36.7. Admission is unchanged by the overage work. Status shows each lease's overage (what its job uses above its declared box) and, per machine, ours, overage and the true outside load next to the figure admission counts. Alerts use the true figure, so our own overrun does not raise an outside-load alert.

The cause is removed separately: leased jobs get `AC_RESOURCE_BOX`, and the gate and ci-local cap `node --test` concurrency to it.

Option C is rejected for now. Letting the charge follow the measure changes who gets admitted, and it should wait for evidence: the overage rows in status and in `alerts.jsonl` show whether leases still overrun once the concurrency cap is in place. If they do, revisit C.

## Consequences

- Status has two outside figures, labelled: the one admission counts and the true one.
- One additive ledger field: a lease taken under another lease records it as `parent`, so a nested lease's processes are counted once in the true outside figure. Reversal is dropping the new status fields and the field.
- A job that overruns its box is visible but not charged for it. The headroom meant for hooks and interactive work can still absorb the overage.
- `npm test` and `bash -c` strings get no concurrency flag, so those runs can still overrun until the overage column says it matters.
