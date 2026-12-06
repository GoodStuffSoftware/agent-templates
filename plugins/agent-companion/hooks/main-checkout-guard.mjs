// PreToolUse on Write, Edit, MultiEdit, NotebookEdit, Bash and PowerShell. Denies a tracked-file edit, a git commit/switch/
// checkout/reset/merge/rebase and similar in the shared MAIN checkout by a session or subagent that was meant to run in its
// own worktree (isolation "worktree" spawn that landed in its parent's tree, or a desktop worktree fallback). The deny is one
// plain line that says how to recover alone. Reads, untracked files, linked worktrees and sessions never meant to be isolated
// pass. Detection and its limits: lib/main-checkout-guard.mjs. Options: main_checkout_guard (default true),
// main_checkout_notice_pattern. Each deny is a row in denials.jsonl (guard main-checkout). Fails open.

import { readStdin, opt, passthrough, deny, recordDenial } from './lib/context.mjs';
import { checkMainCheckout, DEFAULT_NOTICE_PATTERN } from './lib/main-checkout-guard.mjs';

try {
  if (!opt('main_checkout_guard', true)) passthrough();
  const p = readStdin();
  const r = checkMainCheckout(p, { noticePattern: opt('main_checkout_notice_pattern', DEFAULT_NOTICE_PATTERN) || DEFAULT_NOTICE_PATTERN });
  if (r.action !== 'deny') passthrough();
  try { recordDenial('main-checkout', p, `${r.row.signal}: ${r.row.what}`); } catch { /* telemetry never blocks */ }
  deny(r.reason);
} catch { /* fail open */ }
passthrough();
