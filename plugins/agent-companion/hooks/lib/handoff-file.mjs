// Proof that the file a report gives as its handoff was changed during the worker's run (0.36.21).
//
// Why: a worker may write its handoff with any program (a python one-liner, a script of its own); the transcript patterns in handoff-final.mjs know only some
// ways to write a file. The general proof is the file itself: the report names it, and its modified time lies between the worker's start and its end.
//
// When: at SubagentStop, once, one stat. The result is stored (handoff-file.jsonl, one row per report that names a handoff file) so that counting later, days
// later, gives the same answer: a file that changed again after the run, or was deleted, cannot flip a stored row. A run with no row (an older run, or a
// report that named no file) is judged by its transcript alone, as before. The transcript's own proof stays valid on its own; this only adds to it.
import { statSync, openSync, readSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const HANDOFF_FILE_LOG = 'handoff-file.jsonl';
// The plugin writes its own automatic record (lib/auto-handoff.mjs, <stem>-<agent id>-auto-handoff.md) during the run, by writing a new file and renaming it into place. Its
// modified time alone proves nothing: it counts only when the file was changed AFTER that write (modified time later than the file's creation time by more than a timestamp step).
export const isAutoRecord = (p) => /-auto-handoff\.md$/i.test(String(p || ''));
export const END_GRACE_MS = 5000; // a file system's timestamp step and the gap between the last write and this check

// The path as this machine opens it: ~/x is the home folder, /c/x (Git Bash) is C:/x on Windows, a relative path is resolved against cwd. C:\x and C:/x need no change on Windows
// and name nothing on another system (so they never prove anything there). Pure: platform and home can be passed.
export function localPath(p, cwd, { platform = process.platform, home = homedir() } = {}) {
  let s = String(p || '').trim();
  if (!s) return '';
  const lib = platform === 'win32' ? path.win32 : path.posix;
  if (s === '~' || /^~[\\/]/.test(s)) s = lib.join(home, s.slice(2));
  else if (platform === 'win32') {
    const m = /^[\\/](?:cygdrive[\\/])?([A-Za-z])(?:[\\/](.*))?$/.exec(s); // /c/x and /cygdrive/c/x
    if (m) s = `${m[1].toUpperCase()}:/${m[2] || ''}`;
  }
  return lib.isAbsolute(s) ? lib.normalize(s) : lib.resolve(cwd || process.cwd(), s);
}

// { changed, mtimeMs } for a path, or null when it is missing or unreadable. changed: the modified time is from the worker's start to a short time after its end.
// stat is injectable for tests.
export function changedDuringRun(file, startMs, endMs, { stat = statSync, graceMs = END_GRACE_MS, afterCreate = isAutoRecord(file) } = {}) {
  if (!file || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  let st; try { st = stat(file); } catch { return null; }
  if (!st || (typeof st.isFile === 'function' && !st.isFile())) return null;
  let changed = st.mtimeMs >= startMs && st.mtimeMs <= endMs + graceMs;
  if (changed && afterCreate) changed = st.birthtimeMs > 0 && st.mtimeMs - st.birthtimeMs > END_GRACE_MS / 2;
  return { changed, mtimeMs: Math.round(st.mtimeMs) };
}

// The worker's start: the first timestamp in its transcript (read from the first 64 KB only, the first record can be a long brief), else null.
export function transcriptStartMs(file) {
  let fd = -1;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(65536); const n = readSync(fd, buf, 0, buf.length, 0);
    const m = /"timestamp"\s*:\s*"([^"]+)"/.exec(buf.toString('utf8', 0, n));
    const t = m ? Date.parse(m[1]) : NaN;
    return Number.isFinite(t) ? t : null;
  } catch { return null; } finally { if (fd >= 0) try { closeSync(fd); } catch { /* ignore */ } }
}

// The row for handoff-file.jsonl: null when the report names no file or its start is unknown. The path is stored as the report gave it.
export function handoffFileRow(p, declared, transcript, { now = Date.now(), stat, platform, home } = {}) {
  if (!declared || !p || !p.agent_id) return null;
  if (/^[\\/]{2}/.test(declared)) return null; // a network path can block a stat; the transcript decides
  const start = transcriptStartMs(transcript);
  if (start == null) return null;
  const r = changedDuringRun(localPath(declared, p.cwd, { platform, home }), start, now, { stat });
  return {
    at: new Date(now).toISOString(), session_id: p.session_id, agent_id: p.agent_id, agent_type: p.agent_type,
    path: declared, found: !!r, changed: !!(r && r.changed), mtime: r ? new Date(r.mtimeMs).toISOString() : null, start: new Date(start).toISOString(),
  };
}
