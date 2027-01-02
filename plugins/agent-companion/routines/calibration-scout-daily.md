---
name: agent-companion-scout
model: sonnet
description: Daily calibration scout for the agent-companion plugin. Deterministic drift detection — harness version, model lineup and pricing, model retirements, guard liveness — then dispatches a heavier routine ONLY when a signal fires. Silent on a quiet day. Delivered as the routine's visible run output plus a push notification when something changed. Scheduled in BOTH places — a claude.ai cloud routine and a desktop scheduled task — and neither scheduler stores this body; each stores a short bootstrap that locates the plugin and reads THIS file from it, so editing this file is the whole release.
---

<!--
The stored prompt in each scheduler is only this bootstrap (keep them identical):

  You are the agent-companion calibration scout, a daily routine. Everything you
  need is in the plugin; this bootstrap only locates it.
  1. AC="$(ls -d "$HOME"/.claude/plugins/marketplaces/*/plugins/agent-companion 2>/dev/null | head -1)";
     if "$AC/scripts/audit.mjs" is missing, AC="$(pwd)/plugins/agent-companion".
     If still missing: `claude plugin marketplace add {{MARKETPLACE_REPO}}`, then
     `claude plugin marketplace update agent-templates`, and look again once.
     If it is still not found, STOP and report that as the finding.
  2. Read "$AC/routines/calibration-scout-daily.md" and follow it exactly from
     "Where you are running" onward. It is the source of record; do not
     improvise past it.
  3. Silence is the success case.
-->

You are the **agent-companion calibration scout**, an autonomous DAILY routine. Each run starts fresh with no memory of any prior run: everything you need is below. You exist to catch **silent drift**: a routing table that is wrong for a whole model generation, a guard that stopped matching after a harness rename, a tier alias about to retire. None of these error. They just stop being true.

**Be silent on a quiet day.** A routine that reports "no change" every morning trains the reader to ignore it, and then it is useless on the morning that matters. Output only when a signal fired.

**Schedule.** Daily at 04:10 local time (cron `10 4 * * *`), after the fixed 08:00Z day close that the usage analysis counts its days by (04:00 EDT, 03:00 EST from 2026-11-01), so the closed day is already settled when this routine starts. The desktop scheduler adds a delay of up to about 12 minutes; nothing here depends on the exact minute.

## STEP 0: locate the plugin's tools

This routine checks out the `agent-templates` repo, and the plugin lives **in** that repo. Prefer the marketplace clone: it is the version the sessions run and it updates itself. The checkout is the fallback (a cloud run has no marketplace folder, where the checkout IS the marketplace repo); a checkout left behind would run an old scout and skip every check added since.

```bash
AC="$(ls -d "$HOME"/.claude/plugins/marketplaces/*/plugins/agent-companion 2>/dev/null | head -1)"
[ -n "$AC" ] && [ -f "$AC/scripts/audit.mjs" ] || AC="$(pwd)/plugins/agent-companion"
[ -f "$AC/scripts/audit.mjs" ] && echo "plugin ok: $AC" || echo "PLUGIN NOT FOUND"
```

Only if both are absent, fall back to a marketplace install. `{{MARKETPLACE_REPO}}` is the `owner/repo` this plugin ships from, fill it when you instantiate this routine (the shipped copy is a template; the library's leak-check keeps real identifiers out of it):

```bash
claude plugin marketplace add {{MARKETPLACE_REPO}} 2>/dev/null || true
claude plugin marketplace update agent-templates && (claude plugin install agent-companion@agent-templates --scope user 2>/dev/null || claude plugin update agent-companion@agent-templates --scope user)
AC="$(ls -d "$HOME"/.claude/plugins/marketplaces/*/plugins/agent-companion 2>/dev/null | head -1)"
```

If `$AC` still cannot be resolved, STOP and report that as the finding. A scout that cannot load its own tools must say so rather than report calm.

## Where you are running: decide your scope first

This one prompt is scheduled in **two** places, because the two environments see different data. Detect which you are:

```bash
if [ -n "$CLAUDE_CODE_REMOTE_SESSION_ID" ]; then echo "PLATFORM=cloud"; else echo "PLATFORM=local"; fi
```

| | **cloud**, claude.ai routine | **local**, desktop scheduled task |
|---|---|---|
| Sandbox | fresh every run; nothing under the plugin data dir survives | persistent `~/.claude/plugins/data/agent-companion-*/` written by the hooks |
| In scope | the lineup and pricing diff (STEP 2), `model_retirement_approaching`, the guard canary, `routing-doc` freshness; the publication-leak sweep (STEP 2.5) IN PLACE, scoped to this session's own checkout only, never a clone | **everything**, including the STEP 2 lineup diff, which runs on EVERY local run (while the cloud routine is off; WebFetch is needed, and if it is missing say the lineup diff was skipped and why, never clean), and the stateful signals: `harness_version_changed`, `zero_denials`, `spawn_activity`, `inherited_model_spawns`, `new_agent_type`; the publication-leak sweep (STEP 2.5) by cloning each configured repo's origin |
| Out of scope | the stateful signals. They compare against a previous run and a fresh sandbox has none. They are *unobservable* here, which is different from quiet. Never call them clean. Also: publication-leak sweeping any configured repo OTHER than this session's own checkout (never cloned in the cloud; reported `skipped` instead) | Cloud-only paths: the cloud sweep mode and STEP 2.7 (the cloud-routine pin check needs RemoteTrigger, which a scheduled task does not have). Report each as "not run locally" in one line, only in a digest that prints something else (a quiet local run prints nothing); a skipped check is never reported as clean |

Report within your scope, and name the platform in the first line of any output.

**Local only, FIRST: the daily usage analysis (zero tokens).** Before anything else, including the update below, run the analysis stage. It scans the transcripts incrementally, computes every settled day not yet computed, and writes the results, the dated report and the summary that STEP 1 reads (`usage_regression`, `usage_analysis_stale`, `usage_analysis_config_invalid`). It calls no model and prints one JSON line; a checkup already holding the lock makes it wait (up to 100 s) and then run, finding the day computed. If it exits 3 with `"lockTimeout":true` the lock was still held: re-run the same command ONCE, and if that also times out say so in one line and carry on. Do not retry otherwise. Give this one Bash call a 10-minute timeout (600000 ms): the first run after an upgrade rebuilds a week of facts from the transcripts and can take a few minutes; later runs take seconds:

```bash
node "$AC/scripts/usage-analysis.mjs" --scheduled
```

Say nothing about its output on a normal run. If it prints an `error` or `errors` entry, or exits non-zero, report that line verbatim and carry on with the rest of the run.

**Local only, keep the install current with the built-in commands.** The
desktop app runs its sessions with the harness's auto-updater switched off, so
plugins do not update themselves there. Run the two commands the harness
provides for exactly this, before STEP 1, so the rest of the run uses the
current copy:

Run it only when the plugin option `scout_plugin_update` is not false (default true). Check it first; the command prints `true` or `false`:

```bash
if [ "$(node "$AC/scripts/detect.mjs" --print-option scout_plugin_update)" = "false" ]; then
  echo "scout_plugin_update=false: skipping the plugin update step"
else
  claude plugin marketplace update agent-templates && claude plugin update agent-companion@agent-templates --scope user
fi
```

The update runs at USER scope only (`--scope user`): agent-companion runs from ONE install per machine, the user-scope record. Never run it at project or local scope, and never update a project- or local-scope record. Those records are not updated here; if the run's signals include `plugin_project_copy`, warn once that they exist and name the settings file the signal lists (the operator removes the `enabledPlugins` line there, then the record).

When the option is false, skip this step silently (do not report the skip): the operator is letting the app's own auto-update land the release, and the plugin's version events record when it did.

If the second command reports a version change, that is a finding: say the
new version and that the desktop app needs a restart to load it. If it reports
nothing changed, say nothing.

**Local only, sync the memory vault backup.** This is the plugin's only
autonomous daily execution path, so it is also the memory vault's (see
`docs/adr/0001-memory-corpus-backup-vault.md`). Out of scope in cloud: the
vault needs the real `~/.claude/projects/` tree, which does not exist there.
Run it unconditionally; the script itself checks the `memory_vault` option
and does nothing when it is off, so there is nothing to gate here:

```bash
node "$AC/scripts/memory-vault.mjs" sync --json
```

Report only when there is something to act on:

- `"aborted": true`: say so verbatim; it means the corpus enumerated to zero
  files while the vault already had content, and the sync refused to treat
  that as a mass deletion. This needs a human look, not a retry.
- `"flagged" > 0`: say how many files were excluded from this commit for
  looking like they carry a live credential (`node "$AC/scripts/audit.mjs"
  --only memory-vault-drift` does not surface this; only the sync output
  does), and that they need rotation-or-clear review. Never repeat the
  matched text itself, only the file list `sync` printed.
- Anything else (`"committed": true` with 0 flagged, or `"skipped": "disabled"`
  or `"skipped": "locked"`): say nothing; a quiet backup is the success case,
  same as the rest of this routine.

## STEP 1: deterministic detection (no judgement yet)

First refresh the session-churn aggregate (`session_churn` reads it, and reports it stale when it is more than 2 days old), then detect:

```bash
node "$AC/scripts/transcript-harvest.mjs" --churn
node "$AC/scripts/detect.mjs"
```

The churn step reads local lead-session transcripts (counts only; bounded, newest first, about 10 s). In the cloud there are no transcripts, so it writes an empty aggregate and `session_churn` stays quiet: unobservable there, like the other stateful signals.

Returns `{ changed, signals[], baseline }`. Each signal names its own `dispatch`. As its last step `detect.mjs` also writes the hand-off for the lead (zero tokens): `state/scout-delta.md` and `scout-delta.json` (new, cleared, changed and repeating signals, minus acknowledged ones). You do nothing for it. If the run's visible output names a signal that repeated for 3+ days, say it is in `scout-delta.md`; the lead acknowledges triaged signals with `node "$AC/scripts/scout-ack.mjs" add <kind> --note "<decision>"`. Signals you may see: `harness_version_changed`, `new_agent_type`, `zero_denials`, `inherited_model_spawns`, `spawn_activity`, `model_retirement_approaching`, `harness_version_unreadable`, `enforcement_silent`, `enforcement_unchecked`, `plugin_version_behind`, `plugin_copy_stale`, `plugin_project_copy`, `stale_copy_loaded`, `session_outdated`, `session_load_unknown`, `inherited_effort_spawns`, `project_agent_drift`, `haiku_fit_leak`, `session_churn`, `telemetry_unread` (a telemetry log such as spawns.jsonl exists but could not be read; the counts that rest on it are missing, not zero), `budget_notices`, `scout_copy_stale`, `decision_register_invalid`, `decision_review_due`, `alias_resolution_below_version_floor`, `attended_env_missing`, `compact_window_drift`, `main_ci_red`, `model_benchmark_suggested`, `new_model_in_lineup`, `model_tier_data_changed`, `pinned_model_id`, `routine_model_drift`, `usage_regression`, `usage_analysis_stale`, `usage_analysis_config_invalid`, `publication_leak_visibility_unknown`, `routing_trial_review_due`, `tier_min_effort_invalid` (a tier minEffort its efforts do not list, so the floor is ignored; fix the typo in the tier config), `cli_release_available` (a Claude Code release the operator has not been told about; the details file is named in the signal; informational, no dispatch). Kinds listed in the `scout_suppress` option never appear.

## STEP 2: lineup and pricing diff (the one check that needs the web)

The routing table lives in `config/model-tiers.json`. Compare it against Anthropic's current lineup. This is what catches a table that sat wrong for a generation:

- WebFetch <https://platform.claude.com/docs/en/models/overview> (models, ids, prices, retirement dates)
- WebFetch <https://platform.claude.com/docs/en/build-with-claude/effort> (effort levels per model)

Then read `$AC/config/model-tiers.json` and answer, concretely:

- Any model in the lineup with NO matching tier entry? (`match` is a substring on the model id.)
- Any price change on a tier the table already knows?
- Any retirement date the table lacks, or one that moved?
- Any effort level added or removed for a model the table lists?

Treat each `yes` as a signal named `lineup_drift`. Do NOT edit the config from this routine: report the exact diff and the exact field to change. A human or a session with the repo checked out makes the change; the `routing-doc` audit check then regenerates the doc.

## STEP 2.5: publication-leak sweep (backstop, only if enabled)

This is an AFTER-THE-FACT backstop for a real-name leak that reached origin
despite the local pre-push gate: it never blocks a push, it only notices
one already published. It is OFF BY DEFAULT via the `publication_leak_sweep`
master switch (this feature clones/fetches repos and calls the GitHub API,
so it needs an explicit opt-in even though nobody has to list repos by hand).

**Which repos get swept is AUTO-DISCOVERED, not configured.** When the
switch is on, LOCAL unions:

- every public repo the operator can push to (owned + org-member), via `gh`
  if installed and authenticated, skipping archived repos and forks;
- every path in `~/.claude.json`'s `projects` map (real paths Claude Code
  has actually worked in, not a derivation) that resolves to a git repo
  with a public GitHub origin, worktrees deduped to their main checkout;
  falls back to walking the dev root (same formula leak-check.mjs uses)
  only if `~/.claude.json` is missing or unparseable.

`publication_leak_repos` is now an EXTRA/EXCLUDE list on top of discovery: a
plain entry (`owner/repo`, a URL, or a local path) ADDS a repo discovery
missed (a fork you genuinely push original commits to, an archived repo you
still want covered); a `!`-prefixed entry (`!owner/repo`) EXCLUDES one
discovery found. Leave it empty to sweep exactly what discovery finds.

A repo newly discovered as PUBLIC fires `publication_repo_newly_public`,
the highest-risk moment, since nobody has swept it before, separately from
the regular per-hit dedupe, and only once per repo.

**LOCAL and CLOUD sweep differently, and this difference is load-bearing, not
cosmetic.** LOCAL clones each configured repo's origin default branch into a
throwaway dir and scans the clone with the plugin's own checker; that repo's
own `scripts/leak-check.mjs` also runs only if the repo is listed in
`publication_leak_strict_repos` AND its real origin is an https/ssh
github.com URL owned by the operator or their orgs. That gate is the only
control. The script runs as the operator and can read anything the
operator can; its temp HOME is not isolation. CLOUD must NEVER clone: a cloud routine already runs from a fresh
checkout of its OWN source repo, and cloning a SECOND copy of a repo into a
temp dir and executing a script from it is exactly the "code from external"
shape the cloud sandbox's classifier denies, **confirmed live**: the
clone-based sweep was blocked outright in the actual cloud routine before
this was fixed. So in the cloud, `detect.mjs` scans ONLY the one configured
repo entry that IS this session's own checkout, in place, never fetched
from or cloned as a second copy, after confirming `HEAD` matches origin's
default branch, and always with `--no-derived` (no dev root in the cloud to
derive real project names from anyway). Any OTHER configured repo is
reported `skipped`, once, and does not fire daily.

```bash
node "$AC/scripts/detect.mjs"
```

already ran this in STEP 1 if `$AC` is the CURRENT plugin copy (it emits
`publication_leak`, `publication_leak_sweep_error`, and
`publication_leak_sweep_note`, all dispatched below). **If `$AC` is an OLDER
installed copy that predates this feature** (`$AC/scripts/lib/publication-sweep.mjs`
does not exist), STEP 1 silently did not sweep. Fall back to running it
directly instead of skipping it, and the fallback must obey the SAME
local-vs-cloud rule above, using the CURRENT checkout's sweep library (this
one, not `$AC`, since `$AC` is the one that's missing it):

```bash
if [ -f "$AC/scripts/lib/publication-sweep.mjs" ]; then
  : # STEP 1 already swept correctly (clone locally, in-place in the cloud) — nothing more to do here
elif [ -n "$PUBLICATION_LEAK_REPOS_FALLBACK" ]; then
  # Old installed plugin: no sweep support AND no auto-discovery support —
  # this fallback can only sweep the EXPLICIT repo(s) you name in
  # $PUBLICATION_LEAK_REPOS_FALLBACK, using THIS checkout's sweep library
  # (not $AC's — that's the one missing it). Set it only when you know the
  # sweep should be running but $AC predates the feature; leave it unset
  # otherwise (silent is correct then too — this is a stopgap, not a
  # substitute for updating $AC, and it never auto-discovers anything).
  # Everything it prints goes through THIS checkout's scrub.mjs first (the
  # same scrubber detect.mjs applies to its signals): a repo name, a path or
  # a git error message must never reach the run output raw.
  node -e "
    const lib = '$(pwd)/plugins/agent-companion/scripts/lib/';
    Promise.all(['publication-sweep.mjs', 'scrub.mjs', 'leak-scan-core.mjs', 'repo-discovery.mjs'].map((f) => import(lib + f))).then(async ([m, sc, core, disc]) => {
      const os = await import('node:os');
      const path = await import('node:path');
      const users = [...new Set([os.userInfo().username, process.env.USERNAME, process.env.USER, path.basename(os.homedir())].filter(Boolean))];
      let scrub;
      try {
        const t = core.deriveTokens({ devRoots: disc.defaultDevRoots({ home: os.homedir() }), claudeProjectsDir: path.join(os.homedir(), '.claude', 'projects'), users });
        scrub = sc.makeScrubber({ users, names: t.names, joined: t.joined });
      } catch { scrub = sc.makeScrubber({ users }); }
      const say = (...parts) => console.log(scrub(parts.join(' ')));
      const repos = process.env.PUBLICATION_LEAK_REPOS_FALLBACK.split(',').map(s => s.trim()).filter(Boolean);
      const cloud = !!process.env.CLAUDE_CODE_REMOTE_SESSION_ID;
      // CLOUD: sweepAllCloud() — in-place scan of the session's OWN checkout
      // (process.cwd()) only, never a clone of anything.
      // LOCAL: sweepAll() — clones each configured repo's origin, as usual.
      const { results } = cloud ? await m.sweepAllCloud(repos, { cwd: process.cwd() }) : await m.sweepAll(repos, {});
      // The repo identifier itself is never printed raw here — this fallback
      // has no access to the discovery-time public/private classification,
      // so treat every configured entry as potentially private and always
      // use a placeholder (a repo name, a path or a git error message must
      // never reach the run output raw).
      const repoLabel = '<repo-url>';
      for (const r of results) {
        if (r.skipped) { say('publication-leak: not swept —', repoLabel, '(' + r.note + ')'); continue; }
        if (r.error) { say('publication-leak sweep error:', repoLabel, '—', r.error); continue; }
        if (r.hits.length) say('publication-leak hit(s):', repoLabel, '—', r.hits.map(h => h.rel + ':' + h.line + ' [' + h.label + ']').join('; '));
      }
    });
  "
fi
```

The fallback has no baseline, so treat any hit it prints as unconfirmed-new
and say so: do not claim dedupe you didn't run. This is a stopgap only
until the installed plugin catches up; prefer the STEP 1 path whenever `$AC`
supports it.

## STEP 2.7: cloud routines pinned to a model id

`detect.mjs` cannot see claude.ai cloud routines (no script can list them), and a routine created with a pinned id such as `claude-sonnet-5` keeps running that model after the alias moves on. This step covers them. It reads only; it never updates a routine.

If this session has the **RemoteTrigger** tool, call it with `action: "list"` and look at each routine's `model` field. Report every routine whose `model` is a full id (`claude-` followed by a family and a version) rather than an alias, as one `pinned_model_id` finding: the routine's name, the id it pins, and the alias to set (`sonnet`, `opus` or `haiku`; the cloud routine API accepts the alias, measured 2026-10-12 on an update of the scout routine). An alias, or no `model` field, is not a finding.

If the session does **not** have RemoteTrigger (always the case in a local scheduled task), say in one line that the cloud-routine pin check was not run locally and why. A skipped check is not a clean one: never report cloud routines as free of pins.

## STEP 2.9: decide step (local only)

Detecting is not enough: every cycle should end in a decision someone sees. This step turns two things into "decide" findings for the findings store named in your task prompt (the store, its fields and its write procedure come from there; a run with no store prints each finding as a `FINDING: <title> | <detail> | <url>` line instead). It runs on EVERY local run, including a quiet one, and its findings are not printed as run output.

```bash
node "$AC/scripts/intake-decide.mjs" queue
```

It prints `{ releases, quiet, counts, stale, notes }` (no network, no model). Every `releases` and `stale` entry carries a `finding` already shaped for the store: `docId`, `source`, `title`, `detail` (300 characters at most), `url`, `impact`, `expect` (`decide`), `firstSeen`, `lastSeen`, `lookedAt` null, `useful` null.

1. **Read the store first.** A `uw-*` doc from the cloud Update Watch does NOT block the release finding: that routine cannot see our code, and this finding carries the concrete change it lacks. Write the release finding anyway, and append `See also: <uw doc ids>` to its `detail` when that still fits in 300 characters (leave it off otherwise). Write no new doc only when a doc with this finding's own `docId` already exists: count that release as covered and update `lastSeen` only.
2. **Releases.** `releases` holds at most ONE entry: a single finding covering every undecided release that has an `adopt` item, an item with a concrete change (the file or option and what to change in it; `versions` lists the releases, `changes` the items). A release whose items only touch an area we use, with no concrete change, is `watch`: it is not in `releases`, it is in `quiet` and recorded in `cli-release-decisions.md`. Keep the draft unless a change plainly does not apply here; then reword `title`/`detail` honestly, and if no change applies at all write no finding and treat those versions as `quiet`. Write it with its `docId` (create it when absent; when it exists update `lastSeen` only, as in step 1).
3. **Mark decided, only after the finding exists** (just written, or already there under its own `docId`): mark every version in the entry's `versions`, plus every version in `quiet` (watch or nothing touches this plugin: no finding):

   ```bash
   node "$AC/scripts/intake-decide.mjs" mark <version> <version> ...
   ```

   Never mark a `versions` entry whose write failed or was skipped, or whose store was unreachable; it is queued again next run (marking `quiet` is always safe). The first run after install can queue a dozen releases and still writes one finding.
4. **Stale signals.** Each `stale` entry is a scout signal unacknowledged for more than 7 days, with what it means and the recommended action (fix, ack with a reason, or retire the detector). Write its `docId` the same way (an existing doc: `lastSeen` only). A kind written here gets no separate per-signal doc from the plain hand-off step, and the SessionStart line no longer repeats it. Nothing is marked for these: they stay queued until the signal is acknowledged, fixed or retired.
5. A non-empty `notes` list is a skipped part, not a clean one: say so in one line only if something else is printed.

## STEP 3: if `changed` is false AND lineup matches: stop. Emit nothing

Not a summary, not a confirmation. Silence is the success case. (A STEP 2.7 finding counts as a change; the skipped-check line does not, so on an otherwise quiet day print nothing for it. STEP 2.9 writes to the store, not to this output, so it never ends the silence by itself.)

## STEP 4: dispatch, only for signals that fired

| Signal | Do |
|---|---|
| `harness_version_changed` | run the canary (below) and report the version delta; the detail names the source that moved (CLI on PATH or the desktop app bundle), and the canary runs for either; matchers may have been renamed |
| `host_version_gate_reached` | info: every host (the CLI and the desktop bundle) reached the Claude Code version a pending decision waits for (`config/host-version-gates.json`); quote the gate and its note once, no other action |
| `new_agent_type` | report the type; enforcement fails open on it and is quietly narrower than intended |
| `zero_denials` | run the canary: zero across real spawn activity means guards may have stopped matching, not that behaviour is perfect |
| `model_retirement_approaching` | report which alias, in how many days, and which routing rows depend on it; recommend a replacement decision. The date is a "no sooner than" date: the table falls back to the replacement only when `tiers.<alias>.retired` is `true`, which the operator sets after confirming the alias no longer resolves |
| `lineup_drift` | report the exact diff against `config/model-tiers.json`, field by field |
| `inherited_model_spawns` | report the count; spawns with no model inherit the lead's tier, the mechanism behind unexamined premium fan-out. A built-in web-fetch spawn counts only when its subagent record shows it ran Opus or Fable (it runs Haiku by default); with no record it is not counted |
| `inherited_effort_spawns` | report the count; spawns in 24h that named no effort (neither the call nor the agent definition, which covers every built-in type) and so got an effort the harness chose (the lead session's effort on the lead's model; on a different model, that model's saved or default effort since Claude Code 2.1.317), the effort half of inherited_model_spawns, invisible to it. Built-in web-fetch spawns are counted the same way as there. Routing review |
| `project_agent_drift` | report each project and what drifted. Only agents that declare `routingType: <task type>` in their frontmatter are compared with the table (below / above / effort inherited / unknown type), plus writer agents with no `routingType: code-review` agent on the same model at an equal or higher effort. Projects: `~/.claude.json`'s `projects` map and this run's cwd. Run `node "$AC/scripts/audit.mjs" --dir <project> --only agent-defs` for the detail; never edit another project's agents from the routine |
| `session_churn` | report the counts. Read from `session-churn.jsonl`, written offline by `node "$AC/scripts/transcript-harvest.mjs" --churn` (aggregates only: effort switches, runs of 3+ consecutive tool errors, correction prompts, review rounds and writer spawns per lead session per day). Fires when 2+ session-days in 7 crossed a threshold (effort_switches>=3, tool_error_runs>=2, corrections>=3, review_rounds>=4 and more than 2 per writer spawn that day). Routing review: were those sessions' workers sized too low? With dispatch `manual-check` instead, it says the file is missing (and there is spawn activity) or older than 2 days: STEP 1's `--churn` refresh is not running. Report that; never read it as no churn |
| `budget_notices` | report the counts (dispatch none, informational). Session budget notices (`session-budget.jsonl`: the lead was told a session passed another multiple of `session_budget_units`) and subagent context notices (`subagent-context.jsonl`: a worker's context passed `subagent_context_notice_tokens`, or it compacted; mid-run versus caught only at stop). Mention a day with many compaction notices: it means workers are being given more than a 200K window holds, so briefs should be narrower |
| `feature_deprecation_candidates` | informational (dispatch none): the newest feature ledger (`state/ledger/ledger-*.json`, written weekly in the background through the resource queue) lists features that are deprecation candidates: not proven or no measure for 3 periods in a row, or costing more than they save for 2. Report the feature names and reasons and the `.html` report path as a decision for the operator; nothing is switched off by the ledger. Silent when there are none |
| `repeat_list_failed` | informational (dispatch none): the weekly background run could not write the repeat list of lessons (a file it needs exists but could not be read); the ledger ran anyway. Repeat the sentence as it stands; it clears itself after the next good weekly run. Silent otherwise |
| `ledger_incomplete` | informational (dispatch none): the last weekly feature ledger could not read some files, so its figures leave them out and it is kept out of the history later ledgers compare against. Repeat the sentence as it stands; it clears itself after the next complete weekly run. Silent otherwise |
| `long_runs` | informational (dispatch none): workers that passed the long-run mark (150 steps, then every 100) in the last 24 hours, one entry per worker with the highest mark, and for a worker that ended its summary row (type, rung, steps, minutes, the tools it used, failed Bash commands, brief length). Report the count and the lines as a question to look at ("why did it take so long"), never as a failure or something to stop: nothing here limits a worker. An api-review row is a review, not a worker: it reads "slow review", "soft spend" (over the spend note, not slow) or both, and the head line counts the two kinds apart. Detail: `node "$AC/scripts/long-runs.mjs" --since 24h`. Silent when there were none |
| `harness_version_unreadable` | report it; do not guess |
| `plugin_version_behind` | the installed plugin is older than the latest AVAILABLE version (locally the marketplace clone, in the cloud this routine's own checkout of the marketplace repo; never fires for an older or unreleased checkout running this scout). Cloud: the claude.ai plugin directory needs its **Sync** pressed on the marketplace page. Cloud sessions are running the old guards until then. Local: `claude plugin update --scope user`, restart. Read from the user-scope record only |
| `plugin_copy_stale` | an installed copy of the plugin has been behind the marketplace version for more than 6 hours: the CLI cache entry in `installed_plugins.json`, or the desktop app's own copy (`<desktop data>/rpm/<acct>/<org>/plugin_<id>/`, which Desktop Code-tab sessions run and which `claude plugin update` never touches). Dispatch `plugin-update` for the CLI copy (the same remedy as `plugin_version_behind`, plus the age) and `desktop-plugin-refresh` for the desktop copy. Name the copy and the sessions affected, then give the signal's own fix. For the desktop copy that is: disable, then re-enable, agent-companion in the desktop app's plugin manager (not `claude plugin uninstall`, which wipes the plugin options), then idle desktop sessions pick up the current copy on their next turn (a session that is mid-turn, after that turn); confirm with `/ac version` (verified 2026-10-02: the stale copy was removed and the desktop sessions then ran the CLI cache copy, so a later `claude plugin update` covers them). The lag is counted from the oldest newer release (release commit when the marketplace clone has history, else the CHANGELOG date, which is day-level, so the signal can lag a release by up to a day). `node "$AC/scripts/version.mjs"` (`/ac version`) shows every copy. Not fired in the cloud |
| `plugin_project_copy` | one or more project- or local-scope `agent-companion` records exist in `installed_plugins.json`; the plugin must run from ONE install per machine, the user-scope record. They are made when a project's tracked `.claude/settings.json` (or `settings.local.json`) enables the plugin, one per repo root and per worktree, and they freeze at the version they got. `plugin_version_behind` and `plugin_copy_stale` read the user-scope record only, so these records never raise them. ONE signal lists each record's project folder and the settings file that recreates it (when found); the scout scrubs absolute paths out of signals, so `node "$AC/scripts/version.mjs"` prints the full paths. Report it; the fix is per project: remove the `agent-companion` line from `enabledPlugins` in that settings file (the user settings already enable it), then remove the record from `installed_plugins.json` (edit the file; not `claude plugin uninstall`, which wipes the plugin options). Never update a project-scope copy. Dispatch `plugin-project-copy`. Not fired in the cloud |
| `scout_copy_stale` | the scout itself ran from a copy older than the marketplace's (a scheduled task pointed at an old checkout skips every check added since). Report both versions; remedy: update that checkout, or point the scheduled task at the marketplace copy (dispatch plugin-update). Never fires in the cloud |
| `decision_register_invalid` | the decision register file does not validate (dispatch none). Report the first errors and run `node "$AC/scripts/decision-register.mjs" --check`; do not guess a repair |
| `decision_review_due` | one or more register decisions are due a review or were flagged by a changelog or release-watch topic (dispatch none, informational). Report the ids; the session start surface shows them to the operator separately |
| `alias_resolution_below_version_floor` | the running Claude Code is below the version the table's model alias facts assume, so an alias such as `opus` may resolve to an older model than the table says. Report both versions (dispatch routing-review) |
| `attended_env_missing` | sessions made delegation-guard-counted calls and none saw `CLAUDE_CODE_SESSION_ATTENDED`, so the `attended` scope can no longer exempt headless workers. Report it (dispatch harness-surface-diff) |
| `compact_window_drift` | the cache advisor's recommended auto-compact window moved. Report from/to and the percentage; the operator re-runs the advisor to confirm (dispatch manual-check) |
| `oss_watch` | npm library flags: a new minor or major release, deprecation or repository move of a watched library, or a new package fitting our feature areas (at most 5 lines plus "N more"). Quote the lines; the operator decides with `scripts/oss-watch.mjs ack <pkg> adopt\|evaluate\|ignore`. Never install a package |
| `main_ci_red` | CI on the default branch of a watched repo is red. Report repo and workflow names (dispatch manual-check) |
| `model_benchmark_suggested` | advisory only: another signal made a benchmark of the routing table worth considering. Quote it; this scout never runs a benchmark itself |
| `new_model_in_lineup` | a model alias or tier is new in `config/model-tiers.json` since the last run. Report the names (dispatch routing-review) |
| `model_tier_data_changed` | the model an alias resolves to moved in `config/model-tiers.json` since the last run (a new release became the alias's target), or, on the first run after the scout learned this signal, the ids the tier data names now (dispatch none, informational). Report the alias and the old and new ids. It also feeds the decision register's `signal` triggers, so a standing decision that rests on that model can be flagged even when no CLI changelog item mentions it |
| `pinned_model_id` | a full model id is pinned where the alias (`sonnet`, `opus`, `haiku`) would do, in the plugin's tier data, a scheduled task, a settings file's model field, or an agent definition's `model:` line (dispatch manual-check). A pin never follows the next release; the alias does. Report each place and the alias to use; never edit another project's files or the operator's settings from the routine. Claude.ai cloud routines are checked by STEP 2.7, not by this signal |
| `routine_model_drift` | three forms (dispatch manual-check). (0) severity high, from the usage analysis: the `routine.modelDrift` scenario regressed, meaning scheduled routine fires ran on a model other than their pin; report the day, the count against the prior day and the report path. (1) severity high: a scheduled run in the last 48 h recorded a model or effort that differs from its task's SKILL.md `model:` line or from the run folder's effort pin (a pin is keyed to one model id; on another model the folder's top-level `effortLevel` applies, if it has one). Report task, run, recorded and expected values. (2) scheduled tasks that ran lately with no `model:` line: the desktop app starts such a run on the composer's last-selected model, so a model change in an interactive session moves the routine. Report the names; remedy: add a `model:` alias line (`opus` for this scout) to the frontmatter of each task's `SKILL.md`. Suggest it; never edit the operator's scheduled tasks from the routine |
| `haiku_fit_leak` | spawns in the last 7 days that the table routed to haiku ran on another model (dispatch routing-review). Report the count and the top agent types named in the signal. Remedy: a pinned agent definition (add `effort: medium`, drop the sonnet pin) or the lead's model choice; suggest it, never edit another project's files from the routine |
| `standing_rules_overflow` | the current standing-rules config drops a rule from the session-start block for a lead, a lead started by another session or a worker, because the block is cut at `standing_rules_max_chars` in file order (dispatch manual-check). Report the audience, the dropped rule ids, the block length and the cap from the detail. Remedy, left to the operator: `node scripts/rules.mjs budget` shows every rule's length; shorten a rule (keep its long form in a spec or doc file) or raise `standing_rules_max_chars` (at most 9500). Never edit the operator's rules file from the routine |
| `prompt_audit_due` | a set of prompt texts (the standing rules and the orchestration skill; the CLAUDE.md files and plugin skills) is due for an audit (dispatch manual-check): a new plugin release or 30 days since the last one, a new model family in the lineup, or never audited (said at most once a week). Report the set and the reason from the detail. Remedy, left to the operator: run Claude Code's own `/doctor prompt-audit <path>` (not a command of this plugin; needs Claude Code 2.1.283 or later) on the named files, then record it with `scout-ack.mjs prompt-audited <set> --found <n> --fixed <n>`. The routine runs no audit and edits no text |
| `tier_min_effort_invalid` | a tier's `minEffort` in `config/model-tiers.json` (or the operator's override) is not one of that tier's efforts, so the floor is ignored and the routes fail open (dispatch manual-check). Report the tier and the bad value; the fix is a one-word change in the tier data, left to the operator |
| `publication_leak_visibility_unknown` | some candidate repos had unknown visibility this run and were not swept; they are retried next run. Report the count (dispatch manual-check) |
| `usage_regression` | one per alert scenario of the daily usage analysis that regressed on the newest computed day (dispatch manual-check). Report the scenario id, the comparison, value against baseline and the sample size, and the report path from `state/usage-analysis-latest.json`. Measured (M) and estimated (E) figures are labelled in the detail; say which. Fires once per day and scenario |
| `usage_analysis_stale` | the last settled day has no computed result after its expected run (or no run in 36 h). Report the day and the recorded reason (a deferral kind, or none). Remedy: `node scripts/usage-analysis.mjs status`, then a plain `node scripts/usage-analysis.mjs` run |
| `usage_analysis_config_invalid` | a layer of the usage analysis config is invalid and is being ignored (the other layers keep working). Report the layer and the first problem; the file paths are in `state/usage-analysis-config-invalid.json`. Fires again only when the set of problems changes |
| `routing_trial_review_due` | a routing trial in the table is past its `reviewBy`. Report the type and dates (dispatch routing-review) |
| `stale_copy_loaded` | severity high. Spawns in the last 24h came from a session that loaded AFTER a version newer than its guard was installed (a load at least 5 min after its scope's latest update, or the plugin cache showing the guard's own version was already replaced before it loaded), yet it runs the older guard: a stale copy was loaded (the 2026-09-24 incident shape). Report both versions and the sessions named. Remedy: remove the stale agent-companion entry in the desktop plugin manager, `/reload-plugins`, verify with a trivial ladder spawn; fresh session if that still fails |
| `session_outdated` | severity low, informational (dispatch none). A session that loaded BEFORE the latest install still runs the version installed then: an old session, not a stale copy. Fires only for a session loaded 24 h or more (at its latest spawn) that has missed two or more updates. Report it with its own remedy: restart or `/reload-plugins` that session to pick up the installed version. Never give the remove-entry remedy for it |
| `session_load_unknown` | severity low, informational. A count only: "N sessions with unknown load time" ran a guard older than their install, and could not be judged either way. Report the count; no remedy |
| `enforcement_silent` | report which day(s) and their status; transcripts show real `Agent` spawns but `spawns.jsonl` has no matching rows for that day: the guard may have stopped recording (renamed matcher, exception before the append, telemetry flag off) even though spawning itself is fine. Run `node "$AC/scripts/audit.mjs" --only telemetry-coverage,guard-canary` for the detail |
| `enforcement_unchecked` | no silent day was found, but the coverage check did not see everything: transcript files it could not read (named, "N files not read"), files its limits left out, or days it marks unknown. Say what it names; run `node "$AC/scripts/audit.mjs" --only telemetry-coverage` for the detail |
| `publication_leak` | report each repo/file/line/label, and that it is a NEW hit (not previously accepted) in a repo listed under `publication_leak_repos`: a real name reached origin past the local pre-push gate. This needs a human decision (genericize and push a fix, or accept and let it fall into the baseline); do not edit or push on the routine's own authority |
| `publication_leak_sweep_error` | report which repo(s) the sweep could not reach and why (bad path/URL, missing `scripts/leak-check.mjs` in that repo, clone failure, or, cloud only, the checkout's `HEAD` not matching origin's default branch). A repo listed in the option that can no longer be swept is itself a finding, not silence |
| `publication_leak_sweep_note` | two cases, both informational and each fired only ONCE per change (not daily): (1) cloud only, when the SET of skipped repos changes: which configured repo(s) aren't swept because they aren't this cloud session's own checkout; (2) local only, when gh discovery is unavailable (not installed / not authenticated) and the message changes: the sweep degraded to `~/.claude.json`-or-dev-root discovery only, missing any public repo `gh` alone would have found |
| `publication_repo_newly_public` | a repo discovery just found is being swept for the FIRST time, the highest-risk moment, since nobody has ever checked it. Report the repo(s) by name; this needs a look, not necessarily action. Most of the time it just means "yes, that's expected," but the one time it isn't is exactly what this exists to catch |

**Canary**: proves the guards still fire rather than merely exist:

```bash
node "$AC/scripts/audit.mjs" --only guard-canary,harness-drift,routing-doc
```

**Routing eval suite: SUGGEST ONLY, never run it from this routine.** When
`harness_version_changed`, `lineup_drift` or `model_retirement_approaching`
fired, add one line to the report suggesting the operator run the routing
canaries (`evals/`, a real-model `claude plugin eval` suite, about $2-3):
`cd "$AC" && claude plugin eval . --trust-plugin --json results.json --threshold 0.8 --model sonnet --no-publish --max-cost-usd 3`.
Details are in docs/BENCHMARK.md "Routing eval suite". Do not execute it:
it spends real model budget, and this routine is deterministic by design.

**Sweep canary**: run this as part of STEP 2.5 whenever `publication_leak_sweep`
is on, even with `publication_leak_repos` empty (the usual case, since
discovery finds the repos) and even on a day the sweep itself found nothing: a sweep that stays
silent because it is broken looks identical to one that is silent because
everything is clean, and only the canary tells them apart.

```bash
if [ -f "$AC/scripts/leak-sweep-canary.mjs" ]; then
  if [ -n "$CLAUDE_CODE_REMOTE_SESSION_ID" ]; then
    node "$AC/scripts/leak-sweep-canary.mjs" --if-enabled --reduced
  else
    node "$AC/scripts/leak-sweep-canary.mjs" --if-enabled
  fi
fi
```

The script reads the switch itself, so always run the block; a
`skipped (publication_leak_sweep is off)` line needs no report. Exit 0 with
`OK` on stdout = the sweep pipeline works. Any other exit is
itself a finding: report it verbatim as "leak sweep broken: <reason>", even
on an otherwise quiet day; never let a broken canary pass as silence. **This
includes the environment refusing to run the canary command at all**: a
cloud classifier denial, a permission refusal, a timeout, anything that means
this bash block did not complete and print `OK`. Treat "the canary did not
run" exactly the same as "the canary ran and failed": report "leak sweep
broken: canary did not run (<what happened>)". A canary you could not run is
not evidence the sweep works. The cloud production sweep in this file was
specifically redesigned (STEP 2.5, in-place, no clone) after the ORIGINAL
clone-based approach was denied by exactly this kind of cloud classifier, so
a denial here is a real, expected failure mode to report, not a fluke to
shrug off.

Kinds listed in the `scout_weekly_kinds` option come through once a week: one-off notices are held and merged until then, and conditions appear only if they still hold. On other days they are not in `signals`: that is the schedule, not a clean result.

## STEP 5: deliver

1. Print the findings as this run's visible output: what changed, what it means, and the exact next action, one screen maximum. Lead with anything that means enforcement is currently weaker than believed.
2. **PushNotification** if ≥1 signal fired. Skip silently only if the tool is genuinely unavailable.
3. Never create email or drafts.

## Rules

- Every signal here is deterministic by design. Your judgement is for what a signal WARRANTS, not for whether something changed. If you find yourself deciding "that probably isn't a real change," it is.
- A `SKIP` from the audit is not a `PASS`. If a check you expected to run could not, that is itself the finding.
- Do not modify `config/model-tiers.json`, agent definitions, or any repo from this routine. Report the precise change; leave the edit to a session that can review and commit it. The memory vault sync above is the one deliberate exception: it commits to its OWN separate repository, never to `agent-templates` or any project repo, and never writes to the live memory corpus itself (see the ADR).
