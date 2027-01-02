# ADR 0017: code search trial

**Status:** Accepted
**Date:** 2027-01-02
**Owner:** agent-companion plugin (`plugins/agent-companion/`), release 0.36.32
**Docs:** [CODE-INDEX.md](../../plugins/agent-companion/docs/CODE-INDEX.md#search-trial),
[TELEMETRY.md](../../plugins/agent-companion/docs/TELEMETRY.md#code-search-trial-rows)

## Decision

After a search for plain code names, the plugin adds the [code index](0011-own-code-index.md)'s file and line for each name
next to the normal result, for a random half of searches. The half is chosen per search, from the agent and the names, so
the same search by the same agent always lands on the same side. Both halves run the lookup and log one row, so they can be
compared.

- The search always runs as typed. Nothing is rewritten, blocked or denied, and any failure in the hook adds nothing.
- It covers the Grep tool and `grep`, `egrep` and `rg` in Bash and PowerShell, in projects where `code_index` is on.
- The switch is `code_search_trial`, **off by default** because the plugin is public.

This reverses the 2026-12-17 decision not to build such a hook.

## Context

Agents that were told about the index rarely used it: 11 of 237 workers. A tool the agent has to choose does not get
chosen, so the answer is put where the agent already looks. Aider's repo map does the same with symbol locations.

## The time exception

ADR 0011 holds hooks to a 30 ms target. A lookup can take longer, so this trial is an exception, with these limits:

- only eligible calls do a lookup;
- a lookup over 400 ms (soft cap) adds nothing;
- every lookup row records the time spent (`added_ms`, `lookup_ms`).

Measured times: measured at build, see [CHANGELOG](../../plugins/agent-companion/CHANGELOG.md).

## What is not covered

- A shell grep that finds nothing exits 1. Bash reports that as a failed call, which the trial also answers. Failed
  PowerShell searches are neither answered nor logged.
- A grep that only filters a command's output (`npm test | grep FAIL`) is logged but not part of the comparison.

## Measurement

The result is due by 2027-01-16. The served half is compared with the other half on what the agent did next (repeat
searches, files opened, calls before the first edit), read from transcripts afterwards. The index's paths are also checked
against grep's own to count wrong answers. Under [ADR 0010](0010-every-feature-must-have-measurable-savings-or-benefits.md),
a trial that shows no saving or benefit is removed.

## Alternatives rejected

- **Deny the search and give the index's answer:** costs a turn per call.
- **Rewrite the search:** a wrong rewrite changes what the agent sees.
- **Replace the tool's output:** a search could look as if it had lost results.
- **A stronger tip:** the tip is what went unused.

## How to reverse

Set `code_search_trial` to false: nothing is added or logged. Removing the feature means deleting its hook, its option and
its registry entry.
