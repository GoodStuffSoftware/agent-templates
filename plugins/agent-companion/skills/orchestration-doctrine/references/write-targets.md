# Write targets and worktrees

1. Branch what deploys, not your tooling. Feature code needing isolation gets its own branch and worktree; agent definitions, instruction files, docs and scripts that never ship commit to the working branch and land promptly as a chore.
2. Bake the write target into the first brief. If a redirect is unavoidable: stop the writer, confirm what it wrote and where, re-brief from a clean state.
3. Every isolated writer gets a NEW branch; the lead merges. Never brief a worker onto a branch checked out in another worktree: it may remove the other tree to make room. Every brief forbids removing or pruning any worktree the agent did not create. To advance a branch checked out elsewhere, push `HEAD:<branch>` fast-forward only from the worker's own branch.
4. A reviewer never works inside the builder's worktree. Moving HEAD underneath the builder makes its next commit land detached and a later push print "up to date" while pushing nothing. The brief names the reviewer's own clone or worktree. After every push that matters, compare local HEAD with the remote ref.
5. A done report does not free a tree. Before briefing a writer into an existing worktree, check for a live or resumable agent assigned to it. State in the brief who last held it. Keep the read-only first action (`git status`, `git log -1`) so an unexpected HEAD stops the worker.
6. The stash stack is shared by every worktree and session. Use a temporary commit instead of a bare stash.
7. A worktree cut from a stale base carries stale agent definitions and instruction files. Sync them from the integration branch before spawning project-named agents into it.
8. Dev servers belong to a persistent owner, not a subagent. Writers request previews. Report and probe the actual bound URL: tooling silently walks to the next port.
9. Before forking part of an in-flight worker's brief, check what it already claimed (`git status`, `git diff --stat`). Two implementations of one change is waste.
10. After you invalidate a teammate's world (merged and removed its worktree), sync it or shut it down before it reports something now false.
