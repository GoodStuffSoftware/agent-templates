# Model routing table

_Generated from `config/model-tiers.json` v9 (updated 2027-01-01) by `scripts/routing-table.mjs`. Do not edit by hand: change the config and regenerate._

For WHY the table is shaped this way (lowest-sufficient tier, effort as a separate lever, reviewer parity, self-review, the consequence floors, trials and per-user profiles, cost basis, and haiku-as-validator), see [`docs/ROUTING-RATIONALE.md`](./ROUTING-RATIONALE.md), a hand-written companion doc (this file is generated and cannot carry hand-written prose).

## Tiers

| Alias | Rank | Premium | Available | Accepts effort | Role |
|---|---|---|---|---|---|
| `haiku` | 1 | no | yes | low, medium, high, xhigh, max | reads, searches, single commands |
| `sonnet` | 2 | no | yes | low, medium, high, xhigh, max | bounded edits, short scripts, multi-file work |
| `opus` | 3 | yes | yes | low, medium, high, xhigh, max | architecture, novel debugging |
| `fable` | 4 | yes | yes | low, medium, high, xhigh, max | not a routing tier: an exception requiring a stated warrant |
| `mythos` | 4 | yes | **no** | low, medium, high, xhigh, max | same tier and treatment as fable, but not available on this account: kept so it classifies correctly if access ever changes |

An unrecognised model is treated as **premium** and flagged: it fails toward the expensive assumption until the table has an entry.

## Effort levels

| Level | Rank | Meaning |
|---|---|---|
| `low` | 1 | skip thinking; reads and single commands |
| `medium` | 2 | light reasoning; bounded edits |
| `high` | 3 | the general sweet spot |
| `xhigh` | 4 | recommended start for agentic work on current top tiers |
| `max` | 5 | reserve for genuinely frontier problems; large cost for small gain |

## Effort ladder (cheapest to dearest)

The same routing grid's (model, effort) pairs, ordered, each mapped to a spawnable generic worker definition under `agents/`, namespaced `agent-companion:<agent>` when spawned from outside this repo. Fable stays outside the ladder as a warranted exception, never a routine destination.

| Rung | Model | Effort | Cache TTL | Spawn as |
|---|---|---|---|---|
| 1 | `haiku` | `medium` | 5m (default) | `agent-companion:ac-haiku` |
| 2 | `sonnet` | `low` | 5m (default) | `agent-companion:ac-sonnet-low` |
| 3 | `sonnet` | `medium` | 5m (default) | `agent-companion:ac-sonnet-medium` |
| 4 | `sonnet` | `high` | 5m (default) | `agent-companion:ac-sonnet-high` |
| 5 | `sonnet` | `xhigh` | 5m (default) | `agent-companion:ac-sonnet-xhigh` |
| 6 | `opus` | `low` | 5m (default) | `agent-companion:ac-opus-low` |
| 7 | `opus` | `medium` | 5m (default) | `agent-companion:ac-opus-medium` |
| 8 | `opus` | `high` | 5m (default) | `agent-companion:ac-opus-high` |
| 9 | `opus` | `xhigh` | 5m (default) | `agent-companion:ac-opus-xhigh` |
| 10 | `opus` | `max` | 5m (default) | `agent-companion:ac-opus-max` |

Every ladder agent's frontmatter carries `disallowedTools`, generated from `ladderTools` in the config (`--sync-agent-descriptions`): `Artifact`, `ArtifactComments`, `ArtifactData`, `ArtifactCheck`, `mcp__visualize`, `mcp__terminal`, `mcp__ccd_session`, `mcp__ccd_turn`, `mcp__ccd_connectors`, `mcp__ccd_directory`, `mcp__ccd_pr`, `mcp__ccd_sidebar`, `mcp__ccd_view`, `mcp__ccd_window`, `mcp__ccd_settings`, `mcp__mcp-registry`, `SuggestPluginInstall` everywhere; `mcp__Claude_Browser`, `mcp__claude-in-chrome`, `mcp__computer-use` on every agent except the browser variants below; `mcp__ccd_session_mgmt` everywhere except `ac-haiku`; `Skill` everywhere except `ac-browser`, `ac-browser-opus`; `Agent` only on `ac-sonnet-low`. They cost tokens at the start of every spawn and were used in few runs. `general-purpose` and the lead keep every tool.

**UI and browser work.** The rungs above have no browser. These variants are not rungs (no number, never an escalation target, never picked by routing); each is one rung's model and effort plus the browser servers. `recommend.mjs --browser` names the one for the routed model.

| Variant | Model | Effort | Same as rung | Spawn as |
|---|---|---|---|---|
| `ac-browser` | `sonnet` | `high` | 4 | `agent-companion:ac-browser` |
| `ac-browser-opus` | `opus` | `medium` | 7 | `agent-companion:ac-browser-opus` |

## Reference models (older pinned ids, not routable)

Non-routable entries for OLDER full/dated model ids, kept only so an agent definition pinned to one of these has its effort validated against what THAT version actually supports, not the current alias tier's (possibly wider) list.

| Key | Display name | Accepts effort | Note |
|---|---|---|---|
| `opus-5-5` | Opus 5.5 | low, medium, high, xhigh, max | Superseded by Opus 5.6, which the `opus` alias resolves to on Claude Code 2.1.354 and later. Same price as 5.6. The alias resolved here on 2.1.280 up to 2.1.353. Name the alias `opus` instead of this id. |
| `opus-5` | Opus 5 | low, medium, high, xhigh, max | Superseded by Opus 5.5, then Opus 5.6. The `opus` alias resolved here on Claude Code < v2.1.280, kept as a reference entry so an agent definition pinned to the dated id (not the alias) still classifies correctly and its effort is validated against what THIS model actually supports, not the current `opus` tier's list. |
| `fable-5` | Fable 5 | low, medium, high, xhigh, max | Superseded by Fable 5.1, then 5.2. Cache-hit pricing is the 0.1x rate, NOT the 0.025x rate of Fable 5.1 and 5.2: do not reuse their cache economics for a definition pinned to this id. |
| `fable-5-1` | Fable 5.1 | low, medium, high, xhigh, max | Superseded by Fable 5.2 ($8/$40, cache hit $0.20; Fable 5.1 pricing row read live 2026-11-27). Kept so a definition pinned to the dated id still classifies as 5.1 with its own price. |
| `opus-4-8` | Opus 4.8 | low, medium, high, xhigh, max | Not validated by this table's effort checks for the thinking-omission hazard (agent definition frontmatter here carries no `thinking` field to check) - flagged as a known gap in the operator's global-doctrine patch, which is kept outside this repo, not silently assumed safe. |
| `opus-4-7` | Opus 4.7 | low, medium, high, xhigh, max | Same thinking-omission caveat as opus-4-8. |
| `opus-4-6` | Opus 4.6 | low, medium, high, max | NO xhigh: this generation stops at max/high/medium/low. An agent definition pinned to this id with effort: xhigh is invalid on this model, not just 'more than needed'; validated via referenceModels, not the current opus tier's effort list. |
| `sonnet-4-6` | Sonnet 4.6 | low, medium, high, max | NO xhigh, same as opus-4-6: validated against this list, not the current sonnet tier's (which does have xhigh). |
| `sonnet-5-5` | Sonnet 5.5 | low, medium, high, xhigh, max | Superseded by Sonnet 5.6, which the `sonnet` alias resolves to on Claude Code 2.1.354 and later. Same price as 5.6. The alias resolved here on 2.1.280 up to 2.1.353. Name the alias `sonnet` instead of this id. |
| `sonnet-5` | Sonnet 5 | low, medium, high, xhigh, max | Superseded by Sonnet 5.5, then Sonnet 5.6 (which the `sonnet` alias resolves to). Cache reads cost $0.20/MTok here against $0.10 on Sonnet 5.5 and 5.6, so a cloud routine or agent definition pinned to this id pays double on reads and never follows the alias. Name the alias `sonnet` instead of this id. |
| `haiku-4-5` | Haiku 4.5 | **none** | Legacy: Haiku 5.5 is the successor and the `haiku` alias resolves to it. Takes no effort parameter. Anthropic listed this model for retirement no sooner than 2026-10-15. Name the alias `haiku` instead of this id. |

## Weight → model (base routing)

| Weight | Model | Effort | Task shape |
|---|---|---|---|
| 1 | `haiku` | `medium` | trivial: single lookup, read, echo |
| 2 | `haiku` | `medium` | simple: one-step transform or search |
| 3 | `sonnet` | `medium` | moderate: bounded multi-step, parse structured output |
| 4 | `sonnet` | `high` | complex: multi-file, cross-referencing, integration |
| 5 | `opus` | `xhigh` | deep: architecture, novel reasoning, migrations |

## Weight × kind → effort (the decision grid)

Weight picks the **model** (capability needed). Kind adjusts the **effort** (how much the answer benefits from search). They are orthogonal.

| Weight | mechanical | bounded | diagnostic | novel-design |
|---|---|---|---|---|
| 1 | `haiku/medium` | `haiku/medium` | `haiku/high` | `haiku/xhigh` |
| 2 | `haiku/medium` | `haiku/medium` | `haiku/high` | `haiku/xhigh` |
| 3 | `sonnet/low` | `sonnet/medium` | `sonnet/high` | `sonnet/xhigh` |
| 4 | `sonnet/medium` | `sonnet/high` | `sonnet/xhigh` | `sonnet/max` |
| 5 | `opus/high` | `opus/xhigh` | `opus/max` | `opus/max` |

| Kind | Δ effort | Examples |
|---|---|---|
| `mechanical` | -1 | a routing table, a rename, a config edit, reformatting, applying a known migration |
| `bounded` | 0 | a feature against a clear spec, a test for known behaviour, a scoped refactor |
| `diagnostic` | +1 | root-causing a failure, a flaky test, an unexplained regression, an adversarial review |
| `novel-design` | +2 | a message bus, a protocol, concurrency or sync/merge logic, a data migration, a security boundary |

A tier effort floor applies after the kind delta: `haiku` never resolves below `medium` in the grid (a lower cell is raised to it), and the same floor applies to a reviewer sized to that tier's writer (a `haiku/low` writer gets a `haiku/medium` reviewer).

## Consequence floors (applied after kind; cannot be undercut)

| Level | Effort floor | Model floor | Triggers |
|---|---|---|---|
| `routine` | n/a | n/a | n/a |
| `elevated` | `high` | n/a | shared config, build or release pipeline, anything other agents depend on, public API shape |
| `critical` | `xhigh` | `opus` | production data writes, migrations, destructive operations, security or permission boundaries, auth, billing or money, secrets and credentials |

Example: a one-line production migration is `mechanical` by kind (effort down) but `critical` by consequence (floor up): the floor wins.

## Reviewer parity

- Reviewer starts at the model of the writer it gates (then the floors below apply): **yes**
- Effort may exceed the writer's: **yes**
- Effort may fall below the writer's: **no**

That parity match is then floored, same as any other route (operator-decided 2026-09-24, see resolveRoute() in hooks/lib/context.mjs): a **critical** review is never sized below `opus`/`xhigh` (F1), never routed to fable, capped to the best available tier that is not one, which still demands its own WARRANT (F2), and refused outright for a writer model outside the tier table, or unavailable with no staged replacement (F4). A per-user routing profile row for a parity type may only raise the resulting minimum effort further; it can never name a model.

**One operator exception (0.31.7), empty as shipped:** `reviewerEffortCap` in the per-user `model-tiers.json` lets an operator size a NON-critical review on one model below its writer's effort (for example opus non-critical reviews at `high` against an `xhigh` writer), optionally scheduled with `activeFrom` and with named writer task types (`exceptWriterTypes`) that keep full parity. A **critical** review ignores it and stays at the F1 floor. It only lowers, never raises a lower writer's effort. Its mirror, `reviewerEffortFloor` (0.31.10), sizes a NON-critical review on one model at LEAST at a given effort (for example sonnet reviews always at `xhigh`, whatever the writer's effort); a floor only raises, takes the same `activeFrom` and `exceptWriterTypes`, and is applied after the cap. The recommender, the spawn guard and the self-review text a spawn appends to a writer's brief (the reviewer rung) all read both.

**At spawn time** a review brief names its writer on a line of its own, next to `TYPE:`, `WRITER: <model>/<effort>` (`opus xhigh` and `opus at xhigh` read the same) or `WRITER: <agent-name>` (a ladder rung or project agent, read from its definition). Example: `TYPE: code-review` + `WRITER: opus/xhigh` is sized to `opus/xhigh`, so spawn `ac-opus-xhigh`. The spawn guard then judges the reviewer against that parity route (the writer's pair after the floors above) in notes only: below it, above it, or on an inherited effort it cannot verify. A reviewer on the parity route's model needs no WARRANT and is not counted by the premium cap. With no WRITER line the guard cannot size a review at all, and says so; a WRITER line with no effort, or an effort it cannot read, is checked on the model alone, and the note says so.

**Live evidence:** operator-local live study, 2026-09-27: 789 real subagent spawns, 2026-09-21 to 09-27: code reviews at xhigh were clean 26/26 vs 18/21 at high (suggestive, p≈0.08), and live xhigh reviews cost in line with pre-trial xhigh reviews (about 1.25x, thin sample) -- what grew under the 2026-09-27 routes was the NUMBER of reviews, not the cost per review. recommend.mjs and evaluate.mjs size a reviewer to the writer (--writer): a writer raised to xhigh (large-refactor, novel-design) gets a reviewer at xhigh or above, so xhigh reviews are not reserved for critical changes. At spawn time a review brief's WRITER line (WRITER: opus/xhigh, or an agent name) lets spawn-guard size the reviewer the same way, judged in notes only, never a deny; with no WRITER line it checks only the critical-change floor (F1).

## Self-review (every writer)

A writer spawned as `bounded-feature`, `integration`, `debug-root-cause`, `large-refactor`, `novel-design`, `critical-change`, `long-autonomous-run` reviews its own work before it returns (it commits, states its change risk (low, mid or high) and applies the project tier's cell for it; when the cell names a reviewer it spawns ONE foreground parity reviewer on its own rung, or the rung the table names for a review of its pair when the operator has set a reviewer effort cap or floor, runs one fix round, and returns the verdict line verbatim), unless its brief carries the line `REVIEW: lead`. The protocol is in the body of `agent-companion:ac-sonnet-high`; on any other ladder rung (a routing profile or a local copy of the table can put a listed type there) the spawn guard appends the same text to the brief. A built-in or project agent does not self-review unless its own definition says so (give it the protocol and the `Agent` tool); until then the lead reviews it.

| Setting | Value |
|---|---|
| Types | `bounded-feature`, `integration`, `debug-root-cause`, `large-refactor`, `novel-design`, `critical-change`, `long-autonomous-run` |
| Fix rounds | 1 (never a second review) |
| Opt-out brief line | `REVIEW: lead` |
| Rungs carrying the protocol | `ac-sonnet-high` |
| Updated | 2026-11-10 |

The protocol text is generated into those rungs' `agents/ac-*.md` bodies from `config/model-tiers.json` `selfReview` by this script (`--sync-agent-descriptions`), and `--check-agent-descriptions` fails when a rung that routes a listed type lacks it, or a rung that no longer does still carries it. A listed type spawned on another ladder rung gets the same text, sized to that rung, appended to its brief by the spawn guard. The protocol tells the writer to open the reviewer's brief with `TYPE: code-review` and `WRITER: <the writer's model>/<effort>`, `ROLE: reviewer` and `RISK: <low|mid|high>`, and to include the lead's brief verbatim (or its path), the branch, sha and diff range, the adversarial instruction, the review file path and a checkout of its own. At spawn time a code-review a subagent spawns with no `WRITER:` line is sized to the caller's own definition (checked against the model it was seen running), a self-reviewing writer that names a `WRITER:` below itself gets a note, a critical-change writer's review is floored by F1, and the spawn guard denies a code-review spawned by an agent that was itself spawned as a code-review: reviewers never spawn reviewers. Whether a reviewer runs at all depends on the change risk the writer states and the project's tier (`/ac tier`): under the default tier a low-risk change lands after unit tests with no reviewer.

The writer lands and verifies its own work (merge, plus the deploy where the repo deploys on merge; the repo's release gates stay); the lead settles the disputed findings the writer returns and spot-checks the review file against the diff. The guard cannot see what the writer puts in its reviewer's brief or how it relays the verdict; the lead can: the reviewer's actual brief is the first user record of its transcript (`<session>/subagents/agent-<reviewer id>.jsonl`), its `spawns.jsonl` row joins to the writer's by `caller_tool_use_id` = the writer row's `tool_use_id`, and the relayed verdict line should match the first line of the review file.

**Why:** Review by risk (0.31.50): this replaces "every change gets ONE separate reviewer" with a review sized by risk. A writer states its change risk (low, mid or high; objective floors by files, changed lines and path kinds, never below the floor) and the project's tier (push, risk or gates; default risk; set per project with `/ac tier`) says what that risk needs: low = unit tests, no reviewer; mid = one reviewer by reading; high = the reviewer reads and then checks the changed behaviour in the running app (push: only a high-risk change gets a reviewer; gates: also one e2e pass per batch and the project's release gates). Why: a review of a low-risk change rarely finds a blocker and costs the same as any other review, so the review budget goes to the changes where a miss is expensive, and e2e runs once per batch and tree instead of once per change. What stays: one review, one fix round, no second review, the reviewer never runs e2e or the full suite. Reverse: set `reviewEveryChange` in the project-tiers file (every "no reviewer" cell becomes one reviewer by reading). Protocol history follows. Operator decision 2026-10-06 (the lean worker shape, so the main session stays unblocked): a change gets ONE separate reviewer at the writer's tier, spawned by the writer (until 0.31.50 every change did, and review only for risky changes was rejected; the risk table above replaces that). A writer of any listed type (the stand-alone writer types; mechanical-edit and subagent-worker are lean workers covered by their lead's review, so listing them would give a change two reviews; read-only types and parity types stay out), whose brief has no `REVIEW: lead` line, commits, spawns ONE parity reviewer in the foreground on its own rung (TYPE: code-review, WRITER: its own model/effort, the lead's brief verbatim, the diff range, the review file path), runs `fixRounds` (one) fix round on blocker and should-fix findings, never re-reviews, LANDS its own work (merge, plus verify the deploy where the repo deploys on merge, and every release gate the repo's CLAUDE.md requires stays), and returns the reviewer's verdict line verbatim, the review path, the post-fix sha and any disputed findings. The lead settles disputed findings and spot-checks the review file. Why: every lead-routed review costs two lead round-trips (spawn reviewer, then resume or re-spawn the writer), each stalling on the lead being free, and the fix round often starts on a cold cache; done by the writer, the fix round runs on its warm cache. Risk: the writer frames its own review; mitigated by the fixed brief the protocol dictates (the lead's brief verbatim, no scoping of the reviewer), the verbatim verdict line, and the lead spot-checking the review file. Cost history: a reviewer costs about 9.85 plan units per spawn on xhigh against 3.78 on opus/medium (2026-10-02 usage review: 172 units in the week when only xhigh writers carried it); 2026-10-02 had narrowed the list to novel-design and critical-change, and 2026-10-06 reverses that narrowing. The protocol text is GENERATED into the body of every agents/ac-*.md rung that is currently the default route for one of these types (scripts/routing-table.mjs --sync-agent-descriptions; --check-agent-descriptions fails on drift), so a routing-table move carries it along; a listed type spawned on any other ladder rung (a routing profile or local override can put it there) gets the same text, sized to that rung, appended to its brief at spawn. hooks/spawn-guard.mjs denies a code-review spawned by an agent that was itself spawned as a code-review (reviewers never spawn reviewers; positive match only). A review that returns no verdict line (the reviewer ran out of context or was cut off) counts as no review (operator, 2026-10-27, after a writer landed a refactor on such a review): the writer does not land or merge, reports "review incomplete" and the lead reviews instead. Reverse: empty `types`, or put `REVIEW: lead` in briefs.

## Task types → routing (the task model list)

Each named task type is a preset over (weight, kind, consequence) and resolves through the same grid. `parity` weight = sized to the writer being reviewed (see Reviewer parity); `inherit` consequence = take the change's consequence. **`--type` is the preferred input over raw `--weight`/`--kind`**: a named type is the only place a measured routing-trial override (below) attaches; resolving by weight/kind alone always uses the plain grid.

| Task type | Weight | Kind | Consequence | Resolves to | What it is |
|---|---|---|---|---|---|
| `explore` | 1 | `mechanical` | `routine` | `haiku/medium` _(trial override)_ | legacy bimodal type (excludes multi-hop research, that is the research type); prefer lookup for a single fact or list, survey for multi-source reading. haiku/medium was adopted 2026-10-19 and settled 2026-11-07 |
| `research` | 3 | `bounded` | `routine` | `sonnet/medium` | multi-source investigation: read, cross-reference and synthesise across files or sources; more than locate-and-report |
| `lookup` | 1 | `mechanical` | `routine` | `haiku/medium` | a single fact or list: where is X, does Z exist; about 12 requests or fewer, no judgement |
| `survey` | 3 | `bounded` | `routine` | `sonnet/medium` | multi-source read and synthesis, roughly 25-60 requests, one summary back; promote to sonnet/high on a snag |
| `bounded-feature-small` | 3 | `bounded` | `routine` | `sonnet/medium` | a feature against a clear spec, 1-2 files, about 25 requests or fewer; if it grows past that, return and re-spawn as bounded-feature |
| `mechanical-edit` | 2 | `mechanical` | `routine` | `sonnet/low` _(trial override)_ | rename, config edit, reformat, apply a known migration recipe (lean worker shape: a Sonnet writer makes edits itself) |
| `bounded-feature` | 3 | `bounded` | `routine` | `sonnet/high` _(trial override)_ | a feature against a clear spec, 1-3 files, known shape |
| `integration` | 4 | `bounded` | `elevated` | `sonnet/high` _(trial override)_ | multi-file, cross-referencing, touches shared config or things other agents depend on |
| `debug-root-cause` | 4 | `diagnostic` | `routine` | `opus/medium` plan leg, then `sonnet/high` write leg _(trial override)_ | a specific failure, unexplained regression, flaky test - the answer exists and must be found |
| `large-refactor` | 5 | `bounded` | `elevated` | `opus/high` plan leg, then `sonnet/high` write leg _(trial override)_ | large-scale refactor across a module or subsystem; the target shape is known, the surface is wide |
| `novel-design` | 5 | `novel-design` | `elevated` | `opus/xhigh` plan leg, then `sonnet/high` write leg _(trial override)_ | a protocol, concurrency or sync/merge logic, a message bus, a new abstraction with no known-good shape |
| `critical-change` | 4 | `bounded` | `critical` | `opus/xhigh` plan leg, then `sonnet/high` write leg | production data, migrations, destructive ops, auth, billing, secrets - regardless of size |
| `code-review` | parity | `diagnostic` | `inherit` | _writer's model, floored to opus/xhigh if critical and never fable; effort ≥ writer_ | adversarial review of a diff; sized to the writer it gates |
| `long-autonomous-run` | 5 | `bounded` | `elevated` | `opus/high` plan leg, then `sonnet/high` write leg _(trial override)_ | an agent session expected to run for hours with minimal supervision |
| `subagent-worker` | 2 | `mechanical` | `routine` | `sonnet/low` _(trial override)_ | a delegated worker doing a bounded, well-specified piece of a larger task (lean worker shape: a Sonnet writer makes edits itself) |
| `verify` | 1 | `mechanical` | `routine` | `sonnet/low` _(trial override)_ | confirm a claim against reality: read a file, check a value, take a screenshot, does X exist/match Y, reports back, changes nothing |
| `operate` | 3 | `bounded` | `routine` | `sonnet/low` _(trial override)_ | execute an ordered procedure or change a live system, even when every individual step looks trivial in isolation |

### Two legs: Opus plans, Sonnet writes (0.31.54)

Two-leg routes (0.31.54): a task type with `legs` is split into a read-only PLAN leg and a WRITE leg. The type's own route (override, trial or grid, floors included) is the plan leg: it stays on Opus and writes <task>-plan.md (the root cause, the design or the plan) and edits nothing, runs no tests, builds or git. `legs.write` is the writer: the work is done by that model and effort (sonnet/high, `ac-sonnet-high`) from the plan file. The self-review protocol therefore lives in the write leg's rung body, not in the Opus rungs. Shipped default, with its environment: operator data of 2026-11-13, where 37% of Opus worker cost was execution calls (edits, tests, builds, git) and long workers averaged 133k tokens of context per call. The plan leg's brief says `ROLE: other` so the spawn guard's Opus-writer rewrite (opus_writer_policy) leaves it on Opus; the write leg says `ROLE: writer` (or fixer). Reverse: remove `legs` from a type, or set opus_writer_policy to allow.

| Task type | Plan leg (read-only, Opus) | Brief | Write leg | Brief |
|---|---|---|---|---|
| `debug-root-cause` | `opus/medium`: root-cause, writes `<task>-plan.md`; finds and proves the cause (evidence, the failing path), then names the fix; edits nothing | `TYPE: debug-root-cause` + `ROLE: other` | `sonnet/high` (`agent-companion:ac-sonnet-high`), works from the plan | `TYPE: debug-root-cause` + `ROLE: writer` (`fixer` for a fix) |
| `large-refactor` | `opus/high`: plan, writes `<task>-plan.md`; reads the surface and writes the target shape, the file order and the risks; edits nothing | `TYPE: large-refactor` + `ROLE: other` | `sonnet/high` (`agent-companion:ac-sonnet-high`), works from the plan | `TYPE: large-refactor` + `ROLE: writer` (`fixer` for a fix) |
| `novel-design` | `opus/xhigh`: design, writes `<task>-plan.md`; works the design through and writes it as a plan the writer can follow; edits nothing | `TYPE: novel-design` + `ROLE: other` | `sonnet/high` (`agent-companion:ac-sonnet-high`), works from the plan | `TYPE: novel-design` + `ROLE: writer` (`fixer` for a fix) |
| `critical-change` | `opus/xhigh`: plan, writes `<task>-plan.md`; writes the change, its checks and its rollback as a plan; edits nothing | `TYPE: critical-change` + `ROLE: other` | `sonnet/high` (`agent-companion:ac-sonnet-high`), works from the plan | `TYPE: critical-change` + `ROLE: writer` (`fixer` for a fix) |
| `long-autonomous-run` | `opus/high`: plan, writes `<task>-plan.md`; breaks the run into steps with a done-test each; edits nothing | `TYPE: long-autonomous-run` + `ROLE: other` | `sonnet/high` (`agent-companion:ac-sonnet-high`), works from the plan | `TYPE: long-autonomous-run` + `ROLE: writer` (`fixer` for a fix) |

<details><summary>Provenance per task type</summary>

- **`explore`**: OFFICIAL choosing-a-model: Haiku for subagent tasks. COMMUNITY consensus: haiku, cost-driven.
- **`research`**: Operator decision 2026-10-13: research was an alias of explore and so landed on the Haiku trial row; leads overrode it to Sonnet, counted as a trial leak. Own route, grid weight 3 (sonnet/medium), no trial override.
- **`lookup`**: Operator decision 2026-10-13 (granularity review): explore was bimodal. Own route, grid weight 1 (haiku/medium), no trial override. explore stays a real type; its haiku/medium row was settled 2026-11-07.
- **`survey`**: Operator decision 2026-10-13 (granularity review). Own route, grid weight 3 (sonnet/medium), no trial override.
- **`bounded-feature-small`**: Operator decision 2026-10-13 (granularity review). Own route, grid weight 3 (sonnet/medium), no trial override; a separate type so small and ordinary work can be measured apart.
- **`mechanical-edit`**: COMMUNITY (Wavect): avoid Fable for tiny fixes, CRUD, renaming, formatting, boilerplate.
- **`bounded-feature`**: OFFICIAL choosing-a-model: Sonnet for everyday code generation and agentic tool use. COMMUNITY: Sonnet 5 delivers near-Opus coding at Sonnet price; escalate to Opus when the spec is incomplete or moves mid-run.
- **`integration`**: Our weight scale. Consequence elevated because shared surfaces are where a mistake costs other people time. UNBENCHMARKED by the 2026-09-23 effort-grid trial itself, but see operatorNote and the ROUTING TRIAL v3 override below.
- **`debug-root-cause`**: COMMUNITY: Sonnet 5 praised first-hand for tracing brownfield failures to root causes rather than patching symptoms. Escalate to Opus when evidence conflicts or constraints are hidden.
- **`large-refactor`**: OFFICIAL choosing-a-model: Opus for large-scale refactoring and complex systems engineering. UNBENCHMARKED by the 2026-09-23 effort-grid trial itself; measured since by the 2026-09-27 architecture-task benchmark and live study -- see operatorNote and the ROUTING TRIAL v3 override below.
- **`novel-design`**: Our kind axis. OFFICIAL: Opus for complex systems engineering. Fable only with a warrant - and per the procedural-discipline finding, first try a brief that carries the verification checklist on Opus. UNBENCHMARKED by the 2026-09-23 effort-grid trial itself; measured since by the 2026-09-27 architecture-task benchmark and live study -- see operatorNote and the ROUTING TRIAL v3 override below.
- **`critical-change`**: Consequence axis (arXiv 2606.04402: consequence is orthogonal to difficulty). The floor raises even a one-line change to opus/xhigh. UNBENCHMARKED, not covered by the 2026-09-23 effort-grid trial; the critical floor (opus/xhigh) stays regardless.
- **`code-review`**: Our reviewer-parity rule. BENCHMARK (CodeRabbit, semi-vendor): review precision tops out ~37% across every model tested and no model wins both precision and recall - so tier choice does not make review sufficient; adversarial framing and a human gate on critical changes still matter. CAVEAT under calibration: one first-hand report (Wavect) found HIGH effort slower AND lower-recall than LOW on review. See calibration. UNBENCHMARKED by the 2026-09-23 effort-grid trial (parity-sized, not a fixed model/effort), routing unchanged.
- **`long-autonomous-run`**: OFFICIAL choosing-a-model: Fable for agent sessions that run for hours. COMMUNITY, first-hand (TheNeuronDaily): management overhead from unrequested inferences grows with autonomy. Warrant required for Fable; Opus/xhigh is the default. UNBENCHMARKED, not covered by the 2026-09-23 effort-grid trial; routing unchanged.
- **`subagent-worker`**: OFFICIAL choosing-a-model: Haiku for subagent tasks. Raise the weight if the piece is not actually bounded.
- **`verify`**: Calibration finding 'haiku validates, it does not OPERATE' (team-orchestration skill; a dated CONTRIBUTIONS_INBOX entry). The defining trait is that nothing changes: the task ends when the answer is read back, not when a step is performed.
- **`operate`**: Calibration finding 'haiku validates, it does not OPERATE' (team-orchestration skill; a dated CONTRIBUTIONS_INBOX entry). A sequence of trivial-looking steps against a live system is not a verify task: ordering mistakes, partial failures, and side effects compound in a way a single read-only check cannot, so this floors at sonnet even though no one step looks hard. Raise weight/consequence further when a step is itself destructive, production-facing, or irreversible (critical-change already covers that).

</details>

### Routing trial (benchmark overrides, not the plain grid)

These task types resolve to a benchmark-backed (model, effort) pair that supersedes their own weight/kind/consequence grid resolution for the trial window below. The override applies only when the type is used as-is: passing an explicit `--weight`/`--kind`/`--consequence` that departs from the type's preset falls back to the plain grid (one equal to the preset restates the type and keeps the trial). Every OTHER task type in the list above is **UNBENCHMARKED** by this trial and keeps its grid-resolved routing unchanged.

| Task type | Trial | Grid would say | Since | Review by | Evidence |
|---|---|---|---|---|---|
| `explore` | `haiku/medium` | `haiku/medium` | 2026-10-02 | n/a | operator-local live study, 2026-09-27: 789 real subagent spawns, 2026-09-21 to 09-27 (real-world cost ratio); cache-read pricing check, 2026-10-02 (Opus 5.5 and Sonnet 5 cache reads cost the same); operator benchmark v1 finding (Sonnet 5 passed every synthetic task at every effort) (2026-10-02) |
| `mechanical-edit` | `sonnet/low` | `haiku/medium` | 2026-10-02 | n/a | operator-local live study, 2026-09-27: 789 real subagent spawns, 2026-09-21 to 09-27 (real-world cost ratio); cache-read pricing check, 2026-10-02 (Opus 5.5 and Sonnet 5 cache reads cost the same); operator benchmark v1 finding (Sonnet 5 passed every synthetic task at every effort) (2026-10-02) |
| `bounded-feature` | `sonnet/high` | `sonnet/medium` | 2026-09-27 | n/a | operator-local routing review, 2026-10-16 (bounded-feature: sonnet/high n=131 effective 3.25 vs opus/medium n=11 effective 6.39) (2026-10-16) |
| `integration` | `sonnet/high` | `sonnet/high` | 2026-09-24 | n/a | operator-local routing review, 2026-10-16 (integration: sonnet/high n=47 effective about 2.34 vs opus/medium n=5 effective 2.93; 0 firm genuine redos of 13 flagged) (2026-10-16) |
| `debug-root-cause` | `opus/medium _(overrides kind delta)_` | `sonnet/xhigh` | 2026-09-27 | n/a | operator-local live study, 2026-09-27: 789 real subagent spawns, 2026-09-21 to 09-27; operator benchmark, hard architecture task and bench/effort-grid results dirs (kept outside this repo); Artificial Analysis Intelligence Index and Terminal-Bench (2026-09-27) |
| `large-refactor` | `opus/high` | `opus/xhigh` | 2026-10-02 | n/a | operator-local plan-usage review, 2026-10-02 (usage-postmortem REPORT.md, Architecture tier): last week's spawns, opus/xhigh 762 plan units at 17.7 per spawn with 21% re-spawned against opus/high 415 units at 16.6 per spawn with 10% re-spawned; critical-change on xhigh n=4 with no re-spawns (2026-10-02) |
| `novel-design` | `opus/xhigh _(overrides kind delta)_` | `opus/max` | 2026-09-27 | n/a | operator-local live study, 2026-09-27: 789 real subagent spawns, 2026-09-21 to 09-27; operator benchmark, subtle-rule architecture task with hidden tests and a blind design judge (kept outside this repo); Artificial Analysis Intelligence Index; operator first-hand observation on Opus vs Sonnet for architecture work (2026-09-27) |
| `long-autonomous-run` | `opus/high` | `opus/xhigh` | 2026-10-02 | n/a | operator-local plan-usage review, 2026-10-02 (usage-postmortem REPORT.md, Architecture tier): last week's spawns, opus/xhigh 762 plan units at 17.7 per spawn with 21% re-spawned against opus/high 415 units at 16.6 per spawn with 10% re-spawned; critical-change on xhigh n=4 with no re-spawns (2026-10-02) |
| `subagent-worker` | `sonnet/low` | `haiku/medium` | 2026-10-02 | n/a | operator-local live study, 2026-09-27: 789 real subagent spawns, 2026-09-21 to 09-27 (real-world cost ratio); cache-read pricing check, 2026-10-02 (Opus 5.5 and Sonnet 5 cache reads cost the same); operator benchmark v1 finding (Sonnet 5 passed every synthetic task at every effort) (2026-10-02) |
| `verify` | `sonnet/low` | `haiku/medium` | 2026-10-02 | n/a | operator-local routing review, 2026-10-16 (verify on haiku: cost pass, quality fail after the 2026-10-09 false report) (2026-10-16) |
| `operate` | `sonnet/low` | `sonnet/medium` | 2026-10-02 | n/a | operator-local live study, 2026-09-27: 789 real subagent spawns, 2026-09-21 to 09-27 (real-world cost ratio); cache-read pricing check, 2026-10-02 (Opus 5.5 and Sonnet 5 cache reads cost the same); operator benchmark v1 finding (Sonnet 5 passed every synthetic task at every effort) (2026-10-02) |

- **`explore`**: SETTLED 2026-11-07 (no longer a trial; the operator adopted haiku/medium as a routing-profile row on 2026-10-19 after the scheduled review: 0 of 11 re-spawned or escalated, about 33% cheaper per spawn than sonnet/low; the 2026-11-07 scout catch-up re-checked it: 83% of explore-type spawns on haiku, 0.157 plan units per haiku spawn against 0.33 for sonnet/low). The original trial v4 rationale follows. Corrected cost (2026-10-02): cache reads cost the same on Opus 5.5 and Sonnet 5 (true on 2026-10-02; since 2026-10-12 Sonnet 5.5 reads at $0.10/MTok, half Opus 5.5's $0.20, so the gap is wider), so opus/low is about 1.2-1.55x Sonnet 5 MEDIUM on the plan (real-world tasks, 789 live spawns, 2026-09-21 to 09-27: 1.05-1.53x at API prices, median 1.28x), and the gap against sonnet/low and haiku is wider. v2's premise that opus/low costs about the same as Sonnet on the plan was wrong. This type only reads or checks and changes nothing, so the cheapest tier that does not cause rework is haiku. Haiku validates; it does not operate, which is why it is limited to reads and checks and does not take the other types here. v1 finding still applies: Haiku was the only model to fail a synthetic task, so a failed check is a re-run, not a silent wrong answer. Updated 2026-10-12: the haiku alias now resolves to Haiku 5.5 (released 2026-10-07), which takes effort; the trial names medium (the model's own default) because an empty effort would floor to low, which Anthropic advises against for agent work. The planned Haiku 4.5 retirement no longer applies to this tier.
- **`mechanical-edit`**: ROUTING TRIAL v4 (operator-approved, 2026-10-02, supersedes v2's opus/low): Corrected cost (2026-10-02): cache reads cost the same on Opus 5.5 and Sonnet 5 (true on 2026-10-02; since 2026-10-12 Sonnet 5.5 reads at $0.10/MTok, half Opus 5.5's $0.20, so the gap is wider), so opus/low is about 1.2-1.55x Sonnet 5 MEDIUM on the plan (real-world tasks, 789 live spawns, 2026-09-21 to 09-27: 1.05-1.53x at API prices, median 1.28x), and the gap against sonnet/low and haiku is wider. v2's premise that opus/low costs about the same as Sonnet on the plan was wrong. This type changes things but is bounded and well specified, and Sonnet 5 passed every synthetic task at every effort, so sonnet/low is the cheapest tier that does not cause rework. Haiku is not used here because it validates but does not operate. Escalate a piece that turns out not to be bounded to a higher weight, not a higher effort.
- **`bounded-feature`**: SETTLED 2026-10-17 on the 2026-10-16 routing review (supersedes the v3 opus/medium trial): over the review window sonnet/high ran n=131 spawns at an effective cost of 3.25 plan units against 6.39 for opus/medium (n=11, 36% flagged for redo) (M, operator-local spawn telemetry). The lead took the review's default, sonnet/high, over sonnet/medium, which was not yet verified by the genuine-redo check. The v3 opus/medium reason (Opus 5.5's low -> medium capability step) is no longer the route's basis.
- **`integration`**: SETTLED 2026-10-17 on the 2026-10-16 routing review (supersedes the v3 opus/medium trial and its F5 waiver): sonnet/high ran n=47 at an effective cost of about 2.34 plan units against 2.93 for opus/medium (n=5), and a hand check of the 13 spawns flagged for redo found no firm genuine redo (M/E, operator-local spawn telemetry; medium confidence, the opus sample is small). sonnet/high meets the elevated-consequence effort floor (F5, high), so no waiver is carried. The earlier operator observation that Sonnet struggles on some architecture work still holds for the architecture-class types that stay on Opus (large-refactor, novel-design, critical-change); integration is shared-surface wiring, not design.
- **`debug-root-cause`**: SETTLED 2026-10-17 on the 2026-10-16 routing review (no longer a trial; the route was set by the operator-approved v3 amendment of 2026-09-27 and held at review; supersedes the 2026-09-23 opus/low): same evidence as bounded-feature. On Artificial Analysis, Opus 5.5's low -> medium step is the largest cheap capability step on its effort ladder (+9 Intelligence Index points; Terminal-Bench 0.31 -> 0.53), and on the hard real architecture benchmark task opus/low passed the hidden tests 2/4 and the blind design judge 1/4. Cost: not measured live for this type -- no opus/low debug-root-cause spawns ran during the trial; the bounded-feature figure (opus/low about $1.29 per spawn, about $1 more at medium) is the nearest proxy. Still an EXPLICIT override of the diagnostic kind's +1 effort bump, not a silent kind change: that bump would put this one rung above bounded-feature (opus/high), and nothing measured supports high over medium for root-causing, so it sits level with bounded-feature at medium. The case for Opus here is capability, not price: real-world tasks put Opus 5.5 low at 1.05-1.53x Sonnet 5 medium at API prices (median 1.28x combined).
- **`large-refactor`**: ROUTING TRIAL v4 (operator-approved, 2026-10-02, supersedes v3's opus/xhigh): on last week's data xhigh cost 17.7 plan units per spawn with 21% re-spawned, against high at 16.6 with 10% re-spawned, so for this type the extra effort bought re-work, not quality. novel-design and critical-change stay on opus/xhigh (critical-change on xhigh: n=4, no re-spawns; novel-design is where the subtle-rule architecture benchmark needed xhigh). opus/high meets the elevated-consequence effort floor (F5), so no waiver is involved. SETTLED 2026-11-07: the 2026-10-30 trial review adopted opus/high as a routing-profile row (n=23, 0 escalations, 0 firm redos, FIX rate 74% at high vs 73% at xhigh, 3.39 plan units per spawn); this override is now the permanent route, no review date.
- **`novel-design`**: SETTLED 2026-10-17 on the 2026-10-16 routing review (no longer a trial; the route was set by the operator-approved v3 amendment of 2026-09-27 and held at review; supersedes v2's opus/high): the plain grid would otherwise resolve this to opus/max (weight 5's xhigh, pushed up two ranks by the novel-design kind's +2 delta, clamped at max) -- not a silent kind change, an explicit decision to stop at xhigh. v2 held this at high because effort scaling on architecture work was unmeasured; it is now measured. On the subtle-rule architecture benchmark task only Opus 5.5 xhigh passed the hidden tests 4/4 (high 2/3, medium 2/3, low 2/4), and it was the only effort perfect on BOTH the hidden tests and the blind design judge (4/4 each; medium and high also passed the judge 3/3). In live use, code reviews at xhigh were clean 26/26 vs 18/21 at high (suggestive, p≈0.08), and when the operator raised churning sessions to xhigh by hand, the churn eased in 3 of 6. Cost: about 2x high per spawn. max is not routed: Artificial Analysis gives it +2 Intelligence Index points over xhigh for 1.73x the cost, and +0 on agentic coding. Model stays opus: architecture and deep technical work stay on Opus (operator-observed 2026-09-23) -- do not route architecture off Opus on benchmark evidence alone.
- **`long-autonomous-run`**: ROUTING TRIAL v4 (operator-approved, 2026-10-02, supersedes the plain grid's opus/xhigh): on last week's data xhigh cost 17.7 plan units per spawn with 21% re-spawned, against high at 16.6 with 10% re-spawned, so for this type the extra effort bought re-work, not quality. novel-design and critical-change stay on opus/xhigh (critical-change on xhigh: n=4, no re-spawns; novel-design is where the subtle-rule architecture benchmark needed xhigh). opus/high meets the elevated-consequence effort floor (F5), so no waiver is involved. SETTLED 2026-11-07: the 2026-11-07 scout catch-up review adopted opus/high as a routing-profile row (n=25 spawns since 10-29, one session: opus/high 18 spawns with 0 re-spawns, opus/xhigh 7 spawns with 2 re-runs; same finding as the large-refactor review). One-session sample: re-open if a second session shows escalations. This override is now the permanent route, no review date.
- **`subagent-worker`**: ROUTING TRIAL v4 (operator-approved, 2026-10-02, supersedes v2's opus/low): Corrected cost (2026-10-02): cache reads cost the same on Opus 5.5 and Sonnet 5 (true on 2026-10-02; since 2026-10-12 Sonnet 5.5 reads at $0.10/MTok, half Opus 5.5's $0.20, so the gap is wider), so opus/low is about 1.2-1.55x Sonnet 5 MEDIUM on the plan (real-world tasks, 789 live spawns, 2026-09-21 to 09-27: 1.05-1.53x at API prices, median 1.28x), and the gap against sonnet/low and haiku is wider. v2's premise that opus/low costs about the same as Sonnet on the plan was wrong. This type changes things but is bounded and well specified, and Sonnet 5 passed every synthetic task at every effort, so sonnet/low is the cheapest tier that does not cause rework. Haiku is not used here because it validates but does not operate. Escalate a piece that turns out not to be bounded to a higher weight, not a higher effort. SETTLED 2026-11-07: the 2026-11-07 scout catch-up review adopted sonnet/low as a routing-profile row (n=15 spawns since 10-02, 1.43 plan units per spawn, no escalation signal; the type is the ac-sonnet-low base default). This override is now the permanent route, no review date.
- **`verify`**: SETTLED 2026-10-17 on the 2026-10-16 routing review (supersedes the v4 haiku/medium trial): the haiku route was cheaper per spawn but failed on quality after a false verify report on 2026-10-09, so a verify that says a thing is true is not safe to leave to the cheapest tier. sonnet/low is the cheapest tier that keeps the answer trustworthy. This type only reads or checks and changes nothing; haiku stays the route for explore and lookup, which locate and report rather than assert.
- **`operate`**: ROUTING TRIAL v4 (operator-approved, 2026-10-02, supersedes v2's opus/low): Corrected cost (2026-10-02): cache reads cost the same on Opus 5.5 and Sonnet 5 (true on 2026-10-02; since 2026-10-12 Sonnet 5.5 reads at $0.10/MTok, half Opus 5.5's $0.20, so the gap is wider), so opus/low is about 1.2-1.55x Sonnet 5 MEDIUM on the plan (real-world tasks, 789 live spawns, 2026-09-21 to 09-27: 1.05-1.53x at API prices, median 1.28x), and the gap against sonnet/low and haiku is wider. v2's premise that opus/low costs about the same as Sonnet on the plan was wrong. This type changes things but is bounded and well specified, and Sonnet 5 passed every synthetic task at every effort, so sonnet/low is the cheapest tier that does not cause rework. Haiku is not used here because it validates but does not operate. Escalate a piece that turns out not to be bounded to a higher weight, not a higher effort.

## Cost drivers

Across this machine's real sessions, CACHE READS are the largest cost bucket -- not output tokens. Reads = context size x number of requests, so TURN COUNT and CONTEXT SIZE drive cost more than output tokens do. The two levers: fewer turns per task (less back-and-forth, more done per tool-call batch), and a smaller stable context (less to re-read on every turn). Cache TTL (`cacheTtl` above) only decides re-read vs re-write pricing AFTER an idle gap -- it does not change how many reads happen or how large each one is, so raising TTL is not a substitute for cutting turns or context.

| Tier | Cache-read price ($/MTok) |
|---|---|
| `haiku` | $0.01 |
| `sonnet` | $0.1 |
| `opus` | $0.2 |
| `fable` | $0.2 |

Cache-hit ($/MTok) rate per tier, read from tiers.*.resolvesTo.pricing.cacheHitPerMTok above -- kept here too as a flat lookup for a reader who wants the number without walking the tier objects. Sonnet 5.5's read price was cut from $0.20 to $0.10 at its launch (checked 2026-10-12), so Opus 5.5 now reads at twice Sonnet's price; against Sonnet 5 it was equal at $0.20. Haiku 5.5 reads at $0.01 up to 100K prompt tokens ($0.05 above). An equal read price never made Opus cost the same as Sonnet: measured 2026-10-06, per call at equal context Opus 5.5 is about 1.9x Sonnet (it writes more output), and its plan weight is about 1.5x per token.

**Plan-usage weighting of cache reads: MEASURED-PARTIAL.** How cache reads weigh against the Max plan's usage window is not published anywhere Anthropic states it, unlike the API dollar rate above. Plan metering of cache READS is roughly API-price-proportional: 40.1M Sonnet 5 cache reads moved the 5-hour usage meter ~2 points (~0.05 pts per 1M reads, range 0.025-0.075). ~3.95M cache WRITES moved it ~4 points, so per token, writes cost roughly 20x what reads do -- the same direction and order of magnitude as the API list-price ratio (~12.5x). Conclusion: cache MISSES (re-writes) are the expensive event on this plan, not reads. The Opus 5.5 vs Sonnet 5 per-read plan-usage ratio is UNMEASURED -- the Opus arm of this experiment hit a harness caching anomaly (separate claude -p processes do not reliably share prompt cache even with byte-identical content, including --resume; see docs/BENCHMARK.md "Caching") before a clean reading could be taken. Do not extrapolate an Opus read weight from the Sonnet figure. (experiment: `cache-read-weight-2026-09-23`)

## What is actually known about `fable`

- OFFICIAL (whats-new-fable-5-1): prefers whole-file rewrites, fewer progress updates, less parallel tool batching. Whole-file rewrites make it a poor fit for scoped or mechanical edits even when a warrant exists.
- OFFICIAL (whats-new-fable-5-1): Fable 5.1 was $10/$50, same as Fable 5, with cache reads at a quarter of the cost; Fable 5.2 is $8/$40 with cache reads $0.20/MTok = 0.025x base input (checked live 2026-11-27, <https://platform.claude.com/docs/en/about-claude/pricing>). A long session with a stable prefix is cheaper than sticker price implies. Verify the number before relying on it. 2026-10-06: Fable's plan weight is UNVERIFIED (the measured data fits about 3x Sonnet, not the 5x its API price ratio suggests); planUsageMultipliers deliberately has no fable entry.
- COMMUNITY, first-hand (Every.to, TheNeuronDaily): "sticks to what you tell it" is CONTESTED. Reports of overshooting explicit limits (1,000 words -> 1,288; 8-12 quotes -> 43, 5 fabricated) and unprompted style decisions. The friction is over-inference, not literalism. Do not route on an adherence claim.
- COMMUNITY, first-hand (dev.to): the gap over Opus/Sonnet is procedural discipline, not intelligence - stating a hypothesis before editing, labelling claims VERIFIED/REASONED/ASSUMED. A brief that carries that checklist closes most of the gap on a cheaper tier, which is exactly what the warrant is meant to make you ask.

## Open calibration questions

Real findings not settled enough to encode as rules. Each names the measurement that would settle it: telemetry answers these, not opinion.

### `reviewer-effort-direction`: open

**Question:** Does a reviewer at HIGHER effort than the writer catch more, or less?

**Tension:** Our rule says effort may exceed and must not drop. One first-hand report (Wavect) found high-effort review slower and lower-recall than low. Willison observed that past high, Fable drafts the deliverable in thinking and rewrites it - double cost, no gain. Against that, the operator-local live study, 2026-09-27: 789 real subagent spawns, 2026-09-21 to 09-27 found code reviews at xhigh clean 26/26 vs 18/21 at high (suggestive, p≈0.08), at a cost per review in line with pre-trial xhigh reviews (about 1.25x, thin sample).

**Measure:** From telemetry: for reviews, compare findings-per-review and post-merge defect rate by reviewer effort relative to writer effort. Needs reviewers to report findings structurally.

### `fable-cache-economics`: open

**Question:** Does Fable 5.2 cache-read pricing make long stable-prefix sessions competitive with Opus?

**Tension:** Official: Fable 5.2 cache reads $0.20/MTok (0.025x; checked live 2026-11-27). Our measured cache hit ratio is ~96%. Fable 5.2 is 2x Opus 5.6 on sticker price ($8/$40 vs $4/$20; Fable 5.1 was 2.5x) - the cache discount has a wider gap to close than it did. At max effort output tokens run ~1.7x Fable 5 - the discount may be eaten by verbosity. 2026-10-06: Fable's plan weight is unverified (the data fits about 3x Sonnet, not 5x), so no plan-unit saving or cost from this discount is established.

**Measure:** From telemetry: per-session cost by model with cache-read share. Compare fable vs opus on sessions of similar turn count.

### `sonnet-vs-opus-at-weight-5`: open

**Question:** Is Sonnet 5 sufficient for some weight-5 work?

**Tension:** Vendor benchmarks put Sonnet 5 above Opus 5 on Terminal-Bench 2.1 and some agentic evals at ~40% less cost. Vendor-run, and an outlier.

**Measure:** From telemetry: escalation rate (a Sonnet spawn re-run at Opus) by task type. If weight-5 bounded work rarely escalates from Sonnet, lower the base.

### `procedural-checklist-vs-tier`: open

**Question:** Does a verification checklist in the brief substitute for a higher tier?

**Tension:** First-hand: teaching Opus/Sonnet the Fable-style checklist (hypothesis before edit, VERIFIED/REASONED/ASSUMED labels) closes most of the gap. If true, many Fable warrants should be declined in favour of a better brief.

**Measure:** From telemetry: warrant acceptance rate, and outcome of warranted Fable spawns vs Opus spawns with a checklist brief on the same task type.
