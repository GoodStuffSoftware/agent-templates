# Liveness and recovery

Workers stay quiet: they message the lead only when blocked or needing a decision, and the final message is the report. Silence is therefore normal, and the lead must tell quiet from wedged.

## Probe on evidence, not the clock

When a task has run notably longer than its work warrants and no fresh signal exists, probe its real state:

- Is the agent still listed as running?
- Has git advanced, or have target files changed since delegation?
- Does the transcript tail show a pending permission prompt or a repeating error?
- A message probe doubles as liveness check and instruction. Write it to work in both cases: "report your stage now; if done, deliver the result; if you never started X, say so". No reply within its next tool round is inconclusive, never "fine".

Progress: tell the operator what you verified ("two new commits since the last check"), not a bare "waiting". Wedge (dead process, zero movement, pending prompt, stopped with no report): recover. Elapsed time triggers an investigation, never a kill. Slow but progressing work (builds, long test gates) survives the probe.

If messaging cannot reach a worker on a given harness, silence is neither alive nor dead. Use side effects only: a progress file, WIP pushes, file mtimes. Never make worker messages your only liveness signal.

## Recovery is the lead's job

The operator should never have to ask "is it stuck?".

- A message to a stopped worker resumes it from its transcript with the message as next input; the delivery response says whether it was alive. Resume only while its cache is warm; a cold worker is replaced by a fresh one reading a handoff file.
- On a confirmed wedge: stop and respawn with a leaner brief that reuses artifacts the first attempt produced (a plan file, a test list).
- Arm a fuse at spawn for long gates: note the expected duration in the brief and probe at about 1.5 times it.
- A "queued for delivery" reply is not delivery if the target ends its turn before the next tool round. Confirm by effect.

## Repeated overload errors

When a worker keeps failing with overload or rate errors, read the provider's status feed, re-home the work (another tier or a fresh worker), and stop retrying the same worker.

## Handoff with a background job running

A worker handing off while its own background job runs names the job, its log or exit file and the exact next step in the handoff file, so the continuation reads the artifact instead of re-running the job.
