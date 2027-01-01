---
name: docs-standard
description: Documentation standard for every repo. Use before writing or editing a README, CHANGELOG, release notes, ADR, guide, CLAUDE.md, SKILL.md or agent file.
---

# Documentation standard

These rules apply to every doc in every repo: READMEs, guides, changelogs, release notes, decision records (ADRs), and the files agents load (CLAUDE.md, SKILL.md, agents). A project's CLAUDE.md may add rules, not repeat these.

A check enforces what it can; a reviewer reads for the rest. Examples are from this repo; "(made up)" has no real case here.

## Writing

- **1. Lead with what the reader needs.** The first sentence gives the outcome or action; history and reasons come after, if at all.
  - Don't: `**Revision:** 2 - wave 2 added ... **corrected ... which was wrong.**`
  - Do: `**Revision:** 2. Corrects revision 1's recommendation.`
- **2. Read as the owner wrote it.** The check flags em dashes: use a comma, colon, full stop or parentheses. A changelog version heading that the repo's own changelog check or release script parses is exempt. The reviewer reads for the rest: stock phrases ("It's worth noting", "In summary"), "it's not just X, it's Y", "delve", lists of three for rhythm, a bold label on every bullet, closing recaps, filler intensifiers.
  - Don't: `Entries here are **not yet applied** - a maintainer folds each one into ...` (em dash)
  - Do: `Entries here are **not yet applied**: a maintainer folds each one into ...`
- **3. Say it once; cut what the reader won't miss.** Lists are for steps or three or more parallel items.
  - Don't: `The failure mode is silent: the output simply comes back whole.`
  - Do: `The failure is silent: the output comes back whole.`
- **4. One audience per doc.** Users get what changed and what to do. Contributors get short steps and an example. Agent files: trigger first, then imperative rules, no history. Internal process stays out of docs for outsiders.
  - Don't: `## Worker handoff (0.31.60)`, a version in a user heading
  - Do: `## Worker handoff`; the version belongs in the changelog.
- **5. Name things by what they are.** Link text says where it goes, never "here". A PR, issue or card is named by its subject; the number may be the link.
  - Don't (made up): `See [here](docs/setup.md).`
  - Do: `See [setup](docs/setup.md).`
- **6. Absolute dates.** Write YYYY-MM-DD, never "recently", "last week" or "new". A doc recording one moment says "As of YYYY-MM-DD" near the top.
  - Don't: `Pick a vendor + template (currently: anthropic/basic-site).` (README.md)
  - Do: `Pick a vendor + template (as of 2026-12-07: anthropic/basic-site).`

## Structure

- **7. One doc, one job.** A doc is a tutorial, how-to, reference or explanation (Diátaxis, <https://diataxis.fr/>); changelogs and ADRs are their own kinds. A doc doing two jobs is split and linked.
  - Don't: one README holding the overview, a long option reference and design rationale (plugins/agent-companion/README.md)
  - Do: the README stays the overview; reference and rationale are their own docs, linked.
- **8. Markdown shape.** One H1. Sentence-case headings in order, no skipped levels. Every code fence names its language. Numbered lists only for ordered steps.
  - Don't: a code fence with no language (README.md, before 2026-12-07).
  - Do: the same fence opened with `text`.
- **9. Small tables only.** A table holds short reference data in a few columns, no paragraphs in cells. Otherwise use a list.
  - Don't: `| Plugin data dir | **Rejected.** A plugin uninstall deletes it ...`
  - Do: `- **Plugin data dir, rejected.** A plugin uninstall deletes it ...`

## Maintenance

- **10. One fact, one file.** A number, default, path or rule is stated in one file; others link to it. Lists the code already holds (options, commands) are generated or point to the code.
  - Don't: the default `30000` of `max_wrapped_command_chars` stated in both plugin.json and README.md
  - Do: one file states the default; the other points to it.
- **11. Docs ship with the change.** The same PR updates every doc the change makes untrue. A change without its docs isn't done. Published text that proves wrong is corrected, then the correction is said.
  - Don't: `**Status:** Proposed (2026-11-22)` after the design shipped (ADR 0008, before 2026-12-07)
  - Do: `**Status:** Accepted (2026-11-22)`
- **12. Changelogs and release notes.** Newest first, in the repo's heading format. Group under a few labels (Added, Changed, Fixed, or the feature's name). Each bullet: a bold lead, one sentence in the reader's terms, no file names, commit lists or internal IDs. CLAUDE.md, SKILL.md and AGENTS.md may be named, since readers write them. A change affecting everything is said once, at the top.
  - Don't: `**Added: scripts/oss-watch.mjs** with run, list and ack.` (agent-companion changelog)
  - Do: `**Added: the oss-watch command** with run, list and ack.`
- **13. Decision records.** Either one file per decision, `NNNN-short-title.md`, H1 `ADR NNNN: Title`, or a single decision log with one `D<n>: Title` entry per decision. Either way each decision has a `Status:` (Proposed, Accepted, Superseded by ADR NNNN or D<n>) and a `Date:`. Keep the status true. A changed decision gets a superseding record. An existing log is migrated only when it is touched.
  - Don't: `# ADR 0001 - a versioned local backup for the memory corpus` (em dash)
  - Do: `# ADR 0001: Versioned local backup for the memory corpus`
- **14. Agent files stay lean.** They load on every use. Keep triggers and rules; move history and reasons to an ADR or the changelog; stay under the default caps unless the repo sets its own: CLAUDE.md under 200 lines, SKILL.md under 500 lines.
  - Don't: `Since 0.31.97 the plugin re-injects checkpoint state`
  - Do: `The plugin re-injects checkpoint state after compaction.`

## Cross-project rules

A standing rule carries a rule to every project, so a repo never restates it.

- A repo with its own guide for the topic puts the "how" in that guide and adds ONE CLAUDE.md trigger row pointing to it.
- A repo without such a guide adds nothing.
- A CLAUDE.md that restates a standing rule's text is a finding.

## Checks

Rules 2, 8, 12, 14 and relative links: from the repo root (Git Bash or CI), run
`npx --yes -p markdownlint-cli2@0.24.2 -p markdownlint-rule-relative-links@5.1.4 -p markdownlint-rule-search-replace@1.2.0 markdownlint-cli2`.
Rule 14 is the `size-caps.cjs` rule in this folder; a repo sets its own caps in the config (see [markdownlint.jsonc](markdownlint.jsonc)).
Rule 12 is the `changelog-entries.cjs` rule in this folder. In CHANGELOG.md and release-notes files it flags a top-level bullet with no bold lead, and a file name, commit SHA or PR, issue or card number in any bullet. A code span holding a command is skipped. A reviewer reads for the rest: one sentence in the reader's terms, grouping, commit lists and other internal IDs.
To adopt it in a repo, see [adopting.md](adopting.md).
