// "Enforcement silent" coverage check.
//
// spawns.jsonl is the guard's OWN account of what it saw. It can go quiet for
// reasons that have nothing to do with activity — a renamed hook matcher, an
// exception before the append, a config flag flipped off — and a quiet log
// reads exactly like a quiet day. Transcripts are independent ground truth:
// every real `Agent` tool_use call is written there by the harness itself,
// outside this plugin's control. Comparing the two catches the guard going
// silent while spawns keep happening.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readLines } from './read-lines.mjs';
import { telemetryDir } from '../../hooks/lib/context.mjs';
import { syncLegacy } from '../../hooks/lib/state-sync.mjs';
import { discoverTranscripts, readScope, transcriptsRoot as sharedTranscriptsRoot } from './transcripts.mjs';

// No file or byte limit by default: the raw-line test below keeps a full week
// cheap, and a limit hid days of spawns. The time limit is the safety net; when
// it hits, the days the unread (older) files could still add to are "unknown".
const DEFAULT_MAX_FILES = Infinity;
const DEFAULT_MAX_BYTES = Infinity;
const DEFAULT_MAX_MS = 60000;
const NEEDLE = '"name":"Agent"';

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

// Count Agent tool_use blocks in one transcript, read line by line through the shared reader (lib/read-lines.mjs). Only lines that
// mention both an Agent name and a tool_use are parsed. A file that cannot be read throws, and nothing from it is counted: the
// caller lists it as not read. Returns [{ id, day }] for the lines in the window; the caller dedups by tool_use.id ACROSS all files
// (a line can be re-logged) and adds the days up, so a file that fails half way adds nothing.
function scanTranscriptFile(file, windowStartMs, nowMs, chunkBytes, reader) {
  const found = [];
  for (const line of reader(file, chunkBytes ? { chunkBytes } : undefined)) {
    if (!line.includes(NEEDLE) || !line.includes('"tool_use"')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const content = rec && rec.message && Array.isArray(rec.message.content) ? rec.message.content : null;
    if (!content) continue;
    const ts = Date.parse(rec.timestamp);
    if (Number.isNaN(ts) || ts < windowStartMs || ts > nowMs) continue;
    for (const block of content) {
      if (!block || block.type !== 'tool_use' || block.name !== 'Agent') continue;
      found.push({ id: block.id || `${file}:${rec.timestamp}:${found.length}`, day: utcDay(ts) });
    }
  }
  return found;
}

// telemetryCoverage({ days, now, transcriptsRoot, maxFiles, maxBytes, maxMs })
//   -> { days: [{ day, transcriptSpawns, telemetryRows, status, partialDay? }],
//        silentDays, partialDays, unknownDays, windowDays, truncated, timeCut, scope, notRead }
// status is idle | ok | silent | partial, or unknown: the day may be undercounted
// because older files were left out (time limit or an injected cap) and the day
// could hold their spawns. silent and partial stay as they are (more spawns only
// widen the gap). scope is lib/transcripts.mjs readScope(). notRead is { files, paths, sentence }: files that could not be
// read are not counted as read, are named, and make the days they could add to unknown like any other unread file.
export async function telemetryCoverage({
  days = 7,
  now = new Date(),
  transcriptsRoot,
  maxFiles = DEFAULT_MAX_FILES,
  maxBytes = DEFAULT_MAX_BYTES,
  maxMs = DEFAULT_MAX_MS,
  partialRatio = 0.5,
  chunkBytes, // injected by tests only: the read size of the shared reader
  reader = readLines, // injected by tests only: a stand-in for the shared reader that fails on chosen files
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
  const notReadFiles = [];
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
      let found;
      try { found = scanTranscriptFile(f.path, windowStartMs, nowMs, chunkBytes, reader); } catch {
        notReadFiles.push(f);
        unreadNewestMs = Math.max(unreadNewestMs ?? -Infinity, f.mtimeMs);
        n += 1;
        bytes += f.size;
        continue;
      }
      for (const { id, day } of found) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        dayCounts.set(day, (dayCounts.get(day) || 0) + 1);
      }
      n += 1;
      bytes += f.size;
    }
    if (timeCut || notReadFiles.length) { readFiles = n; readBytes = bytes; }
  }
  const scope = readScope(disc, { readFiles, readBytes });
  // The scope sentence is about what the limits left out; a file that failed was attempted, but it was not read.
  if (notReadFiles.length) {
    scope.readFiles -= notReadFiles.length;
    scope.readBytes -= notReadFiles.reduce((x, f) => x + (f.size || 0), 0);
  }
  const unknownThroughDay = unreadNewestMs === null ? null : utcDay(unreadNewestMs);

  // Telemetry: production spawns.jsonl only, by UTC day of `at`. Recover any
  // pending legacy import first so a fresh install does not read as silent.
  try { syncLegacy(); } catch { /* fail open */ }
  const telemetryDayCounts = new Map();
  let telemetryUnread = false; // spawns.jsonl could not be read: its day counts are not known, so no day is judged against them
  // spawns.jsonl is read line by line; a file that cannot be read is counted in notRead and named, not silently taken as empty.
  const notReadPaths = notReadFiles.map((f) => f.path);
  const f = join(telemetryDir(), 'spawns.jsonl');
  try {
    if (existsSync(f)) {
      for (const line of readLines(f)) {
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
  } catch { notReadPaths.push(f); telemetryUnread = true; }
  const notRead = {
    files: notReadPaths.length,
    paths: notReadPaths,
    sentence: notReadPaths.length
      ? `${notReadPaths.length} file${notReadPaths.length === 1 ? '' : 's'} not read: ${notReadPaths.slice(0, 5).join(', ')}${notReadPaths.length > 5 ? `, and ${notReadPaths.length - 5} more` : ''}`
      : '',
  };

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

    if (telemetryUnread && transcriptSpawns > 0) {
      status = 'unknown';
      unknownDays++;
    } else if (unknownThroughDay !== null && day <= unknownThroughDay && (status === 'idle' || status === 'ok')) {
      status = 'unknown';
      unknownDays++;
    }

    if (status === 'silent') silentDays++;
    else if (status === 'partial') partialDays++;

    const entry = { day, transcriptSpawns, telemetryRows, status };
    if (isToday) entry.partialDay = true;
    out.push(entry);
  }

  return { days: out, silentDays, partialDays, unknownDays, windowDays: days, truncated, timeCut, scope, notRead };
}
