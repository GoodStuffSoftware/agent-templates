# ADR 0010: every feature must have measurable savings or benefits

**Status:** Accepted (2026-12-07); the ledger is report-only until a later release acts on it
**Date:** 2026-12-07
**Owner:** agent-companion plugin (`plugins/agent-companion/`)
**Code:** `scripts/lib/feature-registry.mjs`, `scripts/lib/feature-ledger-lib.mjs`, `scripts/feature-ledger.mjs`; tests `tests/feature-registry.test.mjs`, `tests/feature-ledger.test.mjs`.

## Operator rule

Operator, 2026-12-07:

> "we have built each feature off observation and measurements so if features no longer have measurable savings because of new features or model progress then the features need to be depricated. All features should have measurable savings."

Operator, 2026-12-07:

> "Or benefits"

## Context

Each feature was added because a measurement showed a saving or a hazard. Nothing re-checks that afterwards. A model
that gets better, or a newer feature that covers the same ground, can leave an old feature costing prompt text and
denied turns while saving nothing. Without a record we cannot tell.

## Decision

1. **Registry.** `feature-registry.mjs` lists every feature: the options it owns, the hook scripts it runs, the guards it
   writes to telemetry, how its own cost is counted, and the saving or benefit that pays for it. A completeness test
   fails if any manifest option or hook script maps to no entry or to more than one.
2. **Ledger.** `scripts/feature-ledger.mjs` reads transcripts and telemetry for a window (default the last 28 days;
   `--since`, `--until`, `--project-prefix`, `--json`) and writes `ledger-<until>.json` under
   `~/.claude/agent-companion/state/ledger/` (a run with `--project-prefix` or a custom `--since`/`--until` writes under
   `ledger/adhoc/` and never enters history). It reports, per feature, its cost as a share of all usage, its saving or
   benefit, and a status.
3. **Savings or benefits.** A feature is proven by either one. A token feature shows a net saving (saving minus its own
   cost, 90% bootstrap interval over sessions). A safety feature shows a benefit: a count of incidents prevented, such as
   blocked actions, with a 90% Poisson lower bound above zero (the one-sided 95% bound, the same number as the lower end of a two-sided 90%
   interval; every interval in the ledger is called 90%). A benefit is a count, not tokens: the feature's cost is reported
   beside it and is never netted against it. A token feature's own firing (a deny, a handoff notice) is **activity**, never
   a benefit: it stays visible in the report, but a token feature is proven only by a net-saving lower bound above 0 or by a
   holdout-measured outcome.
4. **Statuses**, one per 28-day period:
   - `proven`: a safety feature's benefit lower bound above 0, or a net-saving (or holdout) lower bound above 0 with at least 10 events.
   - `negative`: the net-saving upper bound is below 0 (and no proven benefit).
   - `unproven`: the interval spans 0, or fewer than 10 events, or no estimate in this window.
   - `no-metric`: the registry defines no saving or benefit metric for it yet.
5. **Deprecation rule.** A feature is a deprecation candidate after `negative` in 2 consecutive periods, or `unproven` or
   `no-metric` in 3 consecutive periods. History is a backward chain of earlier default-window ledgers (28 days, +/- 1 day, no project filter): each one's end must be
   within 1 day of the next one's start. Overlapping weekly ledgers are not consecutive, and a gap ends the chain.
6. **Safety rule.** A safety feature's benefit is incidents prevented. Safety features are never held out (no control
   group that withholds a guard); their evidence is the count of blocks. The same deprecation rule applies to them.
7. **Infrastructure rule.** An entry flagged `infrastructure: true` (telemetry, the ledger itself) is excluded from the
   deprecation rule, and only if it injects no text into any prompt. Its cost is still reported. An entry that injects
   text is never infrastructure.

## Consequences

- The ledger is **report-only for now**. It changes no option and removes no feature; a candidate is a line in the report
  for the maintainer to decide on.
- Features with no metric yet show as `no-metric` and will become candidates after three periods unless a metric is added.
- Costs are priced in Sonnet-equivalent units from the transcripts; the ledger states shares of total usage, not money.
- The read-budget saving is estimated from its denial rows in `read-dedupe.jsonl` (reason `budget`); it has no stream of
  its own.
