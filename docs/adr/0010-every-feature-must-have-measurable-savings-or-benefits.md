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
   - `cant-tell` (0.36.20, held-out trials only): the sample cannot show an effect of the size that matters, or the two arms lost different shares of their sessions. It is in neither deprecation chain.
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

## Addendum 2026-12-07 (0.35.0): a metric for every feature

Rulings by the operator, 2026-12-07: token features are proven only by a net-saving lower bound above 0 or a
holdout-measured outcome; a feature's own firings are activity; safety features may use incidents prevented and are
never held out. The registry gains three fields so each feature can state a metric.

1. **E1, `benefit.source` = `{ file, where }`.** A safety feature's benefit is a count of rows in a named telemetry file
   that match a filter, not only denials. Same Poisson lower bound as before; one event already gives a bound above 0.
2. **E2, `holdout.outcome` = `{ counter, unitsPer }`.** A holdout compares a per-session counter between the held-out and
   control arms. `unitsPer` converts the difference into units, reported as a share of usage. The status rule is
   unchanged (30 treated sessions, and since 0.36.20 30 normal ones, 90% interval), with one addition in 0.36.20: a trial may give a verdict only when its sample can show the size that matters (see addendum 2026-12-13, below). Counters: `git_state_calls`, `noop_wakes`, `post_compact_rereads`,
   `memory_file_reads`, `dialog_queue_minutes`, `review_fix`, `redo_followons`, `corrections` (used by `struggle_detector`
   and `knowledge_capture`). A counter whose `unitsPer` is a placeholder (`struggle_detector`, `knowledge_capture`,
   `question_dialog`) carries `placeholder: true`: its outcome is `report_only` and its status falls back to the usage
   driver. Counters are window-filtered by line timestamp.
3. **`proposed`** = `deprecate` or `merge:<id>`. Report-only: the ledger prints it and changes nothing. Removing or
   merging a feature needs the maintainer.
4. **Reclassifications.** Safety (never held out): `artifact_watch`, `ladder_check`, `resource_gate`, `routine_pins`,
   `self_update`, and a new `window_check` split out of `status_checks`. Infrastructure (no prompt text, excluded from the
   deprecation rule): `daily_ops`, `memory_vault`. `telemetry` stays infrastructure.
5. **Holdout defaults.** `holdout_rate` rises from 0.05 to 0.10, so a session has at least one of the 12 features then listed off about
   72% of the time (46% at 0.05, which would double the time to a result; the list has 15 now). `holdout_features` lists every feature that
   declares a holdout, except `self_review_parity`, left out from 0.36.29 while the per-spawn self-review hold-out runs. The
   rate is a shipped default and is logged in the decision register.
6. **Estimators and telemetry.** New estimators and the rows that feed them are listed per feature in
   [TOKEN-SAVINGS.md](../../plugins/agent-companion/docs/TOKEN-SAVINGS.md); row formats are in
   [TELEMETRY.md](../../plugins/agent-companion/docs/TELEMETRY.md).

## Addendum 2026-12-13 (0.36.20): how a trial counts, and when it says it can't tell

Three features were never really held back, so their held-out sessions measured nothing: the git summary, the struggle detector and the split warning (the first two asked for their option before they knew the session; the third was missing from the fallback list). Rows of the first two from before the fix are ignored (rows carry a `rev` from the fixed hooks; see [TELEMETRY.md](../../plugins/agent-companion/docs/TELEMETRY.md)).

1. **Counting.** A session counts from the moment it was put in its arm if it began then, or from its first compaction after that; whatever came earlier ran with the feature's rules in its context, in the held-out arm too. Sessions with no such moment are left out and each trial says how many and why. The assignment is the session's first row ever and its first call ever, not the first inside the 28-day window.
2. **Left out must be even.** A feature can change when a session compacts, so the sessions left out can differ by arm. When the two shares differ by more than chance the trial says `cant-tell`.
3. **Size.** The smallest difference a sample can show is the half-width of its 90% interval. If that is larger than the size that matters (the feature's measured cost or estimated saving, else 2% of a normal session) the trial says `cant-tell` and never gives a verdict. Consequence: whole-session usage varies by about 130 units a session, the smallest visible difference is about 70 at 30 sessions, and feature costs run from 0.001 to 1.3 units, so every running trial reads `cant-tell`. No trial marks a feature as winning or losing until a better measure exists, and deprecation rests on the priced estimates alone. When a difference far larger than expected shows clearly outside chance, the status says someone should look.
