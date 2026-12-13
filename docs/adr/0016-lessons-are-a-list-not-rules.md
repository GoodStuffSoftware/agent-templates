# ADR 0016: agents' lessons become a list for the maintainer, not rules

**Status:** Accepted (2026-12-13)
**Owner:** agent-companion plugin (`plugins/agent-companion/`)
**Code:** `hooks/lib/knowledge-capture.mjs`, `hooks/lib/knowledge-lesson-log.mjs`, `hooks/lib/knowledge-hook-mode.mjs`, `hooks/lib/knowledge-hook.mjs`, `scripts/lib/knowledge-repeats.mjs`, `scripts/lib/knowledge-archive.mjs`
**Contract:** [KNOWLEDGE.md](../../plugins/agent-companion/docs/KNOWLEDGE.md)

## Decision

1. Only the operator's own words become a rule that the plugin shows to agents. The way in is the `remember` skill.
2. These rules are delivered by default, as text. A guard record reminds and refuses nothing until `knowledge_actions` is set to `active`.
3. What a worker reports with a `LESSON:` line goes into a log. No hook reads that log, so a lesson never reaches a brief or a session, whatever it says.
4. Once a week a script without a model call groups the log and keeps at most ten problems that two or more leads ran into. Each comes with the number of leads and reports, a rough cost and a suggested permanent fix. The maintainer reads the list when planning a release.
5. If the list has led to no permanent fix within four weeks of the release of 0.36.20, the capture goes too, including the `LESSON:` line in worker briefs.

## What was wrong

On the maintainer's machine the store held 1,338 records after about a week: 5 rules from the operator and 1,333 lessons from agents, of which 1,244 waited for a confirmation. None had ever been confirmed.

- Lessons were saved without a trigger, so a confirmed one would have reached nobody.
- The confirm step was a command that nothing ran.
- A report that resembled an older one replaced it, and the count of how often it happened was lost.
- The default setting only logged. The operator's five rules weren't delivered either.

## Why lessons aren't shown to agents

We built the missing parts (a confirm step for reports from two separate leads, triggers, delivery with limits) and replayed them on a copy of that store and on 14 days of transcripts from 10,981 agents.

| Measured | Result |
|---|---|
| Lessons confirmed, out of 1,435 records | 10, of which 9 useful |
| Of those, about a mistake that happened more than ten times | 6 |
| Times a lesson would have been shown | 19,743 |
| Of those, the mistake never came | 94% |
| Likely saving after the cost of showing | about 0.3% of one account's weekly limit |

A lesson shown beside a tool call also comes too late for that call, because the command is already written. It can only prevent a repeat.

A permanent fix also prevents the first mistake and adds no text to a brief. A hook that corrects two commands Git Bash breaks would save about 0.35% a week, more than showing all ten lessons. Lessons are therefore worth more as a way to find mistakes than as text for agents.

Some lessons also describe how to get past a guard. With this decision no agent can pass such advice on to others. The list marks them, and only the operator decides.

## Why a guard record only reminds

We replayed the one guard record in that store over 742,490 stored shell calls. It would have refused 26: 13 rightly, 9 wrongly and 4 unclear. The wrong ones only mentioned the command, for example in a search or in text being written to a file. A record matches the whole command text and can't tell the two apart.

## Rejected

| Option | Why not |
|---|---|
| Keep the confirm step behind a setting | It would be code that nobody runs, which is how the first version failed. |
| Let a model judge each lesson | It costs tokens on every report for a thin harvest. |
| Let the lead confirm lessons | Leads had that command and never used it. It would also let one agent approve another's way around a guard. |
| Delete the old lessons | They are the first material for the list. They move to the log, with a backup and an undo. |

## Consequences

- The rule store holds only the operator's records. Hooks that read it on every call have far less to parse.
- A lesson becomes a rule only when the operator says so.
- Whether the list helps can be counted: each permanent fix is recorded with `knowledge.mjs repeats --fixed`.
