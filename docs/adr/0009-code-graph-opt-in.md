# ADR 0009: opt-in code graph through graphify

**Status:** Accepted for a measured trial in one project (2026-12-06)
**Date:** 2026-12-06
**Owner:** agent-companion plugin (`plugins/agent-companion/`)
**Code:** `scripts/code-graph.mjs`; options `code_graph`, `code_graph_projects`, `code_graph_bin`.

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
number is a constant (`STALE_AFTER_MIN`), not an option, until the trial shows it needs tuning. Staleness only says
a refresh is due; a stale graph is still returned by `query`, with the age shown by `status`.

## Project matching

`code_graph_projects` is a comma, semicolon or space separated list. A repo matches when an entry is a case-insensitive
prefix of its root folder's name, or of the main checkout's folder name when the session runs in a linked worktree. No other
per-project option in the plugin matches repos by name (`related_repos` is a name map for a different purpose), so this rule is new
and documented here and in the option text. The trial project's name is set in the operator's own config, not in this repo.

## Consequences

- Off (the default) is free: one option read, nothing else, no output, no telemetry row.
- Telemetry: every status, build, update and query run appends a row to `telemetry/code-graph.jsonl` (`ts`, `action`,
  `repo`, `durationMs`, `outcome`, `session`), the evidence for the trial's keep-or-drop decision.
- Queries print at most `--budget` tokens (budget times 2.4 characters), cutting at a line and saying how much was cut.
- graphify has its own `hook install` and `claude install` commands that write git hooks and project settings. This plugin
  uses neither: it never edits a repo's `.git/hooks`, `CLAUDE.md` or `.claude/settings.json`.
- Not covered here (stage 2): the hooks that nudge a session toward the graph, the README option rows, the changelog.

## Reversal

Set `code_graph` to `off`; delete `<state root>/state/code-graph/`. Nothing else was changed in any repo.
