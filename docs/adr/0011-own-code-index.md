# ADR 0011: our own cross-project code index and transcript index, linked to memories

**Status:** Accepted (2026-12-07), release 0.36.0. Supersedes ADR 0009. Decided 2026-12-16: the code graph is removed in 0.36.21 (see [Decision 2026-12-16](#decision-2026-12-16-graphify-removed)). Amended 2026-12-13 for 0.36.20: [new worktrees](#amendment-03620-new-worktrees). The `lesson_recall` part is superseded: it was removed in 0.36.27, and what this record says about it is history.
The 2026-12-17 decision not to build the search hook is superseded by [ADR 0017](0017-code-search-trial.md) (0.36.32).
**Date:** 2026-12-07
**Owner:** agent-companion plugin (`plugins/agent-companion/`)
**Code:** `scripts/code-index.mjs`, `scripts/lib/code-index/*.mjs`, `hooks/code-store.mjs`,
`hooks/lib/code-index-hook.mjs`, `config/code-index-grammars.json`, `config/code-index-queries/`;
rewrite steps in `hooks/bash-tail.mjs`, `hooks/read-cap.mjs`, `hooks/subagent-context.mjs`, `hooks/lib/sg-brief.mjs`; tests
`tests/code-index-*.test.mjs`. Docs: `docs/CODE-INDEX.md`.

## Operator goal

Replace the graphify-based code graph (ADR 0009) with the plugin's own index of code across all projects, plus an index of
past transcripts, linked to memories (lessons), that agents use first for code lookups. Like every feature, it must show a
measurable saving or benefit (ADR 0010).

## Context

- **graphify trial (ADR 0009 and its 0.32.2 addendum).** A graph per worktree cost about 90 s and 21 MB to build; one graph
  reached 572 MB, over the 512 MB cap, after 20 minutes; an update after an edit took 11-36 s. It is per worktree and per
  project, it needs a Python package, and it does not know about transcripts or memories. Agents reached it through nudges,
  so its use depended on agents following them.
- **Corpus on the operator's machine (sizing survey).** Transcripts: 32.8 GB in 24,338 files, 76% of the bytes in subagent
  transcripts. Code: 1,259 git roots, 52.6 GB, inflated by an engine checkout, duplicate SDK worktrees, archives and media.
  Memory: 744 files. The CLI deletes old transcripts on its own schedule, so past conversations are lost unless copied.
- **Open-source survey.** No open-source tool does cross-project code search together with lessons or memories. The closest
  candidates (CBM and CodeGraph, both MIT) index one project at a time; their own measurements trade tokens against answer
  quality (see Alternatives).
- **Hook mechanics (from the 0.34.0 code).** Only one PreToolUse `updatedInput` survives a call, and today each tool has one
  owner: Bash = `bash-tail.mjs`, Read = `read-cap.mjs`, Agent = `spawn-guard.mjs` (`sg-brief`); Grep and Glob have none.
  `updatedInput` can change a tool's input, never which tool runs. `read-cap` already caps subagent Reads at 300 lines.
- **Distribution.** The plugin ships zero npm dependencies and installs as a git copy with no `npm install`. The plugin cache
  on the operator's machine holds 41 version folders, so anything vendored is multiplied 41 times.
- **Runtime.** Node's built-in `node:sqlite` (bundled SQLite 3.54.1 in the current Node) has FTS5 with `contentless_delete=1`,
  and `node:zlib` has zstd; both verified on the operator's machine on 2026-12-07.
- **ADR 0010.** Every feature needs a measurable saving or benefit, and the holdout switches off every boolean option of a held-out
  entry, so an entry's agent-facing switch and the upkeep it depends on must be separate entries.

## Decision

### Operator rulings (decided)

1. **Stack.** `web-tree-sitter` (WASM, no native install) for parsing and `node:sqlite` FTS5 for search. SQLite now; Tantivy
   only if measurements demand it; not zoekt, not DuckDB.
2. **Index only.** FTS tables are contentless (`content=''`): code text stays in the files and snippets are read at query
   time. Tokens are identifier-split words (camelCase, PascalCase, snake_case, kebab, digits, acronyms kept), not trigrams.
3. **Transcripts.** A zstd-compressed copy of user prompts and assistant replies for main sessions; for subagents, the brief
   and the final report only. Old entries can be pruned. Planning estimate 0.7-1.3 GB for the history kept so far, 15-25 MB
   per day.
4. **Code exclusions.** Vendor, engine and SDK copies, archives, media, binaries and files over 1 MB are not indexed. Target
   size: tens to a few hundred MB.
5. **Stack labels** per repo from manifests (`package.json`, `pyproject.toml`, `*.csproj`, `go.mod`, `Cargo.toml`, Gradle or
   Maven, CMake, Unreal project files, game-mod markers); search can filter by label.
6. **Memory anchors** in memory frontmatter: `anchors: [{repo, path, symbol, kind, sig_hash, body_hash, rev}]`. A code change
   marks the memory changed or stale; it never deletes it. Before an edit, lessons anchored to that file are recalled once per
   file per agent per session.
7. **Symbols.** Outline first: definitions, signatures, line ranges. Call and reference names are stored from the first parse,
   so a call graph can be turned on later without a rebuild; whether to turn it on is decided later from the ledger.
8. **Indexing is a program, no LLM.** Initial build through the resource queue; re-index after Edit/Write; git catch-up at
   session start; an mtime check on query; transcripts added at session end.
9. **Content-addressed by git blob OID** (git's own clean filters handle autocrlf; uncommitted edits are hashed the same way).
   Per-worktree views map path to blob. Relationships: repo -> branch or worktree (base commit) -> file -> content -> symbols.
   Search scope: inside a worktree, its view; cross-project, each repo's main view; identical files collapse to "also in N
   worktrees". Transcript links: session -> worktree -> branch -> PR, from `cwd` and `gitBranch`.
10. **Cleanup.** A view is dropped when its merge lands (detected by `pr-wait` and `git-brief landed`), by a session-start sweep
    against `git worktree list`, and by the weekly GC. Branches and worktrees that are merged but still present are listed,
    never removed by the plugin.
11. **Grep (settled 2026-12-07).** Bash `grep` and `rg` commands are rewritten to the index query (`git grep` and `findstr` run as written).
    Grep-tool calls keep running and get the index answer added as context; narrowing a Grep call to the index's candidate
    files is not built in 0.36.0 (listed under "Later" in `docs/CODE-INDEX.md`; no option). Reason: a hook can change a tool's input, not which tool runs,
    so a Grep-tool call cannot become an index query.
12. **Existing memories (settled 2026-12-07).** No existing memory file is edited. Path anchors for existing memories are
    derived at index build time from the paths each file already mentions, and stored in the index only. New lessons carry
    explicit frontmatter anchors.

### Planning decisions

**13. Grammars are fetched, pinned and not vendored.** On first build, grammar tarballs come from registry.npmjs.org, pinned by
    version and sha512 `dist.integrity` in the shipped `config/code-index-grammars.json`. Our own tar reader extracts only
    `*.wasm` and `queries/tags.scm` (no npm, no install scripts), once, under the state root. Only languages present in the
    indexed repos are fetched. Offline or a failed check: that language is indexed by identifiers only and retried next build.
**14. Symbols come from each grammar's `queries/tags.scm`** (the tree-sitter tags convention: `@definition.*`,
    `@reference.call`, `@name`), with small overrides in `config/code-index-queries/`.
**15. CLI, not MCP.** `node code-index.mjs search|outline|grep|status|plan|build|catchup|sweep|gc|ingest|purge|anchor|anchors|
    stats|migrate`. The Bash rewrite needs a command target anyway; every lookup tool in the plugin is already a CLI that briefs
    name; an MCP server adds a process per session, a deferred tool and a new failure mode. Revisit if CLI p95 exceeds 1 s.
**16. Rewrites live inside the hook that already owns `updatedInput` for that tool**, never in a new hook: Bash in
    `bash-tail.mjs`, Read in `read-cap.mjs`, Grep in `subagent-context.mjs` (which takes ownership; Grep had none). A wiring
    test asserts that no second hook emits `updatedInput` for Bash, Read or Grep.
**17. Bash rewrite safety.** Only a pattern that decomposes into whole identifier tokens, in a fresh indexed view, not aimed
    at logs, config or freshly written files, is rewritten. The target prints grep-format lines from candidate files (including
    dirty and unknown files), each verified by the original regex; any doubt runs the original command. One rewrite in 20 also
    runs the real grep in the background (shadow); 2 mismatches in 24 h turn rewrites off for that view. PowerShell passes through.
**18. Read narrowing.** A subagent Read of a long file with no offset or limit, where the file defines a symbol the agent named
    in its last 5 searches, is narrowed to that symbol's range plus 3 lines (capped at `read_cap_lines`), behind
    `code_index_read_narrow`.
**19. Search output** carries a freshness line, a token budget (default 1500), a stateless cursor and `has_more`. When several
    definitions match equally it prints `ambiguous: N definitions` and up to 5 candidates; it never picks one. An empty result
    says so and names the grep fallback.
**20. Registry split** (ADR 0010): `code_index` (token feature: search line, brief line, rewrites, narrowing, transcript
    search), `lesson_recall` (token feature: pre-edit recall), `code_store` (infrastructure: the index upkeep and transcript
    copy, never held out). A held-out session keeps maintaining the index.
**21. Hook rules.** Hooks open SQLite read-only (50 ms busy timeout, fail open), load no WASM, start no process except detached
    hidden kicks (`windowsHide: true`), and add at most 30 ms p95 (asserted in tests, as ADR 0009 did). Parsing never runs in
    a hook. One writer process behind a lock; WAL.
**22. Derived anchors (from ruling 12).** At each build and catch-up, memory text is scanned for paths that resolve to a file in
    an indexed view; each becomes a path-only anchor with origin `derived` in the index's `anchor` table, which gains an
    `origin` column (`frontmatter` | `derived`) in its key. Derived anchors are recomputed, never written back; a frontmatter
    anchor for the same memory and path wins. `code-index.mjs anchors suggest` lists derived anchors read-only.
**23. State lives outside the plugin folder** (`<state root>/state/code-index/`: `code.db`, `transcripts.db`, `grammars/`,
    `dirty/`, `lock.json`), so it survives plugin updates and is shared by all installed versions.

## Alternatives considered

| Option | Why not (or why deferred) |
|---|---|
| Keep graphify (ADR 0009) | Per worktree and per project; 90 s and 21 MB per graph, a graph past the 512 MB cap, 11-36 s updates; Python dependency; no transcripts or memories. |
| CBM (MIT) as a base | Queries one project by default; 17 tools of resident tool text. Its own paper reports about 10x fewer tokens but answer quality 83% against 92% for the baseline. No lessons. |
| CodeGraph (MIT) as a base | No cross-repo search; telemetry on by default; its resident context added about 80% in the survey's measurement. No lessons. |
| zoekt | A Go service to run and keep alive; symbols come from ctags (GPL); trigram indexes are large. Ruled out by the operator. |
| Tantivy | Native addon or separate binary, which the zero-dependency, git-copy install cannot carry. Deferred: revisit only if FTS5 misses latency or quality targets. |
| DuckDB | Native dependency; full-text search is not its strength. Ruled out by the operator. |
| Trigram FTS | Index several times larger; identifier tokens match how agents search for symbols. Ruled out by the operator. |
| Storing code text in FTS | Duplicates every file; contentless FTS plus reading the file (or `git cat-file`) at query time stays small. |
| Vendoring grammar WASM | 10-20 MB in each of 41 version folders (0.4-0.8 GB here), binary blobs in the public repo's history at every grammar bump, binaries in leak sweeps, redistribution of third-party binaries. |
| An MCP server | Extra process per session, deferred tool needing ToolSearch first, a new failure mode; the Bash rewrite needs a CLI target anyway. |
| Denying Grep-tool calls with the index answer | Not silent and costs a denied turn per call; rejected by the operator (ruling 11). |
| Writing anchors into the 744 existing memory files | Edits files the operator owns and needs a vault backup; rejected by the operator (ruling 12) in favour of derived, index-only anchors. |
| A resolved call graph now | Its value is not yet measured; names are stored from the first parse so it can follow with no rebuild. |

Patterns adopted from open source: the tree-sitter tags convention (`tags.scm`, as used by GitHub code navigation and aider's
repo map) for symbol extraction; SQLite FTS5 contentless tables for an index that stores no text; git blob OIDs as content
keys, so identical files across worktrees cost one row.

Links: zoekt <https://github.com/sourcegraph/zoekt>; Tantivy <https://github.com/quickwit-oss/tantivy>;
SQLite FTS5 <https://www.sqlite.org/fts5.html>; tree-sitter <https://github.com/tree-sitter/tree-sitter>;
aider repo map <https://aider.chat/docs/repomap.html>.

## Measurement (how the ledger proves the saving)

| Registry id | Class | Saving or benefit | Holdout |
|---|---|---|---|
| `code_index` | token | Discovery tokens per session, arms compared | mode `off`, rate 0.2 |
| `lesson_recall` | token | Rework on files with anchored lessons, arms compared | mode `off`, rate 0.2 |
| `code_store` | token, infrastructure | none (storage for the two above); disk and CPU reported by `stats` | never held out |

- **`code_index`.** Per session (lead and subagents share the session id), discovery tokens = result characters / 2.4 of Grep,
  Glob, Read, search-shaped Bash or PowerShell (grep, rg, find, git grep, Select-String, ls -R) and code-index calls, plus the
  feature's own injected characters. Because the feature's own text is inside the on-arm's count, the arm difference is already
  net of its cost. Arms are compared by 90% bootstrap over sessions and also reported by repo-size bucket (the survey found the
  win shrinks where grep finds the answer in about 7 calls). Secondary: discovery calls, calls before the first edit.
- **`lesson_recall`.** Per (session, file) with an anchored lesson that was edited: further Edit/Write calls on that file after
  the first, plus failing test or build runs within the next 20 calls, priced by the existing per-call estimator; arms compared.
  Derived anchors (ruling 12) give events from the first period; recall rows carry anchor origin so the ledger can show whether
  derived anchors pay their way.
- **Guard rates** (activity, never a benefit, per ADR 0010): fallback (a grep on the same term within 5 calls after an empty or
  ambiguous answer), widen (a wider Read of a narrowed file within 3 calls), shadow mismatches, pass-through reasons.
- **Status** follows ADR 0010: `proven` needs a 90% lower bound above 0 with at least 10 events; the deprecation rule applies.
- **Telemetry:** `telemetry/code-index.jsonl` rows `line`, `rewrite`, `query`, `outline`, `fallback-exec`, `shadow`, `recall`, `index`,
  `anchor`, `sweep`; counts, sizes and timings only, never transcript or code text. Since 0.36.20 the CLI rows say which worker asked, in which
  folder (a hash) and whether the answer came from the folder's own view or the main checkout's copy (see the amendment). Hook latency comes from the existing
  hook-timing telemetry.

## Rollout

1. The release ships everything off: `code_store`, `transcript_store`, `code_index`, `lesson_recall`. `code-index.mjs migrate`
   printed the equivalent settings from the old `code_graph*` values (removed with the code graph in 0.36.21). The operator turns them on in local config and adds
   `code_index` and `lesson_recall` to the holdout at rate 0.2.
2. `code-index.mjs plan --json` reports real file and unique-blob counts (from `git ls-files -s`, no content read) before the
   first build; the first session start then kicks the queued build and the transcript backfill (newest first).
3. **Default-on** for `code_index` (and `code_store` for repos that sessions run in, not whole roots) only when all hold: one
   full 28-day ledger period `proven` with at least 10 events per arm; no unexplained shadow mismatch in the last 14 days;
   fallback rate at most 15% and widen rate at most 10%; added hook p95 at most 30 ms; store at most 2 GB and initial build at
   most 60 minutes on the operator's machine. `lesson_recall` default-on only when `proven`. The holdout keeps running after.
4. **graphify removal**, deferred from 0.36.0 so the code-graph trial could finish; done in 0.36.21 (see the decision at the end). Plan as written. In 0.36.0 the code graph stays as in 0.35.1
   for every repo not listed in `code_index_projects`, and, while the code index is on (`code_store` and `code_index`), a listed repo gets no code-graph output (the code index wins), checked at both
   hook entry points and in the workspace repo scan; the first-sweep deletion below does not run until removal. When removal lands: delete `scripts/code-graph.mjs`, `hooks/lib/code-graph-nudge.mjs` and their tests;
   remove the advisory and subagent-context hooks' code-graph calls, the `code_graph*` options and the registry entry; ADR 0009
   is marked superseded. At removal the first sweep deletes `<state root>/state/code-graph/` once, quietly (`removeLegacyCodeGraph` in
   `scripts/lib/code-index/sweep.mjs`, marked done in the store's meta); `telemetry/code-graph.jsonl` stays for ledger history. Uninstalling the graphify Python package is the operator's
   choice, not the plugin's.

## Consequences

- **First runtime-fetched third-party code.** Grammar WASM is downloaded at build time. Mitigations: registry.npmjs.org only,
  sha512 pinned in the shipped config, no install scripts, only `.wasm` and `.scm` extracted, a load self-test after fetch.
  The repo stays text-only with zero npm dependencies.
- **Disk.** About 0.9-1.7 GB on the operator's machine: code index 100-350 MB, transcripts 0.7-1.3 GB, grammars 10-20 MB.
  Estimates until `plan` and `stats` measure them; default-on is gated at 2 GB.
- **The transcript store becomes the only copy** of sessions the CLI has since deleted. It holds private text: local only,
  never uploaded or written to telemetry; the weekly GC runs an integrity check, and a corrupt file is renamed aside, never
  deleted; `purge --transcripts` drops it on request; `transcript_store_keep_days` (default 0 = keep all) prunes oldest first.
- **Silent rewrites can hide matches** if the index is stale or the tokenizer misses. Guarded by ruling 17 (whole-token
  patterns, fresh views, regex verification, fallback to the original, shadow sampling with per-view auto-disable) and by the
  fallback and widen rates in the ledger.
- **Requires `node:sqlite`.** Older Node (or an nvm switch to one): the feature detects it, stays off and prints one status line.
- **Existing memory files are never touched;** derived anchors are path-only, so they report a moved or missing path but
  cannot tell a changed symbol from an unchanged one. Symbol-level staleness needs explicit anchors on new lessons.
- **graphify users lost the code graph when removal landed** (0.36.21), until they turn `code_index` on. A `code_graph*` value left in a settings file is ignored without an error.
- **Grep-tool calls are not intercepted;** their saving comes only from added context (and from narrowing once its option is on).

## How to reverse

- **Stop agent-facing effects:** set `code_index` and `lesson_recall` off; takes effect at the next hook call. Narrowing alone:
  `code_index_read_narrow` off.
- **Stop upkeep:** set `code_store` and `transcript_store` off; nothing more is parsed, ingested or swept.
- **Remove data:** delete `<state root>/state/code-index/`. This also deletes the only copy of transcripts the CLI has already
  cleaned up; run it only after deciding those are not needed (or keep a `VACUUM INTO` snapshot first).
- **Bring graphify back (after removal):** revert the graphify-removal commit; its options and registry entry return and its graphs rebuild
  on first use (about 90 s per worktree).

## Amendment 0.36.20: new worktrees

**Problem.** The build indexes the repositories under the configured roots once. A worktree made later had no view, and a search there fell back to the main checkout's copy and reported it as fresh. In a measured stretch 67 of 81 worker folders never got into the index, so most worker searches silently read the wrong files.

**Decision.**

- A new worktree of an indexed repository gets its own view by itself, from one single-folder background job, asked for at the first edit, the first `search` or `outline`, or a session start in the folder, at most once per 3 minutes per folder.
- The first `search` waits up to 4 seconds and `outline` up to 6 (`CODE_INDEX_NEWVIEW_WAIT_MS`, 0 = off, at most 60000). Grep rewrites and hooks never wait.
- An answer given before the view exists says in its first line that it comes from the main checkout's copy.
- The job makes the view first in the `building` state, which searches and sweeps ignore, so a half-filled folder never answers as complete. It stores new content in short steps of 20 files together with its file rows in that view, so no hold of the index lock lasts much longer than a second whatever the number of new files, and no gc deletes content a job has stored. A job that stops (8 minutes, or the lock busy for 30 seconds) is carried on by the next ask, and one that was killed leaves a log line.
- CLI query rows record the worker, the folder hash, the origin of the answer and the wait, so the share of misleading main-copy answers can be counted. The agent id reaches the CLI through the Bash hook (`--agent-id`), because a command's environment carries no agent id.
- `status` stops counting files that no fill can do as "to go", and shows when the index was last brought up to date next to the last full pass.

**Alternatives.** A job at worker spawn: not built; the first edit, search or session start already cover every folder that is used, with no extra hook. Waiting longer than 6 seconds: a slow job would hold a worker back, and the label already makes a late answer honest. Reading the agent id from the environment: Claude Code does not set one.

**Consequences.** A job started from inside a resource-queue wrapper is stopped with the wrapper, leaves a `was lost` line in the build log, and starts again at the next ask. A worktree far behind the main checkout takes seconds, not milliseconds, and its first search may be labelled. Details and measured times are in [CODE-INDEX.md](../../plugins/agent-companion/docs/CODE-INDEX.md#new-worktrees); the fields are in [TELEMETRY.md](../../plugins/agent-companion/docs/TELEMETRY.md).

## Decision 2026-12-16: graphify removed

On 60 unseen names our code search tied graphify on "where is this defined" (31 vs 30), won on file names (9 vs 6), "who uses this" (14 vs 11) and text (16 vs 6), and was 4 to 15 times faster, so the code graph, its options and its nudge are removed in 0.36.21 as item 4 of the rollout says.
