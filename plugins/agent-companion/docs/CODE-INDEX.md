# Code index and transcript index (0.36.0)

A local index of the definitions and text of your repos, across projects, and of your past session transcripts. An agent asks it one question and gets one short, capped answer, instead of a run of greps and reads. Everything here is **off by default** and costs nothing while off. Row formats are in [TELEMETRY.md](TELEMETRY.md); the saving is listed in [TOKEN-SAVINGS.md](TOKEN-SAVINGS.md).

It replaces the opt-in code graph of 0.32.0 (the graphify tool, options `code_graph*`). The code graph stays through 0.36.0 so its trial can finish, and its removal is planned for a later release. While the code index is on, a repo listed in `code_index_projects` gets no code-graph output: the code index wins there; every other repo behaves as in 0.35.1. The index needs no Python and no separate install.

## Requirements

- Node with the built-in `node:sqlite` module and FTS5 (current Node LTS has both). Without it the index does nothing and every hook passes through.
- Transcripts are compressed with zstd from `node:zlib` when it is there, and with gzip when it is not.
- Tree-sitter grammars for the languages in your repos. They are not shipped; see [Symbols and the parser](#symbols-and-the-parser). Until they are installed, search works on identifiers and file names only.
- `git` on the path.

The store is `code.db` (and `transcripts.db`) under the plugin's state folder, `code-index/`. That folder is outside the plugin folder, so it survives updates and is shared by every installed version. No code text is stored: snippets are read from the working file at query time.

**Keep the store out of file-sync tools.** `transcripts.db` and its `-wal` and `-shm` files hold your session text and are live SQLite files. They sit under `~/.claude/agent-companion/state/code-index/`, and `state/` must stay out of any file-sync tool (Dropbox, OneDrive, rclone and the like). Do not point `AGENT_COMPANION_STATE_DIR` at a synced folder, and do not point it at a folder under `~/.claude` if that folder is synced: a sync tool copying a live database corrupts it and uploads your transcript text.

## Setup

All options default off or empty. Set them with `node scripts/settings.mjs set <option> <value>` or the plugin options.

| Option | Default | What it does |
|---|---|---|
| `code_store` | off | Keeps the store. Infrastructure for the two features below: it injects no text and is never held out. |
| `code_store_roots` | empty | Folders whose git repos and worktrees are indexed (found up to two levels below each). Empty = only the repo the session runs in. |
| `code_store_excludes` | empty | Directories to skip, `dir` (every repo) or `project:dir`. Nested repos are always left out. |
| `transcript_store` | off | Also index finished session transcripts. Needs `code_store`. |
| `transcript_store_keep_days` | 0 | Drop transcript rows older than this. 0 = keep all. |
| `code_index` | off | Turns on the search answers, the session-start line, the spawn line and the shell rewrites below. Needs `code_store`. |
| `code_index_projects` | empty | The repos `code_index` applies to. A repo matches when an entry is a case-insensitive prefix of its folder name, or of the main checkout's folder when you work in a linked worktree. **Unset or empty applies to no repo**: with `code_index` on and this list empty, nothing is added, rewritten or narrowed anywhere. |
| `code_index_budget_tokens` | 1500 | Size cap of one answer, counted at 2.4 characters per token and cut at a line. |
| `code_index_read_narrow` | off | Narrow a whole-file Read to the symbol just searched for. |
| `lesson_recall` | off | Adds anchored memory lessons before an edit. Needs `code_store`. |

`node scripts/code-index.mjs migrate` prints the settings that correspond to your old `code_graph*` values. It writes nothing.

A first setup, for example: `code_store` on, `code_store_roots` set to your development folder, `code_index` on, `code_index_projects` set to the repos you want, then start a session. The session start kicks the first build.

## Symbols and the parser

Definitions, references and outlines come from tree-sitter. The parser is not shipped: a background build downloads it the first time it runs and again only when something is missing.

- **When.** The detached build worker (and a whole-view or refill job) fetches before it parses; a small catch-up after an edit fetches after its own work, never while it holds the store lock. No hook downloads anything and no search waits for a download.
- **What and how big.** The `web-tree-sitter` runtime and one package per language family (JavaScript, TypeScript and TSX, Python, C and C++, C#, Go, Rust, Java), about 17 MB on disk under `<state>/code-index/grammars/`, kept after the first fetch and shared by every version of the plugin. Only the `.wasm` files, the runtime scripts and `queries/tags.scm` are extracted; nothing from a package is run.
- **Pinned hashes.** `config/code-index-grammars.json` pins an exact version and a sha512 hash for each package. A download that does not match its hash is refused and nothing is kept; a folder left half-written by a stopped run does not count as installed.
- **Failures wait.** After a failed try (offline, a bad hash, an error from the registry) the next try waits 10 minutes, then 20, doubling to 6 hours. One download runs at a time across sessions and worktrees. In the meantime the index stays text-only and `search --kind text`, `--kind file` and grep work.
- **Old stores.** Files stored without symbols (built before the parser was installed) are given theirs by a background refill. It starts when a parser is installed and files wait, and also when the parser is missing and files wait (it then downloads it first, once per back-off window; never with the no-download switch). It parses outside the store lock and takes the lock only for each short write of 25 rows, then rests about three times as long as the lock was held, so the lock is taken about a quarter of the time at most and a build or catch-up gets in between. `refill --direct [--minutes N]` runs one now; `grammars --fetch` fetches now.
- **Re-reading stored rows.** When the queries for one language change, the same refill reads that language's stored files again, and no other language's. C++ is the first: from 0.36.21 it stores calls written `Ns::fn()` (also `A::B::fn()`, up to four scopes) and template calls (`make<T>()`, `obj.tmpl<T>()`, `Ns::tmpl<T>()`; casts such as `static_cast<T>(x)` are not calls and are not stored), which earlier versions skipped, so a store built before has no `refs` answer for them. Each row carries the revision of the queries that parsed it (the `+qN` at the end of `content.parser`); a row with a lower number is read again, in the same small batches as above, and its parser changes in the transaction that rewrites it, so a stopped job carries on from the rows. A row written by a newer version is left alone, and an older version never rewrites a parsed row, so two versions sharing one store do not undo each other. A file no live folder holds in its indexed form waits until one does, and no worker starts for it meanwhile. A file that cannot be read again keeps its old symbols and calls and is not tried again until the next revision. If the extra query of a language fails to load, the base query still runs, but its rows are named for the plugin version and read again only under another one. Not stored as calls yet: `Ns::template fn<T>()`, `obj.Base::m()` and operator calls such as `a.operator()(x)`. The status line does not count these rows as unfinished: they already have symbols.
- **How the worker runs.** The resource queue ends every process a job started when the job ends, so a job never starts the next one. A queued job (build, whole-view pass, refill) is started as a small hidden driver that lives outside any lease. The driver runs one slice through the queue, waits for it to exit (lease released, nothing left behind), then starts the next: after a build or whole-view pass the refill, and for a refill the next slice while it makes progress (a slice lasts at most 5 minutes; at most 40 slices, about 3 hours, per start). The driver holds the marker that keeps a second worker from starting; it ends by itself. If a driver is stopped, its slice stops at the next batch, the next start clears the marker that names the dead process, and job files nobody can use are removed. A session start picks the fill up again: when the marker names a dead process, or the driver stopped at its limit with files still waiting, the hook starts the refill at once (it reads two small files and opens no store), whatever the 6 hour sweep wait says. A driver that keeps dying is restarted at most once every 5 minutes.
- **Off switches.** Turn `code_store` off and nothing runs. To keep the index text-only and make no download at all, set `AGENT_COMPANION_GRAMMAR_FETCH_NO_NET=1` in the environment (`0` or unset allows it).
- **What an empty answer says.** An empty `search --kind def`, `--kind refs` or `outline` answer ends with a note when the parser is missing (`symbols are off (parser not installed: <reason>)`), is still filling (`symbols are still filling (N file(s) to go)`) or lacks one language (`no grammar installed yet for <languages>`). Without a note, an empty answer means the name is not defined in the indexed files. `status` shows the same state on one line: `symbols: on | filling | OFF`.
- **The fill note.** The background fill leaves a small note after each run. It asks for a restart at the next session start only while a slice can still do something (a busy lock, a killed driver, a time limit, a parser that did not load). A stored file that no live worktree holds any more (changed, moved, deleted, drive away) is left out: it is filled as soon as a worktree holds that exact file again, it is never marked as tried, and `status` does not count it as "filling".

## The command line

Run as `node scripts/code-index.mjs <command>`.

| Command | What it does |
|---|---|
| `search "<name or words>"` | Search. Options: `--kind def\|refs\|text\|file\|transcript\|memory\|any` (default `any`, which leaves transcripts out), `--scope here\|repo:<key>\|stack:<label>\|all`, `--lang`, `--path <prefix>`, `--budget <tokens>`, `--limit`, `--cursor`, `--json`. |
| `outline <file> [--symbol <name>]` | The symbols of one file, or one symbol's range. |
| `grep <grep args> --orig <base64>` | The target of the shell rewrite. Not meant to be typed. |
| `status [--json]` | State of the index. The first line gives the number of views, when the index was last brought up to date (the newest of a full pass, a smaller update and a sweep) and, as its own figure, when the last full pass ran. The second says whether symbols are on, off or filling; "N to go" counts only files a background fill can still do. `--json` lists the views. |
| `plan [--json]` | The real file and unique-blob counts a build would see (read from git, no content read). |
| `build [--background] [--root <dir>]` | Build the store. Runs through the resource queue, single-flight per set of roots (a queued build of one repo does not stop the first build of another). |
| `view [--root <dir>]` | Ask for the own view of one new worktree (see [New worktrees](#new-worktrees)). The hooks call it; it starts one background job or says why not. |
| `catchup [--cwd <dir>]` | Re-index what changed in one repo (new commits and the dirty list). |
| `sweep [--landed <branch>]` | Drop views of worktrees and branches that landed or were removed. A `--landed` request that meets a busy index lock is kept (3 days) and replayed by the next normal sweep. |
| `gc` | Remove content no view uses, check integrity, apply transcript retention. |
| `ingest --session <id>` or `ingest --backfill` | Add one session's transcript, or all that are missing. |
| `purge --transcripts` | Delete every stored transcript. |
| `anchor <memory.md> --repo <key> --path <p> [--symbol <s>]`, `anchors check`, `anchors suggest <memory.md>...` | Tie a memory lesson to a file or symbol; recheck anchors; suggest anchors from the paths a memory mentions. |
| `stats [--since 7d]` | Telemetry counts, query latency, fallback reasons, store size. |
| `stats --json` | Probe of the transcript store: counts and dates, no file reads. See [Searching transcripts](#searching-transcripts). |
| `migrate` | Print settings derived from `code_graph*`. |

Every `search` answer starts with one line, `index: <repo>@<branch> fresh|partial|stale(<why>)`, and ends with `has_more: no` or `has_more: yes cursor=<c>`. When more than one definition matches a name equally, it prints `ambiguous: N definitions of <name>` and up to five candidates; it never picks one. When there are more than five, the line adds `(5 shown)` and the answer ends with `has_more: yes cursor=<c>`: pass that cursor with `--cursor` to get the rest (page size follows `--limit`). `search --kind transcript` while `transcript_store` is off answers one line saying so and searches nothing; the session-start line names `--kind transcript` only while the store is on. An empty answer says so and names the grep fallback. Identical files across worktrees are one entry, shown as `also in N worktrees`.

### Searching transcripts

`search --kind transcript` takes three filters. They combine with AND and run in the SQL query, so a narrow filter reads only the matching rows.

| Flag | Meaning |
|---|---|
| `--session <id>` | One session, by full id or by a prefix of 8 or more characters. |
| `--since <when>` | Entries at or after an ISO timestamp (`2026-12-01T09:00:00Z`), or within a duration back from now (`90m`, `36h`, `7d`, `2w`). |
| `--cwd <path>` | Sessions whose working directory is this folder or inside it. Case does not matter, and `C:\x\y`, `c:/x/y` and `/c/x/y` are the same path. `c:/x/pro` does not match `c:/x/project`. |

For transcripts, `--cwd` is only a filter; it does not set where the search runs from. When any filter is given, the scope defaults to `all` instead of the current repo, so a session is found whichever repo it ran in. All accounts' transcripts sit in the one store.

With `--session` or `--cwd` the words may be left out (`search "" --kind transcript --session <prefix>`): the answer lists that session's entries, newest first. `--since` alone needs words, so a query never walks the whole store.

Each `--json` hit has the existing fields plus `sessionId`, `cwd`, `timestamp` (ISO) and `transcriptPath` (the `.jsonl` file the entry came from). The snippet is the stored, redacted text.

`stats --json` prints one line and exits 0. It reads counts and metadata from the store and never opens a transcript file.

```json
{"enabled":true,"sessions":212,"rows":9140,"oldest":"2026-09-02T08:11:00.000Z","newest":"2026-12-08T10:02:41.000Z","sizeBytes":48234496,"lastIndexedAt":"2026-12-08T10:02:41.000Z"}
```

`oldest` and `newest` are the first session start and the last session activity. `lastIndexedAt` is the modified time of the newest transcript file indexed. With `transcript_store` off the output is `{"enabled":false}`. With it on and nothing indexed yet, the counts are 0 and the dates are `null`.

The store records the version of the tokenizer that built it (`TOKENIZER_VERSION`, now 2). A store built by an older tokenizer lacks token forms the lookup relies on, so a rewritten grep runs as written (`pass:tokenizer-old`) in each view that has not been rebuilt yet, and the sweep hands those views to the background worker for a whole-view pass. Whether the store is still waiting is derived from its live views, so dropping views never strands it. A view whose pass keeps failing backs off (20 minutes, doubling to a 6 hour cap, cleared on success). Only one such worker is queued or running at a time, and it takes the index lock one view at a time, so a first build or a catch-up is never kept out for the whole pass.

## New worktrees

A worktree made after the build has no view of its own. Until 0.36.20 a search there fell back to the main checkout's copy and said "fresh": in a measured stretch 67 of 81 worker folders never got into the index, and every search in them answered from the wrong files without saying so. Now a new worktree of an indexed repository indexes itself.

- **When it starts.** The first edit in the folder, the first `search` or `outline` in it, or a session start in it asks for the folder's own view. That is one background job for that one folder (a `view` job; the log calls it `wtview`). A folder is asked for at most once per 3 minutes, so a job that failed is tried again after that. Nothing starts for a throwaway review copy, a repository that is not indexed or is excluded, a folder that already has a view, or with `code_store` off.
- **How long it takes.** Measured on a throwaway store of this repository (1,499 indexed files): a worktree at the main checkout's HEAD is searchable about 2 seconds after the job starts, 3 or 8 at once about the same. A worktree 150 commits behind (945 files not yet stored) takes about 5 seconds; 8 of those at once about 7. The job stores new content in short steps of 20 files and lets go of the index lock between steps once it has held it for about a second, so a search or edit elsewhere waits for about a second and one step at most, however many new files the folder has. Measured with 3 new worktrees of 1,000 to 2,000 files at once: the longest single hold was 119 ms, and searches in the main checkout took 160 ms in the middle and 250 ms at most. There is no cap on the number of files and no time budget for the content.
- **The first search waits.** `search` and `outline` in a folder whose job is on its way wait up to 6 seconds, checking the store read-only every 100 ms inside the one process. The wait ends when the view is there (the answer then comes from the folder's own files), when the repository will not get a view, or when the job has ended without one. Set `CODE_INDEX_NEWVIEW_WAIT_MS` to change it: whole milliseconds, `0` turns the wait off, anything above `60000` counts as `60000`. The grep rewrite and the hooks never wait.
- **When it did not get there.** The answer comes from the main checkout's copy and the first line says so: `index: <repo>@<branch> from the main checkout's copy, not this folder (this folder has no index of its own yet)`. The same words are in the `--json` header. A grep in such a folder runs the real grep instead of an index answer. The telemetry row says `from: main-copy` (see [TELEMETRY.md](TELEMETRY.md)).
- **The `building` state.** The job makes the view first, with the state `building`, which every search and sweep ignores, and sets it live in its last write. A half-filled folder never answers as complete. New content is stored together with its file rows in that view, so neither the gc nor an older version's gc deletes it while the job runs or after it stopped. `status` lists live views only.
- **When a job stops.** A job ends on its own after 8 minutes, or when the index lock stays busy for 30 seconds. It leaves the building view and what it stored in place, and the next ask (an edit, the first search, a session start; at most once per 3 minutes) carries on from there: nothing is parsed twice. A building row that nothing asks for again is removed by the gc after a day. The job runs in the index's own job folder, not in the worktree, so deleting the worktree is not blocked while it runs (on Windows a process working inside a folder keeps it from being deleted); a folder deleted meanwhile loses its live view at the next sweep, and a half-built view of it goes with the gc after a day, content included.
- **The log.** `<state>/code-index/build.log` gets one `wtview:` line per job, for example `wtview: <folder> done, 1499 file(s), 12 added; lock held 61 ms in 3 hold(s), longest 40 ms; 0 content row(s) stored before the view`. Other endings: `already has a view`, `stopped (budget | index lock busy); the next ask carries on`, `not indexed (<reason>)` and `failed: <message>`.
- **A job started inside a resource-queue wrapper dies with it.** The queue ends everything a wrapped command started when the command ends. A job started from inside such a command (a search typed in the middle of a wrapped test run, say) is stopped with it. A killed job leaves its marker, and the next ask that finds the marker with a dead process writes one line to `build.log`: `<kind> job was lost: its process <pid> is gone; it did not finish and left no result, the next ask starts it again`. A job that failed writes its own `failed` line, so a lost job and a failed one can be told apart. The next ask, after the 3 minute pause, starts the job again and carries on from what it stored. The hooks and a plain search are not wrapped, so the usual path is not affected.

## What the hooks do

| When | Hook | What |
|---|---|---|
| Session start | `code-store.mjs` | In a new worktree of an indexed repository, asks for the folder's own `view` job (see [New worktrees](#new-worktrees)). Kicks, in the background and at most once per interval, a catch-up (when the repo's HEAD moved), a sweep (6 hours), a gc (7 days) and, with `transcript_store`, an ingest of sessions that ended without a SessionEnd. Starts nothing from a throwaway review copy (a folder under the temp folder named `ac-review-...`): the main checkout's kick covers the same repository, and search from the copy still works. Adds one line (with `code_index`, in a listed repo) that begins `[code-index]` and says: search first, fall back to grep after an empty or ambiguous answer, and for logs, config and files made this session. |
| Subagent spawn | `sg-brief` | Adds a similar one-line `[code-index]` pointer to each brief, for listed repos. |
| Bash `grep`, `rg` | `bash-tail.mjs`, step 1c | Silently rewrites the command to `code-index.mjs grep`, which prints exactly what grep would print, from the candidate files only, and checks each line against the real regex. See the limits below. It also adds `--agent-id <id>` to a `code-index.mjs search` or `outline` call, so the telemetry row names the worker that asked (see [TELEMETRY.md](TELEMETRY.md)). |
| Read (subagents) | `read-cap.mjs` | With `code_index_read_narrow`: a Read with no range of a file over `read_cap_lines`, where the agent searched a symbol defined in that file in its last five searches, becomes a read of that symbol's lines plus three of context. The existing read-cap note names the range. |
| Grep tool | `subagent-context.mjs` | A pattern shaped like a definition (one identifier, or a declaration keyword plus one) gets up to three index definitions as extra context. The Grep call itself is not changed. |
| Edit, Write, MultiEdit, NotebookEdit (before) | `lesson-recall.mjs` | With `lesson_recall`: lessons anchored to the file, symbol anchors containing the edit first, once per file per agent per session, at most 600 characters. An anchor whose code moved on is labelled `[code changed since <rev>]` or `[stale since <rev>]`. |
| Edit, Write, MultiEdit, NotebookEdit (after) | `code-store.mjs` | Appends the path to the repo's dirty list and kicks a catch-up, at most once per 30 seconds per repo. Parsing never runs inside a hook. The first edit in a new worktree also asks for the folder's own view, once per 3 minutes (see [New worktrees](#new-worktrees)). |
| Session end | `code-store.mjs` | With `transcript_store`: kicks `ingest --session <id>`. |
| PR merged; branch landed | `pr-wait.mjs`, `git-brief.mjs` | Kicks `sweep --landed <branch>` so the branch's worktree views are dropped. |

Transcript ingest keeps, for a main session, your typed messages and the assistant's text (not thinking, not tool calls or results); for a subagent, its first message (the brief) and its last (the report). Entries are capped at 64 KB. Sessions are linked to a repo, branch and PR. **Secrets are redacted before they are stored:** every entry passes the plugin's redaction (`redact()` in `hooks/lib/auto-handoff.mjs`, plus bare `key`, `token`, `secret` and `password` assignments with a long value). Anthropic and other `sk-` keys, GitHub tokens (`ghp_`, `gho_`, `ghs_`, `ghu_`, `github_pat_`), AWS key ids (`AKIA`), Google API keys (`AIza`), Slack tokens, JWTs, `Bearer` values, PEM private-key blocks and secret-named assignments become `[redacted]`, so they never appear in a search hit or snippet. Redaction is pattern-based and cannot catch every secret; a secret in a shape it does not know is stored. **Upgrading:** the first writer to open a store built before this fix empties the transcript rows and the code rows (schema 2). The code migration takes the store's write lock, drops the saved directory snapshots and marks every view for a full pass. The index then refills itself from your repos with no manual `build`: the next session start kicks a build for its repo, and each session start after the store has opened kicks a sweep (at most one every 10 minutes while the upgrade is pending, instead of every 6 hours; a view whose pass keeps failing stretches that wait, doubling from 20 minutes up to 6 hours, and it clears on the first success). The sweep hands every other view to one background worker that runs at below-normal priority, one pass at a time and through the resource queue. `grep` uses the real grep in each view until that view has been re-tokenized. A view that can no longer be indexed is marked done (its repo is now excluded) or dropped (its `.git` is gone: only when it is missing, not when it is locked or unreadable), so it never holds that up. A failed or timed-out `git ls-files` is not an exclusion: the view stays unmarked, the failure counts for its backoff, and it is rebuilt next time. A view that is only missing for now (an unplugged drive, a renamed path) keeps the store from being marked current until it is rebuilt or its row is dropped; when the mark is set, content rows no view holds any more are removed with it. While the store is not marked current, a write that reuses a content row rebuilds it unless it is known to be current. A file the pass cannot read or that changes mid-pass is dropped from the view, so the pass finishes. It comes back when the file next changes or at the next whole-view pass (a build, or a sweep that falls back to a full pass); the incremental sweep re-adds it only when its folder changes. `ingest` refills the transcripts from your `.jsonl` files. Until a writer has migrated, read-only code search reports "schema too old" and an old transcripts store is treated as absent. Nothing else holds that data, so nothing is lost. Nothing is uploaded.

Files left out of the index: git-ignored files, files over 1 MB, binaries, archives and media, nested git roots, vendor and build folders (`node_modules`, `vendor`, `dist`, `build`, `Intermediate`, `Binaries` and similar), engine checkouts, files whose names hold secrets (`.env*`, `<name>.env`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.tfvars`, `*.tfstate`, `*.tfstate.backup`, `*.p8`, `*.ppk`, `*.kdbx`, `secrets.yaml`, `secrets.yml`, `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, `.htpasswd`, `.pgpass`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519` (also with a suffix such as `id_rsa_work`, but not their `.pub` files), `*credentials*.json`, `service-account*.json`, also `service_account*` and `serviceAccountKey.json`; a name whose last part before `.json` is example, sample, schema, template, fixture, mock or dummy, such as `service-account.schema.json`, is indexed, and the word elsewhere in the name does not exempt it), and anything in `code_store_excludes`.

## Limits of the shell rewrite

Read these before trusting the saving. A wrong answer is worse than none, so every doubt runs the real command.

- Only a pattern the index can bound is rewritten: a whole-word search (`-w`, or `\b` at both edges) or a fixed string (`-F`) that decomposes into whole identifier tokens, or a plain alternation of identifiers. A plain `grep -rn foo` is a substring search and **passes through** to the real grep. Most real greps look like that, so the rewrite hit rate may be low; the `pass:pattern` rows show it.
- These also pass through: `-A`, `-B`, `-C`, `-v`, `-o`, `--include`, `--exclude`, `-g`, `-t`, several patterns, pipes and redirects, `git grep`, `findstr`, and any operand that is a log, config or lock file.
- PowerShell passes through: the rewrite lives in the Bash path only.
- It does not apply when the repo is not indexed, the index is stale (HEAD moved), or files were edited since the last sync (the dirty list is not empty).
- Output is path-sorted. `rg` orders multi-file output unpredictably, so the order can differ from rg's.
- The shadow check (below) needs a bash it can find. On Windows that means Git Bash at its default install path; without it, rewrites are not checked.
- A grep over a whole repo root usually runs as written: the walk meets `.git` and other folders the index leaves out (`node_modules`, `dist`, ignored files), and an answer that skips them could be wrong, so the rewrite steps aside (`pass:unindexed-in-scope` in the `fallback-exec` rows). The rewrite pays off on a grep scoped to a subfolder or to files the index holds.
- Grep-tool calls are not narrowed. They only get the definition context line.
- Read narrowing is off by default.

## Later

Not built in 0.36.0, and with no option to set; each returns as an option when it is built:

- `code_index_grep_narrow`: narrowing a Grep-tool call to the index's candidate files. A hook can change a tool's input, not which tool runs, so this needs a different route.
- `code_index_callgraph`: a resolved call graph. Until then `refs` answers are name matches, labelled unresolved.
- Lesson recall's third tier: repo-wide lessons tagged with a library found in the file's imports. It needs a library tag in the anchor schema. Recall today has two tiers: symbol anchors that contain the edit, then file anchors.
- A hybrid root scope: for a grep over a whole repo root, the index answers the indexed part and the real grep runs only over the unindexed subtrees.

## How it fails open

Hooks open the store read-only with a 50 ms busy timeout, never load the parser, and start nothing but detached, hidden background runs. Any error, a missing store, an old schema, a missing `node:sqlite` or a locked database ends in no output and the tool call as written. A rewritten grep that cannot be answered runs the original command and logs a `fallback-exec` row. One build runs at a time (a lock file with a time limit), through the resource queue. Switching an option off stops all of it at once; the store stays on disk until you delete it.

## How the saving is measured

- **Holdout.** The plugin's global holdout (`holdout_rate`, default 10%, and `holdout_features`, which lists `code_index` and `lesson_recall` by default) runs a share of sessions with the feature off. It is one rate for every listed feature, not a per-feature rate. A held-out session gets no line, no rewrite and no narrowing; the store itself is still kept up, because `code_store` is never held out.
- **The ledger.** `node scripts/feature-ledger.mjs` compares the two arms. For `code_index` it counts discovery tokens per session: the size of Grep, Glob, Read, search-shaped shell and index results (characters divided by 2.4) plus the feature's own injected text, with a 90% bootstrap over sessions and a split by repo size. For `lesson_recall` it counts rework on edited files that had an anchored lesson: extra edits to the file and failing test or build runs soon after. A feature reads `unproven` until each arm has enough sessions.
- **Use figures.** Each query writes a local telemetry row: kind, `outcome` (`answered`, `ambiguous`, `empty` or `off`), size of the answer in characters and time. No file contents or results are stored. Each automatic grep rewrite writes a hook row and the CLI writes a row for the same command (joined by a short key, never the command text): the size of the index answer, or the reason it fell back. The ledger works out the rest from transcripts, so the hooks pay nothing for it: whether a worker or the main session asked, and the share of queries after which the same agent searched for the same term with Grep, Glob or a shell search within its next five tool calls. `feature-ledger.mjs` prints for `code_index` the uses, the share answered, the share followed by a repeat search and the characters returned. These are counts, not savings: the saving stays `not measured` until the held-out and control arms have enough sessions.
- **Guard rates.** Reported as activity, never as benefit: fallback (a grep on the same term soon after an empty or ambiguous answer), widen (a wider Read of a narrowed file), shadow mismatches, and the pass-through reasons.
- **Shadow checks.** One rewrite in 20 also runs the real grep in the background and compares the two outputs line by line, ignoring order. A `shadow` row records `match` or `mismatch` and how many real lines the index lacked. Two mismatches in 24 hours switch rewrites off for that repo (`pass:shadow-disabled`) until the older one ages out.
- `code-index.mjs stats` prints the raw counts, latency and store size.
