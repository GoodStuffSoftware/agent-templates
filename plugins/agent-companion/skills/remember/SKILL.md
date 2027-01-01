---
name: remember
description: Use when told to remember, "from now on", "always/never X" or "make it a rule": stores a knowledge record.
---

# remember

1. Classify: rule, lesson, preference, or a plain fact. A plain fact goes to the project's auto-memory as usual; stop here. An "always X" or "never Y" instruction is a rule, never a plain fact: do not store it in a memory file only.
2. Resolve the plugin root:
   `AC="$(ls -d "$HOME"/.claude/plugins/marketplaces/*/plugins/agent-companion 2>/dev/null | head -1)"`
3. Run `node "$AC/scripts/knowledge.mjs" match "<the text>"` to find an existing record.
4. Run `node "$AC/scripts/knowledge.mjs" upsert --text "<imperative text>" --kind <kind> --scope '<json>' --triggers '<json>' --enforce <level> --source '{"by":"operator"}'`. It updates or supersedes an overlapping record instead of adding a second.

Scope, from the words used:

- always, every agent, all projects, everywhere, from now on: global.
- the text names one project's own paths or names: project (`projects` glob).
- role words (workers, reviewers, writers): role.

Trigger: the action it governs (a `before-tool` trigger with tool and args) when there is one; else `spawn` with roles; `session-start` only for a true core rule.

Enforce: `guard` when the rule is checkable from the tool input (add `unless` for the escape); else `remind`.

Where a rule goes: an always/never rule is a knowledge record, a standing rule or CLAUDE.md, and memory keeps only facts and the reason behind a rule; a one-off project fact is auto-memory; a procedure is a skill; a repo convention is that repo's CLAUDE.md.

Report one line: id, scope, trigger, and updated, superseded or added.
