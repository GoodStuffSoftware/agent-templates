// "Enforcement silent" coverage check.
//
// spawns.jsonl is the guard's OWN account of what it saw. It can go quiet for
// reasons that have nothing to do with activity — a renamed hook matcher, an
// exception before the append, a config flag flipped off — and a quiet log
// reads exactly like a quiet day. Transcripts are independent ground truth:
// every real `Agent` tool_use call is written there by the harness itself,
// outside this plugin's control. Comparing the two catches the guard going
// silent while spawns keep happening.

import { existsSync, createReadStream } from 'node:fs';
import { join } from 'node:path';
import { telemetryDir } from '../../hooks/lib/context.mjs';
import { syncLegacy } from '../../hooks/lib/state-sync.mjs';
import { discoverTranscripts, readScope, transcriptsRoot as sharedTranscriptsRoot } from './transcripts.mjs';

// No file or byte limit by default: the raw-line test below keeps a full week
// cheap, and a limit hid days of spawns. The time limit is the safety net; when
// it hits, the days the unread (older) files could still add to are "unknown".
const DEFAULT_MAX_FILES = Infinity;
const DEFAULT_MAX_BYTES = Infinity;
const DEFAULT_MAX_MS = 60000;
const NEEDLE = Buffer.from('"name":"Agent"');
const NL = 0x0a;

function utcDay(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

// Every *.jsonl under the root (main sessions, subagents, workflow agents
// and any other JSONL) whose mtime is at or after `sinceMs`, newest first,
// honouring the file/byte caps — discovery is lib/transcripts.mjs's.
function collectTranscriptFiles(root, sinceMs, maxFiles, maxBytes) {
  return discoverTranscripts(root, {
    sinceMs, maxFiles, maxBytes, main: true, subagents: true, workflows: true, other: true, meta: false, anyDepth: true, newest: true,
  });
}

// Calls onLine(line) for every line of the file that contains the Agent-name
// needle. The test is on the raw bytes (Buffer.indexOf), so a line without the
// needle is never decoded or parsed; most of a transcript is such lines.
async function eachNeedleLine(file, onLine) {
  let pending = [];
  const scanRegion = (buf) => {
    let from = 0;
    for (;;) {
      const at = buf.indexOf(NEEDLE, from);
      if (at < 0) return;
      const start = buf.lastIndexOf(NL, at) + 1;
      let end = buf.indexOf(NL, at);
      if (end < 0) end = buf.length;
      onLine(buf.toString('utf8', start, end));
      from = end + 1;
    }
  };
  for await (const chunk of createReadStream(file)) {
    const nl = chunk.lastIndexOf(NL);
    if (nl < 0) { pending.push(chunk); continue; }
    scanRegion(Buffer.concat([...pending, chunk.subarray(0, nl + 1)]));
    pending = nl + 1 < chunk.length ? [chunk.subarray(nl + 1)] : [];
  }
  if (pending.length) scanRegion(Buffer.concat(pending));
}

// Count Agent tool_use blocks in one transcript. Only lines that mention both
// an Agent name and a tool_use are parsed.
// `seenIds` dedups by tool_use.id ACROSS all files (a line can be re-logged).
// `dayCounts` accumulates per-UTC-day counts for `type:"tool_use"` +
// `name:"Agent"` blocks whose record timestamp falls in [windowStartMs, now].
async function scanTranscriptFile(file, seenIds, dayCounts, windowStartMs, nowMs) {
  await eachNeedleLine(file, (line) => {
    if (!line.includes('"tool_use"')) return;
    let rec;
    try { rec = JSON.parse(line); } catch { return; }
    const content = rec && rec.message && Array.isArray(rec.message.content) ? rec.message.content : null;
    if (!content) return;
    const ts = Date.parse(rec.timestamp);
    if (Number.isNaN(ts) || ts < windowStartMs || ts > nowMs) return;
    for (const block of content) {
      if (!block || block.type !== 'tool_use' || block.name !== 'Agent') continue;
      const id = block.id || `${file}:${rec.timestamp}:${dayCounts.size}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const day = utcDay(ts);
      dayCounts.set(day, (dayCounts.get(day) || 0) + 1);
    }
  });
}

// telemetryCoverage({ days, now, transcriptsRoot, maxFiles, maxBytes, maxMs })
//   -> { days: [{ day, transcriptSpawns, telemetryRows, status, partialDay? }],
//        silentDays, partialDays, unknownDays, windowDays, truncated, timeCut, scope }
// status is idle | ok | silent | partial, or unknown: the day may be undercounted
// because older files were left out (time limit or an injected cap) and the day
// could hold their spawns. silent and partial stay as they are (more spawns only
// widen the gap). scope is lib/transcripts.mjs readScope().
export async function telemetryCoverage({
  days = 7,
  now = new Date(),
  transcriptsRoot,
  maxFiles = DEFAULT_MAX_FILES,
  maxBytes = DEFAULT_MAX_BYTES,
  maxMs = DEFAULT_MAX_MS,
  partialRatio = 0.5,
} = {}) {
  const start = Date.now();
  const nowMs = now.getTime();
  const windowStartMs = nowMs - days * 86400000;
  const root = sharedTranscriptsRoot(transcriptsRoot);

  const dayCounts = new Map();
  let truncated = false;
  let timeCut = false;
  let disc = null;
  let readFiles;
  let readBytes;
  // Newest mtime among files not read: no record in them is later, so days after
  // that day are fully counted and days up to it may be undercounted.
  let unreadNewestMs = null;
  if (existsSync(root)) {
    disc = collectTranscriptFiles(root, windowStartMs, maxFiles, maxBytes);
    truncated = disc.truncated;
    if (disc.leftOut && disc.leftOut.files > 0) unreadNewestMs = disc.leftOut.newestMtimeMs;
    const seenIds = new Set();
    let n = 0;
    let bytes = 0;
    for (const f of disc.files) {
      if (maxMs != null && Date.now() - start > maxMs) {
        truncated = true;
        timeCut = true;
        unreadNewestMs = Math.max(unreadNewestMs ?? -Infinity, f.mtimeMs);
        break;
      }
      try { await scanTranscriptFile(f.path, seenIds, dayCounts, windowStartMs, nowMs); } catch { /* unreadable: skip */ }
      n += 1;
      bytes += f.size;
    }
    if (timeCut) { readFiles = n; readBytes = bytes; }
  }
  const scope = readScope(disc, { readFiles, readBytes });
  const unknownThroughDay = unreadNewestMs === null ? null : utcDay(unreadNewestMs);

  // Telemetry: production spawns.jsonl only, by UTC day of `at`. Recover any
  // pending legacy import first so a fresh install does not read as silent.
  try { syncLegacy(); } catch { /* fail open */ }
  const telemetryDayCounts = new Map();
  try {
    const { readFileSync } = await import('node:fs');
    const f = join(telemetryDir(), 'spawns.jsonl');
    if (existsSync(f)) {
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        const t = line.trim();
        if (!t) continue;
        let row;
        try { row = JSON.parse(t); } catch { continue; }
        const ts = Date.parse(row && row.at);
        if (Number.isNaN(ts) || ts < windowStartMs || ts > nowMs) continue;
        const day = utcDay(ts);
        telemetryDayCounts.set(day, (telemetryDayCounts.get(day) || 0) + 1);
      }
    }
  } catch { /* fail open: report zero telemetry rather than throw */ }

  const todayStr = utcDay(nowMs);
  const out = [];
  let silentDays = 0;
  let partialDays = 0;
  let unknownDays = 0;
  // Exactly `days` buckets: today plus the (days - 1) days before it, so
  // `windowDays` and `days.length` agree and "the last N days" means N.
  for (let i = days - 1; i >= 0; i--) {
    const dayMs = nowMs - i * 86400000;
    const day = utcDay(dayMs);
    const transcriptSpawns = dayCounts.get(day) || 0;
    const telemetryRows = telemetryDayCounts.get(day) || 0;
    const isToday = day === todayStr;

    let status;
    if (transcriptSpawns === 0 && telemetryRows === 0) status = 'idle';
    else if (transcriptSpawns > 0 && telemetryRows === 0) status = isToday ? 'partial' : 'silent';
    else if (telemetryRows < partialRatio * transcriptSpawns) status = 'partial';
    else status = 'ok';

    if (unknownThroughDay !== null && day <= unknownThroughDay && (status === 'idle' || status === 'ok')) {
      status = 'unknown';
      unknownDays++;
    }

    if (status === 'silent') silentDays++;
    else if (status === 'partial') partialDays++;

    const entry = { day, transcriptSpawns, telemetryRows, status };
    if (isToday) entry.partialDay = true;
    out.push(entry);
  }

  return { days: out, silentDays, partialDays, unknownDays, windowDays: days, truncated, timeCut, scope };
}
