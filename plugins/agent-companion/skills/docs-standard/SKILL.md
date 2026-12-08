---
name: docs-standard
description: Documentation standard for every repo. Use before writing or editing a README, CHANGELOG, release notes, ADR, guide, CLAUDE.md, SKILL.md or agent file.
---

# Documentation standard

These rules apply to every doc in every repo: READMEs, guides, changelogs, release notes, decision records (ADRs), and the files agents load (CLAUDE.md, SKILL.md, agents). A project's CLAUDE.md may add rules, not repeat these.

A check enforces what it can (see Checks); a reviewer reads for the rest. Examples are from this repo; "(sub)" is made up.

## Writing

- **1. Lead with what the reader needs.** The first sentence gives the outcome or action. History and reasons come after, if at all.
  - Don't: `**Revision:** 2 - wave 2 added ... **corrected ... which was wrong.**` (docs/agents-md-feasibility.md)
  - Do: `**Revision:** 2. Corrects revision 1's recommendation.`
- **2. Plain words.** No bot speak: "it's not just X, it's Y", "delve", lists of three for rhythm, a bold label on every bullet, a closing summary. Use a comma, colon or full stop, not an em dash.
  - Don't: `Entries here are **not yet applied** - a maintainer folds each one into ...` (CONTRIBUTIONS_INBOX.md; em dash)
  - Do: `Entries here are **not yet applied**: a maintainer folds each one into ...`
- **3. Say it once; cut what the reader won't miss.** One idea per sentence. Lists are for steps or three or more parallel items.
  - Don't: `The failure mode is silent: the output simply comes back whole.` (docs/adr/0004-bash-output-tail.md)
  - Do: `The failure is silent: the output comes back whole.`
- **4. One audience per doc.** Users get what changed and what to do. Contributors get short steps and an example. Agent files: trigger first, then imperative rules, no history. Internal process stays out of docs for outsiders.
  - Don't (sub): `Run the script (added after the Q3 incident).` in a user README
  - Do: `Run the script.`
- **5. Name things by what they are.** Link text says where it goes, never "here". A PR, issue or card is named by its subject; the number may be the link.
  - Don't (sub): `See [here](docs/setup.md).`
  - Do: `See [setup](docs/setup.md).`
- **6. Absolute dates.** Write YYYY-MM-DD, never "recently", "last week" or "new". A doc recording one moment says "As of YYYY-MM-DD" near the top.
  - Don't: `Pick a vendor + template (currently: anthropic/basic-site).` (README.md)
  - Do: `Pick a vendor + template (as of 2026-12-07: anthropic/basic-site).`

## Structure

- **7. One doc, one job.** A doc is a tutorial, how-to, reference or explanation (Diátaxis, <https://diataxis.fr/>); changelogs and ADRs are their own kinds. A doc doing two jobs is split, and the parts link.
  - Don't (sub): a setup guide ending in a design essay.
  - Do: the essay is its own doc; the guide links to it.
- **8. Markdown shape.** One H1. Sentence-case headings in order, no skipped levels. Every code fence names its language. Numbered lists only for ordered steps.
  - Don't: a code fence with no language (README.md).
  - Do: the same fence opened with `text`.
- **9. Small tables only.** A table holds short reference data in a few columns, no paragraphs in cells. Show a UI by screenshot. Otherwise use a list.
  - Don't: `| Plugin data dir | **Rejected.** A plugin uninstall deletes it ...` (docs/adr/0003-per-user-routing-profiles.md)
  - Do: `- **Plugin data dir, rejected.** A plugin uninstall deletes it ...`

## Maintenance

- **10. One fact, one file.** A number, default, path or rule is stated in one file; others link to it. Lists the code already holds (options, commands) are generated or point to the code.
  - Don't (sub): README and guide both give "default timeout: 30 s".
  - Do: only the guide does; the README links to it.
- **11. Docs ship with the change.** The same PR updates every doc the change makes untrue. A change without its docs isn't done. Published text that proves wrong is corrected, then the correction is said.
  - Don't: `**Status:** Proposed (2026-11-22)` after the design shipped (docs/adr/0008-release-watch-v2.md)
  - Do: `**Status:** Accepted (2026-11-22)`
- **12. Changelogs and release notes.** Newest first, in the repo's heading format. Group under a few labels (Added, Changed, Fixed, or the feature's name). Each bullet: a bold lead, one sentence in the reader's terms, no file names, commit lists or internal IDs. A change affecting everything is said once, at the top.
  - Don't: `**Added: scripts/oss-watch.mjs** with run, list and ack.` (agent-companion CHANGELOG.md)
  - Do: `**Added: the oss-watch command** with run, list and ack.`
- **13. Decision records.** One decision per file, `NNNN-short-title.md`, H1 `ADR NNNN: Title`, then `Status:` (Proposed, Accepted, Superseded by ADR NNNN) and `Date:`. Keep the status true. A changed decision gets a superseding ADR.
  - Don't: `# ADR 0001 - a versioned local backup for the memory corpus` (docs/adr/0001-memory-corpus-backup-vault.md; em dash)
  - Do: `# ADR 0001: Versioned local backup for the memory corpus`
- **14. Agent files stay lean.** They load on every use. Keep triggers and rules; move history and reasons to an ADR or the changelog; stay under the repo's size caps.
  - Don't (sub): `Run the check before pushing (added after the March outage).`
  - Do: `Run the check before pushing.`

## Checks

- Rule 8 and relative links: markdownlint-cli2 with this folder's `markdownlint.jsonc` and the relative-links custom rule. From the repo root (Git Bash or CI):
  `npx --yes -p markdownlint-cli2@0.24.2 -p markdownlint-rule-relative-links@5.1.4 markdownlint-cli2`
- CI: copy `.github/workflows/docs-check.yml`.

To adopt:

1. Copy `markdownlint.jsonc` in as the `config` of `.markdownlint-cli2.jsonc` (see this repo's file for `customRules`, `globs`), with a first comment naming its source and version.
2. Add the CI job.
3. Fix what it finds. A folder that can't be fixed now is excluded in `globs` with a dated comment saying when. Never switch a rule off repo-wide to get green.
