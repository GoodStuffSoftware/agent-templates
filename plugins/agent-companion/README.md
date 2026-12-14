# agent-companion

Guardrails and calibration for agent teams. Every feature is independently
toggleable, and every guard fails open.

## Why

Orchestration rules written in `CLAUDE.md` are *aspirational*. They are delivered
as a user message competing with the user's latest request, and adherence drops
as the file grows. A rule about restraint, "delegate instead of doing it
yourself", is the weakest kind, because the alternative is always more
convenient.

This plugin converts the rules that matter into structure.

It was built after two observed failures:

1. **Four premium-tier agents ran on a task that did not warrant one.** Nothing
   had gone wrong with the *choice*: subagents inherit the lead's model when
   nothing specifies one, so no choice was ever made. A better-worded rule could
   not have caught it. Only a default or a gate could.
2. **A routing table went stale without anyone noticing.** It was calibrated for
   a previous model generation, priced one tier ~33% too high, and had no row at
   all for the tier that was quietly costing the most.

## Features

For one list of every feature that saves tokens, with its option names, default, how to turn it off and the measured effect, see [docs/TOKEN-SAVINGS.md](docs/TOKEN-SAVINGS.md).

| Toggle | Does | Blocks? |
|---|---|---|
| `delegation_guard` | Fires when the **main thread** makes `delegation_threshold` (default 4) execution-class calls in a row (`Bash`, `PowerShell`, `Edit`, `Write`, `NotebookEdit`, `Read`, `Grep`, `Glob`) with no delegation in between; an `Agent` spawn or `SendMessage` that runs resets the count, and so does every firing. Checkpoint bookkeeping (exactly one `node` call of this plugin's own `scripts/checkpoint.mjs`, written as a literal path, with `record`, `write`, `status` or `advise` and plain arguments; no node flag, and no shell metacharacter, control or non-ASCII character anywhere in the command, path included; at most a trailing `2>&1`; a Write or Edit of `SESSION-STATE.md`) is neither counted nor blocked. `"off"` (also `"none"`, `"disabled"`); `"warn"` (default): the guard does not stop the call, and the model is told to delegate; `"block"`: the call is denied, and repeating it once runs it. The message names the next step: an `Agent` spawn of a ladder rung the routing table names, backgrounded, with a `TYPE:` line. Never counts or blocks a subagent's calls, and never blocks `Agent`, `SendMessage`, `ToolSearch`, `AskUserQuestion`, `TaskStop` or any `mcp__` tool. `delegation_guard_scope`: `"attended"` (default) leaves headless sessions (`claude -p`, SDK, woken or dispatched workers) alone; `"all"` counts them too. Legacy `true`/`false` read as `"warn"`/`"off"`. See [Delegation guard](#delegation-guard). | only in `block` |
| `premium_cap` | Caps concurrent premium-tier subagents at `premium_max_concurrent`. Counted: fable always (whatever pins it); `ac-opus-max`; another plugin's agent whose definition pins opus; a definition named like a built-in type (a project `general-purpose.md` pinning opus); and opus that nobody routed, set on a built-in type (general-purpose, Explore, Plan) with no `TYPE:` or `WEIGHT:`, or with a `TYPE:` that routes nothing (a built-in reviewer above its writer's model included). Not counted, because the model was the operator's or the table's choice: a spawn whose route names its model (e.g. a trial routing to opus, which also needs no warrant), an `ac-opus-*` ladder rung below `ac-opus-max` with or without a `TYPE:` line, a project agent (`.claude/agents/`) or user agent (`~/.claude/agents/`) whose definition pins opus, and a reviewer on its parity route (its `WRITER:`'s model after the floors). A model inherited from the lead is unknown at spawn time and is not counted (see `inherit_guard`). The deny says how to route the spawn instead. Only spawns that start count for the full 10-minute window; one that never starts (the harness rejected it) stops counting after 3 minutes. | yes, at the cap |
| `type_line_required` | A spawn of a ladder rung (`ac-haiku` ... `ac-opus-max`) must carry a `TYPE:` line, or a line that stands in for it: `WEIGHT:`, `KIND:`, or a `WARRANT:` carrying a weight (`CONSEQUENCE:` alone does not). `"deny"` (default): refuse the spawn; the message gives the line to add and the nearest types, including `lookup` and `survey`. `"warn"`: allow with a note. `"off"`: silent. A worker spawning its own sub-worker gets the same rule. Built-in, project and browser (`ac-browser*`) agents are never affected. An unknown `TYPE:` still counts as present (it gets the `type_line_nudge` note). | yes, by default |
| `project_route_guard` | Routing for project agents pinned to Opus (default `"autofix"`; `"warn"`, `"off"`). The routing table governs ladder spawns; a project or user agent (`<project>/.claude/agents/<name>.md`, then `~/.claude/agents`) whose definition pins `model: opus` bypassed it, and such agents took 20.1% of all usage in a measured three weeks, spawned for bounded-feature and integration briefs the table sends to Sonnet. The spawn guard reads the definition's model and judges the brief's `TYPE:` against the live table (profile and shipped trial included, the same resolver as ladder spawns). When the table sends the TYPE to a non-Opus model, the spawn is rewritten silently through `updatedInput`: the Agent call's `model` parameter (which overrides the agent file's model) is set to the table's model, so the project agent keeps its instructions and effort and runs on the right model. No message, no deny; one `routing-autofix` row in `telemetry/denials.jsonl` (`subagent_type`, `declared_type`, `from_model`, `to_model`, `agent_id` for a subagent's spawn). A `PREMIUM: <reason>` line in the brief skips the rewrite. Types the table keeps on Opus (`debug-root-cause`, `novel-design`, `large-refactor`, `critical-change`, and any others the live table puts there) pass untouched. A brief with no usable `TYPE:` is left unchanged and logged (outcome `untyped`): the plugin has no brief classifier to infer one. A spawn whose `model` parameter already replaces the Opus pin is not touched. `"warn"` leaves the spawn as is, with a note and the same row. | yes, by default |
| `project_effort_fill` | Effort for project agents that set a model but no effort (default `"autofix"`; `"off"`). A project or user agent (`<project>/.claude/agents/<name>.md`, then `~/.claude/agents`) whose definition has a `model:` line and no `effort:` line inherits the lead session's effort, which is `xhigh` on a premium lead (two haiku explorers ran at `xhigh` that way). When the spawn input sets no effort either, the spawn guard sets the Agent call's `effort` silently through `updatedInput`: the routing table's effort for the brief's `TYPE:` when that route is on the model that runs (after any `project_route_guard` rewrite), otherwise the model's own default effort (`resolvesTo.defaultEffort` in the tier table). The built-in types (`general-purpose`, `Explore`, `Plan`, `claude-code-guide`, `statusline-setup`, `claude`) have no definition file and are filled the same way whenever their input sets no effort and a model is known. An effort in the spawn input or in the agent file always wins; a model that takes no effort is left alone. No message and no deny: the spawn row in `telemetry/spawns.jsonl` shows `spawn_effort_source: "guard-fill"` and `silent_fixes: ["effort_filled:<effort>"]`. `"off"` leaves the effort inherited (and the existing rule-1 note as is). | yes, by default |
| `python_stdin_guard` | Windows, Bash tool only. Python 3.14 started with no program argument (`python3 -`, bare `python3`) while stdin is the NUL device (`< /dev/null`, an empty heredoc, or a background run) takes NUL for a terminal and spins its REPL forever. `"deny"` (default): an empty heredoc alone on `python3 -` (the common probe, `python3 - <<'EOF' ... EOF` with nothing inside) is corrected to `python3 -c ''` and runs at once, logged as outcome `rewrite`; every other case is refused, naming the safe forms (`-c`, `-m`, a script file, a heredoc with a body, a pipe). `"warn"`: allow with a note. `"off"`: silent. Override one call with `# guard-ack: python-stdin`. Also judged inside `for`/`while` bodies, function bodies (at their call sites), `timeout N`, `env -u X` and `"$(...)"`, exactly as the plain call is. Each deny is logged to `telemetry/denials.jsonl` (guard `python-stdin`). Runs inside the existing `poll-guard.mjs` hook (no extra process). | |
| `resource_gate` | A PreToolUse gate (inside `bash-tail.mjs`, no extra process) for heavy Bash commands: a full or directory-wide test suite, E2E, a push gate with heavy checks, lint or typecheck of a whole project, an Android emulator or gradle build, `npm ci`. `"deny"` (default): refuse the call; the text gives the exact command that runs it through the machine-wide resource queue. `"rewrite"`: wrap the whole command line, unchanged, in the queue (run in bash byte for byte) (only in the modes of `resource_gate_permission_modes`, and only when no deny or ask rule could match; otherwise it denies; not yet verified live under `bypassPermissions`). `"hint"`: run unchanged with a one-line suggestion. `"off"`: nothing. Targeted runs, commands already in the queue, agent-templates `ci-local`, quoted text and `RESOURCE_QUEUE=0` are never touched. Also `CLAUDE_PLUGIN_OPTION_RESOURCE_GATE`. Telemetry `telemetry/resource-gate.jsonl`. Spec: [docs/resource-queue.md](docs/resource-queue.md). | |
| `resource_gate_permission_modes` | Comma-separated permission modes in which `resource_gate: "rewrite"` rewrites (default `bypassPermissions` only; `"any"` lifts the limit). Elsewhere a rewrite becomes a deny carrying the same wrapped command. No effect on `deny`, `hint` or `off`. | |
| `queue page` (a command, no option) | `node ~/.claude/agent-companion/bin/resource-queue.mjs app` opens a live page of the resource queue in its own window: slots, cores, running and waiting jobs with the reason each waits, and what else uses the machine. From your own terminal it can also move, pause and cancel jobs, slow down running ones, stop new jobs and end programs outside the queue. Local only. See [the queue page](docs/resource-queue.md#part-6-the-queue-page). | no |
| `resource_gate_powershell_rewrite` | Boolean, default `false`. The resource gate also covers the PowerShell tool (`hooks.json` matcher `^(Bash\|PowerShell)$`). Rewriting a PowerShell command relies on that tool honouring `updatedInput` from a PreToolUse hook, which the hooks docs do not state, so by default a PowerShell command that would be rewritten is denied instead, with the queued `resource-queue.mjs run --shell powershell` command in the reason. Set `true` only after a live check that a rewritten PowerShell command runs. No effect on `deny`, `hint` or `off`. Opt a command out with `$env:RESOURCE_QUEUE = 0` (Bash: `RESOURCE_QUEUE=0`). | |
| `node_switch_command` | String, default empty (off). The command that switches Node versions safely, with `{version}` where the version goes. On nvm for Windows `nvm use` removes the node link and then waits on a UAC prompt, and every hook that runs bare `node` fails to start meanwhile. With this set, the `bash-tail.mjs` hook replaces each `nvm use <version>` (program `nvm` or `nvm.exe`; version `24`, `26.13.1`, `v26.13.1` or `lts`) in a Bash or PowerShell command, alone or as one segment of a `;`, `&&` or `\|\|` chain, with this command, silently (no note); the other segments stay. `nvm use` with no version, `nvm list`, `nvm install` and every other nvm command pass through, and so does quoted text. A deny or ask permission rule that could match leaves the command alone. Not seen: `bash -c "nvm use 24"`, `$(nvm use 24)`, aliases. No placeholder, nothing is rewritten. The PowerShell tool is assumed to honour `updatedInput`, which the hooks docs do not state. Telemetry: `node-switch-rewritten` rows in `telemetry/resource-gate.jsonl`. | |
| `worktree_remove_safe` | Boolean, default `true`. `git worktree remove` of a tree holding a Windows junction or a directory symlink (a shared `node_modules`) is rewritten, by the `bash-tail.mjs` hook, to `scripts/worktree-remove-safe.mjs`, which unlinks each link as a link first (git follows a junction and empties its target; a lost target cannot be undone). A PowerShell command is denied with the rewritten command in the reason unless `resource_gate_powershell_rewrite` is `true`. Not seen: `bash -c "git worktree remove ..."`, `xargs git worktree remove`, aliases and functions, a prefix that takes a value (`sudo -u user git ...`). `false` = the command runs as written. | |
| `max_wrapped_command_chars` | Number of characters, default `26000` (0.36.11; was 30000); `0` = no cap. The largest Bash command the hooks will send after every rewrite has run; over it the call runs as written. The output tail embeds the command twice (plus about 2.3K), and Windows Claude Code 2.1.334 cuts commands above about 32K while 2.1.335 and later may refuse them. Above the cap the output tail and diff cap are skipped (the command runs as written) and the resource gate denies with the queue command in the text instead of rewriting. Telemetry: `skipped` rows (reason `size-cap`) in `bash-tail.jsonl`, `size-capped` rows in `resource-gate.jsonl`. Measured 2026-12-10 on Windows (Claude Code 2.1.336 and 2.1.341): a command bash received at 27,793 characters ran, one of about 28,793 was refused; with about 4.1K of overhead and room for longer paths and quote escaping the real limit is about 28.6K, so 26000 keeps a margin. | |
| `cloud_test_hint_min` | Minutes, default `10`; `0` = off. When a job has waited this long in the resource queue and a cloud test runner is registered for its repo (the owner/repo of `git remote get-url origin` in the job's working directory, in `config/cloud-test-runners.json`), the queue prints ONE line suggesting `CLOUD-TEST: <branch> <sha40>` to the lead (commit, push, then ask for the full test); once per wait. No registry file: no git call. The `cloud-test-lead` and `cloud-test-worker` standing rules (see Standing rules) open only for a repo with a registered runner, found from the hook payload cwd by reading git config files (no git process). A spawn from a cwd outside every registered repo still opens the worker rule when its brief names a registered repo (its owner/repo slug, or a path segment equal to the repo name); a worker's `CLOUD-TEST: <branch> <sha40>` line reaching the lead opens the lead handling record the same way. | |
| `haiku_fit_leak_min_count` | Number, default `3`; a value that is not 1 or more falls back to 3. The daily scout raises `haiku_fit_leak` when at least this many spawns in the last 7 days were routed to a haiku rung but ran on another model. The default is one operator's choice (a single leak in a week was noise there). | no |
| `api_auto_compact_window` | Tokens, default `250000`, at least `100000`; `0` leaves the binary's own default. Passed to the Agent SDK run (API reviews and API workers) as the `autoCompactWindow` setting, so an SDK version bump does not move the compaction point. | no |
| `keep_warm_engine_cache` | Boolean, default `true`. Times keep-warm from Claude Code's own prompt-cache state instead of the fixed 55-minute timer; details in the `keep_warm` row above. Off, or the state unavailable, stale or from another session = the fixed timer. | no |
| `wait_loop_cap_minutes` | Number of minutes, default `60`; `0` = off. A background Bash command (`run_in_background`) holding an unbounded `until ...; do ... sleep ...; done` or `while` loop is rewritten by the `bash-tail.mjs` hook so the loop ends after the cap: it prints `wait-cap: gave up after N min; condition never met` and exits 124, and the agent sees it on the task notification. The deadline is a `$SECONDS` test in the loop (no `timeout`: on Windows Git Bash it can resolve to System32's `timeout.exe`). Loops that already have a bound (`timeout`, `$SECONDS`, a counter, `date +%s`), loops without a `sleep`, and foreground commands are left alone; no transcript note; one `wait-cap-rewritten` row per rewrite in `resource-gate.jsonl`. The cap applies to the whole background command; a loop re-entered inside an outer loop shares one deadline; raise or set the option to 0 for long multi-stage jobs. A command containing a heredoc is left alone. Not seen: loops inside `bash -c '...'`. Since 0.36.6 the wait-loop guard (`poll_guard_busy_loop`) refuses a loop that sleeps and re-checks before this cap runs, so the cap applies only when that option is `warn` or `off`. | |
| `shared_resources_line` | Default **on**. At session start the lead also gets the one-line machine capacity estimate (`[agent-companion] capacity: ...`, since 0.36.1; it was the `capacity_probe` hook). At session start, and before a prompt when it changed, adds one line (about 300 characters) beginning `Shared resources:` while the resource queue has something held, queued, reserved or cleared in the last 15 minutes: units out of capacity, each holder (label, project, age, `STALE`, `DEAD`, `IDLE?`, `OVER` and `HB?` for a live holder the idle rule, the max-hold rule or a stale heartbeat flagged: kept up to a 4 h ceiling, then released; the line ends with the `release <id>` command for the first flagged holder) and the queue in order. It also counts the **leads** on this machine: orchestration sessions that spawned a helper in the last hour (from each session's `state/worker-ledger/` file). From two leads the line ends `leads active (helper spawn in the last hour): N.`, and above 4 it adds `More than 4 leads active: each extra lead adds cold re-reads of its whole conversation.` (a line also appears with an idle queue once two leads are active; it comes back before a prompt only when the count crosses 2 or 4). Nothing else is added while the queue is idle and fewer than two leads are active. Reads the ledgers in-process and spawns nothing. Off = no line (SessionStart still installs the stable launcher path). | |
| `kill_by_name_guard` | Bash and PowerShell. A kill by image name stops processes other sessions own (a `taskkill /F /IM node.exe` once killed every node process on the box, the pm2 daemon included). `"deny"` (default): refuse `taskkill` without `/PID` or with `/IM`, `pkill`, `killall`, `Stop-Process -Name`, `Get-Process <name>` piped to a kill, `wmic` or CIM deletes filtered by name, and `kill` fed by a `pgrep` or `Get-Process <name>` lookup; the text says to find the PID, confirm it is yours by walking its parent chain, then kill by PID. Kills by PID always pass. `"warn"`: allow with a note. `"off"`: silent. Judges real commands only (quoted text and arguments to `echo` or `grep` are ignored; `bash -c` and `powershell -Command` strings are followed). Each deny is logged to `telemetry/denials.jsonl` (guard `kill-by-name`). Runs inside `poll-guard.mjs`. `claude plugin uninstall` (also `remove`, `rm`) has no switch: it is always denied (guard `plugin-uninstall`), see CONTRIBUTING.md "Install a release". | |
| `push_delete_guard` | Bash and PowerShell. No option: always on. A `git push` that deletes remote refs is denied unless the command carries `# guard-ack: destructive-git`: an empty-source refspec (`:ref`, `+:ref`, quoted or not), `--delete`, `-d`, `--prune`, `--mirror`. A dry run passes, and the operator command guard's merged-branch clean-up form is left to that guard when it is installed. A shell variable that expands to an empty source cannot be seen by a static guard (the resource-queue wrap runs the whole line unchanged, so the variable behaves as without the plugin). Guard `push-delete` in `denials.jsonl`. | no |
| `env_dump_guard` | Bash and PowerShell. Transcripts are uploaded by session-sync, so a printed secret leaves the machine. `"deny"` (default): refuse bare `env` / `printenv` / `set` / `export -p` / `declare -x`, `env` piped to `grep`, `Get-ChildItem env:`, `[Environment]::GetEnvironmentVariables()`, and printing a variable whose name has a part `TOKEN`, `KEY`, `SECRET`, `PASSWORD`, `PASSWD`, `AUTH`, `CREDENTIAL` or `COOKIE` (`printenv NAME`, `echo $NAME`, `$env:NAME`). Names-only and count-only forms pass (`env \| cut -d= -f1`, `(Get-ChildItem env:).Name`, a `[ -n "$NAME" ]` test). `"warn"`: allow with a note. `"off"`: silent. Inline code is judged too: `node -e/-p/--eval`, `bun -e`, `deno eval`, `python -c`, a program fed on stdin (heredoc, `<<<`, a piped `echo`, a PowerShell here-string), `bash`/`pwsh` reading a script from stdin and `powershell -EncodedCommand`. A dump of the environment object (`process.env`, `os.environ`, a copy or alias of it) or a secret-named read that reaches stdout or stderr is refused; names-only forms (`Object.keys(process.env)`, `sorted(os.environ)`), counts (`.length` or `len(...)` of the env object, its keys or entries: `Object.keys(process.env).length`, `Object.entries(process.env).length`, `len(os.environ)`), presence tests, output sent to a file, and a python command whose output is captured (`capture_output=True`, `stdout=PIPE`) while nothing in the program prints pass. Also refused: a PowerShell call operator or dot-source run of an env program (`& '<path>\env.exe'`, `. '<path>\env.exe'`), a command string run through `exec(` or a template literal with no `${}` part (``execSync(`env`)``), a secret `$NAME` that bash expands into double-quoted inline code or an unquoted heredoc, and output sent to the screen by path, which does not count as a file (`/dev/stdout`, `/dev/stderr`, `/dev/tty`, `/dev/fd/1`, `/proc/self/fd/1`, `>(...)`, PowerShell `CON` and `*>&1`). A program that does not parse, or is longer than the 50,000-character inline cap, is judged on its raw text for the clear forms only (the env object straight into a print, or a print of one secret-named read); a command over 200,000 characters is not judged. `env 2>/dev/null` is no longer treated as redirected output, so it is refused, and `cat <<< "$SECRET"` (and `base64`, `grep`, `sed` and the like) is refused as a print. Each deny is logged to `telemetry/denials.jsonl` (guard `env-dump`). Runs inside `poll-guard.mjs`. | |
| `inherit_guard` | A spawn that names no model, on a definition that states neither model nor effort, runs on the lead's own model AND effort. `"warn"` (default): one note naming the lead's pair and the line to add. `"block"`: deny it when the lead is on a premium tier (opus, fable, mythos) and the brief has no `WEIGHT:` line and no `TYPE:` the table knows (an unknown `TYPE:` routes nothing, so it does not lift the block); the deny says to add `TYPE: <task type>` or spawn a ladder rung. Block also stops un-TYPEd Explore, Plan and claude-code-guide spawns from such a lead. A lead whose model cannot be read or classified is never blocked. | only in `block` |
| `opus_writer_policy` | No Opus writers (0.31.54). Opus plans, Sonnet writes: the routing rows that resolve to Opus and write (`debug-root-cause`, `large-refactor`, `novel-design`, `critical-change`, `long-autonomous-run`) are two legs, see [Two-leg routes](#two-leg-routes-opus-plans-sonnet-writes). A spawn that would run on Opus (an `ac-opus-*` rung, a `model` of `opus` or `claude-opus-*`, or an Opus model inherited from the caller) and whose brief says it writes (`ROLE: writer`, `fixer` or `lander`; with no usable `ROLE:` line, a `TYPE:` of `bounded-feature`, `bounded-feature-small`, `integration`, `large-refactor`, `critical-change`, `long-autonomous-run`, `mechanical-edit` or `subagent-worker`) is rewritten silently to the Sonnet writer rung (`agent-companion:ac-sonnet-high`, model `sonnet`): no note, one line in `telemetry/opus-writer-rewrites.jsonl`. Where the rung cannot be swapped in safely (a project agent, a brief that needs a tool the ladder drops, a rewrite the harness ignored earlier) only the `model` parameter changes. Never touched: reviewer, lookup, docs and operate spawns, `novel-design` and `debug-root-cause` with no writer `ROLE:`, a project agent whose own file pins Opus. `ROLE: operate` with `TYPE: critical-change` counts as a write leg and is rewritten. A PreToolUse hook (`opus-code-edit`, 0.31.61) also denies a Write or Edit of a code file in a git repo by an Opus subagent whose brief declares `ROLE: operate` or `other` (plans, `-detail` and handoff files stay allowed; denial logged as guard `opus-code-edit`; `"allow"` disables it). `"sonnet"` (shipped default) or `"allow"` (old behaviour). Default and why: operator data of 2026-11-13 showed execution calls (edits, tests, builds, git) were 37% of Opus worker cost, at Opus prices and large contexts; Opus designs, root-causes and reviews, Sonnet writes. | no |
| `warrant_required` | Premium spawns must carry a `WARRANT:` line stating task weight and why a cheaper tier will not do. | yes |
| `memory_doctor` | Detects memory files on disk that the index does not link (**unreachable rules**), plus broken index links. Repairs non-destructively. | no |
| `notice_hold` | Holds the notice the app sends a lead when a worker pauses on its own background work, so it starts no model turn, and hands its text over once with the next prompt that runs; set `notice_hold` to false to switch it off (notices already held are still handed over). Log: `telemetry/notice-hold.jsonl`. Default on. | no |
| `spawn_telemetry` | Records every spawn (model, agent type, effort) for the calibration routine. | no |
| `bash_exit_telemetry` | Records each Bash call's exit status and a hash of the normalised command (no command text) in `telemetry/bash-exit.jsonl`, so "the same gate failed 3 times in a row" can be counted later. Record only; off when `spawn_telemetry` is off. Default on. | no |
| `hook_timing_telemetry` | Records one row per hook process this plugin starts, and per handler the dispatcher runs in a worker thread (hook, event, tool, tool-call id, session, the process's own CPU ms and its wall ms from process start to exit, Node startup included) in `telemetry/hook-timing.jsonl`, so the cost of hooks can be measured from normal use. The new fields are in [TELEMETRY.md](docs/TELEMETRY.md). Passive: never changes a hook's decision, output or exit code; any failure is silent. Capped at 8 MB and rotated once (about 16 MB at most). Read it with `node scripts/hook-timing.mjs` (`--day`, `--days`, `--since`/`--until`, `--json`): processes per tool call by tool, CPU and wall per call (median, p90), per-day totals, whether each event's hooks ran in parallel or in sequence, and an estimate (E) of what one process per event would save. Default on; independent of `spawn_telemetry`. | no |
| `hook_dispatch_mode` | How the hook dispatcher runs the handlers of one event: `threads` (default) runs each in a worker thread of one dispatcher process; `processes` runs each in its own hidden child process, the layout before 0.36.4, for diagnosing a handler. Any other value reads as `threads`. Takes effect on the next hook start. The PreToolUse dispatcher has 30 s before Claude Code kills it (the other events 13 s). If it is killed, the tool call has already run without the plugin's checks: the next dispatcher queues one notice for that session or agent, delivered at its next tool result, naming the hook, the tool and a redacted 60-character head of the command (details in [TELEMETRY.md](docs/TELEMETRY.md#hook-timingjsonl-hook-process-timing)). | no |
| `scout_surface` | Deprecated in 0.36.1, no-op: merged into the catch-up note, which lists each new scout flag (and open release-watch flags) once, on a prompt of an attended main session. Never in a subagent or an unattended session. The option is still accepted and ignored. | no |
| `release_watch` | The daily scout reads the public Claude Code changelog (one request, at most once per 24 hours, 3 s limit, silent offline) and, for releases not yet surfaced, keeps the items on subagents, hooks, cache, compaction, effort, models, transcripts, SendMessage, worktrees, workflows and plugins. A `cli_release_available` scout signal, a details file under the scout state dir, and ONE short line at the next main-session start (pointing to the morning brief; subagents get nothing). See [Claude Code release watch](#claude-code-release-watch). | no |
| `oss_watch` | The daily scout checks the npm registry (GETs to `registry.npmjs.org` only, at most once per 24 hours, 5 s limit per request, silent offline; no package code is downloaded) for a new minor or major release, a deprecation or a repository move of the libraries on the watchlist, and for packages not seen before that fit our feature areas. A new package must have at least 150 downloads a week, a release within 180 days, a repository link, no insecure flag, and 75% of the query's words in its name, description or keywords. Each package is reported once, then remembered. Flags (at most 5 lines, then "N more") go into the scout report as an `oss_watch` signal; nothing is injected into a session. Defaults (the maintainer's, in `config/oss-watch.json`) merge with your `<state root>/config/oss-watch.json`: lists are added, thresholds override. `node scripts/oss-watch.mjs run [--json] [--force]`, `list`, `ack <pkg> adopt\|evaluate\|ignore` (adopt and evaluate keep the package on the watchlist). Metric: `telemetry/oss-watch.jsonl`; acks with adopt or evaluate count as the benefit in the feature ledger. | no |
| `standing_rules_overflow` (scout signal, no option; suppress with `scout_suppress`) | The daily scout renders the session-start standing-rules block for a lead, a lead started by another session and a worker, and raises this signal when a rule would be dropped for length (it names the rules, the block length and the cap). It also reads the last 7 days of the fire log and names rules dropped from spawn briefs and prompts: which rule, how often, where, and whether it is yours or built in. Fix: for session start, `node scripts/rules.mjs budget`, then shorten a rule or raise `standing_rules_max_chars`; for spawn briefs and prompts, narrow the rule's `when` trigger or shorten it. | no |
| `prompt_audit_due` (scout signal, no option; suppress with `scout_suppress`) | The daily scout says when a set of prompt texts is due for an audit: the standing rules and the orchestration skill after each plugin release or 30 days, the CLAUDE.md files and plugin skills when a model family is new in the lineup. A set none of whose files are your own is skipped (the plugin's own skills do not count); with no record of an audit it says "never audited" once a week at most. It runs nothing: the audit is Claude Code's own `/doctor prompt-audit <path>` (not a command of this plugin; it needs Claude Code 2.1.283 or later), and `node scripts/scout-ack.mjs prompt-audited <set id>` (or `all`) records one in `<state dir>/prompt-audits.json`. Sets and cadence are data: shipped in `scripts/lib/prompt-audit.mjs`, overridden or added in `<state root>/config/prompt-audit-sets.json` (`{"sets":[{"id","label","paths":[...],"due":{"afterRelease":true,"afterDays":30,"newModelFamily":true}}]}`; `"enabled": false` drops a shipped set). | no |
| `pinned_model_check` | The daily scout flags a full model id pinned where the alias (`sonnet`, `opus`, `haiku`) would do: a pinned id never follows the next release, the alias does. It reads the plugin's tier data (a tier resolving to a superseded model), `~/.claude/scheduled-tasks/*/SKILL.md`, the `model` fields of your settings files (`model`, `env.ANTHROPIC_MODEL`, `env.CLAUDE_CODE_SUBAGENT_MODEL`) and the `model:` line of agent definitions in `~/.claude/agents` and each known project's `.claude/agents`. A `pinned_model_id` signal names each new pin once. Cloud routines on claude.ai cannot be listed by a script: the scout routine lists them through RemoteTrigger when the session has that tool, and says so when it skipped the step. Local files only. Default `true`; off = no scan, no signal. | no |
| `daily_checkup` | The daily scout works out the previous 08:00Z to 08:00Z day's plan usage from your local transcripts (no model call, no network) in a detached hidden background process and appends one JSON line per day to `daily-checkup-history.jsonl` in the scout state dir. The next MAIN session start gets ONE line about the latest day, once per day (subagents get nothing). See [Daily checkup](#daily-checkup). | no |
| `feature_ledger` | About once a week the scout starts the feature ledger in a detached hidden background process through the resource queue (waits at most one hour for the box) and reports its deprecation candidates as a signal. Local transcripts and telemetry only, no model call, no network; report-only. Off = no weekly run, no signal. See [Feature ledger](#feature-ledger). | no |
| `decision_register` | Reads YOUR register of standing decisions (`config/decision-register.json` under the agent-companion state root; absent = nothing happens) and flags a decision for review when one of its triggers fires: a changelog item matching a pattern you wrote, a daily-checkup metric past a threshold, a staged change not exercised or exercised wrongly, or a review date you set that has passed. No model call, no extra network. ONE line at the next main-session start per flag, once, while the flag is under 72 hours old (subagents get nothing). See [Decision register](#decision-register). | no |
| `usage_analysis` | The daily usage analysis: the checkup runs the analysis stage, the SessionStart hook shows its 3-line summary once (again only when the set of regressions changes), and the scout's `usage-analysis.mjs --scheduled` call runs. Off: none of those runs. Zero model calls. See [`docs/USAGE-ANALYSIS.md`](docs/USAGE-ANALYSIS.md). | no |
| `usage_analysis_report_dir` | Where the dated usage reports (`usage-<day>.md`) go. Empty = `reports/usage` under the agent-companion state root. | no |
| `scout_plugin_update` | Whether the daily scout runs the two plugin update commands (marketplace update, plugin update) as its local-only step. Default true; false leaves the update to the app's own auto-update. | no |
| `claude_accounts` | claude.ai accounts you switch between, each with its own weekly reset and limit: a JSON array of `{id, label, weekResetUtc ("Wed 22:00"), weeklyLimitUnits, limitChanges: [{from, weeklyLimitUnits}]}` (`id` as in the session-sync switch history; `limitChanges` for a plan upgrade). The daily checkup line, the usage report (`weeks`), the session budget notice and the BUDGET allowance then give % of week and pace per account against its own limit (see `weekly_limit_units` for which limit that is), each usage fact going to the account active at that time. The day's share of the week is each account's units over its own limit, added up. Not per account yet: the scored week-pace metric and the meter reconcile. Default empty: one account, one week (Fri 16:00Z), one limit, output unchanged. | no |
| `weekly_limit_units` | What 100% of the weekly plan limit is, in plan units. One answer for every reader (budget line, daily checkup, usage report, `BUDGET: N%` allowances), the first that exists: the limit you typed for the account in `claude_accounts` (`limitChanges` in force, else `weeklyLimitUnits`), this option when above 0, the account's fitted figure in `config/plan-weights.json`, its plan's figure, then the shipped default (100 x 28.6 = 2860). A typed limit wins. When it is more than 10% from the account's fitted figure, each output says so, with both numbers. Default 0. | no |
| `daily_pace_target_pct` | The daily share of the weekly limit the checkup line compares with. Default 14. | no |
| `scout_suppress` | Scout signal kinds to drop, comma-separated (for example `model_benchmark_suggested`). A suppressed kind is neither emitted nor counted, and the SessionStart line leaves it out. Empty by default. | no |
| `scout_suppress_reason` | Free text recording why; informational. | no |
| `scout_triage_cwds` | Working-directory patterns (comma- or semicolon-separated path prefixes; `*` allowed; a repo path also covers its `.claude/worktrees/*`) naming the triage sessions. Their SessionStart scout line lists the top 3 unacknowledged signals with days repeating and points to `scout-delta.md` and the ack command. Empty by default: every session keeps the passive line. See [Scout hand-off](#scout-hand-off). | no |
| `scout_repeat_days` | Days in a row an unacknowledged scout signal must fire to count as repeating in `scout-delta.md` (default 3). | no |
| `ci_status_signal` | Detects a repo's default branch sitting on a red (failure/cancelled/timed_out) latest completed workflow run, via `gh`. Suggestion-only, never re-runs, cancels, or fixes anything. Surfaced two ways: a `main_ci_red` signal in the daily scout (repo, workflow name(s), "red since" timestamp, failing run URL(s)), and a one-line SessionStart note ("main CI red since ...") read from a 10-minute cache only: the SessionStart path never calls `gh` or the network itself. Silent when `gh` is missing, unauthenticated, or offline. Scope: the current project's own repo, plus any repo already confirmed public by `publication_leak_sweep` (see [Main-branch CI status](#main-branch-ci-status) for why). | no |
| `version_notice` | At session start and on the next prompt, says once per (plugin, lastUpdated) pair when ANY installed plugin, not just this one, was updated after this session last loaded its plugins (session start, or the last `/reload-plugins`), catching a stale parent (and everything it spawns) mid-session, not just at startup. Also keeps this plugin's own running-vs-installed self-check, merged into the same notice when both fire, for the one case timestamps alone miss: a desktop session that loaded a stale app-extracted bundle at startup. Updating itself is the harness's job: the native autoupdater in terminal sessions, the built-in `plugin update` commands run by the daily local scout in desktop sessions. Install the global hook (see below) to run this checker itself from a fixed path that is never stale. | no |
| `fit_guard` | Best fit at the spawn, both directions. A brief that declares `WEIGHT:` gets its model graded against the routing table: an under-provisioned spawn is allowed and the grade goes to the spawn row only (`silent_fixes`: `fit_under_logged`); an over-provisioned ladder rung is rewritten silently to the routed rung (`fit_over_autofix`); another cheap over-provisioned spawn is announced; a premium model over-provisioned for its own declared weight is denied with the correction. A review brief names the writer it gates on a `WRITER:` line: `WRITER: <model>/<effort>` (also `opus xhigh`, `opus at xhigh`, `Opus 5.5 xhigh`) or `WRITER: <agent-name>`, e.g. `TYPE: code-review` + `WRITER: opus/xhigh`, and the reviewer is judged for parity with it (below, above, or an inherited effort it cannot verify), in notes only. The line is read only on a parity-sized `TYPE:` (`code-review`); a missing or unreadable effort is said in a note, and parity is then checked on the model alone. When a **subagent** spawns a review with no `WRITER:` line, the writer is taken from the caller's own definition (its `agent_type` -> the agent file's `model`/`effort`), and a note says so. Nothing is inferred for a built-in or missing caller type, for `model: inherit`, or when the caller's own transcript shows it running on a different model than its definition (a model set on its spawn); a definition with no effort takes the effort the caller runs at, and a `WRITER:` line always wins. A [self-reviewing](#self-review-every-writer) writer that names a `WRITER:` below its own pair gets a note, and a critical-change writer's review is floored by F1. A self-reviewing type on a ladder rung without the protocol gets the protocol appended to its brief; on a built-in type, a note. | premium-over only (never on parity) |
| `review_recursion_guard` | Reviewers never spawn reviewers. A parity-sized review (`TYPE: code-review`) spawned by a subagent is denied when that subagent's own spawn row in `spawns.jsonl` is itself a review, found by the id of the `Agent` call that started it (the harness's `subagents/agent-<id>.meta.json` names it; rows record it as `tool_use_id`). Anything short of that positive match (no sidecar, no id, no row, a row from another session, rows that disagree) allows. It looks one level up only, and a reviewer's other spawns (a search, a check) are not affected. The rows are its only input, so it does nothing while `spawn_telemetry` is off, and it relies on that harness sidecar: if the harness renames it, every lookup reads unknown and nothing is denied (`caller_row_found` goes false on every row). Default on. See [Self-review](#self-review-every-writer). | yes, on a positive match |
| `review_round_guard` | One review per change: `block` (default), `warn` or `off`. Denies a subagent's second review of the same change (one per caller and change; a brief with no confident change falls back to one per life; subagents get no `RE-REVIEW` escape), any review spawned by a subagent on a fix round (declared: its spawn row or its own brief has a `ROLE: fixer` line; prose about fixes or findings never counts), and the main session's second review of the same change unless the brief carries `RE-REVIEW: <reason>` (15 or more characters). The change is named by a `REVIEW-OF: <branch or PR>` line when the brief has one; otherwise a diff range's right-hand side (`origin/main...origin/release/x.y.z`, `A..B`), otherwise the branch named next to the review wording (not one named as a base), otherwise the one branch or PR the brief names. No confident change: never denied. Only a review the spawn guard actually allows counts (a review denied by the premium cap, or the API route's own `API: no` retry, does not); counted reviews are rows in `telemetry/review-rounds.jsonl`; denials and warnings go to `denials.jsonl` (guard `review-round`). Since 0.31.91 a denied review also leaves a `spawns.jsonl` row (`denied: true`, no `tool_use_id`, no `change_key`); spawn counters skip it, while the outage detector and the guard-coverage check count it on purpose. | |
| `role_line_nudge` | Every spawn brief should carry a `ROLE:` line (one of `reviewer`, `fixer`, `lander`, `writer`, `docs`, `lookup`, `operate`, `other`) next to `TYPE:`: the role of its main deliverable. It is a usage-measurement tag and changes no routing. The spawn guard records it as `declared_role` and, since 0.31.36, when the line is missing or not one of those words, inserts one as the first line of the brief (inferred from the `TYPE:`: `lookup`, `research`, `survey`, `explore` and `verify` give `lookup`; `code-review` gives `reviewer`; the writer types give `writer`; anything else `other`) and says nothing (default `true`; false inserts nothing). It never denies or blocks a spawn. The self-review protocol makes a writer's reviewer carry `ROLE: reviewer`. | no |
| `type_line_nudge` | A brief's `TYPE:` value should be a task type or one of its aliases (see [Task type aliases](#task-type-aliases)). When it is neither, the spawn guard adds one short line of context naming the valid types, because an unknown TYPE routes and measures nothing (default `true`). It never denies or blocks a spawn. The raw value is still recorded as `declared_type`, and the canonical type an alias resolved to as `declared_type_resolved`. | no |
| `project_pins` | Respect project-pinned agents (default `true`). A project agent (`<project>/.claude/agents`) or user agent (`~/.claude/agents`) whose definition sets its own model and/or effort is your own tier choice: the spawn guard does not deny, nag or rewrite such a spawn over task weight (no best-fit deny, no over/under/parity notes, no `WARRANT:` requirement, no model autofill or rung swap). Role rules still apply (reporting contract, first action, review framing, `ROLE:` nudge); a pinned writer whose file carries no self-review protocol gets it appended; a `model` parameter that replaces the pinned model gets one non-blocking note. The premium cap is unchanged. The spawn audit counts pinned rows apart. Off judges pinned agents by weight like any other spawn. A project's `.claude/agents` folder is repository content, so whoever can change the repo can change the pins the guard respects. | no |
| `lead_effort_live_check` | Live lead-effort check (default `true`). While the `lead-effort-check` standing rule is enabled, the first Agent spawn of a main session compares the live effort in the hook payload (get_session shows the effort the session was created at, not the live one) with the lead target: below it, one non-blocking note to the lead; above it or equal, nothing (the above-target message was dropped in 0.31.36). Once per session, never a deny or a rewrite. Recorded as `lead_effort_live` and `lead_effort_target` in the spawn telemetry. | no |
| `lead_effort_rollout_id` | String, default empty. Empty means no switch: the built-in lead-effort target stays `xhigh`. A value names the `rollout.json` id (`config/rollout.json` under the state root) whose switch-on moves the target to `high`, in both the `lead-effort-check` wording and the live check; it never lowers. Nothing about your own rollout belongs in the repository, so set it in your own settings. | no |
| `routine_placement_note` | Routine placement note (default `true`). A PreToolUse hook (`hooks/routine-placement.mjs`) on the desktop scheduled-task create tool, and on the update tool when it sets a `prompt`, adds one advisory note: the effort pin of the working folder (with the model the pin is keyed to, for example `low, for claude-opus-5-5`; the pin does nothing on another model, and a task whose `SKILL.md` has no `model:` line starts on the composer's last-selected model, which the note says), the effort a new task starts at, the `/ac recommend` placement rule (recommend for parent and worker, create from the folder pinned to the parent's level) and, when `config/routine-pins.json` exists, the folder map. It also states the pin rule (see [Routines](#routines)) and whether the working folder's pin applies. It never blocks and writes no telemetry. False turns the note off. | no |
| `routine_pin_rule` | Routine pin rule (default `true`): the enforcement of the rule in [Routines](#routines). Two hooks: `hooks/cloud-routine-pin.mjs` (PreToolUse on `RemoteTrigger` create/update) and `hooks/routine-pin-check.mjs` (PostToolUse on the scheduled-task create tool). False turns both off. | no |
| `scheduled_task_worktree_guard` | Scheduled-task worktree guard (default `true`). `hooks/routine-placement.mjs` denies the desktop `create_scheduled_task` tool when the session's working folder is under a `.claude/worktrees/` path (either slash, any case). The app records the creating session's folder as the task's folder and the tool has no folder input, so the task would break when the worktree is removed; create it from a session in a stable folder. `update_scheduled_task` is not checked. False turns the check off. | no |
| `question_dialog` | Question dialog (default **`auto`**; `end-turn` or `allow`). A PreToolUse hook (`hooks/question-dialog.mjs`) on `AskUserQuestion` in the main session. A question dialog holds the session's turn open until you answer and everything sent to the session waits behind it, so the hook turns the dialog away and tells the agent to put the question, the options and a recommendation in the closing message of the turn. `auto`: only when someone could be waiting; `end-turn`: always; `allow`: never. See [Question dialog](#question-dialog). | no |
| `window_check` | windowsHide check (default `true`). A PreToolUse hook (`hooks/window-check.mjs`) on `Write` and `Edit` of `.js`, `.mjs`, `.cjs` and `.ts` files adds one advisory note when the new text adds a `child_process` `spawn`, `exec`, `execFile` or `fork` call (or its sync form) with no `windowsHide` in that call's arguments. Skips a call whose options are a variable or spread. Once per file per session; also runs in subagents. Never blocks; starts no process. | no |
| `struggle_detector` | Struggle detector (default `true`). A UserPromptSubmit hook (`hooks/struggle-detector.mjs`) scores each operator prompt (a message from another session is not an operator prompt and is skipped) for strong and weak corrections, repeated sentences and a correction right after the lead asked something. When 2 of the last 6 prompts score 2 or more it tells the operator (below xhigh: raising effort to xhigh may help; at xhigh or unknown: a missing fact or rule to name and record) and gives the lead one line. Cooldown 6 prompts, at most 2 per session, zero tokens otherwise, scores only in `telemetry/struggle.jsonl` (no prompt text). Extra patterns: `config/struggle-patterns.json` (example `config/struggle-patterns.example.json`). False turns it off. | no |
| `catchup_note` | Catch-up note (default `true`). `hooks/session-delta.mjs` (SessionStart snapshot, UserPromptSubmit diff) adds one short note, once per item per session, listing what arrived after the session started: new session-start standing rules, new MEMORY.md index lines (project and user), new CLAUDE.md lines, and always/never/from-now-on sentences the operator typed in other sessions in the last 24 hours (labelled with the project, quoted as data, advisory context only; only turns the harness marks as typed by a human count, and text from a cross-session message is never read as a directive; each transcript is read from its last 256 KB only, so on a busy session only the last few turns are seen and an earlier directive typed within the 24 hours can be missed). Capped at 2,000 characters; silent when nothing is new; lead only; never blocks. A standing rule counts as new only when its file entry has an `added` timestamp later than the session start (`scripts/rules.mjs add` stamps it; hand-written entries have none). Since 0.31.91 the standing-rules part keeps whole rules: rules get room before memory, CLAUDE.md and directive lines, whole rules are fitted greedily in priority order, a rule that does not fit is dropped whole and named by id ("+N more: <ids>, see /ac rules show <id>", the tail counted in the cap, a long id list ending at an id boundary with an ellipsis), and a rule dropped for room stays unseen so a later delta delivers it. State: `state/session-delta/<session>.json` (hashes only). False turns it off. | no |
| `live_sessions`, `related_repos` | Live sessions note (default `true`; `related_repos` default empty). A SessionStart hook (`hooks/advisory-b.mjs`) lists other sessions active in the last 2 hours in this repo and in the repos named by `related_repos` (a JSON map of repo name to related repo names, given as a string, for example `"{\"app\":[\"api\",\"docs\"]}"`; a native object or array in settings is ignored), and again on a prompt only when the set changed. Advisory, no tokens when none are live. | no |
| `peer_message_warning`, `known_peers` | Peer message warning (default `true`; `known_peers` default empty). Before SendMessage to a target that is not one of this session's own subagents (and not `main`) while its own subagents are running, one note says the message goes to another session and names the running subagents. No note for a known peer: a session that has already sent this one a cross-session message (a reply), or a name listed in `known_peers` (a JSON array of names given as a string, for example `"[\"coordinator\"]"` in `pluginConfigs`; a native array in settings is ignored). Once per target. Never blocks. | no |
| `coordinator_message_gate` | Coordinator message gate (default **`block`**; `warn`, `off`). A PreToolUse hook (`hooks/coordinator-gate.mjs`) on `SendMessage` and `mcp__ccd_session_mgmt__send_message`. In a **child session** (one another session started; the desktop app's own session record names its coordinator in `spawnedFrom`), a message to that coordinator must open with `QUESTION:`, `BLOCKED:`, `DONE:`, `CHANGE:`, `FINDING:`, `ANSWER:` or `CLOUD-TEST: <branch> <40-hex sha> [suite]` (exactly that shape on its first line; case, leading whitespace and markdown bold around the tag are ignored), because a status-only message wakes the coordinator for an expensive turn. The target may be the coordinator's session id (`local_...`), a reply address copied from one of its messages (`uds:...`, resolved from the `from` / `from-session` attributes in the child's own transcript), or its title (the app lets a session reach another by title; case and a trailing `[ref]` ignored). `block`: an untagged message is denied with one line ("Messages to your coordinator start with QUESTION:, ... Put status on your card or task list. If this needs the coordinator, resend it with the right tag."); `warn`: it is sent and the model is told to tag; `off`: nothing, and the session-start rule below is dropped. Passes untouched, never gated on a guess: messages between children, from a coordinator or a top-level session, to a subagent or teammate by name (any name other than the coordinator's title), from a subagent, structured (non-text) messages, a target that cannot be resolved, any lookup error. Nothing else is gated (no follow-up, repeat or after-`DONE` limits: a replay of three days of real messages, 2026-11-11 to 11-14, showed those rules stopped messages that mattered, while the tag check, with `FINDING:` added, lost one in 452). **The `block` default is our environment's default** (see [docs/DEFAULTS-ENVIRONMENT.md](docs/DEFAULTS-ENVIRONMENT.md)); set `warn` or `off` if your agents report differently. One row per gated decision in `telemetry/coordinator-messages.jsonl` (decision, tag, never text). | Yes, an untagged message to the coordinator (`block`) |
| `keep_warm`, `keep_warm_max_minutes` | Keep-warm for a lead (default `true`, cap 180 minutes; below 55 or 0 turns it off). A lead whose background helpers outlast its 1-hour prompt cache pays a full re-read of its whole conversation on the next turn. When the first background helper starts (none was running, no wakeup pending) the lead gets one line under 160 characters (0.31.36; a helper that starts while another runs gets none) to arm ONE wakeup 55 minutes out: a one-shot `CronCreate` (`recurring` false, a cron for now plus 55 minutes in local time), prompt `[ac-keep-warm] ping` (`ScheduleWakeup` `delaySeconds` 3300 where that tool exists; it is not in every harness). Only that short prompt counts as a ping, so a manual keep-warm prompt or a chat mention is left alone. At the ping, the hook says whether to re-arm: helpers still running and fewer than 3 pings (55, 110, 165 minutes) = re-arm one more; none running = do not re-arm; cap reached = let go. So nothing is armed while nothing runs (one trailing ping may fire up to 55 minutes after the last helper ends, and says do not re-arm), there is no polling loop (55 minutes is above the poll guard's 10-minute line), and a new background spawn starts the count over. A brief typed `lookup`, `explore` or `verify`, or with a `BUDGET:` under 40 calls, arms nothing: those helpers finish in minutes (bleed data, 1131 helpers: median 10.6 min of wall time, 9 in 10 under 55 min, ac-haiku and ac-sonnet-low p90 under 9 min), so their result lands inside the cache window anyway. A ping costs about 1/9 of the rebuild it prevents (simulation of one-shot 55-minute pings on real idle gaps: 0.13 u a ping against 1.14 u a rebuild at 200K context on opus; a 3 h cap saved the most). Claude Code 2.1.304 fixed 1-hour wakeups firing just after the cache expired; the 5-minute margin covers older builds. **Engine cache state (`keep_warm_engine_cache`, default `true`).** The hooks module `hooks/compact-floor.mjs` copies Claude Code's own `promptCache` state for the main session (2.1.333+, function hooks on) to `prompt-cache-<session>.json` in the plugin state root; keep-warm then arms nothing on a 5-minute cache (one line says so; a 55-minute wakeup would arrive cold), times the first wakeup from the reported expiry (never under 10 minutes or over 55), and logs each ping as early (more than 15 minutes left), on time or late to `prompt-cache-keep-warm.jsonl`; new miss causes go to `prompt-cache-misses.jsonl`. Both logs are capped at 500 lines. The file missing, unreadable, older than 2 hours or from another session, an older host, `--bare` or the option off = the fixed 55-minute timer above, unchanged. State: `state/keep-warm/<session>.json`. Rides the `PostToolUse` tick and `UserPromptSubmit` of `advisory-b.mjs` (no extra process). Never blocks. | no |
| `overdue_worker_warning`, `overdue_worker_minutes` | Overdue worker notice (default `true`, 22 minutes; 0 off). At the lead's next prompt or tool call after a background worker passes the limit, one note per worker. Start time from spawn telemetry; the worker ledger (`state/worker-ledger/`, pruned hourly after 7 days) is written by SubagentStart, SubagentStop and a `TaskStop` PostToolUse row; a worker counts as running only while its subagent transcript was written in the last 15 minutes (6-hour cap when no transcript is found), so a worker silent for 15 minutes stops being counted; a stop row also records the worker's final `STATUS:` word (`done`, `partial`, `blocked`, or null when absent; no message text) and, for the redo alert, a hashed sketch of the brief and its `TYPE`. Never blocks. | no |
| *(review verdicts)* | Always on, no option. A PostToolUse hook on `Agent` (`hooks/review-verdict.mjs`) records the `VERDICT:` line of a reviewer's result (a brief with `ROLE: reviewer` or `TYPE: code-review`) to `telemetry/review-verdicts.jsonl`. A foreground spawn is recorded from its result. A background reviewer's PostToolUse carries only the launch acknowledgement, so the hook remembers its agent id (`state/review-agents/`, pruned after 7 days) and a SubagentStop registration of the same script records the verdict when the reviewer stops; a spawn is never recorded twice. Reviewers launched before 0.31.14 was installed are not recovered. The decision register folds each row into the matching spawn row as `review_verdict`. See `docs/TELEMETRY.md`. | no |
| `fit_over_autofix` | Silent rewrite of an over-provisioned ladder rung (0.31.36, default `true`). A spawn that names an `ac-*` rung the best-fit check finds over-provisioned for its `TYPE:` gets `subagent_type` (and the `model` parameter, when the call set one) rewritten through `updatedInput` to the routed rung, with no message, only to a rung the session has shown registered (a namespaced `agent-companion:ac-*` rung on the call itself counts, since 0.31.41, so the first ladder spawn after a plugin load is rewritten too). The rewrite happens before the self-review block and the spawn row are built, so both see the rung that runs. A `PREMIUM: <reason>` line keeps the spawned rung (a `Rung: <reason>` line does the same for effort, see `effort_fit_policy`) and counts as the premium warrant (it skips the over-provisioned deny and the no-warrant deny); an unregistered rung, a project pin, a parity reviewer and an under-provisioned spawn are left as they were. Recorded in `silent_fixes` and `fit_before_fix`. | no |
| `effort_fit_policy` | Effort one step above the table (0.31.61, default `"rewrite"`; `"warn"`, `"off"`). A ladder-rung spawn whose model is right but whose effort is one step above the routing table's rung for its `TYPE:` is rewritten silently to the table's rung (`silent_fixes`: `effort_fit_rewrite:<from>-><to>`). `"warn"` gives a note only; `"off"` keeps the old two-step threshold. A `Rung: <reason>` line in the brief (brief label `RUNG`, like `PREMIUM:`) opts out and keeps the named rung; so does a `Rung reason: <why>` line (a line starting, after an optional list marker or bold, with `Rung reason:` and non-empty text; a mid-sentence mention, an empty value or `Rung reasons:` do not count). Either line exempts `effort_fit_rewrite`, `lookup_role_rewrite` and `fit_over_rewrite` (`PREMIUM:` exempts `fit_over_rewrite`). It does NOT exempt the No-Opus-writers rewrite (`opus_writer_rewrite`, operator policy 2026-11-14): a writer brief on Opus goes to `ac-sonnet-high` whatever the brief states. A stated rung on a larger over-provision is logged as fit (`statedRung`) instead of rewritten or denied. Default and why: usage audit 2026-11-21: 149 spawns ran one step above the table, about 58-75 extra units. | no |
| `live_capacity` | Live capacity of the resource queue (0.31.62, default `"on"`; `off`, `false`, `0`, `no`, or `CLAUDE_PLUGIN_OPTION_LIVE_CAPACITY`). A tracked run lease is charged what it measurably uses (clamped between 1 and its declared units), and the expected use of a new job comes from its history, so idle holders no longer block the box. `off` charges every holder its declared units. See [docs/resource-queue.md](docs/resource-queue.md#live-capacity-and-charge-follows-measure). | no |
| `stuck_holder_policy` | What the queue does with a STUCK holder (0.31.62, default `"flag"`; `"release"`). A run lease with no progress (CPU, I/O, new or ended processes) for 15 minutes while held past its expected hold is STUCK. `flag` keeps the lease and shows it in `status`; `release` frees it on the next sweep (logged once, the process is never stopped). Any other value counts as `flag`. Needs `reap_policy` not `off`. See [docs/resource-queue.md](docs/resource-queue.md#stuck-holders). | no |
| `reap_policy` | Reaping of a run lease's leftover processes (0.31.62, default `"on"`; `"dry-run"`, `"off"`; unknown counts as `dry-run`). When a lease is released, or its wrapper died, the queue stops the processes it recorded for it (children first, by pid and creation time). `dry-run` only logs what it would stop; `off` records and stops nothing. Never stops claude, Stream Deck, its own ancestors or anything matched by `reap_never`. See [docs/resource-queue.md](docs/resource-queue.md#reaping-a-leases-children). | no |
| `reap_never` | Comma-separated list of processes reaping must never stop (0.31.62, default empty): each entry is a case-insensitive substring of the process name, executable or command line, or `/regex/flags`. | no |
| `lease_tmp_dir` | Base folder for per-lease temp folders (0.36.14, default empty = the system temp folder). Every command the resource queue runs under a lease gets `<base>/ac-lease-<lease id>` as `TEMP`, `TMP`, `TMPDIR` and `AC_LEASE_TMP`, removed when the lease ends. **On by default**: with the option empty, queued runs get their folder under `os.tmpdir()`, which keeps leftover test sandboxes from piling up in your temp folder. Point it at a folder your antivirus already excludes to skip scanning of test and build temp files. `"off"` (also `0`, `false`, `no`, `none`) leaves `TEMP` alone. The value must be an absolute path: a relative or unexpanded one (`.`, `~/x`, `%TEMP%\x`) turns the feature off for that run and logs one line. See [docs/resource-queue.md](docs/resource-queue.md). | no |
| `lease_tmp_stale_hours` | Hours, default `24`. A queue release removes `ac-lease-*` folders under the `lease_tmp_dir` base whose lease is gone, that are older than this and that no recorded process uses; at most once an hour machine-wide. Nothing else in the base is touched. | no |
| `cpu.rateControl` (rule in `resource-rules.json`, not a plugin option) | What the queue does to a lease far over its declared size (0.36.14, default `"weight"`). A warm lease whose last two samples both show more than twice its declared cores, and at least 4 above it (0.36.17: one burst no longer counts), is flagged (`lease-over-declared` alert); on Windows its job drops to CPU weight 1 until its first sample at or under the declared size. `"off"` keeps only the flag; `"hard"` caps the job, which can fail timing-sensitive tests. See [docs/resource-queue.md](docs/resource-queue.md). | no |
| `cpu.testWorkers` (rule in `resource-rules.json`, not a plugin option) | How many workers a queued `vitest` run may start (0.36.17, default `{ "enabled": true, "reserve": 4, "floor": 4 }`). At the grant the queue counts the cores free at that moment, adds `--maxWorkers` to a plain `vitest` or `npx vitest` command and exports the number as `AC_TEST_WORKERS` for project configs. No flag when the command or the project's vitest config sets its own limit, a pool or a browser run. `enabled: false` does neither. See [docs/resource-queue.md](docs/resource-queue.md). | no |
| `lookup_role_policy` | Lookup role under another `TYPE:` (0.31.61, default `"warn"`; `"rewrite"`, `"off"`). A brief that says `ROLE: lookup` under a `TYPE:` other than lookup is judged against the lookup route. `"warn"` logs it only (`silent_fixes`: `lookup_role_logged:<model>/<effort>`); `"rewrite"` rewrites to the lookup rung (`lookup_role_rewrite:<from>-><to>`); `"off"` ignores it. Default and why: rewrite is held until a quality check of haiku on research-style lookups (usage audit 2026-11-21). | no |
| `foreground_guard` | Foreground-spawn guard for the main session (`fix` default since 0.31.36; `warn`, its old name, reads as `fix`; `off`; `block`). A spawn that left `run_in_background` out gets it set to `true` through updatedInput, with no message. An explicit `run_in_background: false`, a `FOREGROUND: <why>` line, a teammate spawn and a subagent's own spawn are left alone (the explicit false is only logged, `silent_fixes`: `foreground_logged`); a haiku-tier spawn stays exempt. On the desktop app and VS Code from Claude Code 2.1.302, which run the main conversation's subagents in the background themselves, the fix is skipped (the row says `background_by_harness`; the version is read from `CLAUDE_CODE_EXECPATH`, and when it is unknown, or fork subagents are turned off with `CLAUDE_CODE_FORK_SUBAGENT=0`, the fix stays). `block` denies unless the brief carries `FOREGROUND:`. Namegate then names the spawn. This plugin's own operating decision, not Anthropic guidance. | no |
| `fit_autofill` | A spawn that declares `WEIGHT:` but names no model gets the table's model filled in, instead of inheriting the lead's tier by accident. | no |
| `routing_profile` | Routes a declared `TYPE:` through **your** routing profile ahead of the shipped table (see [Routing profile](#routing-profile)). The kill switch: off means only the shipped table routes, from the next hook invocation, and the file is left untouched. On by default because the file exists only once you write a row. | no |
| *(spawning rule)* | Three operator-approved checks, always on (not a togglable option, same as the no-effort-stated warning below): a spawn naming no model anywhere is flagged even with no `WEIGHT:` declared; an opus/fable spawn from a session on a Claude Code build below the alias-resolution floor is flagged; the audit separately verifies the RESOLVED model against what ran. See [Spawning rule](#spawning-rule-operator-approved-2026-09-23). | no |
| `runaway_turns`, `runaway_usd` | Runaway-spawn flag. When a subagent finishes, its transcript is read (bounded: the last 8 MB, assistant records only) and its API turns counted and priced at list price. Over `runaway_turns` (default 300) or `runaway_usd` (default $40, price-derived, not a bill) it writes one row to `runaway.jsonl` beside `spawns.jsonl` and queues a one-line notice for the lead, delivered once to the lead: on its next prompt, which includes the turn that reports a background worker done, or right after a foreground `Agent` call returns (PostToolUse). A SubagentStop hook's own output is not relied on to reach the lead. Set either to 0 to turn that half off. | no |
| `session_budget_units` | Session budget advisory (default **350**; 0 turns it off). Adds up the plan units this WHOLE session has used, the lead plus every subagent: tokens priced at Sonnet 5 rates times the model's weight from `config/plan-weights.json` (plus the per-user override; one source of truth since 0.31.47, see [Percent allowance](#percent-allowance-budget-n)); a model whose weight is only assumed is counted all the same and reported as estimated. It reads only the bytes appended to each transcript since the last call, so it stays cheap. Each time the total crosses another multiple of the threshold, the lead gets ONE notice through the runaway-notice path (its next prompt, or right after a foreground `Agent` returns) saying how many units and what share of a ~2,860-unit week (100 x `unitsPerPercent` in `config/plan-weights.json`), and telling it that a hand-off does not save usage (auto-compaction handles context), what does cut spend (fewer, smaller spawns), and that a hand-over is for a plugin version change or the end of the job only. Advisory only: nothing is blocked or denied. A scan that has not yet caught up on a long history (it stops at a 2.5 s deadline and carries on at the next call) announces nothing until it is complete, so the first number is never an understatement. A forked or copied session carries its inherited history in its total, so its first prompt can announce the inherited level. Turns on a model whose weight is only assumed (haiku, fable) are reported as `estimated_turns`. One row per crossing in `session-budget.jsonl`. | no |
| `subagent_context_notice_high_tokens` | Handoff line for `ac-sonnet-high` and `ac-sonnet-xhigh` (shipped default **130000** since 0.31.65; ours, from the 2026-11 long-run sample where calls between 110K and 130K on these rungs were still productive; 0 or less falls back to `subagent_context_notice_tokens`). The lower rungs keep `subagent_context_notice_tokens`. | no |
| `subagent_context_notice_opus_tokens` | Handoff line for the `ac-opus-*` rungs (shipped default **120000** since 0.31.66; ours: an opus planner grew 40K in 6.5 minutes and overran the 20K gap below a 130K line; 0 or less falls back to `subagent_context_notice_high_tokens`). | no |
| `subagent_context_warn_tokens` | Warning, once per worker, below its handoff line: keep `<task>-handoff.md` current (shipped default **110000** since 0.31.65; ours; 0 = none; where it equals the rung's handoff line only the handoff notice fires). | no |
| `subagent_context_notice_tokens` | Subagent context notice, handoff line for the lower rungs (shipped default **110000** since 0.31.54, was 300000; 0 turns it off; raise it for a setup where workers are cheap or short). Default and why: operator data of 2026-11-13 (one Claude Code plan, Opus workers, 200k-class context window) showed long workers averaging 133k tokens of context per call, and execution calls (edits, tests, builds, git) were 37% of Opus worker cost, so a worker is told to hand off before it grows into that range. A PreToolUse hook that runs inside every subagent reads that subagent's own context size from its latest request (input + cache read + cache write). When it passes the threshold, or the subagent has just compacted (a `compact_boundary` in its transcript), the subagent is told ONCE, mid-run: past the size threshold, to finish the current step, commit and push its WIP, write `<task>-handoff.md` (done / left / first next action) and return `DONE: partial, handoff at <path>` (the lead then starts a fresh worker on the same rung from that file, not a resume; the `resume-doctrine` standing rule carries that clause); after a compaction (announced once per compaction), only `You compacted; re-read only what the next step needs and continue.`, with no wrap-up and no return (since 0.31.42: workers compact and keep going). With the old 300000 default and `autoCompactWindow` at 200000 a worker compacted before it reached the threshold, so the compaction signal was the one that fired; at 110000 the size notice comes first. At SubagentStop the lead gets a line next to the runaway flag (for a compaction alone it only says the worker compacted: no advice; after a size notice it says the worker was told to hand off and to continue from the handoff file with a fresh same-rung worker), and a worker the mid-run hook never reached is read once more and recorded as caught only at stop. Rows in `subagent-context.jsonl`; the `budget_notices` scout signal counts both logs over 24 hours. Advisory only. One extra `node` start per tool call (the lead's exits at once). | no |
| `subagent_auto_handoff` | Worker handoff record written by the plugin (0.31.67; default on; off = the 0.31.66 wording, the worker writes its own file). See "Worker handoff" below. | no |
| `subagent_handoff_limits`, `subagent_context_notice_repeat_tokens`, `subagent_context_hard_tokens`, `subagent_handoff_exempt_types` | Worker handoff (0.31.60). Switch (default on), repeat line (15000), hard limit (150000; 0 = none), exempt agent types (comma list, default empty). Default and why: operator decision 2026-11; usage review: calls over 150K were about 40% of subagent cost. See "Worker handoff" below. | |
| `subagent_ceiling_tokens`, `subagent_ceiling_repeat_tokens` | Subagent context ceiling (defaults **0** and **0**, both off since 0.31.39: workers compact instead of handing off, because lead handoffs were measured as saving nothing on 2026-10-09 and a 2026-10-27 compaction replay confirmed one fixed compaction point is enough; a positive `subagent_ceiling_tokens`, for example 175000, turns the nudge back on, and a repeat line above it, for example 200000, adds a second notice). The `shareOverCeilingPct` metric of the daily checkup keeps measuring against 175000 while the option is 0. The same PreToolUse hook as the context notice reuses its reading of the subagent's own context (no second file read). The first time the subagent's context is at or past the ceiling it is told ONCE to stop starting new work, write a handoff file (state, files touched, next step, open questions) and return, with the file path and STATUS: partial in its final message. Only sonnet/high, sonnet/xhigh and every opus rung (read from `config/model-tiers.json`) are nudged; haiku, sonnet/low and sonnet/medium never are, and any other agent type only when its transcript model is opus. A second notice fires only if the repeat line is set. When the nudge is on, the lead then starts a FRESH worker on the same rung that reads the handoff, never by resuming the old one (team-orchestration `references/harness-and-spawning.md`). The size notice above stays as the backstop; a compaction alone no longer asks for a wrap-up. **Rollout-gated:** it does nothing until `activeFrom` for change id `context-ceiling` in `rollout.json` (agent-companion state dir, `{id: UTC timestamp}`) has passed; a missing file, missing id or bad timestamp means off. Rows in `context-ceiling.jsonl` (UTC time, agent type, `agent_id`, context tokens, tier, `rung_class`). Advice only: never a deny. Evidence: 150K was the first ceiling (about 4.2% of the weekly limit at 10-02 volume, range 1.2-7.1%, modelled); a 10-16 simulation over 544 workers put 175K best (18% fewer handoffs, about 40K of headroom before the ~217K subagent compaction), and lines below 150K cost more. | no |
| `step_budget`, `step_budget_warn`, `step_budget_stop`, `step_budget_lookup_warn`, `step_budget_lookup_stop`, `step_budget_compaction_stop`, `step_budget_deny` | Helper step budget (default **on**). **Since 0.31.50 it is not a cap**: nothing a worker is told reads as a limit, and nothing is denied. The same PreToolUse hook as the context notice counts each subagent's own tool calls (one byte per call in `state/step-budget/<agent_id>.cnt`, keyed by the payload's `agent_id`; the lead's own session is never counted). A brief with **no** `BUDGET: <n>` line gets **no step note at all**: nothing at 80 or 120 calls (40 or 60 for `lookup`, `research`, `survey`, `explore` and `verify`). The first line a worker hears about its length is the long-run line at 150 steps (see the long-run row below). A brief that carries its own `BUDGET: <n>` line (10 to 9999, optionally followed by `calls`, `tool calls`, `steps` or `turns` and nothing else on the line; `1,000`, `2.5 hours` or `30 minutes` declare nothing) gets ONE checkpoint note when it reaches n steps, worded as a progress marker (`Step <n>: the checkpoint your brief set. It is a progress marker, not a cap, and nothing will interrupt your run. Carry on as you were and keep your detail file current.`), logged as a `checkpoint` row in `step-budget.jsonl`; at a value of 150 the long-run line covers it, so there is one note, not two. **`step_budget_deny` (default off) is the only switch that brings the cap back.** With it on, the numeric options apply: the lines are **80 / 120** for writers and every other or missing `TYPE:`, **40 / 60** for the lookup types (0 turns a line off), a `BUDGET: <n>` line replaces the stop value with the warning at 80% of it; the subagent is told ONCE at the warning line, `N of M steps used: finish, write your detail file, report what is left.`; once N steps have run the next call and every later one is DENIED with `Step budget reached: write your report now and stop.`, except a Write or Edit of a `.md`, `.txt`, `.json` or `.csv` file whose name says report, detail, handoff, review, summary, findings, analysis, verdict or notes; a subagent whose context compacts `step_budget_compaction_stop` times (default **3**, a whole number; **0** off) is stopped the same way and stays stopped, and a stopped helper that is continued with SendMessage keeps its count and its stop for 7 days. Each denied call writes a `denials.jsonl` row (guard `step-budget`). It is a deny, not `continue:false`, whose scope inside a subagent is unconfirmed. `step_budget` false turns the counting and the checkpoint off. A helper whose own transcript or brief cannot be found (an in-process teammate, say) is neither counted nor capped. Rows in `step-budget.jsonl` (see docs/TELEMETRY.md). Evidence behind the old lines: a week of helper transcripts, median 37 calls, p90 77, p99 115 (`tasks/usage-why-2026-10-06/bleed-data-detail.md`). The hard `maxTurns: 150` on the agent definitions was removed (see the long-run row). | no (yes with `step_budget_deny`) |
| `bash_tail` | Bash output tail (default **on**). A PreToolUse hook rewrites a known long-running Bash command (test, build, install) so its output goes to a file and only a short tail plus the file's path returns to context; the exit code is preserved exactly. See [Bash output tail](#bash-output-tail). `bash_tail_permission_modes` (default `bypassPermissions`; `any` lifts the limit) sets the permission modes it applies in. | no (rewrites the command, never denies it) |
| `diff_cap` | Diff cap (default **on**). A PreToolUse hook rewrites a Bash `git diff`, `git show` or `git log -p` call so one call returns at most 400 lines: more goes to a file, and the stat, the first 300 lines and the file's path come back to read by range. Exit status kept; stat, name-only, piped, redirected and background calls are never touched. **Applies only in the permission modes named by `bash_tail_permission_modes` (default `bypassPermissions`)**: Claude Code checks permission rules against the REWRITTEN command, so in any other mode an allow rule such as `Bash(git diff:*)` would stop matching it. Off = diffs print as written. | |
| `git_brief` | **Trial.** Git brief (default **on**). A SessionStart hook and a SubagentStart hook add ONE line of git state to the agent's context (branch, ahead/behind origin's default branch, uncommitted files, worktree, last commit, unpushed) and name the refresh command, `scripts/git-brief.mjs [landed <sha\|branch>]`, so agents stop running `git status`/`fetch`/`rev-list` by hand. Off with `false` or `CLAUDE_PLUGIN_OPTION_GIT_BRIEF=0` (unless the settings home sets that option: it wins, see [Settings](#settings)). See [Git brief](#git-brief-trial). | no |
| `read_dedupe` | Read dedupe (default **on**). A PreToolUse hook denies a Read of lines the SAME agent already read, when the file is unchanged since and the read would return 2,000 characters or more; the denial is one sentence and the identical call, repeated, runs. See [Read dedupe](#read-dedupe). | yes, on a covered repeat (never twice in a row) |
| `read_cap` | Read cap for subagents (default **on**). A PreToolUse hook caps a subagent's Read of a text file with no `limit` to `read_cap_lines` lines and tells the agent in the same reply how many lines the file has and how to read the rest (offset and limit, or `grep -n` first). Main thread, images, PDFs, notebooks and Reads with a limit are untouched. Also `CLAUDE_PLUGIN_OPTION_READ_CAP=0`. | |
| `read_cap_lines` | The cap of `read_cap`, in lines (default **300**). | |
| `read_budget` | Per-file read budget for subagents (default **on**). Read and shell reads (`sed -n`, `cat`, `head`, `tail`, `Get-Content`, `awk` line ranges) of one file count together: a nudge at 75% of `read_budget_lines` distinct lines (grep -n for the symbol, then Read offset/limit) and a denial of further NEW lines at the budget; the identical call, repeated, runs. Handoff and brief files, logs, binaries and files outside the repository are exempt. Also `CLAUDE_PLUGIN_OPTION_READ_BUDGET=0`. See [Read dedupe](#read-dedupe). | yes, on a repeat of the denied call |
| `read_budget_lines` | The budget of `read_budget`, in distinct lines of one file (default **400**; measured 2026-11-23 on 38 writers over 90K: 300 helped more writers but would deny a legitimate read of one 300-line module). | |
| `interrupted_worker_notice` | Interrupted-worker notice (default **on**). On the lead's next prompt, one line per background subagent an interrupt of the lead cut off (its transcript ends with `[Request interrupted by user]`), once each: name, description, time, its last handoff file, and to respawn it fresh on the same rung. How they are found: on a session whose Claude Code build is 2.1.335 or newer, the `Interrupt` hook (`hooks/interrupt-event.mjs`, fires once when an interrupt ends the main turn) records the event and the transcript scan runs only on the prompt after one (and for two minutes after it, for a worker whose marker is flushed late), plus a safety scan at most every 15 minutes for a worker stopped alone; the gate applies only once this session has recorded a first Interrupt event, so a session that predates the hook (an in-place plugin update) or has it switched off, and any older or unknown build, scans on every prompt. Event files are pruned with the other state. A host that does not know the event ignores the hooks.json entry silently. Each worker is claimed once, so the hook path and the scan never report it twice. | |
| `release_watch_hold_minutes` | Post-release watch hold delay in minutes (default **30**; 0 = notify only). `scripts/release-watch.mjs tick` (a scheduled job, every 10 minutes) checks the newest install at +1, +2, +4, +8, +12, +16, +20 and +24 h; a flagged check shows a line in lead sessions until answered, and unanswered for this long it writes a hold (`state/release-hold.json`). 0.31.89: only an explicit allow-list of waste and broken-worker flags can start a hold: `runaway`, `struggle`, `polling-waste`, `spawn-rewrites`, `queue-denied`, `no-final-status`, `partial-share`, `blocked-share`, `api-errors`, `hook-error-share`, `worker-bash-fail`, `handoff-hard-deny`, `handoff-end-block`, and the `guard:*` and `hook-signature:*` flags. Every other flag only notifies and never holds, including any flag added later: `units-per-worker`, `units-p90`, `context-over-150k`, `queue-clears`, `hook-timeout-share`, `worker-usage`, `usage-source-empty`, `spawn-row-gap`, `harness-refusals` and `insufficient-data`. Usage speed and usage cost are never a reason to hold; the flag notice tags each notify-only flag and says so, and tells agents that the check starts any hold by itself, so they never write `release-hold.json` and never stop work over usage speed. A hold file counts only when the check wrote it: `release-watch-checks.jsonl` must hold a `hold` row whose `at` equals the file's `since`, and a flag named in the file must be on the allow-list today (the `writtenBy: "release-watch"` marker alone is not enough, so a hand-written file that copies it is inert). A file that fails this blocks nothing at any scope; `status` (and `status --json` as `ignoredHold`) reports it as ignored, the next tick copies it to a dated `.ignored` file beside it and removes it, and `clear` or the operator's "clear hold" removes it and says "removed a hold file the release-watch check did not write" without announcing a lift. Lift with `node scripts/release-watch.mjs clear` or the operator's words "clear hold" / "release hold" (0.31.84: counted only at the start of a prompt, ending the clause, never as a question; only the operator lifts a hold, a lead's dismissal or an ack never does). `status` prints the schedule and flags, any dismissal, the verdict of each episode and how many episodes have none. Triage (0.31.84): the lead that sees a flag first analyses it. If the flagged events are designed behaviour or a counting error, it may run `release-watch.mjs dismiss --cause designed\|miscount --reason "<text>"` (no hold starts from that flag; the dismissal is logged in the operator's decision log); otherwise it relays the flag to the operator at once. Every flag ends with a verdict, `release-watch.mjs verdict --real\|--false --cause "<text>"`, or the operator's answer closes the episode as unknown. The operator overturns a dismissal with "reopen flag", which reopens the flag unanswered. An "ack" typed while a hold is on answers the flag but leaves the hold on. While held: new agents, resumes of idle workers, queue admissions and heavy commands are refused, and running workers are told to hand off (nothing is killed). Only a typed reply that says so answers the open flag ("ack", "acknowledged", "keep it", "it's fine", "no rollback" and plain equivalents); a question or a request for analysis leaves it open and the countdown running. The session that ran `claude plugin install\|update agent-companion` (the release owner, noted by `hooks/hold-message.mjs` in `state/release-owner.json`) sees the flag first while its transcript is live (written within 2 h); other leads see it only 20 minutes after the flag opened. With no known owner every lead sees it at once. The lead that sees it must relay it to the operator at once. `clear` also deletes `state/release-hold-sessions.json` (kept only while a lift still owes messages to the next lead). 0.31.91: the four hold options (`release_watch_hold_scope`, `release_watch_hold_minutes`, `release_watch_hold_min_events`, `release_watch_hold_min_n`) are the operator's to change, like clearing a hold: a subagent running `settings.mjs set` or `unset` on any of them is denied (the main thread is unchanged; `release_watch`, the changelog scout switch, is not a hold control and stays open). | |
| `release_watch_hold_scope` | What a hold refuses. `releases` (default): only `claude plugin install\|update agent-companion`, `plugin marketplace update`, and `git push` / `git merge` / `gh pr merge\|create` naming a `release/` branch (also `gh pr merge <n>` of a PR whose head is a `release/` branch: the head is read with `gh pr view`, in the directory the command runs in (a `cd X &&` or `Set-Location X;` before it, `-R`/`--repo`, `GH_REPO` and a PR URL are honoured), only for that command and only during a hold. All lookups in one call share one 2.5 s budget; if a lookup fails, the budget runs out, or the directory or repo cannot be worked out, the merge is refused, since `gh pr merge` needs the same network). One more refusal is kept on purpose: any `gh pr merge` that names `agent-templates` or `agent-companion` is refused with no lookup, because a merge to that repo's main reaches every user through marketplace auto-update, which the hold cannot otherwise stop. Only real commands match: an echoed push line, a commit message, a PR body or a heredoc not read by a shell is text, while `timeout`/`xargs`/`sudo` prefixes, unquoted `cmd /c` and `pwsh -Command`, `bash <<EOF`, `\| bash`, `$(...)`, backticks, `iex` and `eval` are parsed as the commands they run (anything that cannot be parsed with confidence is refused: a false deny costs one retry, a bypass ships a release past the hold). All other agent work continues, with a once-per-session notice. `all`: also new agents, resumes, queue admissions and heavy commands, and running workers are told to hand off (the 0.31.63 behaviour). | |
| `release_watch_owner_project` | Which project owns the release-watch flag and hold notices (default empty = detect). The notices go to the leads of the project that develops this plugin, not to every lead on the machine: a session owns them when its git root holds a `plugin.json` named like this plugin, or it ran the newest install. `*` = every lead (the old behaviour); a folder name or a path prefix (comma or semicolon separated) overrides the detection. Other sessions get no notice, and while a hold is on their guard text says the agent-companion lead handles it. | |
| `release_watch_owner_idle_hours` | Hours with no owner session prompting before ONE other lead claims each flag or hold notice (default **2**; 0 = no fallback). | |
| `release_watch_reminder_hours` | Each session is shown a flag or hold notice once, never on a turn the harness started itself (a worker result, a peer message, a timer); if it is still open this many hours after a session was shown it, that session gets one short reminder (default **12**; 0 = none). An ack typed in any session answers the flag only if it is an explicit ack (the word "ack" first, optionally with "flag", "release" or the version); a session that was shown the flag keeps the wider wording ("keep it", "no rollback", "looks good"). | |
| `release_watch_withdraw_legacy_hours` | Every session shown a flag or hold notice is recorded; when it is resolved each recorded session gets one line telling it to drop any pending ask. For this many hours after this version first ran (default **72**; 0 = off), a lead session older than the latest resolution gets one such line too, once, while nothing is open. | |
| `release_watch_hold_min_events` | Hold floor, events (default **8**; 0 = off). A flag with fewer events notifies but never holds. `runaway` (one event is a real fault) is exempt. | |
| `release_watch_new_metric_days` | Days a new metric is report-only (default **7**, the baseline length). A metric key whose first evidence is less than this before a release's install time (a new `hook-signature:*` or `guard:<name>/deny` key, or a metric added to the watch such as `hook-timeout-share`) has no full baseline: `status` shows it as "new, report-only until <date>" and it never flags or holds. What counts as a hook error: `hook-error-share` counts only hooks that broke (a crash, a non-blocking error exit, unparseable output); a deliberate guard refusal (the transcript marks it with `toolDenialKind` and a hook `permissionDecision`; older records fall back to the designed-deny wording list) never does, and still feeds `hook-signature:*` and `guard:<name>/deny`. A hook that timed out is counted apart in `hook-timeout-share`. | |
| `release_watch_alpha` | Significance level for a flag (default **0.01**, between 0 and 1). A metric flags only when it breaches its limit, meets its minimums, and a one-sided exact test of the window's events against the baseline rate also gives p below this level: binomial for shares and worker counts, Poisson for per-100, per-hour and count metrics. The test never adds a flag, and `status` shows p for each judged metric (a breach that is not significant reads "over the limit, not significant"). A baseline of 0 would make any single event impossible, so the baseline rate is floored at half an event in a typical baseline: a share of 1%, 0.1 per 100 spawns, 0.003 per hour. Mean metrics (`units-*`) and one-event triggers (`runaway`, `usage-source-empty`) are not tested. | |
| `release_watch_outage_gap_minutes` | Hook outage detection (default **15** minutes; 0 turns off both signals). While the hooks cannot start (for example node missing from PATH) no guard runs and no telemetry is written, so worker metrics measured over that span blame the release for the outage. The watch finds an outage from (a) a gap of at least this many minutes with no row in a tool-hook telemetry file (`bash-exit.jsonl`, `spawns.jsonl`, `subagent-starts.jsonl`; since 0.31.91 session-level rows such as `hook-timing.jsonl` do not count, because they keep arriving while the tool hooks are down) while worker transcripts show tool calls inside it, or (b) `hook_non_blocking_error` records saying the hook program could not be started, in 2 or more workers. Overlapping spans merge into one interval. Workers that ran during an interval are left out of that check's worker metrics (usage metrics keep them; if too few workers remain the check is inconclusive, as before). `status` and the check row show "hooks down <from>-<to>, N workers excluded", and the lead gets one notice per outage saying guards did not run for that span. An outage never flags or holds a release. | |
| `release_watch_hold_min_n` | Hold floor, samples (default **30**; 0 = off). Chosen from 93 check rows: 4 events over 34 spawns (spawn-rewrites) held all work overnight; 3-6 events over n 38-76 (blocked-share, handoff-*) are noise. For the guard and queue-clears flags n is active hours, so only the event floor applies; hook-signature events are workers, so a signature on fewer than 8 workers notifies without holding. | |
| `release_watch_min_window_minutes` | Shortest check window of the post-release watch (default **60** minutes). A check measures the activity since the later of the last conclusive check and the newest install; a shorter window waits for a later tick, so releases installed minutes apart share one check. Each check compares a release with the 7 days before that release was installed (0.31.76; not the first install of the chain). | |
| `release_watch_min_spawns`, `release_watch_min_workers`, `release_watch_min_bash` | Evidence floors of the post-release watch (defaults **30** spawns, **20** workers, **200** worker Bash calls per window). A check below them is `inconclusive` and the watch keeps going instead of closing clean. Measured on one busy machine; see `docs/DEFAULTS-ENVIRONMENT.md`. 0.31.91: a window worker with no `spawns.jsonl` row (its meta `toolUseId` matches no `tool_use_id` in the analysed span) cannot be attributed to a release and is left out of the worker metrics (reported as `noSpawnRow`; usage still includes it); skipped when no spawn row has a `tool_use_id`, for a worker whose meta has no `toolUseId` (time-based attribution is kept) and for workers under five minutes old. When most since-window workers lack a row, `status` and the check row show "no spawn row for N of M workers" and a notify-only `spawn-row-gap` flag is raised. A review spawn denied by the review-round guard leaves a `denied: true` row that the spawn metrics (spawn count, active hours, lead-hours) skip: it is not a spawn. | |
| `release_watch_ack_ttl_minutes` | How long a reply to an open flag stays a candidate while it waits for a human record in the transcript (default **10**, the tick cadence). Only a human prompt with ack wording answers a flag. | |
| `release_watch_finish_spawns`, `release_watch_finish_workers`, `release_watch_finish_bash`, `release_watch_finish_active_hours`, `release_watch_extend_hours`, `release_watch_cap_hours` | When a post-release watch is finished (defaults **100** spawns, **60** worker transcripts, **600** worker Bash calls and **6** active hours since the newest install, with a clean last verdict and no open flag). Not reached: one more check every **4** h, up to **72** h after the install, then the watch ends as `insufficient-data` (a flag that never holds). Several installs in one watch finish together. | |
| `release_watch_standing`, `release_watch_standing_hours` | The daily standing-health look (default **on**, every **24** h): the last 7 days against fixed ceilings and against the 28 days before, independent of any release. Findings show in one line per day at SessionStart (attended sessions only) and in `status`; it reports only and never starts a hold. | |
| `pr_wait` | PR/CI wait hint (default **on**; `CLAUDE_PLUGIN_OPTION_PR_WAIT=0` turns it off (unless the settings home sets that option: it wins, see [Settings](#settings))). One standing session-start line (the `pr-wait-hint` rule) pointing agents at `scripts/pr-wait.mjs`, see "PR and CI wait" below. Off hides only that line (as does `standing_rules: false`); the script still runs and still logs telemetry. | |
| `worker_wait_advisory` | Worker one-wait rule (default **on**; `CLAUDE_PLUGIN_OPTION_WORKER_WAIT_ADVISORY=0` turns it off (unless the settings home sets that option: it wins, see [Settings](#settings))). Workers get the lead's rule: one blocking call or one background command with a single completion check, no sleep, poll or watch loops. Two parts: the `worker-one-wait` spawn rule (one line in every spawn brief), and a hint from `hooks/poll-guard.mjs` the first time a subagent's Bash or PowerShell call looks like a wait loop (`gh pr checks`, `gh run watch`, a `sleep` of 5 s or more, a `while`/`until` loop that sleeps or polls). The hint names `scripts/pr-wait.mjs` and `run_in_background`; `run_in_background` calls and `pr-wait.mjs` itself are never flagged. Every match is logged to `telemetry/worker-wait.jsonl`. Whether a repeat is refused is `worker_wait_guard`. Separate from `poll_guard`. | only through `worker_wait_guard` |
| `worker_wait_guard` | Worker one-wait guard (default **`deny-repeat`**; `hint` or `off`; needs `worker_wait_advisory` on). `deny-repeat`: the first sleep, poll or watch loop a subagent runs gets the hint; a repeat by the SAME agent in the SAME session within `worker_wait_repeat_window_minutes` of its previous match is refused, and the refusal names the sanctioned wait (one `run_in_background` command that notifies on finish: `scripts/pr-wait.mjs` for a PR or CI run, a branch or a commit). After the window the hint is given again; every match restarts the window. `hint`: the hint once per worker, never a refusal (the 0.31.22 behaviour). `off`: the hook does nothing for workers. Refusals go to `telemetry/denials.jsonl` (guard `worker-wait`), every match to `telemetry/worker-wait.jsonl`. Only the loop shapes in `worker_wait_advisory` are matched; background calls and `pr-wait.mjs` never are. Evidence: on 10-16, 47% of hint rows were repeat polls by a worker that already had the hint; polling loops still cost 9.8 units a day. | yes, on a repeat inside the window |
| `worker_wait_repeat_window_minutes` | Window for `worker_wait_guard: deny-repeat`, in minutes (default **15**). Sized from 87 gaps between consecutive matches by one worker in `worker-wait.jsonl` (10-13 to 10-16): 59% within 10 minutes, 82% within 15, 86% within 20. | no |
| `gh_watch_guard` | Default **`deny`**; `off` turns it off. While one call is watching a run or PR with `gh run watch` or `gh pr checks --watch`, a second watch of the same repo, run or PR is refused for every caller (lead or subagent, any session), and so are two watches of one target in a single command. The refusal names `pr-wait.mjs`. A watch with no `--interval`, or under 30, silently runs with `--interval 30`. A claim lasts as long as the call can: the tool timeout (default 120 s) plus 10 s in the foreground; in the background the `timeout N` in the command, else 10 minutes, at most 6 hours. Refusals go to `telemetry/denials.jsonl` (guard `gh-watch`). Why: 13 parallel `gh run watch` calls on one run emptied the account's GitHub API limit. | yes, on a second watch of one target |
| `brevity` | Appends a short reporting contract to every spawned agent's brief (status line, blockers in full, outcome as facts, no narration) plus a peer-brevity clause on inter-agent messages. | no (an opt-in sub-toggle can block once per agent) |
| scope rule (no option) | Appends one short clause to a writer brief (build the smallest change that meets the ask; stop and report before creating a script, workflow, module, test file or feature the brief does not name) and to a lookup, research, survey, explore or verify brief (create no new files beyond the requested output and the `<task>-detail.md` detail file), chosen by `TYPE:`, else `ROLE:`. The self-review protocol gains one step: list anything built that the brief did not ask for, and remove it or flag it. Agent definitions (`ac-*`, `ac-browser*`) carry no `maxTurns`: a hard turn limit stops a worker that is making progress, so a long run is marked and reported (see the long-run row), never cut. | no |
| writer clause (no option, 0.31.54) | Appends one clause, `[agent-companion: writer]`, to every writer brief (a writer `TYPE:`, else `ROLE: writer`, `fixer` or `lander`), silently. It says: finish the task, but on the context handoff notice finish the current step, commit and push WIP, write `<task>-handoff.md` (done / left / first next action) and return `DONE: partial, handoff at <path>`; while fixing run only the affected test files and the full suite once at the end, in the background (unless a tier clause says the lead runs it). A brief with more than 4 deliverables also gets: work in stages in the brief's order, commit after each stage, stop at the next stage boundary at the handoff notice. Deliverables are the longest run of top-level numbered or bulleted items of one kind (a prose line ends a run; nested items, code, quotes and declaration lines such as `- ROLE: writer` are not counted), so a brief's several lists are not added together. Fewer deliverables, or a non-writer: no staging sentence. | no |
| `main_checkout_guard`, `main_checkout_notice_pattern` | Main-checkout guard (0.31.94). A session or subagent meant to run in its own worktree but sitting in the shared main checkout (a desktop worktree fallback, or an isolation "worktree" spawn that landed in its parent's tree) is denied a tracked-file edit and `git commit/switch/checkout/reset/merge/rebase/...` there, with one line: recover alone with `git worktree add` or EnterWorktree, then use absolute paths under it and `git -C <path>` (a worker already in a worktree is told to use that one). Only the main checkout the session itself sits in (or its worktree belongs to) is guarded: another repository's checkout, `git branch -d/-D` cleanup and a leading `cd <worktree> &&` pass. Cost: the hook exits on node:fs alone for every call that needs no check. A session that fell back and that the operator chooses to keep working in has no per-session way out: set `main_checkout_guard` to false. Reads, untracked files, linked worktrees and sessions never meant to be isolated (the operator's own use) pass. Main checkout = the nearest `.git` above cwd is a directory (same fact as `--git-dir` equal to `--git-common-dir`). "Meant to be isolated" = the first user message carries the `[agent-companion: worktree]` clause the spawn guard adds to isolation "worktree" spawns, or a non-user transcript record matches the desktop fallback notice pattern (wording unpublished: best-guess default, configurable). Cannot see: a fallback with neither marker nor a recognised notice looks like a deliberate main-checkout start and stays allowed; Bash writes other than those git verbs are out of scope. Denials are logged as guard `main-checkout`. | yes |
| long-run marker (no option) | Counts each subagent's own tool calls (one byte per call in `state/long-runs/<agent_id>.cnt`, keyed by the payload's `agent_id`; the lead is never counted, independent of `step_budget`). It marks a long run and never stops one. At 150 calls, and again at every further 100 (250, 350, ...): (1) the crossing appends one JSON line to `state/long-runs.jsonl`: `{ts, sessionId, agentId, agentType, steps, startedAt, durationMin, description, transcriptPath}` (`description` is the first line of the brief; `startedAt` the transcript's first timestamp; unknown fields are `null`); (2) the **worker** hears ONE neutral line per run, at the first mark (150) only (a second claim keeps it to one even when a call races past 150), as PreToolUse `additionalContext`: `Step 150: this is a progress marker, not a cap, and nothing will interrupt your run. Carry on as you were; the only ask is that you keep your detail file current.` A helper on a `BUDGET: N%` allowance alone gets its own notices instead, so it is logged but told nothing here; (3) the **lead** gets ONE line per worker per mark from its own session's advisory hook (a subagent hook cannot add context to its parent): `Long run: <name> is at <n> steps, <m> min. Nothing stops it.` (minutes are never negative, here and in the log rows) It is sent only for crossings in the last 6 hours and never reaches the worker. When a worker that passed 150 ends, one more row of `kind` `summary` is appended to the same log: `{kind, ts, sessionId, agentId, agentType, name, type, rung, steps, minutes, toolCounts, failedCommands, briefChars}` (which tools it used, how many Bash commands failed, how long the brief was), so the question "why was it long" has data. The scout reports the runs of the last 24 hours as the informational `long_runs` signal (dispatch none; silent when there are none), and `node scripts/long-runs.mjs` lists them with their summary row. Nothing here ever denies or blocks a call; only `step_budget_deny` brings a cap back. A helper the step budget has already denied is still counted, but a call denied on a crossing carries the deny reason, not the note. | no |
| `scope_tripwire`, `scope_tripwire_lookup_deny`, `scope_tripwire_writer_note`, `scope_tripwire_writer_deny` | New-file tripwire (default `true`; thresholds 1, 3 and 4). A PreToolUse hook on `Write` (`hooks/scope-tripwire.mjs`), inside a helper only: when the helper writes a path that does not exist yet and its brief (the first user message of its transcript) does not name it, the file counts. A lookup, research, survey, explore or verify helper (by `TYPE:`, else `ROLE:`) is denied at the first (`Your brief asks for no new files: report the proposal instead.`); a writer gets one note at the third and is denied from the fourth (`Check in with the lead before building more beyond the brief.`). Never counted: a file the brief names (by path, by name, or under a directory it names with a trailing slash), a `-detail.*` or `*handoff*` file, anything under the helper's scratchpad, an overwrite, the lead's own session, and any brief with no `TYPE:`/`ROLE:` or with a review or operate type. Each note or deny is a row in `telemetry/scope-tripwire.jsonl`; state is `state/scope-tripwire/<agent_id>.json` (paths, lowercased, pruned after 7 days). | yes (a deny) |
| `redo_alert` | Redo alert (default `true`). When the lead spawns a helper whose brief closely matches a task that already ran twice or more (a third attempt) in the last 24 hours; a single earlier partial run is a normal handoff and stays silent, the spawn gets one note for the lead: `third attempt at this task: re-brief it or move it up a rung instead of retrying`. Matching uses the worker ledger (`state/worker-ledger/`, every session's file): each SubagentStop row now also carries a hashed word sketch of the helper's brief (`bfp`, 96 hashes, no text) and its `TYPE` (`bty`). Two briefs match when they declare the same `TYPE:` and their word sets are at least 0.5 similar (741 pairs of real distinct briefs topped out at 0.38; a brief re-sent with an added paragraph scores 0.84 or more); a brief under 20 distinct words and any review (`TYPE: code-review`, `ROLE: reviewer`) never match. A run counts once per agent id. Each time the note goes out it writes one row to `telemetry/denials.jsonl` (guard `redo-alert`, outcome `note`; the count of earlier matches, the `TYPE` and the spawn). Advisory only; never blocks. | no |
| `standing_rules` | Injects operator-authored "always do X if Y" rules at session start, on matching prompts, on turns nobody typed (worker results, peer messages, CI events, timers; the built-in `event-turn-quiet` keeps those turns to a task-list update), and into matching spawn briefs. | no |
| `standing_rules_session_start_max_chars` | Character cap for the session-start standing-rules block only. Unset or 0 it equals `standing_rules_max_chars`, so behaviour is unchanged; spawn and prompt blocks always use `standing_rules_max_chars`. `rules.mjs budget` prints the cap and which option set it, per audience. | no |
| `standing_rules_fire_log` | Default on. Each injected standing rule appends a row to `telemetry/standing-rules-fires.jsonl` (see docs/TELEMETRY.md). Off writes nothing. | no |
| `knowledge_actions` | What knowledge records do when the action they govern happens (since 0.31.92): `operator` (default), `shadow`, `active` or `off`. `operator` shows agents the rules you stored yourself, as text at session start, on prompts, around tool calls and at spawn; a guard reminds and refuses nothing. `shadow` only writes `telemetry/knowledge-fires.jsonl`. `active` also delivers built-in and imported records, and a guard or `deny_first` record denies (3 `deny_first` denies per agent per session, then the text is injected). A record written by an agent is never delivered in any mode. See [docs/KNOWLEDGE.md](docs/KNOWLEDGE.md); labelled in [docs/DEFAULTS-ENVIRONMENT.md](docs/DEFAULTS-ENVIRONMENT.md). | no |
| `knowledge_capture` | Knowledge capture (default **on**; since 0.31.92). A worker's `LESSON:` line goes into a log that no agent is shown; `knowledge.mjs repeats` turns the repeats into a short list for you ([The repeat list](docs/KNOWLEDGE.md#the-repeat-list)). While `knowledge_actions` is `active`, remember words and frustration phrases in a prompt also inject a one-line pointer to the `remember` or `refine` skill; otherwise only the frustration row is written to `telemetry/knowledge-frustration.jsonl`. | no |
| `knowledge_check`, `knowledge_check_types` | Knowledge check (default **on**; since 0.31.57; `CLAUDE_PLUGIN_OPTION_KNOWLEDGE_CHECK=0` turns it off). See [Knowledge check](#knowledge-check). Off removes the spawn clause, the lead notice and the `knowledge-check-howto` rule. `knowledge_check_types` is the comma-separated list of task types whose spawn briefs get the clause (shipped default: the builder types). Both defaults are labelled with their environment in [docs/DEFAULTS-ENVIRONMENT.md](docs/DEFAULTS-ENVIRONMENT.md). | no |
| `memory_search_max_tokens` | Cap on what `scripts/memory-search.mjs` prints per call (default `2000` tokens, estimated at 2.4 characters per token; `0` = no cap; `--max-tokens N` sets it for one call). Lower-ranked hits are dropped whole and the last line says how many were left out. Each search also appends a row to `telemetry/memory-search.jsonl`; `node scripts/memory-search.mjs stats [--since 7d]` reads it. The default is labelled in [docs/DEFAULTS-ENVIRONMENT.md](docs/DEFAULTS-ENVIRONMENT.md). | no |
| `code_graph` | Opt-in code graph (default `off`, since 0.32.0). `off` does nothing: no work, no output, no file read beyond this option. `nudge` keeps a code-only graph (no LLM calls) of each repo named in `code_graph_projects` and adds one context line to Grep, Glob, grep-like shell commands and source-file reads that names the query command. See [Code graph (opt-in)](#code-graph-opt-in) and [ADR 0009](../../docs/adr/0009-code-graph-opt-in.md). | no |
| `code_graph_projects` | The repos `code_graph` applies to (default empty = none). While the code index is on, a repo that is also listed in `code_index_projects` gets no code-graph output: the code index wins (since 0.36.0). Comma, semicolon or space separated; an entry matches when it is a case-insensitive prefix of the repo's root folder name, or of the main checkout's folder name when the session runs in a linked worktree. A session that starts in a plain folder (not inside a git repo) matches the repos up to two levels below it by the same rule (since 0.32.2). | no |
| `code_graph_excludes` | Directories the graph leaves out (default empty = only nested repos), relative to the repo root; separate entries with `;` or a line break (names may contain spaces); an entry is `dir` or `project:dir`. Kept in this option, never in the repo. Subfolders that are themselves git repos or worktrees are always left out. A graph over graphify's size cap is reported as "graph too large" and is not offered to agents; add excludes to rebuild it. Changing the list rebuilds the graph once. | no |
| `code_graph_bin` | Absolute path of the graphify executable (default empty = look on PATH, then in the Python user Scripts folders). | no |
| `code_graph_nudge_cap` | Most code-graph nudges one agent (the lead, or each subagent) gets per session (default `3`; `0` = no nudges, the session-start line stays). A starting guess, not measured on this setup; tune it from the follow-up rate in `node scripts/code-graph.mjs stats`. Labelled in [docs/DEFAULTS-ENVIRONMENT.md](docs/DEFAULTS-ENVIRONMENT.md). | no |
| `code_store`, `code_store_roots`, `code_store_excludes`, `transcript_store`, `transcript_store_keep_days` | Local code and transcript store behind `code_index` and `lesson_recall` (default `off`, since 0.36.0). `code_store_roots` and `code_store_excludes` default empty; `transcript_store` defaults `off`; `transcript_store_keep_days` defaults `0` (keep all). Infrastructure: injects no text, never held out. | no |
| `code_index`, `code_index_projects`, `code_index_budget_tokens`, `code_index_read_narrow` | Cross-project code index (default `off`, since 0.36.0; needs `code_store`). Answers `code-index.mjs search` from the local store, adds a session-start line, and silently rewrites whole-word or fixed-string `grep` calls in Bash to an index answer. `code_index_projects` (default empty = no repo) is a comma, semicolon or space separated list (a repo in it gets no code-graph output; see [Code graph](#code-graph-opt-in)); an entry matches when it is a case-insensitive prefix of the repo folder name (or of the main checkout's folder when you work in a linked worktree). `code_index_budget_tokens` defaults `1500` (answer size, counted at 2.4 characters per token). `code_index_read_narrow` (default `off`) narrows a whole-file Read of a big source file to the symbol just searched for. See [docs/CODE-INDEX.md](docs/CODE-INDEX.md). | no |
| `lesson_recall` | Lessons anchored to a file, added as context before an Edit or Write of it (default `off`, since 0.36.0; needs `code_store`). Once per file per agent per session, at most 600 characters. Anchors are set with `code-index.mjs anchor`. See [docs/CODE-INDEX.md](docs/CODE-INDEX.md). | no |
| `memory_vault` | Keeps a local git history of the memory corpus in a separate repository, so a rewrite or truncation is no longer unrecoverable. Strictly read-only against the live corpus. **Off by default** (see [Memory vault](#memory-vault)). | no |
| `capacity_probe` | **Deprecated since 0.36.1, no effect:** the line below now rides on the session-start resource line (`shared_resources_line`), with no hook of its own, and this option is ignored. At session start, a one-line estimate of how many concurrent Claude Code SESSIONS this machine can carry right now (free memory / cpu count -> a concurrency budget and an idle-teammates-ok vs stop-between-rounds policy). Counts OS-level session processes (excludes the desktop app); in-process subagents/teammates share their parent session's process rather than counting separately. Read-only, cheap, wrapped so a slow or failing probe never blocks the hook. `scripts/capacity.mjs` also runs standalone (`--text`, `--per-agent-mb`, `--headroom-gb`, `--threshold`). | no |

## More options

Options that have no row in the Features table above. Descriptions are shortened from the option registry (`.claude-plugin/plugin.json`); `node scripts/settings.mjs list --all` shows every option with its current value.

| Option | Default | Does |
|---|---|---|
| `telemetry_tenant` | `"default"` | Tenant key sent with uploads when a telemetry endpoint is configured. |
| `telemetry_interval_cloud_min` | `10` | How often a cloud session ships telemetry at turn boundaries. |
| `telemetry_interval_local_min` | `60` | How often a local session ships telemetry at turn boundaries. |
| `ladder_check` | `true` | At session start, check that the ladder's generic worker definitions (agents/ac-*.md) are present and parse correctly, and that this session did not just load a copy OLDER than the version installed for its scope: an orphaned plugin-cache copy, or a copy... |
| `compact_window_drift_pct` | `20` | The daily scout raises `compact_window_drift` when the cache advisor's newest FULL-read recommended auto-compact window differs from the baseline recommendation by more than this percentage. |
| `fit_autofill_ladder` | `true` | When best-fit autofill sets a model on a general-purpose (or unnamed) spawn and the route names an effort, also rewrite the spawn to the matching ladder agent (agent-companion:ac-<model>-<effort>) so effort is pinned too, but only to a type the session has... |
| `isolation_demotion_notice` | `true` | Records gate2_fired in the spawn telemetry row when a spawn passes both a name and isolation; shows the caller no message. |
| `shared_tree_notice` | `true` | Tell the caller when a spawn has NEITHER a name NOR isolation: it runs in the lead's own working tree (can commit there, moving HEAD) and has no address to re-brief it later: the worst-of-both-worlds shape. |
| `namegate` | `true` | A background spawn from the main session with no name gets an advisory that an unnamed worker cannot be addressed later. |
| `namegate_autofill` | `true` | When namegate fires, also set a unique name (`<project>-<type>-<slug>`, sanitised to [A-Za-z0-9._-]) via updatedInput instead of only advising. The worker's brief gets no self-naming note (cut in 0.36.1). |
| `memory_brief` | `false` | Master switch for a spawn-time memory line in a subagent brief; the behaviour is chosen by memory_brief_mode, and memory_search must also be on. |
| `memory_brief_mode` | `"nudge"` | Which spawn-time memory behaviour runs when memory_brief is on. "nudge" (default): threshold-free and relevance-blind: appends one short line saying a searchable memory corpus exists, how many files this project has, how many other projects have one, and... |
| `memory_brief_max_hits` | `3` | How many memory pointers to append to a spawn brief at most. |
| `memory_brief_min_score` | `25` | In "pointers" mode, the raw BM25 score the top hit must clear before any memory pointer is added; nudge mode ignores it. |
| `memory_search_repo` | `true` | Also index the checked-out repository itself (walking up from cwd to the nearest .git) alongside the operator's user-scope memory corpus. |
| `memory_search_repo_globs` | `"CLAUDE.md,CLAUDE.local.md,.claude/**/*.md,docs/**/*.md,lessons/**/*.md"` | Comma-separated globs, resolved against the repo root, choosing which repo files the repo-scope memory search indexes. |
| `memory_search_max_file_kb` | `256` | Skip any repo-scope file larger than this before indexing it. |
| `memory_search_max_repo_mb` | `8` | Cap on total bytes indexed from the repo scope across all matched files. |
| `coverage_partial_ratio` | `0.5` | A day is flagged 'partial' (not fully silent, but under-recorded) when spawns.jsonl has fewer than this fraction of that day's real Agent tool_use calls seen in transcripts. |
| `resume_guard` | `true` | Advisory only, never blocks: on SendMessage to a background subagent this SESSION spawned, when that agent's own last activity is older than the cache TTL that applied to it (5m default, or 1h when its own writes show it used the 1h bucket) AND its last... |
| `resume_guard_min_tokens` | `50000` | A resume past the cache TTL is only worth flagging when the context that would be rewritten is at least this large. |
| `capacity_per_agent_mb` | `350` | How much resident memory one Claude Code session process is assumed to cost. |
| `capacity_headroom_gb` | `0` | Memory reserved for the OS and the current session before any of it counts toward the concurrency budget. 0 (default) computes it instead: max(4, 25% of total memory). |
| `capacity_concurrency_threshold` | `12` | Concurrency budget at or above which the probe reports policy "idle-teammates-ok"; below it, "stop-between-rounds". |
| `publication_leak_repos` | `""` | Extra repos (local path, owner/repo or git URL) the publication leak sweep scans, added to auto-discovery; used only when publication_leak_sweep is on. |
| `publication_leak_strict_repos` | `""` | Comma-separated repos the publication leak sweep treats as strict (class scope and own-script execution). |
| `publication_leak_owners` | `""` | Comma-separated GitHub owner/org logins trusted to (a) have their locally-discovered repos included in auto-discovery at all, and (b) have a publication_leak_strict_repos-listed repo's own script actually executed. |
| `publication_leak_token_file` | `""` | Path to a private token file (same format as LEAK_CHECK_TOKEN_FILE: one name per line, `prefix: xyz` for a prefix) fed into EVERY sweep scan: universal, applies regardless of a repo's strict status. |
| `checkpoint_auto_precompact` | `true` | On (default): every compaction of a main session writes a fresh data record (the same one checkpoint.mjs record writes, secrets redacted) and refreshes the checkpoint marker with no model step, so the restore after compaction always has something to bring... |
| `checkpoint_compact_min_tokens` | `140000` | The checkpoint tells the operator whether /compact is worthwhile: yes at or above this many context tokens, no below it. |
| `checkpoint_phase_min_minutes` | `20` | A chapter mark nudges a checkpoint only when the last checkpoint is older than this many minutes (or there is none). |
| `checkpoint_reinject_chars` | `3000` | After a compaction, the last this-many characters of the checkpoint state file are injected (plus the file pointers). |
| `worker_wait_rewrite` | `true` | With worker_wait_guard deny-repeat: a subagent's repeat sleep, poll or watch loop in Bash is not refused but run as the sanctioned one-wait form (run_in_background, with the loop cap) and the agent is told in one line. Since 0.36.6 a loop that waits and re-checks is refused by the wait-loop guard first (`poll_guard_busy_loop`); this rewrite then reaches only a plain `sleep` and loops under `warn` or `off`. |
| `poll_guard_noop_streak` | `2` | Consecutive prior ScheduleWakeup calls with noop:true that trip the hint on the next short-delay call. |
| `poll_guard_short_delay_seconds` | `600` | A ScheduleWakeup delaySeconds at or below this reads as a poll cadence rather than a long fallback heartbeat. |
| `poll_guard_busy_loop` | `deny` | `deny`, `warn` or `off`; the old value `rewrite` now means `deny`. A Bash or PowerShell loop, or a Monitor command, that waits and re-checks is refused, whatever it checks and however long it sleeps: `while` or `until` with a sleep, PowerShell `do`/`while`, a counted `for` or `foreach` over `1..N` that sleeps and re-checks or breaks, a `for` over a list that sleeps and breaks on a re-check, and a `while` or `until` that re-checks with no pause at all. The refusal names the one alternative that fits what the loop waits on (table below). `warn` adds the note and lets the command run. Left alone: a `for` over a list of work items, even with a pacing sleep, that never breaks on a re-check; `while read` streams; compute loops with no wait and no outside read; a walk up the parent chain; and text inside quotes, heredocs and here-strings (but the program quoted for `bash -c` or `pwsh -Command` is still checked, so wrapping a loop in `timeout` is no way round). `poll_guard=false` turns it off too, and `false` or `0` for this option also mean `off`. The feature holdout (`poll_guard` is a held-out feature) never turns this refusal off: only your own setting does. Since 0.36.11 the option also governs follows that nothing ends (`tail -f`, `Get-Content -Wait`, `logs -f`; see below). Since 0.36.6 nothing is rewritten: the 2 second pause that 0.36.4 inserted is gone. |
| `poll_guard_monitor_rearm_streak` | `2` | Consecutive prior Monitor calls with the identical description that trip the hint on the next re-arm. |
| `poll_guard_monitor_short_timeout_ms` | `600000` | A Monitor arm's own timeout_ms at or below this reads as a short-interval watch by construction; above it, a re-arm only counts toward the streak when it happened before that arm's own timeout could have naturally expired (a persistent/long watch re-armed... |
| `poll_guard_tail_bytes` | `131072` | How much of the caller's own transcript (tail, most recent bytes) the guard reads for prior ScheduleWakeup/Monitor history. |

Premium tiers are **capped and audited, never banned**. The failure mode was
unexamined defaults, not the model itself.

### Wait-loop guard: what a refused loop is told to do

One rule behind every row: wait once, on a completion, with a timeout, never in a loop. Each pass of a shell loop starts a process outside the resource queue, and antivirus scans every start.

| Loop re-checks | Use instead |
|---|---|
| a task output or log file | Run the command that writes it in the background with a `timeout`; read the output once, after the exit notice. |
| CI or a PR (`gh run`, `gh pr`, `gh api`) | `scripts/pr-wait.mjs <pr\|branch\|sha>` in the background; it ends on its own timeout. |
| a process (`Get-Process`, `tasklist`, `ps`, `pgrep`, `kill -0`) | Start it in the background with a timeout and act on the exit notice, or run one `Wait-Process -Id <pid> -Timeout <s>` with no loop around it. |
| a lock or marker file | One background command that blocks on the file event with a timeout (`FileSystemWatcher.WaitForChanged`), or ask the owning session to report when done. |
| a subagent's output or transcript | Spawn it in the background and wait for its task notification. |
| anything else | Run what you wait on in the background with a timeout; for something you did not start, end the turn or ask its owner to report. |

A subagent gets a different table, because a worker neither reads a task output file nor can be woken later: every row says to run the one wait in the foreground with a timeout of at most 600 s per call (the tool's own limit), and, for a job that can run longer, to split it into steps that each finish inside one call or return to the lead naming what is still running. The subagent row is unchanged.

Since 0.36.11 the same guard refuses a follow that nothing ends: `tail -f`, `tail -F`, `tail --follow`, PowerShell `Get-Content -Wait`, `docker logs -f`, `kubectl logs -f`, `journalctl -f`, bare or piped only into filters with no stop condition (logged as `loop-follow`). It is told to run ONE background command that ends on its own, for example `timeout <s> tail -f <file> | grep -m1 <marker>`. A follow that ends on its own (a later `grep -m`/`-q`, `head`, `sed '/x/q'`, `awk '/x/{exit}'`, `Select-Object -First`, a `timeout` in front, or `tail --pid`) is the one completion wait and is not refused, except that a follow of `/dev/null` or `nul` without `--pid` is refused even under `timeout` (since 0.36.13 it is a timer, logged as `loop-timer`): in the background it passes, in the foreground a subagent gets the one-wait notice. A backgrounded follow with nothing that ends it (`tail -f x &`) is refused too. The guard also reads inside `$(...)`, backticks, `sudo`, `ssh`, `docker exec`, `podman exec`, `kubectl exec --` and `xargs`. Not judged: a follow piped into a program the guard cannot read (`python`, `while read`), commands over 60000 characters, and the Monitor tool's streams.

Two behaviours to know. A `while` loop that checks a process (`Get-Process`, `tasklist`, `pgrep`) is refused with the process alternative even when a blocking call such as `WaitForExit` sits next to the check. The wait-loop cap (`wait_loop_cap_minutes`) now only sees a loop when `poll_guard_busy_loop` is `warn` or `off`, because the guard refuses it first.

## Code graph (opt-in)

The code graph stays in 0.36.0 so its trial can finish; removal is deferred to a later release. While the code index is on, a repo listed in `code_index_projects` gets no code-graph output (no session-start line, no nudges, no background build): the code index wins there. Every other repo behaves as in 0.35.1.

Since 0.32.0 the plugin can keep a graph of a repo's code and point agents at it before they grep. It is **off by default** and costs nothing while off: the hooks read the option and return. The decision record is [ADR 0009](../../docs/adr/0009-code-graph-opt-in.md).

- **graphify is a separate, free install.** The graph is built by the open-source graphify tool (PyPI package `graphifyy`, Apache-2.0), which the plugin does not ship. Build mode is code-only: no LLM call, no API key. Install it with pip (for example `pip install --user graphifyy`); the executable may not land on PATH, so either set `code_graph_bin` to its absolute path or leave it empty and the plugin also looks in the Python user Scripts folders.
- **Enable it for one repo.** Set `code_graph` to `nudge` and put the repo's folder name (or a prefix of it) in `code_graph_projects`, for example `/ac settings set code_graph nudge` and `/ac settings set code_graph_projects my-repo`. A linked worktree matches through its main checkout's folder name. A repo that is not listed is untouched.
- **Workspace folders (0.32.2).** A session whose folder is not inside a git repo but holds several (for example `<workspace>/repos/<repo>`) used to get nothing. Now the plugin looks for git repos up to two levels below it (at most 300 folders scanned, hidden and tool folders skipped, no descent into a repo), keeps the matches by the same prefix rule, and caches the answer for 10 minutes. The nudge names each matched repo with its exact `--repo` query command, and a search aimed inside one repo points at that repo's graph only. The session-start build runs once, one repo at a time, in the background.
- **What happens.** At session start the lead gets one line: the graph is ready, is building, or graphify was not found. If the graph is missing or stale (no graph yet, the commit moved, or it is more than 30 minutes old) a detached, hidden build or update is started, queued through the [resource queue](#resource-queue-the-one-invocation) when it is present; nothing waits for it. Each graph is per worktree or clone and lives under the plugin's state folder, never in the repo. While a built graph exists, a Grep, Glob, grep-like shell command (`grep`, `rg`, `findstr`, `Select-String`, `git grep`, `find -name`) or a Read of a source file gets one context line naming the query command, at most `code_graph_nudge_cap` times per agent per session. Nothing is denied and no tool input is changed; every hook error fails open. There is no mid-session refresh: a stale graph is refreshed at the next session start.
- **Query it.** `node scripts/code-graph.mjs query "<term>"` prints a capped answer (about 2000 tokens by default; `--budget N` changes it). The terms match symbol names. `--repo <path>` queries a named repo from any folder, and in a workspace folder `query --all` asks each matched repo in turn. `status` shows whether the graph is built and how old it is (in a workspace folder, one block per matched repo); `build` and `update` run the work by hand (`--background` detaches).
- **Measure it.** `node scripts/code-graph.mjs stats [--since 7d]` reads `telemetry/code-graph.jsonl` and the session transcripts: session-start lines by outcome, background starts, nudges by tool, queries (median time), and the follow-up rate, the share of nudges followed by a code-graph query within the agent's next 5 tool calls. The row format is in [docs/TELEMETRY.md](docs/TELEMETRY.md).

## Code index (opt-in)

Since 0.36.0 the plugin can keep a local index of the definitions and text of your repos, across projects, and of your past session transcripts. It answers a search with one short, capped answer instead of a sweep of greps and reads. It replaces the graphify code graph of 0.32.0; the code graph stays through the 0.36.0 release for repos that are not listed in `code_index_projects`, and its removal is planned for a later release. Everything is **off by default** and costs nothing while off.

The index needs Node with `node:sqlite`. The first build fetches the tree-sitter grammars it needs from the npm registry, pinned by version and hash. It runs in a hidden background process through the resource queue and stores its data under the plugin's state folder, never inside a repo. Set `code_store`, `code_store_roots`, `code_index` and `code_index_projects` to turn it on; `lesson_recall` and `transcript_store` are separate switches.

A new worktree of an indexed repository indexes itself: the first edit, the first search or a session start in it asks for a background job for that one folder, normally done in a few seconds. The first search waits up to 4 seconds for it (`CODE_INDEX_NEWVIEW_WAIT_MS`, `0` turns the wait off). If the folder's index cannot answer in time, or does not exist, the first line says why and the answer is a text search of that folder's own files, never another checkout's hits. Before 0.36.20 such a search silently used the main checkout's files. A job that is stopped or killed carries on at the next ask and says so in `build.log`. `status` shows when the index was last brought up to date and counts only the files a fill can still do. Details are in [docs/CODE-INDEX.md](docs/CODE-INDEX.md#new-worktrees).

Query it with `node scripts/code-index.mjs search "<one name>"` (a function, class, file or exact string; a sentence only as a fallback). Setup, the commands, what each hook does, what it will not rewrite, how it fails open and how its saving is measured are in [docs/CODE-INDEX.md](docs/CODE-INDEX.md).

## Session checkpoint (0.31.97)

A main session can offload its durable state (a rewritten `SESSION-STATE.md`, a data record, new decisions and rules routed to the places that already hold them) and leave a verified marker, so a compaction or an account switch does not start cold. Triggered by a `CHECKPOINT: account switch (session-sync)` line, a chapter mark, or by hand; re-injected after compaction. Contract, files and options: [docs/CHECKPOINT.md](docs/CHECKPOINT.md).

## Worker handoff (0.31.60)

A subagent's context is read from its own transcript on every tool call (subagents only; fails soft). Three lines, each an option with our value as the labelled default (0.31.65): at the **warn line** (`subagent_context_warn_tokens`, 110000) it is told once to keep its handoff file current; at the **handoff line** (`subagent_context_notice_tokens`, 110000 for the lower rungs; `subagent_context_notice_high_tokens`, 130000 for `ac-sonnet-high` and `ac-sonnet-xhigh`; `subagent_context_notice_opus_tokens`, 120000 for the `ac-opus-*` rungs) it gets the handoff notice, repeated every +15000 (`subagent_context_notice_repeat_tokens`): finish the step, commit and push, write `<task>-handoff.md` (under about 4,000 chars, files and line ranges instead of pasted code, the exact next step), end with `DONE: partial, handoff at <path>`; and at the hard stop (below) the deny. Where the warn line equals the handoff line (the lower rungs) only the handoff notice fires.
At the **hard limit** (`subagent_context_hard_tokens`, 150000; 0 = none) every tool call is denied except Write/Edit/Read of a `.md` file whose name contains "handoff" and plain git add/commit/push/status/diff/log, so the handoff gets written. Git is default-deny: only the options listed per verb pass (no force, delete, `-c`, `--git-dir`, `--output`, `--no-index`), a commit message must be one quoted literal, a heredoc with a quoted delimiter, or `-F` to a handoff `.md`, and nothing is piped, redirected or substituted. A refused Bash command is told why; after 5 refused calls in a row the reason opens with "N calls refused: write the handoff now or give your final reply" (there is no hard cap). A worker that reaches the hard limit with no earlier notice (a long single step, the notice switched off) learns what to do from that deny text, which carries the full instructions.
A worker that ends past the soft limit with no completed STATUS and no handoff file is asked once (per agent id) to write it first.
When a worker ends with a handoff, the lead is told to spawn a fresh worker of the same agent type and model with that file.
**Auto record (0.31.67, `subagent_auto_handoff`, default on).** At the first handoff notice the hook itself writes `<stem>-<agent id, 8 chars>-auto-handoff.md` (once per agent): in the directory the brief names for its outputs (the directory of a `*-handoff.md` or `*-detail.md` path, else a path under `/tasks/`), otherwise in the state directory under `auto-handoff/`; the stem is the brief's `<stem>-handoff.md` name or the agent type. It holds the brief verbatim, git state (branch, HEAD, pushed or not, commits ahead of origin/main, diff --stat, uncommitted files), files edited, test and CI commands with their last result, the last assistant messages, and an empty "Next steps (worker adds)" heading. The notice then asks the worker only to append at most 10 lines of next steps, push anything safe, and return `DONE: partial, handoff at <path>`. At the first hard-stop deny the record is rebuilt and the worker's next-steps lines are kept. The file is capped at 12 KB, values that look like secrets (API keys, tokens, passwords, bearer headers, URL credentials, JWTs) are redacted, and every failure (missing transcript, no git, unwritable directory) leaves the old notice wording. Set `subagent_auto_handoff` to false for the 0.31.66 behaviour.
**What counts as handed off (0.36.20).** Before 0.36.20 only a closing message that was exactly `DONE: partial, handoff at <path>` counted. Workers rarely write it: in the last stretch of 0.36.19, 29 of 30 workers that hit the handoff limit closed with `STATUS: partial` and named the file in other words, so only 4 of 30 leads were told that a worker had handed off, and release-watch counted the rest as unfinished work. The lead's "handed off, spawn a fresh worker" notice and release-watch's count now read the closing message the same way, and each asks for a little more on top.

- **The wording.** The exact words (also after a `STATUS: partial.` start), or a `Handoff:` or `Handoff at` label naming a `.md` file. The file can have any name.
- **The worker wrote the file itself.** A Write, an Edit, or a shell, node or PowerShell write that worked, also through a variable (`F=notes-handoff.md; cat >> "$F"`). A write by any other program (an inline Python line, `cp`, a script of the worker's own) counts in release-watch's count from 0.36.21 when the file the report declares was changed during the run and at least one call of the worker that can write (not a plain look such as a Read, `cat`, `tail` or `ls`) names that file, in its command or in a script it wrote (a failed call does not count). The end-of-run hook checks the modified time once (from the worker's start to a few seconds after its end) and stores the answer in `handoff-file.jsonl`, so the count later gives the same answer even if the file changes again or is deleted. A change by someone else (another worker, a hook) is not enough. For the plugin's own automatic record the file must also have been changed after the plugin wrote it. Runs from before that have no stored answer and are read from the transcript alone. A failed write is not a write. A file that is only mentioned, the handoff the worker was started from, a `<path>` placeholder and a file the worker never wrote do not count. For the notice the record the plugin wrote for the worker counts too; for release-watch's count it does not.
- **Release-watch: planned.** A partial worker counts as planned when the handoff is its ending. Either its last report declares the handoff (the wording above) and it wrote that file, or it met a soft, hard or end-block limit itself, wrote a handoff file and did nothing after the last write (the plugin's own return row does not count). A test or tidy-up between the write and the declaring report is fine. Work after the report undoes it: a file edit other than a `.md`, a command that changes something, any other tool (reading, `git status` and cleanup are not work). So does a later report that is longer or has a new status; a short reply to a stale wake-up does not.
- **Release-watch: still partial.** A worker that stopped at the lead's own line with only prose or a shared state file (a brief that wants this counted should end with `DONE: partial, handoff at <state file>`), a worker that was blocked, failed or done, one that declared the plugin's record without writing anything, and one whose write failed.
- **The notice.** The exact words alone are enough. Any other form is sent only for a worker that was near a limit: a warn, soft, hard or end-block row of its own, or its context at the warn line (the soft line where there is no warn line). A small worker blocked for another reason, or a finished worker that labels its deliverable "Handoff:", is not reported as handed off. The hook checks that the file exists; release-watch does not, so cleaning a temp folder never changes an old verdict. The numbers are in the 0.36.20 changelog.
`subagent_handoff_limits` is the switch (default on); `subagent_handoff_exempt_types` lists agent types left out (default empty). An explicit 0 in your config is honoured. Rows: `handoff-limit.jsonl`.
Defaults and why: 110K and 150K from usage review 2026-11 (calls over 150K were about 40% of subagent cost); the older `subagent_ceiling_tokens` nudge stays as it was.

## Writer split (0.36.1)

A writer that runs out of room ends partial. At spawn the guard estimates a writer brief's footprint and tells the lead when one worker is unlikely to fit. It never blocks.

The estimate is 12K tokens of base, plus the brief, plus 6K per deliverable, plus twice the size of the files the brief names (at 2.4 characters per token; sizes come from the code index when it is active for the repo, else from a file stat). The lead gets a warning, with a split by file group, when the estimate passes 60% of a 150K window, when there are more than 4 deliverables, or when the brief spans code, a build or install step and a review. When the code index is active, a writer whose brief names a file over about 300 lines also gets that file's top-level symbols and line ranges, so it reads ranges instead of the whole file.

| Option | Default | Meaning |
|---|---|---|
| `writer_split` | `true` | Off turns the whole feature off: no warning, no map, no row. Eligible for holdout. |
| `writer_split_max_deliverables` | `4` | More deliverables than this is flagged. |
| `writer_split_window_tokens` | `150000` | The window a writer should fit in; 0 turns the share check off. |
| `writer_split_max_share` | `0.6` | Share of that window that is flagged. |
| `writer_split_map_budget_tokens` | `800` | Size of the line-range map; 0 sends none. |

One row per writer spawn goes to `telemetry/writer-split.jsonl` (estimate, share, deliverables, flag and reasons, map size). The feature ledger tracks the share of writer spawns that end partial or at the handoff limit, held-out against control.

## Artifact watch alerts (0.31.69)

An Artifact watch is the live comment subscription behind `ArtifactComments`. When one fails to arm (for example the artifact belongs to the other claude.ai account after an account switch) nothing is written anywhere until the session lists its watches. Two hooks make that visible, locally (no network, no Discord):

- `hooks/artifact-watch.mjs`, PostToolUse on `ArtifactComments` and `Artifact`. Only structured fields count: an `arms[]` entry whose state means failure (failed, or matching fail/error/drop/revok/expir/denied/unauthor), or a `watches[]` entry with `connected: false`. Pending, arming or connecting states do nothing. The one text form is the client's "NOT watching: the live subscription failed to arm" line in an `Artifact` publish result that has no structured fields; comment text is never read. The session gets one directive: call `PushNotification` once (session title, artifact, reason), say the same in its next reply, and fix it by switching back to the account that owns the artifact (a watch cannot run from another organization's account, even with editor access; re-sharing may help only for an artifact in this account's own organization, unverified). The directive is printed before the state is recorded.
- `hooks/artifact-watch-start.mjs`, SessionStart on `resume` and `compact`. A session that holds watches (recorded by the hook above, or `publishedArtifacts` in the desktop session record, cached 10 minutes) is told to list them once with `ArtifactComments {"action":"watch"}`. Silent otherwise. No transcript scan.

Dedupe is a state transition, not a timestamp: per session and url the last observed state (ok or failed) is kept. An alert fires when a url goes into failed from ok or unknown, once per failure episode; it stays silent while the url stays failed (a new `at` or `since` does not matter) until the url has been seen working again, or one reminder 24 h after the alert. State: one file per session, `~/.claude/agent-companion/state/artifact-watch/<session>.json` (temp file + rename; an unreadable file is never overwritten and the directive still prints), `artifact-watch-alerts.jsonl` (append-only, one record per alert), `artifact-watch-index.json` (session metadata cache, 10 minutes, capped at 4000 records walked and 120 indexed).

Option `artifact_watch_alerts` (default `true`); off silences both hooks.

CLI (arguments are stable; session-sync calls it after an account switch):

```bash
node scripts/artifact-watch.mjs scan [--since <iso>] [--json]   # sessions with failed arms not yet alerted (transcript tails, last 24 h by default)
node scripts/artifact-watch.mjs simulate --session <id>          # real hook, isolated temp state dir (never real state); directive once, nothing on a repeat; --reset clears it
node scripts/artifact-watch.mjs status [--json]                  # alerts sent (simulated records excluded)
```

## Delegation guard

`delegation_guard` enforces "the main session delegates" at the tool call rather than in a document. It counts the main thread's execution-class calls (`Bash`, `PowerShell`, `Edit`, `Write`, `NotebookEdit`, `Read`, `Grep`, `Glob`); an `Agent` spawn or a `SendMessage` that actually runs (PostToolUse, so a spawn another guard denied does not count) ends the streak. When a call brings the streak to `delegation_threshold` (default 4, minimum 2) the guard fires and the streak restarts at 0:

- `"warn"` (the shipped default): the guard does not stop the call, and the model receives the instructions as `additionalContext`. The guard decides nothing on the call, so the normal permission prompt still applies.
- `"block"`: the call is denied with the same instructions. They state the streak and the threshold, and the next step: spawn a ladder rung with the `Agent` tool (`subagent_type` set to the rung the routing table names for `subagent-worker`, or whichever rung it names for the task type, with `run_in_background: true` and `TYPE: <task type>` on its own line in the brief). They warn against a model-less general-purpose, Explore or Plan spawn, which `inherit_guard: block` refuses from a premium lead.
- `"off"` (also spelled `"none"`, `"disabled"`, or the legacy `false`): nothing is counted.

The escape hatch is the restart itself: a lead that genuinely needs one more read on the main thread repeats the denied call, and it runs as call 1 of a new streak. So block is a speed bump every `delegation_threshold` calls, not a wall. Never counted or blocked: any call from inside a subagent, and `Agent`, `SendMessage`, `ToolSearch`, `AskUserQuestion`, `TaskStop`, `TaskOutput` and every `mcp__` tool (an agent bus's messaging and task-board tools included), so a stopped lead can always delegate, message a worker and ask the operator. Every firing increments `fired` in `state/delegation-streak.json`, which makes the [`delegate-reminder`](#delegate-reminder-the-direct-answer-to-my-delegation-rules-stop-being-followed) standing rule due on the next prompt (once per firing), and writes a `denials.jsonl` row (`outcome: "deny"` or `"warn"`).

`delegation_guard_scope` decides which main threads count. Under `"attended"` (the default) a headless session is left alone: a `claude -p` run, an SDK program, a woken or dispatched worker, a background session, a separate-process teammate. It is the delegate, and doing the work itself is its job. Claude Code marks those sessions with `CLAUDE_CODE_SESSION_ATTENDED=0` in every hook's environment ("1" in an attended terminal, desktop or IDE session); the guard passes a call with exactly `"0"` through uncounted. The variable is undocumented, so an absent value counts, as it did before the option existed, and the guard records per session what it saw: if a day of counted calls saw it nowhere, the calibration scout's `attended_env_missing` signal fires, because the harness has stopped setting it and headless workers are being counted again. `"all"` counts every main thread, headless ones included.

Tool calls a remote session has this machine run (hook `session_id` `"served:<caller>"`) are never counted: they are not this machine's lead, and every unknown caller would share one streak.

Until this fix the guard required `agent_type === "main"`, which no real main-thread payload carries, so it never ran outside its own tests. Any mode that acts is therefore new behaviour on every install, which is why the shipped default is `"warn"`.

## Question dialog

A question dialog (Claude Code's `AskUserQuestion` tool) holds the session's turn open until you answer, and everything sent to that session waits behind it: messages from other agents and worker results. Measured on one machine over 78 dialogs (2026-11-01 to 11-11): queued messages waited a median of 72 minutes (p90 over 7 hours), 31 dialogs had worker results or messages from other agents stuck behind them, the worst held 17 items for 473 minutes, and a question asked in the closing message of a turn blocked nothing (20 of 20 sampled messages to such sessions were handled normally).

So `hooks/question-dialog.mjs` turns the dialog away in the **main session** and tells the agent what to do instead: carry on with everything that does not depend on the answer, then put the question, the options and a recommendation in the closing message of the turn (or the app's end-of-turn question tool, if there is one) and end the turn. The text is the same every time; a second attempt gets no extra warning. A subagent's own call is never touched, and the hook never blocks any other tool.

Option `question_dialog`:

- `auto` (default): the dialog is turned away only when someone could be waiting: this session has helper agents running, or it has received a message from another session, or another session was active on this machine in the last two hours (read from Claude Code's own session records in `~/.claude/sessions`; where that folder is missing, from the repo's session transcripts as the live-sessions note does). Otherwise the dialog opens as usual.
- `end-turn`: always turned away.
- `allow` (or `off`): the plugin never interferes.

A session in plan mode always gets its dialog (you are at the keyboard, planning). Any problem reading state, or an input the hook cannot read, lets the dialog through. Each time the hook turns a dialog away it writes one row to `telemetry/question-dialog.jsonl` (the rule that fired: `helpers`, `live-sessions`, `peer-message` or `end-turn`; see `docs/TELEMETRY.md`). A busy session counts as live while its process is alive, because Claude Code stamps its record on a status change only. Set it with `/ac settings set question_dialog allow` (or `end-turn`, `auto`).

## Bash output tail

Every character a tool returns is re-read from the prompt cache on every later call of that agent, so a 3,000-line test run is paid for hundreds of times. `hooks/bash-tail.mjs` (PreToolUse on `Bash`, main thread and subagents) rewrites a **known long-runner** so the output goes to a file and only the tail comes back. Rules and the generated shell: `hooks/lib/bash-tail.mjs`. Decision record, with the alternatives it beat: [`docs/adr/0004-bash-output-tail.md`](../../docs/adr/0004-bash-output-tail.md).

- **Wrapped:** `npm`/`pnpm`/`yarn` test, ci, install and build scripts, `vitest`, `jest`, `pytest`, `cargo`, `go`, `dotnet`, `make`, `gradle`, `mvn`, `tsc`, `node --test`, `docker build`, and similar. Never a command the list does not name.
- **Never touched:** a command with a pipe, a redirect, `&`, a subshell, `$( )`, a compound statement (`if`, `for`, `while`), `source` / `.`, `run_in_background`, a watch flag (`-w`, `--watch`, `--ui`, `--continuous`), a machine-readable-output flag including the separate-argument forms (`--reporter json`, `-f json`, `--junitxml report.xml`), `--help`/`--version`; any `git` command; short commands that are not runners. Dev servers, watchers and interactive tools (`vite`, `next dev`, `wrangler dev|login`, `ng serve`, `playwright show-report|codegen`, `cypress open`, `pytest -f|--pdb`, `*:watch` scripts, `make run|serve|dev`, `bootRun`, `spring-boot:run`, and so on) are never wrapped, and a chain is left alone when ANY segment is one of those or is not a known runner (`npm install && npm run dev`, `cargo build && cargo run`).
- **What comes back:** before the command runs, one line names the output file (so a run killed by the tool timeout still tells the agent where its output went). Output of 80 lines / 8,000 bytes or less then prints whole (and the file is deleted). Above that: `[ac-bash-tail] exit N; L lines, B bytes of output; last K lines below. Full output (grep or Read it): <path>` and then the last 60 lines of a failed run or the last 20 of a passing one, capped at 10,000 characters (the END is kept, so one huge line shows its tail). A failed run also gets up to five summary-looking lines (`FAIL`, `failed`, `passed`, `Tests:`, `ERR!`, `SUMMARY`) from EARLIER in the file, for runners that print the summary first. stdout and stderr are merged, as they are in the tool's own result. Files live in `<tmp>/ac-bash-tail/` and are pruned after 3 days. The file is not size-capped (see the ADR).
- **Exit code and failures:** the command runs inside a `{ }` group (so `cd` still sticks) and its status is re-raised with `(exit N)`. If the output file cannot be created, or `set -e` (errexit) is already active in the shell, the original command runs unchanged.
- **Permission rules:** Claude Code checks permission rules against the REWRITTEN command in every mode. Allow rules (`Bash(npm test:*)`) stop matching it, so the rewrite applies only in `bypassPermissions` unless `bash_tail_permission_modes` says otherwise (`"any"`, or a comma list such as `"bypassPermissions,acceptEdits"`). Deny and ask rules apply even in `bypassPermissions` and match the helper commands the wrapper adds (`rm`, `tail`, `grep`, `printf`, and the redirect), so the hook reads `permissions.deny` and `permissions.ask` from user, project, local and managed settings and leaves the command alone when any rule could match the original or a helper (logged as `permission-rule:deny|ask`).
- **PowerShell** is out of scope: different syntax, and the `PowerShell` tool is not matched.
- **Opt out:** `bash_tail: false` (or `CLAUDE_PLUGIN_OPTION_BASH_TAIL=0` (unless the settings home sets that option: it wins, see [Settings](#settings))). A command can also opt itself out by piping or redirecting, for instance `npm test 2>&1 | cat`.
- **Measure it:** `node scripts/bash-tail-report.mjs [--days N] [--json]` reads `telemetry/bash-tail.jsonl` (see `docs/TELEMETRY.md`): runs wrapped, bytes produced vs characters returned, known runners left alone and why.

## Git brief (trial)

A 7-day transcript count (2026-09-27 to 10-04) found about 5,100 Bash calls that only READ git state, 882 of them `git fetch origin`, each costing a turn. `scripts/git-brief.mjs` answers them in one call, and a hook puts the answer in front of the agent before it asks.

- **The injected line** (SessionStart for the main session, at every source: startup, resume, clear, compact; SubagentStart for every subagent), about 250-450 characters depending on the path lengths:
  `Git: feat/x | ahead 2 behind 0 origin/main | uncommitted 3 | worktree C:/repo/wt | last <sha> chore: release 0.29.32 | unpushed 2 | refresh instead of git status/fetch: node "<plugin-root>/scripts/git-brief.mjs" [landed <sha|branch>]`
  A detached HEAD reads `detached@<sha>`; a repository with no `origin` reads `no origin`; a branch with no upstream reads `unpushed N (no upstream)` (commits no remote has). Outside a git repository, or on any error, nothing is injected and nothing printed.
- **The script:** `node scripts/git-brief.mjs` prints that line without the hint. `node scripts/git-brief.mjs landed <sha|branch>` prints one line: `ON main (<sha>)` (an ancestor of origin's default branch), `ON main (cherry-picked)` (every commit that is not an ancestor has a patch-equivalent on the default branch, the test `git cherry` applies, so a cherry-pick or a rebase merge counts as landed), `NOT on main (ahead N; a squash merge wouldn't show)` (N counts only the commits with no patch-equivalent there), or `UNKNOWN (no such ref X)` (also `UNKNOWN (git timed out)`: a timeout never turns into a NOT). A squash merge cannot be detected reliably (its one commit has a different patch), so the NOT answer says so. **`landed` always fetches first**: it is an explicit question, and a ref up to five minutes old answers it wrongly for a branch merged in that window. A NOT that rests on a failed fetch, or on no remote, says so in the line (`fetch failed; origin/main may be stale`, `local origin/main only`); an ON never needs the note. Flags: `--no-fetch` (local refs only), `--fresh` (accepted; `landed` fetches regardless), `--cwd <dir>`. The default branch is origin/HEAD, else `main`, else `master`.
- **Fetch policy:** only origin's default branch is fetched, at most once per **5 minutes** per repository (linked worktrees share the stamp, `<git-dir>/ac-git-brief-fetch.json`, so ten agents starting together cause one fetch), capped at **1.5 s** and killed past it, with no prompt of any kind (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, ssh `BatchMode`). The 5-minute window applies to the injected line only; `landed` ignores it. A timed-out fetch is killed with its whole process tree (on Windows `taskkill /T /F`; git's `git-remote-http` child would otherwise outlive the parent and keep the connection open), and a slow transfer is also cut by `GIT_HTTP_LOW_SPEED_LIMIT`/`TIME` (1000 B/s for 2 s). A failed or timed-out fetch is not retried for 1 minute, so an offline machine pays the cap once. Each local git call is capped at 1 s, and one run has an overall deadline (the two caps summed, `AC_GIT_BRIEF_DEADLINE_MS`); the whole run is about 0.3 s when the fetch is skipped and held near 2.5 s at worst. `AC_GIT_BRIEF_FETCH_TIMEOUT_MS` / `AC_GIT_BRIEF_LOCAL_TIMEOUT_MS` raise the caps on a slow machine.
- **Switch:** `git_brief` (default **on** for the trial). Off = `git_brief: false` in the plugin options, or `CLAUDE_PLUGIN_OPTION_GIT_BRIEF=0` in the environment (unless the settings home sets that option: it wins, see [Settings](#settings)): the hook then does nothing, with no git call, no output and no telemetry row. The script itself still works when called by name.
- **Measure it:** every hook injection and every script run appends a row to `telemetry/git-brief.jsonl` (fields in `docs/TELEMETRY.md`): characters injected or returned, whether a fetch ran and how it ended, the outcome (so "nothing to say" is told from "could not say"), time per git step, and for `landed` the answer and whether a NOT survived a fresh fetch. Compare the count of Bash git-read calls per agent with the switch on and off.
- **Not a duplicate of the coordination server's `branch_status` MCP tool:** it reports branch state across machines (and is a deferred tool plus a few KB of result). This reads only the repository the agent is in, locally, in about 100 bytes.

## Read dedupe

Agents re-read unchanged files: a 7-day measurement (2026-10-04) found 654 repeat reads of a file the same agent had already read and nothing had touched, 551 of them partial reads (`offset`/`limit`). Each repeat puts the same text in context again, and every later call of that agent re-reads it from the prompt cache. `hooks/read-dedupe.mjs` (PreToolUse on `Read`, main thread and subagents) denies a repeat that is already in the agent's context. Rules, state and the reasoning behind each threshold: `hooks/lib/read-dedupe.mjs`.

- **What Claude Code's own Read used to cover:** it kept ONE `offset`/`limit` pair per path and answered "File unchanged since last read" only when the new request was exactly that pair and the mtime was unchanged. Claude Code 2.1.317 removed that stub, so since plugin 0.31.48 this hook handles every repeat itself, the exact repeat of the last read included. It also covers a range inside an earlier, larger read (read 1-400, then 120-180); a repeat of an earlier range after a different one (A, B, A); a range spanning two earlier adjacent reads. On a CLI older than 2.1.317 the hook runs first, so a repeat it denies never reaches the old stub (no double answer); one it lets through (small, aged, a retry) gets the old stub once.
- **When it denies** (every condition): same agent and same path; the requested lines are fully covered by earlier reads; mtime, size and ctime are unchanged; the earlier read is under 30 minutes old; and the read would return at least **2,000 characters** (estimated from that file's own average line plus the 7-character line prefix). 2,000 characters is about 500 tokens, ten times the denial's own text: below it the denial would cost about what it saves. A repeat read of more than that is paid again on every later turn, so the saving grows with every turn after it.
- **The denial:** `Unchanged since your earlier read (lines a-b). If that content is no longer in your context, repeat this call and it will run.` The same call, repeated, always runs: a denied request is remembered until it runs, so an agent is never trapped. Claude Code can drop OLD tool results from context without a compaction and without any hook; that sentence is the way out.
- **State is per agent:** keyed by session id plus agent id (`main` for the lead). A read by one agent never suppresses another's, and each (session, agent) pair has its own state file and lock, so parallel agents never wait on each other. Stored under `state/read-dedupe/`, pruned after 3 days.
- **What it remembers, and when it forgets:** a read is recorded only after it succeeds (PostToolUse): the lines the tool actually returned, the file's mtime, size and ctime from before the read. Forgotten on an `Edit`, `Write`, `NotebookEdit` or `MultiEdit` of that path by that agent; on any change of the file's mtime, size or ctime (so a Bash edit, a `git checkout` or another agent's edit all count, and so does a same-size edit that put the mtime back; the price is that a chmod or a rename-over also forgets, which only means one allowed read); on `PreCompact` and on `SessionStart` with source `compact` or `clear` (that agent only when the payload names a subagent, the whole session otherwise). A truncated or partial result, a PDF page read and a read of a file that changed while it ran are never recorded.
- **Fails open:** an unreadable or corrupt state file, a lock that cannot be taken (waits up to 0.8 s; a lock older than 3 s is taken over), a missing file or any error lets the read run. It prints a denial or nothing, never an allow. A lock that could not be taken writes a `lock-timeout` telemetry row, so a miss is counted rather than silent.
- **Opt out:** `read_dedupe: false` (or `CLAUDE_PLUGIN_OPTION_READ_DEDUPE=0` in the environment (unless the settings home sets that option: it wins, see [Settings](#settings))).
- **Shell reads, budget and outline (0.31.65):** writers read code through `sed -n 'A,Bp'`, `cat`, `head`, `tail`, `Get-Content` and `awk` as much as through Read, and no hook saw those. `hooks/bash-read.mjs` (PreToolUse on `Bash` and `PowerShell`, subagents only) treats a plain read of one text file as a Read: same ledger, same rules, and a denial that names the equivalent `Read(file_path, offset, limit)`; the identical command, repeated, runs. A search (`cat f | grep x`, `grep -n x f`), a redirect, a chain, a glob, several files, logs and tool output (`*.log`, `tmp/`), binaries, files outside the repository and the main thread are untouched. A **per-file budget** (`read_budget`, `read_budget_lines`, default 400) applies to Read and shell reads together: a nudge at 300 distinct lines, a denial of new lines at 400. The first read of a js, mjs, ts, py, md, sh or ps1 file over 400 lines also carries an **outline** (functions, classes, exports, headings, with line numbers; at most about 1,500 characters) as context. Code: `hooks/lib/read-shell.mjs`, `hooks/lib/read-dedupe.mjs`. Fails open.
- **Measure it:** `telemetry/read-dedupe.jsonl` (see `docs/TELEMETRY.md`): a row per denial, per denied request that was repeated and ran, per repeat-eligible read that was allowed (with the reason, the denominator of the denial rate) and per lock timeout. A high retry share means agents mostly did NOT have the content in context and the threshold or age cap is too loose.

## Resource queue: the one invocation

Heavy work (test suites, builds, e2e, emulators) runs through the machine-wide queue. The one correct form:

```bash
node <plugin>/scripts/resource-queue.mjs run -- <cmd...>
```

`--resource` defaults to `box:1`; add `--resource box:N` for a bigger share and `--class <id>` only for a class named in the rules (an unknown class or flag exits 2 and prints the one usage line). Pass the command after `--` as separate arguments, or one quoted line with `--shell bash`. The resource gate already rewrites most heavy commands, so hand-wrapping is optional. Spec: [docs/resource-queue.md](docs/resource-queue.md).

## PR and CI wait

Agents polling a PR or CI with `gh pr checks`, `gh run watch`, `gh pr view` and sleep loops pay for every poll: each result is re-read from the prompt cache for the rest of the session, and parallel watchers can use up the account's GitHub API limit (see `gh_watch_guard`). `scripts/pr-wait.mjs` does the waiting inside a process, where it costs no tokens, and returns the final state in one call.

```bash
node scripts/pr-wait.mjs <pr-number|branch|url> [--repo owner/repo] [--timeout 20m]
node scripts/pr-wait.mjs --run <run-id|branch>  [--repo owner/repo] [--timeout 20m]
node scripts/pr-wait.mjs <sha>  (or --sha <commit>)  [--repo owner/repo] [--timeout 20m]
```

- **A commit, or a branch with no PR:** a sha (7 to 40 hex characters with at least one letter, or `--sha <commit>`) waits for every workflow run of that commit. A branch with no open PR (main after a direct push) falls back to its head commit, re-read every poll. It exits 1 if any run fails or is cancelled and 0 only when all succeed; runs that have not registered yet are waited on for the no-checks grace (90 s), then `NO-RUNS` (exit 0, nothing failed, no CI observed). `--run` cannot be combined with `--sha`. Telemetry mode `commit`.
- **Output:** one start line, then nothing until the end, so it is safe to launch with `run_in_background`. The final line gives state, checks passed/failed/total and elapsed time; up to nine more lines name the failed checks with their log URLs (on a timeout, the checks still pending).
- **Exit codes:** 0 checks passed or PR merged; 1 a check failed, or the PR closed unmerged; 2 timeout (default 20m; `--timeout` takes `90s`, `20m`, `1h`); 3 usage or gh error; 4 rate-limited. It never prompts; gh is polled with backoff (5s growing to 30s), and a transient gh failure is retried before it gives up.
- **Bound to the commit, not the branch:** PR mode reads the PR's current head commit and counts only that commit's check runs and statuses (re-read every poll, so a push made while waiting is followed); a head whose checks have not registered yet is waited on, never answered from the commit before. `--run <branch>` takes the newest run whose head SHA equals the branch's current remote tip and keeps waiting (within the timeout) while there is none, instead of returning the run before your push. A run id is used as given.
- **A PASS has to hold still (the settle rule):** a green result is not answered on the first poll that shows one. CI registers checks one after another, so a first poll can see only the quick check, finished and green, with the slow one not yet listed. The script reports PASS only when the same check set (head commit, check names and verdicts) is seen on two polls at least 20 s apart (`PR_WAIT_SETTLE_MS`); a check that registers meanwhile restarts the clock, and a failure is reported at once, with no settling. The final line carries the head commit it is bound to (`PASS @abcdefa`), so a PASS can be matched to the commit that was pushed.
- **Rate limits (exit 4):** at most once a minute the script reads `gh api rate_limit` (core and GraphQL; the lower remaining count wins). Below a floor of 300 it waits for the reset instead of polling. If the reset is later than its deadline it stops with `RATE-LIMITED <bucket> n/limit` and exit 4, so the caller can decide. A 403 or 429 while the remaining count is above the floor is a secondary limit: it waits 60 s.
- **One wait per target:** waiters on the same PR, run or commit attach to one owner and read its answer, so ten callers cost one poll loop. Only a final answer (exit 0 or 1) is shared. After a timeout, a rate limit or a gh error the attacher takes over under its own deadline. Telemetry marks it `attached`.
- **Limits:** a PR with no checks at all returns `NO-CHECKS` (exit 0) after 90 seconds (`PR_WAIT_NO_CHECKS_GRACE_MS`); read it as "no CI was observed and nothing failed", not as a pass. Each PR poll is three `gh` calls (PR head, check runs, statuses), all inside the process. `not a git repository` and the other permanent gh errors stop at once (exit 3) instead of retrying.
- **Discoverability, and the trial toggle:** the plugin adds one standing line at session start, to the lead session (the `pr-wait-hint` rule), with the script's real absolute path and the advice that matters: launch it with `run_in_background`, because a foreground call dies at the two-minute limit. The wording is 125 characters or fewer; the whole line is longer by the length of the plugin path. `pr_wait: false` or `CLAUDE_PLUGIN_OPTION_PR_WAIT=0` (unless the settings home sets that option: it wins, see [Settings](#settings)) hides that line, and so does `standing_rules: false` (the hint is a built-in standing rule, so the master switch removes it too); the script itself keeps working either way.
- **Measure it:** each run appends a `start` and an `end` row to `telemetry/pr-wait.jsonl` (mode, polls, cycles, settle waits, rate waits, attached, duration, outcome, exit code, head commit; see `docs/TELEMETRY.md`). A `start` with no `end` is a run the harness cut off. Compare the `gh` and sleep call counts in transcripts with the line on and off.

## Cloud test runs

A repo's heavy test suite can run in a claude.ai cloud session instead of on the local machine. `scripts/cloud-test.mjs` is the local half: a worker asks its lead, the lead fires a per-repo "runner" cloud task, the cloud session checks out that exact commit, runs install and test, and commits the result onto the branch it tested; the lead waits for that commit with a local script. No per-poll model calls are involved, and no branch is created: the result is one small file `.cloud-test/<B>--<S>.json` (B = the branch with `/` replaced by `_`, S = the suite with every character outside `A-Za-z0-9._-` replaced by `-`), overwritten by each run on that branch and suite, so two overlapping runs on one branch and suite cost a result: the later run overwrites the earlier one, and the earlier sha's waiter never sees its result and times out (fire the second run only after the first has reported). `feat/x` and `feat_x` map to the same file.

**The flow.**

1. A worker that needs the full regression test commits, **pushes** (the runner tests the commit as pushed), and messages its lead: `CLOUD-TEST: <branch> <sha40> [suite]`.
2. The lead (main thread) looks the runner up: `node scripts/cloud-test.mjs lookup <repo-dir> [--suite <name>]` (exit 0 found, 4 none; `--json` for a machine-readable list).
3. The lead calls RemoteTrigger `run` on that task with body `{"text": "<branch> <sha40>"}`. On a 404 or not-found, try the next trigger `lookup` lists (see Limits).
4. The lead starts `node scripts/cloud-test.mjs wait <repo-dir> <branch> <sha40> --suite <name> [--timeout-min N] [--interval-s N] [--any]` with `run_in_background`. It polls `git ls-remote origin refs/heads/<branch>`, fetches only a changed tip (no FETCH_HEAD write, no local ref, no work-tree change), reads `.cloud-test/<B>--<S>.json` from it and accepts it only when its `sha` is the requested sha (a result for an older commit is ignored and the wait continues) and it is fresh: `startedAt` no earlier than 5 minutes before the wait started; `--any` waives freshness, never the sha. It prints the result and the result commit's id. Exit codes: 0 checkout, install and test all passed, 1 a stage failed, 2 timeout (default 20 minutes), 3 bad arguments (`--suite` is required).
5. The lead replies to the worker with the outcome (the result carries `summary`, `installLogTail`, `durationS`; `testLogTail` is empty on a pass). The result arrives as a commit on the worker's own branch, so the worker **merges it before its next push** (`git pull --no-rebase`, or fetch and merge).

The result commit is a normal push, so the branch's CI runs on it like on any push. The `.cloud-test/` files travel with the branch when it merges: one small file per branch and suite. A repo whose deploy watcher deploys every new commit on a branch should make it skip commits that touch only `.cloud-test/` before cloud tests run on that branch; otherwise a result commit triggers a deploy.

**Setting up a repo** (once per repo, suite and claude.ai account).

1. `node scripts/cloud-test.mjs body --repo <https github url> --env <environment id> --suite <name> --install "<cmd>" --test "<cmd>" [--model haiku] [--name <text>]` prints the JSON body. The environment id comes from RemoteTrigger `list` or the schedule skill. Values may not contain a newline (exit 3); a single quote is escaped for the runner's bash assignment and `__` is safe. The task is created with a far-future `run_once_at`, so it fires only when run on demand; its prompt is `scripts/cloud-test-runner-prompt.txt` with the suite, install and test commands filled in (the branch and commit arrive in the run payload, validated by the prompt).
2. The lead calls RemoteTrigger `create` with that body and notes the returned `trig_...` id.
3. `node scripts/cloud-test.mjs register --repo <owner/repo or url> --suite <name> --trigger <trig_...> --account <account uuid or label>` records it in the private registry `config/cloud-test-runners.json` under the state root (shape `{"repos": {"<owner>/<repo>": {"suites": {"<suite>": {"triggers": [{"account", "id"}]}}}}}`). The same account again replaces its id; unknown fields are kept; the write is atomic; a corrupt file is refused, never overwritten. The file holds trigger ids, so it stays on the machine and is never committed.

**Limits.**

- Only the main thread can call RemoteTrigger (it is refused for worker credentials), so workers always ask their lead.
- Rate limits: 30 fires per hour per task and 100 per hour per account.
- A task belongs to one claude.ai account. Create and register a matching runner on each account the leads use; `lookup` lists them all, so try the next on a 404 or not-found.
- The runner pushes to the branch it tested, so that branch must accept a push from the cloud session; a push that races a worker's own push is retried by the runner on top of the new tip.
- The cloud machine is Linux with about 4 vCPU and 16 GB. A suite that needs Windows, a GPU, a display or private network access stays local.

## Brevity: the reporting contract

The operator's token spend is dominated by subagents narrating their journey (tool-by-tool recaps, resolved dead ends, restatements of the brief) when the caller wanted a status line, blockers, and an outcome stated as fact. `brevity` appends a short reporting contract to every spawned agent's brief: STATUS (done/blocked/partial), blockers in full and never compressed, then the outcome as facts, with long output moved to a file instead of inlined. A separate peer-brevity clause covers agent-to-agent messages: one screen at most, no recap of context the recipient already has.

### Precedence, and why it is bidirectional

Three layers, most specific first:

| Layer | Set by | Beats |
|---|---|---|
| per-agent | `agents.<type>` in `config/brevity.json` | everything |
| runtime global | `global` in the same file | the plugin option |
| plugin option | `brevity` in settings | nothing |

The per-agent layer resolves in **both directions**: an override can force one agent type ON while the global switch is off, or force it OFF while the global switch is on. A switch that can only ever mute cannot express "brevity everywhere except the one agent type that still needs to narrate", or its mirror, "brevity nowhere except this one noisy type."

### Three tie-in points

1. **Spawn time** (`hooks/spawn-guard.mjs`): the primary path. The contract is appended to the brief the subagent actually receives, merged into the same `updatedInput` rewrite that fills in the routing table's model; spawn-guard owns the single `PreToolUse` response for the `Agent` matcher, so a second hook writing its own `updatedInput` would silently clobber this instead of adding to it.
2. **SubagentStart self-heal** (`hooks/subagent-brevity.mjs`): checks the prompt the subagent actually received for the exact contract marker. If it is present, the spawn-time rewrite worked and nothing more happens; if it is missing (a different hook's rewrite won, or a stale plugin copy ran), it injects the contract as `additionalContext` instead. That marker check runs before the telemetry write below it, because injecting the same text twice would double the token cost of a feature whose only job is cutting it.
3. **SubagentStop telemetry** (`hooks/subagent-brevity.mjs`): every stop appends one row to `telemetry/brevity.jsonl`: agent type, report length, whether the contract was on, whether it was gated. This is what makes "brevity made reports shorter" a checked claim rather than a believed one.

### Peer brevity is deliberately separate

`brevity_peer` stays on even when the reporting contract is off for a given agent, because succinct agent-to-agent messages were asked for unconditionally: exempting one noisy agent type from the reporting contract should not also license it to write long messages to its peers.

### The experimental stop gate

`brevity_stop_gate` is off by default. When on, a final report over `brevity_report_max_chars` gets one `SubagentStop` block decision, feeding the same subagent a request to restate it in the contract shape. It defaults off because that costs a full extra turn (the subagent re-reads its own report and rewrites it) and only pays off where reports are routinely enormous. It is hard-capped at one block per agent (an exclusive-create marker file, the same race-free dedup pattern used for unknown-agent-type tracking), so it can never loop even if the rewritten report is still judged too long.

Drive all of this from `/agent-companion:brevity` (`node scripts/brevity.mjs`): the skill has the exact commands.

## Standing rules

A rule written into `CLAUDE.md` is read once, at the top of a session, and then competes with everything that follows it: the same adherence problem described above. A standing rule is instead re-injected by a hook exactly when its condition is met, so it arrives at the moment it is relevant instead of hours earlier and forgotten.

A rule is two independent conditions plus a directive:

- **`when`**: a regex tested against the *text* of what is happening: the user's prompt, or a spawn brief. Answers "is this turn about X?"
- **`gate`**: a *session state* check, independent of any text. Answers "is this session in a shape where the rule is worth its tokens?"

The split exists because some rules need to fire on content regardless of history (`copyable-prompt`), and at least one needs to fire on history regardless of content (`delegate-reminder`, below). A single condition type cannot express both.

A rule (and a routing-profile row, and a `reviewerEffortCap` or `reviewerEffortFloor` entry) may also carry `activeFrom`, a zoned UTC timestamp or a change id in `~/.claude/agent-companion/config/rollout.json` (`{"<change-id>": "<ISO UTC>"}`; a file at the old place, `~/.claude/agent-companion/rollout.json`, still works when there is no `config/` copy), with an optional `after` overlay: it switches on by the clock with nobody flipping it, and an unresolvable value counts as not yet reached. Write a scheduled change as the current behaviour plus `after` (a new rule: `"enabled": false` with `"after": {"enabled": true}`) so a copy of the plugin that ignores the keys never starts early. See `skills/standing-rules/SKILL.md`.

Five scopes, each deciding what `when` is tested against and where the directive lands:

| scope | `when` tested against | injected into |
|---|---|---|
| `user-prompt` | the prompt just submitted | the main session, that turn |
| `always` | *(ignored, fires every turn)* | the main session, every turn |
| `session-start` | *(ignored, fires once)* | the main session, at start |
| `spawn` | the brief of an agent being spawned | that subagent's prompt |
| `event-turn` | *(ignored, fires on every event turn)* | the main session, that turn |

An event turn is one nobody typed: a background worker's result, a message from another session, a side-session or CI event, or a timer's system notification started it (the hook sees a prompt made only of complete, closed wrapper blocks; a turn with any operator text beside them, an opening tag that is never closed, the keep-warm ping, and any subagent are excluded). A `user-prompt` rule cannot fire on it, because the wrapper blocks are removed before `when` runs. A rule may carry `thenLater`, its text for the second and later firings in a session (`rules.mjs add --then-later <text>` or `--then-later-file <path>`). `scripts/rules.mjs test "<text>" --scope event-turn` simulates one.

A scheduled run is not the user's own words either. Its text arrives inside a `<scheduled-task ...>` block, and a `user-prompt` rule skips that block like the wrapper blocks above; words typed outside it still count. The same goes for the remember and frustration checks and the prompt knowledge records.

A `session-start` rule also reaches a subagent that compacts, because SessionStart fires inside it. A rule with `"audience": "lead"` stays out of that: seven of the built-ins carry it (`lead-brevity`, `child-coordinator-messages`, `delegate-first`, `resume-doctrine`, `poll-guard-doctrine`, `pr-wait-hint`, `lead-effort-check`), since a worker cannot spawn, resume, arm a wake or ask the operator. A rule with no `audience` (every rule you add, unless you set it) reaches the lead and workers alike. The scout drift block, the main-CI note and the capacity line are lead-only in the same way.

Sixteen rules ship built in:

| id | scope | fires |
|---|---|---|
| `copyable-prompt` | `user-prompt` | the user asks for a prompt: puts the whole thing in one fenced block, commentary outside it |
| `knowledge-check-howto` | `user-prompt` | the user asks how to set something up, configure it, install it or for steps (a narrow question-form pattern; "how does X work" and "install the plugin" do not match), while `knowledge_check` is on: read the current official docs first (one WebFetch, or a haiku worker) and say the date you checked. See [Knowledge check](#knowledge-check) |
| `lead-brevity` | `session-start` | every session, while brevity resolves on globally |
| `child-coordinator-messages` | `session-start` | a child session only (the app's record says another session started it), while `coordinator_message_gate` is not `off`: two lines, the seven message tags (`QUESTION:`, `BLOCKED:`, `DONE:`, `CHANGE:`, `FINDING:`, `ANSWER:`, `CLOUD-TEST:`) with a few words each, and "status goes on your task card or task list; never message the coordinator to report progress or acknowledge" |
| `delegate-first` | `session-start` | every session: the orchestrator rules, restated where they are actually read |
| `resume-doctrine` | `session-start` | every session: continue a worker only while its cache is warm (under 5 minutes) and the follow-on is short (about 10 calls or fewer); otherwise spawn fresh with a short handoff, because continuing re-reads all context each call (enforced by `hooks/resume-guard.mjs`) |
| `delegate-reminder` | `always` | gated (see below) |
| `agent-brevity` | `spawn` | disabled by default; reserved so the `spawn` scope shows up in `rules list` |
| `poll-guard-doctrine` | `session-start` | every session, cache-advisor guard (b): "one completion wait, never per-item wakes" (see `hooks/poll-guard.mjs`) |
| `event-turn-quiet` | `event-turn` | every event turn, on by default: update the task list instead of writing a report, one line at most and only for something new, keep working, one full report at the end. Full text on the first event turn of a session, a short reminder on later ones |
| `pr-wait-hint` | `session-start` | every session, while `pr_wait` is on: one line pointing at `scripts/pr-wait.mjs` (see "PR and CI wait") |
| `worker-one-wait` | `spawn` | every spawn brief, while `worker_wait_advisory` is on: one line, no sleep, poll or watch loops; one blocking call or one `run_in_background` command that notifies on finish (`pr-wait.mjs` for any PR, run or commit wait, never `gh run watch`); no "return partial instead" escape (see `hooks/poll-guard.mjs`) |
| `cloud-test-lead` | `session-start` | the lead, only in a session whose repo (the origin of the session cwd, a worktree counting as its main repo) has a trigger in the cloud test runner registry (`config/cloud-test-runners.json`); a cwd outside a checkout closes it at session start (the handling record `cloud-test-lead-handling` still opens on the turn that carries a worker's line): how to handle a worker's `CLOUD-TEST: <branch> <sha40> [suite]` line (lookup, RemoteTrigger run, wait, reply with the exit code and summary line) |
| `cloud-test-worker` | `spawn` | the same per-repo gate (the repo of the spawner cwd must have a registered runner; another repo, or a cwd that cannot be resolved, never fires, unless the brief names a registered repo by slug or path), a brief that runs tests (`npm test`, vitest, jest, pytest, e2e, "test suite", "run the tests", a full or regression test): when the repo has a cloud runner and the worker needs a full regression test, it commits, pushes, sends the lead `CLOUD-TEST: <branch> <sha40> [suite]` and waits for the reply instead of running the full suite locally; the runner commits its result onto the tested branch, which the worker merges (`git pull --no-rebase`) |
| `worker-one-wait-operate` | `spawn` | the same, for a brief that declares `TYPE: operate`: no sleep, poll or watch loops; the worker does a PR/CI wait itself, in one foreground `pr-wait.mjs` call |
| `lead-effort-check` | `session-start` | disabled by default. Turn on with `{"id":"lead-effort-check","enabled":true}`. When the session will orchestrate and its effort is below xhigh, the lead states once, in its first report, the effort it runs at and that orchestration is tuned for xhigh, then continues normally and says nothing more about effort that session. It informs only: it never asks (no AskUserQuestion), never waits and never holds a spawn or tool call, because the app refuses a session changing its own effort and only you can use the app's effort control. At xhigh or above it says nothing; unattended sessions (a `scheduledTaskId`, headless) state it once, only if below xhigh. Never raises to max, never lowers |

### `delegate-reminder`: the direct answer to "my delegation rules stop being followed"

This is the only shipped `always`-scope rule, and it is gated on purpose: its `delegation-drift` gate is satisfied only once `delegation_guard` has actually caught this session running execution-class tool calls on the main thread. Until then it injects nothing: a session that never drifts pays nothing for it. After each firing it is injected once, on the next prompt, and is then silent until the guard fires again.

That behaviour is exactly what a document read once at session start cannot have. A written rule's influence only ever decays as more context piles on top of it; a hook-injected rule can instead be conditional on the session's own behaviour, silent when it is not needed, and reappearing exactly when it has been earned, each time the behaviour it is correcting recurs.

Drive this from `/agent-companion:standing-rules` (`node scripts/rules.mjs`): the skill has `add`/`test`/`enable`/`disable`.

### The session-start budget (0.31.57)

The session-start block is cut at `standing_rules_session_start_max_chars` (when set; else `standing_rules_max_chars`), in file order (built-ins, then your rules), and a rule that does not fit is dropped with only a "(N more rules dropped ...)" note inside the block, which is easy to miss. Two checks now say so:

- `node scripts/rules.mjs budget [--json]` is read-only. It renders the block the way the hook does for a lead, for a lead that another session started (the worst case, with `child-coordinator-messages`) and for a worker that compacts, and prints used / cap, the headroom and each rule's length. `add`, `enable` and `disable` run the same render after the edit and print a warning to stderr naming the rules that would drop, the block length and the cap, with the fix: shorten the rule and keep its long form in a spec or doc file the rule points to, or raise `standing_rules_max_chars` (at most 9500). The edit is never refused.
- The daily scout raises `standing_rules_overflow` when the current config drops a rule for the lead or for a worker (dispatch `manual-check`; the detail names the rules, the length and the cap).
- `node scripts/rules.mjs lint` checks every rule, built-in and your own, on or off: a `when` or `after.when` that does not compile, or that holds a control character, is named with the rule id, the field and the fix, and the command exits 1. The usual cause is `\b` typed in `standing-rules.json`: JSON reads it as a backspace, so the pattern compiles and never matches; write `\\b`. `rules.mjs add --when` refuses the same. There is no length limit on a pattern, so lint does not check one.

## Knowledge check

A builder that starts from remembered facts about a library, an API or a tool can build the wrong thing. Since 0.31.57 the check ships in the plugin, by task type (the numbers and the decision are in [docs/adr/0007-knowledge-check-by-type.md](../../docs/adr/0007-knowledge-check-by-type.md)). Option `knowledge_check` (default on) switches all of it off; `knowledge_check_types` is the list of task types.

- **Spawn clause.** A brief whose `TYPE:` is in the list (shipped: `bounded-feature`, `bounded-feature-small`, `integration`, `debug-root-cause`, `critical-change`, `novel-design`, `large-refactor`, `long-autonomous-run`) gets one clause, `[agent-companion: knowledge check]`: before the first edit, run ONE WebSearch (or WebFetch of the official docs or changelog) on the main library or tool it uses; open the report with `Knowledge check <date>: confirmed` or `changed: <what>`; if it contradicts the brief, stop and report; with no outside dependency, write `Knowledge check: none needed (<why>)`. The report line makes the effect measurable. No other type gets it (research, lookup, explore, survey, operate, mechanical-edit, verify, docs, code-review), nor a reviewer, nor a brief with no `TYPE:`.
- **Reuse.** A brief that already carries a line `Knowledge check YYYY-MM-DD: ...` dated today or yesterday (your local date; not inside a code fence, quote or comment) gets no clause: the worker uses the lead's check. A lead that spawns several builders for one job runs the check once and writes that line into each brief.
- **Lead notice.** The first spawn of a session that gets the clause adds one line for the lead (once per session): run one check for this body of work and pass it down as `Knowledge check <date>: ...`.
- **How-to rule.** `knowledge-check-howto` (a built-in standing rule, lead only) fires when you ask for setup steps: the lead reads the current official docs first and says the date it checked.
- **Your old rules.** User rules with the ids `knowledge-check-spawn` and `knowledge-check-session` (the hand-written form of this check) are ignored while `knowledge_check` is on, so the check is not doubled; `rules list` marks them, and `rules remove <id>` deletes them. With `knowledge_check` off they work as written.

## Spawning rule (operator-approved 2026-09-23)

Three checks, warn-only (a false block stops legitimate work more than a bad spawn costs), the same posture as every other guard here:

1. **Every spawn names a definition stating BOTH model and effort** (a ladder `ac-*` def or a project def). A spawn with no model, or a definition with no effort, inherits the lead's model and effort and counts as a violation. The "no effort stated" half already existed; `hooks/spawn-guard.mjs` now also warns on the "no model at all" half, previously silent whenever the brief declared no `WEIGHT:`, since `fit_autofill` (above) only fills a model in off a declared weight. That note covers both halves at once, naming the lead's own model and effort when its transcript shows them. The one opt-in exception to warn-only: `inherit_guard: block` denies the worst shape: model AND effort inherited from a premium-tier lead, with no `WEIGHT:` line and no `TYPE:` the table knows.
2. **Build check before opus/fable-tier work.** If the SESSION's own Claude Code build is below `config/model-tiers.json`'s `aliasResolution.minClaudeCodeVersion`, `hooks/spawn-guard.mjs` warns rather than letting the spawn pin around it. Read from the CALLING session's own transcript (`sessionBuildVersion()` in `hooks/lib/context.mjs`, a bounded tail-read of the `version` field every harness-written record carries), never from `claude --version` (what the daily scout's `scripts/detect.mjs` check does for the harness-wide signal), because the desktop app bundles its own build separate from the CLI on PATH and a session keeps the build it started with. Falls back to silence, never a guess, when the transcript is unreadable.
3. **Verify the resolved model.** The model a spawn actually ran on (its subagent transcript's own last `type:"assistant"` record) must match what its definition's alias resolves to on that build. This cannot run at spawn time (the spawned agent's transcript does not exist yet), so it runs from the audit instead: `scripts/lib/model-mismatch.mjs` + the `model-resolution-mismatch` check (`node scripts/audit.mjs --only model-resolution-mismatch`). Correlates `spawns.jsonl` telemetry to subagent transcripts by nearest timestamp within a session (no field links the two directly: no agentId is known at spawn time), matched by closest-pair-first rather than per-row-in-order to avoid mismatching near-simultaneous spawns. Bounded to a fixed 48h window regardless of `--days`: an unbounded transcript walk over every project measured over two minutes.

## Teammates watch (0.31.1)

Desktop teammates (agent teams) kept a named worker alive across rounds until Claude Code 2.1.177 and have not worked since 2.1.178. They are no automatic saving: Measured 2026-10-06 (transcripts since 2026-09-01): TeamCreate ran only 2026-05-13 to 2026-06-20, so teammates were NOT in use in the whole-week weeks (August to early September); team-era workers cost 0.110 plan units per call against 0.056 now (0.070 since 09-01), the same shape of work with large carried context. The numbers come from a transcript study, not from a controlled comparison. The calibration scout watches for them again (`scripts/lib/teammates-watch.mjs`, section 1d of `scripts/detect.mjs`). It can only be told statically that the binary's team strings changed (they are present while teammates do not work), so that is a hint to run the probe, never a verdict. The verdict is evidence: a team config (`<claude dir>/teams/*/config.json`) created after the version changed that lists a member besides the lead. Signals: `teammates_probe_suggested` (the installed Claude Code changed, once; suggestion only) and `teammates_available` (a teammate exists on this build; once per version, watched for 21 days after a change). `node scripts/teammates-probe.mjs [--since <date>] [--json]` is the manual probe and lists the decisive desktop test in its header.

## Lean ladder workers (0.31.0)

Every spawn pays for the tools, listings and instructions its agent definition leaves in. The ten `ac-*` rungs now carry a generated `disallowedTools` line (config `ladderTools`, written by `scripts/routing-table.mjs --sync-agent-descriptions`, checked as `tools-drift` by `--check-agent-descriptions`):

- Everywhere: `Artifact` (an exact tool name, so `ArtifactComments`, `ArtifactData` and `ArtifactCheck` are listed too), the desktop-only servers (`mcp__visualize`, `mcp__terminal`, `mcp__ccd_session`, `mcp__ccd_connectors`, `mcp__ccd_directory`, `mcp__ccd_pr`, `mcp__ccd_sidebar`, `mcp__ccd_view`, `mcp__ccd_window`, `mcp__ccd_settings`), `mcp__mcp-registry` and `SuggestPluginInstall`. Chosen from 30 days of measured subagent use per server; a server a rung really uses stays (`mcp__ccd_session_mgmt` is kept on `ac-haiku`).
- The browser servers (`mcp__Claude_Browser`, `mcp__claude-in-chrome`, `mcp__computer-use`) on every rung. UI and browser work has its own ladder-routed path: **`ac-browser`** (sonnet/high) and **`ac-browser-opus`** (opus/medium), `config/model-tiers.json` `ladderVariants`. A variant is not a rung (no number, never an escalation target, never picked by routing), but every guard counts it as a ladder agent. `node scripts/recommend.mjs --type <task-type> --browser` names it; the delegation guard names it; the spawn guard does not swap a general-purpose spawn whose brief names the browser or Artifact for a rung, and notes a ladder spawn that does.
- No account-specific connector ids appear in the list. `disallowedTools` takes whole servers (`mcp__<server>`); `mcp__<server>__*` and `mcp__*` are the only glob forms used. Claude Code 2.1.336 ignores any other pattern in `disallowedTools` (`Artifact*`, `mcp__ccd_t*` blocked nothing in a live test), so every entry stays a full name. The read-only `ListSkills`, `SearchSkills`, `ListPlugins` and `SearchPlugins` are no longer listed (0.36.18): each name costs more in the twelve agent listings than it does in a worker's deferred list.

The same release trims the rung bodies to one sentence and the generated listing descriptions to about 100 to 160 characters, delivers the reporting contract once (spawn guard to SubagentStart handoff: the SubagentStart payload carries no prompt, so the old marker check never matched), names long-detail files `<task>-detail.md` (Claude Code refuses a subagent Write to `report*`, `summary*`, `findings*` and `analysis*` `.md` names), and keeps the lead's SessionStart text out of a compacting subagent. `omitClaudeMd` was evaluated for the rungs and not applied: see `docs/lean-verification/README.txt` for how to verify the tool, deferred-name and instruction-block removal in a fresh session.

### Lean listings (0.31.11)

`Skill` is in every rung's `disallowedTools` (config `ladderTools.keepOn.Skill`; the browser variants keep it), which removes the skill listing from a worker's start and from each compaction. A worker therefore cannot load a skill: a brief that needs one names its `SKILL.md` path for the worker to Read, and the text the plugin hands a worker (the self-review block, the spawn guard's messages) names scripts and files by path. Descriptions in `agents/ac-*.md` are about a third shorter. Connectors that Claude Code names by a per-account id cannot be listed in a shipped file, so their tool names stay in a worker's deferred list; the measured gap is in the 0.31.11 changelog entry. To verify in a fresh session, spawn one `ac-sonnet-low` worker and read its transcript: no `skill_listing` attachment, and a `deferred_tools_delta` list without the dropped names.

## Memory doctor

The index is the source of truth for what is persisted, so a memory file the
index does not link **can never be recalled**. For a dated finding that is
harmless housekeeping. For a standing rule it is a correctness bug: you believe
it is in effect and it silently is not: the same failure shape as a guard that
stopped matching.

Run it against the current project, or any memory directory:

```bash
node scripts/memory-doctor.mjs                 # report only
node scripts/memory-doctor.mjs --fix           # repair
node scripts/memory-doctor.mjs --json          # for the calibration scout
```

Repairs are strictly non-destructive:

- files matching `memory_archive_prefixes` are **moved** to `archive/`, never deleted
- everything else is treated as a live rule and **re-linked** into the index
- the index is backed up before it is touched, and entries are only ever added

Consolidating overlapping memories is deliberately **not** automated. That needs
judgement, and doing it wrong loses knowledge permanently.

Note the tradeoff: re-linking unreachable rules makes the index *larger*.
Reachability and size are separate problems, and this tool only fixes the first.

## Main-branch CI status

`ci_status_signal` (on by default) closes a specific gap: a repo's main
branch can sit red for hours before anyone notices, because the only signal
is a pile of GitHub Actions failure emails nobody reads until there are 60 of
them. This checks `gh`'s own view of each covered repo's default branch and
surfaces a red streak two ways: the daily scout and a cheap SessionStart
note, never re-running, cancelling, or fixing anything.

**How a repo counts as red:** its default branch's *latest completed* run of
an *active* workflow concluded `failure`, `cancelled`, or `timed_out`. Green,
in progress, or no completed runs at all are all silent. The reported
"red since" timestamp is the oldest run in the current unbroken red streak,
within the last 30 completed runs fetched (a longer streak reports that
oldest-fetched run as a lower bound rather than paginating further: this is
a daily suggestion, not an incident timeline).

**Scope (a deliberate choice between two safer options):** the brief asked
for either "public repos only" or "the current project only", whichever is
safer, rather than the broader auto-discovery `publication_leak_sweep` does.
This checks the **current project's own repo** (whatever its visibility),
**plus** any repo already confirmed public by `publication_leak_sweep`
(`state/baseline.json`'s `publicationKnownPublicRepos`, populated only when
that separate, off-by-default feature has actually run). No new repo-listing
or discovery `gh` calls are made just for this feature, and no repo of
unknown or private visibility is ever added beyond the current project
itself. A private current-project repo's name is scrubbed out of the signal
text exactly like any other private detail (see `scripts/lib/scrub.mjs`); an
already-known-public repo's name and run URL stay readable.

**Fails silent, on purpose:** `gh` missing, unauthenticated, or erroring
(offline included): the signal simply does not fire that run. It is never
itself reported as a finding; a human already gets told when `gh` is broken
through other means.

**Rate limiting:** results are cached per repo in `state/baseline.json`'s
`ciStatusCache` for about 10 minutes, so a SessionStart hook firing on every
new session never triggers its own `gh` call: it reads that cache only. The
daily scout (`scripts/detect.mjs`) is what actually refreshes the cache.

**SessionStart note:** `hooks/scout-surface.mjs` reads `ciStatusCache` for
whatever repo the CURRENT session's cwd resolves to (a local, no-network
`git remote get-url origin`) and, when that entry is red, adds one line:
`main CI red since <timestamp>, <workflow> — <url>`. This never blocks on
the network: a cache miss or a repo the cache doesn't cover is silent. It is
independent of the catch-up note's scout flags: turning one off does not
suppress the other.

## Claude Code release watch

The scout used to notice only that the INSTALLED Claude Code changed; it never looked upstream, so a machine could fall a dozen releases behind with nobody seeing the features that matter here (per-spawn effort, a subagent auto-compact window, resume-cache fixes). `release_watch` (on by default) closes that:

- **Source and limits.** One ranged GET of the head of the public changelog (`scripts/lib/release-watch.mjs`), at most once per 24 hours (success or failure; `state/release-watch.json`), a hard 3 s budget, no child process. Offline, a bad status or a timeout is silent and non-fatal, and the changelog Claude Code caches under its config dir (`cache/changelog.md`) is read instead.
- **Filter.** For releases newer than the installed version, only items that match the narrow patterns for subagents, hooks, cache, compaction, effort, models, transcripts, SendMessage, worktrees, workflows or plugins are kept (a bare "agents", "desktop", "Monitor" or "plugin install" no longer matches, and an item about the mods runtime or plugin UI does not match on the words hook, plugin or agent alone), in `state/cli-release-details.md` (releases not yet surfaced are marked NEW).
- **Surfacing.** A `cli_release_available` scout signal carries the counts. The next MAIN session start gets one short line (pointing to the morning brief); the releases are then marked seen and never surfaced again. A subagent session gets nothing. Releases with no matching item are not news.
- **Decide step.** The SessionStart line is one short line pointing to the morning brief. `scripts/intake-decide.mjs queue` (the scout routine's STEP 2.9, any local run) turns each undecided release into a recommendation, adopt, watch or ignore. `adopt` needs a concrete change to name: the file or option and what to change in it (a small table of changelog patterns, `CHANGES`); an item that only touches an area we use is `watch`. One finding per run (`scout-cli-release-<version>`, or `scout-cli-release-<first>-to-<last>` when several releases are undecided, expect `decide`) covers every release with an adopt item; the rest are listed as `quiet` and in the decisions file (`state/cli-release-decisions.md`, cumulative since 0.31.48: each run adds its drafts on top and keeps earlier sections, newest 60 releases). The `CHANGES` table in `scripts/lib/intake-decide.mjs` is closed: add a row when a changelog item names something new here to change. `intake-decide.mjs mark <version>...` records the versions (all of the finding's `versions`, plus `quiet`) as decided (`state.decided` in `state/release-watch.json`, kept across checks), and only after the finding was written (never for a write that failed or was skipped). A `uw-*` doc from the cloud Update Watch does not block the finding: it is written anyway with `See also: <uw ids>` added when that fits in 300 characters, and only a doc with the finding's own `docId` stops a new write. The queue covers EVERY release since the last one decided, not only those newer than the installed version (0.31.48): the check keeps releases above the lower of the installed and the highest decided version, keeps undecided ones from earlier checks, and `undecidedOf` no longer cuts at the installed version, so upgrading past an untriaged release never drops it.
- **Off.** `release_watch` false, or `cli_release_available` in `scout_suppress`: no request, no signal, no line.

## Post-release watch notifier

A scheduled job on your machine can run `node scripts/release-watch.mjs status --flags-only --json` every hour and raise a desktop notification when a new flag appears, so no session has to keep a watch timer. Options: `--version X` (one release), `--flags-only` (only versions with flags) and `--json`. The output is `{generatedAt, detailPath, versions: [{version, installedAt, state, check: {n, of, nextAt}, hold, flags: [{id, kind, detail, since, acknowledged}]}]}`. Notify on a flag whose `id` you have not seen and whose `acknowledged` is false.

A check that is due can still wait: it runs only when at least `release_watch_min_window_minutes` (default 60) have passed since the last conclusive check or the newest install. `status` now says so on the release line (`check 7 due since 22:30Z, waiting until 23:42Z`), and `check.waiting` in the JSON holds the same times. Each tick also leaves one small record, `state/release-watch-tick.json` (start, end, duration, analyses, what it did); `status` prints it as one line, and a tick that never finished is kept in the record and logged once in `release-watch-checks.jsonl`.

**How the watch counts four things (0.36.20).** Each was counted in a way that raised warnings a closer look did not support, or hid ones it should have raised.

- **Delegation denials** are every denial of the delegation guard divided by the clock hours in which a lead was active: an hour with a spawn, a denial, a prompt, or a Bash call the lead made itself. A lead that starts no worker and is denied often now counts, which is what the guard is for. Quiet hours count in the divisor, so a lead that worked five hours and was denied in one does not look five times worse. The baseline uses the same rule. When no activity log reaches back over the whole baseline, that log is left out of both sides and the metric row says so (only hours with a denial or a spawn count then, so the rate reads high). The rows read are listed in [TELEMETRY.md](docs/TELEMETRY.md#how-the-release-watch-reads-delegation-denials).
- **Context over 150K and units per worker** are compared with the workers that started after the last change of the handoff limits, not with the whole 7 days before the release. A change is found in the recorded limit rows, and only counts when the new value holds: a blip, a trial arm with a minority of the workers and a switch for a few hours and back are no change. With fewer than 20 workers after the change, fixed lines judge instead (over 150K: 75% of workers; units per worker: 1.9; the 90th percentile: 4.5) and the metric row says "no baseline yet". A warning still needs the usual margin over the baseline (1.5 times) and a significance test (`release_watch_alpha`, default 0.01).
- **A worker waiting on a background job** is not counted as ending with no final status. A job started with `run_in_background`, moved to the background by Claude Code or started with the Monitor tool stays open until its completion notice arrives, whatever the worker does or writes meanwhile, and for at most an hour after its last record. Past that hour the worker counts as ended.
- **A closing line is a status.** A final report whose first line is `DONE: ...` is done, `BLOCKED: ...` or `QUESTION: ...` is blocked, and a reviewer's `VERDICT: ...` is done. `DONE: partial, handoff at <path>` stays a handoff. Prose further down never counts.

## Daily checkup

A zero-token check of yesterday's plan usage. It replaces a week-long trial evaluation: changes switch on one per day (`rollout.json`), and this tells you each morning what the day cost and which change had just switched on. Nothing here calls a model.

- **What runs.** The scout (`scripts/detect.mjs`) and the MAIN-session SessionStart hook both call `launchCheckup()`, which starts `scripts/daily-checkup.mjs` as a detached background process with `windowsHide: true` and returns at once (nothing waits for it, no window opens). It is due when the latest closed day (08:00Z to 08:00Z, named by its start date) has no finished run; at most one attempt per 3 hours, one run at a time (`state/daily-checkup.lock`).
- **Incremental.** `state/daily-checkup.json` keeps a byte offset per transcript under `<config dir>/projects` (main and subagent); a run reads only whole lines after it, so a daily run reads about a day of new bytes. The first run looks back at most 8 days (from a day boundary). Each request is counted once (`state/daily-checkup-seen.bin`, which also covers the copies a resumed or forked session writes); a file written in the last 2 minutes holds its still-streaming last request back for the next run.
- **Units.** The usage study's model: each request at the Sonnet price vector times the model's plan weight (the weights in `config/plan-weights.json`: Opus 1.36, Haiku 0.5, Fable 2.75; an unplaced model as Opus). `weekly_limit_units` (default 0: 100 x units per 1% from `config/plan-weights.json`, 2860, so 1% = 28.6; a number above 0 overrides) is 100%; `daily_pace_target_pct` (default 14) is the pace line. Weeks reset Friday 16:00Z.
- **The record.** One line per closed day in `state/daily-checkup-history.jsonl`: percent of the weekly limit (main, subagent, total, against the target), the week so far and the pace at reset, spawns by `TYPE:` line, `ROLE:` line and rung with units per spawn (a class's units consumed in the day over its spawns started in the day), subagent compactions per 100 spawns, the share of subagent units above 150K context, context-ceiling nudges (`telemetry/context-ceiling.jsonl`, missing = 0), and the scheduled changes active that day (`rollout.json`, missing = none). Fields: docs/TELEMETRY.md.
- **The line.** The next main session start shows ONE line, once per day: the latest day's share against the target, the week so far, any change switched on that day, and the history path. Subagents, a missing or damaged history, and a line more than 3 days old are silent.
- **Off.** `daily_checkup` false: no scan, no history, no line.

## Decision register

A standing decision rests on premises. This keeps the premises and the conditions under which you would look at the decision again, and tells you when one fires. It is a file YOU write; the plugin ships only an example. Nothing here calls a model, and nothing uses the network beyond the release-watch fetch that already happens.

- **Where.** The register is `config/decision-register.json` under the agent-companion state root (the one that holds `state/` and `telemetry/`; moved by `AGENT_COMPANION_STATE_DIR`), authored by you and never committed. `config/decision-register.example.json` in the plugin is a valid starting point. An absent register is not an error: nothing runs. Check yours with `node scripts/decision-register.mjs --check` (it prints each error, exits 0).
- **Schema** (`agent-companion/decision-register`, version 1). `decisions[]`, each with `id` (kebab-case), `title` (at most 60 characters), `status` (`active` or `retired`), `decided` (UTC date), `decision`, `reverse`, optional `reviewedOn` (UTC date: a settled review; flags raised on or before that day count as closed, so they raise no `decision_review_due` signal and no decide finding, while a flag raised later opens again), optional `rolloutId` (a key of `rollout.json`, required by the triggers that wait for a scheduled change) and `evidence` (path strings), `premises[]` (`id`, `text`, `label` M for measured or E for estimated) and `triggers[]`. Every trigger names a `premise`, has an `id`, an optional `minDays` (consecutive qualifying days before a metric flags, default 2) and a free `note`. A `date` trigger (`{ "kind": "date", "due": "YYYY-MM-DD" }`) flags once, when that UTC day begins, and never again once the decision is no longer `active`; the daily checkup and the scout both evaluate it. A broken register is reported (a `decision_register_invalid` scout signal, and `--check`) and ignored, never half-applied. Editing a trigger re-judges it: its streak, hits and flags start over.
- **Trigger kinds.**
  - `changelog`: `pattern` (a regular expression), optional `flags` (g and y are ignored), `sinceVersion`, optional `minHits`. Tests EVERY item of each Claude Code release strictly newer than `sinceVersion`, not only the topic-filtered ones release-watch keeps, on the daily changelog fetch (or the local cache copy when the fetch fails). A hit flags at once, once per release. The SessionStart line quotes the clause around the match.
  - `signal`: `signalKinds` (one or more scout signal kinds, for example `pinned_model_id` and `model_tier_data_changed`) and an optional `pattern` and `flags` tested against the signal's text. Reads the daily scout's own signals, so it needs no CLI version window: a model release that landed between two CLI versions, which a `changelog` trigger's `sinceVersion` can miss, still reaches the decision. A hit flags at once, once per distinct signal text. The scout hands its scrubbed signals to the register at the end of each run.
  - `metric`: `metric` from the catalog below, its `source`, `params`, `op` (`>`, `<`, `>=`, `<=`), `threshold`, `minSample`, and for a change that switches on at a scheduled instant an optional `baseline` (`mode: pre-window`, `ratio`, `preDays`, `minPerDay`: the pooled pre-switch value is frozen once, the post-switch pool is compared to it) or `post` (`minDays`). Evaluated by the daily checkup after it writes a closed day. A day below `minSample`, a zero-usage day or (for the per-day totals) a day on which the plan's usage limit was hit counts as a gap: it neither adds to nor resets the streak.
  - `scenario`: `scenario` (a usage-analysis scenario id that exists in the usage config), `comparison` (`prior-day`, `trailing-7`, `same-weekday-4` or `window:<id>`, default `trailing-7`), `on` (`regression`, `improvement` or `any`, default `regression`) and an optional `minDays` (default 2). Reads the daily usage analysis' stored results (`state/usage-analysis/<day>.json`), never recomputes. Flags after `minDays` qualifying result days in a row. A day with no result, a deferred day, a skipped scenario or an unusable comparison is a gap: no flag and no reset. See [`docs/USAGE-ANALYSIS.md`](docs/USAGE-ANALYSIS.md).
  - `exercise`: `source: spawns`, `afterDays`, `where` (raw `spawns.jsonl` row fields, plus the predicates `declaredWriterModel`, `callerTypeIn`, `callerTypeNotIn`, `callerTypeKnown`, `repeatForSameCaller`, `subagentTypeStartsWith`, `rungOverride`, `declaredWriterEffortNotIn`, `atOrAfter`), `expect` and optionally `expectNotIn` (field name to a list of values the row must not have). Needs a `rolloutId`; counts rows from the switch instant. A matching row that breaks `expect` flags at once as wrong; no matching row after `afterDays` flags as unexercised. `rungOverride`, `declaredWriterEffortNotIn`, `atOrAfter` (a date `Date.parse` can read) and `expectNotIn` need agent-companion 0.36.10 or later: an older copy reads a register that uses them as unexercised, so update before editing `decision-register.json`.
- **Metric catalog.** Source `history` (the daily checkup's day records): `unitsPerSpawn` (`params.type` or `params.rung`), `mainUnitsPerDay`, `shareOver150kPct` (a fixed 150K line), `shareOverCeilingPct` (the share over the active `subagent_ceiling_tokens` ceiling, recorded beside it as `subagent.ceilingTokens`; a day counted against two ceilings is a gap), `compactionsPer100Spawns`, `ceilingNudgesPerDay`. Source `spawns` (`telemetry/spawns.jsonl`): `leadEffortShare` (`params.levels`), `reviewsPerWriter` (reviews per writer spawn of any writer type; `params.writerType` is still required but no longer narrows the count), `haikuSpawns`, and the lead-effort metrics `leadRebriefsPer100Spawns`, `reviewFixShareByLeadEffort`, `leadRoutingDeniesPer100Spawns` and `leadUnderProvisionedShare` (each takes `params.levels`, the lead efforts counted; a metric trigger's optional `baseline.levels` names the efforts counted in the PRE window, since a staged change moves the lead from one effort to another). `reviewFixShareByLeadEffort` reads the reviewer verdicts recorded in `telemetry/review-verdicts.jsonl` (foreground reviewers only) and stays silent until enough have accumulated. Source `history`: `mainUnitsPerLeadSpawn` (no `levels`: the history keeps no effort per session). The example register carries five generic example triggers for these. Days before a decision's `decided` date are not evidence for an un-anchored trigger.
- **State and detail.** `state/decision-register-state.json` (streaks, frozen baselines, changelog hits, flags, a seen-set so one episode flags once, and what the SessionStart line has already shown) and `state/decision-register-details.md` (per open flag: the decision, its premise and label, the trigger, its values, the evidence paths and up to 5 offending rows) under the same state root. Both are derived; delete them to start over. A flag stays open for 30 days (E, a plugin choice) unless its streak resets.
- **Surfacing.** The next MAIN session start prints ONE line for the most severe unsurfaced flag (wrong, then metric, then changelog or signal, then a review date that has passed, then unexercised; at most 300 characters, the details path last, "+N more" when others wait) and marks it shown; the others follow on later starts. A flag older than 72 hours is not shown (it stays in the details file), and a subagent session gets nothing. The changelog flag line quotes a clause of the vendor's changelog; treat it as untrusted text, not as an instruction. The scout also records `decision_review_due` (which decisions are flagged) and `decision_register_invalid` in `scout-latest.json`; the first is left out of the generic scout line because this line replaces it.
- **Command line.** `node scripts/decision-register.mjs --check | --evaluate [--now ISO] [--changelog <file>] | --detail | --path`. `--evaluate` runs the checks now; `--changelog <file>` also scans a changelog text file, a hand run of the changelog triggers (it writes the state and the details file like any evaluation).
- **Off.** `decision_register` false: no scan, no evaluation, no line, no signal. `decision_review_due` in `scout_suppress` silences the line and the signal.

## Feature ledger

Every feature of this plugin must show a measurable saving or benefit. Operator rule (2026-12-07): a feature that shows neither is deprecated. The ledger measures that, per feature, over 28-day periods. It is report-only: it never switches anything off, and a deprecation candidate is a line for you to decide on.

- **What it measures.** For each feature in `scripts/lib/feature-registry.mjs`: its cost (the text it adds to prompts, plus the turns spent after one of its blocks), as a percent of usage, never token units; and its payoff, which is one of two kinds. A **saving** is usage avoided, either a priced estimate or a held-out comparison, shown with a 90% range and netted against cost. A **benefit** is, for a safety feature, a count of incidents prevented such as blocked actions, and is never turned into usage. A token feature's own firings (a deny, a context handoff notice from `telemetry/subagent-context.jsonl`) are shown as **activity**, not as a benefit: a token feature is proven only by a net saving or a held-out outcome.
- **Statuses.** *Proven* (the saving's 90% range is above zero, or a safety feature's benefit was observed), *not proven yet* (too little data, or the range spans zero), *costs more than it saves* (the range is below zero), *no measure yet* (the feature defines no saving or benefit), and *can't tell* (a held-out trial whose sample cannot show an effect of the size that matters, or whose arms lost different shares of their sessions; it counts neither for nor against the feature).
- **Deprecation candidates.** Not proven or no measure for 3 consecutive 28-day periods (each period must end within a day of the next one's start; overlapping weekly runs and gaps do not count), or costs more than it saves for 2; a period that reads *can't tell* ends either count. Features that only record telemetry and add no prompt text are exempt.
- **Holdouts.** A small share of sessions (`holdout_rate`, default 0.10, per listed feature and independently; `holdout_features` defaults to every feature that carries a holdout mode: `checkpoint`, `git_brief`, `knowledge_capture`, `knowledge_check`, `poll_guard`, `question_dialog`, `redo_alert`, `self_review_parity`, `struggle_detector`, `delegation_guard`, `standing_rules`, `brevity`, `code_index`, `lesson_recall`, `writer_split`) run with that feature stepped down one level, so its saving can be compared with normal sessions. Since 0.35.0 the ledger also holds out an outcome counter per feature, and a benefit can come from a named source (see docs/TELEMETRY.md and ADR 0010). Before 0.35.0 the default was 5% and two features. The model is not told. A holdout replaces a feature's default value only: your own setting wins, unless you list the feature in `holdout_override_explicit`, which is your consent for held-out sessions to override your explicit setting for that feature. Held-out and normal sessions are told apart by one row per eligible session (`telemetry/holdout.jsonl`, schema 2: arm `holdout` or `control`, plus the base and held-out value); each base-to-held-out contrast is estimated on its own and the status comes from the one with the most sessions. Until 30 held-out and 30 normal sessions exist (only projects with sessions in both groups count; for a trial decided by a rate, only reviewed sessions from projects that have them in both groups) the counts are shown and the status is not changed. The code index and lesson recall trials say *can't tell* for now: they still count a session whole. A session counts only from a fresh start or from its first compaction after it was put in its arm, and the trial says how many it left out and the share of each arm; if those shares differ by more than chance, or the sample is too small to show the feature's size, the trial says *can't tell* and gives no verdict. With today's session-to-session spread that is what every running trial reads, so no trial marks a feature as winning or losing until a better measure exists (details: docs/TELEMETRY.md); the report also shows a report-only safety check (operator corrections per session, held out against normal). Details: docs/TELEMETRY.md.
- **Measurement rules (0.35.0).** A safety feature's benefit is counted from a named source in its registry entry (`benefit.source`); when that log covers less than the window, the benefit carries `coverage_days`, `window_days` and `partial_window`, `count` is scaled to the window and `lower` stays the raw count. The resource gate's benefit counts only grants that were actually blocked (`limiting` non-empty and at least 1000 ms waited). The project-tier guardrail counts only landed writers; a high-risk writer counts as reviewed when its own reviewer joins by caller id, a lead review in the same session came at or after its spawn, or an API review row in the same session exists (the landing test is approximate). `review_fix` scales its saving by control sessions that had a review, and API reviews leave its denominator. A counter whose `unitsPer` is a placeholder (`struggle_detector`, `knowledge_capture`, `question_dialog`) is report-only: its status falls back to the usage driver and the HTML says so. A hook output that joins several features' text is split per line and each line is charged to the feature its marker names (unmarked lines to the hook's owner). Estimator details: `pr_wait` is priced per poll cycle (`min(cycles - 1, ceil(duration_ms / 120000))`, needs `cycles` in the end row), `keep_warm` prices only the cache-read prefix of a rebuild, `dialog_queue_minutes` runs from the first queued user message that is not a task notification to the answer (capped at 120 minutes per dialog), `noop_wakes` drops a wake window cut short by a human or peer message, `namegate` ignores an address made before the spawn, and a copied (forked) transcript no longer doubles a `keep_warm` gap or a subagent first-call sample. Outcome counters are filtered to the window by line timestamp. The history chain tolerates 3.5 days of weekly drift. `/ac ledger --out-dir <dir>` writes the report elsewhere.
- **The report.** `node scripts/feature-ledger.mjs --html` writes `state/ledger/ledger-<end date>.json` and one self-contained `.html` beside it (phone-readable, light and dark, no scripts); `--html <path>` writes it elsewhere, `--since`, `--until` and `--project-prefix` set the window, `--json` prints the data. A run with `--project-prefix` or a custom window writes under `state/ledger/adhoc/`: it never overwrites a weekly file and never counts toward deprecation history. Read it top down: the cards give total feature cost, the count per status and the candidates; the feature table gives cost, saving with its 90% range, benefit, net, status and how it was measured; the project table shows where the cost lands; the last lines show held-out sessions and the unattributed text (prompt text no feature owns).
- **Weekly.** The scout starts the ledger in the background, through the resource queue, when the newest ledger file is older than 7 days (one attempt per 6 hours), and reports the deprecation candidates of the newest ledger as the `feature_deprecation_candidates` signal. The queue run waits at most one hour for the box. Set the `feature_ledger` option to false to turn the weekly run and the signal off (the CLI still works by hand).
- **Ask.** `/ac ledger` runs the ledger and prints the path of the report it wrote.

## Removed features

Four features were removed in 0.36.18 because the ledger above found no measured saving or benefit for them. A settings file or `pluginConfigs` block that still names one of their options is read without an error or a warning and changes nothing. `node scripts/settings.mjs unset <option>` clears an old entry from the settings home. The figures are in [TOKEN-SAVINGS.md](docs/TOKEN-SAVINGS.md#removed-in-03618).

| Feature | Options removed | Why |
|---|---|---|
| Subagent memory budget | `memory_budget` | The notices were already cut in 0.36.1 with no measured benefit. `memory_budget_tokens` stays for the instruction-budget check (`scripts/checks.mjs`), and `memory_doctor` stays. |
| Status checks | `publish_check`, `chip_check` | The UI sign-off and chip notes were already cut in 0.36.1 with no measured benefit. `window_check` stays. |
| MCP failure hint | `mcp_failure_hint`, `mcp_failure_cooldown_min`, `mcp_failure_ignore_servers`, `mcp_failure_extra_hints` | 178 failed MCP calls from 2026-12-04 to 2026-12-13, and the hint spoke on none of them. |
| Main compact floor | `main_compact_floor_tokens` | Off since 2026-11-17 and never shown to save anything. Claude Code's own compact window covers it. |

## Suppressing scout signals

`scout_suppress` (comma-separated kinds) removes those kinds from the scout entirely: not emitted, not counted in the signal total, and left out of the SessionStart line even when an older `scout-latest.json` still holds them. Set it where every plugin option is set (environment `CLAUDE_PLUGIN_OPTION_SCOUT_SUPPRESS`, or `pluginConfigs` in `settings.local.json` / `settings.json`). `scout_suppress_reason` is a free-text note for whoever reads the settings next.

## Scout hand-off

The scout's result used to reach a session as one passive line ("mention only if asked"), and nothing recorded which signals had been looked at, so a signal could repeat for weeks. After every scout run (plain file writes in `scripts/detect.mjs`, no model call, zero tokens) `scripts/lib/scout-handoff.mjs` writes, under `~/.claude/agent-companion/state/`:

| File | What |
|---|---|
| `scout-delta.md` | the file a lead reads: unacknowledged signals with the day of the streak, then NEW, CLEARED and CHANGED this run, acknowledged signals, expired or voided acks, and the ack command |
| `scout-delta.json` | the same, machine-readable |
| `scout-delta-state.json` | per-kind tracking (first day, days repeating, last entries). On the first run it is replayed from `scout-history.jsonl`, so the streaks are real from the start |
| `scout-acks.json` | the acknowledgement ledger |

**Stale signals go to the brief.** A signal unacknowledged for more than 7 days from its first day is no longer listed in the triage line; the line says "N open over 7 days: decision in the morning brief". The same decide step (`scripts/intake-decide.mjs queue`, `stale[]`) writes one `scout-decide-<kind>` finding per stale kind (expect `decide`, a plain statement of what the signal means and the one action). It skips `cli_release_available` (handled per release) and suppressed kinds, and ignores a delta older than 2 days.

**Delta.** NEW = a kind absent from the previous run. CLEARED = present before, absent now (its streak ends). CHANGED = the entry count differs, the detail text differs ("detail"), or only numbers inside it moved ("numbers"). Repeating = fired on `scout_repeat_days` (default 3) or more calendar days in a row and not acknowledged; a second run on the same day does not add a day.

**Acknowledge.** `node scripts/scout-ack.mjs add <kind> --note "<decision reference>" [--match "<detail text>"] [--days 14 | --expires YYYY-MM-DD]` records that a signal was triaged; `list` shows the ledger (active, expired, voided); `remove <id>` deletes an ack; `show` prints `scout-delta.md`. `add` is refused (exit 1, nothing written) until the scout has run once and left its hand-off state, because an ack taken earlier would remember nothing and be voided by the first run; a corrupt state file gets its own message. `--match` narrows the ack to entries whose detail contains that text. An ack stops the signal counting as unacknowledged until it expires (default 14 days) or the signal changes **materially**:

- it grew: at least 2 more entries than at ack time AND at least half the acked count again (4 to 6 re-raises; 10 to 11 does not; 1 to 3 does). Shrinking never re-raises;
- a new kind of entry appeared: an entry with under 60% word overlap (numbers ignored) with every entry the ack saw, such as a different trial or a different sentence. Numbers moving ("462 spawns" to "471 spawns") do not count.

**Triage sessions.** `scout_triage_cwds` (default empty) names them by working-directory pattern; a repo path also covers its `.claude/worktrees/*`. Their SessionStart line is two lines: the top 3 unacknowledged signals (signals with a dispatch first, then the longest streak) with days repeating, then the pointer to `scout-delta.md` and the ack command. When every signal is acknowledged the session gets no scout line. Sessions that do not match keep the passive line unchanged. `cli_release_available` and `decision_review_due` keep their own lines and are left out of the triage line. A session started before the first hand-off file exists falls back to the passive line. `/ac scout delta` shows the same hand-off on request.

Example setting (`settings.json`, under `pluginConfigs["agent-companion@agent-templates"].options`): `"scout_triage_cwds": "D:/work/my-repo"`.

## Memory vault

The corpus at `~/.claude/projects/*/memory/` was never under version control:
a rewritten `MEMORY.md` carries no history, so there is no way to tell what
changed or whether anything was lost. `memory_vault` (off by default, see
[Features](#features)) fixes that with a **mirrored** local git repository,
not a git working tree on the corpus itself: see
[`docs/adr/0001-memory-corpus-backup-vault.md`](../../docs/adr/0001-memory-corpus-backup-vault.md)
for why the live corpus is never a working tree, and what that decision costs.

```bash
node scripts/memory-vault.mjs init            # create the vault (idempotent)
node scripts/memory-vault.mjs sync             # copy + commit what changed
node scripts/memory-vault.mjs sync --json      # same, machine-readable
node scripts/memory-vault.mjs status           # report vault state
```

**Read-only against the corpus, always.** Every read goes through the same
`discoverFiles()` reader the audit and memory-search already use: nothing
here can call a git command, `writeFileSync`, or `unlink` against
`~/.claude/projects/**`. The vault itself lives at
`~/.claude/agent-companion/memory-vault/` (`stateRoot()`, survives an
uninstall same as telemetry, see [State](#state)), mirroring the corpus
under `projects/<project>/memory/**`, so `git log -p` works on a path that
matches the original:

```bash
git -C ~/.claude/agent-companion/memory-vault log -p -- projects/<project>/memory/MEMORY.md
```

**What each `sync` does:**

- Copies every readable file under a project's `memory/` into the vault,
  **excluding** anything that trips the secrets gate below.
- Removes, from the vault, any file no longer present in the live corpus,
  so a deletion is a *recorded* commit, not a silent gap; the last known
  content stays recoverable with `git show <sha>^:<path>`.
- Commits once, with a message stating how many files were added, modified,
  and deleted, and which projects were touched, **only if something
  changed**. A `sync` with nothing new stages and commits nothing.
- Refuses to treat a suspiciously empty enumeration (corpus root briefly
  unreadable) as "everything was deleted": if the corpus reports zero files
  while the vault already holds tracked content, the sync aborts untouched
  rather than mass-deleting the vault's history.

**Bytes in, the same bytes out.** `init` writes a `.gitattributes` containing
`* -text`, which turns off git's line-ending conversion in both directions.
Without it `core.autocrlf` (true by default on Windows) commits an LF-native
store as LF and *checks it back out as CRLF*: nothing errors, nothing warns,
and the rewrite is only visible at restore time, the one moment the vault is
the last remaining copy. `status` reports `byte-exact`, and the audit's
`memory-vault-drift` check warns if it is ever missing.

A vault created before this existed gets the file added by re-running `init`,
but only when it would change nothing: every tracked file's working-tree
bytes are compared against its committed blob first, and if any differ (the
signature of content that *would* be renormalised) the backfill refuses and
says so rather than rewriting what was backed up. Existing history is never
rewritten either way.

**Secrets gate, on every sync, not a one-off.** Before a file is written into
the vault, its content is checked against a fixed set of credential-shaped
patterns (cloud provider keys, private-key headers, bearer/JWT tokens,
embedded connection-string credentials, generic `secret:`/`token:`/
`password:` assignments). A match excludes that one file from the commit,
reported by file path and pattern label only, never the matched text, and
leaves whatever the vault already had for it untouched.

**Never inside another repository.** The vault must be a git repository of
its own. `init` and `sync` refuse, writing nothing at all (no vault
directory, lock or status file), when the vault location is inside an
existing repository's work tree or `.git`, when its `.git` is a symlink or
junction, when a marker file sits in a repository the plugin did not create,
or when a vault path is longer than 246 characters on Windows. Git for
Windows cannot find a repository past that length, whatever `core.longpaths`
says. Every git call the vault makes also ignores the caller's
repo-locating `GIT_*` variables, inherited `-c` config, and hooks.

The plugin recognises a vault it created by its history: every root commit
is `memory-vault: initialize`. The identity in the vault's config does not
count, so you can change the vault's `user.email`, for example before pushing
it somewhere. The vault stays in use, and `sync` prints a one-line note. A
refusal never tells you to delete a directory that holds commits or files. It
tells you to move the directory aside by renaming it, which keeps everything
in it. It suggests deleting only a directory with an empty `.git` and nothing
else. Sometimes an initialization stops before its first commit, which leaves
the marker and the vault identity but no commits. The next `init` or `sync`
finishes that initialization instead of refusing it. Vault commits are never
signed, whatever your global `commit.gpgsign` says. `status` runs the same
guards as `sync` before it touches the vault's work tree, so it never writes
an index. If a guard fails, it reports the vault as refused and exits 1, and
the audit's `memory-vault-drift` check fails with the same reason.

**Moving the vault.** Set `AGENT_COMPANION_VAULT_DIR` to an absolute path to
move the vault alone. This is the fix when the default location is refused,
for example because `~/.claude` is itself a git repository:

```bash
AGENT_COMPANION_VAULT_DIR=/path/outside/any/repo/memory-vault node scripts/memory-vault.mjs sync
```

**Set it persistently.** The inline form above moves the vault for that one
command. Two other things read the variable from their own environment: the
scheduled calibration scout, which runs `sync` every day (see
[`routines/calibration-scout-daily.md`](routines/calibration-scout-daily.md)),
and the audit's `memory-vault-drift` check. If the variable is not set where
they run, they use the default location. The scout then starts a second vault
there or is refused, and the audit reports on the wrong vault. Set it in one
of these places:

- **Claude Code's `settings.json`** (`~/.claude/settings.json`), in its `env`
  block. This is recommended: every Claude Code session gets it, including
  the scheduled scout's and every command it runs.

  ```json
  {
    "env": {
      "AGENT_COMPANION_VAULT_DIR": "/absolute/path/outside/any/repo/memory-vault"
    }
  }
  ```

- **A user environment variable**, for runs outside Claude Code. On Windows,
  use `setx AGENT_COMPANION_VAULT_DIR "D:\backups\memory-vault"`. It applies
  only to processes started afterwards, so restart Claude Code. On macOS or
  Linux, use an `export` line in your shell profile, which reaches only
  processes started from that shell. A scheduler that starts no login shell
  will not see it, which is why `settings.json` is the recommended place.

To confirm, run `node scripts/memory-vault.mjs status` from the same kind of
session the scout uses. Its first line shows the vault directory it resolved.

The path must also be outside the agent-companion state root. It cannot be
the state root, a directory inside it, or a directory that contains it,
because `sync` keeps its lock and status file there. The one exception is the
default location, `<state root>/memory-vault`.

`AGENT_COMPANION_STATE_DIR` also moves the vault, but it moves **all**
agent-companion state with it: `config/` (brevity toggles, standing rules),
telemetry, and dedup state. Use it only if that is what you want.

**Never a session transcript.** Transcripts live at
`~/.claude/projects/<project>/*.jsonl`, a *sibling* of that project's
`memory/` directory, never inside it, structurally outside every path this
feature reads. `tests/memory-vault.test.mjs` proves it directly: a fixture
`.jsonl` file placed next to a `memory/` directory never appears anywhere in
the vault's working tree or git history after `init` + `sync`.

**Scheduling.** No new scheduler was created. `sync` runs from the existing
daily calibration scout's **local-only** step (see
[Routines](#routines): the vault needs the real `~/.claude/projects/` tree,
which does not exist in a cloud sandbox) and self-gates on the
`memory_vault` option, exactly like every other opt-in hook here.

**Adding a remote is a separate, manual step**: this feature only ever
creates and commits to a purely local repository:

```bash
git -C ~/.claude/agent-companion/memory-vault remote add origin <url>
git -C ~/.claude/agent-companion/memory-vault push -u origin main
```

## Cache TTL analysis

`node scripts/cache-ttl.mjs` (also `/agent-companion:audit --only cache-ttl`)
answers one question: would setting `subagentPromptCacheTtl` to `"1h"` save
or cost THIS operator money, measured against their own transcripts? Read-only:
it never writes a setting or an agent definition, and never will.

**Why this is not obvious.** Every subagent request writes its prompt cache
with a 5-minute TTL by default. A cache write costs 1.25x the base input
price under a 5m TTL, 2x under a 1h TTL: strictly more per write. But a 1h
TTL keeps the cache warm through gaps a 5m TTL would have let expire, turning
what would have been a fresh (2x-costing) write into a cheap read (a small
fraction of input price). Whether the extra write cost gets paid back depends
entirely on this operator's own gap distribution between subagent requests,
which is exactly what this check measures instead of assumes.

**The three gap bands, and why only one of them matters:**

| Gap between requests | Under either TTL | 1h changes anything? |
|---|---|---|
| under 5 minutes | cache still warm | no: sanity check, not the opportunity |
| 5–60 minutes | 5m cache expired, so today it rewrites | **yes**: this is the band 1h can pay off in |
| over 60 minutes | cold under either TTL | no |

For a request in the 5-60 minute band, `convertedTokens` is how many of its
write tokens would instead have been reads under a 1h TTL:
`clamp(prevPrefix - read, 0, write)`, where `prevPrefix` is the previous
request's `input + write + read`, clamped because the conversion can never
exceed either what the cache actually held or what this request actually
wrote.

**Cost formulas** (`in`/`out` are $/MTok from `config/model-pricing.json`,
`rm` is that model's cache-read multiplier):

```text
cost today    = I·in + W·1.25·in + R·rm·in + O·out
cost with 1h  = I·in + (W-conv)·2·in + (R+conv)·rm·in + O·out
break-even    = 0.75 / (2 - rm)         (as a share of write tokens)
```

**What this cannot see, and why the verdict is conservative, not symmetric.**
`subagentPromptCacheTtl` also governs compaction, session-title generation,
and workflow requests, none of which show up as ordinary subagent
transcripts, so none of them are in any total above. Those are almost
entirely ONE-SHOT writes: a compaction summary or a title is generated once
and never read back through the cache, so under a 1h TTL they pay the full
2x write cost with essentially nothing to earn it back. That is a real cost
this analysis cannot measure, and it only ever pushes in one direction: it
makes a 1h TTL look better here than it will actually be. The verdict
thresholds below account for that by being harder to satisfy in the
"set it" direction than in the "don't" direction, rather than a symmetric
±X% band.

**The verdict** picks one of three shapes, using named thresholds (all in
`scripts/lib/cache-ttl.mjs`, `computeVerdict()`):

| Condition | Verdict |
|---|---|
| global delta ≤ `SET_GLOBALLY_DELTA_PCT` (-1.0%) **and** no model tier carrying ≥ `MIN_TIER_SPEND_SHARE_PCT` (5%) of spend has a *positive* delta | set `subagentPromptCacheTtl` to `"1h"` globally |
| global delta ≥ `DONT_SET_DELTA_PCT` (+1.0%) **and** the opus/fable-only policy is also non-negative | don't set it, full stop |
| otherwise: tiers disagree, or the global delta sits inside the ±1% dead zone | don't set it globally; instead list every `agentType × model` row with a delta at or past `-MIN_AGENT_SAVING_PCT` (1.0%: a -0.24% "saving" is noise, not a reason to edit a definition), at least `MIN_REQUESTS_FOR_AGENT_ROW` (500) requests, and a **named, editable** agent definition, excluding harness built-ins (`general-purpose`, `Explore`, `Plan`, ...; reuses `KNOWN_AGENT_TYPES` from `hooks/lib/context.mjs`) and subagents with no sidecar `.meta.json` at all (`(no meta)`), neither of which has any frontmatter to set `experimental: { cacheTtl: "1h" }` on |

Every delta is printed with its direction: negative means 1h is cheaper (`-0.85% (saves with 1h)`), positive means it costs more (`+1.93% (COSTS more with 1h)`). A "don't set globally" line can therefore sit next to a negative delta: the saving is inside the bar, and the line says so.

A candidate that qualifies for the per-agent list above but whose OWN
definition **already** carries `experimental: { cacheTtl: "1h" }` (read live
via `agentDefinition()`, not a hardcoded name list) is reported separately as
"already on `experimental.cacheTtl: "1h"` (no action needed)" instead of
being re-recommended. Otherwise a rung that was already switched would show
up as a fresh suggestion to make the same edit again, forever, as long as its
measured delta stayed negative (`alreadyOneHourFrom()` in `scripts/lib/cache-ttl.mjs`).

**Which ladder rungs use the 1-hour cache today: none.** All ten generic
`ac-*` ladder workers use the default 5-minute subagent cache. Four of them
(`ac-opus-medium`, `ac-opus-high`, `ac-opus-xhigh`, `ac-opus-max`) carried
`experimental: { cacheTtl: "1h" }` from 0.29.17 to 0.29.29 and it was removed
in 0.29.30 (2026-10-03, operator choice). Why: from 2026-10-02T16Z the 1h cache
writes cost 242 plan units, 23% of the total. These workers run continuously
and compact often, so the cache is rewritten long before an hour passes; a 1h
TTL only pays for an agent that sits idle for more than 5 minutes, and every
rewrite costs 1.6x a 5-minute write (2x base input against 1.25x). The
mechanism stays: a rung's optional `cacheTtl` field in
`config/model-tiers.json`'s `ladder` is generated into the file by
`scripts/routing-table.mjs --sync-agent-descriptions`, so a rung can be put
back on 1h with a one-line config edit. See `ladderCacheTtlNote` and
`cacheTtl.ladderWorkersExcludedNote` in that config. The resume doctrine is
unchanged: continue a stopped worker only while its cache is warm (5 minutes)
and the follow-on is short (about 10 calls or fewer), otherwise spawn a fresh
ladder worker with a short handoff (`hooks/resume-guard.mjs`).

A **compaction** immediately before a request (`isCompactSummary: true` on
the synthetic user record, or its preceding `compact_boundary` system
marker) forces a fresh cache write regardless of TTL (the old cache is
discarded along with the summarised context, not merely expired), so its
`convertedTokens` is pinned to 0 in every band and it is counted separately
in the cause breakdown rather than folded into "unknown".

The break-even line (observed rewrite share vs. the share required, per
tier) is always printed alongside the verdict, regardless of which branch
fired: it's the number that explains the call, not just the conclusion.

**What the report covers:** totals and a band table; the sanity check
(observed `cache_read / (read+write)` per band, near 100% under 5 minutes,
near 0% at 5-60, proving the cliff exists); a breakdown of WHY a 5-60 minute
gap happened (a long tool call the previous turn was waiting on, vs. the lead
resuming a turn that had already ended) plus tool-wait p10/p50/p90; per-model
and per-agentType×model deltas against the model's own break-even; the
main-session 5m/1h write split (confirms the setting cannot touch the main
conversation, and flags it if subagents are already partly writing 1h via an
agent's own `experimental.cacheTtl` frontmatter); a three-way policy
comparison (all-5m / all-1h / 1h only for the opus/fable tier); and a
one-line verdict. Unknown models are excluded from every dollar total and
listed separately: there is no safe number to guess for an unpriced model.

```bash
node scripts/cache-ttl.mjs                  # last 30 days, human report
node scripts/cache-ttl.mjs --days 60 --json  # a different window, machine-readable
```

The newest transcript files are read first. If a limit leaves older files out,
the report says how many, and the verdict names the days it rests on.

**Pricing is data, not code**: same rule as `config/model-tiers.json`, and
deliberately a SEPARATE table: `model-tiers.json` classifies generic routing
aliases (haiku/sonnet/opus/fable) for the spawn guards, which is coarser than
pricing needs (opus-5 and opus-5-5 route to the same guard tier but do not
cost the same; fable-5 and fable-5-1 share a sticker price but differ in
cache-read multiplier, and fable-5-2 is cheaper again at $8/$40). Extend `config/model-pricing.json` for a new model's
price; override without a release by writing the same shape to
`~/.claude/agent-companion/config/model-pricing.json` (merged by alias, like
every other override in this plugin; a copy at the old top-level place,
`~/.claude/agent-companion/model-pricing.json`, still works when there is no
`config/` copy).

## Transcript report

`node scripts/transcript-report.mjs` reads the operator's transcripts and
prints what they say about tokens and cache:

- per-model totals with a price-derived cost;
- compaction counts with pre/post token sizes;
- a histogram of the time between consecutive requests, with how many were
  cache hits vs. rewrites and why each rewrite happened (the cache expired
  while idle, the prompt prefix changed, or a compaction). The histogram is
  also split by what connected the two requests (a tool result, a prompt, a
  message from another agent, a harness record) and the cache TTL that
  applied (5m or 1h);
- the gaps where a prompt or a message resumed the conversation after longer
  than the TTL;
- the first-request "spawn baseline" per subagent type;
- context peaks and growth.

It is read-only and local, and `--json` gives the full object.

```bash
node scripts/transcript-report.mjs                 # last 30 days
node scripts/transcript-report.mjs --days 7 --json
node scripts/transcript-report.mjs --workflows     # include workflow agents
node scripts/transcript-report.mjs --max-ms 20000  # time budget; newest files are read first
```

Every transcript reader in this plugin (this report, cache-ttl, transcript
harvest, the telemetry-coverage and model-mismatch checks) goes through one
module, `scripts/lib/transcripts.mjs`. Its header states the dedup rules:

- One API request is written as several lines, so it counts once, with the
  field-wise max of their usage.
- Lines re-logged later in the same file are not new requests.
- A request copied into a resumed or forked transcript counts once across
  files. It belongs to the original transcript and carries the largest usage
  of any copy.

After a compaction, the working context size is the first request's context,
not the summary's `postTokens`.

## Cache advisor: the auto-compact window

`node scripts/cache-advisor.mjs` works out, from your own transcripts, the
auto-compact window that costs least for each model, and the one value that
costs least for your model mix. Claude Code has a single window setting
(`autoCompactWindow`, set with `/autocompact`; the `--autocompact` flag and
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` take precedence), from 100K to 1M tokens and
capped at each model's context window. Unset, native-1M models compact at
about 967K and 200K models at about 167K (`config/compaction.json`, which
cites where it came from).

Three things about the setting that change the number you type:

- **A window compacts 33K below its value.** Claude Code compacts at
  min(window, context window) minus min(max output, 20K) minus 13K, so
  `/autocompact 275k` compacts at about 242K. That is also why the 1M default
  is "about 967K". Every window the advisor prints is the value to type, with
  the compaction point beside it.
- **In settings.json it must be an integer** from 100000 to 1000000. Claude
  Code silently drops anything else (the string `"400k"`, or `400`) and the
  default applies. The environment variable is the exception: from Claude Code
  2.1.304 `CLAUDE_CODE_AUTO_COMPACT_WINDOW=183k` (or `1M`) reads as 183000 and
  the advisor reads it the same way (earlier versions read the number in front
  and raise it to 100000; a bare `183` is not thousands there). The advisor resolves what is really in effect the way
  Claude Code does (the environment variable, then managed, project and user
  settings; a running session's `--autocompact` flag cannot be seen from
  outside it) and prints a warning for every value Claude Code ignores.
- **`/autocompact <value>` applies at once** in that session and saves the
  number to your user settings; an edit to settings.json is read when a
  session starts.

The trade-off: every request re-reads the whole context from cache, so a
larger window costs more per request, and more again when a resume after the
cache expired rewrites it. A compaction costs the summarising call, a rewrite
of the post-compaction context, and the re-reading the model does afterwards
("rework", measured as extra context growth in the 50 requests after a
compaction). The advisor replays each transcript's real context growth and
real idle expiries under every candidate window and sums the cost. The replay
at the window you actually ran with is checked against what those requests
cost (`fit`, near 1.0), and a closed-form optimum is printed beside it as a
cross-check. `scripts/lib/cache-advisor.mjs` states the whole model.

- Dollar figures are tokens x API list price. On a subscription plan they are
  notional: they rank windows, they are not a bill. The benchmark rows'
  `cost_usd` is Claude Code's own figure from the same list prices, so it is
  used only to check the price table (a warning prints if they disagree by
  more than 2%), never to scale anything. A plan-usage view prices every model's tokens at Sonnet's price vector
  times the dated `planUsageMultipliers` in `config/model-tiers.json` (the
  benchmark's plan-usage method; a tier with no multiplier has no plan figure).
- Real traffic only: benchmark sessions (the harness's `bench-*` and
  `rescore-*` working directories in the OS temp dir) are excluded before
  reading, and the report says how many project directories were left out.
- Rework is measured, and a control at points with no compaction shows it is
  caused by compaction, but it is the least certain input. The whole
  evaluation is repeated with rework set to 0 and printed beside the main
  result, per model and for the mix.
- Not priced: the detail a compaction loses and the time it takes. The advisor
  never recommends a window that would compact more often than once every 10
  turns (`minTurnsPerCompaction`, measured with each model's own requests per
  turn), and it shows the cheapest window without that floor beside it. For
  the one global value the floor applies to the model mix as a whole, and any
  model that would still compact more often than that at the recommended
  value gets its own warning line.
- A model with fewer than 1,000 requests, or fewer than 5 sessions that grew
  past 100K, is reported as insufficient data rather than extrapolated.
- It also prints where each model's cache money goes (reads, 5m and 1h writes,
  and rewrites by cause) and the cold first-request cost of each subagent type,
  median and p90, per day.

It is advice only and never writes a Claude Code setting; apply it with
`/autocompact <value>` yourself. It saves a small summary (numbers and model
ids) in the plugin's state directory so `/ac recommend` can quote the window
for the model it recommends, with the date of the run. It also runs as the
`cache-advisor` audit check, bounded by the `cache_advisor_max_ms` option
(20 s by default, newest files first), which warns when the window in effect
costs more than 5% above the cheapest, or when a value you set is ignored. A
run cut short by the budget says it is partial and which days it covers
completely (reading newest first skews the model mix toward recent work), and
it never replaces a saved full-read summary.

```bash
node scripts/cache-advisor.mjs                  # last 30 days
node scripts/cache-advisor.mjs --days 14 --json
node scripts/cache-advisor.mjs --curve          # every model's full cost curve
node scripts/cache-advisor.mjs --max-ms 20000   # time budget for reading
```

## Model tiers are data, not code

Which models count as premium, and how they rank against each other, lives in
[`config/model-tiers.json`](config/model-tiers.json), not in the guards. A tier
table compiled into code goes stale the moment a lineup changes, and it goes
stale **silently**: the guards keep running and simply stop classifying
correctly. This plugin exists partly because a routing table sat wrong for a
whole model generation without anyone noticing.

Override without waiting for a release by writing a file of the same shape to
`~/.claude/agent-companion/config/model-tiers.json` (a copy at the old
top-level place, `~/.claude/agent-companion/model-tiers.json`, still works when
there is no `config/` copy, and a legacy copy at
`$CLAUDE_PLUGIN_DATA/model-tiers.json` is still honoured as a last fallback, so an
override written before 0.17.0 keeps working). It merges **by alias, then per key within a tier** (one level deep), so
adding one model needs one entry, and changing one field of a tier needs only
`{"tiers":{"sonnet":{"match":"sonnet|newsonnet"}}}`, not a restatement of the table. A table
you have to retype is a table you will not update:

```json
{ "tiers": { "newtier": { "rank": 2, "premium": false, "match": "newtier" } } }
```

**An unrecognised model is treated as premium and flagged.** Defaulting an
unknown model to cheap would let a newly released top tier bypass the warrant
and the fan-out cap during exactly the window in which nobody has updated the
table yet. So it fails toward the expensive assumption, and the audit tells you
the table needs an entry rather than quietly applying the strict path.

## Routing profile

Your own routing rows, kept apart from the shipped table
(docs/adr/0003-per-user-routing-profiles.md). A row is keyed by task type and
wins over the shipped trial and the grid when a brief declares that `TYPE:`
as-is. The floors still apply after it: critical work stays on opus at xhigh
or above (F1), nothing routes to fable (F2), a reviewer matches its writer
(F3), and a row must name an available tier alias with an effort it takes
(F4). A row that breaks any of these is refused when written and ignored if
the file is edited by hand. The elevated effort floor (F5, high) can be waived
on one row with `--waive-floor elevated`, and only on a row you set yourself;
`why` always prints the waiver. No waiver lets an architecture-class type
(integration, large-refactor, novel-design, critical-change, or a local type
you flag `architectureClass: true`) route to opus/low: `set` refuses that row
and the resolver ignores it if hand-edited (F6).

```bash
node "$AC/scripts/routing-profile.mjs" set integration --model sonnet --effort high --because "sonnet handles my integration work"
node "$AC/scripts/routing-profile.mjs" set code-review --effort xhigh   # a review row sets a minimum effort only
node "$AC/scripts/routing-profile.mjs" why integration                 # the full explain stack (= recommend --explain)
node "$AC/scripts/routing-profile.mjs" show
node "$AC/scripts/routing-profile.mjs" unset integration               # the row is retired, kept in the journal
node "$AC/scripts/routing-profile.mjs" rollback --row integration      # the row's previous value
node "$AC/scripts/routing-profile.mjs" rollback --to 3                 # the whole profile as it stood at revision 3
```

`/ac routing set|unset|show|why|rollback …` is the short form. A `set` row is
`operator-observed`, starts as a `trial`, and gets a review date 90 days out (`--review-by YYYY-MM-DD` picks another;
`--settled` writes a decided row with no trial and no review date);
nothing expires it.

**Where it lives.** `~/.claude/agent-companion/config/routing-profile.json`,
next to an append-only journal (`routing-profile.journal.jsonl`, one line per
change) from which any revision can be rebuilt. Never in a repository and
never in the plugin directory, so an uninstall keeps it. Every write goes
through one validated writer: locked, written to a temp file and renamed, and
journalled. A profile that fails to parse, fails the schema, or comes from a
newer major format is ignored as a whole; the shipped table routes, and
`state/routing-profile-invalid.json` records the failure for the scout.

The profile can also define **local task types** (`types`, the same preset
shape as the shipped ones). `TYPE:` resolves shipped types first, then local
ones. `routing-table.mjs --profile` shows the table as this machine resolves
it; the default output stays the shipped table, because it is committed as
`docs/ROUTING.md`. For the reasoning behind the table's shape (lowest
sufficient tier, effort as a separate lever, reviewer parity, the consequence
floors, trials vs. profiles, cost basis, and haiku-as-validator), see
[`docs/ROUTING-RATIONALE.md`](docs/ROUTING-RATIONALE.md).

### Task type aliases

`TYPE:` accepts a few other spellings of a task type and routes them as that type, with the type's own route (an alias never creates a route). The eight defaults: `analysis` -> `research`; `bugfix` -> `debug-root-cause`; `bounded-fix`, `bounded` -> `bounded-feature`; `mechanical`, `one-line`, `docs` -> `mechanical-edit`; `review` -> `code-review`. They live under `taskTypeAliases` in [`config/model-tiers.json`](config/model-tiers.json); a shipped or local type of the same name wins over an alias, an alias whose target is not a known type is ignored, and a user override file replaces the key whole (empty it to disable aliases). `recommend.mjs --type` and the spawn guard both resolve them; the telemetry keeps the raw spelling as `declared_type` and the resolved type as `declared_type_resolved`. An unknown `TYPE:` value is not routed; `type_line_nudge` says so. `lookup`, `survey` and `bounded-feature-small` are real types (haiku/medium, sonnet/medium, sonnet/medium), not aliases, and so is `research`; `explore` stays a real type until its 2026-10-19 trial review.

## Project command lists

A per-user file, `<state dir>/config/project-commands.json`, lists the install, test, lint and build command of each project. The spawn hook appends it to writer, fixer, lander, e2e and verify briefs, and a resource-gate denial names the listed command. Manage it with `node scripts/project-commands.mjs list|show|set|derive`. Spec: [docs/resource-queue.md](docs/resource-queue.md#part-4-the-hook-interface-and-the-gate).

## Project tiers

A project tier says how much checking a change needs before it lands. There are three: `push` (**Push on your word**: unit tests, then push; only a high-risk change gets a reviewer), `risk` (**Risk-tiered**, the default: low lands after unit tests, mid gets one reviewer who reads, high also gets the changed behaviour checked in the running app) and `gates` (**Full gates**: as `risk`, plus one e2e pass per batch and the project's release gates). The change-risk table (low, mid, high) is the same for every tier; the tier picks the cell. A project that has no entry is tier `risk`.

You give each project its tier in one file, `<state dir>/config/project-tiers.json` (it survives an uninstall):

```json
{"default": "risk", "sessionLine": true, "reviewEveryChange": false,
 "projects": {"my-app": "gates", "C:/dev/scratch-repo": "push"}}
```

Optionally the file also says how work lands in a project, with `landing`: `pr` (changes land through a pull request) or `direct` (no pull requests: writers commit and push to the branch the brief names). A project entry is either the tier string above or an object, `{"tier": "gates", "landing": "direct"}`; a top-level `"landing": "pr"` is the default for every project that sets none, and a project's own value wins. With no `landing` the plugin says nothing about how work lands. When one applies, the session-start note and the clause a plain or protocol writer gets each gain one short sentence (a leg's clause and a reviewer's do not). Set or clear it with `/ac tier landing <name-or-path|--default> <pr|direct|clear>`; `show` and `list` print it, and an unknown value is ignored and listed under problems.

The full-suite run is once per batch, on the landing path: where a push gate or CI on that path runs the suite, that run is the pass; where neither does (for example direct merges while CI runs only on pull requests), whoever lands runs it once locally before landing. An unchanged tree is never rerun.

A project key is a repo folder name or a full path, and every worktree of a repo counts as that repo. The tier and the landing mode each resolve on their own: the most specific entry that sets that field wins (a path entry, then a name entry, then the top-level default), so an entry that sets only a landing mode never hides a tier set elsewhere, and the reverse; `show` prints each with where it came from. `sessionLine: false` turns off the one-line session-start note; `reviewEveryChange: true` turns every "no reviewer" cell into "one reviewer by reading". A malformed file or an unknown value falls back to the defaults, and `show` lists what it ignored. Manage it with `/ac tier list`, `show [path]`, `set <name-or-path> <push|risk|gates>`, `unset <name-or-path>`; `floor <base>..<head>` prints the least risk a diff allows and why (a range with no changed files prints `floor: unknown`, the range and the folder it looked in, never a risk: point `--repo` at the tree that holds the change); `floor <base>...<head>` (three dots) diffs from the merge base of the two, the usual "what did this branch change" question, while two dots compare the two tips directly. `set` with a missing argument prints its usage and exits non-zero; a config path that is a folder is reported as "not a file" and the defaults apply.

The floor is high at 8+ files, 300+ changed lines, or a path of one of three kinds: CI, build, deploy or hook (a `.github/workflows`, `.husky`, `.githooks` or `hooks/` folder, a Dockerfile, a compose file, `Jenkinsfile`, a `deploy`/`release` script); data or schema (a `migrations/` folder, `.sql`, `.prisma` or `.rules` files, a `schema` file); sign-in or payments (an `auth`, `login`, `oauth`, `payments`, `billing`, `stripe` or `checkout` folder or file-name word). A path counts by folder name or by whole file-name word, never by a bare substring (`tokenizer.ts`, `SessionList.tsx` and `ReleaseBanner.tsx` do not count), and never inside a UI source tree (`components/`, `pages/`, `views/`, `ui/`, ...); docs, tests and style files never count. React `hooks/` folders under `src/` or `app/` are not hook files. Such a path floors by size only (2+ source files, 40+ changed source lines or a new source file is mid; else low).

The lead gets a one-line session note (`hooks/project-tier.mjs`) at session start and again after a resume, a clear or a compaction, because each of those starts the session over; there is none outside a git repo. When the session folder is not inside a repo, the spawn's project is read from the absolute repo paths in its brief (exactly one repo wins; a path with a space in it is not read; only the first 200,000 characters of a brief are scanned), the floor command in its clause then carries `--repo <path>` (the first-named linked worktree of that repo when the brief names one, else the main checkout), and with none or several the clause says the project was not resolved and the default tier applies; spawn rows record the source in `project_source`. Every writer and reviewer brief gets its clause from the spawn guard (`hooks/lib/tier-clause.mjs`), once. Who gets which clause: a writer whose spawn really carries the review protocol gets the full clause (cells, floors and the floor command); any other writer gets a short one that says it spawns no reviewer (about 300 characters, 450 for a leg of a larger job with `REVIEW: lead`); a reviewer brief always ends with exactly one reviewer clause, and an earlier writer clause the brief embeds is removed or, when it cannot be removed exactly, declared replaced; spawns that neither write code nor review it (ROLE `docs`, `lookup`, `operate`, `other`; TYPE `research`, `survey`, `explore`, `lookup`, `verify`, `operate`) get none.

## Two-leg routes: Opus plans, Sonnet writes

Since 0.31.54 a task type whose route lands on Opus is two legs (config `legs` in
[`config/model-tiers.json`](config/model-tiers.json), shown by `/ac recommend` as
a `plan leg:` and a `write leg:` line): the **plan leg** is the type's own route
(Opus), spawned with `ROLE: other`, read-only, and writes `<task>-plan.md` (the
root cause, the plan or the design); the **write leg** is `ac-sonnet-high`
(`ROLE: writer`, or `fixer` for a fix), works from that file, self-reviews and lands.
Types: `debug-root-cause`, `large-refactor`, `novel-design`, `critical-change`,
`long-autonomous-run`. A plan-leg spawn is never rewritten by `opus_writer_policy`
and is not expected to self-review. Shipped default, with its reason: operator
data of 2026-11-13 (Opus workers, one plan) showed 37% of Opus worker cost was
execution calls, so Opus is kept for the reasoning that needs it. The text is
data in the config, so another setup can move a leg.

## Self-review (every writer)

Every writer gets its work reviewed by its own reviewer, spawned from inside
the writer, instead of handing an unreviewed diff back to the lead to review
(the lean worker shape, 2026-10-06: one writer per task, one separate reviewer
at the writer's tier, the writer lands). Which types do this is data:
`selfReview` in [`config/model-tiers.json`](config/model-tiers.json), next to
the task types (today `bounded-feature`, `integration`, `debug-root-cause`,
`large-refactor`, `novel-design`, `critical-change` and `long-autonomous-run`;
`mechanical-edit` and `subagent-worker` are the edit workers a writer spawns
and sit under their parent's review; one fix round; opt-out line
`REVIEW: lead`).

**Where the protocol lives.** It is generated from that config into the body
of every ladder rung that is currently the default for a listed type as a writer (today
`ac-sonnet-high` only: since 0.31.54 the Opus rungs are read-only plan legs and carry no protocol), between `self-review protocol BEGIN/END` markers, by
`scripts/routing-table.mjs --sync-agent-descriptions`. `--check-agent-descriptions`
fails on drift, so when the table moves a type to another rung the block
has to move with it, and a hand edit is caught. A listed type spawned on any
other ladder rung (a routing profile or a local table override can put it
there) gets the same text, sized to that rung, appended to its brief by the
spawn guard. That append is the `self_review_parity` option (default on) and it acts only on rungs without the protocol built in, that is below `ac-sonnet-high` (`ac-haiku`, `ac-sonnet-low`, `ac-sonnet-medium`, and any other rung whose agent file has no protocol block). Off: nothing is appended, the spawn row records `self_review_expected: false`, and the lead's review clause applies to that writer. On `ac-sonnet-high` and up it changes nothing: the protocol is already in the agent file, and the reviewer-rung note (effort floor and cap) stays. The block is short (about 1,500 characters) and points at the long form in [docs/SELF-REVIEW.md](docs/SELF-REVIEW.md) for the batch rule, the risk cells, the API review route and the reviewer brief. It tells the writer to:

0. run unit tests as it goes and e2e once per batch and tree, keeping the raw
   test output;
1. remove or flag anything the brief did not ask for, and commit;
2. state `RISK: low|mid|high` with the reason (never below its tier clause's
   floor) and apply that cell; a cell with no reviewer skips to step 6;
3. spawn ONE foreground reviewer on its own rung (or the rung the recommender
   names) with `TYPE: code-review` and `WRITER: <model>/<effort>`, unless the
   API route decides `api`; the brief carries the lead's brief, the branch, sha
   and diff range, the raw test output, the adversarial read-only instruction and
   the review file path, and narrows nothing;
4. do the configured fix rounds on blocker and should-fix findings, list the
   findings it disputes, and spawn no second full reviewer (a standing rule's
   narrow re-check of blocking findings excepted);
5. land its own work (merge, and verify the deploy where the repo deploys on
   merge), except when the reviewer gave no `VERDICT:` line ("review
   incomplete"), a blocker is disputed or unfixed, or a gate is pending: then it
   returns unmerged;
6. return the report, `RISK:`, `REVIEW:`, the verdict line and review path,
   the shas and the disputed findings.

A brief carrying `REVIEW: lead` on a line of its own opts that spawn out: the
lead reviews it as before. A built-in type (its effort is not pinned) or a
project agent (`.claude/agents/`) does not get the text; give a project agent
the same wording by hand, and the `Agent` tool in its `tools:`, if it should
self-review.

**What the guard adds.** A review spawned by a subagent with no `WRITER:` line
is sized to the caller (see `fit_guard`); a self-reviewing writer that names a
`WRITER:` below itself gets a note; a critical-change writer's review is
floored by F1. Reviewers never spawn reviewers (`review_recursion_guard`, one
level up). `spawns.jsonl` rows record `tool_use_id`, `parent_agent_id`,
`caller_tool_use_id`, `self_review` (a review by a writer of a listed type),
`review_by_subagent`, `self_review_expected`, `self_review_injected` and
`inferred_writer` ([docs/TELEMETRY.md](docs/TELEMETRY.md)).

**What the guard cannot see.** The writer writes its reviewer's brief and
relays the verdict. A review spawned with no `TYPE:` line, a second review, a
background review, or no review at all pass without a note. The protocol
tells the writer not to do these things; nothing enforces it.

**Where the lead still acts.** The writer lands its own work (merge, plus the
deploy check); the lead settles the findings the writer disputes and
spot-checks the review. The protocol moves the first review pass and the
landing off the lead; it does not move the decision to ship, and repo release
gates (user sign-off, production deploy approvals) stay as the repo defines
them. What to check:

- the review file exists, and its first line is the verdict the writer
  relayed;
- the reviewer's actual brief is the first user record of its transcript,
  `<session>/subagents/agent-<reviewer id>.jsonl`: it should carry the lead's
  brief and the diff range, with nothing narrowing the review;
- the reviewer's `spawns.jsonl` row has `caller_tool_use_id` equal to the
  writer row's `tool_use_id`, and a `fit` of `fit` against its writer.

## API credits (reviews on the plan's Claude Platform credits)

A plan that includes monthly Claude Platform API credits can run some writer reviews on them instead of on the subscription. The credits cover the Claude API, Managed Agents, the Agent SDK and the Playground, and do **not** cover Claude Code ([Anthropic's page on API credits for subscribers](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers)). So the reviewer is never `claude -p`: `scripts/api-review.mjs` calls the Messages API directly with Node's built-in `fetch` (no dependencies) and a small read-only tool loop. Unused credits expire at the end of each billing cycle. Nothing here changes behaviour until a key is configured: with no key, `api-credits.mjs decide review` prints `plan` and the self-review protocol spawns the reviewer subagent exactly as before.

**How it works.** Before spawning its reviewer, a writer runs `node "<plugin>/scripts/api-credits.mjs" decide review`. On `api` it runs `scripts/api-review.mjs run`: the runner computes `git diff <range>` itself, sends it with the same verbatim reviewer brief, and lets the model call `read_file`, `grep` and `glob` (confined to the repository under review; no shell, no writes) for up to 30 turns, with a dollar cap (the hard backstop `api_review_hard_usd`, default $2.00, with a soft note at `api_review_soft_usd`, default $1.00; `--max-usd` overrides the hard backstop for one review; on the `fetch` engine the turn after 80% of it is a final no-tools verdict turn) and a moving prompt-cache breakpoint to keep loop turns cheap. It prints the reviewer's output with the `VERDICT:` line first and one path-label line last, `(review path: API credits, <model>, N turns, $x)`; no verdict line still means no land. On `plan` the writer spawns the subagent as usual. On both engines the reviewer has no shell, so it **cannot run the tests** and only reads; its prompt says so and asks it to name the targeted tests it would have run. The writer runs the checks and hands over the raw output. Cost is metered from each response's `usage` times the list prices in `config/model-pricing.json`.

**Two engines (`api_review_runner`: `sdk` or `fetch`).** The `fetch` engine is the one described above: the Messages API, read-only tools confined to the repository, no shell. The `sdk` engine (`scripts/lib/api-sdk-run.mjs`) runs the Claude Agent SDK on the same key, so the reviewer loads the project's rules and hooks and this plugin, with **Read, Grep, Glob, WebSearch and WebFetch**. It has **no Bash and no PowerShell**: a review is a read of the code (operator rule 2026-11-08, refined 2026-11-09), so it cannot build or run tests, and it says which targeted tests it would have run. (Before 0.31.49 it had both shells and ran the tests affected by the diff. The instruction to a plan-subagent reviewer may allow the tests that cover the changed code, when they need no compile or build step; the tool allowance of this engine cannot scope a test command safely, so it stays read-only.) Edit, Write, Agent/Task, notebooks, MCP servers and skills stay off: the runner writes the review file itself. (The binary's own built-in plugins, marked `<name>@builtin` in the init message and without a version, are in every session and cannot be switched off; they are not counted, so a pin bump that adds some does not abort a review.) It is installed on demand at the pinned `api_sdk_version` (default 0.3.336, also used by the API workers) into `<state dir>/sdk/<version>/`, never into the plugin (about 370 MB with the bundled native binary); if the install or import fails, the review runs on `fetch` instead, with a note on stderr. The run is trimmed but is a reviewer of this project: `settingSources: ['project']` (the project's CLAUDE.md, `.claude/settings.json` and project hooks load; user settings never do), ONE plugin, this plugin, from the path of the running copy (`plugins: [{ type: 'local', path }]`, so the reviewer has the same version as the lead that started it), `skills: []`, `mcpServers: {}` with `strictMcpConfig` (a project `.mcp.json` and a project's `enabledPlugins` are not honoured), a short custom system prompt (it says the project rules are loaded and the reviewer does no knowledge check), the tools above and no others, `permissionMode: dontAsk` requested (the 0.3.316 binary reports `default` while `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` is set, so what keeps the run non-interactive and confined to the toolset is the explicit allow and deny lists, not the mode), `cwd` the repository, a private `CLAUDE_CONFIG_DIR`. The child gets a minimal copy of the system variables plus `ANTHROPIC_API_KEY` and `ANTHROPIC_CUSTOM_HEADERS` (the workspace header); every other Anthropic, Claude or cloud credential variable, `CLAUDE_CODE_OAUTH_TOKEN` included, is dropped, and the run is aborted if the init message's `apiKeySource` is not `ANTHROPIC_API_KEY` (a run on the subscription login would not be billed to the credits) or if the init shows a plugin other than this one (the binary's built-in plugins excepted), or any MCP server. Both engines pass the `autoCompactWindow` setting from the `api_auto_compact_window` option (default 250000 tokens, at least 100000, 0 leaves the binary default), so a version bump does not move the compaction point. Our tool allow and deny lists are command-line rules, so a project's `permissions.allow` (Edit, Write, `Bash(rm:*)`) cannot widen them; the child env also carries `AC_REVIEWER_SESSION=1` (see Reviewer sessions below). Same guarantees as `fetch`: each assistant message is booked in the ledger once, as it completes (messages are deduplicated by id; the final figure is the largest of the per-call sum, `modelUsage` priced from the table and the result's `total_cost_usd`); a VERDICT line is required; the lead's brief and the diff are inlined. The label line says which engine ran: `(review path: API credits, sdk|fetch, <model>, N turns, $x)`. Choose with `--runner sdk|fetch` or the option; with neither, the default is `sdk`. **Limits are soft (both engines).** There is no wall-clock deadline: at **8 minutes** the review appends one row to `state/long-runs.jsonl` (the long-run schema; `agentType` `api-review`, listed by `scripts/long-runs.mjs`), keeps a note and continues. Only a **hung** review is stopped, one with no new message or tool result for **10 minutes** (it exits 4, and the SDK abort is honoured even when the SDK ignores it). Spend: a note at `api_review_soft_usd` (default **$1.00**; stderr, the review-path label, the ledger entry's `notes` and a `long-runs.jsonl` row that `scripts/long-runs.mjs` lists, so the scout sees it) and one hard backstop, `api_review_hard_usd` (default **$2.00**, `0` disables it; `--max-usd N` overrides it for one review). The defaults come from 29 real reviews (2026-11-03 to 11-07, all on the `sdk` engine): median $0.52, p90 $0.96, max $1.00. The first defaults, $0.20 and $0.50, came from probe-sized runs and cut 7 of those 29 reviews off at the backstop, so their spend bought nothing and the writer redid the review on the plan. The note must stay below the backstop: a soft value at or above an active hard stop is clamped to half of it and the run says so once on stderr. Both engines read both limits. The backstop ends a runaway loop (on `fetch` the turn after 80% of it is the last, a no-tools turn that writes the review; on `sdk` the run is aborted, exit 4, unless the reply already ends the turn). The routed `--effort` reaches the request on both engines: `output_config.effort` on `fetch`, the SDK's `effort` option (the binary's `--effort`) on `sdk`, unless the model's tier says it has no effort support. **Caveat:** the `sdk` reviewer is not confined to the repository: Read, Grep and Glob have the operator's file access (Read of `~/.claude`, `~/.ssh`, `~/.aws` and `~/.config` is denied, and the file-edit tools are off), which stops the obvious, not a determined model. WebFetch and WebSearch are allowed for checking a library or API; the run's environment holds no credential other than the review key, but treat the diff as trusted input. Because the foreground Bash call of the writer that starts the runner is cut at 10 minutes, the runner is started in the background. Use it on diffs you trust.

**Fetch engine: project rules inlined, no hooks.** The `fetch` engine has no Claude Code session, so it reads the project's `CLAUDE.md` and `.claude/CLAUDE.md` (the cwd and the repository root) itself and puts them in the system prompt under a **20,000-character cap** (of file content) (about 8K tokens at roughly 2.4 characters per token; a CLAUDE.md is meant to stay under about 200 lines, so a normal one fits whole). The cap bounds what one review pays for them: about two cents on Sonnet on a cold cache for the first turn, a fraction of a cent per later turn, against the $1.00 soft limit. A file that does not fit is cut with a note saying how much was left out. The engine runs no hooks, so its guard coverage is the tool allow-list only (read-only `read_file`, `grep`, `glob`, confined to the repository; no shell).

**Reviewer sessions (`sdk` engine).** The SDK child loads this plugin's hooks, which were written for a lead, so the child is marked `AC_REVIEWER_SESSION=1` and each hook is classified. Safety guards stay ON: the resource gate (bash-tail), and poll-guard's kill-by-name, plugin-uninstall, env-dump, push-delete and python-stdin guards, plus the neutral efficiency and record hooks (bash-exit, read-dedupe, window-check, scope-tripwire, subagent-context, compact-floor). Lead and orchestration behaviour is OFF: a hook in `REVIEWER_OFF_HOOKS` (`hooks/lib/context.mjs`: delegation-guard and the delegate reminder, standing-rules with lead-brevity, delegate-first and every built-in standing rule, the knowledge check, the lead effort check, the PR wait hint, keep-warm, the spawn, resume and worker hooks, the lead usage nags) exits 0 silently at load, and poll-guard keeps its denials but skips its poll doctrine and worker-wait advisory. A reviewer does no knowledge check. Without the variable nothing changes. Plugin options are not inherited by the reviewer, so its guards run at their defaults.

| Hook (events) | In a reviewer session | Why |
|---|---|---|
| bash-tail (Bash) | ON | holds the resource gate (heavy suites go through the queue) |
| poll-guard (Bash, PowerShell, wakeups) | PARTIAL | kill-by-name, plugin-uninstall, env-dump, push-delete and python-stdin denials stay on; the poll doctrine hint and the worker one-wait advisory are off |
| bash-exit, read-dedupe, window-check, scope-tripwire, subagent-context, prompt-cache-bridge | ON | neutral record and efficiency hooks; none speaks to a lead |
| delegation-guard, standing-rules (every built-in rule: lead-brevity, delegate-first, delegate-reminder, pr-wait-hint, lead-effort-check, poll-guard-doctrine, resume-doctrine and the rest), advisory-b (live sessions, overdue worker, shared resources, keep-warm) | OFF | lead and orchestration behaviour; the delegation guard would deny a reviewer's fourth execution call |
| session-delta, struggle-detector, settings-journal, self-update, scout-surface, ladder-check, git-brief, telemetry-send | OFF | lead briefings, usage nags and operator bookkeeping |
| spawn-guard, spawn-log, resume-guard, coordinator-gate, subagent-brevity, review-verdict, runaway-check, runaway-notice, cloud-routine-pin, routine-placement, routine-pin-check | OFF | spawn, worker, routine and publish hooks; their tools are not in a reviewer's toolset |

**User guards (option `api_review_user_guards`, default on).** User settings are never a setting source of the reviewer and its config directory is private, so the operator's user-level hooks do not load. The guards among them are brought back without loading anything else: the `hooks.PreToolUse` entries of type `command` in the user `settings.json` (config dir resolved as Claude Code does: `CLAUDE_CONFIG_DIR`, else `~/.claude`) are wrapped as Agent SDK programmatic hook callbacks (`scripts/lib/api-sdk-guards.mjs`, the SDK `hooks` option), one matcher per hook with its own matcher string and `timeout` (Claude Code's 600-second default when it has none). Each callback runs the command with the hook input JSON on stdin and the reviewer child env plus `AC_REVIEWER_SESSION=1` and `CLAUDE_PROJECT_DIR` (the review key is removed from it), and maps the result as Claude Code does: exit 2 (stderr is the reason) or a JSON `permissionDecision: deny` (the legacy `decision: block` too) denies the tool call; anything else allows, a hook that errors or times out does not block (unless the hook sets `onFailure: "block"`). An allow is never passed on as an allow and `updatedInput` and context are dropped: they are guards only. Skipped and counted: other events (PostToolUse, SessionStart, UserPromptSubmit and the rest are lead-oriented), non-command and `async` hooks, hooks that point into this plugin (already loaded), a hook with an `if` other than a Bash or PowerShell command rule or a bare tool name, and everything when the user settings set `disableAllHooks`. The run result carries only counts and hook basenames (`userGuards`); commands and settings contents are never printed. No user plugin, MCP server, skill or setting is loaded, and the init check is unchanged. Set the option to false to run the reviewer without them. What stands in for the rest of the user layer (write-target and memory-routing guards of other event types, secret protection that is not a PreToolUse command): the explicit allow and deny lists above, a child environment holding only system variables and the review key, and this plugin's own safety guards in the table. A project's own `.claude/settings.json` hooks and `env` do run in the reviewer, with the review key in their environment, so review only repositories and diffs you trust; the API host is pinned to `https://api.anthropic.com` through the flag settings, which beat a project `env` block, so the key cannot be sent elsewhere that way. The two built-in `cc-plugin-*` plugins are the only ones besides this plugin the init check accepts, and only from the binary (`@builtin`); this plugin must come from the path given (`@inline`).

**Measured on 2026-11-01** (live, same small review prompt on both engines, key from the user registry; the project-aware `sdk` run): SDK on Haiku 5.5 $0.0046 (22.9K cache-write, 20.4K cache-read tokens), `fetch` on Haiku 5.5 $0.0049 (24.7K, 33.7K), SDK on Sonnet 5.5 with a cold cache $0.0625 (21.2K, 20.4K) and the same run warm $0.0134 (0.8K cache-write, 40.8K cache-read). Loading the project settings and this plugin adds about 820 tokens. The cold Sonnet cost is mostly the roughly 10.9K tokens of tool definitions the binary sends (System tools 10,895 tokens in the init context). The earlier $0.0105 figure for the trimmed overhead (before project settings and the plugin were loaded) does not reproduce on a real diff and is withdrawn: budget about 6 cents for a cold Sonnet review start and about 1 cent when the cache is warm, plus the review itself. The untrimmed SDK defaults cost far more (about 102K cache-creation tokens, $0.10, for a 4-token reply), which is why the trimming matters. The SDK's `total_cost_usd` is an estimate; the ledger records the larger of it and the table price.

**What gates: credit mode (default, 0.31.79).** The plugin uses the credit that is available in the API account: with `api_credits_budget_mode` = `credit` (the default, also when the option is unset), an account that has a balance anchor (`credits anchor <usd>` for the primary, `credits anchor <usd> --target <name>` for each `api_targets` entry) runs API work while its remaining credit (the anchor minus billed spend since the anchor date, booked spend filling the billing lag) minus `api_credits_reserve_usd` (default 5) is above one average item. The plugin's own budgets, the pace caps below and a plain `api_credits_workspace_limits` entry (for this account) do not stop it; a limit written with `!` (`workers=60!`, a mirror of a real Console limit) is still enforced, and a real Anthropic workspace spend-limit rejection (0.31.82) trips only that category's workspace on the primary target (the other categories keep routing) and falls back to the plan, while any other hard failure (org credit or cap, a bad key) trips the whole target. An account with no anchor keeps the fixed budget and pacing below. Set `api_credits_budget_mode` to `fixed` to let the plugin's own budgets gate every account (the 0.31.78 behaviour; anchors then only inform). `status` and the alert line say the budget is the plugin's own figure, not credit, and show both accounts.

**Pacing (fixed mode, and any account without an anchor).** The budget (`api_credits_budget_usd`, default 200) is split into shares: review 0.5, workers 0.3, overflow 0.1, rater 0.05, reserve 0.05 (`api_credits_shares`; the default sums to 1.0. API credits expire monthly and do not roll over, so unspent credit is lost: the review category gets the largest share, and the previous 0.4 review share made the pace gate block API reviews mid-cycle; workers is a real spender, overflow and rater are reserved and barely used; `status` prints a warning when your shares do not sum to 1.0). A category may have spent at most its share x budget x the elapsed fraction of the cycle, plus one average item. Early in the month everything is throttled so the credits last; the reserve is held back until the last 3 days of the cycle, then released. Reviews also have a 50% target (`api_credits_review_ratio`): api and plan alternate by a persisted counter, and the pace cap or the remaining balance can only turn `api` into `plan`. An agentic review costs about $1-3, so the review share (`shares.review` x the budget, $100 a month at the defaults) pays for fewer than half of about 180 reviews a month: pacing wins over the 50% target, and the rest stay on the plan. Overflow (near the weekly plan cap) and a cheap bulk rater are categories of the same budget, reserved for later; nothing runs them yet.

**Fail closed.** No key, an unreadable ledger or any error answers `plan`. A billing, auth or configuration failure (credit balance too low, 401, 402, 403, a usage-policy error, a key that is not a Console API key, or the workspace-id error below) makes the runner print `API review unavailable: <reason>` and exit 3; any other failure prints `API review failed: <reason>` and exits 4 (429 and 5xx are retried twice with backoff first); the writer then spawns the reviewer subagent at once. Two billing-style failures in a row make `decide` answer `plan` for the rest of the cycle. A spend-limit error (HTTP 400 naming a spend or usage limit) is a hard wall and trips at once, so nothing retries against it daily. Since 0.31.82, when the error text names the workspace it trips only that category's workspace (`status` shows `WORKSPACE TRIPPED`); a limit wording that does not (an org-level usage or monthly limit) trips the whole target. A successful run of the same category clears a workspace trip; a run that began before the trip, or a failed run, does not. `probe` runs as `review`, so it re-opens the review workspace (and clears the lane breaker) only; `node scripts/api-credits.mjs clear <review|overflow|rater|workers>` re-opens that category's workspace by hand (the way back for `workers`), and `clear all` re-opens every tripped workspace and the lane breaker.

**Turn cap and large diffs (0.36.1).** The `sdk` reviewer's turn cap scales with the diff: `api_review_turns_floor` (30) plus `api_review_turns_per_100_lines` (3) per 100 changed lines plus `api_review_turns_per_file` (1) per changed file, never above `api_review_turns_ceiling` (90). A 300-line, 6-file diff gets 45 turns. The defaults were set from the 0.36.0 diffs, where the old fixed cap of 30 ended two reviews (opus and sonnet, 2026-12-08) with no verdict; the 0.36.0 release diff (24 files, about 2,900 changed lines) sits at the ceiling. `--max-turns N` overrides the formula for one run. A diff over `api_review_decline_lines` (6000) or `api_review_decline_files` (60) is declined before any API call: exit 4, reason `too_large`, nothing spent, and the output names the fallback (a subagent reviewer with the same brief and range); `0` turns a threshold off. If the cap is still hit, any findings the reviewer had written print under a `PARTIAL` heading, then exit 4 with reason `max_turns`; they are not a verdict, so the lead still runs the subagent reviewer. Exit-4 rows in `review-verdicts.jsonl` carry `reason` (a code: `max_turns`, `too_large`, `range_head`, `brief_file`, `diff_unreadable`, `no_verdict`, `hung`, `spend_cap`, `unavailable`, `other`), `detail` (the full text), `repo`, `cwd`, and, once the diff is read, `diffLines`, `diffFiles`, `turnCap` and `turnsUsed`.

**Set up.**

1. In the Claude Console, create an API key (a `sk-ant-usr...` or `sk-ant-api...` key; admin keys and OAuth tokens are refused). Putting reviews in their own workspace with a monthly spend limit is a good guard.
2. Turn auto-reload OFF in the Console billing settings, so a spent balance never charges a card. The runner also stops a run at `--max-usd`, and the governor stops handing out `api` once the budget is spent.
3. Store the key as a user environment variable `AC_API_KEY` (the default source), or in Bitwarden Secrets Manager: set `api_credits_key_source` to `bws:<secret-name>` (a secret name or id) and put `BWS_ACCESS_TOKEN` in the environment; the runner calls `bws secret list -o json`. For another variable name use `env:<NAME>`.
4. A key that is not scoped to a workspace gets HTTP 400 "must include the anthropic-workspace-id header". Set the environment variable `AC_API_WORKSPACE_ID` (the workspace id; not a secret) and the runner sends that header.
5. Run `node scripts/api-credits.mjs probe` once: one tiny Haiku Messages call through the same code path that reports the status, tokens and dollar cost, books it, and clears a tripped review workspace or lane breaker (other categories: `clear <category>`). Compare the cost with the Console credit balance.
6. `node scripts/api-credits.mjs status` prints the cycle, spend by category, the pace allowance, what is left and the review limits in force (the soft limit and the hard stop, each with where it came from: the option, the default, or off), then the billed-spend section (see "Billed spend: what decide and status rest on" below); `summary` prints one line for a brief, `API credits: reviews $X of <review share x budget>, cycle day N`.

**Fallbacks and the real-review count.** Every review the runner books has an id (`rv-xxxxxxxx`, in its ledger entry); a failed, stopped or unavailable run prints it at the end of its message as `(review id: rv-...)`. When the writer then redoes the review on the plan, it runs `node "<plugin>/scripts/api-credits.mjs" record-fallback <review id> --reason "<why>"`, which marks that entry (`fallback: { t, reason }`); the self-review protocol tells writers to. `api-credits.mjs reviews [--since <date>] [--until <date>]` counts real reviews only (probe and measure rows are left out) and prints the count, the spend, the median cost, and how many were stopped or fell back to the plan, with the spend on them; `api-credits.mjs status` shows the same line for the cycle. A report that counts reviews from the ledger should use the same rule (`reviewStats` in `scripts/lib/api-credits.mjs`).

**Recording spend by hand (`record`).** `node "<plugin>/scripts/api-credits.mjs" record <review|overflow|rater|workers> <usd> <meta> --api-key-source ANTHROPIC_API_KEY` books spend; the library call is `record(category, usd, meta, { apiKeySource: 'ANTHROPIC_API_KEY', ... })`. Every category is API-billed, so every record must carry that proof, and a caller passes it only for a run that billed the API key (a subscription-billed run must never be booked here). Without it the record is refused: exit 2, one line naming the flag, nothing written to the ledger, and the attempt (time, category, usd, meta, reason) is appended to `api-credits-rejects.jsonl` beside the ledger (capped: past 64 KiB it is cut back to its newest lines within 32 KiB). The plugin's own runners pass the proof themselves. `status` shows `REJECTED records this cycle: N` when the log has entries in the cycle, and flags (`GAP: category ...`) a category with booked spend this cycle and no billed cost on its workspace in the Console cost data (a category with no mapped workspace is held to the default workspace). Old ledger entries are never rewritten.

Options: `api_review_soft_usd` (1.00), `api_review_hard_usd` (2.00), `api_credits_key_source` (default `env:AC_API_KEY`), `api_credits_budget_usd` (200, the monthly plan credit; see below for where the default comes from), `api_credits_cycle_day` (1-28, UTC, default 1), `api_credits_shares`, `api_credits_review_ratio` (0.5), `api_review_route` (`off`; `writers` routes reviews spawned by subagents, `all` also the lead's: the spawn guard asks the governor and runs a routed review on the API credits through an `ac-haiku` call of `api-review.mjs`; a brief line `API: plan` keeps one on the plan (the deliberate opt-out; a writer whose own `decide review` printed `plan` adds it so the counter moves once), `API: no` keeps the review on the plan: the first time it is honoured (route_reason `caller-no-first`, counted like any review), and after a recorded API failure for that brief or diff range in the last hour it is the retry marker (`caller-no`), `API: opus` allows an Opus review; the routed decision uses the booked ledger only, as every `decide` without an Admin API snapshot does; a brief that already failed on the API in the last 30 minutes is not routed again; `api-credits.mjs status` prints the API share of all reviews), `api_review_high` (`plan`; `api` lets a RISK high review be routed too), `api_credits_item_estimate_usd` (2, the pace slack until the cycle has a recorded review), `api_credits_workspace_limits` (empty), `api_credits_category_workspaces` (`review=<api_spend_reviewers_workspace>,workers=workers`).

**The key.** It is read only from the configured source and lives in one request-headers object (`x-api-key`); it is never printed, logged, written to a file, put in a URL, a request body or on a command line, and never set globally. Every string the runner returns is scrubbed of it. The endpoint is fixed to `https://api.anthropic.com/v1/messages`; `ANTHROPIC_BASE_URL` is read by Claude Code itself (nothing in this plugin reads it) and the runner ignores it, so the key never goes to a gateway.

**The ledger.** `state/api-credits.json` is the record of what runs booked for themselves (each run's own `total_cost_usd` or priced usage), not of what was billed: in an invented example it reads $90.00 where Anthropic billed $40.00, because $50.00 of "overflow" runs were booked but never reached the API. With an organization and an Admin API key, `decide` and `status` rest on the billed figures instead (next section); without one this ledger is all there is and they say so. Every run is one entry: timestamp, category, project (the repository folder name), model, input, output and cache tokens, turns, and the dollar cost at list price. The governor itself reads nothing from `/v1/organizations/*`; the optional spend watch below checks the ledger against the Admin API cost report when an organization key exists. API-key runs write no Claude Code transcripts, so they never count as plan units in the usage analysis.

## Billed spend: what decide and status rest on (0.31.55)

The ledger holds only booked figures, and booked spend can be wrong. So `api-credits.mjs status` and `decide` look at what Anthropic billed, through the Admin API, and use the booked figure only where billing has not caught up. This needs the same organization Admin API key as the spend watch (`api_admin_key_source`). Every request is a GET; the key goes only into the `x-api-key` header and is never printed, logged, put in a URL or written to the cache. What is fetched: `/v1/organizations/cost_report` (daily buckets by workspace and model, dollars), `/v1/organizations/usage_report/messages` (daily by key, workspace and model; hourly by workspace), and the workspace and API key lists for names. The result is cached in `state/api-billing-cache.json` for 15 minutes (`decide` and `status` share it), so a writer's `decide` costs a handful of requests at most once per quarter hour and none otherwise. `decide` and `status` wait at most 10 seconds for the snapshot (then they use booked spend only), and a failed fetch is not retried for 5 minutes.

**Without an admin key or without network** nothing fails: both commands fall back to the booked figures and label them "booked only, not verified against billing" (in the `decide` reason line and in `status`).

**`decide`.** With billing data, the figures are *billed* spend through the last complete UTC day plus *booked* spend only for the window after it (the cost report holds completed UTC days only, so today's spend lags). The total (balance check) is the billed cost of every workspace in the credit cycle plus the booked window; a category's spend (pace check) is the billed cost of its workspace in the cycle plus its own booked window. It never decides on booked spend alone while billed data is available: booked spend before the cut-off, including runs that never reached the API, is ignored. The reason line says `(billed)`.

**Per-workspace limits.** Spend limits are set in the Console and cannot be read back through the API, so `api_credits_workspace_limits` is a map you keep in step by hand: `name=usd` pairs (workspace name or `wrkspc_` id), monthly, for the calendar month (Anthropic's spend caps reset on the first of each month). Shipped default: empty, so no limit is enforced until you set one. Add `!` after the amount (`workers=60!`) to mark a limit as a mirror of a real Console limit: in credit mode (the default) a plain limit is advisory, and does not stop work while credit remains, only for an account that has a balance anchor (an account with no anchor enforces it as in fixed mode), and a `!` limit is always enforced; in fixed mode every limit is enforced. `decide` refuses a category (answers `plan`, reason `workspace limit: ...`) whose workspace has billed plus unreported booked spend at or over its limit this calendar month; `status` shows billed against limit for each. Which workspace a category belongs to comes from `api_credits_category_workspaces` (`category=workspace` pairs; shipped default `review=<api_spend_reviewers_workspace>` (`reviewers`) and `workers=workers`); a category with no workspace is not limited and its billed spend cannot be attributed, so only its own booked window counts toward its pace. Categories sharing a workspace each see the workspace's whole spend. With no billing data the limit is checked against the booked spend of the workspace's categories this month, labelled booked only.

**`status`** adds, after the ledger lines:

- billed spend for the calendar month and, when the cycle starts on another day, for the credit cycle: by workspace, by model, and by key name (the usage report has no dollars, so keys show tokens and an estimate at list price), with the booked figure for the same days beside each;
- `credits left (estimate) = monthly plan credit - billed this cycle`, and the same minus booked spend since the last complete day. This is an estimate: cost is before credits and lags; no endpoint exposes the balance or which balance paid, so the Console Billing page ("Promotional credits") has the real figure;
- workspace limits against billed spend;
- gap flags: `GAP: ... booked ... but billed ...` when booked spend exceeds billed by more than max($1, 10%) (all categories together, and per workspace), and `GAP: N booked entries ... with no usage on their workspace in that hour` for booked entries (last 7 days) whose hour, or the hour before, has no usage on the workspace their category maps to.

**Defaults and where they come from.** `api_credits_budget_usd` = 200 is the monthly API credit of the Ultra plan per Anthropic's "API credits for Max, Ultra, and Team plans" page (platform.claude.com/docs/en/about-claude/api-credits-for-subscribers, read 2026-11-15: Max $100, Ultra $200, Team $20 or $100 per seat, pooled to at most $500); set it to your plan's amount. `api_credits_cycle_day` = 1 is an assumption (the credit cycle is your plan's billing cycle, which the page does not give; the Console Billing page shows the expiry date of the credits); set it to the renewal day (1-28). Those two options are the "monthly credit" and "cycle start day" of the estimate.

Not covered by the API credits: Claude Code and extra usage in the Claude apps (same page), so a `claude -p` run never appears here.

### Credits: used and remaining

`node scripts/api-credits.mjs credits` (add `--json` for the same data as JSON) prints, read-only:

- **Used this cycle**: billed spend from the Admin API cost report (by workspace and model, list price), the booked spend that is not billed yet (ledger entries after the last complete billed day), and the two combined. "Data runs to" is the end of the last complete UTC day; cost data lags up to a day.
- **Remaining**: your Console balance (the anchor) minus billed spend since the anchor's day, and the same figure after the booked-not-yet-billed spend.
- **Caps**: the monthly budget, each category's spend against today's pace cap (the cap `decide` applies) and the workspace limits.

The prepaid balance is shown in the Console only: no API reports it, so `remaining` needs an anchor. Read the balance in the Console, then run `node scripts/api-credits.mjs credits anchor <usd> [--date <ISO date or time>] [--target <name>]` (`--target` anchors a named `api_targets` account, an unknown name exits 2; the date defaults to now; a new anchor replaces the old one; it is stored in the agent-companion state, never in the repo). The anchor's UTC day counts in full, so a mid-day reading errs on the low side. The view warns when the anchor is older than one cycle, when spend since it exceeds it (a top-up probably happened: re-anchor), and when it predates the billing window fetched.

With no admin key, or when the Admin API call fails, `credits` still exits 0 and shows the ledger-only view (booked spend, not verified against billing) with the reason in one line.

## API workers (writers on the plan's API credits)

A lead can run a writer brief on the plan's Claude Platform API credits instead of the subscription: `scripts/api-worker.mjs` runs it on the Agent SDK with the Console API key. The credits cover the Claude API and the Agent SDK but **not** Claude Code, so a hand-rolled `claude -p` worker is billed to the subscription whatever key is in its environment; this runner never calls `claude -p`.

**Run one.** Write the brief to a file (the whole brief text, with the acceptance criteria and the handoff-file path), create the worktree, then start the runner with Bash `run_in_background` and wait for its notification (a foreground call is cut at 10 minutes):

```bash
node "<plugin>/scripts/api-worker.mjs" run --brief-file <brief.md> --cwd <worktree> [--model sonnet] [--max-usd 3] [--max-turns 60] [--result-file <out.json>] [--meta <label>]
```

**Read the result.** stdout is the worker's final report, then one line `API-WORKER {...}` with `status`, `cost_usd`, `turns`, `apiKeySource` and `booked`; `--result-file` holds the same as JSON. Exit 0 = done, 3 = refused before any work (nothing spent), 4 = stopped or failed (spend cap, turn cap, error; the worktree may hold partial work, so read the text and `git log`). The worker commits in the worktree and does not push: the lead reviews, pushes and merges. For a multi-stage job, have each worker write a handoff file (done / left / first next action) and give the next stage's brief the path of that file.

**Guards.** The model defaults to Sonnet; Opus is refused while `opus_writer_policy` is `sonnet`. A run stops at `--max-usd` (option `api_workers_max_usd`, default $3) or `--max-turns`. The key goes into `ANTHROPIC_API_KEY` of the child only; `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_AUTH_TOKEN` are removed, the Claude config dir is a private empty one, and the run is aborted before any tool runs unless the init message reports `apiKeySource` `ANTHROPIC_API_KEY` (a run on anything else would bill the subscription). Shell commands that would print the environment or a secret (`env`, `printenv`, a bare `set`, `Get-ChildItem env:`, echo of a `*KEY*`/`*TOKEN*` variable, `process.env` dumps) are denied by a PreToolUse hook. The key is never printed, logged or written by the runner itself; the PreToolUse guard is a guard rail on top of `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, not a sandbox (it also denies credential files such as `.npmrc`, `.netrc`, `.git-credentials`, reads under `/proc`, and any `git push` or `git reset --hard`, also in the `git -C <dir>` form). Only Sonnet and Haiku models may write; Opus and any other model (a newer family included) are refused unless `opus_writer_policy` is `allow`. A run whose init message never arrives is refused like a wrong auth source, with nothing booked.

**Where the cost shows up.** The run sends `anthropic-workspace-id` (environment variable `AC_API_WORKERS_WORKSPACE_ID`, or the option `api_workers_workspace_id`, or `--workspace-id`), so the Console bills it to that workspace; with no id the runner refuses, because a personal key is not tied to a workspace. Before each run it asks `api-credits.mjs decide workers` and stops if the answer is `plan`; after the run it books `total_cost_usd` under `workers` (`api-credits.mjs record workers`), so `api-credits.mjs status` lists it as booked spend under `workers`. The category's share of the budget is `workers=0.3` in `api_credits_shares`. For the billed-spend attribution the workers category maps to the workspace id the runner sends (`AC_API_WORKERS_WORKSPACE_ID`, `api_workers_workspace_id` or the `--workspace-id` flag, which the runner hands to the `decide` and `record` child as `AC_API_WORKERS_WORKSPACE_ID`; it must be a `wrkspc_` id) unless `api_credits_category_workspaces` sets it; `status` names any category whose workspace does not resolve (its spend is then booked only).

### Plan mode

The plan leg of a two-leg route can run on the API credits too:

```bash
node "<plugin>/scripts/api-worker.mjs" run --mode plan --plan-file <plan.md> --brief-file <brief.md> --cwd <worktree> [--model opus] [--max-usd 3] [--max-turns 60] [--result-file <out.json>]
```

- **Tools:** Read, Grep, Glob, WebFetch, WebSearch and Write. No Bash and no Edit (disallowed, and denied again in the PreToolUse hook).
- **Write goes to the plan file only.** The hook resolves the path (relative and `..` forms too) and compares it with the normalised absolute `--plan-file`; any other path is denied. `--plan-file` is required in plan mode (exit 2 without it) and invalid in write mode (`--mode write` is the default).
- **Opus is allowed** in plan mode whatever `opus_writer_policy` says, and is the default model there (`--model opus`). Write mode keeps Sonnet as its default and its Opus refusal.
- **Same gates as write mode:** the `ANTHROPIC_API_KEY` init check (tools denied until verified), the workspace header, `api-credits.mjs decide workers` before the run and the booking under `workers` after it, also for stopped or failed runs. The credential-path and `/proc` checks on Read, Grep and Glob apply too.
- **Result:** the `API-WORKER` line and the `--result-file` JSON carry `mode` and `planFile` (the absolute plan file path).

### Opt-in path allowances (`--allow-read`, `--allow-write`)

A worker may not touch `~/.claude` (settings, credentials, state), which also blocks `ls`, Glob and Read in a worktree that lives there. Two repeatable flags open one directory each; both are **off by default**, and without them nothing changes.

```bash
node "<plugin>/scripts/api-worker.mjs" run ... --cwd <worktree> --allow-read <dir> [--allow-read <dir2>] --allow-write <worktree>
```

- `--allow-read <dir>`: Read, Grep, Glob and read-only Bash (`ls`, `cat`, `head`, `git log` and similar; no redirects, no `$(...)`) may touch paths under `<dir>`, even inside `~/.claude`. A cwd under `~/.claude` is fine for a read-only run with this flag.
- `--allow-write <dir>`: opens a directory **outside** `~/.claude` for Write and Edit (an ordinary `Write(//<dir>/**)` permission rule; no bypass). With a dir under `~/.claude` the runner exits 2 before any API call: "Claude Code blocks writes under ~/.claude; write output to a folder outside it."
- **Allowances under `~/.claude` are read-only.** Claude Code itself treats paths under `~/.claude` as sensitive and refuses Write, Edit and Bash redirects there (measured 0.31.56, in every permission mode), and this plugin does not route around that: the guard denies any write under `~/.claude` with the same message, the runner stays on the SDK `dontAsk` mode with the PreToolUse guard, and nothing ships a permission bypass. Keep the output folder outside `~/.claude`, or have the worker return the text in its final message.
- **Always denied, even inside an allowed dir:** `.credentials.json`; `settings.json` and `settings.local.json` anywhere under `~/.claude`; any `secrets` directory; `.env*`, `*.pem`, `*.key`; file names containing `token` or `credential` (any case); the admin-key store (`api_admin_key_source`, default `<state root>/secrets/anthropic-admin-key.dpapi`). `--allow-read ~/.claude` therefore still denies all of these. The env-dump and `git push` guards are unchanged.
- **Matching:** paths are normalised first (`~`, `..`, mixed slashes, drive-letter case) and compared on a path boundary (`/a/b` does not cover `/a/bc`). `/`, `~`, the home dir and a drive root are refused with exit 2.
- **Record:** the `API-WORKER` line and `--result-file` carry `allow_read` and `allow_write` (normalised arrays, empty by default).
- Limit: a Grep or Glob over a whole allowed directory cannot be filtered per file by the hook; the SDK deny rules for `settings.json`, `.credentials.json` and `secrets/` under `~/.claude` back it up. This is a guard rail, not a sandbox.

Path guard (both modes): a Read, Grep or Glob search root is expanded first (`~`, `$HOME`, `${HOME}`, `%USERPROFILE%`) and `..` is resolved; `/`, a drive root, the home dir or any parent of it (`~/..`, `~/../..`), and an absolute Glob pattern that reaches one of them (or whose literal prefix names credentials or `/proc`) are denied.

`git push` guard, two layers. (1) The text guard sees through wrappers with options (`nice -n`, `time -p`, `timeout -s`, `env -u`, `env -S "<command>"`, `xargs -n`, `command -p`, `stdbuf -oL`), `eval`, `sh -c`/`bash -c`, `find -exec`, `watch`, `flock`, `su -c`, `busybox`, `script`, `parallel`, a shell fed a push on stdin (`echo git push | sh`) and `git -c alias.*`. (2) A backstop that does not read the command: the worker's env carries git config (`GIT_CONFIG_COUNT`, `url.<x>.pushInsteadOf`) that rewrites the push URL of every remote form (`https://`, `ssh://`, `file://`, `git@`, `/`, `.`, drive letters) to an unknown scheme, so `git push` fails inside git from any wrapper, script file or alias; fetch and clone are untouched. Known limits: the backstop does not cover a push to a bare relative directory name or a scp-like `host:path`; the text guard refuses any command that names `GIT_CONFIG_*`, `git config`/`git -c` of aliases, `url.*`, push URLs, hooks or credential settings, but a worker that writes a script or runs `node -e`/`python -c` can still reach `git` without the text guard seeing the push, and git picks the longest `pushInsteadOf` prefix across config scopes, so a repo-local longer rule would win over the env block. The env block needs git 2.31 or later (older git ignores it silently). The worker env is an allow-list (no `SSH_AUTH_SOCK`, `GIT_ASKPASS`), but a credential helper in the user's global git config still applies. Treat both layers as best-effort guard rails, not a sandbox: the lead pushes, and the worker's credentials are the real limit.

**Known limits (0.31.56).** The git text guard also refuses `git send-pack` and `git http-push` (plumbing pushes the env block does not rewrite); a worker that Writes a longer `pushInsteadOf` into a git config file can undo the env block (best-effort, as above); in plan mode the hook leaves a plan file under `~/.claude` to Claude Code's own refusal. A Grep or Glob over a whole allowed directory returns files whose names the hook never sees (`.env*`, `*.pem`, `*.key`, `*token*`). "Read-only" Bash under `--allow-read` is a name allow-list (`node`, `sort -o`, `git --output`, `rg --pre` can still write or run code), and `~`, `$HOME`, variables and globs are not expanded in Bash paths. In plan mode WebFetch and WebSearch are on and Read is not confined to non-secret names outside an allowed dir, so a prompt-injected page could steer a read of a worktree secret. The plan file path is not checked against credential names. `~/.Claude` case variants are not folded on macOS. A prompt-text match: a later bare `git` word after any wrapper is judged too (`timeout 60 npm test -- git push` is refused).

- Known limit (0.31.56): the env backstop rewrites URL schemes case-sensitively, so a mixed form such as `hTtPs://` or `sSh://` is not rewritten; only the text guard catches it.
- Known limit (0.31.56): the text guard matches the `git` binary name only, so a hyphenated `git-send-pack`, `git-http-push` or `git-push` on PATH is not seen by it (normally they live in git-core, off PATH).
- Known limit (0.31.56): tests cover `git send-pack` and `-C x http-push` as denied cases, but not `git+ssh://` or `ssh+git://` in the env backstop.

## API targets (0.31.72)

Work can be sent to any API key (and optional workspace) you name, with an ordered list per category and failover. Two options, both empty by default (then the only target is the built-in `primary`, `api_credits_key_source`, and behaviour is unchanged):

- `api_targets`: JSON, `{"name":{"key":"bws:<secret>" | "env:<NAME>","workspace":"<id, optional>","admin":"<admin key source, optional>","budget":<USD, optional>}}`. `primary` is built in and cannot be redefined. In credit mode a target with a balance anchor is gated on its remaining credit minus `api_credits_reserve_usd`; its `budget` applies only while it has no anchor.
- `api_category_targets`: the order each category tries, `review=primary,second-org-reviewers workers=second-org-workers` (categories `review` and `workers`).

Every `bws:` source (these keys, `api_credits_key_source`, `api_admin_key_source`) needs a Bitwarden access token. By default it is read from the environment variable `BWS_ACCESS_TOKEN`; the option `api_bws_token_source` says otherwise: `env:<NAME>` (default `env:BWS_ACCESS_TOKEN`) or `file:<path-to-token-file>` (a leading `~` is your home directory; the plugin reads and trims the file itself, so agent and hook processes need no environment variable). With a file source the variable still wins when it is set. The token reaches only the environment of the `bws` child process and is never printed or logged; errors name the source, never the value. A `file:` path must be absolute or start with `~` (a relative path is rejected, so it cannot resolve against each process's working directory); the file may be UTF-8 or UTF-16 (what Windows PowerShell 5.1 `>` writes), and a token holding a NUL or other control character (including a second line) is rejected with a message naming only the source. A target whose key cannot be read is skipped to the next target in its list, and past the last to the plan. This applies to every target in a category list, the primary included: the list is your explicit failover order. The skip note names the failing target and the reason (for example `target a has no usable key (no API key: bws has no secret named x), skipped`), never a token or key.

Example (names only): target `second-org-workers` = `bws:<your-workers-key-name>`, target `second-org-reviewers` = `bws:<your-reviewers-key-name>`, both with admin key `bws:<your-admin-key-name>`.

- **Failover.** A run that ends on a spend-limit 400, the enforced 429 (`error.details.error_code` `enforced_spend_limit_reached`: a wall, never retried on the fetch engine; an ordinary 429 is still retried. On the SDK engine the bundled Claude Code CLI makes its own retries of a 429 before the runner sees the error, and they cannot be switched off for this one case, so the retries happen there and the run then fails over once the error surfaces; `CLAUDE_CODE_MAX_RETRIES` would lower them for every error, so it is left at the CLI default), credit exhausted, or a governor cap answer goes to the next target. When every target is exhausted the job falls back to the plan as before. Alternation and the other plan answers are unchanged.
- **One job, one target.** `--target <name>` on `api-review.mjs`, `api-worker.mjs` and `api-credits.mjs decide|record`, or the brief line `API: target=<name>` (read by the review route). An explicit target is tried first; if that org's budget, cap, credit or quota is exhausted, the job fails over to the other targets in that category's list (earlier ones too), and only when every target is exhausted does it fall back to the subagent, with a "both API orgs are exhausted" message. An unknown name is a usage error (the route falls back to the subagent).
- **Lanes and reports.** Each target has its own breaker and budget lane, and every booked run records its target. `api-credits.mjs status` and `credits` print the targets grouped by organization id (two orgs can share one display name, so the name is secondary text), with booked and billed figures per target; a target with no admin key, or whose admin key fails, shows "no cost data" and never fails the report.
- **Any configured target.** Reviews may run on any configured target, whichever plan account is signed in; the review result line names the target that ran and, after a failover, says why and that failover is configured.
- **Secrets.** Key values are read in-process only and are never logged or printed.
- **Undo.** Unset both options.

### Target groups: one org budget over several targets (0.31.83)

Targets that sit in one organization share that organization's spend limit. The option `api_target_groups` (shipped default: empty, so no groups and every target gates on its own, exactly as before) names them:

`{"org-b":{"targets":["rev-b","work-b"],"budget":100,"resetDay":15,"resetHour":0}}`

- `targets`: names from `api_targets` (not `primary`; a target belongs to at most one group). `budget`: the org's shared limit in USD. `resetDay` (a whole number 1-28) and `resetHour` (a whole number 0-23, default 0; numbers only, not strings or booleans): when the org's own period starts, UTC. A group with a bad entry (unknown target, a target already in another group, `primary`, a bad number, invalid JSON) is not applied; the reason is a line at the top of the target report (`api_targets: group ...`) and in `targetErrors`.
- **Period and reset.** The period runs from the latest reset day and hour to the next one, independent of the plugin's own cycle (`api_credits_cycle_day`). At the reset the group is empty and any group trip no longer blocks, with no action needed.
- **Ledger rule.** A booked entry counts in the group period that holds its own timestamp, in any kept plugin cycle (spend on the 10th counts in the period that ends on the 15th). Spend booked without an entry (`recordSpend` of a run that never closed) is stamped with its booking time and counts in the period that holds that time; an older untimed remainder (booked before 0.31.83) counts in the current period when its plugin cycle overlaps that period. A run whose `recordSpend` and final `record` fall in different plugin cycles counts once. Group spend is booked figures only, never Admin API figures. A member's own `budget` in `api_targets` still caps that member, over the same period.
- **Gating.** Every member is blocked (the decision is `plan`) once the group budget remaining after the pooled spend is at or below one average item (the member's average for the category), or while the group has a trip.
- **Hard versus soft trips.** Two failures are hard and trip the whole group until the reset, a success, or `clear`: the org's spend limit (the enforced cap or a spend-limit 400 that does not name a workspace) and credit exhaustion (HTTP 402 or credit-balance wording), on every path (review over HTTP, review over the SDK, workers). Everything else trips only the member that failed: a workspace-limit 400 (the member's own Console workspace; the other members sit in other workspaces and stay open), a bad key (401), and the soft two-strike trip of repeated ordinary failures.
- **Clear.** `node scripts/api-credits.mjs clear all --target <member>` re-opens every member of the group. A successful run on any member, in any category, clears every member's hard trip (the org takes work again), except a trip made after that run started (a run that began before the trip proves nothing about it). A member's own soft trip (a bad key, repeated failures) is cleared by that member's own non-workers success; a workers success never clears it, as on a lane, and another member's success never does. Plain `clear` without `all` does not touch a target-level trip.
- **Status.** A grouped member's own line shows its booked spend over the group period (the figure the gate uses), not its plugin cycle. `api-credits.mjs status` adds one line per group (only a hard trip is shown as blocking the group; a member's soft trip is added as `member <name> only`): `group org-b: budget $100, spent $X (booked) in the period <start> to <end>, $Y left; next reset <time>; members: ...; breaker ok` (or `BREAKER TRIPPED <time> on <member>: <reason>`).
- **Undo.** Unset `api_target_groups`.

## Scheduled tasks on the API when the plan is at its limit (0.31.81)

The Claude desktop app skips a scheduled task when the plan is at its weekly limit (it records a `global_limit` skip). With this opt-in, `scripts/api-task.mjs` runs such a missed task once, on an API worker (category `workers`, the `api_targets` chain, the credit governor, the spend caps below). It is off until you name a task. **Nothing schedules the sweep**: call `node "<plugin>/scripts/api-task.mjs" sweep` from whatever timer you already run (every 15 to 30 minutes is enough; with no task opted in, or no limit signal, it reads nothing and prints one line).

**Opt in (option `api_task_fallback`, a JSON object keyed by the task's folder name).** `{"my-task": true}`, or per task `{"my-task": {"allowPush": false, "maxUsd": 2, "model": "sonnet", "cwd": "/path/to/repo", "allowRead": [], "allowWrite": []}}`. `false` or `null` is off. All fields are optional: `allowPush` (default `false`: the worker can commit but git push is denied; `true` lets that task push, for a task whose whole job is to push; force, delete and mirror pushes stay denied), `maxUsd` (cap for this task), `model` (else the task file's `model:` line, else sonnet), `cwd` (used only when the app has none for the task), `allowRead` and `allowWrite` (extra directories, the same rules as `api-worker.mjs --allow-read` and `--allow-write`). A bad entry is dropped and named by `sweep` and `status`; names are letters, digits, `.`, `_`, `-`.

**Other options (our values, shipped defaults).** `api_task_fallback_limit_pct` 99 (the current account's newest plan-meter reading at or over this, its weekly reset still ahead, counts as at the limit; a recorded `global_limit` skip counts regardless), `api_task_fallback_max_usd` 3 (cap per run, the same as `api_workers_max_usd`; a task's `maxUsd` overrides it), `api_task_fallback_grace_min` 30 (a slot is taken over only this long after its time, so a run the plan is about to make is not doubled), `api_task_fallback_max_age_hours` 24 (an older missed slot is left alone). Where these numbers come from: `docs/DEFAULTS-ENVIRONMENT.md`.

**Commands.**

| Command | What it does |
|---|---|
| `sweep [--dry-run]` | For every opted-in task: find its latest slot, check that the plan did not run it, that the plan is at its limit and that nothing was claimed, then run it. `--dry-run` says what would run and writes nothing. |
| `run <task> [--dry-run]` | Run one opted-in task now for its latest slot: ignores the limit signal and the plan-ran test, still refuses on an existing claim, a needs refusal or a missing cwd. |
| `status [--json]` | The limit state, each opted-in task's verdict and the latest log rows. |
| `check <task>` | Exit 1 (and print `api-task: slot <time> already ran on the API (stop)`) only when the API already ran this task's current slot; exit 0 and `no API run for this slot (continue)` in every other case, including any error. |

Exit codes of the others: 0 ok, 2 usage or an unusable option value, 3 refused, 4 a run failed.

**For task authors: the one-liner.** If a task could run twice (the plan's run and the API's), start its prompt with: `Run node "<plugin>/scripts/api-task.mjs" check <task-name> first; if it exits 1, stop: this slot already ran on the API.` The API run is told to skip that line, because its slot is already claimed. A claim file is written before the run and kept when the run spent anything, so a slot never runs on the API twice.

**Which tasks are refused, and why.** The API worker has only Read, Grep, Glob, Edit, Write and Bash, no connectors, no browser, no web tools. A task whose text (outside a findings-report block) names `mcp__` tools, Artifact, `claude-in-chrome`, `Claude_Browser`, `computer-use`, PushNotification, SendMessage, WebFetch or WebSearch is refused with `refused_needs` and a reason in the log. In the task file's frontmatter `api-fallback: no` always vetoes, and `api-needs: shell, files` vouches that the task needs nothing else (the scan is skipped; any other word, such as `browser`, refuses). A task that needs a connector without naming an `mcp__` tool is not detected: veto it. A task the app has disabled, does not list, or that has no working directory is skipped, as is one whose cron expression uses names (`mon`) or `@daily` forms.

**Spend caps.** A run stops at its cap (`maxUsd`, else `api_task_fallback_max_usd`, default $3) or 60 turns. Spend is booked turn by turn in the `workers` ledger category, so a run that throws or is killed (SIGINT, SIGTERM, SIGHUP) still records what it cost. The credit governor's pace limits and the `api_targets` chain apply as for any worker: when every target is capped the run is refused (`refused_budget`), the claim is released and the reason is logged once. The log is `state/api-task/runs.jsonl` (fields in `docs/TELEMETRY.md`).

**Undo.** Unset `api_task_fallback`.

## API spend watch (what the credits actually billed)

The governor's ledger is the plugin's own record of API-credit spend. The spend watch checks it against the organization's cost report, so a runaway or an unrelated user of the same key does not go unnoticed. It needs an organization (only an organization has an Admin API) and an Admin API key (`sk-ant-admin...`); without one it reports `unavailable` and nothing else changes.

`node scripts/api-spend.mjs check` prints one JSON object:

- `line`: `API credits: reviewers $X of <review share> · total $Y of <budget> · cycle day N`, plus `· unexplained $Z` when there is spend the ledger cannot explain. On any key or API failure it is `API credits: unavailable (<reason>)` and the command still exits 0.
- `notify`: the alerts not yet acknowledged this billing cycle, each `{ id, message }`. The default alert is `reviewers-50` (the reviewers workspace has spent $50 or more this cycle); `unexplained` fires when the reviewers workspace was billed more than the ledger recorded for the same window by more than max($1, 10%).

`node scripts/api-spend.mjs ack <alert-id>` marks an alert done for the cycle. A scheduled task that delivers the notification acks only after delivery succeeded, so a failed delivery is retried the next day. The alert state is `state/api-spend-alerts.json`, next to the governor's `api-credits.json`, and rolls over with the cycle.

Notes. The cost report holds completed UTC days only, so spend lags by up to a day, and the ledger is cut at the same instant for the comparison. Cost is before credits. The budget, share and cycle day come from the governor options (`api_credits_*`), so the first figure is the review share of the budget and the second the budget.

Options: `api_admin_key_source` (`dpapi:<path>`, `env:<NAME>` or `bws:<secret-name>`; default a `dpapi:` file at `<state root>/secrets/anthropic-admin-key.dpapi`), `api_spend_alerts` (comma-separated dollar thresholds, default `50`), `api_spend_reviewers_workspace` (a workspace id or name, default a workspace named `reviewers`).

**The key.** A `dpapi:` file is a blob written for the current Windows user by `Read-Host -AsSecureString | ConvertFrom-SecureString | Set-Content "$env:USERPROFILE\.claude\agent-companion\secrets\anthropic-admin-key.dpapi"` (create the `secrets` folder first; or point `api_admin_key_source` at another path); the script decrypts it in a hidden `powershell -NoProfile -NonInteractive` child and reads the key from that child's stdout only. On other platforms `dpapi:` reports unsupported; use `env:` or `bws:`. The key goes only into the `x-api-key` header of a GET to the Admin API; it is never in argv, a URL, a log, a file or an error message.

## Percent allowance (`BUDGET: N%`)

A brief line `BUDGET: 3%` (decimals allowed, above 0 and up to 100) tells a helper that it has 3% of the **weekly plan limit** and lets it go. The helper is told how much it has and warned when it is close: ONE notice at 80% and one at 100%. Nothing stops or denies it, whatever it spends. The percent form never sets a step budget (the `BUDGET: <n>` calls form is unchanged); one line may carry both, `BUDGET: 3%, 60 calls` (or `BUDGET: 3%, 5 calls`: a step number beside a percent is honoured at any size). Several agents always run at once, so the account's live usage meter cannot be split per agent. The plugin converts a helper's own tokens to percent instead, so the helper can plan its work to fit.

- **The note.** At the helper's first tool call the `PreToolUse` hook in `hooks/subagent-context.mjs` adds ONE note of about 300 characters: the allowance and its plan units, the same allowance in tokens at the helper's model and effort's usual mix (a ladder rung from its agent type; any other type uses the model of its last request, else Sonnet/high, marked "est."), that it should plan to fit, that it gets a notice at 80% and 100% and that nothing stops it, and the command that prints its spend. Example for `ac-sonnet-high` with `BUDGET: 3%`: `Allowance: 3% of the weekly limit (85.8 units), about 270 million tokens at sonnet/high's usual mix. Plan your work to fit. You get a notice at 80% and 100%; nothing stops you. Spend: node "<plugin>/scripts/allowance.mjs" <agent_id>`. The token figure is the median total tokens per call (input + cache + output) for that model and effort, in `perCall.medianTokens` of `config/plan-weights.json`, times the calls the percent buys. The size follows the account's weekly limit: the table is a percent of the week at 28.6 units per 1% (`perCall.basisUnitsPerPercent`; a table without it counts as 28.6), so on an account whose 1% is another number of units the tokens and calls are scaled by that ratio, and the same units always name the same tokens. Option `plan_allowance` (default **on**); off = no note and no notices.
- **The notices.** When the helper's own spend (its transcript plus the agents it spawned; other agents never count) reaches 80% of its allowance, and again at 100%, the hook adds ONE notice at its next tool call, once per threshold per agent: `[agent-companion] You have used 80% of your 3% allowance. Send whoever briefed you ONE short status (what is done, what is left, how much more you need), a subagent by SendMessage to "main", then keep going. Nothing stops you.` Nothing is denied or stopped, not even with `step_budget_deny`. Option `allowance_notice_pct` (default **80**; 0 = no notices; 100 or more = the 100% notice only). The spend is read incrementally (a byte offset per transcript in `state/allowance/<agent_id>.meter.json`), so a call reads the state file and the new bytes only; once both notices have gone it reads only the state file. A read that fails is silent.
- **The self-check.** `node scripts/allowance.mjs <agent_id>` prints the helper's spend as a percent of the weekly limit and of its allowance, counted from its OWN transcript (input, cache write, cache read and output, weighted per model) plus the transcripts of the agents it spawned (found through `parentAgentId` in the `agent-<id>.meta.json` files beside the transcripts). Agents running in parallel are never read. The agent id is in the note; the first call also writes `state/allowance/<agent_id>.json` (transcript path and allowance) so the script finds the transcript without a scan. It prints figures only, no paths and no keys. Example: `Spent 0.31% of the weekly limit (8.9 units) = 10.3% of your 3% allowance.` / `Own: 118 calls, 0.29%. Subagents (2): 31 calls, 0.02%.` / `Tokens: 28 million used. The allowance is about 270 million at sonnet/high's usual mix; about 240 million left.` / `Basis: 28.6 units = 1%, weights sonnet 1 (baseline), opus 1.36 (measured); cache reads at API price. An estimate (2026-11-03 fit).`
- **The numbers.** `config/plan-weights.json`, each with its date, source, interval and status. 1% of the weekly limit = **28.6** plan units (measured, three weeks agreeing; a plan unit is a token count priced at the Sonnet 5 vector, input 1, output 5, cache write 1.25 or 2, cache read 0.1). Per-token weights against Sonnet: **Opus 1.36** (measured, 90% interval 1.26 to 1.51; the in-app tooltip says 1.5), **Haiku 0.5** (assumed, +-0.4), **Fable 2.75** (fit 2.3 to 3.2, +-1, unreliable: about 550 calls). Cache reads count at API price (factor 1.0, assumed: the fit mildly prefers 0.5 to 0.75, in which case units per percent and the Opus weight move down together). Median cost of one call as a percent of the weekly limit, from 2026-10-02 on: Sonnet low 0.00076, medium 0.00090, high 0.00115, xhigh 0.00129; Opus medium 0.00169, high 0.00181, xhigh 0.00228 (computed at Opus 1.5, rescaled to the current weight); Haiku medium 0.00054; Fable high 0.011 (at the old 5x weight). A cell with no data (any `max`, Opus low is thin, most Fable efforts) uses the nearest effort of the same model and is marked an estimate. A main-thread call costs 1.6 to 1.8 times a subagent call at equal effort. Override without a release: write the same shape to `<state root>/plan-weights.json` (merged one level deep, like `model-tiers.json`).
- **One source of truth (0.31.47).** The session budget notice (`session_budget_units`, above) reads units per 1% and the model weights from this same file. `config/session-budget.json` (which said 26.8 units per 1% and Opus 1.5) is gone, so the week in the notice is 100 x `unitsPerPercent` (2,860 at 28.6) and an Opus turn counts at the Opus weight here (1.36), not 1.5. The daily checkup reads its model weights from here too (the duplicate constants and the Opus 1.5 are gone). A per-user override of `plan-weights.json` moves the allowance note, the session notice and the checkup.
- **Sampler.** The desktop app never runs the statusLine, so the official weekly % is read from the `get_usage` tool (`mcp__ccd_session_mgmt__get_usage`, main sessions only). A `PostToolUse` hook on that tool (`hooks/plan-meter-sample.mjs`, matcher `^mcp__.*__get_usage$`) appends one line per reading to `state/plan-meter-samples.jsonl`: `ts`, `weekly_pct`, `fable_weekly_pct`, `five_hour_pct` (when the plan has one), `plan`, `session_id` and the window's reset time. It injects nothing (zero tokens), takes a few milliseconds and exits 0 silently on any bad input. Agents already call `get_usage` before most spawns, so the log fills as a side effect.
- **Calibrator.** `node scripts/calibrate-weights.mjs [--apply] [--json] [--projects <dir>] [--samples <file>] [--since <ISO date>] [--days <n>] [--boot <n>]` refits the weights from the samples file plus every `get_usage` result found in the transcripts under `<claude dir>/projects` (deduplicated: same values and window within 3 minutes) and the token sums of all local transcripts since each window opened (requests deduplicated; `--days`, default 60, skips transcripts not modified within n days because a scan of a large history takes many minutes; 0 reads all). Transcripts are read line by line, so a file of any size is counted in full. A transcript it cannot list, date or read to its end is named with the reason, in the text and in `--json`, and while any is missing `--apply` writes and stores nothing and exits with an error; lines that are not valid JSON are skipped and counted per file. It fits weekly % against Sonnet-priced plan units per model family (OLS, no intercept) and prints each model's weight with a 90% bootstrap interval, readings and calls behind it, what is in force now, and units per 1%. Windows it cannot explain are left out and named: one whose meter went DOWN by more than 2 points (a reset the card does not show, as in September 2026) and one whose residual is far above the others'. Readings at 97% or more (clipped by the limit) are dropped. The weights are only valid for the `cacheReadFactor` in force, which the output prints. **What `--apply` does.** Model weights write themselves, but only when all of these hold: the range comes from whole weekly windows (at least 5), it leaves out the weight in force, the model has at least 5% of a window's units in at least 5 windows, no transcript was left unread, and the weight is above zero. A weight whose range still holds the value in force stays. Units per 1% (the default figure and each account's) is never written by `--apply`: it stores a proposal in `<state root>/state/plan-weights-proposal.json`, and `--accept <figures>` (for example `--accept default,account:<first 8 characters>`) puts exactly the stored values in force. `--accept` refuses, writing nothing, with no proposal, for a figure not in it, for one a later `--apply` run no longer proposes (it gives that run's reason), when the value in force or a model weight changed since, or after 14 days. When the account has a typed weekly limit, `--accept` and the proposal line say so: the figure is stored, but the typed limit still applies, so nothing changes until it is changed or removed. A run that changes a weight stores no limit proposal and removes an older one, because limits are fitted at the weights in force; they are worked out on the next run. The output has one line per model and account: kept, changed or proposed, with the reason. **Lasting change (0.36.21).** When the limit itself changes, a new fit holds the old figure for good, so there is a second way to propose. Each weekly window of an account gets a figure of its own. A window counts when it has 3 or more readings and the meter reached 50%; it does not count if it opened before a known limit change (`limitChanges` in the `claude_accounts` option) or its samples name another plan than the newest window's. When the latest 3 or more counting windows, opened after the date of the figure in force, all lie on one side of it, outside its interval and more than 5% away, the median of the latest 3 is proposed (interval: their lowest and highest). One or two odd weeks never do it. Accepting it keeps the old entry under `previous` (the last 5, ignored by readers) and `windowsFrom` marks where the new figure's windows begin. A figure you set by hand (any `status` but `measured`) is replaced only this way. With no interval on it, a 5% band around it stands in. The default figure follows the same rule when one account, or none, has tagged samples. **A change not yet lasting.** A limit is never fitted over weeks from both sides of a change. When the newest counting windows (fewer than 3) lie on one side of the figure in force and earlier counting windows lie on another, the run proposes nothing and the figure in force stays; the output says from when the change was seen, how many windows there are since and how many are needed. The same holds for a change you declared (`limitChanges`): a limit is fitted only over the weeks that opened after it, a week that opened before it (even by hours) does not count, and with fewer than 3 such weeks the run proposes nothing and says so. After `--accept` the proposal file stays while withdrawn figures are on record (14 days), so a later `--accept` of one still says why it was withdrawn. **Typed limit.** When the account has a typed limit (`claude_accounts` or `weekly_limit_units`), a typed limit still wins over any figure the run proposes. The output then adds one line for that account, in text and in `--json` (`typedLimits`), naming the typed limit and the new measured figure; remove the typed limit and the measured figure counts. No line when no limit is typed.
- **How good is it.** Fitted from 107 official weekly readings and about 502,000 requests; the fit's own scatter is about 1 point of the weekly meter per reading. Opus and the cache-read factor cannot be separated from this history, and Haiku and Fable are guesses, so treat a figure as good to roughly 10% for Sonnet and Opus work and as rough for anything with Haiku or Fable.

- **More than one account (0.31.59).** If you sign several claude.ai accounts into the desktop app and switch between them, each has its own weekly limit, plan and reset time. The sampler now tags each meter sample with the signed-in account (`acct`, read from the app's own record of it; with the session-sync plugin installed its `accounts/state.json` and `switch-history.json` are read too, and give the account history). Readers use only the current account's samples (old untagged samples count as the current account only while no sample is tagged), and an account with no sample yet is treated like a fresh install: no reading, never another account's. The units-per-1% rate follows the account: `unitsPerPercentByAccount` and `unitsPerPercentByPlan` in your `plan-weights.json` (the account first, then the plan, then the shipped default, which is unchanged and shown with its date and status), and `calibrate-weights.mjs --apply` proposes one rate per tagged account (`--accept` puts it in force). The allowance check (`scripts/allowance.mjs`) prints the rate it used; the session budget notice names it when it is not the shipped default. The same plugin copy must run under every account: the desktop app keeps one copy per account. With no account source nothing changes.

## Model benchmark

The routing table's `taskTypes.*.override` entries (routing trials) are
backed by a real, in-plugin model x effort benchmark, not intuition:
`scripts/benchmark.mjs` (plan/budget/order/fairness, `/ac benchmark` or the
`model-benchmark` skill) drives `bench/runner.mjs`'s proven mechanics
(headless `claude -p`, full model ids, effort proven from the transcript,
`claude.exe` never `claude.cmd`, a throwaway sandbox per run, your normal
OAuth session by default: `--isolate-home` opts into a throwaway
HOME/USERPROFILE too, requires `ANTHROPIC_API_KEY`) against a synthetic task
set (easy/hard variants, `bench/tasks/`) plus real-history tasks mined from
this repo's own fix commits. An auth/login failure is classified distinctly
(`status=auth_error`) and aborts the batch immediately rather than being
misread as a 0%-pass run (see docs/BENCHMARK.md "Preconditions").

**Results never live in this repo.** They land under the plugin's data dir
(`benchmarks/<phase>-<date>/`, the same `dataDir()` resolver every other
script here uses), never committed.

**Adding a new real-history task never means committing extracted source.**
`bench/task-packs/` is a FORMAT plus a builder
(`node bench/task-packs/build-pack.mjs`) that extracts a fix commit's parent
state at RUN TIME (`git show <ref>:<path>`, never `git clone`), verifies
fail-at-parent/pass-at-fix before the pack is usable, and stores only a
hand-written symptom-only report, a hidden test, and two base64-encoded git
refs: a plaintext SHA is exactly the shape this repo's own
`scripts/leak-check.mjs` bans.

**Results carry their own uncertainty and provenance.** Summaries report
pass@1 and pass@k with 95% Wilson intervals per cell and task family, and
flag groups too small to separate. Every result row records the CLI version,
the requested and resolved model, the effort, and content hashes of the
task. An **optional rubric judge** grades design quality the hidden test
cannot see. It is a separate score, never merged into pass/fail. It is blind,
votes 3 times and passes on 2 of 3, must be different from and at least as
strong as the model under test, and is refused until it has been
**calibrated** against a task's real fix (must pass) and known-bad variants
(must fail).

**Routing canaries** (`evals/`) check that a live session consults the
routing guidance and lands on the table's answer. They are a small
`claude plugin eval` suite, run on demand and never automatically.

See [`docs/BENCHMARK.md`](docs/BENCHMARK.md) for consolidated lessons
(ceiling effects, statistics, the fairness rule, the rubric judge, the
routing eval suite, known CLI flag gaps) and
[`skills/model-benchmark/SKILL.md`](skills/model-benchmark/SKILL.md) for the
operating procedure.

## Telemetry (optional, off by default)

**With no `telemetry_endpoint` set, this plugin makes no network calls at all.**
Setting one is the single action that turns sending on. Everything else, the
guards, the audit, the memory doctor, is entirely local and always will be.

When an endpoint *is* configured, emitted JSONL is POSTed to it:

| Fires on | Behaviour |
|---|---|
| `Stop` (turn boundary) | sends only if the interval has elapsed since the last successful send |
| `SessionEnd` | always sends: there may be no next turn |

The interval defaults to **10 minutes in cloud sessions** and **60 locally**.
Cloud sessions are shorter because their filesystem is destroyed with the
session and there is no later sweep; local runs keep the JSONL on disk, so a
missed send costs nothing. Cloud is detected via `CLAUDE_CODE_REMOTE_SESSION_ID`.

**Why a throttled hook rather than a background timer.** A detached daemon
either outlives its session (orphan) or dies with it (useless), and inside a
cloud sandbox it is fragile besides. Letting an already-firing hook carry the
work and rate-limiting it means nothing to schedule, nothing to leak, and no
need to know how long a cloud session lives: the worst case is losing one
interval whenever it disappears. Below the interval the hook exits after a
single file read.

**The token comes from the `AGENT_AUDIT_TOKEN` environment variable, never from
plugin config.** `userConfig` values live in `settings.json` in plaintext and
project-scoped settings get committed; a shared ingest secret does not belong
there.

Sending is always **fail-silent** with a 3-second timeout. A telemetry endpoint
being down must never surface as an error in someone's session, and must never
lose data: the cursor only advances on success, and the local JSONL stays on
disk to be swept up later.

`SessionEnd` fires on deliberate endings only: its reasons are `clear`,
`resume`, `logout`, `prompt_input_exit`, `other`, `bypass_permissions_disabled`.
There is no idle-timeout reason, and a crashed or killed process cannot run its
own hook. So cloud coverage is a sample, not a census. Treat a gap as unknown
rather than as quiet.

## Design rules

**A hook must never break a session.** Every guard wraps in try/catch and falls
through to allow. Unparseable payload, unreadable state, unrecognised agent
type: all allow.

**Enforcement fails open; detection does not.** The main-thread test is
`agent_id` absent (`callerIsSubagent()` in `hooks/lib/context.mjs`, shared by
every lead-only hook): the harness's own hook-input schema says `agent_id` is
present only inside a subagent and absent for the main thread, even in `--agent`
sessions, and tells hooks to use it rather than `agent_type`. The delegation
guard adds one condition (`isMainThread()`): a payload that did not parse, or
carries no `session_id`, is never counted as the main thread. The spawn guard and
the runaway notice test `agent_id` alone (`callerIsSubagent()`), so such a payload
is still the lead to them. An
agent type we do not recognise is never blocked, but it *is* recorded to
`unknown-agent-types.jsonl`, so a new type introduced by a harness update
surfaces in the next calibration run instead of silently changing behaviour.

**Under-enforcement is the safe failure.** A guard that stops matching looks
identical to a guard that was never tripped, so the calibration routine treats a
denial count of **zero** as a signal to run the canary, not as good news.

## Settings

Everything you choose can live in one place: a plain JSON file, the **settings
home**, at `~/.claude/agent-companion/config/settings.json` (the folder is the
plugin's state root; `AGENT_COMPANION_STATE_DIR` moves it). It holds option
values by name, with real JSON types, and nothing else:

```json
{
  "keep_warm_max_minutes": 120,
  "scout_suppress": "model_benchmark_suggested",
  "bash_exit_telemetry": false
}
```

**Nothing changes until the file exists.** With no file, every option behaves as
before. The file is optional, the options below still work, and you can use both.

**Order the sources are read in** (first one that sets the option wins):

1. the settings home, `config/settings.json`
2. the environment variable `CLAUDE_PLUGIN_OPTION_<KEY>` (Claude Code sets this for
   every hook from your plugin options, so a plugin option set the old way arrives here)
3. `pluginConfigs` in `~/.claude/settings.local.json`
4. `pluginConfigs` in `~/.claude/settings.json` (the block shown under [Configuration](#configuration))
5. the default declared in the plugin

**A key in the home file overrides the same option set through the environment or through Claude Code's plugin options** (the order above). So an environment opt-out such as `CLAUDE_PLUGIN_OPTION_READ_DEDUPE=0` has no effect on an option the home file sets; `/ac settings list` and `get` name the source that wins and the ones it overrides.

The file is read first on purpose: Claude Code exports every option to hooks, and a
value exported from a default would otherwise hide the one you wrote here.

**What the file may hold.** Only options the plugin declares, with the declared
type (boolean, number or string). Anything else is ignored and reported, never
fatal: a key the plugin does not know, a value of the wrong type (`"true"` for a
boolean), an option marked `sensitive` (secrets never go in a plain file; Claude
Code keeps those in the system credential store), and a file that is not valid JSON
(then the whole file is ignored). A key for an option that was removed in a later
version (see [Removed features](#removed-features)) is skipped without a report. An
empty string reads as unset, like an empty plugin option. The file is read once per process.

**Config files in one folder.** The files you author (`standing-rules.json`,
`brevity.json`, `routing-profile.json`, `project-tiers.json`, `rollout.json`,
`model-tiers.json`, `model-pricing.json`, `plan-weights.json`, `compaction.json`,
`leak-tokens.txt`, and the others listed under [State](#state)) belong in
`~/.claude/agent-companion/config/`, next to `settings.json`. Six of them used to
sit one level up, directly in `~/.claude/agent-companion/`: `model-tiers.json`,
`plan-weights.json`, `compaction.json`, `model-pricing.json`, `rollout.json` and
`leak-tokens.txt`. Those old places **still work**: the plugin reads `config/<name>`
first and the old file only when there is no `config/` copy (the `config/` copy wins
when both exist; the two are never merged).

**The command.** `/ac settings` (or `node scripts/settings.mjs`):

| Command | Does |
|---|---|
| `list [--all]` | every option the settings home sets (even at its default) and every option whose value differs from the default (all of them with `--all`), each with its value, where it comes from and its default, and the other sources it overrides (the environment, Claude Code plugin options); then every config file (path in effect, present or not, a flag when it is still at the old place or an old copy is hidden by a `config/` one); then any problems in the settings home |
| `get <key>` | the effective value, where it comes from, the default, and every other source that also sets it (the ones the winning source overrides); a settings home that could not be read is mentioned |
| `set <key> <value>` | writes the settings home. Refuses an unknown name (and suggests the nearest), a value of the wrong type and a `sensitive` option; keeps every other entry and the file's layout; refuses to write over a file that is not valid JSON |
| `unset <key>` | removes the entry and says what the value falls back to |
| `where` | the settings folder, the settings file, and the files where Claude Code keeps plugin options (paths only) |
| `migrate [--dry-run]` | copies your plugin options into the settings home and moves old top-level config files into `config/` (below); a file that is in use stays where it is and no copy is left behind |

`/ac settings` reads the environment of the shell it runs in; Claude Code exports the plugin
options only to hook processes, so an environment source shows up there only when it is also set
in your shell.

**`migrate`.** It copies the agent-companion option values that are set as Claude Code plugin
options (`pluginConfigs`) into the settings home. Only this plugin's keys, never a
`sensitive` one, and never over a key the settings home already has. It moves the six old
top-level config files into `config/`, never over a file already there. It **never edits
Claude Code's own settings**: it ends by listing the option keys you can now remove there,
and prints key names only, never values. `--dry-run` prints the same report and changes nothing.
After migrating, keeping the old plugin options is harmless (the settings home wins); removing
them is up to you.

A change to the settings home is recorded like any other settings change in
`telemetry/settings-changes.jsonl`.

**Where the shipped defaults come from.** Many defaults were measured in one environment (one
developer's workstation and subscription). [docs/DEFAULTS-ENVIRONMENT.md](docs/DEFAULTS-ENVIRONMENT.md)
says what that environment was and, per item, how to change the value and how to measure your own.

## Configuration

Toggles are declared as `userConfig` and can be set per-user without editing plugin
files, in your Claude Code `settings.json` (the [Settings](#settings) home above is
the other place, and is read first):

```json
{
  "pluginConfigs": {
    "agent-companion@agent-templates": {
      "options": {
        "delegation_guard": "warn",
        "delegation_guard_scope": "attended",
        "delegation_threshold": 4,
        "premium_max_concurrent": 2,
        "memory_budget_tokens": 3000,
        "brevity": true,
        "brevity_peer": true,
        "brevity_reinforce": true,
        "brevity_telemetry": true,
        "brevity_stop_gate": false,
        "brevity_report_max_chars": 4000,
        "standing_rules": true,
        "standing_rules_max_chars": 3000,
        "review_recursion_guard": true,
        "role_line_nudge": true,
        "opus_writer_policy": "sonnet",
        "effort_fit_policy": "rewrite",
        "lookup_role_policy": "warn",
        "type_line_nudge": true,
        "project_pins": true,
        "lead_effort_live_check": true,
        "lead_effort_rollout_id": "",
        "routine_placement_note": true,
        "routine_pin_rule": true,
        "scheduled_task_worktree_guard": true,
        "window_check": true,
        "struggle_detector": true,
        "catchup_note": true,
        "live_sessions": true,
        "peer_message_warning": true,
        "known_peers": "",
        "overdue_worker_warning": true,
        "overdue_worker_minutes": 22,
        "keep_warm": true,
        "keep_warm_max_minutes": 180,
        "scope_tripwire": true,
        "scope_tripwire_lookup_deny": 1,
        "scope_tripwire_writer_note": 3,
        "scope_tripwire_writer_deny": 4,
        "redo_alert": true,
        "project_route_guard": "autofix"
      }
    }
  }
}
```

Omitting the `options` wrapper fails **silently**: the block is not
recognised, no error is raised, and every option falls back to its default.
`pluginConfigs` is honoured only in **user** or **managed** settings; it has no
effect in project or local scope.

## State

**Durable telemetry and state live OUTSIDE the plugin data directory**, under
`~/.claude/agent-companion/` (override: `AGENT_COMPANION_STATE_DIR`, or
`CLAUDE_CONFIG_DIR`-relative), survives upgrades AND uninstalls. A plugin
uninstall only ever deletes `${CLAUDE_PLUGIN_DATA}`
(`~/.claude/plugins/data/agent-companion-<marketplace>/`), which is now used
solely for disposable caches. See `docs/TELEMETRY.md` for the full layout,
the legacy-data import, and the schema.

Drift is judged against the machine's adopted routing profile row when one exists, not only the shipped table, so an agent that matches the adopted row is `profile-match`, not drift; this is by design.

`config/` is the one directory under the state root that is **user-authored** rather than derived: `brevity.json` and `standing-rules.json` hold the operator's own overrides. Unlike `telemetry/` and `state/`, which are safe to delete to reset history, deleting `config/` throws away choices, not just history.

| File | Location | Contents |
|---|---|---|
| `config/brevity.json` | state root | operator's runtime global override and per-agent overrides for the reporting contract |
| `config/standing-rules.json` | state root | operator's rule additions and overrides; built-ins stay in code, so only a diff is written |
| `config/cloud-test-runners.json` | state root | private registry of cloud test runner trigger ids per repo, suite and claude.ai account; written by `scripts/cloud-test.mjs register`, read by `lookup` (see [Cloud test runs](#cloud-test-runs)) |
| `config/host-version-gates.json` | state root | optional list of `{"id", "minVersion", "note"}` gates, merged by id with the shipped list (empty). When every host (the CLI and the desktop app bundle) runs `minVersion` or newer, the daily scout raises one info finding per gate, once. Gates are decisions of the one who writes them, so the plugin ships none |
| `telemetry/spawns.jsonl` | state root | every `Agent` spawn: model, subagent type, caller/spawn effort (v2) |
| `telemetry/subagent-starts.jsonl` | state root | post-spawn confirmation |
| `telemetry/denials.jsonl` | state root | every guard denial, plus each `delegation_guard: warn` firing (`outcome: "warn"`) |
| `telemetry/coordinator-messages.jsonl` | state root | one row per gated coordinator message (`coordinator_message_gate`): `decision` (`allow`, `deny`, `warn`), `tag` or null, `mode`, `target` form; never the text |
| `telemetry/unknown-agent-types.jsonl` | state root | agent types not in the known set |
| `telemetry/fixtures.jsonl` | state root | rows from `verify-`/`test-`/`fixture-` sessions, routed here instead of a production stream |
| `telemetry/brevity.jsonl` | state root | one row per `SubagentStart` self-heal and per `SubagentStop`: agent type, report length, whether the contract was on, whether it was gated |
| `state/delegation-streak.json` | state root | per-session main-thread streak counter, firing count (`fired`) and reminders sent (`reminded`; the `delegation-drift` gate is due while `fired > reminded`), plus what the last counted call's env said for `CLAUDE_CODE_SESSION_ATTENDED` (`attended`: `"1"`, `"0"` or `"absent"`, for `attended_env_missing`); read-modify-written under `delegation-streak.json.lock`, which waits at most 1 s and is broken once 3 s old whoever owns it; sessions untouched for 7 days are pruned |
| `state/premium-window.json` | state root | rolling window used to approximate premium concurrency; read-modify-written only under `premium-window.json.lock` (a transient lock both hooks share, via hooks/lib/file-lock.mjs: it names its owner, and is broken only when that process is gone and the lock is over 1 s old) |
| `state/baseline.json` | state root | previous harness version + counters, for daily drift detection; also the publication-leak sweep's per-repo hit fingerprints (keyed HMACs, not guessable hashes), so an accepted finding doesn't re-fire daily, and its repo-visibility cache (only public answers kept, for 24h; not-public and unknown ones are rechecked every run, so a repo made public is swept on the next run) |
| `leak-fingerprint.key` | state root | per-machine random key for those hit fingerprints, created on the first sweep (owner-only permissions) |
| `state/scout-latest.json` | state root | most recent calibration-scout result (overwritten each run) |
| `state/scout-history.jsonl` | state root | append-only: one line per scout run |
| `state/version-notice-state.json` | state root | per-session `loadedAt`, which (plugin, lastUpdated) pairs already got the staleness notice, and, once the global hook is installed, the `loadedVersion` recorded for the self-check handoff; pruned after a week |
| `state/upload-state.json` | state root | opt-in telemetry-upload cursor |
| `state/long-runs/`, `state/allowance/`, `state/step-budget/`, `state/subagent-context/`, `state/subagent-context-claims/` | state root | per-subagent counters, allowance records and notice claims. Since 0.36.12 one detached background process deletes the files older than 7 days, at most once an hour (stamp: `state/subagent-context-prune.stamp`), and the hook path never lists these directories. In the first three (`long-runs`, `allowance`, `step-budget`) a file past 7 days also reads as absent before the sweep reaches it; the event and claim files (`subagent-context`, `subagent-context-claims`) have no such read rule and go only when the sweep runs |
| `state/import-cursors.json` | state root | legacy-import cursors, keyed by source file path |
| `state/migrated.json` | state root | written once, after the first legacy-data import |
| `config/settings.json` | state root | the settings home: plugin option values you chose, read before every other source (see [Settings](#settings)) |
| `config/model-tiers.json` | state root | operator override of the shipped `config/model-tiers.json` in the plugin (optional); a copy at the old top-level place, then one under the plugin data dir, are still honoured as fallbacks |
| `state/agent-types/*.seen` | state root | one marker file per seen unknown agent type (race-free dedup) |
| `memory-vault/` | state root, or `AGENT_COMPANION_VAULT_DIR` when set | the vault repo itself: a separate git repository, see [Memory vault](#memory-vault) |
| `state/memory-vault-sync.lock` | state root | held for the duration of one `memory-vault.mjs sync`; stale after 120s and taken over |
| `state/memory-vault-status.json` | state root | fast-read cache of the vault's last sync outcome, plus a record of every sync ATTEMPT, including the ones turned away before doing any work, which is how a sync that silently stopped running becomes reportable (git history is the source of truth for content, not this file) |
| `migration/backup-<stamp>/...` | state root | verbatim backup of each legacy dir's durable files, taken before the first import |
| `refactor-prompt.md` | plugin data dir | generated when an instruction file is over budget or memory is unreachable |
| `memory-index*.json`, `memory-merge-status-*.json` | plugin data dir | disposable, regenerable memory-search caches |
| `transcript-harvest/` | plugin data dir | human-reviewed transcript digests |

## Install

Installing turns on the hooks. It does **not** schedule the scout: that is a
separate, two-environment step (a desktop scheduled task for the stateful
signals, a claude.ai routine for the web-facing lineup diff). The `setup`
skill walks it: `Run /agent-companion:setup`. The scheduled-task tool cannot set a model, so the setup
ends with a one-line edit of the scout task's `SKILL.md` frontmatter, `model: opus` (an alias, never a full
id); without it the desktop app starts the run on the composer's last-selected model, and the folder effort
pin, which is keyed to one model id, stops applying. The `routine_model_drift` scout signal reports a
scheduled run whose model or effort differs from the task's `model:` line or the folder pin, and tasks with
no `model:` line.

Add the marketplace once per machine, then install:

```bash
claude plugin marketplace add GoodStuffSoftware/agent-templates
```

```bash
claude plugin install agent-companion@agent-templates --scope user
```

**One install per machine: user scope only.** Never install at project or local
scope. A project's tracked `.claude/settings.json` that sets
`enabledPlugins."agent-companion@agent-templates": true` makes Claude Code create
a project-scope record for that repo root and for every worktree; those records
freeze at the version they got and shadow the user install. If a project has that
line, remove it (the user settings already enable the plugin), then remove the
record from `installed_plugins.json`. `node scripts/version.mjs` (`/ac version`)
reports each such record as "should not exist (user scope only)" with its project
path and the settings file to fix, and the daily scout raises
`plugin_project_copy` for them. The version-behind and stale-copy checks read the
user-scope record only.

**Desktop app:** install from the plugin directory UI. It shells out to the same
CLI and reads the same `~/.claude/plugins/` cache, so everything below applies.

**Cloud sessions:** install there too: cloud clones fresh, so it always gets
the current version of `main`.

**Development, without installing** (never self-updates: use only for testing):

```bash
claude --plugin-dir ./plugins/agent-companion
```

### Updating: read this before debugging a "broken" fix

`marketplace add` clones **once and then pins**. An installed plugin does *not*
track `main` on its own. Push a fix and every machine keeps running the old code
until its marketplace cache is refreshed:

```bash
claude plugin marketplace update agent-templates
```

The desktop UI's sync button does the same thing. This bit us on the very first
publish: three install attempts failed against a manifest that had already been
fixed on `main`, because the cache was pinned to the commit before the fix and
the error said nothing about staleness.

**So when a machine shows old behaviour, suspect a stale cache before suspecting
the fix.** Verify what is actually cached rather than assuming:

```bash
git -C ~/.claude/plugins/marketplaces/agent-templates log --oneline -1
```

### Hot-loading into a running session

Skills and hooks load differently, and the difference matters when you are
trying to help an agent that is already mid-task:

- **Skills hot-load on their own.** `audit` and `calibration-scout` become
  available in already-running sessions shortly after install, no restart.
- **Hooks do not.** They are bound at session start, so a session that predates
  the install has no guards, silently, since nothing reports their absence.

Where it is available, bind them into the running session with:

```text
/reload-plugins
```

(`--force` also rebuilds the conversation cache rather than reusing it.) A
long-running agent can then gain the guards without losing its context.

**That command is not available in every environment**: some surfaces report
`/reload-plugins isn't available in this environment`. There, the only way to
arm hooks is to start a new session. Skills still hot-load either way, so an
in-flight agent keeps the diagnostics regardless; it is only the *enforcement*
that waits.

### Global hook: never itself stale

`version_notice`'s own checker lives inside the plugin, so it is bound to
whatever installed-plugin-cache folder a session loaded at startup, same as
every other hook: a stale session runs a stale checker. Installing the
staleness shim as a **user-level** hook fixes that: it runs from a fixed path
(`~/.claude/hooks/agent-companion-staleness.mjs`) that never needs updating,
and re-resolves the currently installed agent-companion fresh on every
invocation instead of running whatever copy this session happened to load.

```bash
node "$AC/scripts/install-global-hooks.mjs"           # install
node "$AC/scripts/install-global-hooks.mjs" --dry-run  # preview, touches nothing
node "$AC/scripts/install-global-hooks.mjs" --uninstall
```

Idempotent, backs up `settings.json` before writing, and once installed the
plugin-registered hook defers to it instead of duplicating the notice (see
`hooks/self-update.mjs` for the handoff). Optional: `version_notice` already
catches most staleness without it, just one `/reload-plugins` (or restart)
behind.

### Six separate stale-state traps

Updating this plugin touches six independent caches, and skipping any one
leaves you running old code **with no error at all**:

| # | Step | Symptom if skipped |
|---|---|---|
| 1 | `claude plugin marketplace update <marketplace>` | installs re-run the old commit; a fix that is already on `main` appears not to work |
| 2 | `claude plugin update <plugin>@<marketplace> --scope user` | cache is current, installed version is not. User scope only: a project- or local-scope record is not updated here and should not exist (`/ac version` lists it) |
| 3 | `/reload-plugins`, or a new session | new version installed, old hooks still bound |
| 4 | check the running session's own age | a session predating the install never had hooks at all |
| 5 | remove and re-add the marketplace on claude.ai | cloud sessions keep loading the previous version's hooks and skills while every local check, `claude plugin list`, the marketplace cache commit, the manifest check, reports the new version |
| 6 | check every copy with `node scripts/version.mjs` (`/ac version`) | the CLI cache is current while the desktop app's own copy (`<desktop data>/rpm/<acct>/<org>/plugin_<id>/`) is still on an older version: desktop Code-tab sessions keep the old hooks and routing, and `installed_plugins.json` looks fine. Fix: disable, then re-enable, agent-companion in the desktop app's plugin manager (not `claude plugin uninstall`), then idle desktop sessions pick up the current copy on their next turn (a session that is mid-turn, after that turn); confirm with `/ac version`. Afterwards the desktop session runs the CLI cache copy, so a later `claude plugin update` covers it. With no desktop copy, desktop sessions already use the CLI cache |

Row 3 needs a caveat: on Claude Code 2.1.280 `/reload-plugins` left agents and hooks stale, so start a fresh session after an install. The install procedure (one user-scope record at the new sha, no project-scope enabling line, auto-update fires only on a session start, never `claude plugin uninstall`) is CONTRIBUTING.md, "Install a release (rules R7 to R10)".

Three traps within the traps: `claude plugin update` needs the **fully qualified**
`plugin@marketplace`: the bare name fails with a misleading *"Plugin not
found"*. `claude plugin details` reads the **cache**, not the installed copy,
so it will happily describe components that are not actually running. And the
local verification commands above cannot see the claude.ai cache at all:
"verified locally" says nothing about what a cloud session is running. A
version bump alone does not invalidate it either; the marketplace has to be
removed and re-added on the claude.ai side.

Verify what is real rather than what is reported:

```bash
git -C ~/.claude/plugins/marketplaces/<marketplace> log --oneline -1
claude plugin list
```

### Verifying it is actually running

After installing or reloading:

```bash
ls ~/.claude/agent-companion/telemetry/
```

Files there mean hooks have fired. A missing or empty directory after real work
means they registered but never ran, which looks exactly like "found no
issues". Confirm with the canary rather than trusting silence:

```bash
node "$AC/scripts/audit.mjs" --only guard-canary
```

## Skills

| Skill | Short form | Answers |
|---|---|---|
| `recommend` | `/ac recommend --type <task-type>` | what should this task run on: model, effort, warrant, reviewer |
| `evaluate` | `/ac evaluate --model <alias> --type <task-type>` | is what is running (or being spawned) right for it: over, under, or fit |
| `routing-table` | `/ac routing` | the current table, rendered from config; `/ac routing set`, `unset`, `show`, `why` and `rollback` manage your routing profile |
| `audit` | `/ac audit --dir <project>` | the composable hygiene audit; `--fix` for the fixable checks |
| `brevity` | `/ac brevity` | is the reporting contract on, for whom, and which layer is winning |
| `standing-rules` | `/ac rules` | which "always do X if Y" rules exist, and whether one would fire on given text |
| `version` | `/ac version` | which agent-companion is running, and whether every installed copy (CLI cache, desktop app copy, marketplace clone) is current |
| (script, no skill) | `/ac settings` | the settings home: `/ac settings list [--all]`, `get <key>`, `set <key> <value>`, `unset <key>`, `where`, `migrate [--dry-run]`; see [Settings](#settings) |
| (script, no skill) | `/ac tier` | which tier each project has (`push`, `risk`, `gates`), assigning one, and the risk floor of a diff: `/ac tier list`, `show`, `set`, `unset`, `floor <base>..<head>` (or `<base>...<head>` from the merge base) |
| `setup` | `/ac setup` | the setup steps on a new machine, both scouts included |
| `calibration-scout` | `/ac scout` | the daily drift scout, run by hand; `/ac scout delta` shows what changed since the last run, what keeps repeating, and how to acknowledge it |
| `model-benchmark` | `/ac benchmark` | re-running the model x effort benchmark: plan, budget, order, fairness, reporting |
| `usage-analysis` | `/ac usage` | yesterday's usage against the baseline, a result explained, a user or project scenario added; zero tokens (see [`docs/USAGE-ANALYSIS.md`](docs/USAGE-ANALYSIS.md)) |

The full form is `/agent-companion:<skill>`. `/ac` is a user-level forwarder
that the setup skill installs from `shims/ac/`; a skill inside a plugin is
always namespaced by the plugin name, so the short form has to live outside it.

## Routines

The skills are the prompt source of record, so a scheduled cloud routine needs
only a one-line prompt, and it updates whenever the plugin does, instead of
drifting in a hand-maintained file the scheduler happens to point at.

| Routine | Cadence | Prompt |
|---|---|---|
| Calibration scout | daily | `Run /agent-companion:calibration-scout` |
| Project audit | weekly, or on demand | `Run /agent-companion:audit for <project path>` |

### Routine pin rule

**All routines are evaluated and pinned.** Every local scheduled task and every cloud routine names an evaluated model in its own definition (an alias, from `/ac recommend` for the routine's job), with its effort set wherever the platform allows. The plugin enforces it when a routine is created or edited:

- **Local tasks.** The desktop app reads only `name`, `description` and `model` from a task's `SKILL.md` frontmatter. Add `model: <alias>` on the line right after `description:`. There is no effort key; effort comes only from the task cwd's `.claude/settings.local.json` (a top-level `effortLevel`, or `modelSettings.<full-id>.effortLevel`, which applies only on that model), so create the task from a folder pinned to the level `/ac recommend` gave (`config/routine-pins.json` lists them), or the run uses the global default effort. The `routine_placement_note` hook says this at create and update, and a PostToolUse check names the exact `SKILL.md` path when a new task has no `model:` line.
- **Cloud routines.** The model lives at `job_config.ccr.session_context.model`; cloud routines have no effort field. A `RemoteTrigger` create or update whose body carries `job_config` without a model is denied; a full pinned id gets a non-blocking note to use the alias. A body with no `job_config` (for example just `enabled`) passes, and an update replaces `job_config` whole, so resend all of it.

The `routine_model_drift` scout signal checks the same pin after the fact.

The daily usage analysis ([`docs/USAGE-ANALYSIS.md`](docs/USAGE-ANALYSIS.md)) runs inside the calibration scout at 04:10 local, as one of the scout's own steps, so it is covered by the scout's pin and needs no pin or scheduled task of its own.

The calibration scout's **local-only** step also drives `memory_vault`'s
`sync` (see [Memory vault](#memory-vault)): no second scheduler was added
for it; it self-gates on the option and is silent when off or unchanged.

The scout is deliberately silent when nothing changed: it reports only on a
real signal, so a daily cadence does not become noise you learn to ignore.
Detection is deterministic (version strings, file hashes, counters); the model
only decides which heavier routine a signal warrants.

## Known limits

- Premium concurrency is **approximated** by a 10-minute rolling window, not by
  tracking live agents. A legitimate burst may need the cap raised rather than
  worked around.
- Token counts are estimated at ~4 chars/token. Fine for a budget alarm, not for
  billing.
- The warrant check is deterministic (it looks for the line). It verifies that a
  justification was *stated*, not that it is *good*: the audit does that.

## License

This plugin is under the [PolyForm Small Business License 1.0.0](LICENSE.md).

- **Free use:** individuals, and companies with "fewer than 100 total individuals working as employees and independent contractors, and less than 1,000,000 USD (2019) total revenue in the prior tax year" (the revenue line is adjusted for inflation as the license describes).
- **Larger organizations** need a commercial license. Contact: see [LICENSE.md](LICENSE.md).

The rest of the agent-templates repo stays MIT.
