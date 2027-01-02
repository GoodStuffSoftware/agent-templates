// PreToolUse on Write, Edit, MultiEdit, NotebookEdit, Bash and PowerShell. Denies a tracked-file edit, a git commit/switch/
// checkout/reset/merge/rebase and similar in the shared MAIN checkout by a session or subagent that was meant to run in its
// own worktree (isolation "worktree" spawn that landed in its parent's tree, or a desktop worktree fallback). The deny is one
// plain line that says how to recover alone. Reads, untracked files, linked worktrees and sessions never meant to be isolated
// pass. Detection and its limits: lib/main-checkout-guard.mjs. Options: main_checkout_guard (default true),
// main_checkout_notice_pattern. Each deny is a row in denials.jsonl (guard main-checkout). Fails open.
// Cost: stdin is read here and the call is passed on from lib/main-checkout-fast.mjs (node:fs and node:path only) when it
// needs no check (the large majority); context.mjs and the full guard load only for a call that might be denied.

import { readStdinRaw } from './lib/hook-io.mjs';
import { quickPass } from './lib/main-checkout-fast.mjs';

try {
  let raw = readStdinRaw() || '';
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  raw = raw.trim();
  const p = raw ? JSON.parse(raw) : {};
  if (!p || typeof p !== 'object' || quickPass(p)) process.exit(0);
  const { opt, deny, recordDenial } = await import('./lib/context.mjs');
  if (!opt('main_checkout_guard', true)) process.exit(0);
  const { checkMainCheckout, DEFAULT_NOTICE_PATTERN } = await import('./lib/main-checkout-guard.mjs');
  const r = checkMainCheckout(p, { noticePattern: opt('main_checkout_notice_pattern', DEFAULT_NOTICE_PATTERN) || DEFAULT_NOTICE_PATTERN });
  if (r.action === 'deny') {
    try { recordDenial('main-checkout', p, `${r.row.signal}: ${r.row.what}`, 'deny', { rule: r.row.signal }); } catch { /* telemetry never blocks */ }
    deny(r.reason);
  }
} catch { /* fail open */ }
process.exit(0);
