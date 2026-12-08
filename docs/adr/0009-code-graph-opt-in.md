# ADR 0009: opt-in code graph through graphify

**Status:** Accepted for a measured trial in one project (2026-12-06). Superseded by ADR 0011 (own code index); the code graph stays for its trial and is removed in a later release, see ADR 0011 ruling 4
**Date:** 2026-12-06
**Owner:** agent-companion plugin (`plugins/agent-companion/`)
**Code:** `scripts/code-graph.mjs`, `hooks/lib/code-graph-nudge.mjs` (called from `hooks/subagent-context.mjs` and `hooks/advisory-b.mjs`); options `code_graph`, `code_graph_projects`, `code_graph_bin`, `code_graph_nudge_cap`.

## Context

Agents on a large repo spend many tool calls on grep and file reads to find who calls what. graphify (PyPI `graphifyy`,
Graphify-Labs/graphify, Apache-2.0) builds a graph of a codebase and answers lexical queries against it. The plugin offers
it as an opt-in option, trialled first in one project, with the results measured before any wider use.

Measured on this machine (graphify 0.9.127, a 1,664-code-file repo family):

- `graphify extract <path> --code-only` makes no LLM call and needs no key. A full build took about 90 s and wrote 21 MB
  (graph.json about 17 MB).
- `graphify update <path>` is incremental: 36 s after one changed file, 11 s with no change. Most of the incremental time
  is regenerating the report and html files, not parsing.
- `GRAPHIFY_OUT=<absolute dir>` redirects every output; with it set the repo gained no file. Without it the tool writes
  `graphify-out/` into the repo.
- A query can print more than its `--budget` (6,500 characters against a 2,000-token budget).
- The executable is not on PATH after `pip install --user`.
- The trial repo family has about 15 local clones on this machine.

## Decisions

### (a) One graph per worktree or clone, not one shared per repo

A graph must reflect the code the session is working on. Two clones, or a clone and its agent worktrees, sit on different
commits with different uncommitted edits; a shared graph would answer with the wrong code for all but one of them, and a
wrong answer that looks authoritative costs more than no answer. The graph key is the folder name plus an 8-character hash
of the normalized root path.

Cost accepted: 15 clones are 15 graphs, about 21 MB and one 90 s build each, built only for a clone a session actually
works in (a graph is built on first use, not for every clone). Linked agent worktrees match the project list by their main
checkout's name but get their own graph. Mitigation: the build is queued and low priority (c), and a later release can
prune graphs whose root no longer exists. Sharing was rejected rather than deferred: it saves disk, not correctness.

### (b) Graphs live under the plugin's state dir, never in the repo

`<state root>/state/code-graph/<key>/` holds `out/` (the `GRAPHIFY_OUT` directory, so `out/graph.json`), `state.json`
(`builtAt`, `builtHead`, last attempt), `lock.json` and `build.log`. The repo stays clean: no untracked folder, no
ignore-file edit, nothing for an agent to commit by mistake, and `git status` is unchanged by a build. The state root is
outside the plugin data folder, so a plugin update or reinstall does not discard graphs. Deleting the folder resets
everything; the next run rebuilds.

### (c) Builds and updates never sit on a hook's critical path

A hook only reads config and `state.json` (`isEnabled`, `graphInfo`: no process, measured p95 about 4 ms for both calls).
It may call `startBackground`, which returns at once. The work itself:

- runs in a detached, hidden process (`windowsHide`), whose output goes to `build.log`;
- is single-flight per graph: the worker takes `lock.json` with an exclusive create; a live holder makes every other
  caller print one line and exit 0; a dead pid or a lock over 2 hours old is broken;
- goes through the shared resource queue when it is present (`resource-queue.mjs run --resource box:4 -- <exe> <args>`,
  using the stable launcher, else the plugin's own copy), so a 90 s build waits behind a test run instead of competing with
  it. When the queue is opted out (`RESOURCE_QUEUE=0`) or absent, the exe runs directly at below-normal priority;
- is bounded: the run is killed after 45 minutes.

A first build uses `extract --code-only`; later runs use `update`. A failed run keeps the old graph, records the attempt in
`state.json` (so a hook can back off) and prints one line. Everything fails open.

### (d) Finding the executable

In order: the `code_graph_bin` option; PATH (`graphify.exe`, `.cmd`, `.bat` on Windows, `graphify` elsewhere); the Python user
scripts folders (`%APPDATA%/Python/Python3*/Scripts` and `%LOCALAPPDATA%/Programs/Python/Python3*/Scripts` on Windows, newest
first; `~/.local/bin` and `~/Library/Python/*/bin` elsewhere). An option that points at a missing file falls through to the
next step. A `.mjs`, `.cjs` or `.js` file runs under node (this is also how the tests use a fake exe). Not found is not an
error: one line, exit 0.

### (e) What counts as stale

A graph is stale when there is none, when `HEAD` differs from the commit it was built at, or when it is older than 30
minutes. `HEAD` is read from the `.git` files (loose ref, packed refs, a linked worktree's own gitdir), never by running
git. The age rule exists because uncommitted edits do not move `HEAD`; an update with no change costs 11 s and a queue
slot, so 30 minutes keeps that cost low while a long session still gets a graph within half an hour of its edits. The
number is a constant (`STALE_AFTER_MIN`; the environment variable `CODE_GRAPH_STALE_MIN` replaces it for tests only), not an option, until the trial shows it needs tuning. Staleness only says
a refresh is due; a stale graph is still returned by `query`, with the age shown by `status`.

### (f) The hooks: what runs in every session

Two hook paths read this option in every session; both fail open (a thrown error adds nothing) and both are context only:
nothing is denied and no tool input is changed.

- **SessionStart, lead only** (`hooks/advisory-b.mjs`): while `code_graph` is off the module is not even imported. When on
  and the repo is listed, one line says the graph is ready, building, or graphify was not found. A missing or stale graph
  starts one detached, hidden background run (the only spawn on any hook path), with a 2 minute cooldown between starts
  (`kick.json`) and a 15 minute backoff after a failed run, during which a stale graph is still announced as ready and a
  missing one prints nothing. A resume or compact is a session start, so a graph that went stale by age during a long
  session is refreshed at the next one; there is no mid-session refresh.
- **PreToolUse, lead and subagents** (`hooks/subagent-context.mjs` through `hooks/lib/code-graph-nudge.mjs`): a Grep, Glob,
  grep-like shell command (as the head of a pipeline stage) or Read of a source file gets one context line naming the query
  command, only while a graph exists, at most `code_graph_nudge_cap` times per agent per session (default 3, a starting
  guess to be tuned from the stats follow-up rate), never for a command that already calls `code-graph.mjs`. The per-agent
  counter lives in a small state file, pruned after 7 days. Off, the hook returns after the option read; on but the repo
  not listed, a search tool call loads `code-graph.mjs` and `isEnabled` says no, with no state read and no spawn.
- **Measured** (one machine, in process, 100 samples): a shown nudge p95 about 9 ms, over the cap about 7 ms, a tool that is
  not a search about 0.1 ms. The tests assert each stays under 30 ms.
- A nudge is counted when the hook decides to show it; a later deny from another guard on the same call still spends that
  slot, which slightly understates the follow-up rate. Accepted for the trial.

## Project matching

`code_graph_projects` is a comma, semicolon or space separated list. A repo matches when an entry is a case-insensitive
prefix of its root folder's name, or of the main checkout's folder name when the session runs in a linked worktree. No other
per-project option in the plugin matches repos by name (`related_repos` is a name map for a different purpose), so this rule is new
and documented here and in the option text. The trial project's name is set in the operator's own config, not in this repo.

## Consequences

- Off (the default) is free: one option read, nothing else, no output, no telemetry row.
- Telemetry: every status, build, update and query run, every nudge and every session-start note appends a row to
  `telemetry/code-graph.jsonl` (`ts`, `action`, `repo`, then `durationMs` and `outcome`, or the nudge fields; format in
  `docs/TELEMETRY.md`), the evidence for the trial's keep-or-drop decision; `code-graph.mjs stats` reads it.
- Queries print at most `--budget` tokens (budget times 2.4 characters), cutting at a line and saying how much was cut.
- graphify has its own `hook install` and `claude install` commands that write git hooks and project settings. This plugin
  uses neither: it never edits a repo's `.git/hooks`, `CLAUDE.md` or `.claude/settings.json`.

## Addendum (0.32.2): excludes and the size cap

A trial on one large C++ repo built a 572 MB graph in 20 minutes; graphify refuses graphs over 512 MB
(`GRAPHIFY_MAX_GRAPH_BYTES`), so every query errored. About 94% of the files were a generated SDK dump and nested copies of
the repo itself (worktrees), none of which sessions edit.

- **Option `code_graph_excludes`** (default empty): repo-relative directories to leave out, `dir` or `project:dir`, separated
  by `;` or a line break. **Mechanism:** graphify's `extract --exclude <pattern>` flag, one root-anchored pattern per
  directory. Chosen over the alternatives because it writes nothing into the repo, so a build cannot change `git status`:
  a `.graphifyignore` file (and `--no-gitignore`, which reads it) would be a new untracked file in the working tree, and
  `.git/info/exclude` would edit the repo's git directory. graphify stores the list in the graph's own out directory, which
  is already under the plugin state folder, so `update` reuses it.
- **Automatic excludes.** Before a full build the plugin walks the repo (never from a hook) and excludes every subfolder that
  holds a `.git` file or folder: nested worktrees, submodules, vendored clones. It does not enter one it finds, and skips
  `node_modules`, `.venv`, `venv`, `__pycache__`, bounded to 50,000 directories.
- **A changed list rebuilds once.** The state records the patterns used. When a pattern is new since the last full build, or
  a configured one was dropped, the next run sets the old graph aside and does a full `extract` (an `update` keeps
  graphify's stored list: checked against graphify 0.9.127, where an `update` after an excluded build left a file added
  to the excluded folder out of the graph); a failed build puts the old graph back. A nested repo that disappears, such as
  a removed worktree, does not force a rebuild.
- **Over the cap.** `status`, `query`, the session-start line and the nudge compare `graph.json` with the cap (read the way
  graphify reads it). Over it: `status` warns, `query` does not start graphify, no refresh is started while the excludes are
  unchanged (graphify cannot open the file to update it), the session line says "too large; add excludes", and the nudge says
  "Graph too large; add excludes" once per agent per session and never names the query command.

## Addendum (0.32.2): workspace folders

Measured on one real workspace, about 73% of session working directories were a plain folder holding several repos
(`<workspace>/repos/<repo>`), not a repo, so `findRepoRoot` found nothing, the option check failed and those sessions got no
nudge.

- **Resolution.** When the cwd is not inside a git repo, the plugin walks below it for folders with a `.git` file or folder
  and keeps those whose names match `code_graph_projects` by the same prefix rule (basename, and the main checkout's
  basename for a linked worktree). Depth 2; at most 300 directories examined (a bigger tree is scanned that far and
  flagged capped); hidden folders and `node_modules`-style tool folders skipped; no descent into any repo. The walk is a
  bounded set of `readdir` calls, so a hook pays for it at most once per cache period. Prior art: VS Code's
  `git.repositoryScanMaxDepth` and `git.repositoryScanIgnoredFolders`.
- **Cache.** The result is stored per folder in the plugin state (`code-graph/workspace-<hash>.json`) with the option value it
  was computed for; it is reused for 10 minutes, and ignored at once if the option changed or a cached repo lost its `.git`.
  A repo cloned into the folder therefore shows up within 10 minutes.
- **Nudge.** The workspace nudge names each matched repo and gives its exact `code-graph.mjs query "<term>" --repo <path>`
  command. A Grep, Glob or Bash search whose path lies inside one matched repo points at that repo only. The cap and backoff
  counters are unchanged (counted per agent per session); an over-cap graph still gets stage A's "too large" line.
- **Build kick.** One detached worker, under a workspace lock, builds or updates each matched repo in turn through the
  existing build path, so several repos never build at once; the worker refreshes the lock before each repo. The
  session-start hook stays non-blocking. A nudge or session line names at most 6 repos and counts the rest.
- **CLI.** `--repo <path>` is an alias of `--cwd` and works for `status`, `build`, `update` and `query` from any folder.
  In a workspace folder, `status` lists each matched repo and `query --all` asks each in turn; with one match, `query`
  uses it; with several and no flag it asks for `--repo` or `--all`.

## Reversal

Set `code_graph` to `off`; delete `<state root>/state/code-graph/`. Nothing else was changed in any repo.
