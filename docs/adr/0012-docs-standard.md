# ADR 0012: one documentation standard, a plugin skill checked by markdownlint

**Status:** Accepted (2026-12-07)
**Date:** 2026-12-07
**Owner:** agent-companion plugin (`plugins/agent-companion/`)
**Code:** `plugins/agent-companion/skills/docs-standard/` (`SKILL.md`, `markdownlint.jsonc`, `size-caps.cjs`, `changelog-entries.cjs`), `.markdownlint-cli2.jsonc`, `.github/workflows/docs-check.yml`.

## Decision

Every repo follows one documentation standard with 14 rules: writing, structure and maintenance. It lives in the plugin skill `docs-standard`, which is versioned, public and reaches every project and machine. The skill ships a base Markdown lint config. This repo extends it and runs markdownlint-cli2 with the `markdownlint-rule-relative-links` and `markdownlint-rule-search-replace` custom rules, locally and in the `docs-check` workflow. Other repos copy the base config, with a comment naming its source and version. All three packages are pinned (see the command in `SKILL.md`). A reviewer reads for the rules a linter can't check.

## Options rejected

- **A global `~/.claude` skill copy.** Unversioned, private to one machine, and a second copy of the same rules.
- **Vale.** A Go binary, and its prose rules are noisy on changelogs and agent prompts.
- **lychee.** A Rust binary. The relative-links rule covers broken in-repo links with Node only.
- **Google and Microsoft style guides, and Diátaxis.** Adopted as sources for the rules, not as tools.

## Lint settings, measured

Counts from a markdownlint-cli2 0.24.2 run over this repo on 2026-12-07, which is why each rule is off or relaxed in the shared config: MD013 off (3,649 hits, all long prose lines), MD024 siblings only (19 hits, repeated changelog labels), MD033 off (5 hits, placeholders and HTML tags), MD041 off (7 hits, files that open with frontmatter), MD060 off (176 hits, table spacing).

## Second-repo trial

The standard was trialled on a second repo on 2026-12-08, and the adoption guidance changed as a result: wire the check into the existing lint, allow a single decision log (rule 13), exclude a folder that a change gate treats as shipped, hand-fix MD018 hits before `--fix`, and mark the config with a version line. The guidance now lives in `plugins/agent-companion/skills/docs-standard/adopting.md`.

## Staged clean-up

1. Stage 1 (this change): everything outside `plugins/agent-companion/`, plus the new skill folder, passes the check.
2. Stage 2, done 2026-12-10: the plugin is linted. Two paths are excluded in `.markdownlint-cli2.jsonc`: `plugins/agent-companion/LICENSE.md`, because it is the licence's legal text and is not restyled, and `plugins/agent-companion/tests/fixtures/**`, because those files are deliberate test inputs. Generated docs, such as `docs/ROUTING.md`, are fixed in their generator and regenerated. The em-dash exemption now also covers an unbracketed changelog version heading (`## 1.2.3` followed by an em dash and the date), which the plugin's release script parses. The feature-ledger entry and the changelog line shipped with 0.36.0.
3. Stage 3: each other repo adopts the config the next time a change touches its docs.

## Em dashes (2026-12-08)

The owner's direction on 2026-12-08: "anything that points to generated text should be scrubbed. All documents should read like I have written them." Rule 2 now says so, and the check flags the em dash (U+2014) in prose through `markdownlint-rule-search-replace`, skipping code. A changelog heading format that a repo's own changelog check fixes is exempt. Repo docs outside the plugin are scrubbed on the same PR; the plugin's own docs follow in stage 2.

## Size-cap check (2026-12-10)

Rule 14 is now checked by `size-caps.cjs`, a local markdownlint custom rule in the skill folder. It flags a SKILL.md over 500 lines and a CLAUDE.md over 200, matched on the file name, and a repo sets its own caps in the rule's config. It runs in the same command as the other checks, so it adds no script, dependency or runtime. The base config is now version 3.

## Changelog entry check (2026-12-24)

Rule 12 is now checked by `changelog-entries.cjs`, a second local custom rule. It flags a top-level bullet with no bold lead, and file names, commit SHAs and PR, issue or card numbers in any bullet. Other internal IDs and commit lists stay with the reviewer, because no pattern for them is free of false hits. CLAUDE.md, SKILL.md and AGENTS.md are allowed, since readers write them. The base config is now version 4.

Released entries are not rewritten: a repo sets the first version to check. Measured on 2026-12-24, the plugin changelog had 739 lines with a hit across all versions (315 bullets with no bold lead) and none from 0.36.23 on, so this repo starts there. Rewriting the old entries was rejected for its size.

## Benefit measure

- Violations per repo from this check, over time. The count should fall to zero and stay there.
- How often the operator has to correct a doc by hand. This should fall.

If neither moves, the standard is deprecated (ADR 0010).
