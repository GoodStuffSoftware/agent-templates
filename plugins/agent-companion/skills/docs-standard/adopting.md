# Adopting the docs standard

How to bring a repo under the [docs standard](SKILL.md). The check command is in the Checks section of SKILL.md.

## Steps

1. Copy `markdownlint.jsonc` inline into the repo's `.markdownlint-cli2.jsonc` as `config`. Keep its first line, the `// docs-standard config v3` marker, so a later version is easy to spot. Only agent-templates extends the plugin path. Version 3 adds the `size-caps` rule (rule 14), so copy `size-caps.cjs` into the repo too.
2. Add `"customRules": ["markdownlint-rule-relative-links", "markdownlint-rule-search-replace", "./size-caps.cjs"]` (the path to where you put the rule file) and a `globs` list.
3. Wire the check command into the repo's existing lint script and CI gate. Copy `.github/workflows/docs-check.yml` from agent-templates only if the repo has no lint gate.
4. If the lint gates a deploy, run it in the pre-push hook too, so a docs failure is caught before it holds back a release.
5. In CI, use `node-version-file` with whichever of `.nvmrc` or `.node-version` the repo has.
6. Fix what the check finds (see below).

## Fixing what it finds

- Before `--fix`, hand-fix MD018 hits. A wrapped line that begins with `#123` is not a heading, and `--fix` would make it one. Review the `--fix` diff.
- Some repos have change gates that treat docs under a folder as shipped and demand a changelog bullet or version bump. Exclude such a folder in `globs` with a dated comment, and fix it later in a change that carries the bump anyway.
- A folder that can't be fixed now is excluded in `globs` with a dated comment saying when. Never switch a rule off repo-wide to get green.

## Running it

npx needs network and a few seconds on a cold cache. That is preferred to a devDependency that would land in production installs.

## Size caps

The defaults in rule 14 match current Anthropic docs, checked 2026-12-07:

- CLAUDE.md under 200 lines: "target under 200 lines per CLAUDE.md file" (Claude Code memory docs, <https://code.claude.com/docs/en/memory>).
- SKILL.md under 500 lines: "Keep the `SKILL.md` body under 500 lines for optimal performance" (Agent Skills best practices, <https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices>).
