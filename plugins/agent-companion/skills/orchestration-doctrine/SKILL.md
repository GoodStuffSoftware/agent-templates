---
name: orchestration-doctrine
description: Lead doctrine for delegating to workers. Use before briefing or sizing a worker, picking a write target, batching a release, finishing a task, or recovering a silent worker.
---

# Orchestration doctrine

Generic lead judgement that no hook delivers. Hooks run whether or not this is read, so it does not restate them. Long forms are in `references/`, opened on demand.

## 0. Already enforced by plugin hooks: do not restate in briefs

- `spawn-guard`: explicit model, unique name, premium fan-out cap and warrant, routing-table fit.
- `ladder-check`: the worker ladder is intact at session start.
- `delegation-guard`: the main thread's execution work (reads, edits, shell) is counted and nudged to a worker.
- `resume-guard` and `poll-guard`: resuming a cold worker, polling wakes.
- `standing-rules` and `subagent-brevity`: reporting contract, writer and reviewer clauses, first-action clause, leg-finish clause.
- `scope-tripwire`: a helper writing files its brief does not name.
- `review-verdict`: reviewer verdict shape.

If a hook and this file disagree, the hook is what runs: fix this file. If a hook is switched off, its rule is yours again.

## 1. What to delegate, what the lead keeps

- The lead plans, interprets, decides and briefs. Reads, searches, shell, tests and self-contained edits go to workers.
- Explore before planning; plan anything over two files. A short read allowance is a ceiling for unavoidable reads, not a budget; "quick" is not exempt.
- Never quietly absorb a blocked worker's job into the lead: respawn with a tighter brief, escalate, or restart.
- Bookkeeping (state files, notes, decision logs) goes in one batch to a scribe worker at each phase boundary.
- State requirements, constraints and acceptance criteria in a brief, not your conclusion. Precedent is evidence to doubt. For a forbidden reflex, name the replacement.
- Before shutting a worker down, verify its output works at runtime; lint plus a commit is not enough.

## 2. Sizing and chaining

- A worker gets about 15 minutes and under about 150K tokens of context: a limit, not an estimate. More than about four deliverables, or code plus build plus review, is split into chained stages, each handing the next a file.
- Running out of steps is a sizing failure, not a worker failure. A "partial, handoff" report gets a fresh same-rung continuation reading the handoff file.
- Batch light tasks into one worker. Many small changes to one repo are one worker and one release, not many.
- Continue a worker only while its cache is warm and the follow-up is short; otherwise spawn fresh from a file.

## 3. One writer per task

One writer owns a task end to end: build, test, fix review findings, land. No separate fixer or lander. A reviewer is a different agent from the writer and never works in the writer's tree. A "done" report is a checkpoint; only the lead closing the task releases its worktree.

## 4. Write targets

Decide the write target before spawning and put it in the first brief; never redirect mid-flight. Same-repo writers get an isolated worktree and their own new branch; one tree, one agent. Never brief a shell fallback for a refused Write: a refusal means the target is wrong, so the worker stops and reports. Detail: `references/write-targets.md`.

## 5. Batched releases

One release branch for a body of work. Legs push only there, each briefed `REVIEW: lead`. No per-leg full suite, E2E or reviewer. The lead does ONE whole-diff review, then hands ONE worker the fix round and the landing; that worker runs the full suite and E2E once. Chunking a body of work into separately landed pieces is the operator's call, not yours. Detail: `references/batched-releases.md`.

## 6. Finishing and decisions

- Run to the end state, then report. "Deployed" means the live version changed and you checked; "merged" means the sha is on the target; "pushed" means the remote ref matches local HEAD.
- Backgrounding a job and ending the turn is a stall. Stay on it or read its log when the time passes.
- A decision the operator would normally settle while away: take the best reversible default, log it (choice, alternatives, why, how to reverse), keep working.
- Stop only for a credential or approval only the operator can supply, an irreversible or destructive act outside standing authorization, real-money spend, an outward-facing send, or a default that is unsafe.
- Read the code before asking a question; answer it yourself before listing it. Detail: `references/finishing-and-decisions.md`.

## 7. Liveness and recovery

Silence starts an evidence probe, never a timer-kill. Evidence is a live agent listing, new commits or file changes, and the transcript tail. Alive and moving: say what you verified. Wedged: probe by message, respawn leaner reusing the first attempt's artifacts, or surface the evidence. Recovery is the lead's job, unasked. Detail: `references/liveness-and-recovery.md`.

## 8. Overlay: your own skill on top

This skill is the base. A user skill, project instruction file or standing rule layers on it.

- On a conflict the overlay wins: it is the more specific and the operator wrote it. The one exception is a hook's enforcement, which runs regardless.
- The overlay holds only what is particular to you: names, paths, machines, accounts, project routing, personal thresholds and the reasons behind them.
- The overlay does not copy this text. Point to a section by number and state only the difference, such as "section 2 size cap is 100K here".
- A rule that proves generic goes upstream to this skill, not into the overlay.
