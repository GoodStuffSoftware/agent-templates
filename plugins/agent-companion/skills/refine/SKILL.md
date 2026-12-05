---
name: refine
description: Use when the operator is frustrated or repeats an instruction (I told you, why did you, that's not what I asked). Finds why a known rule did not hold, or captures a new one.
---

# refine

1. Name what went wrong in one line.
2. Resolve the plugin root:
   `AC="$(ls -d "$HOME"/.claude/plugins/marketplaces/*/plugins/agent-companion 2>/dev/null | head -1)"`
3. Run `node "$AC/scripts/knowledge.mjs" match "<that line>"`.
4. A record governs it: run `node "$AC/scripts/knowledge.mjs" ignored <id>` and fix the behaviour now. Do not add a second record.
5. No record governs it: capture it with the `remember` skill.

Then answer the operator's actual request. Keep the acknowledgement to one line.
