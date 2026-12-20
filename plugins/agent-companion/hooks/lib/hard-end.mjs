// 0.36.23: one row when a worker that was stopped at the hard limit ends, so the share of stopped workers whose named file is missing can be read.
// Row shape is handoffRow's, limit "hard", action "end", plus `deliverable`: "present" | "missing" | "unknown" (the brief names no single path).
// No path and no brief text go in the row. A worker that was never stopped costs nothing here but one read of the log tail. Never throws.
import { openSync, fstatSync, readSync, closeSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { telemetryDir } from './context.mjs';
import { HANDOFF_LOG, handoffRow, LIMIT_ROW_TAIL_BYTES } from './handoff-limit.mjs';
import { payloadDeliverable } from './handoff-append.mjs';

// Did this agent get a hard-limit deny (a row with limit "hard", action "deny" of its own)? Reads the last 2 MB of the log.
export function hadHardDeny(agentId, dir) {
  if (!agentId) return false;
  let fd;
  try {
    fd = openSync(join(dir || telemetryDir(), HANDOFF_LOG), 'r');
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - LIMIT_ROW_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const id = String(agentId);
    for (const l of buf.toString('utf8').split('\n')) {
      if (!l.includes(id)) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      if (r && String(r.agent_id) === id && r.limit === 'hard' && r.action === 'deny') return true;
    }
  } catch { /* no log, no row */ } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } } }
  return false;
}

// The row, or null (never stopped, or anything went wrong). `exists` is a seam for tests.
// `stopped`: the caller already read the log and knows this worker was stopped (the log is then not read a second time).
export function hardEndRow(p, sig, brief, hardTokens, { dir, exists = existsSync, platform, stopped = false } = {}) {
  try {
    if (!p || !p.agent_id || !(stopped || hadHardDeny(p.agent_id, dir))) return null;
    const file = payloadDeliverable(p, brief, platform);
    let deliverable = 'unknown';
    if (file) { try { deliverable = exists(file) ? 'present' : 'missing'; } catch { deliverable = 'unknown'; } }
    return { ...handoffRow(p, sig || {}, 'hard', 'end', hardTokens), deliverable };
  } catch { return null; }
}
