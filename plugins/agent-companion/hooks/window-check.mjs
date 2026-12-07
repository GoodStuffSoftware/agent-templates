// PreToolUse on Write|Edit of a JS/TS file. ADVISORY ONLY: one short note when
// the written text adds a child_process spawn/exec/execFile/fork call without
// windowsHide in that call. Runs in subagents too. Once per file per session.
// Never blocks, starts no process. Kill switch: option `window_check` (default true).
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readStdin, opt, passthrough, appendLog } from './lib/context.mjs';
import { WINDOW_NOTE, WINDOW_EXT_RE, addsUnhiddenSpawn, claim, stateFilePath } from './lib/advisory-a.mjs';

// telemetry/status-checks.jsonl row; never throws, never changes the hook output.
function statusRow(sid, path, shown, resolved) {
  try {
    appendLog('status-checks.jsonl', {
      at: new Date().toISOString(), session_id: sid, check: 'window',
      path_hash: createHash('sha256').update(path).digest('hex').slice(0, 16), shown, resolved,
    });
  } catch { /* fail open */ }
}

try {
  if (!opt('window_check', true)) passthrough();
  const p = readStdin();
  const ti = p.tool_input;
  if ((p.tool_name !== 'Write' && p.tool_name !== 'Edit') || !ti || typeof ti.file_path !== 'string') passthrough();
  if (!WINDOW_EXT_RE.test(ti.file_path)) passthrough();
  let text; let context;
  if (p.tool_name === 'Write') {
    text = ti.content; context = text;
  } else {
    text = ti.new_string;
    try { context = readFileSync(ti.file_path, 'utf8'); } catch { context = ''; }
  }
  if (typeof text !== 'string') passthrough();
  const key = ti.file_path.replace(/\\/g, '/');
  if (!addsUnhiddenSpawn(text, context)) {
    // Telemetry only: a later passing check of a path flagged earlier in this session is a resolution (once per path).
    try {
      const flagged = JSON.parse(readFileSync(stateFilePath('window-flagged', p.session_id), 'utf8'));
      if (flagged && typeof flagged[key] === 'number' && claim('window-resolved', p.session_id, key)) {
        statusRow(p.session_id, key, false, true);
      }
    } catch { /* fail open */ }
    passthrough();
  }
  if (claim('window-check', p.session_id, key)) {
    try { claim('window-flagged', p.session_id, key); statusRow(p.session_id, key, true, false); } catch { /* fail open */ }
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: WINDOW_NOTE },
    }));
  }
} catch {
  // fail open
}
passthrough();
