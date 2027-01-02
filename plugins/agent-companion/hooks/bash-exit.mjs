// PostToolUse + PostToolUseFailure on Bash: append one row to telemetry/bash-exit.jsonl.
// Never blocks, always exits 0. Rules: hooks/lib/bash-exit.mjs.
// The row: option bash_exit_telemetry (default true), also off when spawn_telemetry is off. It prints nothing.
// A failed Bash search is also handed to the code search trial (option code_search_trial, off by default), which may add text: a
// failed call fires PostToolUseFailure only, and that event does not go through the dispatcher.
import { readStdin, opt, passthrough, appendLog, callerIsSubagent, writeAndExit } from './lib/context.mjs';
import { exitOf, cmdKey, originalCommand } from './lib/bash-exit.mjs';

// The same filter as the trial's row in handlers.json (a test holds them equal).
const FAILED_SEARCH = /grep|\brg\b|findstr|select-string|\bsls\b/i;

try {
  const record = opt('bash_exit_telemetry', true) && opt('spawn_telemetry', true);
  const trial = opt('code_search_trial', false) === true;
  if (!record && !trial) passthrough();
  const p = readStdin();
  if (p.tool_name !== 'Bash' && p.tool_name !== 'PowerShell') passthrough();
  const cmd = p.tool_input && typeof p.tool_input.command === 'string' ? p.tool_input.command : '';
  if (!cmd) passthrough();
  if (record) {
    const e = exitOf(p);
    let runner = null;
    try {
      // Loaded only for a Bash call that gets a row; a failure here leaves runner null.
      const { analyze } = await import('./lib/bash-tail.mjs');
      runner = analyze(originalCommand(cmd)).runner ?? null;
    } catch { /* fail open */ }
    appendLog('bash-exit.jsonl', {
      at: new Date().toISOString(),
      session_id: String(p.session_id ?? ''),
      agent_id: p.agent_id ? String(p.agent_id) : null,
      agent_type: p.agent_type ?? null,
      caller_is_subagent: callerIsSubagent(p),
      runner,
      cmd_key: cmdKey(cmd),
      exit: e.exit,
      failed: e.failed,
      ...(e.background ? { background: true } : {}),
      ...(e.interrupted ? { interrupted: true } : {}),
    });
  }
  if (trial && p.hook_event_name === 'PostToolUseFailure' && p.tool_name === 'Bash' && FAILED_SEARCH.test(cmd)) {
    const { handle } = await import('./code-search-trial.mjs');
    const out = await handle(p, 'failed');
    if (out) writeAndExit(JSON.stringify(out));
  }
} catch {
  // fail open
}
passthrough();
