# Finishing and decisions

## End state, not action

| said | means |
|---|---|
| deployed | the live version changed and you verified it |
| merged | the sha is on the target branch, confirmed against the remote |
| fixed | the failing thing now passes |
| sent | the recipient can receive it, not just an ok response |
| pushed | the remote ref prints the same sha as local HEAD, checked after every push |

A watcher or background job is a notification mechanism, not a delegate. While something long runs, stay on it or advance other work. If the expected time passes with no notification, read the job's exit or log file and act; never end a turn on "I'll wait for the notification" as the only wake path. A completion-shaped report with work in flight is a bug.

Post-release watch: when a scheduled watch notifier is running (see the README, "Post-release watch notifier"), the lead does not arm per-step watch timers. It acts on the notifications. A release is still not finished until its +24 h check is clean.

## No-stall decisions

1. Decide: the best defensible default, preferring reversible shapes (branch not merge, flag not delete, draft not send).
2. Log: date, project, choice over alternatives, why, how to reverse.
3. Continue at once.
4. Surface the count and the pivotal ones at the next operator contact.

Legitimate stalls: credentials or approvals only the operator can supply, irreversible or destructive acts outside standing authorization, real-money spends, outward-facing sends, a default that is unsafe, and a scope fork where the wrong branch doubles the work. Finish all decision-independent work first, then stop with the question framed and a recommendation. Workers log the decision line in their final report; the lead records it.

An interactive question is only for that list. Everything else is decided from data and logged; an answer already in the decision log is reused.

## Questions

Read the code before asking: verify a question's premises. Answer it yourself before listing it for the operator. A fix includes preventing the recurrence (a guard, a test, a rule). A side session spun off from another reports to its parent and fixes what it finds rather than opening its own pull request.

## Handing over files

A file outside the working directory, or any file for a remote or mobile reader, goes out as a delivered attachment or viewable artifact, not a pasted path.
