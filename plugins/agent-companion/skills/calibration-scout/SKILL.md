---
name: calibration-scout
description: Daily calibration scout: runs drift detectors and dispatches heavier routines on a signal. Use to run it or check harness drift.
---

# Calibration scout

Runs daily. **Costs almost nothing on a quiet day and says nothing on a quiet
day.** A routine that reports "no change" every morning trains the reader to
ignore it, and then it is useless on the morning that matters.

## Locate the plugin first

`${CLAUDE_PLUGIN_ROOT}` is set **only inside hooks**. In an ordinary shell it
is empty, so a command written with it collapses to `/scripts/audit.mjs` and
fails to resolve, quietly, and in a way that reads like the tool is missing
rather than the path being wrong. Resolve it explicitly:

```bash
AC="$(ls -d "$HOME"/.claude/plugins/marketplaces/*/plugins/agent-companion 2>/dev/null | head -1)"
[ -n "$AC" ] || AC="$(ls -d "$HOME"/.claude/plugins/cache/*/agent-companion/* 2>/dev/null | tail -1)"
[ -n "$AC" ] || { echo "agent-companion not found — is the plugin installed?"; }
```

PowerShell:

```powershell
$AC = (Get-ChildItem "$env:USERPROFILE/.claude/plugins/marketplaces/*/plugins/agent-companion" -Directory | Select-Object -First 1).FullName
```

(Forward slashes on purpose: PowerShell accepts them on Windows, and they
survive being copied through shells and JSON without backslash mangling.)

Every command below assumes `$AC` is set.

## Step 1: detect (deterministic, no judgement)

```bash
node "$AC/scripts/transcript-harvest.mjs" --churn   # refreshes session-churn.jsonl for session_churn
node "$AC/scripts/detect.mjs"
```

Returns `{ changed, signals[], baseline }`. Each signal names its own `dispatch`.

**If `changed` is false: emit nothing.** Step 2b still runs on the scheduled scout. Do not summarise, do not confirm,
do not report that you checked. Silence is the success case.

## Step 2: dispatch

Only for signals that fired:

| Signal | Run |
|---|---|
| `harness_version_changed` | harness-surface diff, then the canary (the CLI or the desktop app bundle moved) |
| `host_version_gate_reached` | info: every host reached a version a pending decision waits for; quote the gate note once |
| `new_agent_type` | harness-surface diff |
| `zero_denials` | canary: guards may have stopped matching |
| `attended_env_missing` | harness-surface diff (`CLAUDE_CODE_SESSION_ATTENDED` below): main-thread calls were counted for a day and no session's hooks saw the variable, so `delegation_guard_scope: attended` can no longer tell a headless worker from the operator's lead |
| `inherited_model_spawns` | routing review (a web-fetch spawn counts only when it ran Opus or Fable) |
| `inherited_effort_spawns` | routing review (spawns that ran at the lead's effort) |
| `project_agent_drift` | routing review (a project's `routingType:` agents off the table, or a writer with no parity reviewer) |
| `pinned_model_id` | report each place that pins a full model id and the alias (`sonnet`, `opus`, `haiku`) to use; a pin never follows the next release. Suggest the change, never edit another project's files. For claude.ai cloud routines, which no script can list, list them with RemoteTrigger when the session has it and report any pinned `model`; otherwise say the check was skipped |
| `routine_model_drift` | a scheduled run's model or effort differs from its task's `model:` line or folder pin, or a task has no `model:` line (the app then uses the composer's last-selected model). Report task and values; suggest adding a `model:` alias line to the task's SKILL.md frontmatter; never edit scheduled tasks |
| `model_tier_data_changed` | informational: the model an alias resolves to moved in `config/model-tiers.json`. Report alias, old id, new id. It also feeds the decision register's `signal` triggers |
| `standing_rules_overflow` | report the audience, the dropped rule ids, the block length and the cap; for session start the operator runs `node scripts/rules.mjs budget`; for dropped spawn-brief or prompt rules they narrow its `when` trigger or shorten it; or they raise `standing_rules_max_chars`. Never edit their rules file |
| `prompt_audit_due` | report the set and why it is due (new release, 30 days, new model family, or never audited); the operator runs Claude Code's own `/doctor prompt-audit <path>` (not a command of this plugin; needs Claude Code 2.1.283 or later) on the files named, then `scout-ack.mjs prompt-audited <set> --found <n> --fixed <n>` records it, with the problems found and fixed. The scout only reports; never run the audit or edit a text from it |
| `session_churn` | routing review (from `session-churn.jsonl`; refresh with `transcript-harvest.mjs --churn`). With dispatch `manual-check`: the file is missing or older than 2 days, so the refresh step is not running; report it |
| `spawn_activity` with `spend-deep-dive` | spend attribution |
| `harness_version_unreadable` | report to the operator; do not guess |
| `teammates_probe_suggested` | the installed Claude Code changed: **suggest** `node "$AC/scripts/teammates-probe.mjs"` in one report line; never run a live teammate test yourself. The binary's team strings are a hint only |
| `teammates_available` | report to the operator: desktop teammates appeared on this build (evidence: a team config listing a teammate). Say that team-era workers cost 0.110 plan units per call against 0.056 now, so a teammate is not a saving by itself |
| `oss_watch` | npm library flags (new minor or major release, deprecation or repository move of a watched library, or a new package that fits our feature areas), at most 5 lines plus "N more". Quote the lines in the report; the operator decides with `node "$AC/scripts/oss-watch.mjs" ack <pkg> adopt\|evaluate\|ignore`. Never install or run a package yourself |
| `main_ci_red` | report to the operator (repo, workflow, red-since, run URL); suggestion only, never re-run or fix the workflow yourself |
| `harness_version_changed`, `lineup_drift`, `model_retirement_approaching`, or any change to `config/model-tiers.json` | **suggest** the routing eval suite (below) in the report; never run it yourself |

### routing eval suite: suggest only, never auto-run

The canaries in `evals/` (`claude plugin eval`) check that a live session
consults the routing guidance and lands on whatever `config/model-tiers.json`
currently routes (the expected answers live in `evals/`, not here; check one
with `node "$AC/scripts/recommend.mjs" --type <type>`), never fable for a
trivial read, and a warrant for any fable request. Each run is a real model call, so the scout
**only suggests** it, in one report line, with the command:

```bash
cd "$AC" && claude plugin eval . --trust-plugin --json results.json --threshold 0.8 \
  --model sonnet --no-publish --max-cost-usd 3
```

Exit 1 means a canary fell below threshold (routing guidance no longer
reached, or no longer what the table says); exit 2 means the run was
partial. docs/BENCHMARK.md "Routing eval suite" has the case list and costs.

### harness-surface diff

Claude Code ships as a compiled binary, and its hook surface is greppable from
it. This is how a renamed matcher gets caught: it produces no error, the guards
simply stop firing.

Locate the binary (`which claude` / `Get-Command claude`), then confirm each
still exists:

- the hook event list
- the `Agent` tool name (the spawn matcher; **not** `TaskCreate`, which is the
  to-do tool: these have been confused before)
- `agent_type`, `agent_id` in the hook payload builder, and that the
  hook-input schema still describes `agent_id` as present only inside a
  subagent and absent for the main thread (the plugin's main-thread test,
  `callerIsSubagent()` in hooks/lib/context.mjs, reads `agent_id`, never
  `agent_type`)
- `userConfig`, `pluginConfigs`, `CLAUDE_PLUGIN_OPTION_`
- `CLAUDE_CODE_SESSION_ATTENDED` in the hook env builder, next to
  `CLAUDE_PROJECT_DIR`, still set to "1" for an attended session and "0" for
  `-p` / SDK / background ones. It is undocumented; the delegation guard's
  default scope (`delegation_guard_scope: attended`) is the only reader. If
  it is gone, the guard counts headless workers again (an absent value
  counts). That is a break, and `attended_env_missing` is the runtime symptom

Anything missing or renamed is a **break, not a curiosity**. Open a fix
immediately, because the guards are already silently inert.

### guardrail canary

Confirm the guards still *fire*, not merely that the config still exists:

```bash
echo '{"session_id":"canary","agent_type":"main","tool_input":{"model":"claude-fable-5","prompt":"no warrant here"}}' | node "$AC/hooks/spawn-guard.mjs"
```

Expect `permissionDecision: "deny"`. Anything else means the guard is broken.

The delegation guard is probed by `node "$AC/scripts/audit.mjs" --only guard-canary`,
which runs it in block mode against a throwaway state dir: a subagent-shaped
payload (it carries `agent_id`) must never be denied, a main-thread-shaped
one (no `agent_id`, no `agent_type`, like every real main-thread call) from an
attended session (`CLAUDE_CODE_SESSION_ATTENDED=1`) must be denied at the
second call, and the same calls from a headless one (`=0`) never. Any finding
means the guard is broken.

### roster sweep: run this whenever a routing signal fires

The drift detectors above watch the harness. This watches the rosters, and it is
where new routing problems actually surface. Run the roster checks across every
project you know of:

```bash
node "$AC/scripts/audit.mjs" --dir <project> --only agent-defs,instruction-budget
```

It will report, in rough order of how much they cost you:

- a reviewer sized **below** the writer it gates, in model or in effort
- an agent with **no model**, silently inheriting the lead's tier
- an effort a model **does not accept** (checked against that tier's `efforts` list in `config/model-tiers.json`)
- a model the tier table **does not recognise**: treated as premium, and a sign
  the table needs an entry rather than that the agent is wrong
- a pin to a model marked **unavailable** on this account
- always-loaded instruction files over budget

Treat a NEW finding as the interesting one. A standing finding you have already
decided to live with is noise; a finding that appeared since the last run means
something changed: a new agent, a new model, or a table that has gone stale.

### regenerate the routing doc: every time the config changes

`docs/ROUTING.md` is generated from `config/model-tiers.json`. If either the
lineup or the table changed, regenerate it so what people read is what the
guards enforce:

```bash
node "$AC/scripts/audit.mjs" --only routing-doc --fix
```

The `routing-doc` check fails when the doc is stale, so a forgotten regenerate
surfaces here rather than as a reader trusting an old table.

### routing review

Fetch the current model lineup and pricing. Compare against the routing table in
`config/model-tiers.json`. Check specifically:

- models present in the lineup with **no row** in the table (this is how a
  premium tier went unbudgeted for months)
- prices that have moved (a tier silently getting cheaper changes the routing
  maths as much as one getting dearer)
- effort levels and thinking semantics that changed meaning

Open a PR against `config/model-tiers.json` on any divergence. Do not silently correct it.
The diff is the record.

### spend attribution

Aggregate transcripts by model and by agent type. Report cost share, tier mix,
and whether the cheapest tier is actually being used. A near-zero share at the
bottom tier means the routing table's lower rows are decorative.

## Step 2b: decide (releases and stale signals)

Detecting a Claude Code release or a signal nobody acknowledged is not the end of a cycle. The scheduled scout runs the decide step (routine STEP 2.9):

```bash
node "$AC/scripts/intake-decide.mjs" queue          # releases[] (at most one), quiet[], counts, stale[], notes[]; no network, no model
node "$AC/scripts/intake-decide.mjs" mark <version>...   # only after the finding exists
```

- **Releases:** one "decide" finding per run (a `uw-*` doc from the cloud Update Watch does not block it; add `See also: <uw ids>` to its detail when that fits in 300 characters; only a doc with the finding's own `docId` means it is already written), covering every unseen release that has an `adopt` item. `adopt` needs a concrete change: the file or option and what to change in it. An item that only touches an area we use is `watch`, and a release with only watch or side-topic items is marked decided with no finding (listed in `state/cli-release-decisions.md`, which each run with undecided releases rewrites). The `adopt` releases are marked decided only once the finding is in the findings store, so a failed write is retried.
- **Stale signals:** a signal unacknowledged for more than 7 days becomes a "decide" finding (what it means; fix, ack with a reason, or retire the detector by adding the kind to `scout_suppress`). The SessionStart triage line stops listing it and says it is in the morning brief.

## Step 3: report

Only if something fired. Lead with what changed and what you did about it. One
screen maximum. Link to detail; do not paste it.

## Hand-off: `/ac scout delta` (show what changed, triage, acknowledge)

The scout writes `state/scout-delta.md` and `scout-delta.json` after every run, with no
model call: signals NEW this run, CLEARED, CHANGED, and the ones repeating for
`scout_repeat_days` (default 3) or more days with nobody having triaged them.
When asked for the delta (or when the SessionStart line says "Scout triage"), run:

```bash
node "$AC/scripts/scout-ack.mjs" show      # re-evaluates against the ledger now, prints scout-delta.md
node "$AC/scripts/scout-ack.mjs" list      # acks: id, kind, match, expiry, active / expired / voided
```

Triage each unacknowledged signal (act on it, or decide to leave it), then record that:

```bash
node "$AC/scripts/scout-ack.mjs" add <kind> --note "<decision reference>" [--match "<detail text>"] [--days 14 | --expires YYYY-MM-DD]
node "$AC/scripts/scout-ack.mjs" remove <id>
```

`add` is refused (exit 1, nothing written) until the scout has run once and written its hand-off state; a corrupt state file gets its own message.

An ack holds until it expires (default 14 days) or the signal changes materially: it grows
by 2+ entries and at least half again, or shows an entry sharing under 60% of its words
with everything acknowledged. Then it counts as unacknowledged again. The plugin README section "Scout hand-off" has the reference.
