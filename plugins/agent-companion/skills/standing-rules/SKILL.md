---
name: standing-rules
description: Add, inspect, test or disable "always do X if Y" rules a hook re-injects. Use for standing instructions, or when a CLAUDE.md rule keeps getting dropped.
---

# standing-rules: conditional instructions a hook keeps re-applying

A rule written in a document is read once, at the top of a session, and then
competes with everything that follows it. That is why "I have delegation rules
all over and they stop being followed" is a structural complaint, not a
discipline one. A standing rule is re-injected by a hook every time its
condition is met, so it arrives at the moment it is relevant rather than hours
earlier.

Resolve the plugin root first; every command below uses it:

```bash
AC="$(ls -d "$HOME"/.claude/plugins/marketplaces/*/plugins/agent-companion 2>/dev/null | head -1)"
```

## A rule is a condition plus a directive

Two independent conditions, and the split is the design:

- **`when`**: a regex over the *text* of what is happening. Asks "is this turn
  about X?"
- **`gate`**: a *session state* check. Asks "is this session in a state where
  the rule is worth its tokens?"

And a **scope**, which decides what text `when` is tested against and where the
directive lands:

| scope | `when` is tested against | injected into |
|---|---|---|
| `user-prompt` | the prompt you just submitted | the main session, that turn |
| `always` | *(ignored: fires every turn)* | the main session, every turn |
| `session-start` | *(ignored: fires once)* | the main session, at start |
| `spawn` | the brief of an agent being spawned | that subagent's prompt |
| `event-turn` | *(ignored: fires on every event turn)* | the main session, that turn |

An **event turn** is a turn nobody typed: a background worker's result, a message from another session, a side-session or CI event, or a timer's system notification started it. The hook recognises one when the prompt, with the harness's wrapper blocks removed, holds no operator text, and the raw prompt carries a known event wrapper (`task-notification`, `cross-session-message`, `side-sessions-event`, `ci-monitor-event`, or the automated `[SYSTEM NOTIFICATION - NOT USER INPUT]` reminder). A turn where you also typed something is not an event turn, and neither is a plain-text timer prompt. Subagents never get `event-turn` rules. Nothing else can reach these turns: a `user-prompt` rule sees only what you typed, so it reads an event turn as empty.

A rule may carry an optional `thenLater`: its directive for every firing after the first in the same session (the first firing uses `then`). It is meant for `event-turn` rules, where a long first notice and a short reminder after it keep a long unattended job cheap. A rule without it repeats `then`. Set it with `rules.mjs add --scope event-turn --then <text> --then-later <text>` (or `--then-later-file <path>`); `show <id>` prints it.

## Commands

```bash
node "$AC/scripts/rules.mjs" list                    # every rule, built-in and yours
node "$AC/scripts/rules.mjs" show <id>
node "$AC/scripts/rules.mjs" test "some text"        # which rules match it, and the exact injected block
node "$AC/scripts/rules.mjs" test "<task-notification>done</task-notification>" --scope event-turn   # simulate an event turn
node "$AC/scripts/rules.mjs" add --id <id> --scope <scope> --when '<regex>' --then '<directive>'
node "$AC/scripts/rules.mjs" add --id <id> --scope <scope> --when '<regex>' --then-file <path>
node "$AC/scripts/rules.mjs" disable <id>
node "$AC/scripts/rules.mjs" enable <id>
node "$AC/scripts/rules.mjs" remove <id>             # your rules only; a built-in is disabled, not removed
node "$AC/scripts/rules.mjs" budget                  # read-only: session-start block per audience, used / cap, each rule's length
```

`add`, `enable` and `disable` warn (stderr) when the session-start block would drop a rule for length,
naming the rules, the block length and the cap `standing_rules_max_chars`. The edit still goes through.
When rules do not all fit, your own rules keep their place first and built-in rules are the ones dropped; the block keeps the usual order.

`test` is the one to reach for first. A regex that does not fire is the common
failure, and `test` makes it visible without restarting a session.

## Writing a good rule

Write the directive as an instruction to the agent, in the imperative, and make
it specific enough to act on. `--then 'be careful with migrations'` changes
nothing; `--then 'Before editing a migration, print the current schema version
and state which direction the migration runs.'` does.

Scope it as narrowly as it will go. `user-prompt` with a real `when` costs
nothing on the turns it does not match. `always` is paid on every single turn of
every session. The CLI warns when you add one, and only one rule ships with
that scope (see `delegate-reminder` below, which is gated).

Match on the words you actually use, not the words you would use in
documentation. `--when 'deploy|ship it|push to prod'` beats `--when
'deployment'`.

## Built-in rules

| id | scope | fires when |
|---|---|---|
| `copyable-prompt` | `user-prompt` | you ask for a prompt (it requires the answer to contain the whole prompt in one fenced block, with commentary kept outside the fence) |
| `knowledge-check-howto` | `user-prompt` | you ask how to set something up or for steps (narrow pattern), while `knowledge_check` is on: the lead reads the current official docs first and says the date it checked |
| `lead-brevity` | `session-start` | every session, while brevity is globally on: report at outcome level, blockers in full, detail to files |
| `delegate-first` | `session-start` | every session: the orchestrator rules, restated where they are read |
| `delegate-reminder` | `always` | **only once this session has actually drifted** (see below) |
| `agent-brevity` | `spawn` | disabled; it exists so `list` shows you the spawn scope is available |
| `poll-guard-doctrine` | `session-start` | every session: one completion wait, never per-item wakes (cache-advisor guard b, `hooks/poll-guard.mjs`) |
| `event-turn-quiet` | `event-turn` | on every event turn, on by default: the agent updates its task list instead of writing a report, writes at most one line and only for something new, and keeps working. The first firing in a session injects the full text, later ones a short reminder (`thenLater`). Disable with `disable event-turn-quiet` |
| `pr-wait-hint` | `session-start` | every session, while the `pr_wait` option is on: one line pointing at `scripts/pr-wait.mjs` (README "PR and CI wait"); `standing_rules: false` removes it too |
| `cloud-test-lead` | `session-start` | the lead, only while the gate `cloud-test-runners` is open (the private registry `config/cloud-test-runners.json` lists a trigger for the repo of the session cwd, read from the git config origin, a worktree counting as its main repo; a missing, empty or corrupt file, or a cwd outside a checkout, closes it at session start; the handling record opens on a turn carrying a worker's CLOUD-TEST line): how to handle a worker's `CLOUD-TEST: <branch> <sha40> [suite]` line, in two short lines |
| `cloud-test-worker` | `spawn` | the same per-repo gate (the spawner cwd decides; from a cwd outside every registered repo the brief decides: it must name a registered repo by owner/repo slug or a path segment equal to the repo name; a repo with no runner never fires), and a brief that runs tests (`npm test`, `npm run test`, vitest, jest, pytest, e2e, "test suite", "run the tests", a full or regression test): when the repo has a cloud runner and the worker needs a full regression test, it commits, pushes, sends the lead `CLOUD-TEST: <branch> <sha40> [suite]` and waits for the reply instead of running the full suite locally; the result is committed onto the tested branch and the worker merges it (`git pull --no-rebase`) |
| `lead-effort-check` | `session-start` | disabled by default (enable with `{"id":"lead-effort-check","enabled":true}`): an orchestrating session below xhigh states its effort once in its first report and that orchestration is tuned for xhigh, then continues; it never asks and never waits (the lead cannot self-set; the operator uses the app's effort control); silent at xhigh or above |

Disable any of them by id (`disable copyable-prompt`): they are never removed,
so a plugin update can still improve their wording while your choice stands.

### `delegate-reminder`, and why it is gated

This is the rule that answers "the delegation rules get ignored". Its gate is
`delegation-drift`: it is satisfied only once `delegation-guard` has actually
caught this session running execution work on the main thread (it fired, in
`warn` or `block`, at `delegation_threshold` execution-class calls in a row;
`off` never fires, so the rule stays silent). Until then it injects nothing at
all. After each firing it is injected once, on the next prompt, and then stays
silent until the guard fires again (the gate compares the session's `fired`
count with the reminders already sent).

A constant reminder is a tax everyone learns to skim. An adaptive one arrives
exactly when it has been earned, and again each time the behaviour recurs.
That is a shape a document cannot have.

## Where rules live

`~/.claude/agent-companion/config/standing-rules.json`, user-authored config,
deliberately separate from the plugin's derived `state/` and `telemetry/`
directories, which are safe to delete. Only your additions and overrides are
written; built-ins stay in code.

The CLI edits the file in place and keeps every field it does not own; if the
existing file is not valid JSON with a top-level `rules` array, add, enable,
disable and remove refuse to write and leave it untouched (fix or remove it,
then retry).

A malformed file never breaks a turn: bad JSON, an unknown scope, a missing
directive, an uncompilable regex: each entry is dropped and the rest still
work. A pattern never stops a rule: there is no length limit on a `when` or `after.when`, and a slow one is not refused. Only a `when` that does not compile keeps the rule off (it says why), and `rules.mjs add` and `enable` refuse to save one, naming the field. A pattern that compiles but is slow on adversarial input (such as `(a+)+$`, on short or on long input) stays on and is marked time-limited. It is classified lazily, only when about to be evaluated: a static check clears most patterns, the rest get a trial whose verdict is cached once per machine. Each match then runs under a 50 ms cap and a 1 s evaluation-only budget per hook run, a timeout counts as no match and writes a row to `telemetry/regex-timeouts.jsonl`. `rules.mjs list`, `show` and `test` print `off (invalid: ...)` for a hand-edited non-compiling pattern and `[time-limited]` for a slow one; `rules.mjs lint` lists the first as a failure (exit 1) and the second as a warning, and session start tells the main session in one line about the first; the same covers an `after.when` overlay and knowledge records.

## Scheduling a rule or a routing row (`activeFrom`, 0.31.7)

A rule in `standing-rules.json`, a row in the routing profile, or a
`reviewerEffortCap` or `reviewerEffortFloor` entry in the per-user `model-tiers.json` may carry
`activeFrom`: a zoned UTC timestamp (`"2026-10-12T08:00:00Z"`) or a change id
looked up in `~/.claude/agent-companion/config/rollout.json` (a file at the old
place, `~/.claude/agent-companion/rollout.json`, still works when there is no
`config/` copy), one shared schedule of the form `{"<change-id>": "<ISO UTC timestamp>"}` (shared with the subagent
context ceiling). A timestamp is UTC: `Z`, an offset, or no zone (read as UTC);
an impossible date such as `2026-02-31` does not parse. Nothing needs to flip
it: the check is made each time the config is read.

- **Write a scheduled change as the current behaviour plus an `after`
  overlay**, so a copy of the plugin that ignores both keys (the CLI cache, the
  desktop copy and the marketplace clone can differ in version) keeps today's
  behaviour instead of switching early. A rule: `after` may carry `enabled`,
  `then`, `when`, `gate`; a NEW rule is
  `{"enabled": false, "activeFrom": "<id>", "after": {"enabled": true}, ...}`.
  A profile row: `after` may carry any row field (`model`, `effort`, `cacheTtl`,
  `state`); an overlay that would make the row unusable is not applied and the
  stored row stays.
- Without `after`: a rule is OFF until the moment and ON from it; a profile row
  does not exist until the moment. An older plugin ignores `activeFrom`, so use
  this form only when every installed copy is current. An older `rules` CLI also
  drops both keys when it rewrites the file.
- An id the schedule does not name, a missing or unreadable `rollout.json`, or a
  value that does not parse counts as not yet reached. A rule whose `activeFrom`
  is present but unusable (a number, an empty string) is held off. No
  `activeFrom` (or `null`) means active.
- `rules list` shows each rule's state right now, plus `activeFrom=<x>(+after)`.

## Related

- `/agent-companion:brevity`: the reporting contract on spawned agents, and the
  feature `lead-brevity` and `delegate-reminder` coordinate with.
