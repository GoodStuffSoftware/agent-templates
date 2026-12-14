// Read a file line by line with little memory, whatever its size (0.36.21).
//
//   for (const line of readLines(path, { chunkBytes, info })) { ... }
//
// Synchronous. Reads `chunkBytes` (default 1 MiB) at a time and cuts the BYTES at newlines before decoding, so a multi-byte character
// split across two chunks is never torn and a line longer than a chunk is joined once, when its end is found. Only one line plus one
// chunk is in memory at a time (a single line is limited by what a Buffer and a string can hold, about 512 MB of text).
//   - A trailing "\r" is dropped (CRLF files). Empty lines are yielded as ''.
//   - The last line is yielded even without a final newline. Then `info.unterminated` is true while that line is being handled: the
//     file may still be growing and the line may be unfinished.
//   - The file is read to the end it has when the reads return nothing, so a file that grows during the read is followed to the end it
//     has at that moment.
//   - Unlike the tail readers in the hooks, an error is NOT swallowed: opening or reading can throw, and the caller decides what a
//     file it could not read means. The file is closed in every case.
// `info.bytes` is the number of bytes read so far.
import { openSync, readSync, closeSync, readFileSync } from 'node:fs';

export const DEFAULT_CHUNK_BYTES = 1 << 20;

export function* readLines(path, { chunkBytes = DEFAULT_CHUNK_BYTES, info = {} } = {}) {
  const size = Math.max(1, Math.floor(Number(chunkBytes)) || DEFAULT_CHUNK_BYTES);
  info.unterminated = false;
  info.bytes = 0;
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(size);
    let carry = []; // pieces of a line that goes on in the next chunk (copies: buf is reused)
    for (;;) {
      const n = readSync(fd, buf, 0, size, null);
      if (n <= 0) break;
      info.bytes += n;
      const view = buf.subarray(0, n);
      let start = 0;
      let nl;
      while ((nl = view.indexOf(10, start)) >= 0) {
        let piece = view.subarray(start, nl);
        if (carry.length) { carry.push(Buffer.from(piece)); piece = Buffer.concat(carry); carry = []; }
        start = nl + 1;
        yield decode(piece);
      }
      if (start < n) carry.push(Buffer.from(view.subarray(start)));
    }
    if (carry.length) {
      info.unterminated = true;
      yield decode(carry.length === 1 ? carry[0] : Buffer.concat(carry));
      info.unterminated = false;
    }
  } finally {
    try { closeSync(fd); } catch { /* nothing left to do */ }
  }
}

function decode(b) {
  const end = b.length && b[b.length - 1] === 13 ? b.length - 1 : b.length;
  return b.toString('utf8', 0, end);
}

// A reader for the measuring scripts that must say what they did not read. Same lines as readLines, but a file that cannot be
// opened or read is NOT thrown: it is added to `unread` ({ file, why }) and the lines read before the error stand. A file that
// does not exist is no file, not an unread one (a log nothing has written yet). Pass the same `unread` array for every file of a
// run and print unreadNote(unread) once.
export function* readLinesCounted(path, { chunkBytes, info, unread } = {}) {
  try {
    yield* readLines(path, { chunkBytes, info });
  } catch (e) {
    if (e && e.code === 'ENOENT') return;
    if (Array.isArray(unread)) unread.push({ file: path, why: (e && (e.code || e.message)) || 'read error' });
  }
}

// '' when every file was read; otherwise "N files not read" (names after a colon when `names`, at most `max` of them).
export function unreadNote(unread, { names = true, max = 5 } = {}) {
  const n = Array.isArray(unread) ? unread.length : 0;
  if (!n) return '';
  const list = names ? `: ${unread.slice(0, max).map((u) => String(u.file).split(/[\\/]/).pop()).join(', ')}${n > max ? `, and ${n - max} more` : ''}` : '';
  return `${n} ${n === 1 ? 'file' : 'files'} not read${list}`;
}

// The unread files of a run that must not write on partial data, as one line: "1 file not read: knowledge-lessons.jsonl (EISDIR)".
// Names and error codes, at most `max` of them.
export function unreadWhy(unread, { max = 5 } = {}) {
  const n = Array.isArray(unread) ? unread.length : 0;
  if (!n) return '';
  const list = unread.slice(0, max).map((u) => `${String(u.file).split(/[\\/]/).pop()} (${u.why})`).join(', ');
  return `${n} ${n === 1 ? 'file' : 'files'} not read: ${list}${n > max ? `, and ${n - max} more` : ''}`;
}

// A file that exists but cannot be read is added to `unread`; a missing file is not. For a file whose bytes are not wanted here, only
// whether it can be read (the rule store, which the store reader takes for "missing" on any error).
export function checkReadable(path, unread) {
  try { readFileSync(path); } catch (e) {
    if (e && e.code === 'ENOENT') return true;
    if (Array.isArray(unread)) unread.push({ file: path, why: (e && (e.code || e.message)) || 'read error' });
    return false;
  }
  return true;
}
