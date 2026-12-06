// Interrupt hook (Claude Code 2.1.335+): record that the lead's turn was interrupted, so hooks/runaway-notice.mjs scans for the
// background workers that interrupt cut off on the next prompt instead of on every prompt (lib/interrupted-workers.mjs).
// Payload (2.1.335 build schema): { hook_event_name: "Interrupt", session_id, source: user|session|system, reason, via? }. Output is
// ignored by the host. Registered under "Interrupt" in hooks.json: a host that does not know the event ignores the entry silently
// (checked on 2.1.334: no plugin error or warning at run time). Fails open and prints nothing.

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { readStdin, callerIsSubagent } from './lib/context.mjs';
import { interruptEventsFile } from './lib/interrupted-workers.mjs';

try {
  const p = readStdin();
  if (p && p.hook_event_name === 'Interrupt' && p.session_id && !callerIsSubagent(p)) {
    const file = interruptEventsFile(p.session_id);
    mkdirSync(dirname(file), { recursive: true });
    const s = (v) => (typeof v === 'string' ? v.slice(0, 40) : null);
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), source: s(p.source), reason: s(p.reason), via: s(p.via) }) + '\n');
  }
} catch { /* fail open */ }
process.exit(0);
