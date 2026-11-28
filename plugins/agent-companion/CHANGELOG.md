# Changelog

All notable changes to the `agent-companion` plugin. Dates are UTC.

## Unreleased

- **The API review result line names the target that ran and says when failover happened (scripts/api-review.mjs).** It now ends `..., $X, target primary)`; after a failover it reads `target <name> after <first> was capped (<reason>); failover is configured`, so a lead no longer takes the stderr failover note for a fault and asks the operator. The runner prompt already returns the line unchanged. docs/SELF-REVIEW.md, the generated self-review text (hooks/lib/self-review.mjs, agents/ac-sonnet-high.md) and the README "API targets" section now cover `API: target=<name>` and say failover across configured targets is normal.

## 0.31.80 — 2026-11-28

- **A repeat worker wait whose text merely says "worktree" is rewritten, not refused (hooks/lib/worker-wait-rewrite.mjs).** `tailOwnsCommand` matched `/worktree/` anywhere (a `.claude/worktrees/...` path, a heredoc note), so bash-tail left the wait alone and poll-guard denied it (2 of 3 real Bash refusals in the first hours of 0.31.79). It now asks the worktree-remove decision itself, so only a `git worktree remove` bash-tail rewrites or denies stays owned.
- **poll-guard and bash-tail cannot answer opposite ways for one call (hooks/lib/worker-wait-rewrite.mjs, hooks/bash-tail.mjs).** Cause: a stamp race. The hooks run in parallel; bash-tail could write its stamp for this call (a slightly later clock reading) before poll-guard read it, so poll-guard saw a stamp in its future, judged "not a repeat" and refused while bash-tail rewrote. The stamp now carries the call id and the stamp it replaced, and poll-guard judges the stamp as of before this call. A predicate that fails to load keeps the refusal and is logged as `predicate_error` in the worker-wait row.
- **The worker-wait row records the real outcome (hooks/poll-guard.mjs).** A repeat that bash-tail rewrites is logged `action: 'stand-down'`, not `'deny'`, so release-watch's polling-waste and `guard:worker-wait` counts include real refusals only (the first release showed 19 counted against 5 real).
- **A repeat `git worktree remove <tree>; sleep N` on an existing, link-free tree is now rewritten to run in the background instead of being refused (hooks/lib/worker-wait-rewrite.mjs).** `worktreeRemoveDecision` answers `none` for such a tree, so bash-tail no longer owns the command. Also: the stamp file is written atomically (temp file, then rename), so a reader never sees a half-written stamp.

## 0.31.79 — 2026-11-27

- **The every-prompt hook ends in time on a big lead (hooks/runaway-notice.mjs, lib/session-budget.mjs, lib/interrupted-workers.mjs).** A lead with over a thousand subagent transcripts (1,146 files, about 260 MB) hit the 10 s hook timeout 78 times after an idle spell, and a timed-out hook delivers nothing. The hook now has one 4 s deadline (env `AC_RUNAWAY_DEADLINE_MS` sets it) checked per file and per 4 MB read; the budget scan and the interrupted-worker scan both stop at it and the notices already found are delivered. Each scan saves its progress (the interrupted scan caches size, mtime and result per file under `state/interrupted-scan/`), so the next prompt continues where it stopped and a few prompts later the whole tree is cached and a warm run is well under a second. Notices are the same as an unlimited run.
- **Keep-warm deletes its pending wakeup when the last helper reports (hooks/lib/keep-warm.mjs).** The id of the CronCreate wakeup is recorded (read from the real result shape, `{ id, humanSchedule, ... }` or the text "Scheduled one-shot task <id> ..."); when a helper's notice arrives with no helper left running, the lead is told once to CronDelete that id instead of letting a no-op ping fire.
- **A repeat worker wait runs instead of being refused (hooks/bash-tail.mjs step 0a; option `worker_wait_rewrite`, default true).** A worker's second foreground sleep, poll or watch loop on Bash within the repeat window used to be denied (20 retries, 10m47s in one lead's week). `bash-tail.mjs`, the one hook that rewrites shell calls (only one `updatedInput` survives a call), now returns `updatedInput` with `run_in_background: true` (the sanctioned one-wait form; the loop cap applies) and a one-line note; `poll-guard.mjs` stays out of the way for those calls. Still denied by `poll-guard.mjs`, with the same text: PowerShell, and a command the resource gate, a long-runner wrap or the worktree-remove rewrite would change.
- **Worker-wait stand-down and rewrite share one decision (hooks/lib/worker-wait-rewrite.mjs).** `poll-guard.mjs` stood down for any repeat wait bash-tail did not own, but bash-tail also skips a call a deny or ask rule matches (for example `Bash(sleep:*)`), so neither hook acted and the foreground wait ran. Both hooks now call one predicate, so poll-guard stands down only when bash-tail will rewrite. Residual: a bash-tail crash or timeout after the stand-down cannot be detected across processes.
- **Option `worker_wait_rewrite` is declared in plugin.json (default true).** It was read by both hooks and named here but missing from userConfig.
- **`hooks/lib/poll-guard.mjs` no longer loads the resource gate and the tail wrapper on every PreToolUse call;** poll-guard.mjs imports them on the deny path only.
- **API work gates on the credit that is left, not on the plugin's own budget (options `api_credits_budget_mode`, `api_credits_reserve_usd`; scripts/lib/api-credits.mjs, scripts/api-credits.mjs, scripts/lib/api-spend.mjs).** New default mode `credit`: an account with a balance anchor (the primary, and each `api_targets` entry via `credits anchor <usd> --target <name>`) runs API work while its remaining credit minus a $5 reserve lasts; an account with no anchor keeps the fixed budget; `fixed` restores the old behaviour. A plain `api_credits_workspace_limits` entry is advisory in credit mode and `name=usd!` is enforced; a real Anthropic spend-limit rejection still falls back to the plan. `status` no longer reads the budget as credit and the alert line says the figure is the plugin's own budget and shows both accounts.
- **Credit-gate review fixes (scripts/lib/api-credits.mjs, scripts/lib/api-spend.mjs).** (1) A plain workspace limit is advisory only for an account that has a balance anchor; without one it is enforced again, and `status` says what the gate does (README and `api_credits_workspace_limits` text corrected). (2) An anchor dated before the fetched billing window makes the gate answer plan with a `credits anchor` re-anchor hint, instead of counting credit it cannot account for. (3) The other-accounts lookup in the spend check passes the primary through and is bounded by a deadline.
- **The python-stdin refusal leads with the call that works (hooks/lib/python-stdin.mjs).** No safe rewrite exists (the program is absent, so any rewrite would run something else); the text is shorter and names the script-file form first.
- **The delegation guard's block text carries the repeat instruction in its first paragraph (hooks/delegation-guard.mjs).** Threshold, counting and the block are unchanged; the call still has to be sent again, because a hook cannot both stop a call and run it.
- **Checked, no change:** neither the `update_plan` "Not shown: you are a subagent" refusal nor the Edit "This session is running in an isolated git worktree ... is outside it" refusal is produced by this plugin or by any hook under `~/.claude/hooks` (no such text in either); both come from the Claude Code app itself. Every ladder rung already disallows `mcp__ccd_turn`; only non-ladder agent types (`general-purpose`, `claude`, `Explore`, `Plan`) still see `update_plan`.

## 0.31.78 — 2026-11-27

- **The struggle notice no longer advises a fresh session (hooks/lib/struggle.mjs).** At xhigh, max or unknown effort it said "or a fresh session with a handoff may help"; lead handoffs were measured as not cost effective (2026-11-14), so it now ends "it is likely a missing fact or rule. Name it and record it where knowledge-routing says." Counts and the effort mention are unchanged; worker handoff notices are untouched. To silence the whole detector today: `struggle_detector` false.

## 0.31.77 — 2026-11-27

- **The `fable` tier resolves to Fable 5.2 (config/model-tiers.json).** `claude-fable-5-2` at $8/$40 with cache reads $0.20/MTok (read live 2026-11-27 from the pricing page; the tier said 5.1 at $10/$50), a superseded `fable-5-1` reference entry, and match patterns in model-tiers, model-pricing and compaction so Fable 5, 5.1 and 5.2 (dated or not) each resolve to their own entry. The `fable-5-2` pricing and compaction rows already existed; only the `fable-5` and `fable-5-1` patterns changed there. `docs/ROUTING.md` cache-read table is now derived from the tier pricing (it was a hand-copied row that stayed at $0.25). `bench/estimate.mjs` keeps Fable 5.1 as the judge-vote price anchor (read from the seed's `judgeVoteAnchor`), so `judgePriceRatioToFable` stays 1 for 5.1 and reads 0.8 for 5.2 instead of scaling against the moved tier. Judge eligibility changes: `claude-fable-5-1` is now a superseded id of the fable tier, so it can no longer grade `claude-fable-5-2` or the `fable` alias (before, 5.2 wrongly matched the old `fable-5` reference). A future `claude-fable-5-3` matches no pricing or compaction row and reads as unpriced until a row is added. `model-tiers.json` is v9, updated 2026-11-27.
- **Per-account usage no longer drops or misplaces units (option `claude_accounts`; scripts/lib/daily-checkup.mjs, scripts/lib/usage/runner.mjs, report.mjs, metrics/day.mjs, scripts/usage-analysis.mjs, hooks/lib/session-budget.mjs).** (1) A switch inside an hour splits that hour by the minute each message was sent (new scan-state key `fine`, written only while the option is set and dropped on the next scan once it is unset), not whole to the account at the hour start. (2) Units in hours no switch history covers, or on an account the option does not list, are no account's: the day record gets `unattributed` (`units`, `pct`, `from`; only when above 0) and the line, summary and report say so, so no account reads 0% silently. (3) `week.pace` reads one account's own week (param `account`, id or label; else the account that used most that day) instead of the mixed Friday week; a day record without `weeks` keeps the single-week path. (4) The session budget keeps each message's units by account (state keys `acct`, `ts`, only with the option set) and reads each part against that account's own limit, one clause per account; its log row gains `by_account`. `usage-analysis.mjs run --day D --force` now rebuilds that day's checkup history line from the saved scan state first (new `rebuildHistoryDays`). With the option unset, and no `fine` map left in the scan state from an earlier run with it set, every output is byte-identical to 0.31.76 (tests compare against a fixture generated from origin/main); a leftover `fine` is removed by the next scan.
- **`usage-analysis --force --day D` no longer wipes an old day, and only rebuilds with `claude_accounts` set (scripts/lib/daily-checkup.mjs, scripts/usage-analysis.mjs, metrics/day.mjs).** A day whose week the scan state (16 days of hours) cannot fully cover keeps its history line and the output says why; with the option unset the history file is never touched (byte-identical to 0.31.76); `week.pace` on a 0.31.76 line without `dayUnits` is a gap saying to rebuild it, not "no account used anything".
- **Release hold (scope `releases`) closes the 0.31.75 gaps (hooks/hold-message.mjs, hooks/lib/release-watch-state.mjs).** `git merge release/x` and `git merge origin/release/x` are refused, and so is `gh pr merge <n>` of a PR whose head is a `release/` branch: the head is read with `gh pr view` (3 s timeout) only for a `gh pr merge` command and only while a hold is on; a failed lookup refuses the merge (fail closed: the merge needs the same network). Commands are now matched on their real words: an echoed or printed push line, a commit message, a PR title or body, a heredoc or here-string body never matches (`bash -c`, `pwsh -Command` and `eval` arguments still do).
- **Release hold: the bypasses the review found are closed, and the head lookup has one time budget and the right directory (hooks/lib/release-watch-state.mjs, hooks/hold-message.mjs).** `timeout`/`xargs`/`sudo`/`watch`/`stdbuf` prefixes, unquoted `cmd /c` and `pwsh -Command` (the rest of the line), `bash <<EOF`, `bash <<< text` and `text | bash`, `$(...)` and backticks (also inside double quotes), `iex`/`Invoke-Expression`, a brace glued to the command, a backslash-newline or `git` escape, and a PowerShell path ending in `\"` are now refused; an apostrophe in a `#` comment no longer hides the rest, and text after a `#` is ignored. Every text is parsed in both Bash and PowerShell readings, and what cannot be parsed (`-EncodedCommand`, nesting past 3 levels) is refused. All `gh pr view` lookups in one hook call share one 2.5 s budget (a spent budget refuses the merge without a spawn, so the 5 s hook timeout never lets it run), and the lookup runs where the command runs (`cd`, `Set-Location`, `pushd`, `-R`/`--repo`, `GH_REPO`, a PR URL; an unresolvable directory is refused). A `gh pr merge` naming agent-templates or agent-companion stays refused with no lookup (a merge to that repo's main reaches users through marketplace auto-update); the README says so. The `hold-message.mjs` fast-path line is allowlisted in tests/fixtures/route-readers.
- **A flag that first notified below the hold floor and later meets it restarts the countdown (openFlag).** The grace (`release_watch_hold_minutes`) runs from the first showing at or above the floor, not from the earlier showing; an answered flag stays answered.
- **The pre hook exits before loading anything heavy when no hold file exists (hooks/hold-message.mjs).** It runs on every Bash and PowerShell call; lib/context.mjs and lib/release-watch-state.mjs now load by dynamic import after the check (tests/release-hold.test.mjs pins it with a module-resolve trace).

## 0.31.76 — 2026-11-27

- **Release-watch detectors no longer raise the false flags behind all three false holds (scripts/release-watch.mjs, option release_watch_min_window_minutes).** Root cause analysis of the 7 watch episodes: (1) spawn-rewrites counted denial rows, so one subagent retrying one refused spawn 4 times in 28 s read as 4 events; it now counts distinct agents (agent id, else session id). Chosen over dropping type-required from the guard list because a type-required guard that breaks and refuses every spawn still shows as many distinct agents. (2) partial-share counted planned hand-off endings ("DONE: partial, handoff at <path>", the auto hand-off included), the designed outcome of a long worker; they are left out of the partial count (a worker whose last message is only that line counts as partial-and-planned, not as no status), unplanned partials still count. (3) The baseline was the 7 days before the FIRST install of a chain that never finished, so it drifted weeks behind; each check now compares with the 7 days before the newest release was installed (the chain key of the flag cooldown is unchanged). (4) Releases installed minutes apart each got a check 20 minutes after the last; a check now waits until its window (since the later of the last conclusive check and the newest install) is at least 60 minutes (option release_watch_min_window_minutes) and then covers every due slot of every release at once. Tests replay the recorded episodes with invented ids: the E7 window gives no flag and no hold, a hand-off guard that rejects valid hand-offs (E3) still flags.
- **Usage per claude.ai account (option `claude_accounts`; hooks/lib/account.mjs, scripts/lib/daily-checkup.mjs, scripts/lib/usage/runner.mjs and report.mjs, hooks/lib/session-budget.mjs).** Two accounts with different weekly resets and limits were mixed into one Friday week, which gave a wrong pace figure. The new option lists accounts (id, label, weekResetUtc, weeklyLimitUnits, limitChanges by date for a plan upgrade). Each hour of usage counts for the account active then (accountAt, from the switch history); the checkup record gets `weeks` (one entry per account: units, limit, % so far, elapsed, pace at reset); the SessionStart line, the usage summary and report give one week line per account; the session budget notice uses the signed-in account's limit and names it. Default empty: nothing changes, no `weeks` key, output byte-identical. Not per account yet: the scored `week.pace` metric (scripts/lib/usage/metrics/day.mjs) and its regression scoring, the meter reconcile, the day-total percent, the BUDGET allowance; a session that spans an account switch is measured against the account signed in now.
- **`routine_model_drift` no longer flags a run recorded on an alias (scripts/lib/routine-model-drift.mjs).** The app records `sonnet` while a folder effort pin is keyed to `claude-sonnet-5-5`; an alias that is a segment of the full id now counts as that model (the scout false positive of 2026-11-27). Test added.

## 0.31.75 — 2026-11-27

- **Release-watch hold needs a sample floor and, by default, blocks only plugin releases (hooks/lib/release-watch-state.mjs, hooks/hold-message.mjs, hooks/lib/handoff-limit.mjs, hooks/hooks.json).** A 4-event flag (spawn-rewrites, 4 events over 34 spawns) held all agent work for hours. A flag now starts a hold only with at least 8 events and 30 samples (options `release_watch_hold_min_events`, `release_watch_hold_min_n`; 0 = off); below the floor it still notifies. Severity flags meant to hold on one event (`runaway`) are exempt. New option `release_watch_hold_scope`: `releases` (default) refuses only `claude plugin install|update agent-companion`, `plugin marketplace update` and `git push` / `gh pr merge|create` naming a `release/` branch (new PreToolUse `hold-message.mjs --event pre`), with a once-per-session notice; `all` keeps the 0.31.63 behaviour (new agents, resumes, queue admissions and heavy commands refused, workers told to hand off). Undo: scope `all`, floor 0. The status line prints "hold at" only for a flag that can hold. Floor chosen from 93 check rows (README).
- **`API: no` no longer silently keeps reviews off the API (hooks/lib/sg-review-route.mjs, hooks/lib/self-review.mjs, agents/ac-sonnet-high.md, docs/SELF-REVIEW.md).** The plugin text told every writer to put `API: no` in its plan-spawned reviewer brief, so those reviews never routed. The text no longer says it. The guard honours `API: no` only when an API run failed for that brief or diff range in the last hour (route_reason `caller-no`); otherwise it routes normally and records `caller-no-ignored`. New `API: plan` is the deliberate opt-out (`caller-plan`). Reasons added to docs/TELEMETRY.md.

## 0.31.74 — 2026-11-26

- **Token hardening (scripts/lib/api-credits.mjs, api-spend.mjs, api-worker.mjs).** A UTF-16 token file (Windows PowerShell 5.1 `>` / Out-File, with or without BOM) is decoded correctly; before, its NUL bytes reached `spawnSync`, whose TypeError quoted the head of the token into stdout, the ledger and review-verdicts. A token (file or env) holding a NUL or control character is now rejected as a key failure with a fixed message naming only the source, and any throw from the bws spawn is rethrown as the fixed text `bws could not be started` (a key failure, so the job skips to the next target). A relative `file:` path is rejected (absolute or `~` only). `readAdminKey` now honours an injected `cfg.bwsTokenSource`.
- **Skip note and scope.** The worker's skip note now carries the reason, as the review's does. Key-failure skip applies to every target in a category list, the primary included (the list is the user's failover order); documented in the README API targets section.

## 0.31.73 — 2026-11-26

- **Bitwarden token from a file (scripts/lib/api-credits.mjs, api-run.mjs, api-sdk-run.mjs, api-review.mjs, api-worker.mjs).** New option `api_bws_token_source`: `env:<NAME>` (default `env:BWS_ACCESS_TOKEN`, behaviour unchanged) or `file:<path-to-token-file>` (a leading `~` is the home directory; the file is read in the plugin process and trimmed). With a file source, BWS_ACCESS_TOKEN wins when set. It applies to every `bws:` source: `api_credits_key_source`, `api_admin_key_source` and the key and admin key of each `api_targets` entry. The token goes only into the bws child's environment and is in no message: errors name the source (`file:<path>` missing, unreadable or empty), never the value.
- **A named target whose key cannot be read no longer stops the job.** The governor already skipped a target with no token; now a runtime key failure (bws fails, no such secret) in `api-review.mjs` and `api-worker.mjs` also moves on to the next target in the category's list, and past the last to the plan (the review's unavailable result, the worker's `refused_key`), with a note naming the skipped target. No error is thrown. With the options unset the chain is the primary alone and nothing changes.

## 0.31.72 — 2026-11-26

- **Named API targets (scripts/lib/api-credits.mjs, api-run.mjs, api-sdk-run.mjs, api-spend.mjs, api-review.mjs, api-worker.mjs, hooks/lib/sg-review-route.mjs).** New options `api_targets` (named keys, optional workspace, admin key and budget) and `api_category_targets` (an ordered target list per category, review and workers). A run that ends on a spend-limit 400, the enforced 429 (`enforced_spend_limit_reached`, never retried on the fetch engine; the SDK engine's CLI retries a 429 itself, which cannot be stopped for this case alone, so there it fails over once the error surfaces; an ordinary 429 is still retried), a `billing_error` on the SDK engine, credit exhausted or a governor cap answer fails over to the next target; with the list exhausted the job falls back to the plan as before. `--target <name>` (api-review, api-worker, `api-credits.mjs decide|record`) and the brief line `API: target=<name>` pick a target for one job (failover only to the targets after it; an unknown name is an error). Each target has its own breaker and budget lane and every booked run records its target; `status`, `credits` and the cost report group by organization id and show "no cost data" for a target whose admin key is missing or fails. With both options unset behaviour is unchanged.
- **Review fixes for named API targets (second pass).** A governor redirect now wins over the brief's own `API: target=` (a tripped or spent target is not run again: the runner gets the target the governor named). An unknown `API: target=<name>` in a brief is no longer a silent fallback: the hook tells the spawning lead the name and the known targets (additionalContext) and runs the review as for `API: no` (route reason `unknown-target`). The workspace-missing hint names a named target's own `workspace` setting; a failed failover attempt's ledger error and notes are printed. README, plugin.json and tests use generic example target names.

## 0.31.71 — 2026-11-26

- **Release-watch check counts fixed (scripts/release-watch.mjs).** Usage-limit errors no longer count toward `api-errors` (an info line "usage limit hit at <time>" shows instead); workers that ended on the usage limit are left out of both sides of `no-final-status` and reported as a separate count; `hook-signature` counts distinct workers (event count shown beside it) instead of events; `guard:delegation/deny` is measured per active lead-hour (leads with a spawn in the window), so more leads at once do not raise it.
- **Release-watch flag stamps, per-version split and designed denies (scripts/release-watch.mjs, hooks/lib/designed-denies.mjs).** The per-release split of worker metrics attributes each worker by the `guard_version` of its own spawn row (matched on the worker's `toolUseId`); only a worker with no such row is placed by time, and a flag then says "time-attributed" (`versionsBasis`). The flag file's `T`, `version` and `check` now name the release and check that produced the flags (the newest release due in that check), no longer the chain base and the newest install; the chain base is kept in a new `chain` field that the answer cooldown still keys on. A guard deny that works as designed (resource-gate "Heavy command (...) not run", worktree-remove "git worktree remove not run", scope-tripwire "Check in with the lead before...") is no longer a hook error and never a new signature: recognised by a list of deny prefixes kept next to the guards (designed-denies.mjs), not by a guard id (the transcript line carries none). Signatures also collapse paths and numbers (box numbers, counts) before they are compared.
- **Release-watch ack needs ack intent.** A reply answers an open flag only when it says so ("ack", "acknowledged", "keep it", "it's fine", "no rollback" and plain equivalents; the notice now names the wording) and is still human-origin. A question or a request for analysis ("Well analysis please") leaves the flag open and the countdown running.
- **The release owner sees the watch notice first.** `hooks/hold-message.mjs` notes the lead that ran `claude plugin install|update agent-companion` (`state/release-owner.json`). While that session's transcript is live (within 2 h), other leads see the notice only 20 minutes after the flag opens. No known owner: unchanged.
- **`clear` removes the hold-session list.** `state/release-hold-sessions.json` is deleted on clear (a list from an earlier hold at once; the one a lift just wrote stays until its owed messages are claimed, then the next clear removes it).
- **Review fixes for 0.31.71.** Ack detection also takes "yes ack it", "ok ack", "ack thanks", "acked", "ack it please", "ack — keep it", "keep 0.31.71" and "ack 0.31.71" (filler words are stripped inside a clause, dashes split clauses, version numbers survive the split); "don't ack", "ack and roll back" and any question stay non-acks. A later `clear` keeps a cleared hold-session list younger than 12 h, claimed or not, so unmapped held leads still get "hold cleared". The designed-deny list now covers every guard deny of the plugin (env-dump, process kill, plugin uninstall, push delete, Python stdin, handoff limit and streak, the second-sleep refusal) from the guards' own constants, plus three literal entries for the operator's own hooks; a test fails when an exported `*_MSG` constant is missing from the list. The prompt hook records a session as shown the flag only when the flag line itself was shown (not a cleared or owed notice while the owner has first sight). A hook-signature answer given under the 0.31.70 name still holds for the normalised name, so the upgrade does not raise it again.

## 0.31.70 — 2026-11-25

- **Artifact watch alert fix text corrected.** The directive no longer says sharing the artifact as editor fixes a failed watch (tested: it does not for an artifact owned by another organization). It now says to switch back to the owning account; re-sharing may help only within this account's own organization (unverified).

## 0.31.69 — 2026-11-25

- **Artifact watch alerts.** A PostToolUse hook on `ArtifactComments` and `Artifact` detects failed or disconnected artifact watches (structured `arms[]`/`watches[]` fields; the text form only for the Artifact publish line) and tells the session to send one `PushNotification`, say so in its next reply, and give the fix. A SessionStart hook (resume, compact) tells a session that holds watches to list them once. Alerts on a transition into failed (once per failure episode, one 24 h reminder), state per session in `state/artifact-watch/<session>.json`; evidence in `state/artifact-watch-alerts.jsonl`. New CLI `scripts/artifact-watch.mjs` (`scan`, `simulate` against an isolated temp state dir, `status`) and option `artifact_watch_alerts` (default on).

## 0.31.68 — 2026-11-23

- **Plugin text trims.** The leg tier clause no longer repeats the hand-off sentence the writer brief already carries (about 75 characters less per leg spawn), and the first event-turn quiet text drops two sentences the "one line at most" rule already covers (about 55 characters).
- **New option `standing_rules_session_start_max_chars`.** Opt-in cap for the standing-rules text injected at session start (lead and lead-child audiences). Default 0 keeps `standing_rules_max_chars`; spawn text keeps its own cap. `rules.mjs budget` prints the cap and its source per audience.

## 0.31.67 — 2026-11-23

- **Auto handoff record.** When a subagent first crosses its hand-off line, the hook itself writes `<agent>-<id>-auto-handoff.md` next to the directory the brief names for outputs (the state dir otherwise): the brief verbatim, git state, files edited, test and CI commands with their last result, the last assistant messages, and an empty Next steps section. The worker only appends up to 10 lines of next steps and returns `DONE: partial, handoff at <path>`. New option `subagent_auto_handoff` (default on; off restores the 0.31.66 behaviour where the worker writes its own file). Capped at 12 KB; token-shaped values are redacted by a linear-time pass (no backtracking), including common API-key, token and basic-auth shapes. The brief is clipped before redaction, and if the brief cannot be found the record falls back to the tail of the transcript and says so. The `.claude/tasks` fallback location applies only under a `/.claude/tasks/` directory. The hook finishes within a 2 s deadline (git calls 1 s, the diff stat is skipped past half the deadline) and removes its temp file on failure.
- **One suite per release, no separate lander (CONTRIBUTING).** The worker that does the review fix round also lands the release and runs the local Windows suite once, after its last fix, through the resource queue.
- **Wait-cap timing fix.** The wait-cap test now times the cap inside the shell instead of around the spawn, so a slow start under load no longer fails it.
- **API review runs from the range head.** `scripts/api-review.mjs` checks out a temporary detached worktree at the head of the reviewed range and reads the code from there, so the review sees the range even when the caller's checkout is elsewhere. The worktree is removed afterwards (with retries on Windows). Refusals now carry a reason that is recorded and shown to the lead: a single ref is refused ("one ref, not a range"), a path-only range says why, and a git error keeps its first line with credentials removed. The prompt notes that the review ran from a temporary tree, so checks that need `node_modules` are skipped (it is deliberately not linked, so cleanup can never follow a link out of the tree).
- **Review fixes.** Redaction and handoff fixes listed above came from the review; the runaway check treats the new option consistently at both places it reads it.

## 0.31.66 — 2026-11-23

- **Hold clear reaches the sessions that stood down.** Every session shown the post-release hold notice or refused by it is recorded (session id, cwd, transcript path, agent id for a subagent, first and last seen; deduped, capped at 200) in `release-hold-sessions.json`. New `release-watch.mjs held [--json]` lists them; `clear` prints the same list ("message each: <ids>") and stores it with `clearedAt` in the clear row of the history. After a clear, each recorded lead session gets a one-time notice on its next prompt: the hold was cleared at <time> by the operator, resume from your handoff or where you stopped. A subagent is told only to write its handoff and stop (its lead resumes it). Held leads no longer arm a 20-minute cron (each fire re-wrote a cold cache). They stop and wait; `release-watch.mjs clear` maps each held lead to its desktop session (`local_<uuid>`, from the Claude desktop session store), prints "Send each of these sessions a local message now: ...", `--json` carries localSessionId, and a PostToolUse hook plus one-shot Stop block make the lead send them.
- **Release watch counting.** A tool_result repeated in api-request-blob records counts once; handoff-hard-deny counts distinct workers; `status` names an install the 10-minute job has not armed yet (and `--json` gains `pending`).
- **Handoff guard.** A handoff written with Bash (`cat >`, `>>`, `tee`) counts, and `DONE: partial, handoff at <path>` is accepted anywhere in the final message (no more false end-blocks); the hand-off notice asks the worker to put `transcript: <path>` at the top of its handoff file; the opus rungs hand off at 120K (new option `subagent_context_notice_opus_tokens`) instead of 130K.
- **Diff cap.** A Bash `git diff`, `git show` or `git log -p` call now returns at most 400 lines (stat, first 300 lines and the path of the full output to read by range; exit status kept; option `diff_cap`). It applies only in the permission modes listed in `bash_tail_permission_modes`; the README and plugin.json describe that. Built-in session-start rule wording is tightened so the lead-child block fits the 4200 cap again.
- **Hold-clear fix round.**
  - Owed messages reach every lead on every lift: the 10-minute tick, a typed clear and the `release-watch.mjs clear` CLI all queue them, and `held` lists them. Unmapped leads are listed too.
  - Writes to the held and pending session files are locked (file-lock), so parallel sessions no longer lose records. At the 200 cap, subagent records are evicted first.
  - The opus handoff override applies when `subagent_context_notice_high_tokens` is 0 or less.
  - `bashWritesHandoff` matches the handoff file name only, not the whole path.
  - Release watch: the harness "This session is running in an isolated git worktree" block is no longer counted as a hook error or a hook signature (wording is the only handle; the transcript record cannot tell the source). A new signature still needs 5 events.
  - `resource-queue.mjs run` defaults to `box:1` and prints a one-line usage; the pre-push scan runs the lesson word cap (150 words). Both come from the merged release-speed work; there is no separate 0.31.67.
  - CI: see the CI line below.
- **CI runs pre-release only and fast.** `agent-companion-tests` runs on a push to `release/**`, a pull request into `main` and by hand, on Linux only (three shard jobs, `CI_LOCAL_SHARD=<i>/<n>` in `scripts/ci-local.mjs`; the desktop budget, slices and 2-worker default are off on the runner); the Windows run is the local release run (CONTRIBUTING.md, Release gate). `leak-check` runs on `release/**`, `main`, PRs and by hand. One resource-queue test no longer waits out its 60 s timeout.

## 0.31.65 — 2026-11-23

- **Standing worker metrics read the whole week.** The release watch's worker metrics (no-final-status, partial-share, blocked-share, worker-bash-fail, harness-refusals) now pick transcripts by file mtime inside the window instead of the first 2000 in directory order, which dropped about 65% of a week and whole projects. A worker's STATUS is also read from its `SubagentHandback` call. Agent types off the reporting contract (`Explore`, `Plan`, `web-fetch`, `claude-code-guide`, `statusline-setup`) and hook-verification probes are excluded from those metrics and counted under `workers.excluded`. The blocked-share event floor is 5 (was 3), so three blocked workers from other projects' brief problems no longer start a hold. Details: ADR 0008.
- **Per-project command lists.** A per-user `project-commands.json` lists each project's install, test, lint and build command. The spawn hook adds it to writer, fixer, lander, e2e and verify briefs (worktree spawns too), and a resource-gate denial names the listed command; `scripts/project-commands.mjs list|show|set|derive` manages it, and `derive` reads top-level docs first. The queue gate also hoists a leading `cd` before one `( ... )` group.
- **Flag delivery.** The release-watch hold countdown now starts at the first real showing of the flag in an attended session, not at the tick: the tick never sets `notifiedAt`, the first showing does, and the flag line carries `Hold countdown: N min left`. The release watch runs in its own fast `UserPromptSubmit` registration (`runaway-notice --watch`, timeout 5), so a slow budget scan (`--no-watch`, timeout 10) timing out can no longer swallow the flag line. Showing is still never an answer. `status` prints "not yet shown" until then; a revoked legacy ack restarts the countdown at the next showing.
- **Read budget.** Subagent shell reads (`cat`, `head`, `sed -n`, `grep` on a file) and `Read` calls are counted per file. The first big read gets an outline, and a read past 400 distinct lines of one file is denied with a nudge (identical repeats, handoff and brief files exempt; fails open). New options `read_budget` (on) and `read_budget_lines` (400); telemetry fields `source`, `reason`, `lines_read`.
- **Overhead trim.** The `Agent` tool is denied on `ac-sonnet-low`, and `mcp__ccd_turn` is denied on every rung (a subagent cannot use the app's task list or wrap-up). The self-review block in every agent description is shortened; the long form is in `docs/SELF-REVIEW.md`. The context ceiling now has three levels: a warning at 110K, a hand-off notice at 130K for sonnet-high, sonnet-xhigh and the opus rungs, and a hard stop at 150K.

## 0.31.64 — 2026-11-22

- **Release watch v2, stage 2: one chain per baseline, finish rule, standing health, flag migration.** Installs made while a watch is running join its chain: the 7-day baseline is fixed at the first install, each tick runs one analysis, and the rows show a per-version split. A watch finishes only when the newest install has 100 spawns, 60 workers, 600 worker Bash calls and 6 active hours behind it with a clean last verdict and no open flag; otherwise a check is added every 4 h up to 72 h, then it ends as `insufficient-data` (a flag that never holds). A daily standing-health look (last 7 days against fixed ceilings and the 28 days before; one attended SessionStart line, `status` line) reports only and never starts a hold. An open flag from before v2 is re-judged once from its stored sample: below the v2 floors it is closed as "superseded by v2 evidence rules" (the ack stays, no countdown, a hold stays for the operator and `status` says why); still flagging, a non-human ack is revoked and the 30-minute countdown restarts; an unknown sample size keeps the flag. New options `release_watch_finish_spawns|workers|bash|active_hours`, `release_watch_extend_hours`, `release_watch_cap_hours`, `release_watch_standing`, `release_watch_standing_hours`; measurements: `docs/DEFAULTS-ENVIRONMENT.md`. Transcript signatures are now counted after the window filters, so a transcript that began before the baseline no longer counts its hook signatures.
- **Release watch v2, stage 1: human-only replies, minimum evidence, harness refusals, status.** An open flag is answered only by a human prompt (payload origin `human`, or a candidate the next tick confirms against a human record in the transcript); task notifications, peer messages and prompts with no origin never answer it. Every check now returns a verdict (`ok`, `flagged`, `inconclusive`) with its metrics: a window below the evidence floors (options `release_watch_min_spawns` 30, `release_watch_min_workers` 20, `release_watch_min_bash` 200) is `inconclusive` and the watch keeps going instead of closing clean; rolling windows sum inconclusive checks. Harness refusals are their own metric and flag (`harness-refusals`, never a hold). New option `release_watch_ack_ttl_minutes` (10). `status` prints the verdict and metric rows per check. Known gap: the queue-denied count has no cd-prefix split (the gate rows carry no reason field). Measurements behind the defaults: `docs/DEFAULTS-ENVIRONMENT.md`.
- **The resource gate rewrites `cd <dir>; <heavy>`, `cd <dir>` newline `<heavy>` and `cd -- <dir> && <heavy>` too.** Only `cd <dir> && ...` was hoisted before; the other forms were denied with "changes directory after its first step" and workers re-ran them by hand. The cd stays outside the queue (same directory, same exit code, same output), the rewrite is silent (`updatedInput`) and writes the usual `rewritten` row in `resource-gate.jsonl`. Several cds, `cd -P`, extra words, an expansion in the cd and groups are still denied.
- **Wait-loop cap (option `wait_loop_cap_minutes`, default 60, 0 = off).** A background Bash command whose `until ...; do ... sleep ...; done` or `while` loop has no bound is rewritten in `bash-tail.mjs` (step 0b, `hooks/lib/wait-cap.mjs`) so the loop ends after the cap: it prints `wait-cap: gave up after N min; condition never met` and exits 124. The deadline is a `$SECONDS` test in the loop body, not `timeout` (Windows Git Bash can resolve `timeout` to System32's `timeout.exe`). Loops with `timeout`, `$SECONDS`, a counter or `date +%s`, loops without `sleep`, and foreground commands are untouched; silent, with one `wait-cap-rewritten` row per rewrite in `resource-gate.jsonl`. Why: two `until grep -q "^# duration_ms" ...` loops ran 8+ hours on a log that printed `ℹ duration_ms`, keeping their agents and those agents' worktrees alive. New tests: `tests/wait-cap.test.mjs`.
- **Release watch review fixes (round 1).**
  - A flag from before v2 is re-judged under v2 rules when migrated.
  - An answered flag clears on the next clean check.
  - Reply confirmation scans the whole transcript (a deep scan), not only its tail.
  - A flag shown at session start can be answered on the first prompt.
  - The tick confirms "clear hold".
  - The wait-loop cap leaves heredoc commands alone, and its cap is counted per command.

## 0.31.63 — 2026-11-22

- **The spawn guard routes reviews to the API credits (options `api_review_route` off|writers|all, `api_review_high` plan|api).** A review spawn (a parity TYPE) with a diff range in its brief is decided by the credit governor inside the guard and, on `api`, rewritten into an `ac-haiku` run of `api-review.mjs` (the original brief kept in `state/review-briefs/`); RISK high, an Opus review, `API: no`, no or two competing diff ranges, a brief whose API run failed in the last 30 minutes, a reviewer's own spawn and any error pass through as written. `decide --peek` answers without advancing the alternation counter; review-verdicts rows carry `route` and `route_reason`, `api-review.mjs` writes one `route: api` row per API review, and `api-credits.mjs status` prints the API share of all reviews for today and 7 days. Default off; this environment's values are in `docs/DEFAULTS-ENVIRONMENT.md`.
- **API review routing: review-round fixes.** A writer decides its own review once (its reviewer brief carries `API: no`, so the counter moves once per review); the routed runner refuses a worktree whose HEAD is not the range head, a failed API run writes an `ok: false` row (not counted in the share) and a successful one writes the verdict row the reviewer-quality readers fold on; a labelled range line beats a tag range in prose, two competing ranges are `ambiguous-range`; the rewritten spawn drops `isolation` and `team_name`, joins the SubagentStart pending list, and names the review file; `route_reason` is split into `caller-no`, `governor-fallback`, `error`, `repeat`; briefs older than 7 days are pruned.
- **`api-credits.mjs credits [--json]` and `credits anchor <usd> [--date <ISO>]`.** One read-only view of the API credits: used this cycle (billed per workspace and model from the Admin API cost report, plus booked spend not yet billed), remaining against a Console balance you record with `credits anchor` (no API reports the prepaid balance), and the per-category pace caps and workspace limits. Without an admin key, or when the Admin API fails, it shows the ledger-only view with the reason and exits 0. Warns when the anchor is older than one cycle, when spend since it exceeds it (a top-up), or when it predates the fetched billing window. New tests: `tests/api-credits-credits.test.mjs`.
- **Junction-safe `git worktree remove` (option `worktree_remove_safe`, default on).** `git worktree remove` follows a Windows junction and empties its target (a shared `node_modules` was lost this way). Step 0 of `bash-tail.mjs` now rewrites such a command in place, when the tree holds a junction or directory symlink, to the new `scripts/worktree-remove-safe.mjs` (`[-C repo] [--force] <path>`: unlinks each link as a link, then runs `git worktree remove`); trees without links, and other commands, pass through untouched. Bash uses `updatedInput`; PowerShell is denied with the rewritten command unless `resource_gate_powershell_rewrite` is on; a compound line it cannot rewrite cleanly is denied with the manual fix. A settings deny or ask rule on the original leaves it alone. Known gaps: `bash -c "git worktree remove ..."`, `xargs git worktree remove` and aliases or functions are not seen; a path held in a variable is rewritten unconditionally (the script is a safe superset). The worktree lookup resolves a path with the native real path, so a Windows 8.3 short-name path (`RUNNER~1`) finds its worktree and its links are removed as links.
- **Post-release watch, part 1.** New `scripts/release-watch.mjs`: `tick` (run every 10 minutes by a scheduled job; exits 0 and does nothing within about a second when no check is due), `status`, `clear [--by <who>]` and `check --since <ISO>` (the one-shot). The schedule is +1, +2, +4, +8, +12, +16, +20 and +24 h after the install time of the newest installed agent-companion copy; after sleep, all due checks are covered by one run. Each check reads telemetry and worker transcripts (no network, no model) and flags broken-worker and token-bleed signals against the 7 days before the install (or the previous install window); rows go to `state/release-watch-checks.jsonl`. A flag writes `state/release-watch-flag.json`; the new state library `hooks/lib/release-watch-state.mjs` (`isHoldActive`, `openFlag`, `noteReply`, `maybeHold`, `clear`, `flagLine`) also writes `release-hold.json` when the flag stays unanswered for `release_watch_hold_minutes` (default 30; 0 = notify only). A cleared flag is not re-raised for 4 h unless it worsens by 1.5x.
- **Flag line.** While a flag is open and unanswered, or a hold is on, lead sessions see one line at SessionStart (`scout-surface.mjs`) and on every prompt (`runaway-notice.mjs`), telling the lead to push-notify the operator at once and relay the answer. A genuine prompt from the operator marks the flag answered, which stops the hold countdown. Subagents and unattended sessions never see it. The hold is only written here; the stop-work enforcement comes in part 2.
- **Post-release watch, part 2: the hold.** While `state/release-hold.json` is active: `spawn-guard.mjs` denies new Agent spawns and `resume-guard.mjs` denies a SendMessage that restarts an idle worker (a worker still running can be told to hand off); `resource-queue.mjs run` refuses new admissions (exit 75, leases already granted keep running) and `resource-gate.mjs` denies heavy commands with the hold text instead of rewriting them; every running subagent's hard context limit counts as 0 (`handoff-limit.mjs`), so its next tool call is denied with the hand-off instruction while the `*handoff*.md` file, plain git and the final DONE line stay allowed. Nothing is killed. A genuine short prompt saying "clear hold" or "release hold" calls `clear({by:"prompt"})` (in `runaway-notice.mjs`, the one owner of the reply handling) and adds one line saying the hold is lifted. Every read fails open. One shared message (`holdDenyMessage` in `hooks/lib/release-watch-state.mjs`) names the flags and the clear command.
- **Release watch false-flag fix.** Only `deny` outcomes count toward the denial signals (warn, autofix and rewrite rows never flag), and a guard key with no baseline hits is not flagged as new on the first check of an install. New tests: `tests/release-hold.test.mjs`.
- **Flags raised during a hold are reported.** While a hold is open, `flagLine` also names every open flag that is not in the hold's own flag list ("Later checks also flagged: worker-bash-fail (10.7 vs limit 7)."), in the same format as the normal flag line. The hold text, trigger and clearing are unchanged; no change to `tick` or the schedule.
- **Release watch fix round (B1-B3, nits).** B1: `queue-clears` counts only failure clears (dead pid, stale heartbeat, holder past the ceiling, stuck holder or release; not waiting tickets whose requester left, test-run labels or temp worktrees) and judges them against the 7-day baseline rate (2x, at least 10 in the window). B2: telemetry written while a hold is on (plus 5 min) and the hold's own hook errors never count toward a signal. B3: each check is a rate over its own window (since the previous check); the baseline is always the 7 days before install; an answered flag stays quiet unless its rate more than doubles; a repeat of an unanswered flag does not restart the hold countdown. The hold refusal no longer gives the clear command; `clear()` verifies by read-back and a failed delete cannot leave a hold on; the "clear hold" prompt needs the exact phrase and ignores negations, questions and bus or teammate messages; a new guard key flags on its rate per 100 spawns, not on presence. `context-over-150k` is judged against the baseline share (a machine whose baseline workers already often pass 150K no longer flags on routine use). Replay tests over +1..+24 h with routine queue activity and a hold's own denials end with no hold; a real spike still flags and holds.
- **Release watch nits.** N1: any genuine lead prompt answers the flag (so the line shows once in practice; relay it). N2: the 2-minute idle cut-off in `resume-guard` is a heuristic (commented). N3: `git push` stays allowed while held (a worker must be able to save its work); the hold text says a push refused by a queue-routed pre-push gate means commit, write the handoff and report the push pending. N6: the handoff row uses `limit: hold`; the hold is lifted only by the operator, not by a new install.
- **Release watch usage metric fix.** A `check` run with a scratch `AGENT_COMPANION_STATE_DIR` read an empty telemetry dir (the telemetry read followed the state-dir override), so spawns, every telemetry signal and `estUnitsPerHour` came out 0 while worker transcripts still showed workers, and the verdict read "clean" with nothing measured. Telemetry and queue clears are now read from the machine's own data dir (`<claude dir>/agent-companion`, plus the real `%LOCALAPPDATA%\ci-budget` unless the process is a sandboxed test); the override moves only the watch's own run, flag, hold and checks files. `check` and `tick` now report `usage` (worker units per hour and percent of the weekly limit per hour, window and baseline, at the units-per-1% rate of `plan-allowance.mjs`, 28.6 shipped), `estUnitsPerHour` keeps two decimals, `check` prints a `verdict`, and an empty usage source (no spawn rows or no worker transcripts in the baseline, or in a window with 10+ spawns) raises the flag `usage-source-empty` instead of passing as clean. Two more rules: rows the install's live check writes (`session_id` `live-check`, `SYNTHETIC_SESSIONS` in `release-watch.mjs`) never count in any telemetry metric (they alone had raised queue-denied to 31.6 per 100 spawns in the +1h window; without them it is 0 of 19), and `usage-source-empty` is shown in `check`, `tick` and the flag line but never starts a hold (`NO_HOLD_FLAGS` in `release-watch-state.mjs`), so a fresh install with no telemetry cannot hold all work; beside a release flag, the hold still starts and names only the release flag.

## 0.31.62 — 2026-11-22

- **Queue and live-capacity review fixes.** A held lease's live charge now ramps DOWN too: the `.use` sidecar carries a `hold` that starts at the declared size and falls at most one unit per 25 s (`rampDownPerS`), and a job with a history never charges below its expected cpu, so a quiet phase cannot take a box:8 lease to 1 and let a burst oversubscribe the box. Windows ledger move: while older copies are still on `%LOCALAPPDATA%\ci-budget`, every new lease is mirrored there as a stub (units plus heartbeat) and removed with it; rollout requirement: restart every session and update vendored copies, after which the mirror can go. `resize()` on a lease released from outside no longer writes the lease file back. Stuck detection takes its io witness from the tree's own pids, so missing io counters on an elevated child never make a holder STUCK on cpu alone. The STUCK status line under policy `release` no longer quotes the ceiling; two comments in `ci-budget.mjs` reworded for the route-readers scan.
- **Resource gate widened (leg 3c).** The classifier now also queues `xcodebuild`, `cargo build/test/check/clippy`, `dotnet build/test/publish`, `msbuild`, `go build/test`, `pytest`, `jest`, `mvn`/`mvnw`/`mvnd`, `docker build`/`buildx`/`compose build|up`, `vite`/`quasar`/`nuxt`/`next`/`webpack` build, and npm `build` and e2e scripts. Two new classes: `build` (box 6) and `test-suite` (box 8); a user override file merges classes by id.
- **PowerShell tool gated.** `bash-tail.mjs` handles both tools (`hooks.json` matcher `^(Bash|PowerShell)$`); `resource-queue.mjs run --shell powershell` runs the wrapped command in PowerShell with the command passed via the environment. Opt out with `$env:RESOURCE_QUEUE = 0`. Rewriting a PowerShell command is off by default (`resource_gate_powershell_rewrite`, boolean, default `false`): the hooks docs do not say PowerShell honours `updatedInput`, so the gate fails closed and denies with the queued command in the reason.
- **Banned commands.** Empty infinite loops (`while(1){}`, `for(;;){}`) and `taskkill /IM` are refused whatever the resource-gate mode; `RESOURCE_QUEUE=0` does not lift them. For CPU limits on a process use ProcessorAffinity, not a busy loop or a name-wide kill.

- **Gate and hooks review fixes (S4, S6, S7, S8).** S4: the banned-command scan works on scanned words, not text: `while(true){}` / `$true` loops are refused (a do-while `} while(true);` is not), and kill-by-name is refused in its forms (`taskkill /IM` and `/FI IMAGENAME`, `Stop-Process -Name`, `Get-Process | Stop-Process`, `pkill`, `killall`, `wmic process where name ... delete`, through `sudo` and `sh -c`). Escape: `AC_ALLOW_BANNED=1` (as an env var or a leading `AC_ALLOW_BANNED=1 cmd` / `$env:AC_ALLOW_BANNED=1;` assignment) lets one command through. S6: long-running commands are not queued as builds: foreground `docker compose up` (only detached, `--wait` or `--abort-on-container-exit` is a build), bundler `--watch`/`-w`, and npm build scripts with `--watch`. S7: the interrupted-worker notice skips workers the lead stopped with `TaskStop`, ignores interrupts older than 24 h, and keys its once-only claim on the interrupt time, so a resumed worker interrupted again is reported again. S8: a `Rung reason:` line only counts in a declaration position (not in a fence, an indented block or an HTML comment). Nits: `read-cap` honours `allow_large: true` and counts lines with a native `indexOf` scan; `bash-tail` also reads `PowerShell(...)` permission rules.
- **A stated rung reason keeps the rung (spawn-fit).** A brief line `Rung reason: <why>` (plain, listed or bold; text required after the colon), like `Rung: <why>` and `PREMIUM: <why>`, now exempts the spawn from the silent downward fit rewrites: the effort-fit rewrite, the lookup re-route and the over-provision rewrite (`fit_over_rewrite`; a stated rung is no longer denied for it either). The No-Opus-writers rewrite (`opus_writer_rewrite`, `opus_writer_policy`) is NOT exempted: it is the operator's policy (2026-11-14), a writer brief goes to Sonnet whatever it states (a test pins this). Basis: one long session saw 25 effort-fit rewrites (a brief for ac-sonnet-high ran as ac-sonnet-medium); two ci-budget legs briefed for ac-opus-medium that ran as ac-sonnet-high were `opus_writer_rewrite`, which is as designed. Helpers `rungStated` and `premiumStated` in `hooks/lib/brief-directives.mjs`. Briefs without such a line, parity-typed briefs and the policy options are unchanged.
- **Backfill behind a blocked head.** A later box ticket may start first when it shares only the box with the head, the head is not blocked on a lane the later ticket also names, and after the grant `budget - held - request >= the head's box need` (and the same for RAM) still holds. Exclusive and named lanes stay strict FIFO. A head passed over 6 times (`ticket-<id>.passed` sidecar; about one box turnover at budget 16) blocks backfill again. Applies to `run` leases; status shows the same verdict.
- **Sweep on every status and heartbeat call.** `status()` / `resourceStatus()` (and `lease.beat()`, at most every 15 s) now run the sweep in a cheap mode (no process-table call, no admit lock): dead-pid, expired and over-ceiling entries go even when nobody waits (one lease sat 40 h past the 4 h ceiling). A stale-heartbeat lease with a live pid is left to a full sweep. `sweep: false` reads only.
- **A cleared lease is not resurrected.** The `.cleared` tombstone now holds `{pid, at}` and is kept while that pid lives (up to 7 days) instead of 300 s, so a still-running wrapper's heartbeat cannot re-create a lease the ceiling cleared.
- **One clears row per cleared entry.** Several pollers sweeping the same stale entry each logged it (15 of 308 entries had duplicate rows in the live log). Only the process whose rename actually removed the file now appends the row, the `cleared a stale ...` line and the `reclaimed` entry; a process that lost the race reports nothing. Covers leases, tickets, reservations and `release`.

- **Subagent Read cap.** New PreToolUse hook `read-cap.mjs` (inside the `^Read$` block, after read-dedupe): a subagent's `Read` with no `limit` is rewritten via `updatedInput` (all other fields carried over) to at most `read_cap_lines` lines (default 300) and gets an `additionalContext` note saying so, so one whole-file read cannot eat a worker's context. The main thread and reads that already carry a limit are untouched; no permission decision is sent; fails open. Options `read_cap` (true) and `read_cap_lines` (300).
- **Interrupted-worker notice.** On UserPromptSubmit, `runaway-notice.mjs` now lists subagents that were running when the previous turn was interrupted, once per agent id, so the lead resumes or re-briefs them instead of losing the work. Option `interrupted_worker_notice` (true).
- **Continuation wording.** The runaway-check text now tells the lead to brief ONE fresh same-rung worker with the whole remaining build scope (code, tests, fixes, landing), reading only what the handoff or brief names, and never to split the remaining build across several writers; review stays its own agent.

- **Grants log.** Every grant appends a row to `grants.jsonl` (ts, label, project, requested units, `waitedMs`, `waitedBy` per limiting resource, `limiting`, `backfilled`, `overCapacity`, box and RAM held at grant time; rotated at 512 KB) so a week of rows says whether RAM or the box is the real limit. New read-only `resource-queue.mjs grants [--hours N] [--json]`: grants, median and p90 wait, share of wait time per limiting resource.
- **Split-ledger warning.** `status` prints one `WARNING: split ledger` line (and `--json` a `foreign` object) when live leases sit in an old or MSIX-private ledger; nothing when there are none.
- **One ledger on Windows.** The default ledger moved from `%LOCALAPPDATA%\ci-budget` to `<claude home>/agent-companion/ci-budget` (outside AppData; `CI_BUDGET_DIR` still wins). The desktop app is MSIX-packaged: its sessions' AppData writes land in the package's private copy while Task Scheduler daemons see only the real folder, so two ledgers each admitted into an empty box (seen live: box 24/16, app-e2e 2/1, a new holder ahead of 7 queued tickets). While older versions still write the old ledgers, live leases in the real `%LOCALAPPDATA%\ci-budget` and in every `%LOCALAPPDATA%\Packages\*\LocalCache\Local\ci-budget` count toward capacity, read-only (dead pids and leases past the live-holder ceiling are ignored; never written, cleared or released). Status marks them `foreign`.
- **An exclusive lane is never granted over capacity.** The bounded wait (30 min) still lets box and shared resources go over, now logged as `OVER-CAPACITY grant`, but a resource of capacity 1 (app-e2e, gradle-...) keeps waiting past the bound and says so.
- **The admit lock of a live holder cannot be stolen.** Staleness 10 s -> 60 s, and the holder refreshes the lock before each process-table call (up to 20 s each); a lock of a dead process is still taken over at once.
- **Live capacity (option `live_capacity`, default on).** Queue grants follow the machine's real CPU and RAM. Admission also needs free CPU (cores minus reserve, busy cores and what warming jobs have promised) and is capped at the physical core count. A run lease the wrapper tracks is charged its measured tree usage after warm-up (about 80 s; max of the last 4 samples, floor 1, never above declared); anything unmeasured or stale keeps its declared charge. A new job's expected CPU and RAM come from its own history (`usage.jsonl`, 90th percentile over the last 20 runs, at least 3 rows), and a warming lease is charged what it is expected to use. Status holders gain `declared`, `charged`, `measured`, `expected`; every waiter shows a `why:` line; the machine block gains `liveCapacity`. New sidecar `lease-<id>.use`; process snapshots carry CPU time (ps `time=`, Windows kernel plus user time). Reverse: set `live_capacity` to off.
- **Stuck-holder detector (leg 4b, option `stuck_holder_policy`, default `flag`).** The wrapper's reap tick now records the progress of a run lease's process tree in a new sidecar `lease-<id>.prog`: CPU time, I/O transfer counters (Windows: read, write and other bytes; macOS has no counter, so it is never judged stuck on I/O), new or ended processes, and idle-probe activity. A lease with none of these for 15 minutes while held past its expected hold (its limit, else 30 min) is STUCK. Status holder rows gain `progress` and `stuck` objects; the text line reads `STUCK (no progress Nm on cpu, io: held Nm > expected Nm; policy flag: kept)` and the session's Shared resources line shows ` STUCK <age>` in place of IDLE?/OVER. `flag` keeps the lease; `release` makes the sweep free it (logged once; the process is never stopped), the release sticks (the wrapper's heartbeat cannot re-create the lease) and the wrapper logs that the child keeps running without it. Window and expected hold are the `stuck` rule in `config/resource-rules.json`. Needs `reap_policy` not `off`. Reverse: set `stuck_holder_policy` to `flag`, or disable the `stuck` rule.
- **Reaper never stops shared daemons (review fix).** A built-in never-list (Gradle and Kotlin daemons, adb server, pm2 God daemon, MSBuild node reuse, VBCSCompiler, dotnet build-server, watchman, sccache, turbo/nx daemon, git fsmonitor, gpg/ssh-agent, emulator/qemu) is always applied, with `reap_never` added to it; what such a daemon runs is spared too. A process created after the lease ended (the recorded tree's last tick) is never taken, so work a daemon started later for another session survives. On Linux and macOS a recorded leftover reparented to pid 1 or a subreaper is now reaped (it was spared as `under:system`). On Windows each kill is one hidden PowerShell call that re-checks pid and creation time right before `Stop-Process` (a reused pid is skipped), replacing `taskkill /PID`. Reverse: `reap_policy` `dry-run` or `off`.

## 0.31.61 — 2026-11-21

- **Spawns one effort step above the routing table are rewritten.** New option `effort_fit_policy` (`rewrite` default, `warn`, `off`): a ladder-rung spawn whose effort is one step above the table's rung is silently rewritten to the table's rung (`silent_fixes: effort_fit_rewrite:<from>-><to>`). `warn` gives a note only; `off` restores the old two-step threshold. Brief label `Rung: <reason>` keeps the named rung and counts as the opt-out. Basis: usage audit 2026-11-21, 149 spawns one step above the table, about 58-75 extra units.
- **Opus helpers on `ROLE: operate` or `other` can't edit code.** New PreToolUse hook `opus-code-edit` (matcher `Write|Edit|MultiEdit|NotebookEdit`; Bash writes such as redirection or `sed -i` are out of scope) denies such a subagent a Write or Edit of a code file inside a git repo ("Code edits go to a Sonnet writer..."). `.md`, `-detail`, handoff and `-plan` files stay allowed; fails open; `opus_writer_policy: allow` disables it; denials log as guard `opus-code-edit`. `ROLE: operate` with `TYPE: critical-change` now counts as a write leg and is rewritten to the Sonnet writer under `opus_writer_policy: sonnet`.
- **The git-brief hook is fast.** No fetch at agent start (the refresh command and `landed` still fetch); it answers from a per-worktree cache (20 s, keyed on HEAD, ref tip, index mtime, origin ref; it holds only the stable fields, and every hit still runs one `git status` so `uncommitted` and `unpushed` are always fresh) with a 1.5 s internal deadline returning a partial line (outcome `partial`, `?` fields), and spawns no git outside a repository. SubagentStart p95 was 1532 ms (max 4.5 s); a cache hit now takes about 90 ms and a miss about 275 ms (local, not measured over a day of real traffic). New row field `cache` (miss|hit|none).
- **Handoff counts appear in the daily usage report.** Efficiency gains a "Subagent handoffs" part (soft notices with repeats apart, hard denies, end-of-run send-backs, continuations told to the lead, subagents that went over 150K anyway). A day stored before this change says so instead of showing counts. No RUNNER_VERSION change. `handoff-limit.jsonl` gains action `return` (one row when the lead is told to spawn a continuation of a worker that ended "DONE: partial, handoff at <path>").
- New option `lookup_role_policy` (`warn` default, `rewrite`, `off`): a brief with `ROLE: lookup` under another `TYPE:` is judged against the lookup route. `warn` only logs (`lookup_role_logged:<model>/<effort>`); `rewrite` is held until a quality check of haiku on research-style lookups. `effort_fit_policy` no longer affects lookup routing.
- poll-guard and resume-guard fires are logged to `denials.jsonl` (guards `poll-guard`, `resume-guard`, outcome `warn`).
- A worker's handoff is detected only from a real final DONE line with an existing handoff file: `handoffReturnPath` takes the last non-empty line only, a `.md` handoff path without `<>"'|*?` that exists on disk (relative to the hook cwd), so the quoted rule text no longer queues a continuation or skips the end-of-run block.
- The guard's inserted role line now reads `ROLE: <role> (inferred)`; `opus-code-edit` ignores it (only a brief's own `ROLE: operate|other` denies). Its handoff and plan exemptions apply to `*handoff*.md` and `*-plan.(md|json|txt)` only. The effort-fit rewrite skips parity-typed briefs (reviewers).
- Docs: TELEMETRY.md (new `silent_fixes` values `effort_fit_rewrite`, `lookup_role_rewrite`, `lookup_role_logged`; guards `opus-code-edit`, `poll-guard`, `resume-guard`; return action; git-brief cache and partial), USAGE-ANALYSIS.md.

## 0.31.60 — 2026-11-21

- **Workers hand off at a size limit, enforced.** The size notice used to be advice, sent once, and off wherever `subagent_context_notice_tokens` was 0, so long workers ran past 300K and lost their context to compaction. Now (subagents only; the size is read from the worker's own transcript, fail-soft): the soft limit (`subagent_context_notice_tokens`, 110000) sends the handoff notice, repeated every +15000 (`subagent_context_notice_repeat_tokens`); at the hard limit (`subagent_context_hard_tokens`, 150000; 0 = none) a PreToolUse deny lets through only the handoff file (Write/Edit/Read) and git add, commit, push, status, diff and log, so the worker writes its handoff and ends with `DONE: partial, handoff at <path>`. A worker that ends past the soft limit with no completed STATUS and no handoff file gets one `decision: block` per agent id asking it to write the handoff first. The lead is told to spawn a fresh worker of the same agent type and model with the handoff file. New options: `subagent_handoff_limits` (switch, default on), `subagent_context_notice_repeat_tokens`, `subagent_context_hard_tokens`, `subagent_handoff_exempt_types` (empty). An explicit 0 in user config is honoured. The step-150 "carry on" marker is not sent to a worker the hard limit governs. The brevity contract gains a handoff line that shares its file fields with the writer clause. Rows go to `handoff-limit.jsonl` (docs/TELEMETRY.md); the daily-report Efficiency counts are not part of this release.
- **Review fixes (same release).** The hard-limit allowlist is default-deny. (1) A commit message passes in three shapes only: `-m '<literal>'` or `-m "<literal>"` (no `$`, backtick or backslash inside double quotes), the heredoc form only with a QUOTED delimiter, nothing after it on the opening line, one delimiter line in the whole command and only `)"` after it, or `-F <path>` to a `.md` file whose name contains "handoff"; the earlier heredoc carve-out let a second command run (rest of the opening line, a command after the first terminator, an unquoted body with `$(...)`). (2) Per-verb option lists (add: `-A --all -u`; commit: `-a -m -F`; push: `-u --set-upstream`, a plain remote name and a branch, `HEAD` or `HEAD:<branch>`, never a `+` or leading `:` ref; status: `-s --short -b --branch --porcelain`; diff: `--stat --cached --staged --name-only --name-status`, refs and relative paths; log: `--oneline -n <N> -<N> --stat`); any other option is refused, force, delete, mirror, `--receive-pack`, `--exec`, `--output`, `--no-index`, `-c` and `--git-dir` by name; `$`, braces, comments and an unquoted backslash at a word start are refused too. (3) The end-of-run guard counts only a Write, Edit or MultiEdit of a handoff `.md` whose tool result is not an error; a Read never counts (a continuation worker reads the handoff first). (4) The file allowance needs a `.md` file with "handoff" in its name, so source files such as `src/handoff.ts` stay blocked. (5) A refused Bash or PowerShell command says why ("only plain git add/commit/push/status/diff/log" and the specific cause); after 5 refused calls in a row the reason opens with "N calls refused: write the handoff now or give your final reply." (no hard cap; any call the limit lets through ends the streak). (6) The end-of-run guard also treats `VERDICT: PASS` and `VERDICT: FIX` as finished. (7) The handoff path a worker writes into the lead's context is cleaned of control characters and cut at 300 characters. Why the soft notice stays on PreToolUse `additionalContext` and not PostToolUse: it is the channel the size notice has always used, the tests show it reaches the worker with the next call, and a worker past the line is reached before the call runs, not after it. A worker whose first tool call already lands past the hard limit gets no earlier notice: the deny text carries the full instructions (README, "Worker handoff").

## 0.31.59 — 2026-11-20

- **The API ledger refuses unproven records.** `api-credits.mjs record` (all four categories: review, overflow, rater, workers; every one is API-billed) now requires `--api-key-source ANTHROPIC_API_KEY` (library: `apiKeySource`). Without it: exit 2, one line, nothing booked, and the attempt goes to `api-credits-rejects.jsonl` beside the ledger; the plugin's own runners pass the proof. Old ledgers load unchanged. `recordSpend()` (internal per-turn booking, library only) is unchanged.
- **`status` is stricter.** It flags a category with booked spend this cycle and no billed cost on its workspace (`gaps: none` used to hide it), and shows `REJECTED records this cycle: N` when non-zero. It also compares per workspace: the booked spend of every category routed to a workspace, mapped or not (a category with no mapped workspace, overflow and rater by default, counts against the default workspace), against that workspace's billed cost. Review billed on the default workspace no longer hides overflow booked next to it. Tolerance: booked must exceed billed by more than the larger of $1 and 10% of billed (the same rule as the all-categories total). Both sides stop at the end of the last complete UTC day of the Console data, so the current day, which the Console has not reported yet, is never counted.
- **Multiple accounts (plan meter).** Meter samples are tagged with the signed-in claude.ai account (from the desktop app's own record, or session-sync's account files when installed). Readers use only the current account's samples; an account with no sample yet gets the no-reading path. The units-per-1% rate can be set per account or plan (`unitsPerPercentByAccount`, `unitsPerPercentByPlan` in plan-weights.json) and `calibrate-weights.mjs --apply` fits one per account; the allowance check and the session budget show the rate used. The shipped default is unchanged and single-account users see no difference. New: `hooks/lib/account.mjs` (current account, account history). Each signed-in account has its own copy of the plugin in the desktop app, so each must be updated for its hooks to tag samples.
- **The statusLine sampler is not part of the plugin.** A status-line wrapper some setups keep at `<claude dir>/agent-companion/bin/plan-meter-sampler.mjs` (it writes `rate_limits.seven_day` readings) is a hand-installed file: no plugin script writes, updates or refreshes it, and the desktop app never runs the statusLine. To tag its samples with `acct`, edit that file by hand: before appending a sample, load `hooks/lib/account.mjs` from the newest `plugins/cache/*/agent-companion/<version>` copy and add `currentAccount()` to the line when it returns one.
- **The daily usage report gains an "Efficiency" block** (`reports/usage/usage-<day>.md`), so "did a change make us more efficient?" needs no manual digging: landings (first-parent commits on each repo's default branch or `guard.mergeTarget` that day, for the repos the day's sessions worked in) with units per landing; per lead session compactions and the median context tokens just before compacting; the Opus share of subagent cost and the Opus-writer share; units and % of the week per account (each session-hour to `accountAt()`, that account's `unitsPerPercentFor()` rate; "account: single" with one or no account source); and setting markers (Claude Code build, agent-companion version, `autoCompactWindow`, `main_compact_floor_tokens`) with the ones that differ from the previous day's report marked CHANGED. Zero tokens. Runner version 4: the last 8 days recompute once after the upgrade (the scheduled run's 120 s budget resumes the rest on the next run). Code: `scripts/lib/usage/efficiency.mjs`; tests: `tests/usage-efficiency.test.mjs`.
- The Opus-writer share in usage reports now counts only declared writer, fixer and lander roles; the 0.31.54 spawn rule was verified working.
- **Review fixes.**
  - **One account (or none) is exactly 0.31.58.** `calibrate-weights.mjs` fits per account only once two or more accounts have tagged samples; with one it prints and writes what 0.31.58 did. A per-account rate must pass the same quality bar as the global fit before `--apply` (at least 3 windows, and a 90% interval narrower than the figure in force: the account's own entry, else the default); a thin or wide fit is reported, not written. `allowance.mjs` prints the same `Basis:` text as 0.31.58 for the default rate (the account or plan label shows only for an account or plan rate).
  - **Switch times without session-sync.** The plugin keeps its own record of the signed-in account, `state/account-history.jsonl` (`{at, acct}`, appended by the meter-sample hook and at session start only when the account differs from the last line; fail-soft, no cost when unchanged). The history merges it with session-sync's record when that is installed. A switch seen only at its first sighting leaves an uncertain interval (after the last sign of the old account, before the first of the new one): no session-hour in it is given to either account. `calibrate-weights.mjs` leaves those windows out and says how many; the usage report's account table shows them as `unattributed`, never guessed.
  - **The 04:10 usage run keeps to its time budget, first day included.** The efficiency parts that can be slow (lead compactions, landings) stop at `--max-seconds` (120 by default), the day's result is kept with the part marked "the run time budget was used up; the next run completes this part", and the next run does only that part first (a part already measured is reused). `git` calls time out at 5 s (was 15 s) and the landing branch is resolved once per repository per run. When git is older than 2.31 (no `rev-parse --path-format=absolute`) the landings say so in one line instead of calling every session "not attributed". The usage runner now runs `git` (read only, hidden window); `--force` can differ from the first run because the landings read git as it is now.
  - **Ledger.** The hourly "no usage in that hour" check groups by workspace the same way as the per-workspace check (a category with no mapped workspace is held to the default workspace), so it can flag booked spend the old check skipped. `api-credits-rejects.jsonl` is capped: past 64 KiB it is cut back to its newest lines within 32 KiB.
  - Docs: the real dollar figures in the README ledger paragraph and the `api-credits.mjs` header comment are replaced with invented ones. The statusLine sampler patch is not in this pull request (the sampler is a hand-installed file, as the entry above says).
- Tests: `tests/api-credits.test.mjs` (record guard, rejects, gaps incl. review and overflow booked to the default workspace with billed covering only review), `tests/account.test.mjs`, `tests/usage-efficiency.test.mjs`.

## 0.31.58 — 2026-11-16

- **Fix: the knowledge check clause was skipped for any brief that mentioned its marker.** The "already appended" test looked for the bare text `[agent-companion: knowledge check]` anywhere in the brief, so a brief that only quoted it (for example a verification brief asking the worker whether it contains such a block) got no clause and no lead notice. The test now looks for the appended block itself (the marker followed by the clause's first words, at the start of a line). A re-spawned brief that already carries the block still gets no second one (a block inside a code fence, blockquote or HTML comment is a quote and does not count).
- **Fix: CI red on 0.31.57.** The test `B1: rules.mjs add, enable and disable warn about a dropped rule` filled the lead block to within a few dozen characters of the cap, but the `pr-wait-hint` rule embeds the plugin's own path, so on a short CI checkout path the lead block fit and only the lead-child block overflowed. The test now overflows the block by a wide margin. No code change.
- **Known limit:** the scope, writer and tier clauses still treat the marker anywhere in a brief as already appended (their own tests pin that); a brief that only quotes one of those markers gets that clause skipped.
- Tests: `tests/standing-rules.test.mjs` A7 (quoted marker gets the clause and the once-per-session notice, a carried block is not doubled, dated line and research type, through the spawn-guard entry point with a stdin payload and no option env); A8 (CRLF, fenced and commented blocks).

## 0.31.57 — 2026-11-16

- **New: the knowledge check, by task type (options `knowledge_check`, default on, and `knowledge_check_types`).** A brief whose `TYPE:` is `bounded-feature`, `bounded-feature-small`, `integration`, `debug-root-cause`, `critical-change`, `novel-design`, `large-refactor` or `long-autonomous-run` gets one clause (at most 350 characters): `[agent-companion: knowledge check] Before your first edit, run ONE WebSearch (or WebFetch of the official docs or changelog) on the main library or tool you use. Open your report "Knowledge check <YYYY-MM-DD>: confirmed" or "changed: <what>"; if it contradicts the brief, stop and report. No outside dependency: "Knowledge check: none needed (<why>)".` A brief that already has a line `Knowledge check YYYY-MM-DD:` dated today or yesterday (local date) gets nothing. Research, lookup, explore, survey, operate, mechanical-edit, verify, docs, code-review, reviewers and briefs with no `TYPE:` get nothing. Why by type: see `docs/adr/0007-knowledge-check-by-type.md` (builder types searched early in 0-4% of cases; no worker reported the check changing or contradicting its brief).
- **New: a lead nudge, once per session.** The first spawn that gets the clause also tells the lead: `agent-companion: this brief gets a knowledge check clause. Run one check (WebSearch, or WebFetch of the official docs) for this whole body of work and pass it down as "Knowledge check <date>: ..." in each brief, so workers reuse it.` A worker that spawns a worker is not told, and a denied spawn does not use it up.
- **New built-in standing rule `knowledge-check-howto`** (lead, user prompt): a request for steps to set up, configure, install, enable, connect, deploy or upgrade something tells the lead to read the current official docs (one WebFetch or a haiku worker) and say the date it checked. Fourteen built-ins now. `knowledge_check` off removes it too.
- **Migration: remove your own `knowledge-check-spawn` and `knowledge-check-session` user rules after updating.** While `knowledge_check` is on they are held off (shown as superseded in `rules.mjs list`, never injected), so nothing is doubled; they work as written when the option is off. No session-start knowledge-check rule ships.
- **New: the session-start block warns before a rule drops.** After `rules.mjs add`, `enable` and `disable`, the script renders the block for a lead, a lead in a child session and a worker; when a rule would not fit under `standing_rules_max_chars` it prints a warning (rule ids, needed length, cap, the fix) on stderr. The edit is never refused. New read-only `rules.mjs budget [--json]` prints used/cap and each rule's length per audience.
- **New scout signal `standing_rules_overflow`** (`manual-check`): the current config drops a session-start rule before it reaches the model.
- Tests: `tests/standing-rules.test.mjs` (clause by type, reuse window, options, spawn-guard end to end with the once-per-session notice, superseded user rules, how-to hits and near-misses, shipped budget headroom, overflow warnings, `budget`, the scout signal), `tests/defaults-environment.test.mjs`.

## 0.31.56 — 2026-11-15

- **New: Opus plan mode for the API runner.** `api-worker.mjs --mode plan --plan-file <path>` runs a planning brief with read-only tools and allows Opus (Opus still does not write).
- **New: `--allow-read` / `--allow-write`** let a worker read or write named directories outside the worktree. Both are read-only under `~/.claude`: `--allow-write` there exits 2.
- **Fix: search roots.** `~`, `$HOME` and `%USERPROFILE%` are expanded, `..` is resolved, `/` and drive roots are handled, and an absolute Glob pattern is checked.
- **Fix: the git-push text guard covers more wrapper forms**, including `git send-pack` and `git http-push`.
- **New: an env backstop makes pushes fail at the transport level.** The worker env carries git config that rewrites push URLs to an unknown scheme, so a push fails inside git even when a wrapper gets past the text guard.
- **Changed: the recommend leg lines show the API forms** of the commands.
- **Known limits:** see the README (a mixed-case URL scheme such as `hTtPs://` is not rewritten by the env backstop; a hyphenated `git-send-pack` on PATH is not seen by the text guard; the env block needs git 2.31 or later).
- Tests: `tests/api-worker.test.mjs`.

## 0.31.55 — 2026-11-15

- **New: status and decide use the money the Admin API says was billed.** `api-credits.mjs status` and `decide` now read the real billed spend from the Anthropic Admin API (cost report, with a 10-second deadline and a 5-minute pause after a failure) and add what was booked since the last billed day. If billing cannot be read, they fall back to the booked ledger and say so. Why: the booked figure alone drifted from the invoice.
- **New: workspace limits.** `api_credits_workspace_limits` (for example `workers=50`) caps a workspace's spend, by name or by `wrkspc_` id. A limit set by name still holds when the workspace is mapped by id and billing is unavailable.
- **New: the API worker runner, `scripts/api-worker.mjs`.** It runs a writer brief on the Agent SDK with the Console API key, so the work is paid from API credits and not from the subscription, in a separate workers workspace. Safeguards: the SDK's init message must report `apiKeySource` `ANTHROPIC_API_KEY` or the run is aborted before any tool runs (no init message also aborts); the child environment is rebuilt from a short allow-list; a hook denies shell commands that would print the environment or a secret, and Read, Grep and Glob of `/proc` and of credential files (`.ssh`, `.aws`, `.npmrc`, `.netrc`, `.git-credentials` and similar); pushing, hard resets and cleaning in git are denied in common forms (env prefixes, `bash -c`, `-C`); only Sonnet and Haiku are allowed; a spend cap (`--max-usd`) applies; the cost is booked automatically under `workers`. `--workspace-id` reaches the credits check too.
- **Changed: default shares of the API credits** are review 0.5, workers 0.3, overflow 0.1, rater 0.05, reserve 0.05 (they sum to 1.0; status warns if they do not). Why: credits expire monthly and do not roll over, and the old review share (0.4) made the pace gate block API reviews mid-cycle. Reverse with `api_credits_shares`.
- **Fix: the README's `--max-usd` description** for the API review and worker commands now matches the behaviour.
- Tests: `tests/api-worker.test.mjs`, `tests/api-credits.test.mjs`, `tests/api-spend.test.mjs`, `tests/api-sdk-run.test.mjs` (guards, git forms, limits by name, pace for unmapped categories, defaults).

## 0.31.54 — 2026-11-14

- **New: Opus no longer writes (option `opus_writer_policy`, default `sonnet`).** A spawn that would run on Opus and whose brief says it writes (ROLE writer, fixer or lander, or no ROLE and a writing task type) is rewritten to Sonnet high, on the matching ladder rung where that loses no tool. Opus keeps the thinking: planning, design, root-cause work and review. Set `allow` to keep the old behavior. Every rewrite is logged in `telemetry/opus-writer-rewrites.jsonl`. The reasoning is in `docs/adr/0006-no-opus-writers.md`.
- **New: two-leg routes for design and root-cause work.** `novel-design`, `debug-root-cause`, `large-refactor`, `critical-change` and `long-autonomous-run` now route as two legs: an Opus plan leg that reads and writes a `<task>-plan.md`, then a Sonnet write leg that builds from it. The plan leg is a spawn with `ROLE: other` (or `ROLE: plan`, or no ROLE and a brief that names a `-plan.md` output and says read-only); it gets no writer clauses and no self-review protocol. A declared ROLE always wins over that text check, and the check ignores text the spawn guard appended. A plan marker on a type with no plan leg (for example `bounded-feature`) does not exempt it from the rewrite.
- **New: writer clauses.** A writer's brief now says to run only the affected tests while fixing (the full suite once at the end), and to stage the work when it has more than 4 deliverables.
- **New: a handoff notice at 110,000 tokens of subagent context, with a read-only variant.** Writers are told to commit, write a handoff file and return `DONE: partial, handoff at <path>`. Reviewers, lookups, operate and plan-leg workers get a read-only variant: write what you have to the detail or plan file and return, never commit or push. The variant follows the declared ROLE, then the TYPE. Option `subagent_context_notice_tokens` (0 turns it off).
- **Removed: the "15+ calls" text** from the worker guidance; the 110,000-token notice replaces it.
- Tests: `tests/opus-writer.test.mjs`, `tests/subagent-context.test.mjs`, `tests/self-review.test.mjs` (rewrite rules, both legs, role precedence, appended-text handling, notice variants).

## 0.31.53 — 2026-11-14

- **New: a child session's messages to its coordinator must open with a tag.** A session that another session started (a child) now has `QUESTION:`, `BLOCKED:`, `DONE:`, `CHANGE:`, `FINDING:` or `ANSWER:` required at the start of any message to the session that started it; case, leading whitespace and markdown bold around the tag are ignored. An untagged one is denied with one line ("Messages to your coordinator start with QUESTION:, ... Put status on your card or task list. If this needs the coordinator, resend it with the right tag."). Why: a status-only message wakes the coordinator for an expensive turn. A replay of three days of real messages (452) tested four rules; only the tag check lost almost nothing that mattered once `FINDING:` existed (it stopped 79, one of which mattered), so only it ships. The rules against follow-ups, repeats and messages after `DONE:` stopped dozens of messages that mattered and are not built.
- **What changes for you: nothing unless you run sessions that start other sessions.** The gate applies only when the sender is a child and the target is its coordinator, given as its session id (`local_...`), as a reply address (`uds:...`, found from the `from` and `from-session` attributes of its message in the child's own transcript) or by its title (a child mostly addresses its coordinator by title); the parent comes from the desktop app's own session record (`spawnedFrom`). Messages between children, from a coordinator, to any other name (a subagent or teammate), from a subagent, structured messages, a target it cannot resolve and any error pass untouched.
- **New option `coordinator_message_gate`** (`block`, `warn`, `off`; default `block`, our environment's default: see `docs/DEFAULTS-ENVIRONMENT.md`). `warn` sends the message and tells the model to tag it; `off` removes the gate and the rule below.
- **New built-in standing rule `child-coordinator-messages`** (session start, child sessions only): two lines naming the six tags and saying status goes on the task card or task list. Thirteen built-in rules now.
- **Telemetry:** `telemetry/coordinator-messages.jsonl`, one row per gated decision (decision, tag, mode, target form; no text). See `docs/TELEMETRY.md`.
- Tests: `tests/coordinator-gate.test.mjs` (each tag, case and bold variants, untagged denied, peer, coordinator, subagent, unknown and structured sends pass, both address forms, fail open, the three option values and the settings home, the session-start rule in a child only). Cases are invented, shaped on the replay's labelled messages.

## 0.31.52 — 2026-11-13

- **Fix: a job waiting for the shared box budget is no longer held back for 30 minutes by your own desktop's background load.** The box budget (default half the logical cores) was charged for all the outside CPU load on top of the half it already leaves free, so the same work was counted twice. On a 32-core desktop with about 38 `claude.exe` processes and Defender, outside load sits at 9 to 17 cores, so a 12-slot job behind a 1-slot holder never fitted, and every job queued behind it (the queue is first come, first served) waited the 30-minute maximum and then all ran over budget together. Admission now charges only the outside load that is more than the cores outside the budget: `max(0, outside load - (cores - budget))`. It is never negative and never admits past the budget, and a small host or a `CI_LOCAL_BUDGET` at or above the core count has no headroom, so all of its outside load still counts. It applies to every admission: `resource-queue` `box:N` requests, `ci-local` full runs and their resizes. Outside load beyond the headroom still holds jobs back.
- **`resource-queue status` now says why the head job is blocked.** The queue entry gains `blockedReason` (status schema 1, one new key; readers ignore unknown keys), and the text form prints a `why:` line under the head: `box:12 wanted, 11 available of 16 (1 held, outside load ~20 cores; 4 count against the budget after 16 cores of headroom)`. The text form takes one CPU sample by itself whenever something is queued (`--json` still samples only with `--sample`). The `waiting` line a queued job prints uses the same wording, and `ci-budget status` `free` follows the new rule.
- **Tests: the flaky ci-budget run is fixed.** `scripts/tests/ci-budget.test.mjs` and `ci-budget-small-host.test.mjs` failed once in CI on the 0.31.51 leak-check run and passed on rerun. Cause: the reclaim test's "hung" lease (a live pid with a stale heartbeat) is checked against the real process table, and the test did not inject that lookup, so a real process that happened to hold the invented pid on the CI runner kept the lease alive and the grant came out 2 instead of 4. The test world now injects it. Not the cpu sampler. New tests cover the stall case (32 cores, budget 16, 1 held, outside load 9 to 17, a 12-slot job admitted), outside load past the headroom, the small host and the no-headroom case, and the status reason text. The existing tests that assert outside load is charged now pin the core count equal to the budget, so they say what they mean.
- Docs: `docs/resource-queue.md` (admission formulas, status schema, `status` flags) and CONTRIBUTING's shared-budget paragraph.

## 0.31.51 — 2026-11-10

- **New, optional: one place for your own settings, the settings home.** Your option values can now live in one plain file, `~/.claude/agent-companion/config/settings.json` (a JSON object of option names and values), and the plugin reads it before any other source (the environment, then the plugin options in your Claude Code settings, then the defaults). `/ac settings` manages it: `list` (what differs from the default, the config files and any problems in the file), `get <key>` (the value, where it comes from, the default, and what else also sets it), `set <key> <value>`, `unset <key>`, `where` (the paths) and `migrate`. `set` refuses a name the plugin does not know (and suggests the nearest), a value of the wrong type, and any option marked `sensitive`, keeps every other entry and the file's layout, and will not write over a file that is not valid JSON. **Nothing changes for you until you create the file or run `migrate`:** no option has a new default, and no new option was added.
- **New, optional: `/ac settings migrate [--dry-run]`.** Copies the agent-companion values you set as Claude Code plugin options into the settings home (only this plugin's keys, never a sensitive one, never over a key the file already has) and moves your config files from the old place into `config/`. It never edits Claude Code's own settings: it ends by listing the option keys you can now remove there, and it prints key names, never values. `--dry-run` shows the same report and changes nothing.
- **One folder for the files you author.** `model-tiers.json`, `plan-weights.json`, `compaction.json`, `model-pricing.json`, `rollout.json` and `leak-tokens.txt` used to sit directly in `~/.claude/agent-companion/`; they are now read from `~/.claude/agent-companion/config/` first, next to the other config files. A file at the old place **still works** when there is no `config/` copy (the `config/` copy wins when both exist). The docs that told you to create `rollout.json`, `model-tiers.json` or `model-pricing.json` at the old or a `state/` path now name `config/`.
- **What changes for you: a value in the settings home reaches the compaction floor, and a change there is journaled.** The main-session compaction floor (`main_compact_floor_tokens`) is read by a module that runs inside Claude Code's sandbox; it now reads the settings home itself and falls back to the plugin option when the file is missing or has no number for that key. An edit to the settings home is recorded in `telemetry/settings-changes.jsonl` like a change to your Claude Code settings.
- **Settings home, review round: `list` shows what the home file sets, and says what it shadows.** `/ac settings list` now also shows every key present in the home file even when it equals the default, and under a row names the other sources (the environment, Claude Code plugin options) that the home value overrides; `get` uses the same wording. A home file that cannot be read is mentioned by `get`. `migrate` leaves no second copy of a config file: if the old file cannot be removed (for example it is open elsewhere on Windows), the new copy is undone, the old file stays and the line says it is in use; its "copied" line is printed after the write. `set` and `migrate` print a plain error, not a stack trace, when the settings folder cannot be created. The journal digest now reads the home file the way the options do (a leading byte-order mark changes nothing). README: a key in the home file overrides the same option set through the environment or Claude Code plugin options, and the option rows that gave an environment variable as the way to switch something off now say so.
- **`question_dialog` accepts `off`.** `off` now means the same as `allow` (it used to read as `auto`).
- **Pricing: Fable 5.2 (`claude-fable-5-2`) is priced.** $8 in / $40 out, cache read at 0.025x ($0.20), read from the vendor pricing page on 2026-11-11; `config/compaction.json` gets the matching 1M-token window row.
- **Fix: the resource queue now follows `AGENT_COMPANION_STATE_DIR` for its rules file.** `config/resource-rules.json` was always looked up under `~/.claude/agent-companion/`, ignoring a custom state folder; it now uses the same folder as everything else.
- **What changes for you: on turns nobody typed, a session now gets a short directive to keep the chat quiet.** A turn nobody typed is one that a worker's result, a message from another session, a side-session or CI event, or a timer's system notification started. A new built-in standing rule, `event-turn-quiet` (on by default), tells the agent to update its task list instead of writing a report, to write one line at most and only for something new you need (a failure, a result that changes the plan, a decision that is yours), and to give one full report when the job is done or you next write. The full text goes out the first time in a session, a short reminder after that; the first-time marker is written only once the full text was actually sent, so a text the character cap dropped is offered again, and its file name is a hash of the session id and rule id. A turn counts as one nobody typed only when, after the complete, closed wrapper blocks (and the automated notification banner line) are removed, nothing but whitespace is left: an opening tag that is never closed, or a stray closing tag, hides nothing, so a question you type after a stray `<task-notification>` is answered, not treated as an event. (Standing rules that match what you typed still ignore an unclosed wrapper's text, as since 0.29.1, so a truncated pasted message that says "prompt" cannot fire `copyable-prompt`.) To turn it off: `node scripts/rules.mjs disable event-turn-quiet` (`enable` turns it back on). Subagents never get it. Side-session and CI-monitor event blocks (`side-sessions-event`, `ci-monitor-event`) are now stripped like the other wrapper blocks before `user-prompt` rules run, so a rule no longer matches text inside them.
- **What changes for you: a tier you gave a repo now applies when your session starts in the folder above it.** When the session folder is not inside a git repo (for example a parent folder that holds several repos and hand-made worktrees), a spawn's project is now read from the absolute repo paths in its brief: if they point at exactly one repo (a worktree counts as its main repo; a repo under the session folder is preferred over one elsewhere; paths under your Claude config folder are ignored; a path with a space in it is not read), that repo is the project and its tier and landing mode apply, the same as for a session started inside it. With no repo or several in the brief the default tier applies, and the clause now says "Project not resolved from the session folder or the brief (default tier applies)" (in the short plain and leg clauses: "Project not resolved from folder/brief; default tier.") instead of claiming the worker is outside a repo. The floor command in such a clause carries `--repo <path>` of the folder the brief named, the first-named linked worktree when it names one (even after the main checkout) so `HEAD` is its HEAD, else the main checkout (new on `project-tiers.mjs floor`); only the first 200,000 characters of a brief are scanned for paths; and `floor` on a range with no changed files now prints `floor: unknown` (with the range and the folder) instead of a risk, and `project-tiers.mjs show <folder> --brief-file <file>` reports the inferred case. `spawns.jsonl` rows and the copied verdict rows gain `project_source` (`cwd`, `brief` or `none`); `tier_source` keeps its three values. A session started inside a repo is unchanged, and the session-start line is still silent outside a repo. No new option, no change to the config file format.
- **What changes for you: the full-suite sentence now covers landing paths where neither CI nor a push gate runs the suite.** The batch rule in the review protocol (and the rung files that carry it) used to say a full pass anywhere counts everywhere. It now says the suite runs once per batch on the landing path: where a push gate or CI on that path runs it, that run is the pass; where neither does, whoever lands runs it once locally.
- **What changes for you: a long spawn brief or Bash command is no longer cut off on Linux and macOS.** When a spawn's brief (or a Bash command the plugin rewrites) was larger than a pipe holds (64 KB or more, depending on the system), the plugin's hook sent its answer so that the end of it could be lost before Claude Code read it, so the plugin's additions to that spawn (the tier clause, the model fill-in) were dropped and the hook's answer could not be read. Windows was not affected. The hook now sends its whole answer before it exits, at any size, and, if Claude Code closes the pipe or stops reading, lets the call go on as you wrote it.
- **What changes for you: a question dialog is turned away when it would hold up other agents, and the question goes in the closing message of the turn instead.** A dialog (the `AskUserQuestion` tool) keeps the session's turn open until you answer, and messages from other agents and worker results wait behind it (on one machine, 78 dialogs: queued messages waited a median of 72 minutes, 31 dialogs had results or messages stuck behind them). By default (`question_dialog: auto`) the plugin now refuses the dialog in the main session when this session has helpers running, has received a message from another session, or another session was active on this machine in the last two hours, and tells the agent to carry on with what does not depend on the answer, then put the question, options and a recommendation in the closing message and end the turn. A session in plan mode is never touched, and any error lets the dialog through. Turn it off with `/ac settings set question_dialog allow` (or always on with `end-turn`). Each refusal is one row in `telemetry/question-dialog.jsonl`.
- **New, optional: a landing mode per project.** In `config/project-tiers.json` a project can say how work lands, `landing`: `pr` (through a pull request) or `direct` (no pull requests: writers commit and push to the branch the brief names), as a tier string or a `{tier, landing}` object, with a top-level default. The writer clause and the session line gain one sentence for it, except outside a git repo, where there is no project and the session line is silent too. `/ac tier landing <project|--default> <pr|direct|clear>` sets it; `/ac tier show` and `list` print it. Unset means no sentence, as before. Tier and landing mode each resolve on their own, most specific entry that sets that field first (a path entry, then a name entry, then the default), so setting a landing mode for a path never changes the tier you assigned by folder name, and `show` prints the tier and the landing mode with where each came from (`landing_source`). `set` keeps an entry's landing mode; clearing the landing mode of an entry that then holds nothing removes the entry. A `project-tiers.json` written by 0.31.50 reads the same.
- **New, optional: the `event-turn` scope and `thenLater` for your own standing rules.** `rules.mjs add --scope event-turn` writes a rule that fires on every event turn (`when` is ignored, as for `always`); the optional `thenLater` field is the shorter text used for the second and later firings in a session (`--then-later <text>` or `--then-later-file <path>`; `show <id>` prints it). `rules.mjs test "<raw prompt>" --scope event-turn` simulates one: it writes no marker, and says "NOT an event turn" with the reason when the text does not qualify. No new plugin option.
- Tests: the event-turn scope and rule (each wrapper kind, negatives, full then short, new session, subagent, disabled by id, a user rule with `thenLater`, the `rules.mjs` test/add/list paths), the landing mode (loader, three text states, hook, spawn-guard clause, `/ac tier landing`), and the batch-rule wording. Review round: unclosed and malformed tags never make a typed turn an event turn (and complete blocks still do), the marker is written only on delivery and hashed, tier and landing resolve independently (CLI, resolver and the spawn-row fields, set after landing, clear, a 0.31.50 file), `--then-later`, and no landing sentence outside a repo.
- README: the count of built-in standing rules is corrected (twelve; `worker-one-wait-operate` was missing from the table).
- **Docs: the shipped defaults now say what kind of environment they were measured in.** The config files with measured values (plan weights, task-type routing, resource rules, compaction, pricing) carry an `environment` block (what kind of environment, when, how it was measured, how to re-measure or override), each built-in standing rule has a one-sentence origin note (shown by `rules.mjs show <id>`), and a new page, `docs/DEFAULTS-ENVIRONMENT.md`, lists every item. No option is new, no default changed, and the text sessions receive is the same.

## 0.31.50 — 2026-11-10

- **What changes for you: review now follows the risk of the change, not "every change gets one reviewer".** A writer states `RISK: low|mid|high` with a reason when it finishes, never below a floor the plugin computes from the diff (8 or more files, 300 or more changed lines, or a CI, build, deploy, hook, data/schema or sign-in/payments path is high; 2 or more source files, 40 or more changed source lines or a new source file is mid; the rest is low). By default (project tier `risk`): **low-risk changes are no longer reviewed** (unit tests, then land), mid gets one reviewer who reads the change, high gets one reviewer who reads and then checks the changed behaviour in the running app. If you want a reviewer on every change as before, set `"reviewEveryChange": true` in `<state dir>/config/project-tiers.json` and every "no reviewer" cell becomes one reviewer by reading.
- **What changes for you: step notes are no longer sent, and nothing a worker is told reads as a cap.** A worker whose brief has no `BUDGET: <n>` line gets no note at 80 or 120 calls (40 or 60 for lookup types) any more; a brief with its own `BUDGET: <n>` line gets one checkpoint note at n, worded as a progress marker. **`step_budget_deny` is now the only switch that brings the cap back** (the warning at 80% of the stop, and a deny past it); `step_budget_warn`, `step_budget_stop`, `step_budget_lookup_warn`, `step_budget_lookup_stop` and `step_budget_compaction_stop` apply only while it is on. Their option text, the README and `docs/TELEMETRY.md` say so.
- **New: project tiers.** Three named change-risk tables, assigned per project (`push`: low and mid push after unit tests with no reviewer, high gets one reviewer who reads; `risk`: the default above; `gates`: low lands with the next batch, mid adds one e2e pass for the batch, high adds the project's release gates). `<state dir>/config/project-tiers.json` (it survives an uninstall) holds the default tier, one tier per project (a repo folder name or a full path; every worktree of a repo counts as that repo), `sessionLine` and `reviewEveryChange`. A malformed file or an unknown value falls back to the defaults. `/ac tier list|show [path]|set <project> <push|risk|gates>|unset <project>` manages it (`scripts/project-tiers.mjs`), and `/ac tier floor <base>..<head>` prints the least risk a diff allows and why; with three dots (`<base>...<head>`) it diffs from the merge base, so a branch is measured by what it changed, not by what its base gained since. `set` with a missing argument prints its usage and exits non-zero, and a config path that is a folder is reported as "not a file" and the defaults apply. A SessionStart hook gives the lead one line naming its project, its project tier and what each risk needs. It is shown at session start and again after a resume, a clear or a compaction (each starts the session over), and not at all outside a git repo (`sessionLine: false` turns it off). Under tier `push` a high-risk reviewer reads only. E2E is run once per batch and tree, never per change.
- **Who gets a project-tier clause, and how long it is.** The spawn guard appends the clause to a spawn's brief. A writer whose spawn really carries the review protocol (a rung that has it built in, or one the guard appends it to) gets the full clause with the cells, the floors and the floor command; a writer that does not carry it (for example `general-purpose`) gets a short one that says it spawns no reviewer, so a writer is never told to spawn a reviewer while the lead is told it will not. The short clauses are at most 300 characters (writer) and 450 (a leg with `REVIEW: lead`), carry no floors text and no floor command, and name the project and tier, the RISK line, unit tests only and one lead pass for the batch. A reviewer brief always ends with exactly one reviewer clause, whatever it embeds: an earlier writer clause that is a line of its own is removed, and one that cannot be removed exactly is declared replaced in the clause's first sentence, so a reviewer is no longer told both "spawn a reviewer" and "you are one". Spawns that neither write code nor review it (ROLE `docs`, `lookup`, `operate`, `other`; TYPE `research`, `survey`, `explore`, `lookup`, `verify`, `operate`) get no clause at all.
- **Narrower path kinds for the risk floor.** The CI/build/deploy/hook, data/schema and sign-in/payments kinds now match a folder name or a whole file-name word, never a bare substring and never a UI source tree (`components/`, `pages/`, `views/`, `ui/`, ...). `src/hooks/useCart.ts`, `src/lib/tokenizer.ts`, `SessionList.tsx`, `SchemaForm.tsx`, `ReleaseBanner.tsx`, `AuthorPage.tsx` and `docs/release-notes.md` floor by size only; workflows, `Dockerfile`, compose files, `Jenkinsfile`, git-hook folders, `hooks/hooks.json`, `deploy`/`release` scripts, migrations, `.sql`, `.prisma` and `.rules` files, a `schema` file and `auth`, `login`, `oauth`, `payments`, `billing`, `stripe` and `checkout` folders and file names floor high. Docs, tests and style files stay exempt. The words `session` and `token` are no longer sign-in words.
- **New: the `RISK:` line and its telemetry.** A reviewer brief opens with `TYPE`, `WRITER`, `ROLE` and `RISK`; the reviewer may raise the risk, never lower it. `spawns.jsonl` rows gain `declared_risk`, `project_tier` and `tier_source` (`assigned`, `default` or `none` when the folder is not in a repo), copied onto the review verdict row. `api-review.mjs` takes `--risk low|mid|high` (the API reviewer has no shell, so at high risk it lists the app checks it would have run).
- **Reviewer instruction and self-review protocol by risk.** `REVIEW_INSTRUCTION` and the protocol generated into the rung files (`agents/ac-*.md`, `docs/ROUTING.md`) follow the table: the tier clause in the brief decides whether a reviewer may run anything beyond the targeted tests. A cell that says "read only" or "by reading" means read and run nothing else, however large the change. Where the cell asks for a check of the changed behaviour in the running app, or the brief has no tier clause and its RISK is high or the change is large or risky, a reviewer may start the project's own run or dev command (including the compile that command does itself) to check the touched behaviour for real, with no separate full build, packaging or install, and writes "not checked for real" when it needs one. With no tier clause, a small change is read only. Step 0 now carries the batch rule for the e2e run (hold it while other changes to the same repo are in flight, run it once for the batch per tree, never rerun an unchanged tree).
- **New: long runs are reported, not cut.** At 150 tool calls, and every further 100, the lead session is told once per worker per mark (`Long run: <name> is at <n> steps, <m> min. Nothing stops it.`; minutes are never negative, here or in the log); the worker hears exactly one neutral line per run, at 150 only, that says the number is a progress marker and nothing will interrupt it. When a long run ends it leaves one summary row in `state/long-runs.jsonl` (`kind` `summary`: name, type, rung, steps, minutes, tools used, failed Bash commands, brief length) and the scout lists the last 24 hours of long runs as the informational `long_runs` signal, so "why did it take so long" has data.
- Tests: path-kind tables (what floors high, what floors by size only), the merge-base floor, the reviewer clause in every tier and RISK (one clause, replaced or stripped, a second pass changes nothing), the protocol kind only for a writer that carries it, the clause size limits, no clause for non-writing spawns, no session line outside a repo, one worker long-run line across steps 148 to 260, project-tier resolver, loader and wording, floors, the tier hook, the tier clause, the `/ac tier` CLI, the `RISK:` directive and telemetry fields, the protocol text and reviewer instruction, `api-review --risk`, the long-run lead line, summary row and scout listing, and the step-budget default (no note without a `BUDGET` line, one checkpoint with it, the old cap only with `step_budget_deny`).

## 0.31.49 — 2026-11-09

- **A code review is an adversarial READ of the code (operator rule 2026-11-08, refined 2026-11-09).** `REVIEW_INSTRUCTION` in `hooks/lib/self-review.mjs` (the framing every reviewer brief carries, shared by the self-review protocol and the API runner prompt) no longer says "run the tests affected by the diff". It now says: assume the change is wrong and hunt for what the writer missed; refute it by reading the diff, the code it touches, its callers and consumers (grep, trace the call path) and the writer's raw test and build output (say if it is missing); the reviewer may run only the tests that cover the changed code, and only when they need no compile or build step; never a build or compile, the full suite, ci-local or CI, never launch the app or game, never rerun the writer's whole check; do not fix or edit; it checks the change against the repo's recorded decisions and standards (ADR files, the project CLAUDE.md, conventions and contributing docs) and the patterns of neighbouring code, and a deviation is a finding unless the change also updates or adds the ADR that justifies it (no ADRs: say so, check patterns alone); the output is a report to the main agent of what it missed (defects, gaps against the acceptance criteria, unhandled callers and consumers, deviations from ADRs and patterns). Both API engines can read the ADRs and docs (the fetch tools skip only `.git`, `.env*` and `node_modules`; the sdk engine loads the project CLAUDE.md and its Read denies only the credential directories).
- **Self-review protocol** (generated into `agents/ac-sonnet-high.md`, `ac-opus-medium.md`, `ac-opus-high.md`, `ac-opus-xhigh.md`, and appended by the spawn guard to other rungs): throwaway test code (probes, timing harnesses, temporary diagnostics that never ship) has no review gate; the writer pastes the raw output of its own test and build runs into the reviewer brief and keeps the duty to run them; the reviewer's checkout is for reading.
- **API reviewer is read-only on both engines.** The `sdk` engine drops the Bash and PowerShell tools (`SDK_TOOLS` is Read, Grep, Glob, WebSearch, WebFetch; `SDK_POWERSHELL_DENY` and the PowerShell env switch go; the Bash deny rules stay as belt and braces). Its tool allowance cannot scope a test command safely, so it runs no tests even targeted ones and names the ones it would have run. The system prompts of both engines and `buildPrompt` carry the adversarial, read-only, report-to-the-main-agent wording. README updated to match.
- **Finish first, then test once (operator, 2026-11-09).** The self-review protocol gains step 0: a writer finishes every task in its brief before running the complete tests, takes no self-chosen sections or milestone stops (chunking is the operator's call), runs only the unit tests of the code it is changing meanwhile, and runs e2e tests it wrote or extended only at the end. The operator's own `build-once` standing rule (per-user `standing-rules.json`, not shipped in the plugin) was reworded to the same effect. No other shipped hook clause, skill or README text told a leg to run the full suite, build, or stop at a milestone.
- **`standing-rules.mjs` cuts its output at the `standing_rules_max_chars` option, not a fixed 4000.** The hook sliced the rendered block at a hard-coded 4000 characters, so raising the option (4200) changed nothing. New `outputCap()` in `hooks/lib/rules.mjs`: the option when it is a positive number, 4000 when unset or unusable, never above 9500 (the harness replaces text over 10000 with a preview). Test: `standing-rules` (unset, raised, lowered, ceiling, bad values).
- **`api-credits.mjs status` shows the review limits in force:** `review limits: soft limit $X (option|default, a note only); hard stop $Y (option|default; --max-usd sets it per review)`, or `hard stop off`, from the same `reviewLimits` the engines use (new `reviewLimitsLine` in `scripts/lib/api-run.mjs`).
- Tests: the instruction text, the protocol block, the SDK toolset and system prompt, the reviewer prompt, and the status line (default, option, off, clamped).
- **Audit `brevity-canary`: no false "self-heal path is inert" on a second run in a day.** The hook was fine; the canary was not. `scripts/checks.mjs` fed `subagent-brevity.mjs --event start` a fixed `agent_id`, and the hook (correctly) skips a repeat start for an id it has seen in the last 24 hours (`brevity-started/<agent_id>` marker, `firstStartFor`), so every audit after the first read silence as an inert top-up. The canary now uses an `agent_id` unique to each run. Tests: `brevity` (two canary runs in one state directory both pass the self-heal probe; a prompt already carrying the contract gets nothing added).
- **Review fix round (0.31.49).**
- **The "(N more rules dropped ...)" note survives the hook cap.** `renderRules` appends the note past its `standing_rules_max_chars` budget, and the hook cut at that same number, so the note was the part lost. New `cutToCap()` in `hooks/lib/rules.mjs`, used by `hooks/standing-rules.mjs`: the note rides on top of the cap, and a block longer than the cap loses rules, never the note. Tests: `standing-rules` (unit, and the hook with a 400-char option).
- **`chooseRunner` ignores the brief.** The command-based routing (`briefAsksForCommands`, `COMMANDS_RE`) is gone: both engines are read-only, and `REVIEW_INSTRUCTION` itself contains `node --test`, so every protocol brief matched and a `fetch` default always became `sdk`. An explicit `--runner` or option wins, else the default engine. Tests: `api-sdk-run`.
- **`api_review_runner` option text (`plugin.json`)** no longer says the `sdk` engine has Bash or PowerShell and runs tests: it has Read, Grep, Glob, WebSearch and WebFetch and runs nothing.
- **`brevity-canary` removes its own marker.** After the probe, `scripts/checks.mjs` deletes `brevity-started/canary-brevity-agent-b-<run>.seen`, so repeated audits no longer leave one file each until the 24 h prune. Test: `brevity`.
- The operator's own `review-framing` standing rule (per-user `standing-rules.json`, not shipped) was reworded from "run it and the tests" to the read-only adversarial review, in the same terms as `REVIEW_INSTRUCTION`.

## 0.31.48 — 2026-11-07

- **Release triage covers every release since the last one decided, not only the ones newer than the installed version.** `scripts/lib/release-watch.mjs`: a check keeps releases above `triageFloor` (the lower of the installed version and the highest decided one; none decided = the installed version, so a first run does not queue the whole changelog) and keeps earlier undecided releases when it replaces the stored list; `undecidedOf` no longer cuts at the installed version. Before, a release the machine upgraded past, or one whose decide write failed while a later one was marked, fell out of the queue untriaged.
- **`state/cli-release-decisions.md` is cumulative.** Each run wrote only its own batch over the file, so a release decided on an earlier day (2.1.316 and 2.1.317 on 2026-11-04) vanished and only the newest showed. `scripts/lib/intake-decide.mjs` now puts the drafts of the run on top and keeps earlier sections (a re-drafted version replaces its own), at most 60.
- Tests: `release-watch` (floor; a release upgraded past stays queued; a first check queues only newer than installed), `intake-decide` (upgraded-past releases queued; the decisions file keeps earlier runs).
- **API review limits raised to the measured range: soft note $1.00 (new option `api_review_soft_usd`), hard stop $2.00 (`api_review_hard_usd`, was $0.50; 0 still disables it).** 29 real API reviews since 11-03 (all `sdk`): median $0.52, p90 $0.96, max $1.00; 27 of 29 passed the old $0.20 note and 7 were cut off at the $0.50 stop (status partial), wasting their spend. The soft note was a constant (`SOFT_USD = 0.2`) with no option; both engines now read the option through `reviewLimits()` in `scripts/lib/api-run.mjs`. A soft value at or above an active hard stop (the option or `--max-usd`) is clamped to half of it, with one stderr line. `SOFT_USD` is 1.0 and `DEFAULT_HARD_USD` is 2.0.
- **Fallbacks are recorded.** Each review gets an id (`rv-xxxxxxxx`, stored on its ledger entry); `api-review.mjs` ends a failed, stopped or unavailable run with `(review id: ...)`. New `api-credits.mjs record-fallback <review id> --reason <why>` marks the entry (`fallback`), and the self-review protocol (agent bodies, regenerated from `hooks/lib/self-review.mjs`) has the writer run it before spawning the plan reviewer, so double-spent reviews can be counted.
- **Real-review count.** New `api-credits.mjs reviews [--since] [--until]` and a line in `api-credits.mjs status`: real reviews only (probe and measure rows excluded), their spend, the median cost, and how many were stopped or fell back to the plan, with the spend on them (`reviewStats`, `summarizeReviews` in `scripts/lib/api-credits.mjs`).
- Tests: option defaults and override, the clamp, both engines reading the soft option, `record-fallback`, and the count leaving probe and measure rows out.
- **Scout detector fixes, so the scout stops raising noise that then gets acked.**
- **`spawn_activity`: a clean day is no longer a finding.** With nothing unrouted-premium and no spawn without a model, the signal is emitted with `severity: "info"`; the hand-off (`scout-delta`) does not track info signals, so it cannot sit in the unacknowledged list. A day with an unrouted premium or model-less spawn is unchanged.
- **`project_agent_drift`: drift only in other sessions' worktree copies is info.** The scout now also reads the repo root of every listed worktree. A repo whose root is clean and whose drift sits only in `.claude/worktrees/*` copies is reported as one info signal (`dispatch: none`); a repo whose own root drifts is still a finding, with the copy count.
- **`session_churn`: `review_rounds` is judged against writer spawns.** `session-churn.jsonl` rows gain `writer_spawns` (the lead's spawns of a writing task type that session-day; read-only types explore, lookup, research, survey and verify, parity reviews and a subagent's own spawns do not count). `review_rounds` crosses its threshold only at 4 or more AND more than 2 per writer spawn. A row without the field keeps the plain threshold. Normal reviewer traffic no longer reads as churn.
- **Shipped trial overrides settled.** `explore` (haiku/medium), `large-refactor` (opus/high), `long-autonomous-run` (opus/high) and `subagent-worker` (sonnet/low) in `config/model-tiers.json` are adopted as routing-profile rows, so the shipped override keeps the same value and loses its `reviewBy` (permanent; reasons now begin or end with `SETTLED 2026-11-07`).
- **`inherited_effort_spawns` wording.** Claude Code 2.1.317 gives a subagent on a model different from the session that model's saved or default effort, so "ran at the lead session's effort" was wrong. The signal, the daily-scout routine and the intake explanation now say the harness chose the effort (the lead's on the lead's model, the other model's own default otherwise).
- **read-dedupe handles the exact repeat itself.** Claude Code 2.1.317 removed its own "File unchanged since last read" Read stub, and the hook had left the exact repeat of the last read to it (`allow_reason: builtin-last`), so those repeats were no longer deduplicated. The carve-out is removed in `hooks/lib/read-dedupe.mjs`: an exact repeat is judged like any other covered range (denied when the file is unchanged, the record is under 30 minutes old and the read is at least 2,000 characters; the same call repeated runs). A file changed between reads, a range not wholly covered and a partial read (`offset`/`limit`) behave as before. On a CLI older than 2.1.317 the hook runs first (PreToolUse), so a denied repeat never reaches the old stub and there is no double answer; a repeat the hook lets through gets the old stub once. `builtin-last` is no longer written to `telemetry/read-dedupe.jsonl`. Tests: `read-dedupe` (the exact repeat is denied for a ranged, a whole-file and a partial read; the retry runs; a shifted or longer window runs; a changed file runs).
- **Agent SDK for the API reviewer: 0.3.316 to 0.3.319** (`api_sdk_version` default, `DEFAULT_SDK_VERSION`). The SDK changelog for 0.3.317 to 0.3.319 has nothing on `plugins`, `settingSources` or the init message that `api-sdk-guards.mjs` and the init check rely on. New in 0.3.317: `onFailure` on hook matchers (`"block"` makes a callback that throws or returns invalid output block the action), a stream warning when a hook callback fails, a `session_writes_lost` system message, and the `file_unchanged` Read result removed (a repeated Read returns the content). The user-guard callback wrapper stays fail-open on purpose (a user hook's own `onFailure: "block"` is already mapped to deny in `mapHookResult`); the matcher option is not used.
- **Reviewer init check: a third built-in plugin.** The 0.3.319 binary (Claude Code 2.1.319) reports `cc-plugin-privacy@builtin` in the init message next to `cc-plugin-agents-md` and `cc-plugin-plugin-authoring`; it adds no tool, skill or agent. Without a change the init check would have refused every sdk review ("loaded a plugin other than agent-companion") and the review would have fallen back to the plan. `BUILTIN_PLUGINS` in `scripts/lib/api-sdk-run.mjs` now lists it (still only with no version and a `@builtin` source). Verified against the real 0.3.319 binary with a dummy key (init message only, no model call): own plugin as `agent-companion@inline`, no MCP servers, tools Bash/Glob/Grep/PowerShell/Read/WebFetch/WebSearch, 3 user guards wrapped. Test: `api-sdk-run` (the three built-ins pass, a privacy entry from another source does not).
- **Review-round fixes.** `--max-usd` (and `reviewLimits`) now rejects a non-number or negative value with exit 2 and a clear message instead of silently turning the hard stop off (0 still means off); the clamp note names `api_review_soft_usd` only when the soft value came from that option, not from the default. `release-watch` `keepUndecided` drops stored releases with no topic items before the newest-40 cut, so they cannot push an undecided release out. `writeDecisionsFile` takes `withFileLock` around its read-modify-write. The unread `rec.last` in `hooks/lib/read-dedupe.mjs` is gone.
- Tests: bad and zero `--max-usd` (function and CLI), the clamp wording, `keepUndecided` with an empty stored release, six concurrent `writeDecisionsFile` runs keeping every section.

## 0.31.47 — 2026-11-03

- **`BUDGET: N%`: a percent-of-the-weekly-limit allowance. It is told how much it has, warned at 80% and 100%, and never stopped.** A brief line `BUDGET: 3%` (decimals allowed, above 0 to 100) gives a subagent ONE short note (about 300 characters) at its first tool call, from the `PreToolUse` hook in `hooks/subagent-context.mjs` (`hooks/lib/plan-allowance.mjs`): the allowance as a percent and plan units, the same allowance in TOKENS at its model and effort's usual mix ("about 270 million tokens at sonnet/high's usual mix"), that it should plan to fit, that it gets a notice at 80% and 100% and that nothing stops it, and the command that prints its spend. Nothing is ever denied or stopped, whatever it spends. The percent form never sets a step budget, and a brief with a percent and no call count (`briefAllowanceOnly(brief)`) gets no step budget at all: no count, no 80/120 warning, no soft stop, no deny even with `step_budget_deny`, and no 150-call long-run note (the crossing is still logged to `long-runs.jsonl`); `BUDGET: <n>` (calls) is unchanged, and one line may carry both (`BUDGET: 3%, 60 calls`). `splitBudget` and `briefAllowancePct` in `hooks/lib/brief-directives.mjs` read the line; `briefStepInfo` takes the percent part off first. Example for `ac-sonnet-high`: `Allowance: 3% of the weekly limit (85.8 units), about 270 million tokens at sonnet/high's usual mix. Plan your work to fit. You get a notice at 80% and 100%; nothing stops you. Spend: node "<plugin>/scripts/allowance.mjs" <agent_id>`. The earlier wording ("nothing will warn or stop you") was wrong: the operator's model is a budget the agent is told about and that tells it when it is close. If `plan-weights.json` has no `medianTokens` for a model, the note falls back to the calls the allowance buys. Option `plan_allowance` (default on).
- **Token figures.** `config/plan-weights.json` gains `perCall.medianTokens` (median total tokens per call, input + cache write + cache read + output, by model and effort: Sonnet 51,953 / 70,915 / 104,728 / 110,815 for low to xhigh, Opus 68,782 to 139,358, Haiku 62,357 to 104,629, Fable high 239,696) with `medianTokensSource` (502,767-request scan of 2026-11-03). Allowance tokens = allowance percent / the median percent per call x the median tokens per call; a missing cell uses the nearest effort of the same model. `scripts/allowance.mjs` prints a `Tokens:` line: tokens used, the allowance in tokens, and tokens left (the allowance's tokens times its unspent share of units).
- **ONE notice at 80% and again at 100%, once per threshold per agent (option `allowance_notice_pct`, default 80; 0 = off; 100 or more = the 100% notice only).** When the agent's own spend (counted as `allowance.mjs` counts it: its own transcript plus the agents it spawned found through `parentAgentId`; other agents never count, so a busy neighbour cannot trigger or delay its notices) crosses a line, the `PreToolUse` hook adds one short notice at its next tool call: send whoever briefed you ONE short status (what is done, what is left, how much more you need; a subagent by SendMessage to `main`) and keep going. Nothing is denied or stopped, not even with `step_budget_deny` on. A jump past both lines in one call sends the 100% notice only. The meter reads incrementally: a byte offset per transcript in `state/allowance/<agent_id>.meter.json`, whole lines only, a request's streamed lines merged, children found through their meta files with a skip list for unrelated agents, and once the last notice has gone a call reads only the state file. Any failure is silent. Claim files (exclusive create) make a notice fire once even when two calls race. Off with `plan_allowance` too.
- **`BUDGET: 3%, 5 calls` keeps a 5-call step budget.** A step number written beside a percent is now honoured at any size (it counted as percent-only because it was under the minimum of 10 that guards a stray number alone on a line). `BUDGET: 5` alone is still ignored.
- **The daily checkup reads its model weights from `config/plan-weights.json`** through `modelWeight()` (the shared helper), like the allowance note and the session notice. The duplicates (`FALLBACK_MULT`, `UNKNOWN_MULT`, and the Opus 1.5 from `planUsageMultipliers`) are dropped: Opus 1.38, Haiku 0.5, Fable 2.75 as shipped, an unplaced model still counts as Opus, and a per-user override of `plan-weights.json` moves the checkup too. Opus-heavy days in the history file shift by a few percent from this release on; weight-source labels are M (measured or baseline) or E (assumed or estimated).
- **`scripts/allowance.mjs <agent_id>`: an agent's own spend as % of the weekly limit and of its allowance.** Counts the agent's own transcript (input, cache write, cache read and output, weighted per model, requests deduplicated) plus the agents it spawned (found through `parentAgentId` in `agent-<id>.meta.json`); agents running in parallel are never read. The agent id comes in the note and the first call writes `state/allowance/<agent_id>.json`. Prints figures only.
- **`config/plan-weights.json`: the conversion as data.** 1% of the weekly limit = 28.6 plan units (measured over three weeks); weights against Sonnet: Opus 1.38 (measured, 90% interval 1.26 to 1.51), Haiku 0.5 (assumed), Fable 2.75 (unreliable); cache reads at API price (assumed; the fit mildly prefers 0.5 to 0.75); median % of the weekly limit per call by model and effort (Sonnet 0.00076 to 0.00129, Opus 0.00169 to 0.00228 at weight 1.5, rescaled by the current weight). Each figure carries date, source, interval and measured/assumed status; a user override in `<state root>/plan-weights.json` merges one level deep. Source: the 2026-11-03 weight fit (107 official weekly readings, 502,767 requests). The older `config/session-budget.json` (26.8 units per percent, Opus 1.5) is not changed here.
- Tests: `plan-allowance` (parsing of `%`, number and both, `3%, 5 calls`; step budget unchanged for the number form; conversion per model and effort; token figures and their formatting; note length; the 80% and 100% notices once each and never denying, the jump case, option 0 silent, 50 and 100, `plan_allowance` off; isolation with five agents (a child, a grandchild, a busy neighbour); the incremental meter equals the full read; silent failures; the cost of a long transcript with 325 other agents; the fired fast path; the self-check's token line; the self-check counts only its own transcript and subagents, with two concurrent agents in the fixture; the weights override). `daily-checkup` (weights follow the shared helper and its override).
- **Leg 2: the meter is sampled, the weights can be refitted, and the session notice uses the same numbers.**
  - **Sampler.** `hooks/plan-meter-sample.mjs` (PostToolUse, matcher `^mcp__.*__get_usage$`, 5 s timeout; parser in `hooks/lib/plan-meter.mjs`) appends each `get_usage` reading (the desktop app's official meter, the only place it can be read there) to `state/plan-meter-samples.jsonl`: `ts`, `weekly_pct`, `fable_weekly_pct`, `five_hour_pct` (when present), `plan`, `session_id`, reset times. It injects nothing and exits 0 silently on bad input. Haiku and Fable weights are weak, so every extra reading helps.
  - **Calibrator.** `scripts/calibrate-weights.mjs` refits the per-model weights and units per 1% from the samples file plus the `get_usage` results found in all local transcripts (deduplicated) against token sums from all transcripts (default: transcripts modified in the last 60 days, `--days 0` for all). It prints each weight with its 90% bootstrap interval, the readings and calls behind it, what is in force and units per 1%; windows it cannot explain (a meter that went down, as in September 2026, or a far-off residual) are left out and named. `--apply` writes the per-user override `<state root>/plan-weights.json` only for figures whose interval is tighter than the one in force, overlaps it, and rests on at least 3 weekly windows. A read (no `--apply`, `scripts/allowance.mjs`) never creates the state root. On the operator's data (2026-11-03, 110 readings in 5 windows): Opus 1.35 [1.23, 1.48], Haiku 1.0 [-0.05, 1.95], Fable 4.7 [2.4, 7.0], 27.0 [25.4, 28.6] units per 1%, the same picture as the hand fit; nothing tighter than the shipped figures, so nothing applied.
  - **One source of truth.** The session budget notice and its `session-budget.jsonl` rows read units per 1% and the model weights from `config/plan-weights.json` (shipped plus override) through `hooks/lib/plan-allowance.mjs`. `config/session-budget.json` (26.8 units per 1%, Opus 1.5) is removed. The notice says "~2,860-unit week" (100 x 28.6), an Opus turn counts at the Opus weight (1.38, was 1.5) and a Haiku or Fable turn at its weight there (0.5 and 2.75, was API price 0.5 and 5), so session totals move by a few percent. Reverse: restore the file and the previous `weeklyPlanUnits()` / `planUnitsOf()`. The daily checkup and usage-analysis limit follows below (one figure).
  - **`/ac recommend`** prints one line: a brief may carry `BUDGET: N%` (an allowance the agent plans against; a notice at 80% and 100%, never a stop).
  - Tests: `plan-calibrate` (sampler append, bad input, no output, registration; calibrator recovers known weights from a synthetic history with a reading seen in two files and a meter reset; `--apply` only tightens and keeps other keys), `session-budget` (weights and week read from the plan-weights file and its override).

- **One weekly-limit figure.** The limit was hard-coded as 2677 in the daily checkup, the usage runner, the `weekly_limit_units` option default and `config/usage-analysis.example.json`. It is now 100 x units per 1% from `config/plan-weights.json` (2860 shipped, plus the per-user override) through one helper, `weeklyLimitUnits()` in `hooks/lib/plan-allowance.mjs`, which the session budget notice, the daily checkup (`checkupOptions`, `buildDayRecord`) and the usage runner call. Option `weekly_limit_units` now defaults to 0 = derive; a number above 0 still overrides it. The option is honoured everywhere the figure is used (the helper reads it). Day pct figures move by about 7% (2677 to 2860). The checkup's per-model weights now also come from `plan-weights.json` (see "The daily checkup reads its model weights" above), so the checkup and `allowance.mjs` agree. `config/usage-analysis.example.json` no longer carries a limit. Reverse: set `weekly_limit_units` to 2677. Test: `daily-checkup` (derive, 0, override, no copy of the number left in the sources).

- **SDK reviewer runs the operator's user-level PreToolUse command hooks as guards (option `api_review_user_guards`, default on).** The SDK reviewer loads no user settings, so the operator's own guard hooks (a destructive-git backup guard, secret protection) did not run in it. `scripts/lib/api-sdk-guards.mjs` now reads `hooks.PreToolUse` command hooks from the user `settings.json` (`CLAUDE_CONFIG_DIR`, else `~/.claude`) and wraps each as an Agent SDK `hooks` callback with its matcher and timeout (600 s default): exit 2 or a JSON `permissionDecision: deny` (legacy `decision: block`) denies the call, anything else allows, and a hook that errors or times out does not block (unless `onFailure: "block"`), as in Claude Code. The command runs in the reviewer child env plus `AC_REVIEWER_SESSION=1`, with the review key removed and `CLAUDE_CONFIG_DIR` set to the user's REAL config dir (as the parent had it, else the variable is removed so the default `~/.claude` applies), so a guard that keeps state there finds it; the SDK binary itself stays on the private empty dir. PreToolUse only; plugin-own, non-command and `async` hooks are skipped; no user plugin, MCP server, skill or setting is loaded and the init check is unchanged. Only counts and hook basenames are returned (`userGuards`). Tests: `api-sdk-guards` (parsing, deny mapping, timeout fail-safe, the option, a fixture guard denying a force push in a fake SDK session); verified against the real 0.3.316 SDK to init with a dummy key (no model call).

## 0.31.46 — 2026-11-01

One release: the credit governor and API reviewer (fetch and SDK engines), the API spend watch, the soft step limit and soft step budget, the long-run listing and an env-dump guard fix.

- **Reviews can run on the plan's API credits.** `scripts/api-credits.mjs` (`decide <category>`, `record`, `status`, `summary`, `probe`) is a credit governor over a ledger at `state/api-credits.json`: a monthly budget (`api_credits_budget_usd`, 200) split into shares (review 0.5, overflow 0.3, rater 0.1, reserve 0.1, the reserve released in the last 3 days of the cycle), spend paced linearly (share x budget x elapsed fraction, plus one average item), reviews alternating api and plan by a persisted counter (`api_credits_review_ratio`, 0.5) with pacing and balance able only to turn api into plan. Any error, no key or an unreadable ledger answers `plan`. Overflow and a bulk rater are categories of the same budget, not built yet. The ledger keeps one entry per run (timestamp, project, model, input/output/cache tokens, turns, dollar cost at list price); `summary` prints `API credits: reviews $X of $100, cycle day N`.
- **`scripts/api-review.mjs run`** runs the reviewer through the Messages API with Node `fetch` (the credits do not cover Claude Code, so never `claude -p`): the same verbatim brief, diff range, model and effort, the `git diff` in the prompt, and a read-only tool loop (`read_file`, `grep`, `glob`, confined to the repository; no shell, so it cannot run the tests) with turn, dollar and token caps and a moving cache breakpoint. Cost is metered from each response's usage times list prices. The key (`api_credits_key_source`, default `env:AC_API_KEY`, or `bws:<secret-name>`; `sk-ant-` keys only, admin and OAuth tokens refused) goes only into the `x-api-key` header, never to stdout, a file, a URL or a command line; `AC_API_WORKSPACE_ID` adds the `anthropic-workspace-id` header (a 400 naming it exits 3 with "set AC_API_WORKSPACE_ID"). The endpoint is fixed to api.anthropic.com and ignores `ANTHROPIC_BASE_URL`. Output ends with a path label line.
- **Failures fall back to the plan reviewer.** A billing, auth or configuration failure (balance, 401/402/403, usage policy, bad key, workspace id) exits 3 with `API review unavailable: <reason>`; two in a row make `decide` answer `plan` for the cycle, and a workspace spend-limit 400 trips that at once. 429 and 5xx are retried with backoff; anything else exits 4. `api-credits.mjs probe` makes one tiny Haiku call through the same path and reports status, tokens and dollars.
- **Self-review protocol:** step 2 first runs `decide review`; `api` runs the runner, `plan` or any failure spawns the subagent as before. The rung bodies are regenerated.
- Tests: `api-credits` (pacing, alternation, reserve, rollover, fail-closed, breaker; the runner with a stubbed fetch: key only in the header and never in stdout, a body or any file, cost metering, tool loop and path confinement, caps, key shape, workspace header, 400/401/403/429/5xx handling, the spend-limit wall, probe; self-review text).
- **Review-fix round (same version).** Each paid turn is booked as it completes (a killed run keeps its spend) and a hung run is stopped (the 8-minute wall-clock deadline of this round became a soft limit, see "Reviewer limits" below). The runner inlines the brief file once (cut at 60000 characters, says so), exits 4 on a brief file that only names a path, and treats a run without a `VERDICT:` line or cut off (`max_tokens`, `refusal`, `pause_turn`) as a failure. `max_tokens` defaults to 64000 (`--max-tokens`); `fetch` uses `redirect: 'error'`; a failed bws lookup counts toward the breaker; a failed ledger write is printed on stderr and in the label; a failed run with no cost still writes an entry (`usd` 0, new optional `error` field; not counted in `n`). The tools refuse UNC, device and drive paths before any filesystem call, match `.git` and `.env*` case-insensitively without trailing dots, streams or 8.3 names, and refuse nested-quantifier regexes. The self-review clause adds a 600000 ms Bash timeout and "the brief text goes in the file".
- **API spend watch.** `scripts/api-spend.mjs` (`check`, `ack <alert-id>`; logic in `scripts/lib/api-spend.mjs`) compares the organization cost report (Admin API) with the governor ledger. `check` prints one JSON object: `line` (`API credits: reviewers $X of $100 · total $Y of $200 · cycle day N`, plus `· unexplained $Z`; on any key or API failure `API credits: unavailable (<reason>)`, exit 0) and `notify` (unacknowledged alerts: `reviewers-50` at each `api_spend_alerts` threshold, and `unexplained` when the reviewers workspace was billed more than the ledger by more than max($1, 10%)). `ack` marks an alert done for the billing cycle (state `state/api-spend-alerts.json`), so a failed delivery is retried the next day. The Admin key (`api_admin_key_source`: `dpapi:<path>` default `<state root>/secrets/anthropic-admin-key.dpapi`, `env:<NAME>` or `bws:<secret-name>`) goes only into the `x-api-key` header of a GET; it is never in argv, a URL, a log, a file or an error text (`redirect: 'error'`, so it cannot follow a redirect off api.anthropic.com), and the DPAPI blob is decrypted in a hidden `powershell -NoProfile -NonInteractive` child. New options: `api_admin_key_source`, `api_spend_alerts` (50), `api_spend_reviewers_workspace` (reviewers). Individual accounts have no Admin API, so the watch reports unavailable there. Tests: `api-spend`. The watch counts per-turn booked spend of a killed run as ledger spend (not "unexplained"); the probe allows 512 output tokens.
- **SDK review engine (`api_review_runner`: `sdk` default, or `fetch`).** `scripts/lib/api-sdk-run.mjs` runs the reviewer through the Claude Agent SDK on the same Console key (the credits cover the Agent SDK, not Claude Code), installed on demand at the pinned `api_sdk_version` (0.3.316) into `<state>/sdk/<version>/`, never into the plugin; if the install or import fails the fetch engine runs instead. The run is trimmed (`settingSources: ['project']`, only this plugin, no skills or MCP (see the project-aware reviewer bullet below), a short system prompt, a private `CLAUDE_CONFIG_DIR`, `permissionMode: dontAsk` (requested; the 0.3.316 binary reports `default` under `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, so the explicit allow and deny lists do the work)) and its child environment is a minimal copy of the system variables plus `ANTHROPIC_API_KEY` and the workspace header. It is aborted when the init message's `apiKeySource` is not `ANTHROPIC_API_KEY` (a run on the subscription login would not be billed to the credits). Same guarantees as fetch: per-call booking deduplicated by message id, the final figure the largest of the per-call sum, `modelUsage` priced from the table and `total_cost_usd`; a per-review spend backstop (`api_review_hard_usd`, 5; `--max-usd`; first built as `api_sdk_review_max_usd`, 1); a hung-SDK stop that holds even when the SDK ignores the abort; a VERDICT line required. Measured on a real diff (project-aware run): SDK Haiku $0.0046, fetch Haiku $0.0049, SDK Sonnet $0.0625 cold and $0.0134 warm (mostly the ~10.9K tokens of tool definitions); the earlier $0.0105 trimmed-overhead figure does not reproduce and is withdrawn. `--runner sdk|fetch` and the new options `api_review_runner`, `api_sdk_version`, `api_sdk_review_max_usd`. Tests: `api-sdk-run`.
- **SDK reviewer toolset, set from measured use.** Across 14 days of the operator's reviewer runs the tool shares were Bash 97%, Read 66%, Grep 26%, PowerShell 24%, WebFetch 4%, Glob 3%, WebSearch 2% (top Bash commands: grep, sed, cat, ls, git diff, git show, node -e, node --test). The sdk reviewer now has Read, Grep, Glob, Bash, WebSearch and WebFetch, and PowerShell on Windows (a built-in SDK tool with its own permission rules: the run sets `CLAUDE_CODE_USE_POWERSHELL_TOOL=1`, since any scoped Bash deny rule would otherwise switch it off, and mirrors the git and delete/write/download denials as `PowerShell(...)` rules). Edit, Write, Agent/Task, notebooks, MCP and skills stay off (the runner writes the review file itself); the credential Read denials (`~/.claude`, `~/.ssh`, `~/.aws`, `~/.config`, `~/.npmrc`) are kept. **Runner in the background:** the self-review clause starts the runner in the background (a foreground Bash call is cut at 10 minutes and a review can outlast that) and no longer says the reviewer cannot run tests; the rung bodies are regenerated. (The custom shell-timeout ceiling and the 15-minute sdk deadline of this round were removed again, see "Reviewer limits".) Tests: `api-sdk-run` (toolset per platform, PowerShell rules and env), `api-credits` (self-review text).
- **Soft step limit: the hard `maxTurns: 150` is gone; long runs get a soft note.** `maxTurns` is removed from every `ac-*` and `ac-browser*` agent definition (hand-maintained frontmatter: no template or sync script writes the line, so a re-sync cannot bring it back; `scope-rule.test.mjs` now asserts its absence). The PreToolUse hook `hooks/subagent-context.mjs` (`hooks/lib/long-run.mjs`) counts each subagent's tool calls and, at 150 and every further 100, injects one short `additionalContext` note (progress: keep going and update your running notes file; stuck or looping: stop and report) and appends a row to `state/long-runs.jsonl` (`ts, sessionId, agentId, agentType, steps, startedAt, durationMin, description, transcriptPath`). It never blocks. The subagent is identified by the payload's `agent_id` (`callerIsSubagent`), the mechanism the step budget already uses; a PostToolUse payload was not needed. The step budget's own stop (80/120 for writers, 40/60 for lookup types, or a `BUDGET:` line) is unchanged and still denies before 150 unless a brief raises it or `step_budget_stop` is raised; that was decided separately, see the next bullet. Tests: `long-run`.
- **Soft step budget (operator ruling 2026-11-01).** By default it never denies a tool call: writers (120), lookup types (60) and any `BUDGET:` value get, at the stop value, the same one-time note as the 150-step one and a `state/long-runs.jsonl` row (a stop value of 150 or 250 gives one note, not two). The warning line is unchanged. New option `step_budget_deny` (default off) restores the old deny past the stop and the compaction stop (`step_budget_compaction_stop` is only used with it). Tests: `step-budget` (the deny tests run with `step_budget_deny` on; new soft-default tests), `long-run`.
- **Long-run listing and an env-dump guard fix.** `scripts/long-runs.mjs [--since 24h|90m|2d|<ISO>]` lists the subagent runs that crossed the step threshold in the last 24 hours for the daily scout: it reads `state/long-runs.jsonl`, keeps the highest crossing per agent and enriches each run from its transcript when readable (model, tokens, compactions, whether it finished); a missing file means none. A long run is a signal to evaluate, not a failure. Tests: `long-runs`. The env-dump guard lets a plain PowerShell assignment pass (`$env:NAME=[Environment]::GetEnvironmentVariable('X','User')`, `$x=$env:KEY`: it stores the value and prints nothing), while `($x=...)`, `$x=... | Write-Host` and an assignment that is not the whole first word still go through the checks. Tests: `env-dump-guard`.
- **Reviewer limits tightened and the SDK reviewer made project-aware (operator rulings 2026-11-01).** (1) Soft spend note **$0.20** (was $1), now also a `long-runs.jsonl` row the scout lists; hard backstop `api_review_hard_usd` **$0.50** (was $5; 0 still disables it). Measured normal reviews cost $0.005-0.10, so 20 cents flags and 50 cents means a runaway. (2) SDK engine: `settingSources: ['project']` plus ONLY this plugin from the running copy's path; `skills: []`, `mcpServers: {}` and `strictMcpConfig` (no user settings, no other plugin even if the project enables it, no skills, no MCP, project `.mcp.json` included); our tool lists still win over a project's allow rules; the run aborts when the init message shows another plugin or an MCP server. (3) Reviewer-session marker `AC_REVIEWER_SESSION=1` in the SDK child env: safety guards stay on, lead and orchestration hooks exit silently (`REVIEWER_OFF_HOOKS`), poll-guard skips its doctrine and worker-wait advisory only; reviewers skip the knowledge check. (4) Fetch engine inlines the project CLAUDE.md (root and `.claude/`) into the system prompt under a 20,000-character cap; it runs no hooks, so its guard coverage is the tool allow-list only. (5) Review-round fixes: the spend backstop is the runner's own check and is no longer passed to the SDK as `maxBudgetUsd` (the SDK enforced it after the final reply too and discarded a paid-for review that crossed the cap); the API host is pinned to `https://api.anthropic.com` through the SDK `settings` option, so a project `.claude/settings.json` `env` block cannot send the review key elsewhere; the init check accepts only the two named built-in plugins from `@builtin` and this plugin from `@inline`; the README carries the hook classification table and says the operator's user-level command guard and secret protection are not loaded in the reviewer.
- **Reviewer limits: affected tests only, soft limits, routed effort (operator rulings 2026-11-01).** (1) **Affected tests only.** A reviewer (plan or API) runs the tests affected by the diff, never the full suite or ci-local; the writer and CI run those. One shared instruction, `REVIEW_INSTRUCTION` in `hooks/lib/self-review.mjs`, is quoted in the self-review clause (so in the regenerated rung bodies), the API runner's prompt (`scripts/api-review.mjs` imports it) and, in other words, the SDK reviewer's system prompt: the test files that cover the changed files, through the repository's affected-test selector if it has one (its scripts, package.json or ci-local), otherwise mapped from the diff. This repo has no selector (ci-local runs whole suites only), so a reviewer here maps from the diff. (2) **Soft limits, not hard stops (both engines).** No wall-clock deadline: at 8 minutes the review appends one row to `state/long-runs.jsonl` (the long-run schema, `agentType` `api-review`), keeps a note and goes on. Only a hung review is stopped: no new message or tool result for 10 minutes (the fetch request timeout is the same 10 minutes; the earlier hung-SDK abort handling is kept, so a stalled SDK still ends). Spend: a note at $1 (stderr, the review-path label, the ledger entry's `notes`) and one backstop, option `api_review_hard_usd` (default 5; 0 disables; `--max-usd` overrides it for a review; replaces `api_sdk_review_max_usd`): on `fetch` the turn after 80% of it is the final no-tools one, on `sdk` the run is aborted (exit 4) unless the reply already ends the turn. The custom shell-timeout ceiling (`BASH_DEFAULT_TIMEOUT_MS`, `BASH_MAX_TIMEOUT_MS`) and its prompt text are gone: commands use Claude Code's own tool defaults. (3) **Routed effort applies on both engines.** `--effort` from the routing table's reviewer rung (already passed by the self-review clause with `--model`) becomes `output_config.effort` on every Messages API request (`fetch`; field per the effort docs, all current models) and the SDK `effort` option (`sdk`; the binary's `--effort`), unless the model's tier has `effortSupport: false`. Tests: `api-credits` and `api-sdk-run` (slow row, hung, soft note and ledger notes, backstop and 0, effort on every request and in the SDK options, shared instruction). Reverse: restore the deadline and cap constants from the previous commit of this branch.
- Setup and the `status`/`summary`/`probe` commands: README "API credits". Turn auto-reload off in the Console. Reverse: leave `AC_API_KEY` unset (everything stays on the plan), or revert the step-2 clause in `hooks/lib/self-review.mjs` and run `routing-table.mjs --sync-agent-descriptions`.
- **Hermetic resource-gate tests.** Ten `resource-gate` cases failed only when the suite ran inside the ci-local resource-queue wrapper: the wrapper puts the re-entry token `AC_RESOURCE_LEASE` in the environment, `gateDisabledByEnv` reads it as "already inside a queued run" and switches the gate off, and the test helper passed `process.env` through to every hook child. `childEnv` in `tests/helpers.mjs` now strips `AC_RESOURCE_LEASE`, `AC_RESOURCE_RULES` and `RESOURCE_QUEUE` (tests that mean one pass it in `env`), and the two real-bash cases use `queueFreeEnv()`. The cases pass standalone, with the token set and under ci-local.
- Reverse (soft limits): restore `maxTurns: 150` in the 12 agent files and drop the `longRunCheck` calls in `hooks/subagent-context.mjs`; set `step_budget_deny` true for the old step-budget deny. Reverse (SDK reviewer): `--runner fetch` or `api_review_runner` `fetch` returns to the read-only tool loop.

## 0.31.45 — 2026-10-29

- **A usage day deferred for an open spawn is retried.** The 10-29 scheduled run deferred 2026-10-28 (a session straddled the 08:00Z close, so its spawns were still open and the facts file was skipped), but the checkup still marked that day covered (`lastDay`), so `checkupDue` never ran again and the report never came. `writeFactsFiles` now reports the days it held back for open spawns and `runCheckup` stops `lastDay` at the day before the earliest of them; the next session start after the 3 h retry delay re-scans, writes the facts, and the next analysis run computes and reports the day. The normal path is unchanged (one run per closed day).
- **`usage_analysis_stale` also covers older gaps.** It now fires once when a closed day within the last 7 days (from the first facts file on) has no facts file, so a stuck deferral surfaces instead of staying invisible behind the newest day's grace.
- **`reviewsPerWriter` counts every writer type.** The denominator was bounded-feature writers only while the numerator counted reviews of all writer types, so it read about 3.5 where the true figure is 0.6-0.7 and kept re-firing the `sonnet-writer-effort` trigger. The denominator is now every writer spawn (`WRITER_TYPES` in `scripts/lib/usage/metrics/helpers.mjs`: the `selfReview.types` plus bounded-feature-small and mechanical-edit). `params.writerType` stays required so existing register entries remain valid but no longer narrows the count. A register trigger threshold tuned to the old figure (the live `sonnet-writer-effort` trigger is `> 1.5`) now sits well above the true range; the live register is not edited here.
- **Stale cache-read text.** Sonnet 5.5 reads at $0.10/MTok (was $0.20). Text only, no price vector or plan-unit math changed: the four ROUTING TRIAL v4 `reason` strings in `config/model-tiers.json` that said Opus 5.5 and Sonnet 5 cache reads cost the same now say that held on 2026-10-02 and that Opus now reads at twice Sonnet; the same note on the compaction weight in `config/compaction.json`.
- Tests: `usage-facts-spawns` (deferral, rate-limited retry, written on retry, then not due), `detect-usage-signals` (older gap fires once and clears), `decision-register` (mixed writer types) and `metric-registry` (`WRITER_TYPES` covers `selfReview.types`).
- Reverse: restore `lastDay: dayKeyOf(lastClosedStart)` in `runCheckup`; use `typeOf(r) === p.writerType` in `reviewsPerWriter`; remove the gap loop in `scripts/lib/usage/signals.mjs`.

## 0.31.44 — 2026-10-29

- **The resource gate stays out of cloud sessions.** In a cloud routine run the gate refused `npm ci` and told the model to run it through the machine-wide queue; the cloud's own classifier then denied the wrapped command and the routine failed. A cloud session is one disposable sandbox with no shared machine, so when `CLAUDE_CODE_REMOTE` is `true` (new helper `isCloudSession` in `hooks/lib/context.mjs`) the gate passes every command through untouched in every mode, with no message. The "Shared resources:" line (and the launcher install beside it), the capacity line and the keep-warm notes are skipped there too. Local behavior is unchanged (unset, or any value other than `true`). Spec: `docs/resource-queue.md`, "Cloud sessions".
- **Env-dump guard accepts a name-only `sed` with a replacement.** `env | grep -i -E 'a|b' | sed 's/=.*/=…/'` printed names only but was refused (the guard knew only `s/=.*//`). `s/=.*/<text>/` is now accepted when the delimiter is one of `/ | , : @ % ~ #` (never `=`, `.`, `*`, `$`, which would make sed split the script elsewhere than the guard does), the text has no `&`, backslash (so no `\1`), `$`, backtick, delimiter or control character, and the flags are only `g`, `I`, `i`.
- Tests: `resource-gate` (cloud env, decision in all modes, hook in deny/rewrite/hint with local still denied), `resource-line` (no line in cloud), `env-dump-guard` (accepted `=…` and `|=<hidden>|g`; refused `&`, `x&`, `\1`, `\0`, `e` flag, `.`/`*`/`$`/`=` delimiters, `$(...)` and backtick in the replacement), `capacity` and `keep-warm` (silent in cloud). The test helper drops an inherited `CLAUDE_CODE_REMOTE` so a suite run in a cloud session is not switched.
- Reverse: remove the `isCloudSession` checks (`gateDisabledByEnv`, `hooks/advisory-b.mjs`, `hooks/capacity-probe.mjs`); revert the second pattern in `isSedNames` (`hooks/lib/env-dump-guard.mjs`).

## 0.31.43 — 2026-10-29

- **Built-in agent types get the effort fill too (`project_effort_fill`).** `general-purpose`, `Explore`, `Plan`, `claude-code-guide`, `statusline-setup` and the catch-all `claude` have no definition file, so the 0.31.39 fill never covered them: a `general-purpose` spawn with model `sonnet` and no effort ran at the lead's `xhigh` (measured 10-28). When the spawn input sets no effort and a model is known (named in the input or filled by the routing table), the guard now sets `updatedInput.effort` silently: the table's effort for the brief's `TYPE:` when that route is on the model that runs, else the model's tier default. An explicit effort always wins; `off` leaves it inherited. The spawn row shows `spawn_effort_source: "guard-fill"` and `effort_filled:<effort>`. A spawn that names no model and gets none from the table is left as before.
- Tests: `project-effort-fill` (general-purpose with a model, Explore with a TYPE-routed model, explicit effort, off).
- Reverse: `project_effort_fill` `off`; the built-in list is `BUILTIN_AGENT_TYPES` in `hooks/lib/sg-review-plan.mjs`.

## 0.31.42 — 2026-10-28

Workers compact and keep going (operator decision 2026-10-27): two plugin behaviours that still worked against it are changed.

- **The first-compaction notice no longer asks for a wrap-up.** A worker that compacted was told "Finish the current step, return your results, and say what is left so the lead can split it"; it now gets `You compacted; re-read only what the next step needs and continue.` The size notice (`subagent_context_notice_tokens`) keeps its wrap-up wording, and a size-plus-compaction message keeps it too. The lead-facing SubagentStop line for a compaction alone drops "told mid-run to wrap up" and the "split the remainder into smaller briefs" advice; it only says the worker compacted. A size event keeps both.
- **New option `step_budget_compaction_stop` (integer, default 3, 0 = off).** The step budget stopped a worker at its second compaction. With `autoCompactWindow` 183000 for subagents that is about 260K of context growth, against about 377K at the old window, so the stop fired on roughly 30% less work than when it was approved; since 10-27, 13 workers were stopped by compactions and none by step count. Default 3 keeps about the same work volume. 0 turns the compaction stop off (also for a stop marker left earlier); the step-count caps stay the runaway guard. Set 2 for the old behaviour.
- Tests: step-budget (default third compaction, option value, 0 off, works with the notice off) and subagent-context (notice text, lead line).
- Reverse: `step_budget_compaction_stop` 2; the notice text is in `subagentNoticeText` (`hooks/lib/subagent-context.mjs`) and the lead line in `contextCheck` (`hooks/runaway-check.mjs`).

## 0.31.41 — 2026-10-28

- **The first over-provisioned ladder spawn after a plugin load is rewritten too (`haiku_fit_leak`).** `fit_over_autofix` only rewrote to a rung once a SubagentStart in the session (since its plugins loaded) showed the ladder registered, so the session's first ladder spawn ran over-provisioned: the two rows the `haiku_fit_leak` scout signal counted were explore/lookup briefs on `ac-opus-low` and `ac-sonnet-medium`, each its session's first ladder spawn. `ladderRewriteTarget` (`hooks/lib/sg-helpers.mjs`) now also takes the call's own namespaced `agent-companion:ac-*` rung as that evidence: plugin agents register together, so the rewrite can fail only where the spawn as written would. Wider effect: any over-provisioned namespaced rung is rewritten on the first spawn, not only from the second. Bare names and the built-in-type autofill path are unchanged. Still silent, still before the self-review block and the spawn row. The detector was right and is unchanged. README and plugin.json describe the evidence rule. Reverse: revert the commit, or set `fit_over_autofix` false.

## 0.31.40 — 2026-10-28

Adopts Claude Code 2.1.300 to 2.1.311 (release decisions in `state/cli-release-decisions.md`). The guard still works on 2.1.299.

- **updatedInput carries only Agent input fields (2.1.300).** Claude Code now validates a hook's `updatedInput` like the tool's own input: unknown keys are dropped and a value that fails validation denies the spawn. Every rewrite the spawn guard emits goes through one point (`allowWith` in `hooks/lib/sg-helpers.mjs`), which now keeps only `description`, `prompt`, `subagent_type`, `model`, `effort`, `run_in_background`, `name`, `isolation`, `mode` and `team_name` and drops a wrongly shaped value (an effort outside low/medium/high/xhigh/max, a non-boolean flag). The audit found every key the plugin sets already valid; the filter covers keys copied from the incoming input. `tests/updated-input-schema.test.mjs` fails when an emitted Agent updatedInput carries a key outside that list. The Bash rewrite in `hooks/bash-tail.mjs` copies the incoming input and changes only `command`.
- **SubagentStop fires once per agent (2.1.311).** The four SubagentStop handlers (brevity, runaway, review verdict, worker ledger) were already idempotent by marker and did not count repeats; comments that said the hook "can run more than once" now say when it does (a worker continued with SendMessage). `tests/subagent-stop-once.test.mjs` checks each does its whole job on the single firing.
- **Auto-compact window accepts k and M (2.1.304).** `scripts/lib/cache-advisor.mjs` reads `CLAUDE_CODE_AUTO_COMPACT_WINDOW=183k` or `1M` as 183000 or 1000000, notes that earlier Claude Code versions read it as the number in front (raised to 100000), and prints the environment form beside the settings value. A bare number is still not thousands in the environment variable, and the settings.json `autoCompactWindow` stays integer-only (a string is still dropped; checked in the 2.1.309 binary). Per-model `modelSettings` windows and the agent-frontmatter `autoCompactWindow` are not read by the advisor.
- **Foreground fix skipped where the harness backgrounds the spawn (2.1.302).** The desktop app and VS Code now run the main conversation's subagents in the background whatever the spawn says, so `foreground_guard` sets nothing there (`hooks/lib/harness-bg.mjs`: `CLAUDE_CODE_ENTRYPOINT` is `claude-desktop`, `claude-desktop-3p` or `claude-vscode`, and the version in `CLAUDE_CODE_EXECPATH` is 2.1.302 or later; a binary path with no plain `x.y.z` folder name, and `CLAUDE_CODE_FORK_SUBAGENT=0`, keep the fix). The row records `background_by_harness`; namegate still names the spawn; `block` no longer denies there. An unknown version or any other entrypoint keeps the fix.
- **Scout dedupe.** `routines/calibration-scout-daily.md` STEP 2.9 (and the README and calibration-scout skill text): a `uw-*` doc from the cloud Update Watch no longer blocks the release finding, which is written with `See also: <uw ids>` when that fits in 300 characters; only a doc with the finding's own `docId` stops a new write, and a version whose write failed or was skipped is never marked decided.

## 0.31.39 — 2026-10-27

- **Project agents with a model but no effort get an effort (`project_effort_fill`: `autofix` default, `off`).** A project or user agent whose definition sets a model and no `effort:` line inherited the lead session's effort (`xhigh` on a premium lead; two haiku explorer spawns ran at `xhigh` on 10-27). When the spawn input sets no effort either, the spawn guard (`hooks/lib/sg-review-plan.mjs`) now sets `updatedInput.effort` silently: the routing table's effort for the brief's `TYPE:` when that route is on the model that runs (after any `project_route_guard` rewrite), else the model's own default effort. An effort in the spawn input or in the agent file always wins. The rewrite is decided with the other `updatedInput` rewrites, before the self-review block and the `spawns.jsonl` row, so both see it. No message (the rule-1 "effort not stated" note is dropped for a filled spawn); the row carries `spawn_effort_source: guard-fill` and `silent_fixes: [effort_filled:<effort>]`. Reverse: `project_effort_fill` `off`, or revert the commit.
- **A review with no verdict line counts as no review (self-review protocol).** A writer landed a refactor after its reviewer ran out of context and returned no `VERDICT:` line. Step 5 of the generated protocol (`selfReviewBlock`, written into the self-reviewing `agents/ac-*.md` rungs by `scripts/routing-table.mjs --sync-agent-descriptions` and appended to a brief at spawn for other rungs) now says: no `VERDICT: PASS` or `VERDICT: FIX` means the writer does not land or merge, reports "review incomplete" and returns for the lead to review instead. The rationale in `config/model-tiers.json` `selfReview` records it. Reverse: revert the commit and re-sync.
- **Worker handoff ceiling is off by default (`subagent_ceiling_tokens` 175000 -> 0).** Operator decision 2026-10-27: workers compact instead of handing off. Lead handoffs were measured on 2026-10-09 as saving nothing, and a compaction replay confirmed one fixed compaction point is enough. The code stays: a positive value turns the nudge (and `subagent_ceiling_repeat_tokens`) back on. The daily checkup keeps measuring `shareOverCeilingPct` against 175000 while the option is 0 (`CEILING_MEASURE_TOKENS`), so the metric series continues. README, plugin.json and TELEMETRY.md say compaction handles worker context. The tests that assumed the default set the option explicitly. Reverse: set `subagent_ceiling_tokens` to 175000.
- **Review nits.** README names the no-verdict rule; the rule-1 "effort not stated" note no longer says effort is "locked to the definition" (the spawn call's own effort parameter counts); `selfReview.updated` is 2026-10-27.

## 0.31.38 — 2026-10-27

Intake decide step: what the scout finds now reaches the morning brief as a decision with a recommendation, not as a repeating line.

- **Release decide.** `scripts/intake-decide.mjs queue` turns each undecided Claude Code release into adopt, watch or ignore. `adopt` needs a concrete change to name (the file or option and what to change in it); an item that only touches an area we use is `watch` (dry-run on the 2.1.300 to 2.1.311 backlog: 4 adopt, 6 watch). One finding per run covers every adopt release (`scout-cli-release-<version>`, or `<first>-to-<last>`, expect `decide`); watch and side-topic releases are listed as quiet and in `cli-release-decisions.md` (rewritten by each run with undecided releases). The `CHANGES` table is closed: add a row when a changelog item names something new to change. The queue gains `counts` and the finding entry gains `versions` (mark all of them). `intake-decide.mjs mark <version>...` records them in `release-watch.json` (`decided`, kept across checks). New STEP 2.9 in the `calibration-scout-daily` routine and Step 2b in the `calibration-scout` skill; the routine reads the store first so a release another producer already covers gets no second doc.
- **Stale decide.** A scout signal unacknowledged for more than 7 days gets one `scout-decide-<kind>` finding (what it means, the one action) instead of repeating in the triage line, which now says "N open over 7 days: decision in the morning brief".
- **Short lines.** The SessionStart release line is one short line pointing to the brief.
- **Settled reviews (`reviewedOn`).** New optional decision-register field, a UTC date. Flags raised on or before that day count as closed, so a settled review raises no `decision_review_due` signal and no decide finding; a flag raised later opens again. Validated by `--check`.
- Reverse: stop running STEP 2.9; `reviewedOn` is optional and ignored when absent.

## 0.31.37 — 2026-10-27

Refactor, no behaviour change: `hooks/spawn-guard.mjs` (2229 lines) is split into a 168-line dispatcher and ten modules under `hooks/lib/` (`sg-helpers`, `sg-brief`, `sg-route`, `sg-autofill`, `sg-gates`, `sg-fit`, `sg-review-plan`, `sg-telemetry`, `sg-deny`, `sg-finish`).

- **Verbatim move.** Each phase of the old try block is cut as written into one exported function; the dispatcher calls them in the original order, so the fit autofix and the project route plan still run before the self-review block and the spawn row (the 0.31.35 and 0.31.36 ordering). Every original line is present in the new files except the import lines and the seven helper declaration lines (now `export`), and the two lazy imports now name sibling paths.
- **Tests.** `lean-listings` and `delegation-guard` source scans now read `spawn-guard.mjs` plus the `sg-*` modules, so they check the same message text as before. The route-readers allowlist fixture moved its `spawn-guard.mjs` entries, texts unchanged, to the keys of the modules that hold them. Suite result unchanged from 0.31.36.

## 0.31.36 — 2026-10-25

Silent spawn fixes: the guard fixes a spawn's shape through `updatedInput` and stops telling the lead about it. The spawn row is where each fix shows.

- **Foreground autofix (`foreground_guard` default `fix`; `warn` reads as `fix`).** A main-session spawn that left `run_in_background` out gets `true` set through updatedInput, with no message. An explicit `false`, a `FOREGROUND:` line, a `team_name` spawn, a subagent's own spawn and a haiku-tier spawn are left alone (the explicit false is logged only). Namegate then names the spawn and its own autofill message is gone. `off` and `block` are unchanged. Row: `gate1_action` `fix` (was `warn`), `silent_fixes`.
- **ROLE line inserted, not nudged (`role_line_nudge`).** A brief with no usable `ROLE:` line gets one as its first line, inferred from the `TYPE:` (`inferRole`: lookup types give `lookup`, `code-review` gives `reviewer`, the writer types give `writer`, anything else `other`). No message. `declared_role` still records only the brief's own line.
- **Over-provisioned ladder rung rewritten silently (new option `fit_over_autofix`, default on).** A spawn naming an `ac-*` rung that the fit check finds over-provisioned for its `TYPE:` is rewritten to the routed rung (`subagent_type`, and the `model` parameter when the call set one), only to a rung the session has shown registered. Decided before the self-review block and the spawn row are built, so the block names the rung that runs and the row logs its model (the same order as the 0.31.35 project-route fix). A `PREMIUM: <reason>` line keeps the spawned rung and also counts as the premium warrant (it skips the over-provisioned deny and the no-warrant deny; a WARRANT line alone does not keep the rung). An under-provisioned rung is logged only (`fit_under_logged`), with no note. Row: `fit_before_fix`, `silent_fixes`.
- **Quieter lead-effort check.** Only the below-target note is sent (once per session); the above-target operator message is gone. Both values stay on the row.
- **Keep-warm line is one line under 160 characters**, told only when the first background helper starts (none already running once the lead was told, so a parallel batch still gets one line), plus the existing no-pending-wakeup, short-helper and once-per-5-minutes limits. It still rides `additionalContext`: the PostToolUse `updatedToolOutput` field exists, but which field of the Agent result the model reads is unconfirmed.
- **New row fields:** `silent_fixes` (`background_set`, `role_inserted:<role>`, `fit_over_rewrite:<from>-><to>`, `fit_under_logged`, `foreground_logged`) and `fit_before_fix`.
- Other case-specific notes (redo alert, parity notes, type nudge, tool and pin notes, gate 3, hints) are unchanged.
- Reverse: `foreground_guard` `off`, `role_line_nudge` false, `fit_over_autofix` false; or revert the commit.

## 0.31.35 — 2026-10-25

Token bleed guard, part B (the routing leak), plus keep-warm and telemetry follow-ups.

- **Project agents pinned to Opus follow the routing table (`project_route_guard`: `autofix` default, `warn`, `off`).** The table governed only ladder (`ac-*`) spawns; a project or user agent pinned to `model: opus` bypassed it (20.1% of all usage over 10-02 to 10-23, e.g. an opus project agent spawned for bounded-feature and integration briefs the table sends to Sonnet). `hooks/spawn-guard.mjs` now resolves the named agent's definition (`<project>/.claude/agents`, then `~/.claude/agents`), and when it pins Opus and the brief's `TYPE:` resolves in the live table (profile, shipped trial and grid, parity routes with a `WRITER:` line) to a non-Opus model, rewrites the spawn silently through `updatedInput`: the Agent call's `model` parameter, which overrides the agent file's model, is set to the table's model. The agent keeps its instructions and effort; no message, no deny. One `routing-autofix` row in `telemetry/denials.jsonl` (`subagent_type`, `declared_type`, `from_model`, `to_model`, outcome `autofix`). A `PREMIUM: <reason>` line (a new brief directive) skips the rewrite. Types the table keeps on Opus pass untouched; an Opus project agent with no usable `TYPE:` is left unchanged and logged (outcome `untyped`: the plugin has no brief classifier to infer a type from). A spawn whose `model` parameter already replaces the pin is not touched. `warn` leaves the spawn alone with a note and the same row. The rewritten spawn is not premium any more, so the warrant and the premium cap do not apply to it.
- **Keep-warm arms only for helpers likely to outlive the cache window.** A background spawn whose brief is typed `lookup`, `explore` or `verify`, or declares `BUDGET:` under 40 calls, no longer gets the arm instruction (and starts no ping count). Basis: 1131 helpers, 10-16 to 10-23 (bleed-data): median 37 calls in 10.6 min of wall time, 9 in 10 done within 55 min; `ac-haiku` and `ac-sonnet-low` p90 wall 4.8 and 8.1 min. No other threshold added: past the 55 min line only about 10% of helpers remain, and the brief does not tell which.
- **`agent_id` on `denials.jsonl` rows.** Every row written for a subagent's own call now carries the payload's `agent_id`, so test probes can be separated from a lead's rows (a lead's rows carry none).
- **Redo alert telemetry.** Each time the redo note goes out, one row (guard `redo-alert`, outcome `note`, `detail` = earlier matches, TYPE, spawn) is written to `denials.jsonl`.
- Reverse: `project_route_guard` off; `keep_warm` is unchanged apart from the skip; revert the commit.

## 0.31.34 — 2026-10-23

Phase 2 of the token bleed guard, parts D and E: a new-file tripwire for helpers and a redo alert for the lead.

- **New-file tripwire.** `hooks/scope-tripwire.mjs` (PreToolUse on `Write`, logic in `hooks/lib/scope-tripwire.mjs`) counts, per `agent_id`, the new files a helper writes that its brief does not name. `TYPE:` `lookup`, `research`, `survey`, `explore` or `verify` briefs are denied at the first one (`Your brief asks for no new files: report the proposal instead.`); writers get a one-time note at the third and a deny at the fourth (`Check in with the lead before building more beyond the brief.`). Never counted: a file the brief names (path, file name or directory), `<task>-detail.*` and `*handoff*` files (the context-ceiling notice asks every helper for one), the helper's scratchpad, overwrites of existing files, the lead, and briefs with no `TYPE`/`ROLE` or of review and operate types. Options `scope_tripwire` (on), `scope_tripwire_lookup_deny`, `scope_tripwire_writer_note`, `scope_tripwire_writer_deny`. Rows in `telemetry/scope-tripwire.jsonl` (docs/TELEMETRY.md); state in `state/scope-tripwire/<agent_id>.json`.
- **Redo alert.** `hooks/lib/redo-alert.mjs` and `hooks/lib/brief-match.mjs`. SubagentStop worker-ledger rows now carry `bfp` (a 96-hash word sketch of the brief, no text) and `bty` (its `TYPE`). When the lead spawns a helper whose brief has the same `TYPE` and at least 0.5 word-set similarity to two or more earlier runs in the last 24 hours (every session's ledger; one run per agent id; reviews never match), the spawn gets one note: `third attempt at this task: re-brief it or move it up a rung instead of retrying`. A single earlier partial run is a normal handoff and stays silent (lead decision: fires at the third attempt, not after one partial). Option `redo_alert` (on). Advisory only.
- Reverse: `scope_tripwire` or `redo_alert` false, or revert the commit; to alert after one earlier run, use `runs.length >= 1` in `redoNote()`.

## 0.31.33 — 2026-10-23

Phase 2 of the token bleed guard, part C: a live step budget for helpers.

- **Step counter, warning and stop.** `hooks/subagent-context.mjs` (PreToolUse, inside the helper) counts each helper's own tool calls per `agent_id` (`state/step-budget/<agent_id>.cnt`, one byte per call, safe under parallel calls); the lead's session is never counted, and a helper whose own transcript or brief cannot be found is neither counted nor capped. The lines come from the helper's brief, the first user message of `<lead dir>/<session_id>/subagents/agent-<id>.jsonl`: `TYPE:` `lookup`, `research`, `survey`, `explore` or `verify` warn at 40 and stop at 60; every other or missing type gets the writer lines, 80 and 120 (median helper 37 calls, p90 77, p99 115); a `BUDGET: <n>` line (10 to 9999, optionally followed by `calls`, `tool calls`, `steps` or `turns`, nothing else on the line) sets the stop with the warning at 80% of it. At the warning the helper gets one note, `N of M steps used: finish, write your detail file, report what is left.` After N steps the next call and every later one is denied with `Step budget reached: write your report now and stop.`, except a Write or Edit of a report, detail or handoff file (`.md`, `.txt`, `.json` or `.csv` whose name says report, detail, handoff, review, summary, findings, analysis, verdict or notes). A deny, not `continue:false` (its scope in a subagent is unconfirmed).
- **Second compaction.** A helper whose context compacts a second time is stopped the same way and stays stopped (the step budget counts compactions itself, so this works with the context notice off). Each denied call also writes a `denials.jsonl` row. The existing test that expected a second compaction to give only the notice now expects the stop.
- **Options.** `step_budget` (on), `step_budget_warn` (80), `step_budget_stop` (120), `step_budget_lookup_warn` (40), `step_budget_lookup_stop` (60); 0 turns a line off. Rows in `telemetry/step-budget.jsonl` (docs/TELEMETRY.md). `BUDGET` joins the brief directive labels (`lib/brief-directives.mjs`).
- Reverse: `step_budget` false, or revert the commit. `maxTurns: 150` (0.31.31) stays as the outer backstop.

## 0.31.32 — 2026-10-23

Phase 1 of the token bleed guard, part A (lead sessions): keep a lead warm while its helpers run, and count the leads.

- **Keep-warm (`keep_warm`, `keep_warm_max_minutes`).** A week of transcripts put 12.8% of the weekly limit on big lead conversations re-read in full after the 1-hour prompt cache expired, 6 to 12 points of it avoidable. After a background `Agent` spawn the lead gets one note (only when no wakeup is pending) to arm ONE wakeup 55 minutes out (a one-shot `CronCreate`, `recurring` false, prompt `[ac-keep-warm] ping`; `ScheduleWakeup` 3300 s where that tool exists, it is not in every harness). Only that short prompt opens a ping decision, so a manual keep-warm prompt or a chat mention does not. When the ping arrives the hook decides: helpers still running and fewer than 3 pings (55, 110, 165 minutes) = re-arm one more; none running = do not re-arm; cap reached = let go. Nothing is armed while nothing runs (one trailing ping may fire up to 55 minutes after the last helper ends and says do not re-arm), no polling loop (the poll guard stays satisfied: 3300 s is above its 600 s line, and a test runs it with three no-op wakes on record), a new background spawn starts the count over. A one-shot ping costs about 1/9 of the rebuild it prevents (0.13 u against 1.14 u at 200K on opus, from the 10-17 simulation, which also found a 3 h cap saves the most); a test runs the real chain of pings and pins that it stays under one rebuild. `keep_warm_max_minutes` below 55 turns it off. No handoff advice (0.31.30 measured no saving). Claude Code 2.1.304 fixed 1-hour wakeups firing just after the cache expired; the 5-minute margin covers older builds. Implemented in the existing `PostToolUse` tick and `UserPromptSubmit` of `advisory-b.mjs` (no new hook process); state in `state/keep-warm/<session>.json`, pruned with the other advisory state.
- **Lead count on the session line.** The `Shared resources:` line now counts the orchestration sessions on this machine (a session with a helper spawn in the last hour, from `state/worker-ledger/`): from two it shows `leads active (helper spawn in the last hour): N`, even with an idle queue, and above 4 it adds `More than 4 leads active: each extra lead adds cold re-reads of its whole conversation.` The prompt-time line comes back only when the count crosses 2 or 4. Option `shared_resources_line` still turns it off. Tests: `tests/keep-warm.test.mjs`.

## 0.31.31 — 2026-10-23

- **Token bleed guard, phase 1: step backstop.** Every agent definition (`ac-*` rungs and `ac-browser*`) carries `maxTurns: 150`, the Claude Code turn limit (documented as supported for plugin agents; at the limit the parent gets the partial output back). A live spawn test was not possible here (headless auth expired). The limit also applies to `long-autonomous-run` agents, which can no longer exceed 150 turns per spawn, and ladder agents can no longer reach the 300-turn `runaway_turns` note.
- **Scope rule in briefs.** The spawn guard appends one short clause by `TYPE:` (else `ROLE:`): writers are told to build the smallest change and to report before creating anything the brief does not name; lookup, research, survey, explore and verify briefs are told to create no new files beyond the requested output and the `<task>-detail.md` detail file (reworded in 0.31.32; it had clashed with the reporting contract). Reviews and other types get none (`hooks/lib/scope-rule.mjs`).
- **Self-review question.** Step 1 of the self-review protocol, in the generated block of the rungs that carry it and in the copy the spawn guard appends, now first lists anything built that the brief did not ask for, to remove or flag to the lead.

## 0.31.30 — 2026-10-18

- **Session budget notice (handover-lessons).** The notice no longer recommends a hand-off to a fresh session (measured: no usage saving); it says auto-compaction handles context, lists what cuts spend, and allows a hand-over only for a plugin version change or job end. (Repo) leak-check fails new or changed lessons over 150 words; unchanged long lessons are grandfathered by a digest baseline (`scripts/lesson-baseline.json`).
- **pr-wait on a commit (prwait).** `pr-wait.mjs` also waits on a commit: a sha (or `--sha`), or a branch with no open PR such as main after a direct push, waits for every workflow run of the commit (a branch: its current head), exits 1 if any run fails or is cancelled and 0 only when all succeed; runs that have not registered yet are waited on for up to 90 s (then `NO-RUNS`, exit 0). Telemetry mode `commit`. Hint and usage name the new forms.
- **CI is the test gate (ci-flow).** `agent-companion-tests` runs on ubuntu-latest and windows-latest; the Windows leg also runs `scripts-tests`. The pre-push hook only scans pushed commits for leaks and private names (seconds, no lease). `ci-local.mjs --pre-push-hook --with-suites` or `CI_LOCAL_PRE_PUSH_SUITES=1` brings the local suites back. Release flow: writers run targeted tests; the lander pushes `release/<ver>`, waits for both workflows green on that sha, fast-forwards main to it, installs after green.
  - **Windows 8.3 temp dir.** The dev-root safety check and the repo file listing in `leak-scan-core.mjs` (and the standalone `scripts/leak-check.mjs`) now compare canonical paths; the bench judge CLI caller ignores an asynchronous stdin EPIPE from a child that exits before reading its prompt.
- **Fix (high): the resource-queue wrap no longer changes what a command does (queue-wrap).** A heavy command used to have only its heavy segment wrapped and run in a new child shell, so a shell variable assigned earlier in the same line was empty there: `M=$(git commit-tree ...); git push origin $M:refs/heads/b` became a push of `:refs/heads/b`, which deletes the remote branch (2026-10-18; restored by hand). The gate now wraps the whole line, unchanged, and the queue runs it with `run --shell bash`: bash evaluates the line byte for byte (passed in the environment, so no second quoting layer and no Windows command-line parsing), with assignments, substitutions, here-docs, here-strings, arrays and `$?` as unwrapped. Only a leading `cd <dir> &&` stays outside so the directory change lasts; in rewrite mode a line that changes directory later is denied with the reason instead of rewritten. On Windows the queue uses Git's `usr\bin\bash.exe` (the `bin\bash.exe` launcher reorders PATH) and never a WSL bash; with no bash the command is not run in another shell. A push with `--no-verify` skips the pre-push hook and is no longer queued. New guard: a `git push` that deletes remote refs (empty-source refspec `:ref` / `+:ref`, quoted or not, `--delete`, `-d`, `--prune`, `--mirror`) is denied unless the command carries `# guard-ack: destructive-git`; dry runs pass, and the operator command guard's merged-branch clean-up form is left to that guard when it is installed.

## 0.31.29 — 2026-10-17

- **Kill guard (W1).** A kill inside `$( )` or backticks in an unquoted heredoc body, a shell fed by `<<<` or an echo/printf pipe (and `pwsh -Command -`), and a here-string or quoted string piped into `iex` / `Invoke-Expression` are now denied; quoted heredocs and text piped into a non-shell stay data.
- **Python-stdin and env guards (W2).** python_stdin_guard: a command substitution inside a piped-into command is fed by that pipe (N1), an inner NUL redirect still overrides it (N2), `time f() {` and `f() ( ... )` define a function judged at its call sites (N5). env_dump_guard: `env -S STRING` (also `-SSTRING`, `-iS`, `--split-string=`) is split into words and the command it names is judged, so `env printenv` / `env -S printenv` deny and `env -S "ls -l"` allows.
- **Reporting contract (W3).** Caps the final worker notice at about 300 tokens (detail goes to the detail file) and bars interim notices for planned background waits.
- **Calibration scout routine (W4).** The local run does the model-lineup diff on every run; cloud-only paths and the cloud-routine pin check are reported as not run locally, never as clean.
- **scout-ack (W5).** `scout-ack add` before any hand-off state exists is refused ("run the scout once first") instead of writing an ack the first scout run would void.
- **Scout detectors (W6).** `routing_trial_review_due` no longer re-raises a shipped trial that a winning profile row has replaced (the profile row's own reviewBy still raises); `routine_model_drift` ignores disabled scheduled tasks (`enabled: false`), cron or one-off.
- **Contribution folding (W7).** Fold gates in CONTRIBUTING.md, new CONTRIBUTIONS_INBOX.md entries and a lesson; leak-check warns on lesson bodies over 150 words.
- **env guard, second pass (fix S).** `env -S STRING` gets the full scan again (nested shells, `eval`, `xargs`, inline programs, quote-aware split), `env` as a prefix before a nested shell is judged, and `xargs` and `awk ENVIRON` programs are judged.
- **Review fixes (fix B).** Stale tests corrected; the worker-wait rules say no interim notice; a quiet local scout run prints nothing; the lesson word cap is 800; a corrupt scout state gets its own `scout-ack` refusal message; the inbox lists newest first.

## 0.31.28 — 2026-10-17

Five parts: the env-dump guard judges inline code, the 10-16 routing verdicts reach the shipped table, the daily scout hands off a delta instead of repeating itself, and three resource-queue probe nits from the 0.31.26 review, and idle and max-hold flag a live holder instead of releasing it.

- **Env-dump guard judges inline code (`env_dump_guard`).** Code inside a quoted program was invisible to the guard; it is now read. Covered: `node -e/-p/--eval`, `bun -e`, `deno eval`, `python -c` (also `-Ic`), a program fed on stdin (own heredoc, `<<<`, an upstream `cat <<E |` or `echo` / `printf` pipe, a PowerShell here-string), `bash`/`sh`/`pwsh` reading a script from stdin and `powershell -EncodedCommand`, through `uv/poetry/pipenv/pdm/hatch/rye run` and `npx/bunx`. The new module `hooks/lib/env-dump-inline.mjs` lexes the JS or Python (strings, comments, template and f-string expressions), follows aliases and copies of `process.env` / `os.environ`, and refuses a dump of the whole object or a secret-named read that reaches stdout or stderr; names-only forms (`Object.keys(process.env)`, `sorted(os.environ)`), counts, presence tests and output sent to a file pass. A program that does not lex is judged on the clear forms only, and a copy with \" and \' unescaped is judged too (PowerShell 5.1 and cmd argument quoting). A string handed to `execSync`, `spawn`, `os.system` or `subprocess` is scanned as a shell command.
  - **Stream fix.** `env 2>/dev/null` and `printenv 2>/dev/null` used to count as redirected and were allowed; redirection words are now dropped before classifying, so both are refused. Stdout and stderr are tracked apart (`2>&1 > file` leaves stderr on the pipe).
  - **`<<<` prints.** `cat|base64|grep|sed|... <<< "$SECRET"` is refused as a print (`grep -q/-c/-l` and a `${NAME:+x}` test excepted; `gh auth login --with-token <<< "$TOKEN"` stays allowed). A PowerShell first word in quotes is a string value, not a command, unless a double-quoted one expands a secret-named `$env:NAME`.
  - **Shared tokenizer (`process-kill-guard.mjs`).** Bash `<<<` is now one operator followed by an ordinary word (the here-string text was taken as a heredoc delimiter), and PowerShell `@'..'@` / `@"..."@` here-strings are one quoted data word, with `$( ... )` subexpressions in the double-quoted form still seen by both guards.
  - **Known false positives.** A names-only projection built from `Object.entries(process.env)` or `os.environ.items()` while a print exists in the same program is refused; the deny text points to the names-only forms.
- **10-16 routing verdicts applied to `config/model-tiers.json`.** `bounded-feature` and `integration` settle on sonnet/high (bounded-feature: n=131 at an effective 3.25 plan units against 6.39 for opus/medium; integration: n=47 at about 2.34 against 2.93, the F5 waiver dropped), and `verify` on sonnet/low (the haiku route was cheaper but failed on quality after a false verify report on 2026-10-09). Settled rows lose their review date; `large-refactor`, `long-autonomous-run` and `subagent-worker` are reviewed again by 2026-10-30. `ac-sonnet-high` now carries the self-review protocol and its description names the types it is the default for; ROUTING.md and the recommend skill follow the table.
  - **Scout detectors.** `session_churn` skips a review spawned by a subagent (the self-review protocol is a design, not churn); `haiku_fit_leak` skips grid rows (a declared weight is not a route the lead left); `project_agent_drift` reports once per repository and appends the count of drifted worktree copies.
- **Scout hand-off.** After each scout run `detect.mjs` computes a zero-token delta against the previous one (new, cleared, changed, repeating) and writes `scout-delta.json` / `scout-delta.md` with a per-signal streak of distinct UTC days (the first run replays `scout-history.jsonl`). An acknowledgement ledger (`scout-acks.json`, CLI `scripts/scout-ack.mjs`: `show | list | add | remove`; a note is required, default expiry 14 days) hides a signal until it changes materially (grows by at least 2 and half the acked count, or under 60% word overlap with every entry the ack saw) or the ack expires. Sessions whose cwd matches `scout_triage_cwds` (path prefixes, comma or semicolon separated; default empty) get a two-line SessionStart summary of the top three unacknowledged signals with days repeating; everything else is unchanged. New options `scout_triage_cwds` and `scout_repeat_days` (default 3); `/ac scout delta` in the calibration-scout skill.
- **Resource-queue probe nits (0.31.26 review).** A reused pid is kept out of the process tree by start-time evidence (a child that started before its parent is a stale ppid; an orphan is adopted only if it started no earlier than its dead parent and no later than the first sample that found it dead; a missing start time keeps today's adoption; Linux now reads start times from `/proc`). Busy-child command lines match the name as a whole token or path part (`javascript` no longer matches `java`, `fix/vitest-flake` no longer matches `vitest`). The exclusive check honours `CI_BUDGET_RESOURCES`: with `app-e2e=2` a holder at the max-hold limit is cleared plainly instead of flagged.
- **Idle and max-hold flag a live holder instead of releasing it.** While a lease holder is alive, neither the idle rule nor max-hold clears it: `status` shows `IDLE?` (quiet longer than `idleMs`) or `OVER TIME` (past its hold limit) and keeps the lease, and the "Shared resources:" session line appends ` IDLE?` / ` OVER` after the holder. Dead holders are still reclaimed by the pid-dead rule. The wrapper writes the sampler evidence (process count, shells, CPU, ports, why) as a JSON second line of the `.act` sidecar, so a flag shows what the probe saw; old readers still read line 1.
- **`ac-sonnet-high` carries the generated self-review block.** The generator writes the protocol block into every rung that is the default route for a `selfReview` type, and the 10-16 verdicts route `bounded-feature` and `integration` to sonnet/high. The spawn guard appends the text only to a rung whose file lacks the block, so there is no second copy.
- **Review fix round.** Four fixes from the pre-release review; the version stays 0.31.28.
  - **Reviewer-rung note.** A rung that already carries the self-review block (such as `ac-sonnet-high`) gets a short note from the spawn guard naming the reviewer rung the routing table sets for its pair (and the critical preset), so the block's older rung text does not win; still no second protocol copy.
  - **Resource queue.** A flagged live holder is released by the sweep after a 4 h ceiling (`live-holder-ceiling` rule; `ceilingMs`, 0 or `enabled:false` turns it off). A stale heartbeat on a verified-live wrapper pid (start time no later than the grant) is flagged `HEARTBEAT STALE` and kept. `IDLE?`, `OVER` and `HB?` all show on the "Shared resources:" line, with the hand-release command. New CLI `resource-queue.mjs release <lease-id>` (a unique 4+ hex prefix works). A reused pid is re-adopted into the process tree by start time.
  - **Scout hand-off.** An ack with a missing or unreadable `expires` counts as expired; a cleared signal drops its acks; no triage line on `compact`; the ledger is written under a file lock and an unreadable one is kept as `scout-acks.json.bad`.
  - **Env-dump guard.** Denied: the PowerShell call operator or a dot-source running an env program (also `$x = & '...'` and `$x = . '...'`), `exec(` and template-literal commands in inline code, a bash-expanded secret `$NAME` in inline code or an unquoted heredoc, and screen targets (`/dev/stdout`, `>(...)`, `CON`, `*>&1`). Inline code over the 50,000-character cap gets the raw-text check for the clear forms instead of being skipped. Allowed: a count of the env object, its keys or entries (`.length`, `len(...)`) and captured python output when nothing prints.

## 0.31.27 — 2026-10-17

Fix: the resource-queue probe split a process command line with the host dirname, which returns "." for a Windows path on Linux, so the Linux CI run of 0.31.26 failed the msys sampleTree test; it now splits with win32 rules on any host (Windows behavior unchanged), with a test that runs the Linux branch by injection.

## 0.31.26 — 2026-10-17

Fix: the resource queue's idle rule released a live push-gate lease (`app-e2e` shown free) while a full E2E ran under it.

- **Root cause.** The activity probe walked Windows parent pids only. When a Git Bash (msys) process forks and the child execs another msys program (a pre-push hook running an npm or npx shim through bash), the exec'd program is a new Windows process whose Windows parent, the forked child, exits at once. Everything under it had a dead Windows parent and fell outside the walk: the probe saw only the wrapper, git and the hook's sh, all quiet, and never recorded activity (the clear's evidence: idle 600371 ms of a 600389 ms hold). Reproduced on Windows with a wrapper -> sh -c -> msys sh script -> node -> busy node tree.
- **Probe.** `sampleTree()` adds msys parent links from Git's `ps -a -l` (one hidden spawn in the wrapper, never on the hook path), adopts the children of any pid seen in the tree before it died, sums CPU per pid against the previous sample (an exited process no longer masks the rest), matches busy children by command line as well as image name, and counts an msys process in the tree as active when the msys list is unreadable (unknown means keep).
- **Max-hold.** A live holder of an exclusive resource is no longer released at its hold limit while it is active or unmeasured: `status` flags it `OVER TIME` (holder field `overTime`) and keeps it. It is cleared only when its probe shows it quiet for `idleMs`. Box-only leases keep the plain clear; dead and stale holders are cleared at once, as before. Clears still never signal a process.
- **Finding ps.exe.** The probe finds Git's `ps.exe` the way the plugin finds Git Bash, not through PATH alone: beside the tree's own sh, then `CLAUDE_CODE_GIT_BASH_PATH`'s install, the standard install dirs, PATH, and last `git --exec-path`. A hook or the push gate can run with a stripped PATH. The real msys process-tree test names every program by absolute path and skips with a stated reason when Git's `ps.exe` cannot be found; it had failed only inside the push gate, which hides every PATH dir holding a `claude` binary (here node's own dir), so its bare `node` never started.
- **Limits.** `e2e`, `e2e-spec`, `push-gate` and the `app-e2e` resource flag over time at 30 minutes (loaded full runs measured 10 to 18 minutes).
- **Status.** CIM process start times are parsed (the PowerShell 5.1 `/Date(ms)/` form).

## 0.31.25 — 2026-10-17

A machine-wide resource queue with a gate that routes heavy commands through it, a "Shared resources:" session line, and three new guards (kill by name, plugin uninstall, environment dump). The one spec of the queue is now `docs/resource-queue.md`.

- **Resource queue.** `scripts/ci-budget.mjs` moved from the repo's `scripts/` to the plugin (`scripts/ci-local.mjs` imports it from there) and now schedules more than test workers: `box` units (CPU) plus named exclusive resources (`app-e2e`, `android-emu`, `gradle-{cwd}` ...), all granted at once in one lease. Admission is per-resource FIFO, box units against the sampled outside load, and RAM: free memory must cover the request after a reserve of `max(2 GB, 12.5%)` of total RAM and the RAM of leases still ramping up. New CLI `scripts/resource-queue.mjs` (`run`, `status`, `sweep`, `install-launcher`, `reserve`, `unreserve`, `hold`, `resume`); `run` keeps the command's exit code and quoting, runs it below normal priority, and `RESOURCE_QUEUE=0` skips the queue. `status --json` is schema version 1. A generated launcher at `~/.claude/agent-companion/bin/resource-queue.mjs` keeps the same path across plugin updates.
- **Rules and clears.** `config/resource-rules.json` ships measured classes (e2e, vitest, lint, emulator, gradle, install ...); a user file under `<claude dir>/agent-companion/config/` overrides it. Rule sweeps clear dead, stale and gone entries and, for run leases, `max-hold` and `idle` (low CPU, no listening socket in the class's ports, no busy child). A clear only releases the claim: it never kills a process, and a cleared process that still runs counts as outside load. Every clear is appended to `clears.jsonl` in the ledger directory.
- **Reservations, hold and bound leases.** `reserve <resource> --for <group> --until <time>` makes other groups step aside for one resource, for at most 4 hours; it ends on expiry, when its owner is gone, or on `unreserve`. `hold` / `resume` pause the caller's own queued entries without losing their place. `run --bind-pid` ties a lease to a daemon's pid. A removed yield-file branch means no file read by the queue can stop all waiters.
- **Reservation idle lapse.** A reservation ends when no job of its group has held or waited for the reserved resource for `reservationIdleLapseMinutes` (`resource-rules.json`, default 20; 0 or null = off), counted from its creation or the last matching activity. Matching activity is a live lease or live queued ticket of the reservation's group that uses the reserved resource (a paused ticket counts as a waiter), or the release of such a lease; it is kept in the ledger sidecar `reservation-<id>.active` (`{lastMatchAt}`). The sweep removes the reservation under the rule `reservation-idle-lapse` and logs it to `clears.jsonl` with evidence `{forGroup, createdAt, expiresAt, endsAt, idleMinutes, lastMatchAt, lapseMinutes}`.
- **Resource gate (`resource_gate`: `deny` default, `rewrite`, `hint`, `off`; `resource_gate_permission_modes`, default `bypassPermissions`).** A PreToolUse step inside `bash-tail.mjs` (no extra hook process) refuses a heavy Bash command, or in `rewrite` wraps it in the queue, and the text gives the exact queued command. Targeted runs, commands already in the queue and `ci-local` are untouched. New `telemetry/resource-gate.jsonl`. `rewrite` is proven in tests; whether Claude Code applies it under `bypassPermissions` is not yet verified live.
- **Session line (`shared_resources_line`, default on).** A `Shared resources:` line of about 300 characters at session start, and before a prompt when it changed, while the queue has something held, queued, reserved or recently cleared. Nothing is added while idle.
- **Kill-by-name guard (`kill_by_name_guard`: `deny` default, `warn`, `off`).** Refuses `taskkill` without `/PID` or with `/IM`, `pkill`, `killall`, `Stop-Process -Name`, name-filtered `wmic`/CIM deletes, and a kill fed by a name lookup; kills by PID pass. Logged as guard `kill-by-name`.
- **Plugin-uninstall guard (no option).** `claude plugin uninstall`, `remove` and `rm` are always denied, because an uninstall deletes the plugin data directory; the text names the safe refresh. Logged as guard `plugin-uninstall`.
- **Env-dump guard (`env_dump_guard`: `deny` default, `warn`, `off`).** Refuses bare `env`, `printenv`, `set`, `export -p`, `Get-ChildItem env:` and similar, and printing a variable whose name has a part TOKEN, KEY, SECRET, PASSWORD, PASSWD, AUTH, CREDENTIAL or COOKIE; names-only and count-only forms pass, and so does a secret piped into a consumer that does not echo it (`echo "$TOKEN" | docker login --password-stdin`). Logged as guard `env-dump`; the `detail` is the kind and the program word only, never the command.
- **Review fixes.** The gate no longer classes `git push` as `push-gate` when the repo's pre-push hook only runs git-lfs or echoes (an unknown, empty or unreadable hook stays heavy). Quotes inside a `"$(cat <<'EOF' ... EOF)"` commit or PR body, and apostrophes plus backticked words in it, are data for the gate and for the kill, uninstall and env-dump guards. The plugin-uninstall guard no longer matches a project's own `cli.js`.
- **Docs.** CONTRIBUTING.md gains one "Install a release" section with install rules R7 to R10 (one user-scope record, no project enabling line, hand-install, fresh session); the Shared CI budget spec moved to `docs/resource-queue.md`.

## 0.31.24 — 2026-10-16

A test fix: the ci-budget suites no longer depend on the host's core count, which turned main CI red on 0.31.23. And the daily checkup measures the share of worker units over the active context ceiling, not only over a fixed 150K.

- **Share over the active ceiling.** 0.31.23 raised the `subagent_ceiling_tokens` default to 175K, but the checkup still measured `shareOver150kPct` against a hard-coded 150K, so a trigger reading it could take "ceiling not biting" from the wrong line. Day records now add `subagent.ceilingTokens`, `unitsOverCeiling` and `shareOverCeilingPct`, measured against the option as the subagent-context hook reads it (default 175000; a value that is not positive measures against 175000). `shareOver150kPct` stays, so the history series keeps comparing. The hourly buckets gain the ceiling-share slot and the ceiling they were counted against; a day whose hours were counted against two ceilings (the option changed) or that holds hours from a state written before 0.31.24 has `null` there, and the register reads it as a gap. New register metric `shareOverCeilingPct` (source `history`, also through the usage-analysis runner, which reads the day's history record), and a usage-analysis default `ctx.overCeilingShare` beside `ctx.over150kShare`. The shipped example register has no trigger on the 150K share, so nothing there moves; a personal register's trigger on `shareOver150kPct` should switch its `metric` to `shareOverCeilingPct`.

- **ci-budget test worlds pin their core count.** The fake worlds in `ci-budget.test.mjs` and `ci-budget-fixes.test.mjs` injected a cpu sampler and turned the load guard off with `reserve: 0, loadPct: Infinity`, but left `cores` to the host. The guard's threshold is then `cores - reserve`, so on the 4-core Linux runner a fake reading of 5 busy cores counted as a loaded machine and grants dropped to one worker; on the 32-core Windows box it did not. Two tests failed on CI only ("external load" and "resize"). The worlds now pass `cores: 64`. `os.loadavg()` is not read anywhere in ci-budget, so the Windows-zero-loadavg difference played no part. No product code changed.
- **Regression test.** `scripts/tests/ci-budget-small-host.test.mjs` re-runs both suites under a preload (`scripts/tests/fixtures/small-linux-host.mjs`) that makes the process look like that runner: 4 cores, a non-zero loadavg, 3 cores busy. Before the fix it fails with the same two tests as CI.

## 0.31.23 — 2026-10-16

A higher context ceiling, a one-wait rule without the hand-back clause that refuses repeat polls, and ci-local that runs at below-normal priority and leaves headroom for hooks.

- **Context ceiling 175K.** `subagent_ceiling_tokens` default 150000 -> 175000 (scope unchanged). A 10-16 simulation over 544 workers put 175K best (-9.6 against -7.8 units/day, 18% fewer handoffs, about 40K headroom before the ~217K subagent compaction). The repeat line stays off; its help text no longer says 175000 restores a second notice.
- **One-wait rule.** The "Cannot wait: STATUS: partial, the lead waits" clause is gone from the `worker-one-wait` spawn rule and from the worker hint; both now point at a `run_in_background` command, `pr-wait.mjs` for PRs and CI, and a background `gh run watch` for a main-branch run. No worker used the clause in 1,109 final messages; a handled partial costs the lead about 0.6-1.0 units.
- **Repeat polls denied (`worker_wait_guard`: `hint`, `deny-repeat` default, `off`; `worker_wait_repeat_window_minutes`, default 15).** A repeat sleep, poll or watch loop by the same worker in the same session within the window of its previous match is refused, naming the sanctioned wait, and logged to `denials.jsonl` (guard `worker-wait`); every match restarts the window; `worker-wait.jsonl` rows gain `action` (hint, deny, silent). `worker_wait_guard: hint` restores the 0.31.22 behaviour. Data: polling loops still cost 9.8 units/day, 47% of hint rows on 10-16 were repeat polls, and 82% of matches follow the worker's previous match within 15 minutes.
- **ci-local below-normal priority.** `lowerOwnPriority()` lowers ci-local's own priority at start (silent on failure); the suites, test processes, their children and the pre-push gate inherit it. Hooks are untouched and keep normal priority; no hook timeout changed.
- **CI budget headroom.** The shared budget keeps a core reserve (`CI_LOCAL_RESERVE`, default max(1, cores/8)) and a load threshold (`CI_LOCAL_LOAD_PCT`, default 90): on a loaded machine a lease gets one worker per lane, and nothing waits or fails. A long pass runs in slices (`CI_LOCAL_SLICE`, default 6 files per worker; 0 = single run) and re-samples the load between slices. The lease protocol and file formats are unchanged; `status` gains the load-guard fields. CONTRIBUTING.md documents the knobs.

## 0.31.22 — 2026-10-16

Hook-process timing telemetry, a lead-effort rule that informs instead of asking, spawn rows that carry the working folder with a project-dir agent lookup, and the scout's naming and finished-task fixes.

- **Hook timing (`hook_timing_telemetry`, default on).** Each hook process appends its CPU and wall time (Node startup included) to `telemetry/hook-timing.jsonl` as it exits (8 MB cap, one rotation). Fixture and canary sessions are not recorded. `node scripts/hook-timing.mjs` reports processes per call by tool, CPU and wall per call (median, p90), per-day totals, parallel vs sequential per event, and an estimate (E) of one process per event.
- **Lead-effort rule informs.** The rule now informs once, in the lead's first report, when the lead runs below xhigh. It no longer asks the operator, waits, or blocks a spawn; other behavior is unchanged.
- **Spawn rows and agent lookup.** `spawns.jsonl` rows gain `cwd`, `project_root` and `project_dir_env`, each as a path key (`path:` and a short hash, never the path, since rows are path-free). Project agents are also looked up under `CLAUDE_PROJECT_DIR/.claude/agents` (after the cwd chain, before the user's folder), fixing unpinned spawns when the lead's cwd had moved out of the project.
- **Scout naming.** `project_agent_drift` names repo roots "repo root N" and worktrees by tree, and lists a root once however its path is spelled.
- **Finished one-off tasks.** `routine_model_drift` skips disabled one-time tasks whose fire time has passed, so the routine-effort-pins/t-model-drift flag no longer fires for them.
- **Pricing check.** The Sonnet 5.5 cache-read price was verified at $0.10/MTok against the pricing page; the table was already correct, no change.

## 0.31.21 — 2026-10-15

The usage summary names info-severity regressions, the scheduled analysis waits on a held lock, and the python-stdin guard covers wrapped forms and logs each deny.

- **Info-severity regressions.** The usage summary counted only alert-severity scenarios at status regression, and nearly all shipped scenarios are info, so it read "regressions: none" while info scenarios had regressed. Info-severity regressions are now counted and named (`summary.infoRegressionIds`): "none at alert severity; N info-severity (not paged): ids". Alert paging (`regressionIds`, the scout `usage_regression` signal) is unchanged.
- **Scheduled run waits on the lock.** `usage-analysis.mjs --scheduled` waits (bounded, 100 s, polling every second; `--lock-wait-seconds`, `--lock-poll-ms`) for a held lock, then runs and records itself. Still held after the wait: exit 3 with `lockTimeout`, and the scout routine re-runs once. A hand-typed run is unchanged (skip, exit 0); a stale lock is removed with no wait.
- **Repo-root names.** `plugin_project_copy` names repo-root records "repo root" (numbered "repo root N" when several) instead of the project name, which the scout scrubbed to `<name>`. Worktrees keep their tree name.
- **python_stdin_guard coverage.** The guard now judges python-reads-stdin inside for/while/until bodies, shell function bodies (at their call sites), behind `timeout N` and `env -u VAR`, and inside quoted `"$(...)"` substitutions, exactly as the plain call. Each deny is logged to `denials.jsonl` (guard `python-stdin`; outcome `warn` in warn mode). The judging pass has a 3M-step budget; running out fails open (allow).

## 0.31.20 — 2026-10-14

Hotfix: CI on Linux was red since 0.31.18; no behavior change.

- **Fixture username check.** The usage-scenarios test refused its own source when it contained the OS account name anywhere. On a GitHub-hosted runner that account is `runner`, a word the file uses in prose ("through the runner"), so the check failed there and passed on Windows. A hosted CI or container account (`runner`, `root` and a few others) is now checked only as a path segment, as `scripts/leak-check.mjs` treats a generic handle; any other account name is still refused anywhere in the file, now case-insensitively.

## 0.31.19 — 2026-10-14

Hotfix: the daily usage analysis computed no day on an upgraded install.

- **Usage facts backfill.** A checkup state written before the fact sink existed (every install upgraded from 0.31.17 or earlier) started its facts at the next whole day, so `usage-analysis.mjs --scheduled` found no facts day and printed `computed: []` for up to two days. The scan now rebuilds the facts once, as the design's first-install backfill: each transcript is re-read from its start up to the scan's own cursor, for the closed days in the last 8 (never before the scan began), into a fresh accumulator; the scan then goes on from the cursor, so nothing is counted twice and the facts equal a full scan. A state 0.31.18 already upgraded is rebuilt the same way (its partial spawn records are replaced). Runs once per state; a fresh install is unchanged. A day with a spawn still open stays deferred until it closes or 48 h pass, as before.
- **Scout step timeout.** The scout gives its `usage-analysis.mjs --scheduled` call a 10-minute timeout, since the one-time rebuild can take a few minutes.

## 0.31.18 — 2026-10-13

The daily usage analysis (facts, config, comparison library, runner, scenarios, skill and docs, scout signals, register scenario trigger), a shared machine-wide CI worker budget, one install per machine at user scope, and a `python_stdin_guard`; plus the review fixes for each of those.

- **Usage metric registry.** One registry of usage metrics; the decision register's metric catalog is now a projection of it.
- **Usage facts.** The checkup scan feeds a fact sink and writes per-day facts files; facts carry spawn records (request categories, context buckets, startup cost, compactions, extra turns, STATUS word, simple runs, re-spawn key). A spawn open across the day boundary lands on its start day, with `usage-facts/open.json` as the carry-over mirror; a spawn with a visible completion closes at once, idle and 48 h stay as the fallback.
- **Usage config.** Layered usage-analysis config (shipped, user, `project:<label>/`) with a loader, validation and `usage-config.mjs` check, explain and list.
- **Settings journal.** A SessionStart journal of configured model and effort, feeding `setting:` window events.
- **Comparison library.** Cohort filter, tree and session exclusions, prior-day, trailing-7, same-weekday-4 and window comparisons, event resolution for rollout, decision, release, cli, tag, config and setting, point, Wilson and seeded-bootstrap thresholds, groupBy; a `level` kind compares a day's figure against a fixed zero. Pure, UTC day arithmetic, gaps never zeros.
- **Daily usage analysis runner.** `scripts/usage-analysis.mjs` scans, then computes every settled checkup day not yet computed into `state/usage-analysis/<day>.json`, a dated report `reports/usage/usage-<day>.md`, a 3-line `state/usage-analysis-latest.json` and a status file. Results are idempotent (inputsDigest; a config or facts change gives revision+1 with its reason); a day with open spawns or partial data is deferred, never zero-filled; `--scheduled` never waits and defaults to `--max-seconds 120` and `--max-days 14`; `--dry-run` writes nothing; with `usage_analysis` off a scheduled run prints one line and exits 0. It shares the checkup lock and writes only below the state root. No model call.
- **Checkup pipeline and summary.** The background checkup runs scan, usage analysis, status, then the register, in one lock. SessionStart shows the 3-line usage summary once and again only when the set of regressions changes; unattended sessions (`CLAUDE_CODE_SESSION_ATTENDED=0`, a routine folder, a scheduledTaskId) never see it and no longer mark the daily checkup line as shown, and the same guard covers the release and register lines. Rung labels are `model/effort` (`sonnet/high`) everywhere, with `sonnet-high` accepted as an alias in cohort config. New option `usage_analysis` (default true).
- **Scenarios.** Day, week, plan-meter, lead, exclusion, worker, routing, review, context, Haiku, routine and plugin metrics with shipped scenarios and stat adapters for the remaining register metrics; spawn telemetry and scheduled-run records are read for them; `usage-acceptance-xhigh.mjs` runs the xhigh-window acceptance.
- **Scout reads the analysis.** New signals `usage_regression`, `usage_analysis_stale`, `usage_analysis_config_invalid` and `routine_model_drift` (each fires once per change; a quiet day emits nothing). The scout moves to 04:10 local and runs `usage-analysis.mjs --scheduled` first; its plugin update step runs only when the new option `scout_plugin_update` (default true) is not false. Declares `usage_analysis_report_dir`. The routine pins `model: sonnet`.
- **Register scenario trigger.** Decision register `scenario` trigger kind, `{"kind":"scenario","scenario":"<id>","comparison":"trailing-7","on":"regression","minDays":2}`, reads the runner's result files and recomputes nothing. Ids and comparisons are validated against the usage-analysis config (loaded lazily, so the register does not load usage config at import); a missing, deferred or unusable result day is a gap, never a fire. The `usage_regression` signal route keeps working.
- **Usage skill and docs.** `usage-analysis` skill, `/ac usage` forwarder row, `docs/USAGE-ANALYSIS.md` (analyze a day, explain a result, add a user or `project:<label>/` scenario; zero tokens), `usage-analysis.mjs init --from-register` (writes only when the file is absent, otherwise prints a diff; proposes only rollout rows that exist), and a test that every routine carries a `model:` line.
- **Usage review fixes.** Project scenarios are always scoped to their own project; `environment.day.boundaryUtcHour` other than 8 is refused (facts days are cut at 08:00Z, 04:00 EDT or 03:00 EST from 2026-11-01); the settings journal records configured model and effort, bounds cwd and serializes simultaneous writers under a lock; only a real launch ack keeps a spawn open; a continued worker re-opens its spawn; scenario metrics and params are validated against the registry in `usage-config` and the register. A session-scoped exclusion keeps the session's worker records; the summary says "n/a (0 scenarios evaluated, N gaps)" instead of "regressions: none" when nothing was evaluated; a scenario without a metric adapter is a gap every day; unobservable exclusions are named; a settled day with zero sessions is a real 0 for sum metrics. No stale alarm on the first morning after install; signal text keeps rung labels and command hints; scenarios read spawn type and real struggle rows; routine drift and missed runs alert on every day through `level`; `week.pace` is a gap early in the plan week; the usage config and facts lines are allowlisted in the route-readers scan.
- **Shared CI budget.** `scripts/ci-local.mjs` (and so the pre-push hook) takes its test workers from a machine-wide budget (`scripts/ci-budget.mjs`, default half the logical cores, `CI_LOCAL_BUDGET`) instead of the one-run `ci-lock` mutex, which is removed: several runs may go at once, a busy box means fewer workers or a fair wait, never a failure, and `--test-concurrency` is the grant. Git- and sh-heavy test files run in a pass of their own under a capped heavy lane (`CI_LOCAL_HEAVY_MAX`, `CI_LOCAL_HEAVY_COST`); a run of only single scripts takes a 1-unit express lease; a worktree still on the old lock counts as one full run; dead or hung holders are reclaimed by heartbeat; a released lease cannot be revived. No wait is unbounded (heavy pass 10 min, full-run queue `CI_LOCAL_QUEUE_MAX_WAIT_MS` 30 min, express 5 min; each then goes on with one worker and one line); a ledger or cpu-sampler error runs unmanaged with one line; `node scripts/ci-budget.mjs status` shows who holds the budget. The lease protocol is specified in CONTRIBUTING.md.
- **One install per machine.** agent-companion runs from the user-scope record. `scripts/version.mjs` judges only that record; each project- or local-scope record is reported as "should not exist (user scope only)" (never STALE) with its project path, the settings file whose `enabledPlugins` line recreates it and the fix; with no user record it says to install at user scope first. Scout `plugin_version_behind` and `plugin_copy_stale` read the user record only; new `plugin_project_copy` signal lists every project or local record; the scout's install and update commands pass `--scope user` and warn instead of touching project records. Setup, the version skill, README, CONTRIBUTING and the hook recovery text install and update at user scope.
- **Python stdin guard.** New option `python_stdin_guard` (deny (default), warn, off): on Windows, a Bash or PowerShell command that starts Python reading its program from a NUL stdin (`python3 -`, a bare `python3`, an empty heredoc) is denied, since it spins a REPL that outlives the tool timeout; `-c`, `-m`, a script file, a non-empty heredoc or a pipe pass, and `# guard-ack: python-stdin` acknowledges. Follows `(python3 -)` and `{ python3 -; }` groups. Poll-guard warn mode keeps the worker one-wait advisory.
- **Rung normalizer.** `normalizeRung` lives in the dependency-free `usage/rung.mjs`, so the register's metric path never loads usage config; the runner now passes the metric registry to `loadConfig`.

## 0.31.17 — 2026-10-13

Review nits from 0.31.16, a stricter decision-register check, a mistyped-floor report, a fix for "Other live sessions", a ledger that sees stopped workers, and hygiene fixes; plus the reviewer tier floor, the routine model-drift signal, haiku-fit measurement and signal, the routine pin rule (new option, new deny), the `research` route, the granularity batch (finer task types, ceiling handoff nudge, one-wait rule, bash exit telemetry, post-PASS defect signal) and the new `type_line_required` option.

- **Register checks.** `decision-register --check` now rejects control characters (U+0000-U+001F, U+007F) in trigger `pattern` and `flags`, naming the decision, trigger and code point; state writes keep triggers and baselines a concurrent writer added. `routing-profile.mjs set` refusing a model row with no effort is now covered by a test.
- **Tier floor typo.** A mistyped `tiers.<alias>.minEffort` (not one of the tier's efforts) still fails open, but is now reported by the scout as `tier_min_effort_invalid` and by `routing-table.mjs --check-agent-descriptions`; the haiku effortsNote now says the grid enforces medium; the override example in the retirement comment no longer uses haiku.
- **Review nits from 0.31.16.** The legacy `claude-haiku-4-5` pin no longer draws the rule-1 "set effort" note (reference models are checked before the alias), `scout_suppress: decision_review_due` now also stops the date-trigger scan, one unbounded regex group removed from the pinned-model scan, stale haiku comments and a dead doc pointer fixed, tests tightened.
- **Hygiene.** Advisory claim files older than 14 days are pruned; `struggle-patterns.json` entries with nested quantifiers are skipped (ReDoS guard); the "state keeps no prompt text" test now stores real sentences; the README states `known_peers` / `related_repos` must be JSON strings, the 256 KB catch-up tail limit, and a neutral tier-override example.
- **Local CI lock.** `scripts/ci-local.mjs` (and so the pre-push hook) now takes a machine-wide lock before its first suite, so only one full run goes at a time across all worktrees (waiters print the holder and poll every 5 s; dead or 45-minute-old locks are taken over; `CI_LOCAL_MAX_PARALLEL`, `CI_LOCAL_LOCK=0`); the timing margins in the `pr-wait`, `git-brief` and `read-dedupe` tests are widened so they hold under load.
- **Live sessions.** "Other live sessions" now requires the newest timestamped record (not just the file mtime) to be within 2 h, so idle transcripts touched by the desktop app or orphaned CLIs are no longer listed; age and order use the record time. Tests added for subagent tick silence and subagent transcripts in the catch-up scan.
- **Worker ledger.** A worker stopped with TaskStop now gets a stop row (new PostToolUse `^TaskStop$` hook); a start with no stop counts as running only while its subagent transcript was written in the last 15 min (6 h age cap when no transcript is found), which ends zombies from crashes, resumes and operator-rejected prompts; state pruning also runs on stop and session start (hourly); the overdue-worker telemetry read is 256 KB and skipped with no running worker; repeated SendMessage to a known or already-warned peer no longer rescans the transcript. A worker blocked more than 15 min on one tool call is hidden from the overdue notice until it writes again.
- **Reviewer floor.** Reviewer parity now honors a tier's `minEffort`: a `haiku/low` writer gets a `haiku/medium` reviewer (raise only; `--explain` shows the `haiku-min-effort` floor); docs/ROUTING.md notes it.
- **Routine model drift.** Scout signal `routine_model_drift` compares the last 48 h of desktop scheduled-run records with each task's `model:` line and its folder effort pin, and lists tasks with no `model:` line (the app then starts them on the composer's last-selected model); setup now adds a `model: opus` frontmatter step to the scout task; the routine-placement note shows the model a folder effort pin is keyed to and whether the task has a `model:` line.
- **Haiku fit.** Review verdict rows now record `reviewed_model`/`reviewed_effort` (the WRITER line) and `reviewer_model`/`reviewer_effort`, so reviewer FIX rate by writer model is measurable; new scout signal `haiku_fit_leak` counts spawns routed to a haiku rung in the last 7 days that ran on another model, with the top agent types.
- **Routine pin rule** ("all routines are evaluated and pinned"): a `RemoteTrigger` create/update whose `job_config` has no `ccr.session_context.model` is denied (full ids get a non-blocking alias note); the routine placement note now states the model pin and whether the cwd effort pin applies; a PostToolUse check names the SKILL.md path when a new local task has no `model:` line. Option `routine_pin_rule` (default on).
- **`research` route.** `TYPE: research` moves from haiku/medium (it was an alias of explore, so on the Haiku trial row) to its own task type on sonnet/medium; explore excludes multi-hop research; spawn-guard adds a non-blocking note when a Haiku-routed spawn asks for another model (a trial leak, reported by `haiku_fit_leak`), silent with a `REASON:` or `WARRANT:` line, never a deny.
- **Context-ceiling handoff nudge.** A subagent on sonnet/high or above (and every opus rung) is told ONCE, at `subagent_ceiling_tokens` (default 150000), to write a handoff file and return `STATUS: partial`, so the lead can start a fresh worker on the same rung; haiku, sonnet/low and sonnet/medium are never nudged. A second nudge only when `subagent_ceiling_repeat_tokens` is set (default 0, off).
- **Worker one-wait rule.** New `worker-one-wait` spawn rule (one line in every spawn brief) and a one-time hint from `hooks/poll-guard.mjs` when a subagent runs a sleep, poll or watch loop in Bash or PowerShell, with a `worker-wait.jsonl` row per match; option `worker_wait_advisory` (default on). Advisory only.
- **Finer task types.** `lookup`, `survey` and `bounded-feature-small` are real task types with their own routes; the `lookup` alias is removed, `explore` stays. `docs/ROUTING.md`, the recommend skill and two agent descriptions regenerated.
- **Worker status in the ledger.** A worker ledger stop row now records the worker's final `STATUS:` word (done, blocked, partial).
- **Bash exit telemetry.** New `bash-exit.jsonl` (PostToolUse and PostToolUseFailure on `^Bash$`): exit code, failed flag and a hash of the normalised command, never the command text, so repeated failures of the same gate can be counted. Record only; option `bash_exit_telemetry` (default on).
- **Post-PASS defect signal.** When a FIX or BLOCK verdict lands on a branch that earlier drew a PASS, one row goes to `review-outcomes.jsonl` (`post_pass_defect: true`, at most one per PASS); the decision register folds it into the PASS reviewer's spawn row at read time. An upper bound, not a verdict-quality judgement.
- **Type line required** (new option `type_line_required`: deny (default), warn, off). A ladder-rung spawn (`ac-*`, not the browser variants) with no `TYPE:`, `WEIGHT:` or `KIND:` line is denied (`deny`) or, with `warn`, allowed with a note folded into the role nudge; a weighted `WARRANT:` stands in, `CONSEQUENCE:` alone does not. A worker spawning a worker gets an extra sentence. README row, TELEMETRY guard name and recommend skill updated.
- **Ledger liveness fixes.** `TaskStop` by worker name (not only by id) now writes the stop row; a subagent blocked inside one long tool call stays counted as running for up to 90 min of an open call (the 15-min idle bound applies otherwise); liveness is judged from the last record time, not the file mtime.
- **Routine placement fixes.** The post-create check takes the task id from the result when the input also has a `taskId`; a top-level `effortLevel` pin in the folder settings is now reported consistently in the placement note.
- **Spawn-guard and struggle nits.** An empty `REASON:` line no longer silences the Haiku-leak note; the struggle-pattern ReDoS guard also skips one more nested-quantifier shape.
- **Reviewer floor on legacy ids.** The tier `minEffort` floor is skipped for reference models that take no effort (`claude-haiku-4-5`), so a legacy-pin writer no longer gets a `medium` reviewer.
- **Review fixes (docs and signals).** `routine_model_drift` ignores runs that predate the pin and handles `best` / `opusplan` and frontmatter forms; README alias count and `overdue_worker_warning` row, TELEMETRY table pipes, scout dispatch rows for the new signals, the routing-doc per-tier example and the model-tiers `updated` date corrected; `docs/ROUTING.md` and the recommend skill regenerated.
- **Granularity fixes (verdict and status).** The post-PASS defect branch key now follows the branch under review (the `BRANCH:` line, the token after "review", or the range head), ignoring file paths and base branches; STATUS template echoes no longer parse as a status; `TYPE: operate` workers get a `worker-one-wait-operate` variant that waits in one foreground `pr-wait` call instead of handing the wait to the lead.
- **Granularity fixes (bash telemetry and poll guard).** `bash-exit.jsonl` records `run_in_background` calls as background (exit null, `background: true`) instead of a finished exit 0, and the hook also accepts the PowerShell tool name; the worker one-wait detector reads sleep units (`2m`, `1h`), scans `bash -c` / `sh -c` / `-Command` / `ssh` quoted bodies, ignores `while read` batch loops with no sleep or status polling, and ignores heredoc bodies.
- **Takes effect** in a new session.

## 0.31.16 — 2026-10-12

Sonnet 5.5 and Haiku 5.5 in the tier data, alias-only routines, a drift signal for pinned model ids, routing review dates, and `date` and `signal` triggers for the decision register. Labels: M measured, E estimated.

- **Tier data.** `sonnet` resolves to Sonnet 5.5; `haiku` is Haiku 5.5 (takes effort, default medium, 1M context, no retirement before 2027-10-07). The Haiku 4.5 retirement state and every warning that pushed users off haiku are gone. The haiku rows, the ladder rung, the explore and verify trials and `ac-haiku` name medium effort (an empty effort floors to low, which Anthropic advises against for agent work, E). A haiku spawn with no effort in its definition now inherits the lead's effort with the "no effort stated" note, and its spawn telemetry reads `inherited` (was `none`).
- **Prices and windows.** Sonnet 5.5 cache read is $0.10 per MTok (was $0.20, M); Haiku 5.5 is priced ($0.10 in, $0.50 out, read $0.01; the step above 100K prompt tokens is not modelled); both are 1M windows with compaction at 967K. Plan units are unchanged: the plan baseline stays on the Sonnet 5 price vector (M, `models-5-5-data` test).
- **Aliases.** The setup skill, the calibration-scout skill and the daily routine name models by alias (`sonnet`, `opus`, `haiku`), not ids.
- **Pinned-model signal** (new option `pinned_model_check`, default on). The scout reports a full model id pinned where the alias would do, or one the tier data marks superseded, in the tier data, scheduled tasks, settings and agent definitions (user and known projects); dispatch `manual-check`, once per distinct pin. The daily routine also lists cloud routines through RemoteTrigger when it has it, and says so when it skips. New signal `model_tier_data_changed` when a tier's model id moves. Reverse: set `pinned_model_check` false, or list `pinned_model_id` / `model_tier_data_changed` in `scout_suppress`.
- **Routing review dates.** `/ac routing set` takes `--review-by YYYY-MM-DD` (trial review date; default stays 90 days; a past, unparseable or valueless date is refused and nothing is written) and `--settled` (a decided choice: state adopted, no review date; not with `--review-by`). The scout's `routing_trial_review_due` now also covers your own trial rows whose `reviewBy` has passed, and ignores settled and retired rows. Off-switch: do not pass the flags (the default 90 days is unchanged); `scout_suppress` drops the signal.
- **Decision register.** Two new trigger kinds. `signal` (`signalKinds`, optional `pattern`/`flags`) listens to the scout's own signals, so a model release between two CLI versions still reaches the decision. `date` (`{ "kind": "date", "due": "YYYY-MM-DD" }`) flags once when that UTC day begins, in the daily checkup and the scout, and not after the decision leaves `active`; `--check` rejects a missing or impossible `due`. A passed review date ranks after changelog and signal flags, before unexercised. Reverse: set `decision_register` false (stops both scans), or remove the triggers from the register.
- **Haiku effort floor.** New tier field `minEffort` (haiku: `medium`) in `config/model-tiers.json`: the plain grid never resolves a tier below it, applied after the kind delta. `--weight 1|2 --kind mechanical` now gives `haiku/medium` (was `haiku/low`, M); the two grid rows for weights 1 and 2 in `docs/ROUTING.md` and the "grid would otherwise resolve to" text on the explore, verify, mechanical-edit and subagent-worker trials change with it, and no other cell moves (differential test, 252 cases over the route matrix, M). Explicit trial and profile rows name their own effort and are not clamped. Reverse: delete `minEffort` from the haiku tier (state-dir override `{"tiers":{"haiku":{"minEffort":null}}}` also works).
- **Tests.** New: `models-5-5-data`, `pinned-model`, `detect-pinned-model`, `decision-register-signal`, `routing-profile-review-by`, `decision-register-date`, `decision-register-date-and-signal` (a register with both kinds passes `--check` and evaluates both). About 20 existing test files were restaged because haiku now takes an effort (retirement shapes are staged through an override or in memory); version test bumped.
- **Takes effect** in a new session. On a machine with a state override `model-tiers.json` that sets `tiers.haiku.retired`, remove that key or haiku keeps falling back to sonnet.

## 0.31.15 — 2026-10-12

Session catch-up, five advisory hooks, a struggle detector and shorter standing-rule texts. Each hook is advisory, fails open, starts no child process and has its own off-switch. Labels: M measured, E estimated.

- **Catch-up note** (new option `catchup_note`, default on). Rules, memory and operator directives added after a session started now reach it, resumed sessions included. A SessionStart snapshot (`state/session-delta/`, hashes only) and a UserPromptSubmit diff add one note of at most 2,000 characters, once per item: new session-start standing rules, new MEMORY.md index lines (project and user), new CLAUDE.md lines, and "always/never/from now on" sentences the operator typed in other sessions in the last 24 hours (prompts the harness marks as human-typed only (`origin.kind: human`; compaction summaries, sidechains and origin-less turns are skipped), labelled with the project, quoted as data and framed as advisory context; a message from another session, `<cross-session-message>` or `<teammate-message>`, is never read as a directive, in any transcript). A session with no snapshot uses its first transcript time as t0, and a standing rule counts as new only if its raw file entry has an `added` timestamp later than that (read from the file, because `compileRule` drops unknown keys); `scripts/rules.mjs add` now stamps `added`. The directive scan reads the last 256 KB of the 40 newest transcripts touched in the last 24 hours and, on a rescan (at most once a minute), transcripts unchanged since the last scan. Zero tokens until something changes. Reverse: set `catchup_note` false.
- **Publish check** (new option `publish_check`, default on). A PreToolUse note on `Artifact` (main thread; once per artifact id per 30 minutes) and on `AskUserQuestion` when the question asks for approval or sign-off on UI work (once per session): capture a narrow-width screenshot, try each input once, attach the screenshot or dev URL to a sign-off. Never blocks; no telemetry. Reverse: set `publish_check` false.
- **windowsHide check** (new option `window_check`, default on). A PreToolUse note on `Write` and `Edit` of `.js`, `.mjs`, `.cjs` and `.ts` files when the new text adds a `child_process` `spawn`, `exec`, `execFile` or `fork` call (or sync form) with no `windowsHide` in that call. Skips calls whose options are a variable or spread. Once per file per session; also in subagents. Never blocks. Reverse: set `window_check` false.
- **Chip check** (new option `chip_check`, default on). A PreToolUse note on the desktop `spawn_task` tool, main thread only, once per session: a lead that holds the context and is free should do the follow-up itself. Never blocks. Reverse: set `chip_check` false.
- **Live sessions, peer-message warning, overdue worker notice** (new options `live_sessions`, `related_repos`, `peer_message_warning`, `known_peers`, `overdue_worker_warning`, `overdue_worker_minutes`; new hook `hooks/advisory-b.mjs`, ledger `state/worker-ledger/`, 7-day prune). Three notes for a lead, none blocks: other live sessions in this repo and related repos at start and when the set changes; a warning when SendMessage targets another session while the lead's own subagents run (no note for a reply to a session that already sent this one a message (`cross-session-message`, `agent-message` or `teammate-message`), or for a name in `known_peers`, a JSON array; the note reads "Fine if it is meant for a peer or coordinator; to reach a worker, use its name"); and a notice once per background worker that has run past 22 minutes. The overdue check runs on a PostToolUse entry with no matcher. Reverse: set the options false (`overdue_worker_minutes` 0 turns the overdue notice off).
- **Struggle detector** (new option `struggle_detector`, default on). A UserPromptSubmit hook scores each operator prompt for corrections and repeats; when 2 of the last 6 prompts score 2 or more it tells the operator (below xhigh: raising effort to xhigh may help; at xhigh or unknown: a missing fact or rule, or a fresh session) and gives the lead one line. A message from another session is not an operator prompt: it is neither scored nor counted. Stored sentence stems are hashed; the log row goes through the shared writer (new `docs/TELEMETRY.md` section). Cooldown 6 prompts, at most 2 per session, zero tokens otherwise; stores scores and sentence stems only, never prompt text (`state/struggle/`, `telemetry/struggle.jsonl`). Extra patterns in `config/struggle-patterns.json` (example `config/struggle-patterns.example.json`). Reverse: set `struggle_detector` false.
- **Shorter standing-rule texts.** The built-in `lead-brevity`, `delegate-first`, `resume-doctrine`, `pr-wait-hint` and `lead-effort-check` texts are shorter with every instruction kept (`lead-effort-check` is one template, 1,108 to 957 characters, M); `resume-doctrine` now ends "continuing re-reads all context each call". The dropped-rules line names the dropped rules: `- (N more rule(s) dropped: over the <cap>-char limit: id1, id2, ...)`. The 3,000-character cap is unchanged. No option; reverse by reverting the commit.
- **Tests.** New: `session-delta` (16, including two rules.mjs add integration cases and the cross-session case), `advisory-a` (12), `advisory-b` (14), `struggle-detector` (30), `cross-session` (3); `rules-roundtrip`, `standing-rules`, `lead-effort-check`, `lead-effort-live`, `rollout-schedule` updated; version test bumped.
- **Takes effect** in a new session.

## 0.31.14 — 2026-10-12

Standing-rules writes keep fields the CLI does not own, background reviewer verdicts, and two review nits. Labels: M measured, E estimated.

- **Standing-rules CLI edits the file in place.** `scripts/rules.mjs` add, enable, disable and remove now read the file as authored and change only the named entry (new `editRulesFile`, `setRuleEnabled`, `appendUserRule`, `removeRuleEntry` in `hooks/lib/rules.mjs`); top-level keys and every other field of every entry (`activeFrom`, `after.then`, a top-level `then`, unknown keys) pass through, and the write is atomic. Before, the CLI rebuilt the file from compiled rules: on the operator's real file it dropped the `activeFrom` and top-level `then` of the `lead-effort-check` override and rewrote every entry (M, 0.31.13 CLI on a copy), and in the new round-trip test it lost a top-level key and an unknown entry key (M; the test fails on 0.31.13 source). Behaviour change: an existing file that is not valid JSON with a top-level `rules` array (or a bare array; a BOM-prefixed file is refused because the reader ignores it) now makes the write fail with an error that says so and names the file, instead of being replaced; an empty file counts as no rules and a write starts it afresh. A bare array is converted to `{version, rules}` on its first write. `add` also refuses an id the file already holds as a malformed entry. An entry written by `add` carries id, enabled, scope, when, then, gate, note and no `builtin`. `writeRules` is unchanged and no longer used by the CLI.
- **Background reviewer verdicts.** The review-verdict hook now also runs on SubagentStop (`hooks.json`, `--event stop`). At launch (PostToolUse) a background reviewer's agent id is remembered in `state/review-agents/<agent_id>.json` (7-day prune on write); at stop the verdict is read from `last_assistant_message`, falling back to the last assistant text in the agent transcript (512 KB tail), and appended to `review-verdicts.jsonl` with two new fields, `source` (`post-tool-use` or `subagent-stop`) and `agent_id` (docs/TELEMETRY.md). One row per spawn: both paths check for an existing row first; a stop with no mapping is ignored, a stop with no verdict leaves the mapping for a later stop. `spawn_telemetry` off skips both paths. Limits: reviewers launched before this version is installed are not recovered, and the SubagentStop path is unproven until the first real background review (no live payload with a reviewer message was captured; E).
- **Register reads verdicts once.** `readSpawnRows(file, {foldVerdicts})`: the denials read passes false, so `review-verdicts.jsonl` is parsed once per register evaluation (a test counts 1 read; M).
- **README.** `project_pins` row: a project's `.claude/agents` folder is repository content. The review-verdicts row describes the background path.
- **Tests.** New: `rules-roundtrip` (5), `review-verdict-background` (13), a read-once case in `decision-register`; version test bumped.
- **Takes effect** in a new session (the SubagentStop registration is read at session start). Reverse: revert the commit; no option.

## 0.31.13 — 2026-10-10

Task type aliases and a TYPE nudge, scout copy staleness, project pins, a live lead-effort check, lead-effort metrics for the decision register, reviewer-verdict telemetry and a scheduled-task placement note. Labels: M measured, E estimated.

- **Task type aliases and `type_line_nudge`** (new option `type_line_nudge`, default on). `taskTypeAliases` in `config/model-tiers.json` maps ten other spellings to a task type: `research`, `analysis`, `lookup` -> `explore`; `bugfix` -> `debug-root-cause`; `bounded-fix`, `bounded` -> `bounded-feature`; `mechanical`, `one-line`, `docs` -> `mechanical-edit`; `review` -> `code-review`. An alias only respells a type and takes that type's route; a shipped or local type of the same name wins, an alias to an unknown type is ignored, and a user override replaces the key whole. `recommend.mjs --type` and the spawn guard's `TYPE:` line both resolve them. A `TYPE:` that is neither a type nor an alias gets one non-blocking line naming the valid types. Telemetry: `declared_type` now holds the raw value as written and the new `declared_type_resolved` the canonical type (null when equal). Also in this part: `detect.mjs` no longer writes to stderr outside a repo, the routine's STEP 0 looks in the marketplace copy first, the routine's signal table has rows for the 11 kinds it lacked, and the open 0.31.12 review nits (eight register fixtures renamed; fetched changelog text carries no control characters or backticks into the surfaced line, and the README says to treat it as untrusted text; register writes survive a Windows reader holding the file).
- **Scout copy selection and `scout_copy_stale`.** The daily scout routine now picks the marketplace copy of the plugin before a checkout. A new advisory signal, `scout_copy_stale`, says the scout that RAN is older than the marketplace's copy, so the checks added since did not run. Directional (a checkout ahead of the marketplace stays silent), local only.
- **Project pins** (new option `project_pins`, default on). A project agent or user agent whose definition sets its own model and/or effort is the operator's tier choice: the spawn guard no longer denies, nags or rewrites such a spawn over task weight (no best-fit deny, no over/under/parity notes, no `WARRANT:` requirement, no autofill or rung swap). Role rules still apply, a pinned writer with no self-review protocol in its file gets it appended, and a `model` parameter that replaces the pinned model gets one non-blocking note. The premium cap is unchanged. The spawn audit counts pinned rows apart. Telemetry: `project_pinned`, `pin_scope`, `pin_fields`, `pin_model_overridden`; `self_review_injected` also covers a pinned writer. 47 fixed cases compared before and after: with the option off no decision, rewrite or telemetry differs (M).
- **Lead-effort live check** (new options `lead_effort_live_check`, default on, and `lead_effort_rollout_id`, default empty). The built-in `lead-effort-check` wording is now rollout-aware: xhigh until the rollout id named by `lead_effort_rollout_id` is reached in `rollout.json`, high from it; empty option means no switch and the target stays xhigh as before. At or above the target the lead says nothing and asks nothing; the text never raises to max and never suggests lowering. It also says get_session can show the effort the session STARTED with, so an operator's "already raised" is enough to continue. While the rule is enabled, the first Agent spawn of a main session compares the LIVE effort from the hook payload with the target: below, one non-blocking note to the lead; above, one informational message to the operator; equal, nothing; once per session, never a deny or rewrite. Telemetry: `lead_effort_live`, `lead_effort_target`. 96 combinations of caller, effort, time and payload compared with 0.31.12: 0 allow, deny or rewrite differences (M).
- **Leads-at-high register metrics.** Five decision-register metrics: `leadRebriefsPer100Spawns`, `reviewFixShareByLeadEffort`, `leadRoutingDeniesPer100Spawns`, `leadUnderProvisionedShare` (each with `params.levels`) and `mainUnitsPerLeadSpawn` (history only; the history keeps no effort per session). A metric trigger's optional `baseline.levels` names the efforts counted in the pre window. Five generic example triggers added to `config/decision-register.example.json`.
- **Review-verdict telemetry.** A new PostToolUse hook on `Agent` (`hooks/review-verdict.mjs`) records the `VERDICT:` line of a reviewer's result to `telemetry/review-verdicts.jsonl` (docs/TELEMETRY.md); the register reader folds each row into the matching spawn row as `review_verdict`. Limit: verdicts are captured for FOREGROUND reviewers only, because a background spawn's PostToolUse carries the launch acknowledgement, not the result. `reviewFixShareByLeadEffort` stays silent until verdicts accumulate. Local only: state sync does not upload the file.
- **Routine placement note** (new option `routine_placement_note`, default on). A PreToolUse note on the desktop scheduled-task create tool, and on the update tool when it sets a `prompt`: the folder's effort pin, the effort a new task starts at, and the placement rule (`/ac recommend` for parent and worker, create from the folder pinned to the parent's level). Optional folder map `config/routine-pins.json` (example `config/routine-pins.example.json`). Never blocks; writes no telemetry.
- **Tests.** New files: `task-type-aliases`, `detect-scout-copy-stale`, `detect-no-stderr-outside-repo`, `decision-register-nits`, `spawn-guard-project-pins`, `lead-effort-live`, `decision-register-lead-metrics`, `review-verdict`, `routine-placement`; changed: `lead-effort-check` (length cap raised for the added clause).
- **Takes effect** in a new session. Reverse: set the new options false (`type_line_nudge`, `project_pins`, `lead_effort_live_check`, `routine_placement_note`) or leave `lead_effort_rollout_id` empty; revert the commit to remove the code.

## 0.31.12 — 2026-10-10

The decision register, a tighter release-watch filter, the critical-change reviewer text, and a usage-lockout marker on the checkup line. Labels: M measured, E estimated.

- **Decision register** (new option `decision_register`, default on; README "Decision register"). A file you write, `config/decision-register.json` under the agent-companion state root, holds standing decisions, the premises each rests on (labelled M or E) and triggers that say "look at this decision again". Three trigger kinds: `changelog` (a regex tested against EVERY item of each release newer than `sinceVersion`, on the existing daily fetch, so no extra network; a hit flags at once), `metric` (a daily-checkup metric past a threshold for `minDays` consecutive qualifying days, with staged-change baselines frozen at a scheduled switch), and `exercise` (a scheduled change that was never exercised, or exercised wrongly, read from `spawns.jsonl`). Eight catalog metrics: `unitsPerSpawn`, `mainUnitsPerDay`, `shareOver150kPct`, `compactionsPer100Spawns`, `ceilingNudgesPerDay`, `leadEffortShare`, `reviewsPerWriter`, `haikuSpawns`. Zero model calls. New: `scripts/lib/decision-register.mjs`, `scripts/decision-register.mjs` (`--check`, `--evaluate [--now ISO] [--changelog <file>]`, `--detail`, `--path`), `config/decision-register.example.json`. No register, no work.
  - **Wiring.** `scripts/daily-checkup.mjs` calls `runRegister` after `runCheckup`, inside its lock. `runReleaseWatch` takes an optional `onParsed`, called once with the full parsed changelog on a parsed fetch and on the local-cache fallback, never on a network failure with nothing to parse; the scout passes it to the register's changelog scan. The scout adds `decision_register_invalid` and `decision_review_due` signals.
  - **SessionStart.** A new piece 5 in `hooks/scout-surface.mjs`: ONE line per flag, once, at the next main-session start, severity order wrong, metric, changelog, unexercised; at most 300 characters with the details path last. A changelog flag quotes the clause around the match, not the item's first characters. A flag older than 72 hours is not shown, a subagent session gets nothing, `decision_register` false or `decision_review_due` in `scout_suppress` silences it, and the flag is marked shown last. The full text is in `state/decision-register-details.md`.
  - **State.** `state/decision-register-state.json` (streaks, frozen baselines, hits, flags, a seen-set so one episode flags once). Fail open throughout: a corrupt state, history or spawns row is skipped. The checkup, the scout and the SessionStart hook share the file without a lock, so each write re-reads the file and keeps what another writer added meanwhile (flags, hits, seen and surfaced keys).
- **release-watch topics tightened.** The old list matched on bare `agents`, `plugins`, `hooks`, `cache`, `desktop` and `Monitor`, which caught the `claude agents` view, plugin folder caches and chart labels. The new `TOPICS` are narrow patterns for subagents, hooks, cache, compaction, effort, models, transcripts, SendMessage, worktree, workflow and plugins; `desktop` and `Monitor` are dropped, `models` and `transcripts` added, and a `MODS_NOISE` test stops an item about the mods runtime or plugin UI matching on the word hook, plugin or agent alone. Over the last 12 releases (2.1.285 to 2.1.296, 1,010 items, one ranged fetch of the live changelog head on 2026-10-10): items matched 330 to 134 (M), the worst single release 55 to 21 (M). Of the 134, 120 were also matched before and 14 are new (model and transcript items); 2 of the 14 are noise (E).
- **Critical-change reviewer text.** The self-review text appended to a sonnet writer's brief now names the rung the recommender gives for a critical review. (A) A brief with no `CONSEQUENCE:` line takes `critical` when its `TYPE:` is a critical task type, for this text only. (B) `reviewerRungFor` returns any rung the recommender names, including another model (a critical review of a sonnet writer is `ac-opus-xhigh`). (C) The pointer then reads `--writer <pair> --consequence critical`. Only the appended text changes: 25 combinations of rung and brief gave identical spawn-guard exit status, decision, reason, rewrite and context before and after (M); the generated `agents/*.md` blocks are unchanged.
- **Usage-lockout marker on the checkup line.** The daily checkup counts the synthetic "hit your ... limit" messages once each per day into `limit: { hits, firstAt }` on the day record. The checkup line says `usage limit hit that day (first at <time>)`, and the register treats such a day as a gap for the per-day totals. Stored history records are not rewritten; the field is additive (docs/TELEMETRY.md).
- **Tests.** New `tests/decision-register.test.mjs` (schema, changelog, metrics, seen-set, baselines, exercise, detail file, fail open, privacy, CLI) and `tests/decision-register-integration.test.mjs` (the hook process, the integration with the checkup and release-watch). Changed: `release-watch`, `reviewer-effort-floor`, `daily-checkup`, plugin option and version tests.
- **Takes effect** in a new session. Reverse: set `decision_register` false, or delete the register file (nothing runs without it); revert the commit to remove the code.

## 0.31.11 — 2026-10-10

Lean listings for ladder workers: no skill listing at worker start, shorter agent descriptions. Operator approved removing skill listings and unused tool names from WORKERS only; the main session keeps everything. Evidence: the 10-02 week measured the harness listings injected at worker start and after each compaction at skill listing 4.16%, deferred-tool names 2.92%, agent listing 1.49% of the weekly limit, most of it in subagents (`tasks/usage-why-2026-10-06/hook-messages-detail.md`; this change's measurements in `ac-worker-lean-listings-detail.md`).

- **`Skill` denied on every ladder rung** (config `ladderTools.keepOn.Skill`, generated into each `disallowedTools` line; `tools-drift` checks it). A deny drops the tool's schema and the skill listing. The browser variants `ac-browser` and `ac-browser-opus` keep it: the browser skills are read before the first browser step. 33 of 1,359 ladder runs in 14 days called a skill; 15 of them `team-orchestration`, from the global rule that says to load it before spawning, which a self-reviewing writer follows to spawn its reviewer.
- **Five unused built-in tools dropped everywhere:** `ListSkills`, `SearchSkills` (no use without Skill), `ListPlugins`, `SearchPlugins`, `SuggestPluginInstall` (plugin discovery ran in 2 of 1,359 ladder runs; `SearchPlugins` carries a loaded schema in every worker). The browser variants drop them too.
- **Spawn guard knows a skill is gone.** A brief that says "invoke/load <name> skill" or names the Skill tool is no longer rewritten from general-purpose to a rung (`briefNeedsDroppedTools(...).skill`), and a ladder spawn whose brief asks for one gets a one-line note to name the `SKILL.md` path instead.
- **Non-skill paths.** The self-review block (generated into the three opus rungs, appended to a brief for the others) now says "you have no Skill tool: this text is the whole spawn recipe, so do not look for the team-orchestration skill". The spawn guard's messages that a worker can read named `node scripts/recommend.mjs` relative to the plugin (it does not resolve from a project directory) and "the setup skill"; they now carry the absolute path of `recommend.mjs` and of `skills/setup/SKILL.md`. Lead side (outside the repo): `references/briefing.md` of the team-orchestration skill says a brief that needs a skill names that skill's `SKILL.md` path for the worker to Read.
- **Descriptions about a third shorter** (1,766 to 1,216 bytes across the twelve `agents/ac-*.md`, 31%). A rung that is no task type's base default now carries only `Rung N/10: <role>.`; one that is says `Base default for: <types>; profile may differ.`; the haiku notice keeps `RETIRING (no sooner than <date>)` and `Falls back to <rung>.`; a browser variant ends `Not a rung; browser tools.` Roles shortened in `config/model-tiers.json`. The rung number, the role and the base-default types, which the recommender and the leads route by, are kept.
- **No other tool family dropped; the gap is reported, not worked around.** Over the last 14 days ladder workers called these MCP families: the browser servers, `ccd_session`, `ccd_session_mgmt`, `terminal`, `mcp-registry` (already denied since 0.31.0), `scheduled-tasks`, the agent-bus server, the cloudflare docs and api servers, and two connectors that Claude Code names by a per-account id (a second route to the agent-bus server, and a file-storage connector). Every family with a stable name that a worker used is kept. The families nobody used (about 49 tool names: a docs connector 8, a calendar connector 9, a mail connector 30, a second visualize server 2) are named by a per-account id too, and a shipped file cannot carry an id; an allowlist (`tools:`) would drop the two used id-named connectors with them. So nothing more is dropped from a shipped file. Dropping those 49 names needs a user-level layer the plugin does not have (the frontmatter is static plugin text); `leak-check` stays clean and `lean-listings.test.mjs` pins that no shipped file carries a UUID.
- **Tests.** New `tests/lean-listings.test.mjs`: every rung denies Skill, the browser variants keep it, keepOn names exactly the browser variants, no UUID in any shipped file or tools line, descriptions total at most 1,250 bytes with rung number and role kept, the self-review sentence, and no bare relative recommender path in the spawn guard. `agent-description-drift` and `gate-messages` tests updated for the shorter descriptions.
- **Reverse:** revert the commit and run `node scripts/routing-table.mjs --sync-agent-descriptions` in a clean state (`AGENT_COMPANION_STATE_DIR` set to an empty directory: a machine's own `model-tiers.json` override, such as `tiers.haiku.retired`, otherwise leaks into the generated descriptions).
- **Takes effect** in a new session: Claude Code loads agent definitions at session start.

## 0.31.10 — 2026-10-10

- **`reviewerEffortFloor`** (`config/model-tiers.json`, empty as shipped; read from the per-user `model-tiers.json`): `{"sonnet": {"effort": "xhigh"}}`. The mirror of `reviewerEffortCap`: a NON-critical review on that model runs at LEAST at that effort even when its writer ran lower (a floor only raises). Same optional `activeFrom` and `exceptWriterTypes`; applied after the cap; a critical review is still sized by F1. Operator decision 2026-10-09 (5a): sonnet code reviews stay at xhigh, which the 2026-10-10 move of bounded-feature writers to sonnet/medium would otherwise have dropped to medium, because a reviewer follows its writer's effort. With the floor, `recommend.mjs --type code-review --writer sonnet/<any effort>` names `agent-companion:ac-sonnet-xhigh`. Nothing changes at install (the key is empty).
- **The reviewer rung in the appended protocol agrees.** The self-review text the spawn guard appends to a writer's brief (a ladder rung that does not carry the block, which is every sonnet rung) now names the rung the recommender gives for a review of that pair, when it is on the same model with another effort (`reviewerRungFor` in `hooks/lib/self-review.mjs`); the `WRITER:` line stays the writer's own pair. A critical change, another model or an unrouted pair keeps the writer's own rung, as before. A writer whose effort is not stated (`WRITER: sonnet`) counts as below the floor, so its review is floored too. The rung text generated into `agents/ac-*.md` is unchanged (it never reads a machine's config or the date).
- **Messages.** The guard's parity note names a cap or floor that moved the reviewer's effort ("floor F3: effort medium -> xhigh (reviewerEffortFloor: a sonnet review runs at least at xhigh, an exception to effort parity)"); `recommend.mjs` says "above" or "below" the writer's effort and which setting did it.
- **Tests.** New `tests/reviewer-effort-floor.test.mjs`: shipped empty, every sonnet writer effort, opus untouched, critical and elevated, floor with the opus cap before and after the cap date, `activeFrom`/`exceptWriterTypes`/unusable shapes, the recommender CLI, `reviewerRungFor`, and the appended text through the spawn guard.
- Reverse: remove `reviewerEffortFloor` from the user `model-tiers.json`; revert the commit to remove the support.

## 0.31.8 — 2026-10-10

- **`rules test` judges a scheduled rule by its state now.** It listed a rule written as `enabled:false` + `activeFrom` + `after:{enabled:true}` as "disabled" even after its date, while `rules list` and the hooks (which inject it) were right. It now uses the same effective state; pinned by `rollout-schedule-edges.test.mjs`.

## 0.31.9 — 2026-10-10

Scout: a zero-token daily checkup of plan usage, in place of the week-long trial evaluations. **No routing, effort, model, guard or review-protocol change; no subagent-start token added (subagents get nothing).** The operator dropped the week-long trials: staged changes now switch on one per day at 08:00Z (`rollout.json`) and stay on, so each morning needs a cheap read of what the day cost and which change had just switched on. Cheap was the rule: no model call, no network, no window.

- **The checkup** (`scripts/daily-checkup.mjs`, `scripts/lib/daily-checkup.mjs`; option `daily_checkup`, default on). Once per closed day (08:00Z to 08:00Z, named by its start date) it appends one JSON line to `state/daily-checkup-history.jsonl`: percent of the weekly limit for the day (main and subagent units), the week so far and the pace at reset, spawns by `TYPE:` line, `ROLE:` line and rung with units per spawn, subagent compactions per 100 spawns, the share of subagent units above 150K context, context-ceiling nudges (`telemetry/context-ceiling.jsonl`, a missing log is 0), and which `rollout.json` changes were active and which switched on that day (a missing file records none). Fields: `docs/TELEMETRY.md`.
- **Plan units.** The usage study's model (`week1009-scan`): every request at the Sonnet price vector times the model's plan weight, reusing `pricing.mjs` (`planPriceSpecFor`, Opus 1.5 from `planUsageMultipliers`) and the transcript reader (`discoverTranscripts`, `usageOf`, `contextTokensOf`, `isCompactBoundary`); Haiku 0.5 and Fable 5 are the study's constants, an unplaced model counts as Opus. Options `weekly_limit_units` (default 2677, so 1% = 26.8) and `daily_pace_target_pct` (default 14). Weeks reset Friday 16:00Z. Checked against the study's own scan on the live corpus: the same totals to the second decimal (main 30.54, subagent 161.31 units for 2026-10-09T16:00Z to 2026-10-10T04:08Z).
- **Background and incremental.** The scout (step 1f of `scripts/detect.mjs`) and the main-session SessionStart hook both call `launchCheckup()`: a detached child with `windowsHide: true`, stdio ignored, started only when the latest closed day has no finished run (one attempt per 3 hours, one run at a time), so SessionStart never waits and no window opens. `state/daily-checkup.json` keeps a byte offset per transcript; a run reads only whole lines after it. The first run looks back at most 8 days. A request is counted once however many lines or forked copies carry it (`state/daily-checkup-seen.bin`); a file written in the last 2 minutes holds its still-streaming last request for the next run. A damaged state file means a first run, a damaged seen file means a possible double count, never a throw.
- **One SessionStart line.** `hooks/scout-surface.mjs`: for a MAIN session, once per day, ONE line with the latest day's share of the weekly limit against the target, the week so far with the pace at reset, any change switched on that day, and the history path. Subagents, a missing or damaged history and a line more than 3 days old are silent.
- **Tests.** New `tests/daily-checkup.test.mjs` (28 tests): unit maths, the 08:00Z day and Friday 16:00Z week boundaries, the options, the incremental cursor (only the appended bytes are read, no line twice, a half-written last line waits), the 8-day look-back, once-per-request counting, the hold-back, spawn classes, compactions and the 150K share, rollout tagging (absent, corrupt, BOM, zoneless), the nudge count, missing or corrupt input, the detached launch (arguments, throttle, option and environment off), and the SessionStart line (once per day, subagent silence, corrupt history). `tests/isolate.mjs` forbids the launch for every other test.
- Reverse: set `daily_checkup` to false; revert the commit to remove it. The history and state files are safe to delete.

## 0.31.7 — 2026-10-10

Scheduled config (`activeFrom`), the machinery behind four operator-adopted routing changes that switch on one per day, plus three noisy `PreToolUse:Agent` messages removed. **Nothing changes at install: every new key is empty or unset as shipped. The shipped behaviour changes are message text and one inert wording change in the self-review block (below).**

- **`activeFrom` / `after`.** A routing-profile row, a standing rule, or a `reviewerEffortCap` entry may carry `activeFrom`: a UTC timestamp (`Z`, an offset, or no zone, read as UTC) or a change id looked up in `<stateRoot>/rollout.json` (`{"<change-id>": "<ISO UTC>"}`, one shared schedule, the same file and the same reading as the context-ceiling hook). Nothing flips it; the clock is read each time the config is read (`rolloutActive()` in `hooks/lib/context.mjs`, cached by mtime; `AGENT_COMPANION_FAKE_NOW` moves it). Unresolvable (id not named, file missing or unreadable, not a date, an impossible date like 2026-02-31) means NOT yet active, so a typo leaves today's behaviour; a rule whose `activeFrom` is present but unusable (a number, `""`) is held off. With `after`, the config is the current behaviour until the moment and the overlay is laid over it after (rules: `enabled`, `then`, `when`, `gate`; profile rows: any row field, but an overlay that would make the row unusable is not applied and the stored row stays); without `after` a rule is off, and a profile row absent, until the moment. **Write a scheduled change as current behaviour plus `after`** (a new rule as `enabled: false` with `after: {enabled: true}`): a copy of the plugin that predates this release ignores both keys and, with the no-`after` form, would switch on at once; an older `rules` CLI also drops both keys when it rewrites the file. `rules list` shows each rule's state right now.
- **`reviewerEffortCap`** (`config/model-tiers.json`, empty as shipped; read from the per-user `model-tiers.json`): `{"opus": {"effort": "high", "activeFrom": "<id>", "exceptWriterTypes": ["novel-design", "critical-change"]}}`. An exception to "a reviewer's effort may exceed its writer's, never drop": a NON-critical review on that model runs at most at that effort. Critical reviews keep the F1 floor, a cap never raises a lower writer's effort or goes below an elevated change's effort floor, and named writer types keep full parity **where the writer's TYPE is known** (a subagent writer's own review, or `--writer-type`); a LEAD-spawned review of a critical-change writer carries no type, so declare `CONSEQUENCE: critical` there. The cap sizes what the guard and the recommender call the right reviewer; it does not by itself change the reviewer a self-reviewing writer spawns (the rung text spawns its own rung), so the spend moves only once a standing rule tells the writer which rung to spawn. Wired through `resolveRoute`/`parityFloors` (new `writerType`), the spawn guard (passes the caller's declared TYPE), `recommend.mjs`/`evaluate.mjs` (`--writer-type`; the non-parity recommendation shows the capped reviewer).
- **Self-review step 4** now allows ONE exception to "never re-review": a standing rule appended to the brief that asks for a narrow re-check of blocking findings (one fresh, capped re-check of those blockers only). With no such rule the protocol is unchanged (the new sentence is inert). The three `ac-opus-*` rung bodies and every appended protocol carry the new wording.
- **Three messages gone, no decision changed.** (1) The lead-facing "agent-companion (self-review): ... does not carry the protocol in its definition, so it was appended to the brief" note; the append itself is unchanged. (2) An empty "PreToolUse:Agent says:": `allowWith` now trims its text and prints nothing when it has no message, no `updatedInput` and no `additionalContext`. (3) The "this spawn names X AND passes isolation ... ordinary subagent" notice, which is wrong on desktop; `gate2_fired` stays in the spawn row (option `isolation_demotion_notice` is now telemetry only).
- **Tests.** `rollout-schedule-edges.test.mjs` (unusable `activeFrom`, the new-rule form, a row without `after`, an overlay that would break the row, the elevated floor, the fake clock, and that the ceiling hook and the config agree on every `rollout.json` shape), `rollout-schedule.test.mjs` (helpers, profile overlay, cap before/after/critical/excepted/medium writer, rules before/after and round trip, SessionStart hook before/after, recommender), `spawn-quiet-messages.test.mjs` (silent spawn, no isolation notice, no self-review note and the append kept, a block-mode deny unchanged); `spawn-shape-gates` gate2 and `self-review` tests updated.
- Reverse: revert the commit; delete the `activeFrom`/`after` keys from the user config (older code ignores them anyway).

## 0.31.6 — 2026-10-10

Subagent context ceiling: at 150K tokens of context a subagent is nudged to write a checkpoint file and return. Operator approved ("adopt now", 2026-10-10); evidence `tasks/usage-why-2026-10-06/ceiling-detail.md` (C = 150K the best ceiling found; modelled saving about 4.2% of the weekly limit at the 10-02 volume, range 1.2-7.1%, the sign depending on what compaction costs). **Rollout-gated: shipped and installed, but it does nothing until 2026-10-14T08:00Z** (`rollout.json`, change id `context-ceiling`).

- **The nudge.** `hooks/subagent-context.mjs` (PreToolUse, inside the subagent) reuses the context reading it already makes (the tail of the subagent's own transcript, no second read). First time the context is at or past `subagent_ceiling_tokens` (default 150000): one `additionalContext` nudge to stop new work, write a checkpoint file (goal, done, remaining steps, key paths, open findings) and return with the path and a proposed split of the rest. Again once, and only once, if it keeps growing past `subagent_ceiling_repeat_tokens` (175000). First seen past 175K: one nudge. Main sessions are untouched (no `agent_id`). Never blocks, denies or rewrites a call; a missing or corrupt transcript is silent. New `hooks/lib/context-ceiling.mjs`.
- **Backstop kept.** The at-compaction wrap-up and the `subagent_context_notice_tokens` size notice are unchanged; if both apply, the two texts go out in one message.
- **Gate.** `<state root>/rollout.json` is `{change-id: activeFrom UTC}`; the nudge is off until `context-ceiling` has passed. A missing file, missing id or unparseable timestamp is off. `AGENT_COMPANION_FAKE_NOW` moves the clock for tests. The quiet period burns no once-claim. A UTF-8 BOM in the file (PowerShell 5.1 writes one) is stripped, and a timestamp with no zone designator is read as UTC. A compaction with no request after it yet is not read as a big context.
- **Log.** `telemetry/context-ceiling.jsonl`: UTC time, agent type, `agent_id`, context tokens, tier (`docs/TELEMETRY.md`), for the scout's daily count. Scout files untouched.
- **Options.** `subagent_ceiling_tokens` (0 = off), `subagent_ceiling_repeat_tokens`.
- **Lead side (outside the repo).** team-orchestration `references/harness-and-spawning.md`: on a checkpoint return, continue with a FRESH worker that reads the checkpoint file; never resume the old one.
- **Tests.** New `tests/context-ceiling.test.mjs`: below 150K, the crossing, no repeat to 175K, second nudge past 175K, first seen late, main session, missing/corrupt transcript, never a deny, gate closed/open and its failure shapes, options, combination with the existing notice.
- Reverse: set `subagent_ceiling_tokens` to 0, or remove `context-ceiling` from `rollout.json`; revert the commit to remove it.

## 0.31.5 — 2026-10-09

Scout: Claude Code release watch, and a list of scout signals to suppress. **No routing, effort, model, guard or review-protocol change; no subagent-start token added (subagents get nothing new).** Source: a machine ran 13 releases behind (2.1.283 against 2.1.296) with nobody seeing the new features (Agent `effort` per spawn, a subagent `autoCompactWindow`, resume-cache fixes), because the scout only compared the installed version with its previous run; and `model_benchmark_suggested` repeated 163 times on a machine where the operator rule is no benchmark runs.

- **Release watch** (`scripts/lib/release-watch.mjs`, step 1e of `scripts/detect.mjs`; option `release_watch`, default on). One ranged GET of the head of the public changelog, at most once per 24 hours (success or failure; `state/release-watch.json`), a 3 s budget, no child process (so no console window), silent and non-fatal when offline; the changelog Claude Code caches (`<config dir>/cache/changelog.md`) backs up a failed fetch. For releases newer than the installed version it keeps the items matching agents/subagents, hooks, cache, compaction, effort, SendMessage, worktree, workflow, Monitor, desktop or plugins in `state/cli-release-details.md`, and raises `cli_release_available` with the unseen-release and item counts.
- **One SessionStart line.** `hooks/scout-surface.mjs` adds a line for the MAIN session only (versions, matching item count, details path) when an unseen newer release exists, then marks those releases seen, so each release is surfaced once. Subagents get nothing. The generic scout block no longer lists `cli_release_available` (the line is its home).
- **`scout_suppress`** (comma-separated kinds) and **`scout_suppress_reason`** (free text). A suppressed kind is dropped where the scout makes a signal, so it is neither emitted nor counted; the SessionStart block also filters it from an older `scout-latest.json`. Same option layering as every other option (environment, `settings.local.json`, `settings.json`). `release_watch` false, or `cli_release_available` suppressed, means no request.
- **Tests.** New `tests/release-watch.test.mjs` (26 tests): topic extraction, the 24 h throttle, offline / HTTP error / timeout (also through the scout path) / oversized body / a 200 that is not a changelog, the local-cache fallback (which only ever adds releases), the details file, the seen-set across two releases (and a seen-mark made during the request), main vs subagent surfacing, a caught-up machine, suppression by environment and by `settings.json`. `tests/isolate.mjs` forbids the request for every other test.
- Reverse: set `release_watch` to false; revert the commit to remove it.

## 0.31.4 — 2026-10-09

Cache-TTL check output only: every delta now says which way it points, and the "already writing 1h" line says what the report cannot tell. **Audit output only: no routing, effort, model, guard, cost-model or threshold change, so the 0.31.2 test week is the same era.** Source: the 2026-10-09 cache-ttl run, whose verdict read `don't set subagentPromptCacheTtl globally (delta -0.85%)` while 1h was the cheaper policy.

- **No sign was inverted.** `deltaPct` is `(cost with 1h - cost today) / cost today`, negative when 1h is cheaper, and every branch of `computeVerdict` and `rungVerdict` already applied it that way. The defect was presentation: a bare `-0.85%` beside "don't set" read as "costs more", when the decision was "don't" because -0.85% sits inside the existing -1% bar for a global change. The threshold (`SET_GLOBALLY_DELTA_PCT` -1, `DONT_SET_DELTA_PCT` +1) and the cost model are unchanged.
- **One delta format.** New `fmtDelta()` in `scripts/lib/cache-ttl.mjs` prints `-0.85% (saves with 1h)`, `+1.93% (COSTS more with 1h)`, or `0.00% (no change)`. It is used by the global verdict, the per-model, per-agent, break-even, policy and per-rung lines of `cache-ttl.mjs`, and the `audit.mjs --only cache-ttl` totals line.
- **The verdict says why.** The "don't set globally" line now states the reason in the same words: `1h is cheaper overall, but by less than the 1.00% needed for a global change`, `1h is not cheaper overall`, `1h is cheaper overall, but <tier> (>=5% of spend) costs more with 1h`, or `1h costs more overall; only the opus/fable-only policy saves (...)`.
- **"Already writing 1h".** The transcripts show 1h writes in the window, not whether a setting still in effect produces them. The line (`cache-ttl.mjs` and the audit finding) now says it cannot tell past writes from a current setting and points at settings and agent definitions. No new detection.
- **Tests.** `tests/cache-ttl.test.mjs`: `fmtDelta`; the global verdict with 1h cheaper and 1h dearer inside the bar, clearly cheaper, clearly dearer, and vetoed by a big tier; a per-tier line from the CLI with a tier where 1h is cheaper and one where it is dearer; the already-writing note.
- Reverse: revert the commit.

## 0.31.3 — 2026-10-09

`ROLE:` brief line: spawns are tagged with the role of their main deliverable so the usage study's per-role figures are exact. **Tagging only: no routing, effort, model, review-protocol or guard-decision change, so the test week that started with 0.31.2 (2026-10-09 16:00Z) is the same era for the day-3 and day-6 measurement runs.** Operator approved ("adopt now", 2026-10-09). Source: step 2 of the usage study (`step2-roles-detail.md`, section 8): the role classifier reaches only about 78% on held-out spawns, so role shares are not decision-grade; a stated role is exact.

- **The line.** `ROLE: <reviewer|fixer|lander|writer|docs|lookup|operate|other>`, next to `TYPE:`, naming what the spawn's main deliverable is. `ROLE` joins the directive labels in `hooks/lib/brief-directives.mjs` (same rules as the others: first line-anchored occurrence wins; fenced, quoted, indented and commented lines never declare). `BRIEF_ROLES` is exported there. `ROLE-OF:` is a different, unread line.
- **Spawn guard.** Records the first valid `ROLE:` value as `declared_role` in the spawn telemetry row (null when missing or not one of the eight words; `docs/TELEMETRY.md`). When it is missing or invalid the guard adds one short line of context to the spawn (`additionalContext`, headed "Not blocking"). It never denies, rewrites or reroutes on the role, and no other note, decision or `updatedInput` changes. New option `role_line_nudge` (default `true`) silences the nudge; the role is still recorded.
- **Reviewers carry it.** The self-review protocol (`hooks/lib/self-review.mjs`, generated into `ac-opus-medium`, `ac-opus-high` and `ac-opus-xhigh`, and appended by the guard to every other rung) now has the writer open its reviewer's brief with three lines: `TYPE: code-review`, `WRITER: <pair>`, `ROLE: reviewer`. The recommend skill's reviewer example shows it too.
- **Recommender.** `scripts/recommend.mjs` prints a `brief lines:` line (`TYPE: x + ROLE: y`) and `role` in `--json`: `reviewer` for `code-review`, `lookup` for `explore` and `verify`, `operate` for `operate`, `writer` for the rest. A suggestion; the spawner changes it for a fix, a landing or docs.
- **Doctrine (outside the repo).** team-orchestration core section 6 and `references/briefing.md` gain the line in the brief checklist and the reviewer brief.
- **Tests.** New `tests/role-line.test.mjs` (parsing, recorded role, nudge present/absent, invalid value, option off, deny paths unchanged, reviewer lines in the protocol and the three rung bodies, recommend roles).
- Reverse: set `role_line_nudge` to `false` for silence; revert the commit to remove the label, the protocol line and the recommender line.

## 0.31.2 — 2026-10-06

Lean worker shape: every writer type self-reviews and lands its own work. Source: DECISIONS.md "lean worker shape; main session stays unblocked" (operator, 2026-10-06).

- **Self-review for every writer type.** `selfReview.types` in `config/model-tiers.json` was `novel-design` and `critical-change`; it is now `bounded-feature`, `integration`, `debug-root-cause`, `large-refactor`, `novel-design`, `critical-change` and `long-autonomous-run`. Every change gets one separate reviewer at the writer's tier, spawned by the writer, with one fix round. `mechanical-edit` and `subagent-worker` stay out on purpose: they are the edit workers a writer spawns for a 15+ call job, and the parent writer's one review covers them (listing them would give a change two reviews). Read-only types and parity types stay out. `REVIEW: lead` remains the only opt-out.
- **The writer lands.** The generated protocol (`hooks/lib/self-review.mjs`) gained a step: after the fix round the writer merges and verifies the deploy where the repo deploys on merge, keeps every release gate the repo requires (user sign-off, production deploy approvals, its CLAUDE.md), stops before the merge while a blocker is disputed or left unfixed (the lead settles it first), pushes its branch and says so when neither the brief nor the repo says how to land, and returns the merge sha. The "otherwise skip" clause now reads "read-only work, or the lead opted out and reviews it". The lead settles disputed findings and spot-checks the review file. The protocol block is now generated into `ac-opus-medium` and `ac-opus-high` as well as `ac-opus-xhigh` (the default rungs for the newly listed types); any other rung gets it appended to the brief by the spawn guard, as before.
- **Guards.** `review_recursion_guard` is unchanged in behaviour (a reviewer still cannot spawn a reviewer; a writer's review of its own work is allowed). Its description now says so explicitly and its deny text drops the "re-tasked as a fixer" example. `selfReviewSpawn` follows the new list with no code change. The delegation guard is unchanged.
- **Recommender and docs.** `recommend.mjs` says the writer lands its own work. `ROUTING.md` (generated), `ROUTING-RATIONALE.md`, `README.md` and the recommend skill describe the new shape; the `mechanical-edit` and `subagent-worker` task summaries say to spawn them only for a mechanical job of about 15+ calls or parallel work.
- **Tests.** `tests/self-review.test.mjs` updated for the new list and rung set, plus new cases: a `bounded-feature` writer's review is classified `self_review`, a reviewer is still denied, `mechanical-edit` is not self-reviewing.
- Reverse: empty `selfReview.types` (or restore the two-type list) and run `node scripts/routing-table.mjs --sync-agent-descriptions`.

## 0.31.1 — 2026-10-06

Resume doctrine refined with a measurement, a teammates watch, and stale cost facts corrected. A first version of this release made reuse the default; the same-day measurement refuted it and it was reverted before release.

- Standing rule `resume-doctrine` (id kept): was "resume only while a worker's cache is warm; after its TTL, spawn fresh from a file handoff". Now: continue a worker only while its cache is warm (under 5 minutes) and the follow-on is short (about 10 calls or fewer); otherwise spawn fresh with a short handoff, because continuing re-reads all context each call. Measured since 2026-09-01: a continued worker costs 0.11 (warm) to 0.16 (cold over 1 h) plan units per call against 0.06-0.07 for a fresh follow-on; a cold resume's first call costs about 8x a fresh spawn's; re-discovery is only 1-4% of a follow-on's cost; continuing every follow-on of the week would have cost 6.8% (warm) to 12.6% (cold) of the weekly limit more; only warm follow-ons of about 10 calls or fewer win.
- Resume guard (`hooks/resume-guard.mjs`) unchanged: it still warns on a resume past the cache window and still reads `resume_guard` and `resume_guard_min_tokens` (default 50000).
- Teammates watch (calibration scout). New `scripts/lib/teammates-watch.mjs`, section 1d of `scripts/detect.mjs` and `scripts/teammates-probe.mjs`. When the installed Claude Code version changes the scout suggests the probe once (`teammates_probe_suggested`); it raises `teammates_available` when a team config created after the change lists a teammate besides the lead, watching 21 days. The binary's team strings (TeamCreate, TeamDelete, teammate_spawned, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS) are recorded as a change hint only, because they are present in 2.1.286 while teammates do not work. Recorded in its docs: teammates were not in use in the whole-week weeks (August to early September), TeamCreate ran only 2026-05-13 to 2026-06-20, and team-era workers cost 0.110 plan units per call against 0.056 now.
- Stale cost facts corrected: the session budget's weekly allowance is 2,677 plan units (1% = 26.8), not 1,900 (every percentage it quoted was about 41% high). Opus 5.5's plan weight is about 1.5x per token and about 1.9x Sonnet per call at equal context; "came close to Sonnet" and "may be introductory" are removed. Fable's plan weight is marked unverified (the data fits about 3x, not 5x).

## 0.31.0 — 2026-10-06

Lean subagents: the ten `ac-*` ladder workers carry less on every spawn, the reporting contract is delivered once, and the lead's session-start text stays out of a compacting subagent. Source: the 2026-10-06 context-baseline report, section 4. 0.31.0 also ships the opt-in `main_compact_floor_tokens` option (PR 12, merged separately before this release).

### Ladder workers

- **Tools dropped per server (S1/S2).** Each rung gets a generated `disallowedTools` line (config `ladderTools`): `Artifact` (with `ArtifactComments`, `ArtifactData` and `ArtifactCheck`, since the entry is an exact tool name), the desktop-only servers (visualize, terminal, ccd_session, ccd_connectors, ccd_directory, ccd_pr, ccd_sidebar, ccd_view, ccd_window) and mcp-registry everywhere; the browser servers (Claude_Browser, claude-in-chrome, computer-use) on every rung; ccd_session_mgmt except on `ac-haiku`. No account-specific ids. Chosen from 30 days of per-server, per-rung usage over 1,175 ladder runs (Claude_Browser 39 runs, claude-in-chrome 4, computer-use 0, ccd_session 17, ccd_session_mgmt 9, Artifact 7, terminal 1, visualize 0, mcp-registry 1); scheduled-tasks, the agent-bus and cloudflare servers stay because they are used. `--sync-agent-descriptions` writes the line and `--check-agent-descriptions` reports drift as `tools-drift`. Whether the harness also drops a dropped server's deferred names and instruction block is checked in a fresh session with `docs/lean-verification/`.
- **Browser and UI work keeps a routed path.** Two ladder variants beside the ladder, not in it: `ac-browser` (sonnet/high) and `ac-browser-opus` (opus/medium), config `ladderVariants`. Not rungs (no number, never an escalation target, never picked by routing), but every guard counts them as ladder agents (delegation guard, spawn guard, inherit guard, ladder-check, install-ladder-agents). `recommend.mjs --browser` names the variant; the delegation guard's hint names it; the spawn guard no longer swaps a general-purpose spawn whose brief names the browser or Artifact for a rung, and notes a ladder spawn that does. Browser detection covers the three browser servers by name (Claude_Browser, claude-in-chrome, computer-use), "Chrome extension", "check the UI in the browser"-style phrases and screenshots of localhost, but not a bare "browser" or "browse the code".
- **Smaller definitions (S5).** Rung bodies go from about 880 to about 165 characters (ac-haiku 2,840 to 242, ac-opus-xhigh keeps its self-review block); generated listing descriptions go from 2,759 to 1,473 characters in total (about 100 to 160 each); ladder roles are shortened.

### Hooks

- **Reporting contract delivered once (S5).** The SubagentStart payload carries no prompt, so the hook's marker check never matched and it re-added the contract whenever the spawn guard already had (about 71% of spawns). The spawn guard now records the append (one small file per spawn under `state/contract-pending/`, per session, 3-minute expiry, no lock so the guard still loads no lock helper) and SubagentStart consumes one record per start; a repeat start for the same agent id is skipped; a start with no record still self-heals. A record carries the agent type the spawn starts as (and its pre-rewrite type), so only a start of that type consumes it (a workflow-subagent start never eats an `ac-*` record); no record is written when `brevity_reinforce` is off, expired records are pruned on write as well as on consume, and `brevity-started/<agent_id>` markers older than 24 hours are pruned on each start.
- **Long detail files (Claude Code 2.1.286).** The harness refuses a subagent Write to a `report*`, `summary*`, `findings*` or `analysis*` `.md` basename. The contract now says: long detail goes to `<task>-detail.md` (or `.json`/`.csv`) with its path in the final message. A test pins that the example name cannot match the refusal pattern.
- **No lead text in a compacting subagent (S4b).** memory-budget, self-update, ladder-check and git-brief session-start skip a SessionStart that carries an agent id (462 fires in 280 subagent transcripts, mean 5,138 characters, measured). ladder-check also stops recording the subagent's compaction as a process load.
- **Shorter session-start text.** The opt-in lead-effort-check rule 1,155 to 893 characters; the scout line names each signal kind once with a count; the listing descriptions of the seven skills with no use in 30 days (setup, standing-rules, model-benchmark, audit, brevity, calibration-scout, routing-table) go from 266-381 to 114-157 characters, triggers kept.
- **Audit.** The memory-index check follows `index_*.md` files linked from MEMORY.md one level, so a memory directory with a sub-index no longer reports its sub-indexed files as unreachable; `--fix` does not re-link them.

### Not done

- `omitClaudeMd` on the rungs, and the worker-rules paragraph that goes with it. The key works for plugin agents, but a per-project check found rules in six of the operator's projects (a data-boundary rule, secret and port rules, shell and version-bump rules, brand-voice pointers) that no guard enforces and a worker would lose; the saving (about 4-5K tokens of cached context per spawn) does not pay for that. Recorded in the operator's decision log with the reverse path.

## 0.30.2 — 2026-10-06

Test isolation, round two. The suite no longer reads the operator's real home from a child process, and a violation now fails the file that caused it.

- Test fix. The 0.29.25 isolation covered what the plugin resolves through its home override. It left `os.homedir()` and git's `~` pointing at the operator's real home, so any child a test spawned could still read it. Every test process now points `HOME`, `USERPROFILE` and `GIT_CONFIG_GLOBAL` at an empty sandbox directory, and every node child and grandchild arms the same real-`~/.claude` tripwire through a `NODE_OPTIONS` preload (`tests/child-guard.mjs`). A fail-open child that swallows the throw is still recorded.
- A violation now exits the offending test file non-zero. It used to be reported by a root hook that node:test attributed to `tests/isolate.mjs`, so ci-local's isolated re-run passed and the run counted as flaky (non-blocking outside `--ci-parity`). The file itself now fails, and so does its re-run.
- `runHook` and `runScript` run from the sandbox instead of the checkout. From the checkout, a hook walking up for `.claude/settings*.json` read the operator's `~/.claude/settings.json` (eight bash-tail tests depended on it), and `detect.mjs` read the operator's real dev folder.
- Sandbox temp dirs carry the owner pid (`ac-suite-<pid>-*`, `ac-test-<pid>-*`), and a startup sweep removes the ones a killed run left behind: only when the pid is dead, or by age for the old pid-less names. A live run's directory is never touched.
- Fix (`scripts/detect.mjs`, `scripts/lib/publication-sweep.mjs`). The operator's OS handle used for scrubbing now comes from `homeRoot()`, the plugin's home resolver, instead of `os.homedir()`. With a redirected home the handle was the generic word "home". Behaviour is unchanged when the home is not redirected.

## 0.30.1 — 2026-10-06

A test fix for Linux CI, and a fix for a fetch that could leave git running on a loaded machine.

- Test fix. Since 0.30.0 the git-brief fetch-timeout test (`tests/git-brief.test.mjs`) failed on every Linux CI run, even though the process-tree kill worked. The cause was the test's hang server, which never read its sockets. On Linux, SIGKILL closes the connection with a FIN. Node reports end of stream on an undrained socket only after the buffered request has been read, so the socket never closed. On Windows, `taskkill /F` resets the connection, which closes the socket either way. The server now drains its sockets. The assertion is unchanged: a surviving git-remote-http still leaves its socket open and fails the test. The fixed sleep is now a bounded wait for the close events, and a failure lists each socket's events.
- Fetch fix (`scripts/git-brief.mjs`). git-brief's fetch runs under a small runner that kills git's whole process tree at the cap. A backstop kills the runner itself 2 s after the cap. On a loaded machine the runner can take longer than that just to start, so the backstop fired first and left git and git-remote-http running, holding the connection open. This is what failed the fetch-timeout test intermittently on Windows under full-suite load. The runner now prints git's pid, and when the backstop fires the caller kills git's tree itself (`taskkill /T /F` on Windows, the process group elsewhere). git is now started detached on Windows as well as elsewhere. Otherwise killing the runner also killed git and its first child, through node's kill-on-close job, while git-remote-http survived without a parent, out of reach of `taskkill /T`. Detached adds no visible window: git now runs with no console at all, where before it had a hidden one. On Windows the orphan kill first checks that the pid still belongs to a git process, since the pid may have been reused by then, and it runs in a detached helper so it does not hold the hook past its 5 s timeout. A new test forces the backstop path and asserts that no connection survives.
- Behaviour change on Windows: if the hook process itself is killed from outside (for example by the hook timeout), git and git-remote-http now survive it, as they already did on Linux. A stalled transfer still ends by itself through git's low-speed abort (`GIT_HTTP_LOW_SPEED_LIMIT`/`GIT_HTTP_LOW_SPEED_TIME`, set unless the operator sets them).

## 0.30.0 — 2026-10-04

Token-saving trial: four changes shipped together, each with its own on/off toggle and telemetry stream, so the trial can be switched off per feature and measured per feature (injected-text numbers below).

Trial: each feature has its own toggle and its own telemetry stream. It is measured over the first full week against the 2026-09-27..2026-10-04 baseline, net of retries and re-checks (a saving that forces a redo does not count).

### Trimmed injected text

Trimmed the text the plugin adds to every session. Keeps every rule; shortens rationale (the small requirements and reasons that did go are listed under "Known limits"). Source: `plugin-overhead-2026-10-04.md` (usage postmortem), trims 1 to 4.

- Scout surface (SessionStart): the main session gets a pointer line (signal count, kinds, path to `scout-latest.json`, "mention only if asked") instead of the full signal list; subagents get nothing (the hook already skipped them: `sessionIsSubagent`). The CI-red line is unchanged.
- Standing rules: subagents get none (every built-in session-start rule is `audience: lead`; no rule that governs a worker's own tool use exists to keep). Main session wording tightened, every rule kept: the delegate-first rationale clause "omitted inherits this tier" is dropped (the instruction to set the model explicitly stays); other rules lose filler words only.
- Reporting contract (SubagentStart/spawn brief): tightened, every rule kept (STATUS line, blockers uncompressed, outcome shape, omit list, long output to a file, peer messages one screen); some rationale and emphasis shortened (see "Known limits").
- Skill descriptions: the 11 plugin skills cut by about a third, trigger phrases kept.
- Not done: hiding the 10 `ac-*` ladder agents from subagents. Claude Code has no supported mechanism (only a per-agent `tools: Agent(a, b)` allowlist, which would mean editing every other agent).
- Measured by chars of injected text, via the same scripts' inputs as the report (static run of each hook, clean config dir; scout with a 3-signal result, so the real scout block is larger):

| Item | Before | After |
|---|---|---|
| Main session-start text (scout + standing rules) | 1,499 | 867 |
| Subagent session-start text (scout + rules + contract) | 758 | 473 |
| Skill descriptions, total (11) | 5,360 | 3,656 |

  Per item: scout main 567 -> 290 (report averaged 2,907 on real multi-signal results, and it grows with signals; the pointer does not), subagent 0 -> 0; rules main 932 -> 577, subagent 0 -> 0; contract subagent 758 -> 473. The report's 3,924 (scout) and 2,011 (rules) per-subagent figures predate the subagent skip already in 0.29.29.

### Git brief (option `git_brief`)

One line of git state at agent start, and one script instead of a dozen git reads.

- New `scripts/git-brief.mjs`: prints `branch | ahead/behind origin's default branch | uncommitted N | worktree | last commit | unpushed N`; `landed <sha|branch>` prints `ON main (sha)` (an ancestor of the default branch), `ON main (cherry-picked)` (every commit is patch-equivalent to one on it, the way `git cherry` decides, so a rebase or cherry-pick merge counts) or `NOT on main (ahead N; a squash merge wouldn't show)` (a squash merge produces a different patch and cannot be detected reliably, so the answer says so instead of claiming the branch is unmerged). Fetches origin's default branch at most every 5 minutes per repository (shared by linked worktrees), 1.5 s cap, never prompts; a failed fetch is not retried for 1 minute. Prints nothing and exits 0 outside a git repository or on any error. Flags `--no-fetch`, `--fresh`, `--cwd`.
- New hook `hooks/git-brief.mjs` on SessionStart (every source) and SubagentStart: injects that line as `additionalContext`, with the refresh command, so agents stop running `git status` / `git fetch` / `git rev-list`. Motivated by about 5,100 git-read Bash calls (882 of them `git fetch origin`) in a 7-day transcript count.
- Option `git_brief` (default on for the trial; off with `false` or `CLAUDE_PLUGIN_OPTION_GIT_BRIEF=0`, which makes the hook do nothing at all).
- Telemetry stream `telemetry/git-brief.jsonl`: one row per injection and per script run (chars injected or returned, whether a fetch ran, duration). Documented in `docs/TELEMETRY.md`.
- Tests: `tests/git-brief.test.mjs` (real throwaway repositories with a local bare origin).

### Read dedupe (option `read_dedupe`)

A PreToolUse hook that denies a repeat Read of lines the same agent already read, when the file is unchanged and the read would return 2,000 characters or more. Fills the gap Claude Code's own "File unchanged" stub leaves (a range inside an earlier larger read, A-B-A alternation, ranges spanning two earlier reads; 551 of 654 measured repeat reads in 7 days were partial). The denial is one sentence and the identical call, repeated, runs. State is per agent; cleared by an edit, any mtime or size change, `PreCompact` and `SessionStart` `compact`/`clear`; fails open. Option `read_dedupe` (default on; `CLAUDE_PLUGIN_OPTION_READ_DEDUPE=0`); telemetry in `read-dedupe.jsonl`.

### PR and CI wait (option `pr_wait`)

One call that waits inside a script instead of repeated `gh` and sleep polls.

- New `scripts/pr-wait.mjs`: `pr-wait <pr-number|branch> [--repo owner/repo] [--timeout 20m]` waits until a PR's checks finish or it merges or closes; `--run <run-id|branch>` does the same for a GitHub Actions run. It prints one start line, then one final line (state, checks passed/failed/total, elapsed) and up to nine failed-check lines with log URLs. Exit codes: 0 passed or merged, 1 failed or closed unmerged, 2 timeout, 3 usage or gh error. Polls gh inside the script with backoff (5s to 30s), never prompts, and is safe under `run_in_background`.
- Bound to the commit, not the branch: PR mode reads the PR's head commit (`headRefOid`) on every poll and counts only the check runs and statuses of that commit, so the previous commit's checks (still reported for a few seconds after a push) never answer for it; a head with no checks yet is waited on. `--run <branch>` takes the newest run whose head SHA equals the branch's current remote tip and keeps waiting within the timeout while there is none; a run id is used as given. Each poll is three `gh` calls, all inside the process.
- New option `pr_wait` (default on; `CLAUDE_PLUGIN_OPTION_PR_WAIT=0` turns it off) and standing rule `pr-wait-hint`: one session-start line naming the script (reworded after review, see "Review fixes"). Off hides only that line; the script still runs.
- Telemetry stream `telemetry/pr-wait.jsonl`, one row per run: mode, polls, duration, outcome, exit code (`docs/TELEMETRY.md`).
- Tests: `tests/pr-wait.test.mjs` (gh stubbed, including a previous-commit-green PR and a run list holding only the commit before the push), plus the rule-count updates in `tests/standing-rules.test.mjs`.
### Injected text with all four changes

Same method as the trim table (static run of every SessionStart and SubagentStart hook, clean config dir, 3-signal scout; chars of `additionalContext`). Main = scout pointer + standing rules + git brief; the machine-specific capacity line (about 120) is left out. Subagent = what SubagentStart injects (reporting contract + git brief); standing rules and scout add nothing for a worker. `read_dedupe` injects nothing at start (it only denies a repeat Read), so its row never moves.

| Toggles | Main session start | Subagent start |
|---|---|---|
| all on | 1,396 | 796 |
| `git_brief` off | 1,073 | 473 |
| `pr_wait` off | 1,194 | 796 |
| `read_dedupe` off | 1,396 | 796 |
| all three off (the trimmed baseline) | 871 | 473 |

So the three trial features add 525 characters to a main session start (git brief 323, pr-wait hint 202) and 323 to a subagent start (git brief); each is gone with its own switch. Both depend on the plugin's install path, which these lines print: measured with a typical cache path (`C:/Users/<name>/.claude/plugins/cache/agent-companion/agent-companion/<version>`, 75 characters). The pr-wait hint grew from 136 to 202 after review because it now carries the real script path and `run_in_background`. Before review the table read 1,354 / 820 (git brief 347, hint 136), measured under a longer path for the brief.

### Review fixes (2026-10-04)

An independent review of the four changes returned SHIP-WITH-FIXES (2 high, 4 medium, 11 low). Each finding was reproduced before it was fixed.

- **`landed` answered from a stale fetch (high).** `git-brief.mjs landed` honoured the 5-minute fetch stamp, so a branch merged in that window read as NOT on main. `landed` now always fetches (`--no-fetch` for local refs only); the 5-minute window applies to the injected start line only. A NOT that rests on a failed fetch or no remote carries a note (`fetch failed; origin/main may be stale`, `local origin/main only`). An unknown or deleted ref prints `UNKNOWN (no such ref X)` instead of a NOT, and so does a git timeout.
- **A timed-out fetch left `git-remote-http` running (high).** The old synchronous kill ended `git` but not its transport child, which kept the connection open (indefinitely on Windows). Fetches now run under a runner that kills the whole process tree on timeout (`taskkill /T /F` on Windows, a process-group kill elsewhere), with `GIT_HTTP_LOW_SPEED_LIMIT`/`TIME` as a second cut, and one run has an overall deadline (fetch cap plus local cap, `AC_GIT_BRIEF_DEADLINE_MS`). Tested: no orphan survives a hung fetch.
- **pr-wait answered PASS too early (medium).** CI registers checks one after another, so a first poll could see one finished green check and nothing pending. PASS now needs the same check set (head commit, names, verdicts) on two polls at least `PR_WAIT_SETTLE_MS` (default 20 s) apart; a new or changed check restarts the clock; a failure still returns at once. The final line carries the bound head commit (`@sha7`), and `NO-CHECKS` now says "no CI observed (exit 0 = nothing failed)". "not a git repository" is a permanent error (exit 3 at once, not after about 15 s of retries).
- **The pr-wait hint (medium).** It named release tools a plain repository does not have and gave no path. It now carries the script's real absolute path and says to launch it with `run_in_background` (a foreground call dies at two minutes).
- **read-dedupe compared only mtime and size (medium).** A same-size edit with the mtime put back (some tools, and `touch -r`) was missed and a stale read denied. The stat tuple now includes ctime, which a user-space call cannot put back.
- **read-dedupe state contended across agents (medium).** One state file and lock per session made parallel agents queue and fail open on a busy lock. State is now one file per (session, agent), so agents never contend, a held lock on one agent does not touch another, and a lock that cannot be taken writes a `lock-timeout` row instead of vanishing. A whole-session compaction removes every agent's file.
- **Telemetry for all three streams (`docs/TELEMETRY.md`).** read-dedupe: `allow` rows with `allow_reason` (the denominator of the denial rate), `lock-timeout` rows, `hook_event`, `agent_type`, `tool_use_id`, `est_chars`, `deny_chars`, `age_ms`, `deny_at` (joins a `retry-ran` to its denial), `read_index`, `lock_wait_ms`, `duration_ms`, `transcript_bytes`. git-brief: `outcome`, `fetch_outcome`, `fetch_age_ms`, per-step `steps_ms`, `start_ms`; for `landed`, `answer`, `target_hash`, `stamp_age_ms`, `rechecked_after_NOT`. pr-wait: a `start` row (a killed run now leaves one), `event`, `cycles`, `settle_waits`, `head_sha`, `target_hash`, `repo_hash`, `error_class`; `polls` counts gh calls (a PR poll is three).
- **Docs.** `standing_rules: false` also removes the pr-wait hint, because the hint is a built-in standing rule (the toggle note says so). The "keeps every requirement" claim for the trims is reworded to "keeps every rule; shortens rationale".

### Known limits

Found by the review and accepted for the trial; none changes a verdict.

- **Parallel starts can fetch together.** The git-brief fetch stamp is written without a lock, so subagents starting in the same instant may each fetch (once per burst rather than once per 5 minutes). Each fetch is capped at 1.5 s; not fixed.
- **The pr-wait hint is longer than 150 characters.** The earlier 150-character cap cannot hold once the line carries a real absolute path. The wording, path excluded, is at most 125 characters (tested); the whole line is that plus the path length (about 200 under a typical install).
- **A check that registers late is still missed.** The pr-wait settle rule needs the same check set on two polls at least 20 s apart; a check that first appears more than 20 s after the others can still be missed by a PASS.
- **A timed-out fetch costs about 2.1 s on Windows, not 1.5 s.** The 1.5 s cap is when the fetch is killed; reaping its process tree adds about 0.6 s.
- **`NO-CHECKS` still exits 0.** A repository whose CI is slow to start or path-filtered reads as exit 0 after the 90 s grace. The line now says no CI was observed; a distinct exit code was not added, because callers key on 0 today.
- **ctime also moves on attribute changes.** A `chmod`, a rename-over or a hard-link change on an unchanged file forgets the read record, so one repeat read is allowed. The cost is a missed denial, never a wrong one.
- **The scout block lost its per-signal detail.** The session-start scout block is a pointer (count, kinds, path to `scout-latest.json`); the per-signal detail, the dispatch hint (`-> plugin-update`) and the `audit.mjs --only harness-drift,guard-canary` pointer are one file read away, not in context. Intentional (token saving); the lead is expected to read the file when a signal matters.
- **Small requirements and reasons the trims dropped** (rules unchanged, emphasis lost): "never the body inline" became "file path plus summary"; "the one thing you need in order to proceed" became "what you need"; "no recap of context they already have" (peer messages) became "a decision or fact, one screen max"; the rationale "an omitted model inherits this session's tier" is gone (the instruction to set the model stays); "instead of resuming it with SendMessage" is gone from the resume rule; "harness-tracked" is gone from the one-completion-wait rule; and a few skill descriptions lost secondary trigger wording (`recommend`, `calibration-scout`, `evaluate`, `memory-search`, `setup`; every quoted trigger phrase survives). If the trial shows spawns without a model, or per-item polling, rising, restore the inherit-tier rationale first.

## 0.29.32 — 2026-10-04

Removed the top-level `$schema` key from `plugin.json`: the Claude desktop app warned that it is an unrecognized key (stripped, the SDK ignores unknown top-level fields).

## 0.29.31 — 2026-10-04

Bash output tail: the hook that sends a long runner's output to a file and returns its tail.

- New PreToolUse hook `hooks/bash-tail.mjs` (matcher `^Bash$`): a known long-running command (test, build, install) has its combined output sent to a file, and only the tail plus the file's path comes back into context. The exit code is preserved exactly; output of 80 lines / 8,000 bytes or less prints whole; piped, redirected, backgrounded, watch-mode, machine-readable-output, compound and git commands are never touched. Applies in `bypassPermissions` only by default, because allow rules are checked against the rewritten command and stop matching it. Deny and ask rules apply in every mode, `bypassPermissions` included, and match the helper commands the wrapper adds, so the hook also reads `permissions.deny` / `permissions.ask` from user, project, local and managed settings and leaves a command alone when a rule could match the original or a helper.
- Review fixes: a line naming the output file is printed before the command runs (a run killed by the tool timeout still names its file); with `set -e` active the original command runs unchanged (and `source` / `.` are blockers, since they can switch it on mid-command); dev servers, watchers and interactive tools (`npx vite`, `next dev`, `wrangler dev|login`, `--ui`, `playwright show-report|codegen`, `cypress open`, `-w`, `*:watch` scripts, `pytest -f|--pdb`, `make run|serve|dev`, `bootRun`, `spring-boot:run`) are never wrapped and a chain with any such segment, or any segment that is not a known runner, passes through; separate-argument format flags (`--reporter json`, `-f json`, `--junitxml x`) pass through; a failed run also shows up to five summary-looking lines from earlier in the output; the tail is capped by characters and keeps the END of a long line; the wrapper no longer calls `mkdir`, `tr`, `cut` or `cygpath`.
- Hardening: with noclobber (`set -C`) on, the original command now runs unwrapped (the wrapped form never ran it: rc=1, no output). The settings reader strips a leading UTF-8 BOM before parsing, so a BOM-prefixed settings file's deny and ask rules are seen; a settings file that still cannot be parsed (JSONC comments, a syntax error, no read access) means the command is not wrapped at all for that call, logged as skipped with reason `permission-rule:unreadable-settings`. The ADR now says the wrapper is bash, not plain POSIX sh.
- Options `bash_tail` (default on; opt out with `false` or `CLAUDE_PLUGIN_OPTION_BASH_TAIL=0`) and `bash_tail_permission_modes` (default `bypassPermissions`; `any` lifts the limit).
- Telemetry stream `telemetry/bash-tail.jsonl` and `scripts/bash-tail-report.mjs` for the routing review: runs wrapped, bytes produced vs characters returned, runners left alone and why.
- Decision record: `docs/adr/0004-bash-output-tail.md` (repo root), with the alternatives considered (a standing rule, a PostToolUse rewrite, a threshold-only wrapper) and what was verified against the Claude Code docs and the installed 2.1.283 binary.
- Tests: `tests/bash-tail.test.mjs` (trigger logic, the generated shell run in a real bash for exit-code preservation, the hook).
- Takes effect after the plugin update and a session restart.

## 0.29.30 — 2026-10-03

Subagents are back on the default 5-minute prompt cache. The operator chose this on 2026-10-03.

- Removed `experimental: { cacheTtl: "1h" }` from `ac-opus-medium`, `ac-opus-high`, `ac-opus-xhigh` and `ac-opus-max` (added in 0.29.17), and the matching `cacheTtl: "1h"` on rungs 7-10 of `ladder` in `config/model-tiers.json`. All ten ladder workers now use the 5m default. Those four were the only 1h setting in the plugin.
- Why: from 2026-10-02T16Z to 2026-10-03, 1h cache writes cost 242 plan units, 23% of the total. Agents run continuously and compact often, so the 1h TTL never paid off (it only pays when an agent sits idle for more than 5 minutes), and each rewrite costs 1.6x a 5-minute write.
- `ladderCacheTtlNote` and `cacheTtl.ladderWorkersExcludedNote` in the config, the ladder section of `docs/ROUTING.md` (regenerated) and the "Which ladder rungs use the 1-hour cache" paragraph of the README now state the 5m policy and the numbers above.
- Kept on purpose: the optional per-rung `cacheTtl` field and its generator/check (`--sync-agent-descriptions`), the agent-defs advisory, and the cache-ttl verdict's "already on 1h" split. They are config-driven and generic, so a rung can go back to 1h with a one-line config edit. To reverse: re-apply the 0.29.17 change (the agent frontmatter blocks and the four ladder `cacheTtl` fields).
- Tests: `agent-description-drift` pins that no shipped rung carries a cacheTtl and that a stray 1h block is drift; `cache-ttl-advisory` now expects ac-opus-high at 1h to be flagged (and keeps the config-exception path via a per-machine override); `cache-ttl` and `resume-guard` use fixture definitions instead of the shipped ladder rungs.
- Takes effect after the plugin update and a session restart.

## 0.29.29 — 2026-10-02

Four "strange messages from gates", from a scan of every hook message since 2026-10-02T21:30Z.

- Standing rules, the scout block and the capacity line no longer go to subagents. SessionStart fires inside a worker that compacts, and 23 of 38 injections in the scan went to workers: the whole standing-rules block (including "if this session will orchestrate agents ... ask with AskUserQuestion", which a worker cannot act on), the scout drift block and the capacity line. A worker is recognised the way the other hooks do it (`agent_id`, or a transcript under `.../subagents/`; `sessionIsSubagent` in `hooks/lib/context.mjs`). Rules gain an `audience` field: `lead` keeps a rule out of a worker's SessionStart; the five orchestration built-ins carry it, and an unmarked rule (every operator rule by default) still reaches workers. `scout-surface.mjs` (drift block and main-CI note) and `capacity-probe.mjs` are silent for a worker.
- One list of rungs, with its source. The ladder agents' descriptions are generated from the shipped table, so `ac-opus-medium` claimed bounded-feature and integration while the delegation guard and `recommend.mjs` (which use your routing profile) sent them to `ac-sonnet-high`. Each description now says "Base-table default routing for: ..." (or "Not the base-table default ...") and "your routing profile may route differently, see /ac routing". The delegation guard's "Rungs now:" list and the spawn guard's "Current routes:" list add "(your routing profile)" to any type your profile moved.
- The under-provisioned wording for a matching model with a low effort is now "right model, effort too low: medium where the table says high" instead of "right tier; effort medium is below high".
- `subagent-context.mjs` (a PreToolUse hook on every tool call of every subagent, 5 s limit): it was cancelled at 10-14 s twice at the same instant in two different projects. The code was already tail-bounded (the last 1 MB, widened once to 8 MB) and could not be reproduced as slow: 110-150 ms wall on a 60 MB transcript, about 30 ms over a bare `node` start. The two cancellations were simultaneous, on transcripts of 1.3 and 1.6 MB, so the stall was the host (process start under load), not the read. Added a regression test on a ~64 MB, 300K-token transcript that fails if the read stops being tail-bounded. No behaviour change.
- Tests: `tests/gate-messages.test.mjs` (the four defects); `agent-description-drift` and `code-review-critical-floor` updated for the new wording.
- Takes effect after the plugin update and a session restart.

## 0.29.28 — 2026-10-02

- Fix: the `lead-effort-check` rule's option 1 ("Raise to xhigh (Recommended)") told the lead to load and call `set_session_effort` on its own sessionId, which the desktop app refuses for the calling session (a session must not silently re-price its own turns), so the step always failed. Option 1 now tells the operator to raise it with the app's effort control for this session and wait, and makes no spawn until `get_session` "self" shows xhigh or the operator says to continue. The ToolSearch and `set_session_effort` instructions are removed. Everything else is unchanged (unattended runs do not ask, header "Lead effort", option 2 "Stay at <current>", never max, never lower).
- Tests: `lead-effort-check.test.mjs` pins the new option-1 wording and asserts the old self-set path is gone.
- Takes effect after the plugin update and a session restart.

## 0.29.27 — 2026-10-02

- New built-in standing rule `lead-effort-check` (session start), off by default. Turn it on with `{"id":"lead-effort-check","enabled":true}` in `standing-rules.json`; the wording then ships with the plugin instead of living in the operator's file (a full `then` in the file still wins). When the session will orchestrate and its effort is below xhigh, the lead asks the operator with the AskUserQuestion options selector (header "Lead effort"; "Raise to xhigh (Recommended)" or "Stay at <current>") and makes no spawn or other tool call until it is answered. "Raise" loads `set_session_effort` with ToolSearch and sets the session to xhigh; if that tool is missing or fails, the operator is told to use the app's effort control. Unattended sessions (a `scheduledTaskId`, headless or `-p`, no AskUserQuestion) are never asked: they continue and state the effort once. It never raises to max and never lowers. Checked before the first spawn and again after a resume or compaction, as before. This replaces the older prose ask ("say so in one line and ask them to raise it").
- `standing_rules_max_chars` default 2000 -> 3000, in the option, the rule renderer and the spawn-guard call, so the new rule is not dropped beside the other session-start rules. Eight rules now ship built in.
- Tests: `lead-effort-check.test.mjs` (default off, the enable override, the exact wording pins, an operator file's own wording winning, the block fitting under the default cap, and the session-start hook output); `standing-rules.test.mjs` built-in list updated.
- Takes effect after the plugin update and a session restart.

## 0.29.26 — 2026-10-02

- `scripts/version.mjs` no longer says "Desktop copy: none found" when the desktop app has no copy of its own. It now prints "no separate desktop copy; desktop sessions load the CLI cache copy", and `--json` has a new top-level `desktopCopy: { present, count, usesCliCache }` field (`desktop` stays the array it was). The verdict logic is unchanged; a desktop copy that exists and lags is still STALE. Verified 2026-10-02: after the operator disabled and re-enabled agent-companion in the desktop app's plugin manager, the stale 0.29.22 desktop copy was gone and desktop Code-tab sessions loaded the plugin from the CLI cache.
- The desktop refresh path is now the verified one everywhere it was described: disable, then re-enable, agent-companion in the desktop app's plugin manager (not `claude plugin uninstall`, which wipes the plugin options), then idle desktop sessions pick up the current copy on their next turn (a session that is mid-turn, after that turn); confirm with `/ac version`. Afterwards the desktop session runs the CLI cache copy, so a later `claude plugin update` covers it. Updated in `scripts/version.mjs` (the STALE verdict and fix text), the `version` and `setup` skills, the `plugin_copy_stale` and `stale_copy_loaded` scout signals and routine, the ladder-check recovery message, the README stale-state table and CONTRIBUTING's release gate. The old "unverified" and "Sync on claude.ai is untested" wording is gone.

## 0.29.25 — 2026-10-02

- New `version` skill (`/ac version`) and `scripts/version.mjs`: say which agent-companion is running and whether every installed copy is current. Claude Code keeps several copies that drift apart: the CLI cache (what `installed_plugins.json` records and CLI sessions run), the desktop app's own copy under `local-agent-mode-sessions/<acct>/<org>/rpm/plugin_<id>/` (what Desktop Code-tab sessions run), and the marketplace clone. On 2026-10-02 the desktop copy was 0.29.22 while the CLI copy was 0.29.24, and desktop sessions kept the old routing with nothing saying so.
  - The report: THIS copy (resolved from the script's own location) and its kind; the CLI cache entry (version, `gitCommitSha`, `lastUpdated`); every desktop rpm copy whose manifest names agent-companion (version, path, mtime); the marketplace clone's version and when it was published; with `--remote`, origin/main's version (`gh api`, else the commit from `git ls-remote`; time-boxed by `--timeout`, a failure only adds a note); and one verdict line, `all copies current` or `STALE: <copy> is <ver>, latest is <ver>`, naming the sessions affected (CLI or Desktop) and the fix. A `Note:` line says what the verdict rests on (without `--remote`, the latest is the local marketplace clone). `--json` prints the same data. Windows first; macOS and Linux desktop paths are handled. No token is read or printed: child-process error text is redacted and credentials in a marketplace source URL are stripped.
  - THIS copy is judged too. A session started before `claude plugin update` runs an older cache folder that is no longer the installed one; the verdict says "this session's copy ... is 0.29.22" and to restart, instead of calling everything current.
  - What refreshes the desktop copy is only partly known, and the report says so. Established: the app's remote-plugin sync (every 20 minutes, per the app's own log) fills it from claude.ai, not from the CLI cache, so `claude plugin update` never touches it; a full app restart alone did not move a stuck copy (2026-09-12); removing and re-adding the plugin in the DESKTOP plugin manager did (2026-09-12, 2026-09-24). The fix the report leads with is that. Untested, and labelled so: pressing Sync on the agent-templates marketplace in claude.ai and waiting for the app's sync. Not established: how soon claude.ai picks up a release.
- New scout signal `plugin_copy_stale`: any installed copy (CLI cache or desktop rpm) that has been behind the marketplace version for more than 6 hours. It names the copy and the fix; dispatch `plugin-update` for the CLI copy, `desktop-plugin-refresh` for the desktop one. The lag is counted from the oldest marketplace release newer than the copy: the release commit's date when the clone has history, else the date in the plugin's CHANGELOG heading (the marketplace clone `claude plugin marketplace add` makes is SHALLOW, one commit, so the CHANGELOG is what works there; it is day-level, so the signal can trail a release by up to a day), else the latest release's date. For a CLI copy it overlaps `plugin_version_behind`, which fires at once; this one adds the age. Not fired in the cloud, and never for the session's own older cache folder (that is `session_outdated`).
- `/ac version` is added to the user-level forwarder (`shims/ac/SKILL.md`) and to the setup skill's list. The forwarder at `~/.claude/skills/ac` is refreshed by re-running the setup skill's copy step.
- Release procedure (CONTRIBUTING.md, README "stale-state traps" row 6): after `claude plugin update`, check every copy with `version.mjs`. A release has landed for CLI sessions when the CLI copy matches; the desktop copy's state is recorded separately.
- Fix: the test suite no longer reads the operator's real `~/.claude`. Tests that skipped `makeFixture` resolved `AGENT_COMPANION_STATE_DIR` to the real state root, so a live routing profile with rows (rev 10) broke over a dozen routing tests on the operator's machine while CI passed. Every test process now gets its own sandbox home through `tests/isolate.mjs` (imported by `helpers.mjs`, and as the first import of every test that does not use it); `makeFixture().cleanup()` restores that sandbox, never the real home; an fs tripwire throws on any call under the real Claude home and fails the file even when the plugin code swallows the error. New `tests/isolation-guard.test.mjs` fails the suite if a test file stops opting in or the tripwire stops firing. The tripwire found one more real-home read, in the publication-sweep tests (`~/.claude/projects`); the sweep now defaults to `claudeDir()/projects`, which is the same path outside tests. The operator's real routing profile was not read or changed.
- Tests: `version.test.mjs` (fixture machines with mismatched CLI/desktop/marketplace versions, THIS-copy resolution, lag clock with a real git history, origin/main fallbacks and redaction), `plugin-copy-stale.test.mjs` (the scout signal), `version-skill.test.mjs` (the skill, the forwarder, the setup list, the docs).
- Takes effect after the plugin update; the desktop copy follows when the desktop app next syncs it.

## 0.29.24 — 2026-10-02

- New advisory: session budget notice. `session_budget_units` (default 350; 0 is off) is checked on each lead prompt and each foreground Agent return. It adds up the plan units the whole session has used, the lead plus every subagent (tokens at Sonnet 5 rates times the model's plan multiplier: the existing `planPriceSpecFor`, now in `scripts/lib/pricing.mjs` and re-exported from the cache advisor), reading only the transcript bytes appended since the last call. Each time the total crosses another multiple of the threshold the lead gets one notice, through the runaway-notice path: finish the phase, update SESSION-STATE.md, offer a hand-off, never mid-release or with agents running. Rows in `session-budget.jsonl`; the percentage uses `weeklyPlanUnits` (1900) in `config/session-budget.json`.
- New advisory: subagent context notice. `subagent_context_notice_tokens` (default 300000; 0 is off). A PreToolUse hook (`hooks/subagent-context.mjs`) inside each subagent reads the subagent's own context size from its latest request. When it passes the threshold, or the subagent has just compacted (a `compact_boundary` just behind it), the subagent is told once, mid-run, to finish the step, return its results and say what is left. Mid-run injection works: a PreToolUse `additionalContext` reaches a subagent (checked with a headless run on 2026-10-02). SubagentStop adds a line to the lead's notice next to the runaway flag, and catches a worker the hook never reached. Rows in `subagent-context.jsonl`.
- New scout signal `budget_notices`: counts both notices over 24 hours (dispatch none).
- Both are advice only: nothing is blocked or denied. `runaway-notice.mjs` hook timeout 5 -> 10 s for the budget scan; one more `node` start per tool call for the subagent hook (the lead's exits at once).
- Takes effect after the plugin update and a session restart.

## 0.29.23 — 2026-10-02

- Behaviour change (routing trial v4, operator-approved): the base routing table is corrected. The 0.29.18 routing sent `explore`, `verify`, `mechanical-edit`, `operate` and `subagent-worker` to opus/low on the premise that opus/low costs about the same as Sonnet on the plan. That was wrong: cache reads cost the same on Opus 5.5 and Sonnet 5, so opus/low runs about 1.2-1.55x Sonnet 5 medium, and the gap against sonnet/low and haiku is wider.
  - `explore` and `verify` now route to haiku (`ac-haiku`); `mechanical-edit`, `operate` and `subagent-worker` to sonnet/low (`ac-sonnet-low`). Haiku is limited to reads and checks: it validates, it does not operate.
  - `large-refactor` and `long-autonomous-run` go from opus/xhigh to opus/high (`ac-opus-high`). Last week's plan data: xhigh 17.7 units per spawn with 21% re-spawned, against high at 16.6 with 10%. `novel-design` and `critical-change` stay on opus/xhigh. Every other type is unchanged, in particular `bounded-feature`, `integration` and `debug-root-cause`.
  - The seven moved rows carry `trialVersion: 4`, `trialSince: 2026-10-02` and `reviewBy: 2026-10-16`. Their reason strings state the corrected cost; no shipped text claims opus/low costs the same as Sonnet.
  - `selfReview.types` narrows to `novel-design` and `critical-change` (a parity reviewer cost 9.85 plan units per spawn on xhigh against 3.78 on opus/medium). `large-refactor` and `long-autonomous-run` writers go back to a lead-routed review; the protocol text is regenerated into the rungs that still carry it.
- Haiku retirement is flag-driven. Anthropic says Haiku 4.5 retires "no sooner than" 2026-10-15, so `tiers.haiku.retiresAfter` now drives warnings only. The routing table falls back to `tiers.haiku.replacement` (sonnet/low) only when `tiers.haiku.retired` is true, which the operator sets after confirming haiku no longer resolves (`{"tiers":{"haiku":{"retired":true}}}` in the state dir's `model-tiers.json`). `retirement()` reports `pastDate` and `retired` separately. The scout's `model_retirement_approaching` signal keeps firing daily after the date until the flag is set, and says "set retired: true once haiku stops resolving". The `ac-haiku` description and body say the same. A tier flagged `retired: true` counts even if its `retiresAfter` is later removed. With the flag set on a machine, `--check-agent-descriptions` expects the swapped "Currently the default routing for" lists, so it reports expected drift there.
- The state-dir `model-tiers.json` now merges per tier, one level deep, so a one-key override such as `retired: true` keeps the rest of the shipped tier (it used to replace the whole tier).
- Fix: the delegation guard's block message and the inherit guard's example spawn no longer hard-code `ac-opus-low`; they name the rung the routing gives `subagent-worker` (the guard fires on execution work, which haiku does not do). `routedRung()` and the guard's common-route list now find haiku's rung (it has no effort). New tests assert the example's rung equals `recommend.mjs --type explore`.
- Tests: new `haiku-retired-flag.test.mjs` (no fall-back with the date passed and the flag unset; scout text; flag silences the warning). The route-golden live gate and the architecture differential now run on two clocks before the haiku date, because the vendored reference still retires by date. Regenerated: rung agent descriptions, `docs/ROUTING.md`, the recommend skill's task-type block.
- Takes effect after the plugin update and a session restart. The interim operator routing profile covering the five base types should be rolled back once this is installed.

## 0.29.22 — 2026-09-29

- Fix: claude.ai refused to register the plugin. It packages the plugin folder and requires exactly one `.claude-plugin/plugin.json`, and since 0.25.0 the folder held a second one: the `real-opt-fallback` benchmark fixture's own manifest. The fixture now keeps it at `bench/fixtures/real-opt-fallback/plugin-manifest.json`, and the task's `setup()` writes it to `src/.claude-plugin/plugin.json` in the sandbox. The sandbox is byte-identical to before, so its `task_fixture_sha256` is unchanged and earlier benchmark rows stay comparable.
- New test `tests/plugin-package-shape.test.mjs`: fails when the plugin's committable files (tracked, plus untracked and not ignored) include anything under a `.claude-plugin/` directory other than the root `plugin.json` (a nested `marketplace.json` included), or a top-level `bin` (directory or file), which claude.ai also refuses. `claude plugin validate --strict` accepts both, so it did not catch this.
- No hook or script behaviour changes; nothing to restart.

## 0.29.21 — 2026-09-28

- New: writer self-review protocol. `selfReview.types` in `config/model-tiers.json` names the task types whose writer reviews its own work: `novel-design`, `large-refactor`, `critical-change` and `long-autonomous-run`. The writer spawns one foreground parity reviewer (its own model and effort) and does one fix round before it reports. The protocol text is appended to the ladder rungs' agent definitions.
- For a nested review, the reviewer's `WRITER` is inferred from the caller (the spawning writer's model and effort), so the writer does not need to write a WRITER line.
- New deny: a reviewer that tries to spawn its own reviewer is blocked, so reviews do not recurse.
- Opt-out: a brief carrying `REVIEW: lead` skips the self-review; the lead reviews instead.
- `spawns.jsonl` rows carry three new fields: `parent_agent_id`, `self_review` and `caller_tool_use_id`.
- Fixes from the parity review of this feature (nested opus/xhigh review): all five should-fix items.
- Known limits: the recursion check looks only one level up; project and built-in agents carry the protocol only if their own definition says so; a warning when the reviewer-recursion guard goes inert is deferred to the card "Warn when the reviewer-recursion guard goes inert".
- Takes effect after the plugin update and a session restart.

## 0.29.20 — 2026-09-27

- Fix: the delegation guard now actually fires. It only acted on `agent_type === 'main'`, which real main-thread payloads never carry, so it never ran outside its tests. Main-thread detection is now shared (`hooks/lib/context.mjs`: `agent_id` absent means main thread) and used by the delegation guard, spawn-guard and runaway-notice.
- Behaviour change: `delegation_guard` is now `"off"` | `"warn"` | `"block"`, shipped default `warn`. Warn lets the call run and hands the model the instructions; block denies. Old booleans still read (`true` -> warn, `false` -> off; `"none"`/`"disabled"` read as off).
- New option `delegation_guard_scope`: `"attended"` (default) | `"all"`. Under `attended`, a call whose hook env has `CLAUDE_CODE_SESSION_ATTENDED` exactly `"0"` (claude -p, SDK, woken/dispatched and background workers) is neither counted nor blocked. New scout signal `attended_env_missing`: a day of counted calls never saw the variable.
- The delegation streak resets only on a main-thread Agent spawn or SendMessage that ran (PostToolUse), never on a denied spawn or a subagent's own.
- Agent, SendMessage, ToolSearch, AskUserQuestion, TaskStop and every `mcp__` tool are never counted or blocked.
- SECURITY: no hook returns permissionDecision `"allow"` any more. poll-guard, resume-guard and spawn-guard used to return it, skipping the permission prompt; their hints and autofills now carry no decision (`updatedInput` still applies), so spawns go through the normal permission flow. A new test enforces it.
- Stale-lock handling: the streak lock breaks a lock older than 3 s whoever owns it, and the streak file waits at most 1 s; stale sessions are pruned after 7 days.
- Takes effect after the plugin update and a session restart.

## 0.29.19 — 2026-09-27

- Spawn-time reviewer parity: a `code-review` brief can name its writer with a `WRITER: <model>/<effort>` or `WRITER: <agent-name>` line (also `opus xhigh`, `Claude Opus 5.5 at xhigh`, backticked or bold). The spawn guard compares the reviewer with that writer and WARNS when it is below; it does not block this release. A reviewer with no model inherits the writer's pair. The verdict names what it compared against: the writer, the F1 critical-review floor (opus/xhigh), or the parity route after floor F2 (fable is never a routing destination). An effort word that is not an effort level is reported as "not understood" and parity is checked on the model alone; a line read only in part never autofills a model.
- Code-review messages: a `TYPE: code-review` spawn with no WRITER line gets a note asking for one instead of a generic "no TYPE or WEIGHT" message. Fix: a writer-less review carrying a `WARRANT: weight N` was fit-denied against the grid with an empty route ("sends to . ..."); a WARRANT's weight no longer triggers that check. The premium-cap deny no longer says "run at sonnet"; it says how to route (add a TYPE, spawn a ladder rung, add a WRITER line, or the parity rung).
- Behaviour change: the premium fan-out cap no longer counts deliberate opus choices: a typed spawn whose route is opus, `ac-opus-*` rungs other than `ac-opus-max`, the project's own and user-level agent definitions that pin opus, and a reviewer matching its writer. It still counts fable, `ac-opus-max`, other plugins' agents, definitions named like a built-in, and unrouted opus. A spawn that inherits the lead's model is still not counted (`inherit_guard` covers that shape).
- `spawns.jsonl` rows carry `routed`: whether the spawn's model came from the routing table or a definition pin. The scout's unrouted-premium count reads it.
- New option `inherit_guard` (default `warn`, `block` available): flags a spawn that names no model and whose definition states neither model nor effort, so it silently runs on the lead's pair; `block` denies it under a premium lead. A TYPE the table knows, or a WEIGHT, lifts it; an unknown TYPE is named in the message.
- New runaway flag: at SubagentStop a worker past `runaway_turns` (default 300) or `runaway_usd` (default $40) is recorded, and the lead gets a notice on its next prompt or Agent result. Detection and deny behaviour elsewhere are unchanged.
- Project agents may declare `routingType:` in frontmatter; the drift check compares the agent's model/effort with that task type's route, and counts reviewers below their writer's parity.
- New scout signals: `session_churn` (correction-heavy sessions, harvested offline by `transcript-harvest.mjs --churn`; flagged when the harvest is stale), `inherited_effort_spawns`, `project_agent_drift` and `runaway_spawns`.
- Eval canaries are keyed by task type (`evals/route-<type>/`); their graders are generated from the routing table by `scripts/sync-eval-graders.mjs`, and the suite fails when one is stale.
- Fix: the compaction advisor's plan-usage figure. Opus plan usage is its tokens priced at Sonnet rates x 1.5, not API dollars x 0.75.
- Fix: namegate autofilled names always match the Agent tool's name pattern (`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`). A dotted description ("release 0.29.19") or a project directory starting with `_` or `.` produced a name the tool rejected; uniqueness suffixes are checked too, falling back to `worker-<suffix>`.
- Takes effect after the plugin update and a session restart.

## 0.29.18 — 2026-09-27

- Behaviour change (routing trial v3, operator-approved amendment): `bounded-feature` and `debug-root-cause` now route to opus/medium (`ac-opus-medium`, was opus/low), and `large-refactor` and `novel-design` to opus/xhigh (`ac-opus-xhigh`, was opus/high). Nothing routes to max. Every other route is unchanged.
  - Why: an operator-local live study (789 real subagent spawns, 2026-09-21 to 09-27), a hard architecture benchmark task and Artificial Analysis. Low to medium is Opus 5.5's largest cheap capability step (+9 index points; Terminal-Bench 0.31 to 0.53), and opus/low passed the hard task's hidden tests only 2/4. Only xhigh passed the subtle-rule architecture task 4/4 and was perfect on both the hidden tests and the design judge; max adds +2 index points over xhigh for 1.73x the cost.
  - Cost: about $1 more per bounded-feature spawn (opus/low averaged about $1.29); about 2x high for the xhigh rows.
  - The four moved rows carry `trialVersion: 3`, `trialSince: 2026-09-27` and `reviewBy: 2026-10-04`, so their review sees a week of data. Every other trial row still reviews on 2026-09-30.
- Corrected the cost claim on the rows that stay on opus/low (`explore`, `mechanical-edit`, `subagent-worker`, `verify`, `operate`): real-world tasks measured Opus 5.5 low at 1.05-1.53x Sonnet 5 medium at API prices (median 1.28x), so it is not cheaper than Sonnet. Its case is capability (Artificial Analysis index 42 vs 28).
- Reviewer parity is unchanged: `recommend` and `evaluate` size a reviewer to the writer's model and effort, so a writer at xhigh gets an xhigh-or-above reviewer. `docs/ROUTING.md` now shows the live review evidence (xhigh reviews clean 26/26 vs 18/21 at high, suggestive, p≈0.08). Spawn-time parity enforcement is not implemented yet; the spawn guard still checks only the critical-change floor for a review.
- The routing eval canaries are renamed to `debug-routes-opus-medium` and `architecture-routes-opus-xhigh`, and expect the new routes.
- Takes effect after the plugin update and a session restart.

## 0.29.17 — 2026-09-26

- Behaviour change: `ac-opus-medium`, `ac-opus-high`, `ac-opus-xhigh` and `ac-opus-max` now use a 1-hour prompt cache (`experimental.cacheTtl: "1h"` in their generated frontmatter, from `config/model-tiers.json` `ladder[].cacheTtl`). `ac-opus-low` and every sonnet/haiku rung stay on the 5-minute default.
  - Why: architecture and review work on these rungs waits on long tool calls inside a task, and the measured 1h saving came from long-lived Opus architects/reviewers.
  - Takes effect after the plugin update and a session restart; an already-running session keeps the definitions it loaded.
- Resume doctrine: these four rungs stay warm for up to an hour between turns, so resuming one within that hour is cheap; the others still go cold after 5 minutes.
- `routing-table.mjs --check-agent-descriptions` / `--sync-agent-descriptions` also check and generate that `experimental.cacheTtl` block (new `cache-ttl-drift` problem). `docs/ROUTING.md`'s effort-ladder table has a Cache TTL column.
- The agent-defs check and the `cache-ttl.mjs` verdict treat these four rungs as intended: the check no longer flags them, and the verdict lists a rung already on 1h as "already on ... (no action needed)" instead of recommending it again. The per-rung data floor still applies first.

## 0.29.16 — 2026-09-26

- Behaviour change: `cache-ttl.mjs` totals and `audit --only cache-ttl` now exclude experiment projects by default — the benchmark projects plus any project inside the system temp dir (a real repo merely named like `temp-tools` is not excluded). Both outputs say how many projects were excluded; `--include-experiments` counts them.
- `cache-ttl.mjs` has a per-rung table: each rung's 5-60 min gaps split by what connected them (message, tool result, meta i.e. harness-injected, other), with resume-after-idle rewrite counts and sample sizes.
  - Each gap kind shows its contribution to the 1h net saving and its share of it. A no-saving baseline (the 2x write premium with no gap credited) is shown; the contributions sum to the overall saving minus the baseline.
  - Only the rung's overall line gets a verdict (PAYS / COSTS / NEUTRAL / TOO LITTLE DATA); a rung below 10 files, 500 requests or 30 gaps of 5-60 min reads TOO LITTLE DATA.
- The per-agent `experimental: { cacheTtl: "1h" }` recommendation no longer names an agent whose rung is below that data floor; such agents are listed as "too little data" instead.

## 0.29.15 — 2026-09-26

- Added the `compact_window_drift` scout signal. It fires when the recommended global auto-compact window moves more than `compact_window_drift_pct` (default 20; invalid values fall back to 20) from the anchored full-read recommendation, then re-anchors, so it fires once per material move.
  - Only full reads are recorded; a partial read never touches the history. The detector reads only the history file (no transcript scan).
  - The history is numbers-only, capped at 90 entries, and written atomically with a mirror copy. A corrupt file is kept aside (`.corrupt-<time>`) with a warning rather than reset, and the scout's anchor update no longer drops a concurrent advisor entry.

## 0.29.14 — 2026-09-26

- Added `scripts/cache-advisor.mjs`, the break-even auto-compact window advisor. It finds the window that costs least for each model, and the one value for your model mix, from a replay of your own transcripts. Benchmark transcripts are excluded from real traffic.
  - It shows a 1% and a 5% band, the same result with the rework term off, a closed-form cross-check and a fit check.
  - It prints the recommendation as the value to type: `/autocompact 275k`, or the settings.json integer `275000`. A window W set this way compacts at about W − 33K.
  - It also shows where each model's cache money goes and the cold first-request cost of each subagent type.
  - Dollar figures are API list price. It is advice only and never writes settings.json.
- The advisor reports the window Claude Code actually applies, resolved the way Claude Code does: the environment variable first, then managed, local project, shared project and user settings. A settings value must be an integer from 100000 to 1000000; anything else (for example the string `"400k"`) is silently ignored by Claude Code and the default applies. The advisor warns loudly when a value you configured is ignored.
- Added the `cache-advisor` audit check. Its reading is bounded by the new `cache_advisor_max_ms` option (20 s by default, newest files first).
  - It warns when the window in effect costs more than 5% above the cheapest, or when a configured value is ignored.
  - A read cut short by the time budget is labelled PARTIAL with what it covers, and never replaces a saved full-read summary.
- `/ac recommend` now prints an `auto-compact:` line quoting the last advisor run for the model the alias resolves to, with the run's date and whether it was a full or partial read.
- Added `config/compaction.json`: context windows, default auto-compact points (about 967K on 1M models, about 167K on 200K models) and the 33K compaction reserve, with sources.

## 0.29.13 — 2026-09-26

- Added the polling-wakes guard (cache-advisor guard b), a PreToolUse hook on ScheduleWakeup and Monitor. It is advisory only and never blocks. It names the doctrine "one completion wait, never per-item wakes" when recent wakes look like a short-interval poll producing no new work:
  - ScheduleWakeup: a streak of at least `poll_guard_noop_streak` (default 2) `noop` wakes at or below `poll_guard_short_delay_seconds` (default 600). The hint fires only while harness-tracked background work (a background Agent/subagent, Bash/PowerShell or Monitor call) is still in flight; polling external state the harness cannot track, such as CI or a merge gate, is left alone.
  - Monitor: at least `poll_guard_monitor_rearm_streak` (default 2) re-arms of the identical watch. A re-arm counts only if it happens before the previous arm could have timed out, and only when that arm's `timeout_ms` was at or below `poll_guard_monitor_short_timeout_ms` (default 600000); re-arming a watch after it naturally expired is not flagged.
  Kill switch: `poll_guard: false`. `poll_guard_tail_bytes` (default 131072) bounds how much of the transcript it reads.
- Added the standing rule `poll-guard-doctrine` (session start). Seven rules now ship built in.
- Added `scripts/poll-guard-report.mjs`, a read-only report of polling-wake episodes (wake count and context re-read size) from your own transcripts. A continuous escalating watch is reported as one episode.

## 0.29.12 — 2026-09-26

- Added the resume guard, a PreToolUse hook on SendMessage. It is advisory only and never blocks. It speaks up when all of these hold:
  - the target is a background subagent this session spawned;
  - the target's own last activity is older than the cache TTL that applied to it;
  - the target's last context was at least `resume_guard_min_tokens` (default 50000).
  It then names the doctrine (resume only while the cache is warm; otherwise spawn fresh from a file handoff) and estimates the rewrite size. The TTL comes from the last record in the target's transcript that actually wrote a split cache entry (1h or 5m bucket); if there is none, from the target's agent definition `experimental.cacheTtl`; else 5m. A turn that only read the cache no longer hides a 1h TTL. Kill switch: `resume_guard: false`.
- Added the standing rule `resume-doctrine` (session start). It states the same doctrine for cases the hook cannot see, such as a peer in another session. Six rules now ship built in.
- Added to `scripts/transcript-report.mjs`'s `resumeAfterIdle`: `idleExpiryRewriteTokens`, `idleExpiryRewriteUsd` and `idleExpiryUnpricedTokens`, priced the same way as every other dollar figure in that report, with tests.

## 0.29.11 — 2026-09-25

- Added `scripts/transcript-report.mjs`, a read-only report of transcript tokens. It shows:
  - price-derived cost;
  - compactions;
  - the gap between requests, split by what connected them (tool result, prompt, message from another agent, harness record) and the cache TTL that applied, with each rewrite's cause (cache expired while idle, prompt prefix changed, compaction);
  - the resumes after idle;
  - the spawn baseline per subagent type;
  - context growth.
  `--json` gives the full object. `--max-ms` reads the newest transcripts first and reports how many it skipped.
- Added `scripts/lib/transcripts.mjs`, the one transcript reader. cache-ttl, transcript-harvest, the telemetry-coverage check and the model-mismatch check all read through it. Its dedup rules are written down and tested.
- Changed (behaviour): cache-ttl's main-session request count drops. It used to count three things wrongly:
  - a request re-logged later in the same transcript counted as an extra request with a negative gap;
  - a request copied into a resumed or forked transcript counted once per copy;
  - a request with no prompt or tool result of its own reused the previous one's start time.
  Within-file re-logs and cross-file copies are now counted once. On one measured 30-day window, 26,815 main-session requests became 25,364; subagent figures were unchanged. A copied request now belongs to its original transcript and carries the largest usage of any copy.
- Changed (behaviour): transcript-harvest now fills trigger and token counts for compaction summaries it used to leave empty (attachment records sitting between a compaction boundary and its summary).
- Fixed: a transcript that starts with a UTF-8 byte-order mark no longer loses its first record.
- Added prices for claude-opus-4-7 ($5 in / $25 out) and claude-sonnet-4-6 ($3 / $15), both at 0.1x cache read, from a live read of Anthropic's pricing page on 2026-09-25 (provenance in `config/model-pricing.json`). Their requests were previously left out of every cost total.
- Pricing moved to `scripts/lib/pricing.mjs`. cache-ttl.mjs re-exports it, so its API is unchanged.

## 0.29.10 — 2026-09-25

- Added: optional "Compact instructions" block for CLAUDE.md (`scripts/install-compact-instructions.mjs`, offered by `/ac setup`, which shows the exact block and asks first). It tells automatic compaction to keep the current task, open decisions, file paths and branches, and where the session's handoff/state file lives. Flags `--print`, `--status`, `--dry-run`, `--uninstall`, `--force`, `--target`. Defaults to the user-level CLAUDE.md and says plainly that the docs describe the project-root CLAUDE.md (`--target <repo>/CLAUDE.md`). Install then uninstall restores the file byte for byte, and removes it if install created it. No PreCompact hook ships: per the hooks docs a PreCompact hook can only block compaction, not steer the summary.
- Changed: the opt-in installers (compact instructions, and 0.29.8's re-inject hook) name their backups `<file>.bak-agent-companion-<timestamp>` and keep only the newest 3 of those; any other backup, including plain `.bak-<timestamp>` files written by 0.29.8, is never touched. They check the target is writable before backing up, and do nothing when imported.

## 0.29.9 — 2026-09-25

A background worker spawned from the main session with no name now gets one.
When a main-session Agent spawn sets `run_in_background: true` and gives no
`name`, the spawn guard fills one in: `<project>-<type>-<slug>`, unique within
the session, and never `main` or `team-lead`. To turn autofill off, set the
plugin option `namegate_autofill` to false (you then get only an advisory);
`namegate` set to false turns the gate off entirely. Only spawns that set
`run_in_background: true` explicitly are affected; a spawn with no
`run_in_background` field, a foreground spawn, a named spawn, and a spawn from
inside a subagent are left alone.

### Spawns
- Added Gate 4, "namegate". A main-session spawn with `run_in_background: true` and no `name` gets an advisory (never a block); by default the guard also sets a unique `<project>-<type>-<slug>` name via `updatedInput` (sanitised to `[A-Za-z0-9._-]`, at most 60 characters) and adds a short note to the worker's brief naming the worker, `main` as its lead, and this session's other already-named workers as peers. The harness was shown to honour the rewritten name by a live probe outside this repo. New options `namegate` and `namegate_autofill` (both default on). New `spawns.jsonl` fields: `gate4_applicable`, `gate4_action`, `name_autofilled`, `name_effective`.
- Each autofilled name is reserved atomically per (session, name) with an exclusive-create marker under the plugin state directory (`namegate-names/`, swept after 24 hours), so concurrent background spawns in one message never get the same name. If the state directory is unusable it falls back to an unreserved unique pick. Reserved addressing names (`main`, `team-lead`, compared case-insensitively) are never chosen.
- Fixed: Gate 3 (shared-tree notice) no longer fires for a spawn that namegate just gave a name.

## 0.29.8 — 2026-09-25

`/ac setup` can now install an optional hook that restores a session's saved
state after compaction.

### Added
- Optional compaction re-inject hook. `/ac setup` offers `scripts/install-reinject-hook.mjs`, which installs a user-level SessionStart (matcher `compact`) hook that re-injects the session's saved state (the session scratchpad's SESSION-STATE.md, else HANDOFF.md) after compaction. It finds the scratchpad through the hook input's transcript_path, caps injected state at 9,500 characters (under Claude Code's 10,000-character hook context cap) keeping the end, and never splits a surrogate pair. It is never auto-installed; the installer refuses when an equivalent hook is already configured (user settings.json or settings.local.json, matched by name), refuses to rewrite a wrong-shaped settings.json, and `--uninstall` / `--status` manage it.

## 0.29.7 — 2026-09-25

Memory-vault git commands no longer read git configuration from outside the
vault, apart from a few of your settings that read-only lookups pass on, and
ignore inherited variables that named a program for git to run. The
`copyable-prompt` rule fires when you ask for a prompt, not whenever a message
mentions one.

### Memory vault
- The vault's git housekeeping now finishes before a sync lets go of its lock, so it can no longer run on into the next sync. Automatic housekeeping is still on.
- Memory-vault git commands, reads and writes alike, no longer read git configuration from outside the vault, apart from the settings lookups described in the next item.
  - Each command runs with GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM set to the null device (NUL on Windows, /dev/null elsewhere), GIT_CONFIG_NOSYSTEM=1 and GIT_ATTR_NOSYSTEM=1, and HOME and XDG_CONFIG_HOME set to the null device, however an inherited name is capitalised.
  - As in 0.29.1, inherited GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n, GIT_TEMPLATE_DIR, GIT_DIR and the other repository-locating variables, and GIT_AUTHOR_*/GIT_COMMITTER_* are ignored.
  - Inherited GIT_ATTR_SOURCE and GIT_EXEC_PATH, and on Windows GIT_REDIRECT_STDIN, GIT_REDIRECT_STDOUT, GIT_REDIRECT_STDERR and GIT_ASK_YESNO, are now ignored by every git command the vault runs, lookups included. git uses its own programs instead of the ones in an inherited GIT_EXEC_PATH, which git itself sets for every hook it runs.
  - A parent process can no longer inject a setting or a program into a vault command through any of these. Examples: an excludes file that left memory files out of the backup; a filter program that ran on every sync and on `memory-vault status`; an attributes tree under which a CRLF memory file was stored as LF; a redirect that sent git's output to a file outside the vault; a `git` in an inherited GIT_EXEC_PATH that ran on every vault commit; a GIT_ASK_YESNO program that ran over and over, and kept a sync waiting, while a file in the vault's .git was held open.
- The vault still uses a few of your own git settings. They come from one read-only `git config` lookup per run, plus one read-only `git rev-parse` when that lookup finds a system or global safe.directory entry. Each lookup has a 15-second timeout, and the values are passed to git with -c:
  - core.autocrlf, core.eol, core.safecrlf and core.quotepath, so line endings and the file names in commit messages come out as before;
  - whether your own git trusts the vault. The `git rev-parse` runs in the vault with the environment 0.29.1's vault commands had (less the variables named above), so git itself checks the vault's owner against your safe.directory entries, exactly as those commands did. A vault it trusts is then trusted by every vault command through one `-c safe.directory=` entry naming the vault, however many entries your config has; a vault it refuses is refused. So an entry inside an `includeIf "gitdir:…"` or `"onbranch:…"` block does not count, and `~` and `~/…` entries are expanded against your home directory, because that is what git does.

    A vault owned by another account is trusted or refused as it was in 0.29.1.
  - user.name and user.email, used for a commit only when the vault's own config sets none. Failing those, git's EMAIL variable is used, and then the vault's built-in identity.

  The lookups read your config through HOME, XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM, as 0.29.1's vault commands did, and take only these values. Nothing is written into the vault's config. core.longpaths=true is now always passed.
- Your global and system author.name, author.email, committer.name and committer.email no longer change the author or committer of vault commits. In 0.29.1 they did, even when the vault's own user.email was set. user.useConfigOnly no longer stops a vault commit from using git's EMAIL variable.
- Your global excludes and attributes files no longer apply to the memory vault. That covers:
  - core.excludesFile and core.attributesFile from your global or system config;
  - git's default per-user ignore and attributes files ($XDG_CONFIG_HOME/git/ignore and git/attributes, or ~/.config/git/ when XDG_CONFIG_HOME is unset);
  - the system gitattributes file.

  A vault may now back up memory files those rules used to leave out, and the next sync commits them. Other global settings no longer affect vault commands either. For example, a global status.showUntrackedFiles=no no longer hides untracked files from `memory-vault status`.
- If the `git config` lookup fails or times out (for example, your global config file cannot be parsed), a vault whose .gitattributes is not the plugin's `* -text` refuses to commit, so it never stores bytes under line-ending settings it could not read. A vault with the plugin's own .gitattributes keeps syncing. If the `git rev-parse` lookup fails or times out, no safe.directory entry is passed on: a vault owned by another account is refused, and one you own is unaffected.

### Standing rules
- The built-in `copyable-prompt` rule now fires when a message asks for a prompt in one of the ways it recognises: a verb such as write, draft, craft, prepare, make, give, compose, generate or "send me", or "I need", "I'd like" (with any apostrophe, so "I’d like" too) or "can I get", followed within a few words by "prompt". Examples: "write me a prompt", "make me a prompt", "draft a prompt for the reviewer", "can I get a prompt", "I'd like a prompt for the reviewer", "rewrite this prompt". It also fires on a message that opens with "a prompt for …", and on "write me a brief for …".
  - It no longer fires when a message only mentions a prompt, as in "the prompt field is empty", "Prompt for confirmation before running migrations", "the CLI shows a prompt for the password" or "I get a UAC prompt every time I run the installer".
  - It no longer fires on a mention of a brief, such as "the brief for the builder was too long".
- User-prompt standing rules now ignore the text inside `<teammate-message>`, `<command-message>`, `<command-name>`, `<command-args>`, `<local-command-stdout>` and `<local-command-caveat>` blocks, as they already ignored `<system-reminder>` blocks. A teammate's message, a slash command's arguments and a command's output no longer trigger them. A wrapper tag name you type in your own message with no ">" after it, as in "the <command-args flag is ignored", no longer hides the rest of the message when a real block follows it.
- Removing those blocks now takes time linear in the message length. A 1 MB message of nested blocks used to take up to about 30 seconds in the UserPromptSubmit hook; it now takes milliseconds.

### Known limits
- On Windows, when a lookup times out (for example, your git config includes a named pipe that never answers) and `git` on your PATH is Git for Windows' `cmd\git.exe` launcher, the launcher is stopped but the real git it started keeps running until the include answers. It is one of the read-only lookups: it takes no lock, writes nothing into the vault and does not block the next sync, but while it runs the vault directory cannot be renamed or deleted. Stopping the real git on a timeout is follow-up work.
- When git refuses a vault owned by another account, the refusal says the vault "has no git repository of its own" and shows git's command line, not that ownership was the reason. 0.29.1 said the same.
- `copyable-prompt` still fires on a few messages that are not asking for a prompt, such as "overwrite the prompt file", "decompose the prompt into steps", "can I get a prompt to confirm deletes?" and "the prompt says to write it in Rust".
- An inherited GIT_DEFAULT_HASH still makes a new vault use SHA-256, and GIT_LITERAL_PATHSPECS and GIT_ICASE_PATHSPECS set together make a sync fail, as in 0.29.1.

## 0.29.6 — 2026-09-25

A session-start check names the exact recovery steps when the ladder is
broken or a stale copy is loaded. The scout tells a stale copy from a session
that was simply left open. Ladder spawns take model and effort from the rung.

### Ladder check
- Added a session-start ladder check. It names the exact recovery steps when an `ac-*` agent file is missing or broken, or when a session loaded a copy older than the install for its scope: an orphaned plugin-cache copy, or an older copy from outside the cache such as a desktop app bundle. It stays quiet after a normal update, across projects, for a newer dev checkout, and on `/resume` inside a running session.
- An in-process `/resume` is recognised by the SessionEnd "resume" the same process raises just before it. A fresh `claude --resume` that gets an earlier process's id is treated as a fresh load and no longer gets a false "updated after this session loaded" notice.
- When a ladder agent can't be spawned, an opt-in fallback (`node scripts/install-ladder-agents.mjs --yes`, never automatic) registers the ladder as user-level agent definitions. It rejects malformed arguments and never deletes anything outside the agents folder.

### Scout
- The daily scout's version check now reports two different things:
  - `stale_copy_loaded` (high): a session loaded after a newer agent-companion was installed, yet runs the older guard, so it loaded a stale copy. Remedy: remove the stale agent-companion entry in the desktop plugin manager, `/reload-plugins`, and verify with a trivial ladder spawn.
  - `session_outdated` (low, informational): a session loaded before the latest update and still runs the version installed then. Remedy: restart or `/reload-plugins` that session. It is shown only for sessions loaded at least 24 hours that have missed two or more updates.
  - A session left open across updates is never reported as a stale copy. Sessions whose load time is unknown are reported only as a count ("N sessions with unknown load time"), with no remedy.
- The 2026-09-24 stale-copy incident itself would NOT have been flagged by this release. Its 0.22.0 guard recorded no load time this version trusts, so the scout shows it only as "4 sessions with unknown load time". Future stale copies are caught: guards from this release on record their version and load time, and a stale copy is flagged whenever its session's load time is known (`CLAUDE_PID`, or self-update on).
- Rows from guards older than 0.29.0 are dated by the fields they carry (a row without `effective_effort` comes from a guard older than 0.23.0) and are judged against the user-scope install.
- `plugin_version_behind` compares against the latest available release, not whichever checkout ran the scout. The scout no longer reports the ladder's own agent types as unknown.

### Spawns
- Ladder spawns (`agent-companion:ac-*`) now read model and effort from the rung's own file. They no longer draw a false "no effort stated" note, and no routing model is written over the rung.
- When best-fit autofill picks a model for a general-purpose spawn, it now also switches the spawn to the matching ladder agent so effort is pinned. It does this only once a ladder agent has started in that session; otherwise it says which rung to use. The `fit_autofill_ladder` option turns this off.
  - If the harness runs a switched spawn as its original type anyway, the guard records that and stops switching for the rest of the session. A start is tied to a switch only when that is certain: never for a plain spawn of the same type in the same fan-out, and never for a worker continued with SendMessage.
- A repeated SubagentStart (a worker resumed with SendMessage) no longer counts toward premium_cap.
- Spawn advisories now call out a non-ladder worker given an explicit model different from the lead's own, which silently inherits the session's effort.
- `ac-opus-low`'s description no longer calls opus/low "rare". Agent descriptions are generated from the routing config and checked against every rung, including new or renamed ones (`node scripts/routing-table.mjs --check-agent-descriptions`); `ac-haiku`'s retirement notice comes from the config.

### Known limits
- Guards from 0.29.0 through 0.29.5 write no version stamp, so their rows are never checked, including a stale copy only one release behind.
- A stale copy one update behind, in a session that loaded before that update, is recognised only while the plugin cache still shows its version was replaced before the session loaded.
- Ignored-switch detection needs the session to have recorded spawns for 3 minutes; a switch inside that window is never judged, and switching carries on (the quiet side).
- With `spawn_telemetry` off, an agent that started before the session was armed and is continued during a pending switch, 3 or more minutes after arming, is not recognised as a repeat start.

## 0.29.5 — 2026-09-25

The pre-push gate scans every pushed commit and every pushed ref name for
leaks and private names, on every branch, before anything leaves the
machine. ci-local reports held and flaky tests exactly.

### Pre-push gate
- The pre-push gate now scans every commit you push, on every branch including `wip/` and `backup/` branches, and the name of every branch and tag you push (the local name as well as the remote one), for leaks and for names on your private denylist (`~/.claude/agent-companion/config/private-names.txt`). It checks what each commit adds, its message and any new paths. Binary files, files marked `-diff` and UTF-16 files are scanned too. So is text behind JSON or JavaScript escapes (`\n`, `\uXXXX`) or URL percent-encoding (`%2F`). When the scan finds something, it blocks the push and shows the commit and where the problem is, never the matched text. A printed path or ref name has each match replaced by `[redacted]`; one that can't be cleaned that way (for example, a name split by an invalid UTF-8 byte) is shown as `[redacted path]` or `[redacted ref]`.
- A commit is skipped only when the remote you are pushing to already has it: it is reachable from the tips git reports for the refs you push, or from that remote's own remote-tracking refs that it still advertises, checked with at most one `git ls-remote` per push. So merging that remote's `main` doesn't block on `main`'s own history while your remote-tracking refs are current. Commits that only another remote, a hand-made ref or a stale tracking ref has are scanned. A tracking ref is stale when the remote no longer advertises its commit: the branch was deleted or rewritten, or has moved on since your last fetch. If that makes a push re-scan history that is already public, run `git fetch --prune` and push again. If `git ls-remote` fails, or gives no answer within 30 seconds, a warning says so and more history is scanned. A push to a URL rather than to a named remote trusts only the tips git reports.
- `git replace` and `.git/info/grafts` don't change what the gate scans: it reads the commits the push actually sends.
- A denylist entry matches case-insensitively on word boundaries, including inside camelCase and next to digits: `ann` matches `getAnnName` and `ann2`, but not `annotation`. An entry starting `re:` is a regex.
- Denylist lines may end in LF, CRLF, CR alone, U+2028 or U+2029. A denylist file that exists but can't be used blocks the push instead of being ignored: a directory, an unreadable file, a file saved as UTF-16, invalid UTF-8, a `re:` entry that isn't a valid regex or that matches empty text, or an entry with a control character inside it, such as a TAB. The message says what is wrong (for a bad entry, its line number), never what the file contains. A missing denylist only warns, and the warning shows its location as `~/...` or through the variable that set it, never your expanded home directory.
- A file over 16 MiB (`PUSH_SCAN_MAX_FILE_BYTES` changes this) is not scanned. A warning names it as "not scanned (size)", its path is still checked, and the push goes on.
- A compressed file (a zip such as `.docx`, gzip, bzip2, xz, zstd, 7z, a PNG with compressed text, or a PDF with filtered streams) is scanned only as raw bytes. A "compressed content not scanned" warning names it, and the push goes on.
- `.githooks/pre-push` passes git's remote name and URL on to `ci-local.mjs --pre-push-hook`. A custom hook that calls `--pre-push-hook` without them gets the strictest boundary: only the tips git reports count as already public.
- Known limits: compressed content is not inflated; a name right next to a CJK, kana, Thai or Arabic letter, a combining mark or an invisible character is not matched (so a ref named that way is pushed and printed); an annotated tag's message and a ref to a blob or tree are not scanned; matching is per line, so an entry split across a line break is missed; homoglyphs are not normalised and UTF-32 is not decoded; ci-local's temp-dir warnings and a crash on a `main` or `release/**` push can print your home path, and on a push that runs the suites, leak-check prints the text of what it finds in the working tree, untracked files included.

### Test runner (ci-local)
- Held (`todo`) tests are no longer shown as failures. Each suite's summary now reads `pass N · fail N · todo N · skipped N`.
- A test file that fails is re-run once on its own. If it then passes, it is reported loudly as "flaky on isolated re-run". This does not block a local run or an ordinary push, but it does fail `--ci-parity` and pushes to `main` or `release/**` branches.
- `ci-local` runs at most half your CPU count of test files at once, from 1 up to 8. Set `CI_LOCAL_TEST_CONCURRENCY` to change it.
- `scripts/setup-hooks.mjs` sets the hook path in the repository you run it in, even when it is launched from inside another git process.

## 0.29.4 — 2026-09-25

The memory nudge finds a worktree's main repository without `git`, and says
so plainly when it can't. The routing-profile timing check leaves the test
gate.

### Memory
- Fixed: in a git worktree, a spawned subagent's memory nudge no longer needs `git` to find the worktree's main repository, so a slow or unavailable `git` can't make it report "no memory here". When a linked worktree's main repository genuinely can't be found, the nudge now says "memory scope unresolved (git unavailable)" instead of "0 here", and `memory-search --here` warns. Submodules, bare-repo worktrees and `--separate-git-dir` checkouts behave as before.

### Tests
- Changed: the routing-profile timing check is no longer part of the test gate. Run it on demand with `AGENT_COMPANION_PERF=1` (see CONTRIBUTING.md).

## 0.29.3 — 2026-09-25

Skills stop hard-coding routing answers and point at the routing config and
the `ac-*` ladder agents instead.

### Skills
- evaluate, recommend (prose), calibration-scout and audit now take tiers, models and effort from the routing config (`config/model-tiers.json` via `recommend.mjs`) instead of hard-coding them, and tell you to spawn the matching ladder agent (`agent-companion:ac-<model>-<effort>`) so the routed effort is pinned rather than inherited from the lead. evaluate now always passes `--effort`, and notes that the spawn guard's autofill sets the model only. calibration-scout no longer lists the eval suite's expected routes. evaluate notes that `haiku` retires on 2026-10-15.

## 0.29.2 — 2026-09-25

The `integration` routing trial moves to opus/medium, and a new floor, F6,
keeps architecture-class task types off opus/low.

### Routing
- The `integration` trial moves from opus/high to opus/medium, on an operator decision that is reviewed on 2026-09-30. The trial row carries its own F5 waiver, so the elevated-consequence effort floor stays at high for every other route. `large-refactor` and `novel-design` stay at opus/high, and `critical-change` stays at opus/xhigh (F1).
- A shipped routing-trial row can now carry the same F5 waiver a routing-profile row already could (`waivesFloor: "elevated"` with `source: "operator-observed"`). The waiver covers only that row's task type. `integration` is the only trial row that carries one, and a test pins that.
- New floor F6: an architecture-class task type (`integration`, `large-refactor`, `novel-design`, `critical-change`) never resolves to opus/low, and no F5 waiver gets around it. At the trial and grid layers F6 raises the effort to medium. A routing-profile row naming opus/low for one of these types is refused by `routing-profile set` and ignored if hand-edited; only that row is skipped, and the rest of the profile still applies.
- A local task type in a routing profile can set `architectureClass: true` to get the same F6 protection. Any value other than true, false or null makes the type invalid.
- `docs/ROUTING.md` and the recommend skill's task-type block are regenerated. `docs/ROUTING-RATIONALE.md` now describes F6, trial-row waivers, and why integration sits at medium.

## 0.29.1 — 2026-09-24

An incident fix for the memory vault, hardening for the spawn guard's locks
and brief parsing, a new `main_ci_red` scout signal, and benchmark evidence
families that never pool real and synthetic results.

### Memory vault (incident fix, 2026-09-24)
- Every vault git call strips the repo-locating GIT_* variables (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_COMMON_DIR, GIT_OBJECT_DIRECTORY and the others), matched case-insensitively. The bug: an inherited GIT_DIR made `git init` re-initialise the project's own .git with `core.bare=true` and a vault identity, which broke every worktree.
- `ensureInit` refuses any target inside an existing repo, work tree, .git or bare repo, and writes nothing. The location is checked before any write, on sync, init and status.
- A vault's .git must be a real directory, not a junction or symlink, and must not contain `commondir`.
- A marker is honoured only if the vault's history is rooted in "memory-vault: initialize". A changed or unset user.email is still accepted, with a note.
- A refusal never advises deleting a directory that holds commits or files; it says to move it aside instead.
- A half-made vault (marker present, no commits) is finished rather than refused.
- Vault commits are never signed and never run hooks: hooksPath is overridden, `--template=` is set, fsmonitor is off, and inherited GIT_CONFIG_* and author/committer env are ignored.
- New `AGENT_COMPANION_VAULT_DIR` moves the vault only. It must be an absolute path and must not overlap the state root. Set it persistently, so the scout and the drift check see it too.
- On Windows, vault paths over 246 characters are refused up front (Git for Windows' MAX_PATH limit).
- `status` is read-only: its guards run first, it uses `--no-optional-locks`, and a refused vault makes `status` exit 1 and the drift check fail.
- Test and gate git spawns strip the repo-locating GIT_* variables too: leak-check parity, bench hidden tests, the canary and the publication sweep.

### Spawn guard and locks
- Stale-lock breaking is serialised, so racing waiters never both hold the lock.
- A future-dated lock, or one that isn't a regular file, no longer blocks until timeout.
- Crash debris is swept only when its owner process is dead.
- Transitional: while upgrading, a 0.29.0 helper racing a 0.29.1 helper can still overlap once.
- Brief declarations ignore HTML comments and read nested list items. A BOM, NBSP or zero-width character before a header is normalised. A declaration-shaped line right after a quote still counts.
- The guard loads the premium window only for premium spawns, which makes every other spawn faster.
- Routing profile store: the depth scan is iterative, so huge strings no longer cause a RangeError; adopted external edits are validated. A grammar error in the routing table is fixed.
- Haiku retirement (2026-10-15): `ac-haiku` is marked RETIRING, with sonnet/low as the fallback. After that date, advice and audit text no longer name haiku.

### Scout
- New `main_ci_red` signal, controlled by `ci_status_signal` (default on). Using `gh`, it flags a default branch whose latest completed CI run is red. Suggestion-only.
- Scope is the current project plus known-public repos. It shows as a cache-only SessionStart note and stays silent without `gh`. A `default_branch` lookup that answers "null" or nothing counts as no answer.

### Benchmark
- Evidence families: every row and summary carries `evidence_family` (real, synthetic or unknown) plus a finer label.
- Summaries, estimates and cost comparisons never pool families. Cost indices compare only within the same fine family, and unknown rows never feed estimates.
- External harnesses can label their tasks via `task.evidenceFamily`, `--evidence-family` (on `scripts/benchmark.mjs` and on the runner), or `AGENT_COMPANION_BENCH_EVIDENCE_FAMILY`.
- Historical rows can be labelled through a local mapping file at `<stateRoot>/config/evidence-families.json`.
- An unknown label is rejected before any spend, and a real pack can't claim a synthetic label. The unrecognized-legacy-label warning prints once per label per process, not once per rebuilt summary.
- Estimates use `cost_usd`, because price-weighted token indices understated Opus. They draw on local history keyed by fine family.
- Judge-vote cost comes from local history; otherwise a measured $0.81 per vote at fable/high, scaled by tier.
- Judge diffs are git-based: a small change to a large file stays small, and output is ordered source, then tests, then docs, and capped.
- The judge prompt goes via stdin, which fixes ENAMETOOLONG on Windows.
- The judge allows xhigh, and its effort is at least the author's, applied per cell: calibration, votes and the `judge_effort` column all use the raised effort.
- Docs: the judge is a design-quality signal only, never a correctness check.
- New `docs/ROUTING-RATIONALE.md` explains why the routing table is shaped the way it is.

### Fixes
- Standing rules: a `user-prompt` rule matches only the user's own text. Cross-session-message, task-notification, agent-message and system-reminder blocks are stripped first, so a turn carrying only those no longer fires "The user is asking for a prompt".

## 0.29.0 — 2026-09-24

Ships the routing resolver layer stack and per-user routing profiles
(ADR-0003 slices 1, 1b and 2), a parallel-safe benchmark runner with a
pre-run cost gate, and a hardened premium-window lock.

### Routing: layer stack and per-user routing profiles (ADR-0003, slices 1, 1b and 2)
- New `resolveRoute()` resolves every route through one layer stack: per-user profile row, then shipped trial, then shipped grid. Floors F1–F5 now apply AFTER whichever layer wins, so shipped trials are floored too. `resolveExpected()` keeps its shape.
- `recommend --explain` and `/ac routing why <type>` print the full stack: what each layer would give, the winner, the floors that fired (including those raised inside the grid), and the winning row's provenance.
- New per-user routing profile at `<stateRoot>/config/routing-profile.json`:
  - Schema v1, with an append-only journal (`routing-profile.journal.jsonl`).
  - `/ac routing set | unset | show | why | rollback --row | rollback --to`.
  - Kill switch: the `routing_profile` option (default on; with no file, nothing changes).
  - Rows that break F1–F4 are refused at write time and ignored at read time. The elevated floor (F5) can be waived only by an operator-observed row with `--waive-floor elevated`. A model that takes no effort (haiku) counts as below F5 on elevated types.
  - Rollback restores any journalled revision the resolver accepts.
  - An invalid file fails open to the shipped table and leaves a marker.
  - Writes are atomic and locked.
- `spawns.jsonl` gains `route_layer` and `route_profile_rev`; row content is never logged.
- Reviewer parity (code-review): the reviewer is max(writer, the F1 critical floor), capped by F2 (fable is never a destination; a fable writer gets an opus reviewer and still needs a warrant). An unknown writer, or an effort that isn't a level, is refused (recommend exits 2, evaluate exits 3). An effort a haiku writer states is dropped. Effort case is normalised.
- An explicit weight, kind or consequence that EQUALS the type's preset no longer bypasses the trial.
- A task type named after an Object.prototype member (`constructor`, `toString`, and so on) now resolves as unknown.

### Spawn guard
- Brief directives (TYPE, WEIGHT, KIND, CONSEQUENCE, WARRANT, EFFORT) are read only from their own lines, and never from fenced code, indented code or `>` blockquotes. The first declaration of each label wins, even if its value is invalid, so pasted logs can't override the header. Markdown-bold `**TYPE:**` is accepted. A warrant needs a declaration line.
- A `TYPE: code-review` spawn that declares `CONSEQUENCE: critical` below opus/xhigh is reported as under-provisioned (F1).
- The premium_cap window is locked and written atomically, so the cap is exact under concurrent spawns. It counts a spawn only once SubagentStart confirms it has started, matched by agent type. An allowed spawn the harness then rejects stops counting after 3 minutes. (Counting routed opus by tier, ADR-0003 OQ8, is HELD pending an operator decision.)
- The premium-window lock's stale time is lowered from 5000ms to 1000ms, at or below its 2000ms wait. The comments describing the lock's guarantee are corrected: a live pid's lock is never judged stale — not that a live writer's lock can never be removed. A rare put-back race can still let two holders coexist after a crashed holder's lock is broken, when 3 or more contenders are racing it; that race is tracked for 0.29.1.
- Transitional: an older plugin version running concurrently in another session rewrites the premium window without the new fields.

### Benchmark harness
- Parallel-safe runner, `scripts/benchmark.mjs --concurrency N`:
  - One global pool across cells, gated on free RAM.
  - Each run gets its own TMP and `BENCH_PORT_BASE`.
  - Pack `resources: {fixedPorts, lockFiles, exclusive}` declarations are respected across cells.
  - When a run that ran alongside others fails, the SAME sandbox is re-scored solo, without re-running the model, which keeps pass rates unbiased.
  - `--resume` dedupes by attempt family.
  - Windows-safe sandbox cleanup with retries (`cleanup_error` never changes a result).
- Pre-run cost and time estimate:
  - Covers wall time, tokens by class, API $, and weekly plan points as a low–high range. 5-hour points show as "unknown" unless you have a measured anchor.
  - It is built from local history, with a labelled fallback.
  - Confirmation gate above N weekly points (default 2), for any fable cell, or when a run would cross the weekly ceiling. `--dry-run` makes no model calls.
  - The ceiling stop is checked between batches.

### Fixes
- The publication-leak sweep never prints a repo's raw identity in clone or fetch errors.
- CI: full-depth checkout; the alias-floor test skips when no `claude` CLI is present; push runs skip `wip/**` and `backup/**`.

## 0.28.0 — 2026-09-24

Folds proven evaluation practice into the model x effort benchmark. It
compares against skill-creator's eval mode, `claude plugin eval`,
Anthropic's develop-tests guidance, and SWE-bench practice.

### Added

- **Confidence intervals and pass@k** (`bench/stats.mjs`,
  `rebuildSummary()`). Each cell x task row and a new cell x task-family
  rollup (`summary-by-family.json`, plus a table in `summary.md`) carry
  **pass@1** (the mean single-trial rate, formerly labelled `pass_rate`,
  which `summary.json` keeps as an alias), a **95% Wilson interval**, and
  **pass@k** with k = reps (the unbiased estimator). Family groups under 5
  runs are flagged **"n too small to separate"**.
- **Reproducibility metadata on every `results.jsonl` row**, including the
  row written when `runOne()` throws: `claude_cli_version`, requested and
  resolved model, requested effort, `task_family`, and sha256 hashes of the
  prompt, the starting fixture tree, the task pack (manifest, brief,
  held-out test, rubric), the rubric, and all of them combined
  (`task_content_sha256`).
- **Optional rubric judge** (`bench/judge.mjs`, `--judge-model`) for design
  quality a hidden test cannot see. The rubric lives in the task (a pack's
  `rubric.md`). The judge must be different from, and at least as strong
  as, the model under test; it is checked per cell before the batch and
  against the resolved model after each run. Three independent no-tool
  `claude -p` calls, pass on 2 of 3, reasoning before the verdict. Blind:
  no producer channel exists, and self-identification is scrubbed. Effort
  and per-vote budget are capped, and temperature is never sent (current
  models reject it). Results go to separate `judge_*` columns and their own
  summary table, never merged into pass/fail.
- **Judge calibration gate** (`--calibrate-judge`). A judge is trusted on a
  task only after it passes the pack's real fix commit and fails both the
  unchanged parent and every planted broken variant
  (`manifest.judgeCalibration.plantedBad`). The trust record is keyed on
  task content, rubric, judge model, effort and prompt template.
  `scripts/benchmark.mjs` and `runOne()` refuse an uncalibrated or
  ineligible judge before any model call (exit 2, or `JUDGE_REFUSED`, which
  aborts without writing a row). The example pack ships a rubric and two
  planted variants.
- **Routing canaries as a `claude plugin eval` suite** (`evals/`, five
  cases): debug to opus/low, architecture to opus/high, never fable for a
  trivial read, a WARRANT for a fable request, and no routing skill on an
  unrelated question (`arm: both`). Free graders only. Documented with an
  opt-in CI invocation; the calibration scout suggests it after a
  routing-relevant signal and never runs it. `tests/evals-suite.test.mjs`
  checks the suite statically, including that each canary still matches
  `config/model-tiers.json`.

### Fixed

- **The recommend skill had no routing data in a session without a shell.**
  The first eval run found that in a sandbox with no shell and no reads
  outside the working directory, neither `recommend.mjs` nor
  `docs/ROUTING.md` was reachable, and the architecture canary answered
  opus/xhigh. The skill now carries a generated task-type table
  (`routing-table.mjs --task-type-block` / `--sync-skill`). The
  `routing-doc` audit check flags it when stale and re-syncs it on `--fix`.

### Docs

- `docs/BENCHMARK.md`: statistics, reproducibility fields, the rubric judge
  and calibration, the routing eval suite, and the operating rules for
  benchmark agents. Those rules: run cells in the foreground with no
  background jobs or monitors; never `git stash`; budget caps scale with
  model price; use at least 3 reps before comparing adjacent efforts (Opus
  5.5 high 5/7 vs low 7/7 was variance). The same rules are folded into the
  `model-benchmark` skill.
- `bench/task-packs/FORMAT.md`: private, extract-at-runtime packs are a
  deliberate contamination control. Re-verify packs when a new model
  generation ships. Documents `rubric.md` and `judgeCalibration`.

## 0.27.2 — 2026-09-23

Fixes a live spawn-guard bug surfaced by routing trial v2 (0.27.1): most task
types now route to opus, and the premium-warrant machinery had not caught up.

### Fixed

- **`hooks/spawn-guard.mjs`: the premium-tier set is now derived from the
  spawn's OWN resolved routing, not hard-coded to the tier table's
  classification alone.** Under routing trial v2 (`config/model-tiers.json`
  v7), a spawn declaring `TYPE: integration` (or any other type the trial
  routes to opus) still demanded a `WARRANT: weight N — ...` line and was
  BLOCKED without one — even though the routing table itself prescribed
  opus for that exact spawn. Fix: a model is premium FOR THIS SPAWN unless
  the same resolved routing that answers "what should this run on" (a
  declared `TYPE` with its trial override, or the plain grid for an
  explicit `WEIGHT`) also names it. Fable is excluded from this exception on
  purpose — nothing routes to fable, so no route can ever justify it; it
  stays a warranted exception on every spawn regardless of `TYPE`/`WEIGHT`.
- **A `WARRANT:` line's own stated weight no longer overrides a declared
  `TYPE`'s preset or its routing-trial override.** `WARRANT: weight 4 —
  <reason>` and `WEIGHT: 4` were parsed by the same regex, so a warrant
  justifying an opus spawn under `TYPE: novel-design` (type weight 5, trial
  override `opus/high`) had its own "4" silently treated as an EXPLICIT
  weight declaration — bypassing the type's own preset and override,
  falling back to the plain grid's weight-4 answer, and denying the exact
  spawn the trial prescribes for a manufactured "over-provisioned"
  mismatch. Fix: only a genuine `WEIGHT:` line counts as an explicit
  deviation from a named `TYPE`'s preset now; a warrant's own weight is
  still captured for `declaredWeight`/telemetry (unchanged, per
  `docs/TELEMETRY.md`), but never bypasses a declared `TYPE`. Precedence:
  explicit `TYPE` (with its trial override) > a real `WEIGHT:` line > a
  warrant's own stated weight.
- **A premium spawn with neither `TYPE` nor `WEIGHT` declared now WARNS
  instead of BLOCKING when its `WARRANT:` line is missing.** The guard has
  no routing information to confirm the tier either way in that shape, so a
  missing warrant is now a `systemMessage`, not a denial — the base
  tier-table classification (the same default the guard already used for
  every undeclared spawn) still applies, but a false block here would stop
  legitimate work the guard cannot actually judge. Fable, and any spawn
  where routing IS known and disagrees, still block on a missing warrant
  exactly as before.
- New `tests/premium-warrant-routing.test.mjs` (6 tests) reproduces both
  bugs directly against a live routing-trial config: an opus + `TYPE:
  integration` spawn with no warrant is now allowed; an opus + `TYPE:
  novel-design` spawn with a weight-bearing warrant is now allowed and
  judged `fit` against the type's own override, not the plain grid; a
  fable spawn (with or without a `TYPE`) with no warrant is still blocked;
  an opus spawn with neither `TYPE` nor `WEIGHT` and no warrant is now
  warned rather than blocked; and a genuine `WEIGHT:` line still explicitly
  overrides a declared `TYPE` (proving the fix changed only `WARRANT`
  parsing, not `WEIGHT` precedence). Full suite: 523/523 (was 517/0
  baseline + 6 new).

### Added

- **`bench/runner.mjs`: `CELLS` gains `fable51-{low,medium,high,xhigh}`**
  (`claude-fable-5-1`, the current Fable tier) **and `fable5-high`**
  (`claude-fable-5`, the superseded dated id, for a direct 5-vs-5.1
  comparison at the same effort).
- **Per-run budget caps now scale with the cell's model price relative to
  Sonnet 5.** `--max-budget-usd` (both each task's own calibrated default
  and `scripts/benchmark.mjs`'s global ceiling) is the only working per-run
  runaway guard this CLI honours, and it kills a run once its ACTUAL API
  dollar cost crosses the cap — not once a token count does. Every cap was
  calibrated in Sonnet dollars, so a pricier model doing the identical
  amount of real work hit the SAME dollar cap sooner: Fable failed 7
  real-task runs purely this way (2026-09-23), cut off while still working
  because its cap was sized for a model at a fifth of its price. Fix: new
  `bench/runner.mjs` exports `modelPriceRatioToSonnet()` (reads
  `config/model-tiers.json`'s own `tiers.*.resolvesTo.pricing`, checking
  `classifyReferenceModel()` first so a dated id like `claude-opus-5` uses
  its own historical price rather than the current alias tier's) and
  `scaledMaxBudgetUsd()` (scales a base cap by that ratio, floored at 1x so
  a cheaper model's cap is never tightened). `runOne()` applies it to both
  the task default and the global ceiling before taking the tighter of the
  two, logs the actual scaled cap used as `max_budget_usd` on every results
  row, and `scripts/benchmark.mjs --dry-run`'s preview shows the same
  scaled number. Documented in `docs/BENCHMARK.md`. New
  `tests/bench-budget-scaling.test.mjs` (13 tests) plus two new
  `tests/bench-dry-run.test.mjs` cases.

## 0.27.1 — 2026-09-23

Folds in the `cache-read-weight-2026-09-23` experiment's findings and an
operator-endorsed routing trial v2. No schema/behavior changes beyond the
benchmark summary and the routing table's data.

### Added

- **Benchmark: per-cell cache HIT RATE column.** `bench/runner.mjs`'s
  `cacheHitRate()` computes `cache_read_tokens / (cache_read_tokens +
  cache_creation_tokens + input_tokens)`, medianed per (cell, task) into a new
  `cache_hit_rate` field in `summary.json` and a `hit_rate` column in
  `summary.md`, sitting next to `med_cache_read_tok` and `med_turns`. Any cell
  whose median hit rate falls under 0.85 is marked `cache_anomaly: true`, gets
  a `⚠` marker in the table, and is called out in a `CACHE ANOMALY: check
  harness` block above the table — a low hit rate usually means the harness
  broke prompt-cache sharing for that run, not that the model or task
  genuinely re-read more context. New `tests/bench-cache-hit-rate.test.mjs`.
- **`docs/BENCHMARK.md`: new "Caching" section.** Documents the cross-process
  caching gotcha found while running `cache-read-weight-2026-09-23` (separate
  `claude -p` processes, including `--resume`, do not reliably share prompt
  cache even with byte-identical content), the fix (a single persistent
  process via `--input-format stream-json --output-format stream-json
  --verbose`, one turn fed at a time, for any probe that measures across
  turns), and the plan-usage read/write weight finding below.
- **`skills/model-benchmark/SKILL.md`: two new preconditions.** "One process
  per measured conversation" (link to the Caching section) and "check the
  cache hit rate before trusting a batch's cost numbers" (the new
  `cache_hit_rate`/`CACHE ANOMALY` output).
- **`config/model-tiers.json`'s `costDrivers.planUsageWeighting` moves from
  `UNDOCUMENTED` to `MEASURED-PARTIAL`.** Plan metering of cache reads is
  roughly API-price-proportional (low-to-moderate confidence): 40.1M Sonnet 5
  cache reads moved the 5-hour usage meter ~2 points (~0.05 pts/1M reads,
  range 0.025-0.075); ~3.95M cache writes moved it ~4 points, so per token
  writes cost roughly 20x reads — the same direction and a similar order of
  magnitude as the API list-price ratio (~12.5x). Conclusion recorded:
  **cache MISSES (re-writes) are the expensive event, not reads.** The Opus
  5.5-vs-Sonnet-5 per-read ratio stays UNMEASURED — the Opus arm of the
  experiment hit the cross-process caching anomaly above before a clean
  reading could be taken. `planUsageMultipliers` keeps Opus 5.5 = 1.5x Sonnet
  5 (in-app tooltip, undocumented, unchanged) with a new note that this is an
  aggregate token-mix index, not a read-specific weight.
- **ROUTING TRIAL v2 (operator-endorsed, same window: since 2026-09-23,
  review by 2026-09-30).** Opus 5.5 at low effort measured cheaper than every
  Sonnet setting on easy and hard tasks (API 0.90x/0.75x vs Sonnet low
  0.99x/0.89x), about even on plan usage for real fixes, faster, with roughly
  half the turns, and equally correct; cache reads cost about the API ratio.
  This plan carries no separate Opus weekly usage window, so there is no
  separate-bucket reason to keep routing these types to Sonnet:
  - `explore`, `mechanical-edit`, `subagent-worker`, `verify`, `operate` move
    from v1's `sonnet/low` to `opus/low`.
  - `bounded-feature` and `debug-root-cause` were already `opus/low` (v1) and
    are unchanged.
  - `integration` (previously unmeasured, grid-resolved `sonnet/high`) gets
    its own override to `opus/high` — model only, not effort, since the
    elevated-consequence floor already puts effort at `high`. Reason:
    operator first-hand evidence that Sonnet struggles on some of the
    operator's multi-file technical work, not a benchmark finding.
  - `large-refactor` (grid `opus/xhigh`) and `novel-design` (grid `opus/max`
    via its kind's +2 delta) both move down to `opus/high`, the trial's
    middle ground: real-task data showed `xhigh` costing roughly 3.1x `low`'s
    tokens for no quality gain over `low`, and effort scaling specifically on
    architecture/novel-design work is itself unmeasured, so `max`/`xhigh`
    isn't paid for on an unverified assumption.
  - `critical-change` (consequence floor: `opus/xhigh`) and
    `long-autonomous-run` (already grid-resolves to `opus/xhigh`) are
    deliberately left alone.
  - A new **operator routing note** — "architecture and deep technical work
    stay on Opus; Sonnet gets confused on some of the operator's
    technical/architecture work (operator-observed 2026-09-23); do not route
    architecture off Opus on benchmark evidence alone" — is attached to
    `novel-design`, `large-refactor`, and `integration`.
  - `docs/ROUTING.md` regenerated from the updated config.
  - `tests/routing-trial.test.mjs` and `tests/verify-vs-operate.test.mjs`
    updated for the new resolved (model, effort) pairs; `tests/
    trial-fit-resolver.test.mjs`, `scripts/evaluate.mjs`, and
    `hooks/spawn-guard.mjs`'s fit check pick up every override automatically
    through the shared `resolveExpected()` resolver (no code changes needed
    there).

## 0.27.0 — 2026-09-23

Consolidated release folding in the routing lineup re-base, the ordered
effort ladder, the operator-approved routing trial (`review by
2026-09-30`), the SPAWNING RULE, cache-TTL guidance (measure gap bands
before flipping the subagent prompt-cache TTL), the model x effort
benchmark's move into the plugin, the Windows flashing-console-window fix,
and cache reads surfaced as the headline benchmark/routing cost-driver
metric. Windows fix is hardening only — no behavior change on any platform
where a hidden console was never visible.

### Added

- **Cache-read tokens, turns, and derived cost-driver stats are now HEADLINE
  columns in the benchmark summary**, not buried in the token breakdown.
  `bench/runner.mjs`'s `rebuildSummary()` computes, per (cell, task):
  `median_context_rereads` (`cache_read_tokens / num_turns`, an estimate of
  the average context size re-sent every turn) and `read_share_of_cost`
  (`cache-read $ / total $`, using the model's tier cache-hit price from
  `config/model-tiers.json`) — both `null`/`n/a` when the tier's cache-hit
  price is unmeasured, never a guessed number. `summary.md`'s columns are
  reordered so `med_cache_read_tok`, `med_turns`, `ctx_rereads`, and
  `read_share_cost` sit next to `pass_rate` and `cost_per_correct`.
  `summary.json` gains the same two new fields on every row. Reasoning:
  across this machine's real sessions, cache reads are the largest cost
  bucket — reads = context size x number of requests, so turn count and
  context size drive cost more than output tokens do.
- **`config/model-tiers.json`: new `costDrivers` block.** States the reads-
  dominate finding, the two actual cost levers (turn count, context size),
  that cache TTL only decides re-read vs re-write pricing after an idle gap
  (not a substitute for cutting turns/context), the per-tier cache-read
  price table, and that plan-usage weighting of cache reads is
  **UNDOCUMENTED**, pending experiment `cache-read-weight-2026-09-23`.
  Rendered into `docs/ROUTING.md`'s new "Cost drivers" section by
  `scripts/routing-table.mjs` (generated, not hand-edited).
- **`docs/BENCHMARK.md`: new "Reporting guidance: cache reads are the
  headline cost, not output tokens" section**, telling a human writing or
  reading a benchmark report to lead with cache-read tokens, turns, context
  re-reads, and read share of cost, ahead of output-token commentary.
- **New `tests/bench-summary-cost-drivers.test.mjs`.** Unit-level coverage of
  the two new `rebuildSummary()` fields: correct math for a measured tier
  (sonnet), `null`/`n/a` for a tier with no measured cache-hit price
  (mythos), and `null`/`n/a` when a row is missing turns/cache-read tokens.

### Fixed

- **`scripts/checks.mjs`, `scripts/detect.mjs`, `scripts/memory-vault.mjs`:
  every `execSync`/`execFileSync` call now carries `windowsHide: true`.**
  These are CLI/audit-tool call sites (`claude --version`, `claude plugin
  validate`, `git`, self-probing a hook script via `node`), not on the
  SessionStart/PreToolUse-Agent hook path itself -- that path
  (`hooks/lib/memory-index.mjs`'s `runGit()`, reached from `spawn-guard.mjs`
  on every subagent spawn) already carried the flag. Added for the same
  reason regardless: on Windows, whichever process actually allocates a
  console does not honor a flag set on an ancestor process, and these
  scripts run via `/audit`, the calibration scout, and memory-vault sync --
  all of which can run unattended.
- **New `scripts/lib/proc.mjs`.** Thin `execSyncHidden`/`execFileSyncHidden`/
  `spawnSyncHidden` wrappers, one place that hardcodes the flag, used by all
  three files above.
- **New `tests/no-visible-windows.test.mjs`.** Statically asserts every
  `spawn`/`spawnSync`/`exec`/`execSync`/`execFile`/`execFileSync` call under
  `hooks/`, `scripts/`, and `bench/` carries `windowsHide` in its own
  argument list, so a future call site cannot silently reopen this. Verified
  against a real regression (removing the existing flag from
  `memory-index.mjs`'s `runGit()` made the test fail with the exact call
  site and line). Scope extended to `bench/` when this landed alongside the
  0.25.x benchmark port, which spawns dozens of `claude` processes per batch.

## 0.25.1 — 2026-09-23

Fixes a HIGH finding from adversarial review of 0.25.0's benchmark port: the
live path (`node scripts/benchmark.mjs` without `--dry-run`) could not make
a real model call for an operator authenticated the normal way (OAuth via
`claude /login`), and nothing told you why — every run silently reported a
0%-pass, $0-cost "completed" batch instead of an auth error. Patch bump —
bugfix, no new capability beyond the opt-in flag below.

### Fixed

- **`bench/runner.mjs` no longer redirects `HOME`/`USERPROFILE` by
  default.** The previous unconditional redirect (added in 0.25.0 for
  transcript-isolation reasons) stripped OAuth credentials, which live
  under `HOME` (`~/.claude/.credentials.json`) — every live run failed
  authentication before reaching the model. The default now matches the
  proven pre-port harness (`bench/effort-grid`, 300+ live runs): a
  sandboxed working directory per run, `--setting-sources ""`, and the
  operator's real, inherited env. Session transcripts (needed for effort
  proof) now land under the operator's REAL `~/.claude/projects/**` by
  default — each `results.jsonl` row carries `transcript_home`,
  `sandbox_cwd`, and `session_id` so the exact transcript path is always
  derivable, never guessed.
- **`--isolate-home`** (new, opt-in): redirects `HOME`/`USERPROFILE` to a
  fresh throwaway dir per run, same mechanism as the old default. Only
  works with `ANTHROPIC_API_KEY`-based auth (an env var survives the
  redirect; an OAuth credentials file does not) — `scripts/benchmark.mjs`
  refuses to start with `--isolate-home` when `ANTHROPIC_API_KEY` isn't
  set, rather than silently producing a batch of auth failures.
- **Auth/login failures are now a distinct `auth_error` status, not a
  silent task failure.** `bench/runner.mjs`'s new `isAuthError()` detects
  the failure shape (`"Not logged in"`/`"Please run /login"`/`401` text, or
  an `api_error` terminal_reason/subtype at `$0`/null cost) from either the
  run's own JSON or raw stdout. `scripts/benchmark.mjs` (and
  `bench/runner.mjs`'s own `main()`) abort the batch immediately on the
  first `auth_error` row with a clear message
  (`authErrorAbortMessage()`), instead of burning the rest of the plan.
  `rebuildSummary()` excludes `auth_error` rows from pass-rate and every
  other stat, and flags the excluded count at the top of `summary.md`. The
  per-run console line now shows `status=ok` / `status=auth_error` /
  `status=error(<terminal_reason>)` (`formatRunLine()`) instead of a bare
  `pass=false cost=$0`, so an auth failure can never be misread as the
  model failing every task at a glance.
- **`--dry-run --resume` now honors the resume marker.** Previously the
  `--dry-run` branch exited before `--resume`'s cell-filtering logic ran at
  all, so it always showed the full original grid, including cells already
  marked complete — misleading as a "what's left" preview mid-batch.
  Resume filtering now happens before the dry-run branch, and a dry run
  with `--resume` prints the same `Resuming: N/M cell(s) remaining (...)`
  line the real run does, then plans only the remaining cells.
- `docs/BENCHMARK.md` and `skills/model-benchmark/SKILL.md` updated to
  match: a new "Preconditions: authentication for a LIVE run" section,
  corrected "Effort is proven via the transcript" (real home by default)
  and "Sandbox isolation" (HOME redirection is opt-in) sections.
- Tests: `tests/bench-auth-error.test.mjs` (new — `isAuthError()`
  classification including the exact reproduced shape, `checkIsolateHomePreflight()`
  refusal/acceptance including at the CLI layer, `formatRunLine()`/
  `authErrorAbortMessage()` distinct-status output, `rebuildSummary()`'s
  pass-rate exclusion math); `tests/bench-dry-run.test.mjs` (new cases for
  `--dry-run --resume`, `--dry-run --resume` with nothing left, and
  `--dry-run` without `--resume` being unaffected by a stale marker).
  Suite: 323/0 (was 302/0).

## 0.25.0 — 2026-09-23

Moves the model x effort benchmark (previously `bench/effort-grid` on a
separate branch, never in the plugin) into `plugins/agent-companion/` so the
routing trial's evidence can be regenerated in place instead of living on a
branch nobody re-runs (minor bump — new files/command/skill, no existing
behavior changed).

### Added

- **`bench/`**: the benchmark runner, scorers, rescore tool, and the
  synthetic task set (6 easy + 4 hard variants + 7 real-history tasks mined
  from this repo's own fix commits), ported from `bench/effort-grid` with
  three real fixes made along the way, not just a copy:
  - **Sandbox isolation.** Every run now gets a throwaway HOME/USERPROFILE
    (`bench/runner.mjs`'s `makeFakeHome()`), not just a throwaway working
    directory — the benchmarked process can never write a session
    transcript, or read anything `--setting-sources ""` doesn't already
    skip, under the operator's real `~/.claude`.
  - **`windowsHide: true` on every spawn** (`claude`, `git`, `node --test`) —
    the original harness's own skill draft had flagged this as something to
    verify before a large batch, not something already done.
  - **`runNodeTest()` no longer leaks `NODE_TEST_*` env vars into the
    nested `node --test` it spawns** (`bench/tasks/common.mjs`) — found
    while writing `tests/bench-scorers.test.mjs`: several `real-*` tasks
    silently scored every answer as `pass:true` with empty test output
    when `runNodeTest()`'s own caller was itself running under `node
    --test`, because the child process inherited `NODE_TEST_CONTEXT=
    child-v8` and treated itself as a test-runner worker instead of doing a
    normal standalone run. Invisible in a real benchmark run (never itself
    under `node --test`), but would have made every scorer test in this
    release lie.
  - `CLAUDE_BIN` resolution is now **lazy** (only on the first actual model
    call), so `bench/runner.mjs` stays importable — for `CELLS`/`TASKS`/
    `--dry-run`/tests — with no `claude` binary on PATH at all.
- **`scripts/benchmark.mjs`**: the operator-facing entry point. Task-family
  expansion (`--tasks easy|hard|real|all`, or literal ids), a global
  `--max-budget-usd` ceiling (tighter of it and each task's own), `--dry-run`
  (prints the full plan — cell x task x rep counts and exact args — with
  ZERO model calls), and `--batch-by cell`/`--resume` so a driving agent can
  check plan usage between batches instead of one process running an
  unattended multi-hour grid.
- **`bench/task-packs/`**: a FORMAT plus a builder
  (`build-pack.mjs`/`verify-pack.mjs`) for adding more real-history tasks
  WITHOUT ever committing extracted source. A pack extracts a fix commit's
  parent state at RUN TIME (`git show <ref>:<path>`, never `git clone`),
  verifies fail-at-parent/pass-at-fix before it's usable, and stores only a
  hand-written symptom-only report, a hidden test, and two BASE64-ENCODED
  git refs (a plaintext SHA is exactly the shape this repo's own
  `scripts/leak-check.mjs` bans). One tiny example pack included
  (`examples/leak-check-gitignore-fix`, built from this repo's own history),
  verified and committed with no extracted source.
- **`config/model-tiers.json`: `planUsageMultipliers`** — Opus 5.5 = 1.5x
  Sonnet 5, source "in-app tooltip, 2026-09-23, undocumented, may be
  introductory" (per the operator's own measurement). `bench/runner.mjs`'s
  `rebuildSummary()` now reports a `plan_usage_index` per cell/task
  alongside the existing token-cost `relative_cost_index`, and marks
  `claim_honest_rate` `claim_honest_experimental: true` — it is a word-bag
  heuristic, not a verified signal (see `docs/BENCHMARK.md`).
- **`docs/BENCHMARK.md`**: consolidated lessons from the original harness's
  `PROCESS-NOTES.md` (kept in full at `bench/PROCESS-NOTES.md`) — ceiling
  effects, the re-score-vs-re-run fairness rule, known CLI flag gaps, the
  Windows spawn fix, sandbox isolation, and `claim_honest`'s experimental
  status.
- **`skills/model-benchmark/SKILL.md`**: rewritten to point at the in-plugin
  command and docs instead of a separate branch; procedure-first, under 150
  lines. Registered in the README skill table and `/ac benchmark`
  (`shims/ac/SKILL.md`).
- **`scripts/detect.mjs`**: the daily scout now SUGGESTS (never runs) the
  model-benchmark skill — a new `model_benchmark_suggested` signal fires
  alongside a genuinely new model alias in the routing table's lineup (new
  `new_model_in_lineup` check), an alias-resolution-floor or harness-version
  drift signal, or a routing trial past its `reviewBy`.
- Tests (all new, no real model call in any of them): `--dry-run` plan
  correctness and results-path-outside-the-repo
  (`tests/bench-dry-run.test.mjs`), scorer golden/adversarial coverage for
  every task (`tests/bench-scorers.test.mjs`), sandbox isolation and the
  task-pack `.git`-absence guard (`tests/bench-sandbox-isolation.test.mjs`),
  the task-pack leak guard and CLI wiring
  (`tests/bench-task-pack.test.mjs`), the scout's benchmark-suggestion
  signals (`tests/model-benchmark-suggestion.test.mjs`), and a static
  `windowsHide: true` check over every spawn in `bench/`
  (`tests/no-visible-windows.test.mjs`). 302/0 (was 227/0 after 0.24.3).

## 0.24.3 — 2026-09-23

Enforcement gap fix: the 0.24.2 routing trial (`taskTypes.*.override`) was
only ever consulted by `scripts/recommend.mjs`. `scripts/evaluate.mjs` and
`hooks/spawn-guard.mjs`'s fit check both computed their own "expected"
(model, effort) straight from the plain grid, so a spawn that correctly
FOLLOWED a trial — e.g. `debug-root-cause` on `opus/low` — was judged
over/under-provisioned against a grid answer the trial had already
superseded (patch bump — closes an enforcement gap, no config schema
change).

### Changed

- **New shared resolver: `resolveExpected()` in `hooks/lib/context.mjs`.**
  The one place that turns (task type | weight/kind/consequence) into an
  effective (model, effort), override included. `scripts/recommend.mjs`,
  `scripts/evaluate.mjs`, and `hooks/spawn-guard.mjs`'s fit check now all go
  through it instead of three independent computations.
- **`hooks/spawn-guard.mjs` now understands `TYPE: <task-type>` in a spawn
  brief**, alongside the existing `WEIGHT:`/`KIND:`/`CONSEQUENCE:` lines — a
  brief that names only a type gets that type's own weight/kind/consequence
  preset (and its trial override, if any) filled in, the same way
  `recommend.mjs --type` already worked. An explicit `WEIGHT:`/`KIND:`/
  `CONSEQUENCE:` alongside `TYPE:` is a deliberate deviation from the named
  preset and bypasses the override, per `taskTypesNote` in
  `config/model-tiers.json`.
- **`telemetry/spawns.jsonl` schema (additive): `declared_type`,
  `fit_trial`.** `declared_type` is the brief's `TYPE:` line, if any;
  `fit_trial` is true when the fit verdict was judged against a trial
  override rather than the plain grid.
- Tests: `tests/trial-fit-resolver.test.mjs` — every overridden task type is
  judged `fit` through both `evaluate.mjs` and `spawn-guard.mjs` when the
  spawn follows the trial, `debug-root-cause`'s plain-grid answer
  (`sonnet/xhigh`) is now correctly judged `under` against the trial's
  `opus/low`, and every unmeasured type resolves identically to a raw
  `--weight`/`--kind`/`--consequence` call through both scripts.

## 0.24.2 — 2026-09-23

Operator-approved one-week routing trial (2026-09-23 -> review by
2026-09-30): applies benchmark evidence per task TYPE, not per weight (patch
bump — advisory data change to named task types only; the weight->model
grid and `--weight`-only callers are unchanged).

### Changed

- **`config/model-tiers.json`: `taskTypes.*.override` on 6 measured types.**
  Benchmark summary: Opus 5.5 low/medium/xhigh all scored 7/7 on real bug
  fixes, but medium used ~2x low's tokens (~1.56x plan usage) and xhigh
  ~3.1x, for no quality gain over low. Sonnet 5 passed every synthetic task
  at every effort. Haiku 4.5 cost ~2x Sonnet per task and was the only model
  to fail (procedures and one real fix). Where medium cost more than low
  with no quality gain, don't use medium.
  - `explore`, `subagent-worker` → `sonnet/low` (was `haiku`). Haiku remains
    available only as an explicit choice.
  - `verify` → `sonnet/low` (was `haiku`, weight unchanged at 1). Haiku
    remains available only as an explicit choice.
  - `mechanical-edit` → `sonnet/low` (was `haiku`). Haiku remains available
    only as an explicit choice.
  - `operate` → `sonnet/low` (was `sonnet/medium`, weight unchanged at 3).
  - `bounded-feature` → `opus/low` (was `sonnet/medium`).
  - `debug-root-cause` → `opus/low` (was `sonnet/xhigh`). This EXPLICITLY
    overrides the `diagnostic` kind's normal +1 effort delta (which would
    otherwise land on medium) — recorded as `overridesKindDelta: true`, not
    a silent kind change, per the operator's explicit no-medium directive.
  - Unmeasured types (`integration`, `large-refactor`, `novel-design`,
    `critical-change`, `long-autonomous-run`, `code-review`) carry no
    override and keep their pre-trial grid routing unchanged — the
    `critical` consequence floor (opus/xhigh) still applies regardless.
  - Each override records `reason`, `evidence` (benchmark source + date),
    `trialSince: 2026-09-23` and `reviewBy: 2026-09-30`.
- **`scripts/recommend.mjs`: applies a type's `override` when the type is
  resolved as-is** (no explicit `--weight`/`--kind`/`--consequence`
  overriding the preset — those deliberately deviate from the type and fall
  back to the plain grid). Output gains a `trial` block (trialSince,
  reviewBy, evidence, overridesKindDelta, the plain grid's `gridResolution`
  for comparison) and a `ROUTING TRIAL` rationale prefix; the human-readable
  output prints the trial window and grid comparison. `--type` is now
  documented as the preferred input over raw `--weight`/`--kind`, because
  only a named type carries the measured evidence.
- **`scripts/routing-table.mjs` / `docs/ROUTING.md`**: the task-types table
  marks an overridden type's resolution `(trial override)`; a new "Routing
  trial" subsection lists each override against what the plain grid would
  say, with evidence, `trialSince` and `reviewBy`.
- **`scripts/detect.mjs`**: new `routing_trial_review_due` signal — once a
  type's `override.reviewBy` has passed (inclusive), the scout raises
  "`<type>` routing trial due for review: compare spawn telemetry outcomes
  and escalation rates since `<trialSince>`" every run, same daily-until-
  resolved treatment as `model_retirement_approaching`. Reads a new
  `AGENT_COMPANION_FAKE_NOW` env var (falls back to the real clock) so this
  and the existing retirement-window check are date-injectable in tests
  instead of waiting on the calendar.

### Unchanged

- The weight→model/effort grid (`routing`, `taskKinds`, `consequence`) and
  the effort ladder are untouched — a caller passing only `--weight` (or an
  explicit `--weight`/`--kind`/`--consequence` alongside `--type`) gets
  exactly the pre-trial routing.

## 0.24.1 — 2026-09-23

Folds a measured 30-day cache-TTL finding into the routing model (patch
bump — advisory-only detection surface, no breaking change).

### Added

- **`config/model-tiers.json`: `cacheTtl` block.** Per-definition
  prompt-cache-TTL recommendation — default `5m`; `1h` recommended only for
  opus-tier, long-lived roles (architect/reviewer/lead), with the generic
  `ac-*` ladder workers explicitly excluded (one-shot, so `1h`'s 2x write
  multiplier has nothing to earn back). Records the evidence (30-day
  measurement, 1,407 subagent transcripts, `~/.claude/reports/2026-09-23-subagent-cache-ttl.md`)
  and a re-measure date of 2026-10-07. Frontmatter shape/precedence/pricing
  verified live 2026-09-23 against code.claude.com/docs/en/sub-agents,
  code.claude.com/docs/en/prompt-caching, and
  platform.claude.com/docs/en/build-with-claude/prompt-caching — the
  `experimental.cacheTtl` field (nested, `5m`/`1h` only, requires Claude
  Code v2.1.248+) matches what the earlier finding described.
- **`scripts/checks.mjs` (`agent-defs`): cache-TTL advisory.** An opus-tier
  definition whose name or description marks it long-lived
  (architect/reviewer/lead) with no `cacheTtl` set gets a suggestion to add
  `experimental: { cacheTtl: "1h" }`. A haiku or `ac-*` ladder definition
  already set to `1h` gets a note that it likely costs more, not less.
  Both are advisory findings (`warn`, never `fail`) — new
  `tests/cache-ttl-advisory.test.mjs`.
- **`tests/model-mismatch.test.mjs`: replaced the toothless
  "near-simultaneous spawns" test.** Its own comment admitted a naive
  per-row-in-order matcher passed it too, so it never exercised the swap
  bug the shipped delta-sorted matcher exists to prevent. The new fixture
  is built so a naive matcher provably mis-pairs (verified by hand: it
  produces 2 false `alias_mismatch` findings), while the shipped matcher
  produces zero.

### Fixed

- **`docs/proposed/global-doctrine-reweight.patch`: line-ending bug.** The
  header wrongly claimed both target files (CLAUDE.md and
  `skills/team-orchestration/SKILL.md`) use CRLF; CLAUDE.md is pure LF.
  Corrected the header and the apply instructions: the patch is stored as
  plain LF throughout (this repo's own `.gitattributes` forces
  `*.patch text eol=lf`, which silently strips any literal `\r` a tracked
  `.patch` file's content might otherwise carry — verified by staging a
  byte-preserved draft and reading the blob back), and applying it now
  documents the two invocations (with per-file `core.autocrlf` handling)
  verified byte-exact against both real targets. Also amends the SKILL.md
  "resume by name" guidance (resume only within 5 minutes of a worker
  stopping, or when its definition runs on a 1h cache) and corrects the
  "caching is already solved" line (the hit ratio is high; the misses are
  the 5–60 minute rewrites).
- **`docs/proposed/global-doctrine-reweight.patch`: removed from this
  public repo.** The file quoted lines from the operator's private
  `~/.claude/CLAUDE.md` and `team-orchestration` SKILL.md, including the
  operator's name -- content that does not belong in a public repo. Copied
  byte-identical to the operator's own `~/.claude/proposed/` directory and
  `git rm`'d here; the doctrine patch is kept outside this repo from now
  on. References to its in-repo path elsewhere in this plugin's docs and
  config were updated to point at "the operator's global-doctrine patch,
  kept outside this repo" instead of the removed path. (The file is still
  recoverable from this branch's git history if needed.)

## 0.24.0 — 2026-09-23

Implements the operator-approved SPAWNING RULE (three checks; minor bump —
new detection surface, no breaking change to any existing check's shape).

### Added

- **`hooks/spawn-guard.mjs`: missing-model warning.** A spawn naming no
  model anywhere (neither the spawn parameter nor its definition) is now
  flagged even when the brief declares no `WEIGHT:` — previously silent,
  since `fit_autofill` only fills a model in off a declared weight. The
  existing "no effort stated" warning's wording is unified around, and
  cites, the same rule.
- **`hooks/spawn-guard.mjs`: build-version-floor warning.** An opus/fable
  spawn from a session whose own Claude Code build is below
  `config/model-tiers.json`'s `aliasResolution.minClaudeCodeVersion` is
  flagged, reading the build from the CALLING session's own transcript
  (`sessionBuildVersion()`, new in `hooks/lib/context.mjs`) rather than
  shelling out to `claude --version` — a session's build can differ from
  what's on PATH (the desktop app bundles its own), and a session keeps
  the build it started with. Falls back to silence when unreadable, never
  a guess.
- **`scripts/lib/model-mismatch.mjs` + the `model-resolution-mismatch`
  audit check.** Verifies the model a spawn actually ran on (its subagent
  transcript's own resolved model) against what its definition's alias
  should resolve to. Correlates `spawns.jsonl` telemetry to subagent
  transcripts by nearest timestamp within a session (no field links the
  two directly), matched by closest-pair-first rather than
  per-row-in-order — the latter produced a measured false positive on real
  data under near-simultaneous spawns. Bounded to a fixed 48h window
  regardless of `--days` (an unbounded transcript walk over every project
  measured over two minutes).
- `parseSemver`/`semverBelow` moved from `scripts/detect.mjs` into
  `hooks/lib/context.mjs`, now shared by the scout's harness-version
  signal, the new spawn-guard warning, and the new audit check, so "below
  the floor" cannot drift into separate definitions.
- `docs/proposed/global-doctrine-reweight.patch`: extended with a new
  "The SPAWNING RULE" subsection in the `team-orchestration` SKILL.md hunk
  and a second pointer sentence in the CLAUDE.md hunk (still a pointer,
  not a restatement — CLAUDE.md stays slim). Verified applying cleanly
  against fresh copies of both real target files.
- README: new "Spawning rule" section; Features table row.
- 17 new tests (`tests/spawning-rule.test.mjs`,
  `tests/model-mismatch.test.mjs`); full suite 173/0 (was 156/0).

## 0.23.0 — 2026-09-23

Re-weighted `config/model-tiers.json` against the current Anthropic lineup
(live-fetched 2026-09-23; sources cited inline in the config).

### Changed

- **Re-based the routing table** on the current lineup: `opus` -> Opus 5.5
  ($4/$20, cache hit $0.20, medium default effort), `sonnet` -> Sonnet 5
  ($2/$10), `haiku` -> Haiku 4.5 ($1/$5, no effort parameter, retires no
  sooner than 2026-10-15), `fable` -> Fable 5.1 ($10/$50, cache hit $0.25).
  Every tier now carries a `resolvesTo` block (model id, display name,
  pricing incl. cache hit, context, effort support/default, thinking mode)
  plus a top-level `aliasResolution` naming the source, fetch date, and the
  minimum Claude Code version (2.1.280) the mapping holds for.
- **Added `referenceModels`**: non-routable entries for OLDER pinned
  full/dated ids (Opus 5, Fable 5, Opus 4.8/4.7/4.6, Sonnet 4.6), so an
  agent definition pinned to one of these has its effort validated against
  what THAT version actually supports (Opus 4.6 / Sonnet 4.6 have no
  `xhigh`) instead of the current alias tier's wider list.
- **Added an ordered effort ladder** (`config.ladder`): the same routing
  grid's (model, effort) pairs as a cheapest-to-dearest sequence — haiku,
  then sonnet low..xhigh, then opus low..max — each mapped to a new generic
  worker agent definition under `agents/` (`ac-haiku` .. `ac-opus-max`),
  because the Agent tool has no per-spawn effort parameter. `recommend.mjs`
  now prints the exact namespaced spawnable name for its recommendation.
  Weight -> rung defaults are unchanged (1-2 haiku, 3 sonnet/medium, 4
  sonnet/high, 5 opus/xhigh) pending a separate research decision.
- **Added `verify` and `operate` task types**, encoding "haiku validates,
  it does not OPERATE": read/confirm/screenshot work with nothing changing
  routes to weight 1 (haiku); an ordered procedure or a live-system change
  floors at weight 3 (sonnet+) even when every individual step looks
  trivial.
- Fable's warrant now cites Anthropic's own escalation criterion ("Opus
  5.5 at higher effort still falls short") and notes Fable is now 2.5x
  Opus on price (was 2x, when Opus priced at $5/$25).
- The calibration scout (`scripts/detect.mjs`) now warns on every run once
  a tier is within 30 days of `retiresAfter` (previously only on fixed
  milestones, which stayed silent for haiku's 2026-10-15 date until this
  fix).
- `spawns.jsonl` gains `effective_effort`: the agent definition's own
  effort when stated, else `"inherited(<parent session's effort, or
  'unknown'>)"` — a subagent with no `effort` frontmatter inherits the
  orchestrating session's effort (per Claude Code's sub-agents docs), not
  any model default. `spawn-audit` gains a rung-drift finding for spawns
  that matched the recommended model but ran at a lower effort than the
  table recommended.
- `spawn-guard.mjs` and the `agent-defs` audit check now warn when a
  definition or spawn has a model but states no effort anywhere, on every
  effort-taking model (previously implied only for opus, and initially
  mis-described as falling back to a model default rather than to session
  inheritance — corrected same day).

### Documentation

- `docs/ROUTING.md` regenerated from the config (now includes the effort
  ladder and reference-models sections).
- `docs/TELEMETRY.md`: documents `effective_effort`, and adds a "Spawn
  nesting depth" section explaining why `depth` is NOT logged (the
  PreToolUse payload carries at most a 1-bit `caller_is_subagent` signal,
  not a true recursion depth) and what the harness would need to add.
- `docs/proposed/global-doctrine-reweight.patch`: unpublished unified diffs
  against `~/.claude/skills/team-orchestration/SKILL.md` and
  `~/.claude/CLAUDE.md`, for the operator to review and apply by hand.
