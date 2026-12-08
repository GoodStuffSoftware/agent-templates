# agent-templates

agent-templates is a set of open-source playbooks and guardrails for running teams of AI agents safely. It is designed to work with any AI agent platform, and Claude Code is the first one built out. Its guardrail plugin picks the right model for each job, keeps agents on track, sends riskier work to a reviewer and keeps spending in check.

A **living library of agent-team templates** for AI coding tools. Instantiate a template into a project (down-flow / *hydration*), and contribute generic improvements back to the library (up-flow / *contribution*). The library is the source of truth; a project is an instantiation = **template + placeholder values**.

This repo is vendor-agnostic and project-agnostic by construction. It contains no real project, person, path, or domain. It holds only reusable templates and the process for using them. A [leak-check](scripts/leak-check.mjs) guard enforces that.

---

## The vendor-folder model

Agent conventions are **tool-specific**: how you declare a sub-agent, how agents communicate, what the model/effort knobs are, and what the orchestration model looks like all differ between AI coding tools. So the library is organized by **vendor folder** at the top level:

```text
agent-templates/
  README.md               ← this file
  ARCHITECTURE.md         ← the canonical design: two layers, axes, tag semantics, flows
  CONTRIBUTING.md         ← UP-flow: contribute / harvest generic improvements back
  HYDRATION.md            ← DOWN-flow: instantiate + re-hydrate a project
  CONTRIBUTIONS_INBOX.md  ← fallback contribution log (when no PR is available)
  LICENSE                 ← MIT (except plugins/agent-companion/, see below)
  .github/workflows/
    leak-check.yml        ← runs leak-check in CI on every push + pull request
  scripts/
    leak-check.mjs        ← fails if any file contains a real-world token
    tests/                ← leak-check's own tests (node --test scripts/tests/*.test.mjs)
    compose.mjs           ← profile-matched lesson composition + INDEX + fan-out
  lessons/                ← KNOWLEDGE layer: one tagged lesson per file
    INDEX.md              ← generated: id: title (scope: ...; status: ...)
    universal/  agent-process/  stacks/  env/
  examples/
    sample.template.lock  ← a v2 lock (profile + values) for trying compose
  anthropic/              ← TEMPLATE layer for Anthropic's Claude Code agent model
    README.md
    lessons-harvester.md  ← agent def: UP-flow automation (harvest → propose)
    shared/               ← thin digest pointing at the tagged lessons
    basic-site/           ← lean agent team for a simple marketing / content site
  .claude-plugin/
    marketplace.json      ← this repo is also a Claude Code plugin marketplace
  plugins/
    agent-companion/      ← ENFORCEMENT layer: guardrails + audit, installable
```

- **`anthropic/`:** templates for **Claude Code**, with named sub-agents (`.claude/agents/*.md` with `model` + `effort` frontmatter), a `team-lead` orchestrator, and `SendMessage` teammate comms. See [`anthropic/README.md`](anthropic/README.md).

**Planned vendor folders** (not created yet; added when there's a real template to seed them): `openai/`, `google/`, and others as the tooling landscape grows. Empty vendor dirs aren't committed; a folder appears when its first template does.

**Planned templates** (not in this pass): `anthropic/advanced-app/`: a heavier roster derived from a real interactive-app team (more roles, a staging tier, migration/deploy discipline). The current pass ships only `anthropic/basic-site/`.

---

## The living-library philosophy

The library holds **two layers**: *templates* (scaffolding you instantiate: rosters, agent defs, the `CLAUDE.md` skeleton) and *lessons* (knowledge: one hard-won rule per file in [`lessons/`](lessons/), tagged with the dimensions it applies to). Templates *reference* lessons; lessons embed no scaffolding. A project records a **profile** (vendor / archetype / stacks / env) in its lock file, and [`scripts/compose.mjs`](scripts/compose.mjs) selects exactly the lessons whose tags match, so a new lesson can light up every existing project whose profile fits (the *fan-out* signal). The full model (axes, the AND/OR tag semantics, the most-specific-wins cascade, lesson lifecycle, and both flows) is in **[ARCHITECTURE.md](ARCHITECTURE.md)**; this section is just the overview.

The library is meant to *flow in both directions*:

### Down-flow: hydration (library → project)

You instantiate a template into a project: copy the template's files, fill every `{{PLACEHOLDER}}` from a values table, and record what you did in a `.claude/.template.lock` file so the project can be **re-hydrated** later (pull the latest library, re-apply your recorded values, merge the updates in). Project-local customizations live in a protected zone that re-hydration never overwrites.

→ Full process in **[HYDRATION.md](HYDRATION.md)**.

### Up-flow: contribution (project → library)

When a change you make in a real project touches an agent def, a rule, or a convention that is **generic** (i.e. it would help other projects, not just this one), you generalize it (real specifics → placeholders), scrub it (run leak-check), and contribute it back so every future hydration benefits. Scaffolding fixes land in a template; a rule or gotcha lands as a tagged **lesson** in [`lessons/`](lessons/). The [`lessons-harvester`](anthropic/lessons-harvester.md) agent automates detecting + classifying + drafting these from a project's history (a human always gates what lands). This extends the "keep your agent defs and rules as living documents" maintenance habit one level up: improvements don't just land in the current project, they flow back to the library.

→ Full process in **[CONTRIBUTING.md](CONTRIBUTING.md)**.

Together: **down = hydrate, up = contribute.** A fix made once in a project becomes a fix every future project inherits.

---

## The enforcement layer: `agent-companion`

Templates scaffold and lessons inform, but both are still *instructions*, and a
rule about restraint ("delegate rather than doing it yourself", "use the cheapest
sufficient model") is the kind an agent is most likely to skip. So this repo is
also a **plugin marketplace**, and [`plugins/agent-companion/`](plugins/agent-companion/)
is the layer that makes a few of those rules structural instead of remembered.

```bash
claude plugin marketplace add GoodStuffSoftware/agent-templates
```

```bash
claude plugin install agent-companion@agent-templates --scope user
```

Install at user scope only, one install per machine; never at project scope.

It ships hooks that guard the main thread's tool use and premium-model fan-out,
an `audit` skill that runs a composable set of checks over any project, and a
`calibration-scout` skill that a daily routine can invoke in one line. Installing
the plugin is the whole setup. The routines reference its skills rather than
hand-maintained prompt files.

Two things that repay reading before use: an installed plugin does **not** track
`main` until its marketplace cache is refreshed, and a hook that silently stopped
firing looks identical to one that found nothing. Both are covered in
[the plugin README](plugins/agent-companion/README.md).

## Quick start

1. Pick a vendor + template (currently: `anthropic/basic-site`).
2. Follow [HYDRATION.md](HYDRATION.md) to instantiate it into your project.
3. Build. When you improve something generic, follow [CONTRIBUTING.md](CONTRIBUTING.md) to send it back.

Before any contribution lands, run the guard:

```bash
node scripts/leak-check.mjs
```

It exits nonzero (and prints `file:line`) if any file contains a real-world token (a project/product name, domain, user home path, handle, name, email, or a git-SHA-like hex run). Generic examples (`acme.com`, `C:\Users\you\dev\acme`, `{{PLACEHOLDER}}`) are fine. The same guard runs in CI on every push and pull request ([`.github/workflows/leak-check.yml`](.github/workflows/leak-check.yml)), so the no-project-specifics guarantee is enforced, not just a local convention.

Beyond its fixed token list, the guard also:

- **Derives your real project names at run time:** from the directories in your dev root (default: the parent of this checkout, plus `~/dev`), from the path-encoded names under `~/.claude/projects/`, from agent-file prefixes (a `<prefix>-` shared by 2+ files in a project's `.claude/agents/`), and from your OS user handle. It fails on any of them (word boundary, case-insensitive). The derived list is never written anywhere. Generic names (dictionary words, temp/scratch dirs, very short names) and this repo's own public names are stoplisted.
- **Fails on private absolute paths:** a Windows profile path (`C:Users<name>…`, any slash or escaped form), `/home/<name>/`, `/Users/<name>/`, `~/dev/<project>`, and encoded `~/.claude/projects/C--Users-<name>-…` names. Placeholder users and projects (`you`, `user`, `<you>`, `%USERNAME%`, `$HOME`, `acme`) are fine.
- **Warns (never fails)** on machine-structure detail, such as a concrete count of ten or more worktrees, projects or repos.

Anything inside `{{…}}` is exempt. Where no dev root exists (a CI runner) the derived check prints a note and the static checks still run, so **run it locally before contributing: only your machine can catch a derived-name leak**. For another machine or CI, point `LEAK_CHECK_TOKEN_FILE` at a private token file **outside** the repo (one name per line, `prefix: xyz` for a prefix). Other overrides: `--dev-root` / `LEAK_CHECK_DEV_ROOT`, `--claude-projects` / `LEAK_CHECK_CLAUDE_PROJECTS`, `--user` / `LEAK_CHECK_USER`, `--no-derived`, and `--show-derived` (prints counts, never the names). Full reference: the header of [`scripts/leak-check.mjs`](scripts/leak-check.mjs); tests: `node --test scripts/tests/*.test.mjs`.

---

## License

[MIT](LICENSE). See the `LICENSE` file for the copyright notice. Copy, adapt, and reuse these templates and lessons freely.

Exception: `plugins/agent-companion/` is under the [PolyForm Small Business License 1.0.0](plugins/agent-companion/LICENSE.md) (free for individuals and companies with fewer than 100 people and under the revenue line in the license; larger organizations need a commercial license; the contact is in that file).
