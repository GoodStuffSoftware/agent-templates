# Writer split (L4) handoff

Branch feat/0-36-1-l4-writer-split (from origin/release/0.36.1). Knowledge check 2026-12-08: none needed (node built-ins and internal code).

## Done
- hooks/lib/writer-split.mjs written and loads (13 exports): `planWriterSplit({type, role, brief, cwd, planLeg, session, agent, name})` returns `{note, mapSuffix, row}` or null (off or not a writer); `logWriterSplit(row)` writes telemetry/writer-split.jsonl. Estimate = 12000 + brief tokens + 6000 x deliverables + 2 x file bytes / 2.4. Flags: share over writer_split_max_share, deliverables over writer_split_max_deliverables, code+build+review span. Map from code index only (0.36.0 does NOT inject a spawn-time file map; read-cap narrows a Read only after a named symbol).
- Hook choice: spawn-guard (PreToolUse Agent) via hooks/lib/sg-finish.mjs, because it already appends writer clauses to the brief and carries lead context.

## Remaining (in order)
1. sg-finish.mjs finishSpawn: after `planLeg` logic, compute once `const split = await planWriterSplit({type: declaredType, role: declaredRole, brief: input.prompt, cwd: p.cwd, planLeg, session: sid, agent: p?.agent_id, name: input.name})` (planLeg = planLegSpawn(...) in try). Append `split.note` to the `roleNudge` param (lead additionalContext, reassign it); add `split.mapSuffix` to the suffix in withAdditions (after the code index line); `if (!isCanary) logWriterSplit(split.row)`.
2. plugin.json options (type/title/description with labelled defaults and source numbers): writer_split (bool, true), writer_split_max_deliverables (4), writer_split_window_tokens (150000), writer_split_max_share (0.6), writer_split_map_budget_tokens (800; 0 = no map). Add `writer_split` to holdout_features default list.
3. feature-registry.mjs: entry `{ id: 'writer_split', class: T, holdout: ho('off','review_fix',1.0), options: ['writer_split*'], hooks: [], guards: [], cost: 'inject', saving: hold('writer spawns ending partial or at the handoff limit, held-out vs control') , benefit: null }` placed after scope_tripwire. Run tests/feature-registry.test.mjs, holdout.test.mjs, feature-ledger tests.
4. tests/writer-split.test.mjs: fixtures via makeFixture/runHook('hooks/spawn-guard.mjs') like tests/code-index-brief-memory.test.mjs (small, 6 deliverables, code+install+review span, large named files with a code.db via openCodeDb, off). Check estimate row, flag, note text in hookSpecificOutput.additionalContext, map in updatedInput.prompt and budget, silent when CLAUDE_PLUGIN_OPTION_WRITER_SPLIT=false.
5. Docs: short section in README where spawn hooks are described; docs only, no CHANGELOG/version/marketplace.
6. Run node --test on tests/subagent-context*, spawn-*, code-index*, feature-registry*; measure spawn-guard latency with and without (fixture spawn, 10 runs, WRITER_SPLIT on vs off; target +20 ms).
7. Land: commit, git push -u origin HEAD, git fetch origin, git merge --no-edit origin/release/0.36.1, retest, git push origin HEAD:release/0.36.1.
8. Report: merge sha, test counts, hook used, defaults, latency, one-line CHANGELOG entry, RISK.
