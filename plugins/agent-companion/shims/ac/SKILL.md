---
name: ac
description: Short entry point for the agent-companion plugin — "/ac recommend …", "/ac evaluate …", "/ac routing", "/ac audit …", "/ac brevity …", "/ac rules …", "/ac knowledge …", "/ac settings …", "/ac version", "/ac setup", "/ac scout", "/ac usage …", "/ac ledger …". Forwards to the matching agent-companion skill and passes the arguments through. Installed at user level (~/.claude/skills/ac) by the plugin's setup skill, because a skill inside a plugin is always namespaced by the plugin's name.
---

# ac: agent-companion, short form

Plugin skills are namespaced by the plugin name, so the full form is
`/agent-companion:<skill>`. This user-level skill exists only so that
`/ac <subcommand> [args]` works instead. It is a pointer, not a copy: never
re-implement a skill here.

## Dispatch

Take the first word of the arguments as the subcommand and pass the rest
through unchanged.

| `/ac …` | Forwards to the skill | Direct fallback |
|---|---|---|
| `recommend <args>` | `agent-companion:recommend` | `node "$AC/scripts/recommend.mjs" <args>` |
| `evaluate <args>` | `agent-companion:evaluate` | `node "$AC/scripts/evaluate.mjs" <args>` |
| `routing` or `table` | `agent-companion:routing-table` | `node "$AC/scripts/routing-table.mjs" --profile` |
| `routing set …`, `routing unset …`, `routing show`, `routing why …`, `routing rollback …` | `agent-companion:routing-table` (its "Your routing profile" section) | `node "$AC/scripts/routing-profile.mjs" <set\|unset\|show\|why\|rollback> <args>` |
| `audit <args>` | `agent-companion:audit` | `node "$AC/scripts/audit.mjs" <args>` |
| `brevity <args>` or `quiet <args>` | `agent-companion:brevity` | `node "$AC/scripts/brevity.mjs" <args>` |
| `rules <args>` | `agent-companion:standing-rules` | `node "$AC/scripts/rules.mjs" <args>` |
| `knowledge <args>` | none | `node "$AC/scripts/knowledge.mjs" <list\|show\|test\|match\|upsert\|supersede\|retire\|restore> <args>` (knowledge records: rules and lessons that fire on the action they govern) |
| `tier <args>` | none | `node "$AC/scripts/project-tiers.mjs" <list\|show\|set\|unset\|landing\|floor> <args>` |
| `settings <args>` | none | `node "$AC/scripts/settings.mjs" <list\|get\|set\|unset\|where\|migrate> <args>` |
| `version` | `agent-companion:version` | `node "$AC/scripts/version.mjs" <args>` (reports the marketplace clone as THIS copy; use the skill to learn which copy THIS session runs) |
| `setup` | `agent-companion:setup` | none |
| `scout` | `agent-companion:calibration-scout` | none |
| `benchmark <args>` | `agent-companion:model-benchmark` | `node "$AC/scripts/benchmark.mjs" <args>` |
| `usage <args>` | `agent-companion:usage-analysis` | `node "$AC/scripts/usage-analysis.mjs" <args>` |
| `ledger <args>` | none | `node "$AC/scripts/feature-ledger.mjs" --html <args>` (the feature ledger: cost and saving or benefit per feature; report-only; prints the written `.html` path) |
| *(nothing)* | print this table | none |

Invoke the plugin skill with the Skill tool when it is loaded in this session.
If it is not (an older plugin version, or a session that started before an
update), use the Direct fallback, resolving the root first:

```bash
AC="$(ls -d "$HOME"/.claude/plugins/marketplaces/*/plugins/agent-companion 2>/dev/null | head -1)"
```

A subcommand that matches nothing above is an error: say which subcommands
exist rather than guessing.

## Arguments

$ARGUMENTS
