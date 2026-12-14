// Shared helpers for the `stats` commands that read a telemetry log and then look in session transcripts
// (scripts/memory-search.mjs, scripts/code-graph.mjs): window parsing, percentages, log rows, and the transcript
// files of one session, including the subagent transcripts beside it.

import { readdirSync, existsSync } from 'node:fs';
import { readLinesCounted } from './read-lines.mjs';
import { join } from 'node:path';
import { telemetryDir, claudeDir } from '../../hooks/lib/context.mjs';

/** "30m", "12h", "7d", "2w" to milliseconds; null when it does not parse. */
export function parseSince(s) {
  const m = /^(\d+(?:\.\d+)?)\s*([mhdw])$/i.exec(String(s).trim());
  if (!m) return null;
  const MIN = 60 * 1000;
  const unit = { m: MIN, h: 60 * MIN, d: 24 * 60 * MIN, w: 7 * 24 * 60 * MIN }[m[2].toLowerCase()];
  return Number(m[1]) * unit;
}

export function pct(n, d) { return d ? `${(100 * n / d).toFixed(1)}%` : 'n/a'; }

export function nearestRank(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

export const normPath = (p) => String(p).replace(/\\/g, '/').toLowerCase();

/** Rows of telemetry/<name> at or after sinceMs, each with _t (epoch ms). A torn line is skipped; no file is no rows. */
export function readLogRows(name, sinceMs = 0, unread = []) {
  const rows = [];
  for (const line of readLinesCounted(join(telemetryDir(), name), { unread })) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      const t = Date.parse(r.ts);
      if (!Number.isFinite(t) || t < sinceMs) continue;
      rows.push({ ...r, _t: t });
    } catch { /* torn line */ }
  }
  return rows;
}

/** Transcript files of a session: [{ file, agent }], agent '' for the main transcript. null when none is on this machine. */
export function sessionTranscripts(sid) {
  const projects = join(claudeDir(), 'projects');
  let dirs = [];
  try { dirs = readdirSync(projects); } catch { return null; }
  const out = [];
  for (const d of dirs) {
    const main = join(projects, d, `${sid}.jsonl`);
    if (!existsSync(main)) continue;
    out.push({ file: main, agent: '' });
    const sub = join(projects, d, sid, 'subagents');
    try {
      for (const f of readdirSync(sub)) {
        const m = /^agent-(.+)\.jsonl$/.exec(f);
        if (m) out.push({ file: join(sub, f), agent: m[1] });
      }
    } catch { /* none */ }
  }
  return out.length ? out : null;
}

/** Every tool_use in one transcript file, in file order: [{ t, name, input }]. */
export function toolUses(file, unread = []) {
  const out = [];
  for (const line of readLinesCounted(file, { unread })) {
    if (!line.includes('"tool_use"')) continue;
    try {
      const rec = JSON.parse(line);
      const t = Date.parse(rec.timestamp);
      const content = rec.message?.content;
      if (!Number.isFinite(t) || !Array.isArray(content)) continue;
      for (const b of content) if (b?.type === 'tool_use') out.push({ t, name: b.name, input: b.input || {} });
    } catch { /* torn or unrelated line */ }
  }
  return out;
}
