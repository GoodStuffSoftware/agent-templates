# Batched releases

A body of work is the whole request, however many changes it has. Its pieces never get their own full pass, reviewer or landing.

1. Create one release branch off the integration branch.
2. Split the work into legs of one worker each (see sizing in SKILL.md). Each leg's brief says `REVIEW: lead`, names its files, names files it must not touch, and says push only to the release branch. Legs that touch the same file are one leg or are chained.
3. Legs merge the remote release branch into their checkout when it moved (merge, never rebase) and push. They run only the unit tests for what they touched. No per-leg full suite, E2E, CI or reviewer.
4. Shared notes (a release-notes file) are appended per leg under a heading; a conflict keeps every leg's lines.
5. When the last leg lands, the lead reviews the whole diff once, with the review depth the change's risk calls for.
6. The lead then hands ONE worker the fix round and the landing: it fixes findings, runs the full suite and E2E once, merges and verifies the target sha.
7. Where several changes to one repo are in flight across sessions, hold the expensive end-to-end run and do it once for the batch. Unit tests are cheap and run as work goes.
8. Tell the operator the shape of a long multi-worker build in two or three lines before starting. Chunking or milestone stops are the operator's decision.
