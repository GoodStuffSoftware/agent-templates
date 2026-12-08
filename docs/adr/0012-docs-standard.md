# ADR 0012: one documentation standard, a plugin skill checked by markdownlint

**Status:** Accepted (2026-12-07)
**Date:** 2026-12-07
**Owner:** agent-companion plugin (`plugins/agent-companion/`)
**Code:** `plugins/agent-companion/skills/docs-standard/` (`SKILL.md`, `markdownlint.jsonc`), `.markdownlint-cli2.jsonc`, `.github/workflows/docs-check.yml`.

## Decision

Every repo follows one documentation standard with 14 rules: writing, structure and maintenance. It lives in the plugin skill `docs-standard`, which is versioned, public and reaches every project and machine. The skill ships a base Markdown lint config. This repo extends it and runs markdownlint-cli2 with the `markdownlint-rule-relative-links` custom rule, locally and in the `docs-check` workflow. Other repos copy the base config, with a comment naming its source and version. Both packages are pinned (see the command in `SKILL.md`). A reviewer reads for the rules a linter can't check.

## Options rejected

- **A global `~/.claude` skill copy.** Unversioned, private to one machine, and a second copy of the same rules.
- **Vale.** A Go binary, and its prose rules are noisy on changelogs and agent prompts.
- **lychee.** A Rust binary. The relative-links rule covers broken in-repo links with Node only.
- **Google and Microsoft style guides, and Diátaxis.** Adopted as sources for the rules, not as tools.

## Staged clean-up

1. Stage 1 (this change): everything outside `plugins/agent-companion/`, plus the new skill folder, passes the check.
2. Stage 2 (after the 0.36.0 release merges, 2026-12-07 plan): lint `plugins/agent-companion/**`, fix it, register the skill in the feature ledger and add a changelog line.
3. Stage 3: each other repo adopts the config the next time a change touches its docs.

## Benefit measure

- Violations per repo from this check, over time. The count should fall to zero and stay there.
- How often the operator has to correct a doc by hand. This should fall.

If neither moves, the standard is deprecated (ADR 0010).
