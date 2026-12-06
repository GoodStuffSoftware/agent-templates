// Main-checkout guard (0.31.94). A session or subagent that was meant to run in its own worktree but sits in the
// shared main checkout (desktop worktree fallback, or a worktree-isolated spawn that landed in its parent's tree)
// must not edit tracked files, commit or move HEAD there. Reads stay allowed; so does a session that was never meant
// to be isolated (the operator's own use, a deliberate start in the main checkout).
//
// Signals used (all real, none guessed at runtime):
//   where   : the nearest ancestor of cwd holding `.git`; a DIRECTORY there is the main checkout, a FILE is a linked
//             worktree (same fact as `git rev-parse --git-dir` equal to `--git-common-dir`, read without a process).
//   meant   : (1) the first user message of the session's own transcript carries the worktree clause marker that the
//             spawn guard appends to every isolation "worktree" spawn (writer-brief.mjs WORKTREE_MARKER), or
//             (2) a non-user record in the first 32 KB of that transcript matches the desktop fallback notice
//             pattern (option main_checkout_notice_pattern).
//   whose   : the deny applies only to the main checkout the SESSION itself sits in (or, from a linked worktree, belongs to);
//             another repository's checkout is not the session's to leave, so it passes.
// What it cannot see: a desktop fallback whose notice is not in the transcript and whose brief has no marker looks exactly
// like a deliberate start in the main checkout (desktop session metadata has cwd and originCwd but no intent field), so it
// stays allowed. The notice wording is not published; the default pattern is a best guess and is configurable.
// Bash and PowerShell are matched by command text for git verbs that change files or HEAD (a leading `cd X &&` moves the
// target); `git branch -d/-D` is not one (it never touches files or HEAD, and the cleanup rule uses it from anywhere). A
// script that writes files is out of scope (a speed bump, not a guarantee).

import { openSync, readSync, closeSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { WORKTREE_MARKER } from './writer-brief.mjs';
import { resolveAgentTranscript } from './runaway.mjs';
import { readBrief } from './step-budget.mjs';
import { repoOf, gitMutation, mainRootOf, sameDir, inWorktreesDir, EDIT_TOOLS, SHELL_TOOLS } from './main-checkout-fast.mjs';

export { repoOf, gitMutation };

export const DEFAULT_NOTICE_PATTERN = '(could not|couldn\'t|unable to|failed to|cannot)[^\\n]{0,120}worktree[^\\n]{0,200}(project folder|live branch|current branch)';

function readHead(path, bytes) {
  if (!path) return '';
  let fd;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.toString('utf8', 0, n);
  } catch { return ''; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
}

// Was this session meant to be isolated? Returns 'worktree-marker', 'fallback-notice' or null.
export function meantIsolated(p, { noticePattern = DEFAULT_NOTICE_PATTERN } = {}) {
  const transcript = p.agent_id ? resolveAgentTranscript(p) : p.transcript_path;
  if (!transcript) return null;
  try {
    if (readBrief(transcript).includes(WORKTREE_MARKER)) return 'worktree-marker';
  } catch { /* fall through */ }
  let re;
  try { re = new RegExp(noticePattern, 'i'); } catch { return null; }
  for (const line of readHead(transcript, 32768).split('\n')) {
    if (!line.includes('{')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || rec.type === 'user' && !rec.isMeta || rec.type === 'assistant') continue;
    if (re.test(JSON.stringify(rec.message?.content ?? rec.content ?? ''))) return 'fallback-notice';
  }
  return null;
}

function tracked(root, file) {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', file], { cwd: root, stdio: 'ignore', windowsHide: true, timeout: 2000 });
    return true;
  } catch { return false; }
}

// The way out. A session in the main checkout makes a worktree and then works in it by path (its cwd stays put, so
// `git -C <path>` is the form that passes); a session already in a linked worktree uses that one instead of making another.
export function recoveryLine(root, { worktree = null, rel = null } = {}) {
  if (worktree) {
    const same = rel ? `edit the same path under your worktree instead: ${join(worktree, rel)}` : `run the git command against your worktree instead: git -C ${worktree} ...`;
    return `agent-companion: ${root} is the shared main checkout, where writers must not edit tracked files, commit or switch HEAD; you already have a worktree (${worktree}), do not make another: ${same}.`;
  }
  return `agent-companion: this session was meant to run in its own worktree but is in the shared main checkout (${root}), where writers must not edit tracked files, commit or switch HEAD; recover yourself: run git worktree add .claude/worktrees/<name> -b <branch> (or EnterWorktree), then use absolute paths under it and git -C <that path> ... for git (reads here are fine).`;
}

// -> { action: 'pass' } | { action: 'deny', reason, row }
export function checkMainCheckout(p, { noticePattern } = {}) {
  const pass = { action: 'pass' };
  const cwd = p.cwd || process.cwd();
  const ti = p.tool_input || {};
  let target = null; // { repo, what, file? }
  if (EDIT_TOOLS.includes(p.tool_name)) {
    const f = ti.file_path || ti.notebook_path;
    if (!f) return pass;
    const abs = isAbsolute(f) ? f : resolve(cwd, f);
    const repo = repoOf(dirname(abs));
    if (!repo || !repo.main) return pass;
    if (inWorktreesDir(abs)) return pass;
    target = { repo, what: `${p.tool_name} ${abs}`, file: abs };
  } else if (SHELL_TOOLS.includes(p.tool_name)) {
    const g = gitMutation(ti.command, cwd);
    if (!g) return pass;
    const repo = repoOf(g.dir);
    if (!repo || !repo.main) return pass;
    target = { repo, what: `git ${g.verb}` };
  } else return pass;
  // The session's own main checkout only: another repository's live checkout is not the session's to leave.
  const sessionMain = mainRootOf(cwd);
  if (!sessionMain || !sameDir(sessionMain, target.repo.root)) return pass;
  // Cheapest checks done: now the intent signal, then (for an edit) whether the file is tracked.
  const why = meantIsolated(p, { noticePattern });
  if (!why) return pass;
  if (target.file && !tracked(target.repo.root, target.file)) return pass;
  const own = repoOf(cwd);
  const inWorktree = own && !own.main;
  const reason = recoveryLine(target.repo.root, inWorktree
    ? { worktree: own.root, rel: target.file ? relative(target.repo.root, target.file) : null }
    : {});
  return { action: 'deny', reason, row: { signal: why, what: target.what } };
}
