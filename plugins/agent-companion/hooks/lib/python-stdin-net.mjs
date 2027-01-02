// The safety net under the python_stdin_guard rewrite (hooks/lib/python-stdin.mjs). hooks/poll-guard.mjs stands down for an empty
// heredoc on `python3 -` because hooks/bash-tail.mjs rewrites it to `python3 -c ''`. The two are separate handlers, so a
// handler that is lost (timeout, crash, a served call that bash-tail passes through, a rewrite that does not happen) would leave
// the command to run unchanged and hang. The dispatcher calls this after merging every reply of a PreToolUse Bash call: for a
// command poll-guard stood down for, the text that will actually run (the merged updatedInput, else the caller's) must no longer
// trip the guard, else the call is refused with the guard's own message. One decision about "is the hang gone", made last.
// Nothing here runs unless the caller's command has a heredoc and "py" in it. Fail-open: any error returns null.
import { opt, recordDenial } from './context.mjs';
import { pythonStdinCheck, pythonStdinRewriteFor, PY_MSG } from './python-stdin.mjs';
import { permissionHit } from './worker-wait-rewrite.mjs';

export const PY_WORD = /(?:^|[^A-Za-z0-9_.])(?:python|pythonw|py|pyw)\d*(?:\.\d+)?(?:-(?:32|64|arm64))?(?:\.exe)?(?![A-Za-z0-9_])/i; // same test as dispatch-run.mjs (0.36.22)

/** Cheap test on the caller's payload, before this module is even imported. */
export function netCandidate(payload) {
  const c = payload && payload.tool_name === 'Bash' && payload.tool_input ? payload.tool_input.command : null;
  return typeof c === 'string' && c.includes('<<') && PY_WORD.test(c);
}

/** The merged reply (a JSON string or '') -> { reply } the refusal to print instead, or null to leave the reply alone. */
export function pythonStdinNet(payload, mergedStdout) {
  try {
    if (!netCandidate(payload)) return null;
    const mode = String(opt('python_stdin_guard', 'deny')).toLowerCase();
    if (mode !== 'deny') return null;
    const capNum = Number(opt('max_wrapped_command_chars', 26000));
    const cap = Number.isFinite(capNum) && capNum > 0 ? capNum : 0;
    // Only the commands poll-guard stands down for (the same predicate): every other command was judged by poll-guard itself.
    if (!pythonStdinRewriteFor(payload, { mode, hit: permissionHit, cap })) return null;
    let hso = {};
    try { hso = (JSON.parse(mergedStdout || '{}') || {}).hookSpecificOutput || {}; } catch { hso = {}; }
    if (hso.permissionDecision === 'deny' || hso.permissionDecision === 'defer') return null; // not running anyway
    const orig = payload.tool_input.command;
    const upd = hso.updatedInput && typeof hso.updatedInput.command === 'string' ? hso.updatedInput.command : orig;
    // A wrapper that quotes the whole command (the resource gate's `bash -c '...'`) hides the python call from the scan above, so the
    // last check also refuses when the original text is still in the final command, as written or quote-escaped for a single-quoted
    // string: the correction was lost and the program that hangs is still inside.
    const unchanged = upd.includes(orig) || upd.includes(orig.replace(/'/g, `'\\''`));
    if (!unchanged && !pythonStdinCheck(upd, { mode: 'deny' })) return null;
    try { recordDenial('python-stdin', payload, `python reading its program from stdin (the rewrite did not happen): ${orig}`, 'deny', { rule: 'rewrite-failed' }); } catch { /* telemetry never blocks */ }
    return {
      reply: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PY_MSG } }),
    };
  } catch { return null; }
}
