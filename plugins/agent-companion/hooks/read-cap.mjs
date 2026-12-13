// Read cap for subagents (0.31.62): a worker that Reads a whole large text file fills its context (about 21 worker runs hit the 110K
// hand-off on 2026-11-21, mostly that way). A Read with no `limit` on a text file longer than `read_cap_lines` (default 300) is
// rewritten to `limit: <read_cap_lines>` and the agent is told, in the same reply, how many lines the file has and how to read the rest.
//
// Output (hooks docs, PreToolUse decision control, checked 2026-11-21): hookSpecificOutput.updatedInput REPLACES the whole input
// object (so the original fields are carried over) and hookSpecificOutput.additionalContext is added next to the tool result. Neither
// needs a permissionDecision, so none is sent and a permission prompt is never skipped (tests/no-allow-decision.test.mjs).
//
// Untouched: the main thread (callerIsSubagent: payloads from inside a subagent carry agent_id), a Read that has a limit or pages,
// images, PDFs, notebooks, a file with a NUL byte near the start, a file that does not exist, and any file with at most
// `read_cap_lines` lines left to read from the offset. read_cap (default true) is the opt-out; CLAUDE_PLUGIN_OPTION_READ_CAP=0 also works.
// Fails open: any error lets the Read run unchanged. Read-dedupe (hooks/read-dedupe.mjs) is registered beside this and records what the
// Read actually returned, so a capped Read is not mistaken for a whole-file one.

import { openSync, readSync, closeSync, statSync, realpathSync } from 'node:fs';
import { resolve, extname, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { readStdin, opt, passthrough, writeAndExit, callerIsSubagent, appendLog, normalizePath } from './lib/context.mjs';
import { isServedCall } from './lib/delegation.mjs';
import { fileURLToPath } from 'node:url';

const IS_MAIN = (() => { try { return !!process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); } catch { return false; } })();
const NARROW_CONTEXT = 3;

// Code index narrowing (0.36.0, options code_index and code_index_read_narrow, both off by default): a symbol this agent named in its
// last 5 search/grep calls that is defined in the file gives { start, end, name } = its range plus NARROW_CONTEXT lines each side.
// Read-only index access, fails open to null.
export async function narrowRange(p, file) {
  try {
    const h = await import('./lib/code-index-hook.mjs');
    if (!h.gateOn('code_index', 'code_index_read_narrow')) return null;
    const t0 = Date.now();
    const names = h.namedSymbols(String(p.session_id ?? ''), String(p.agent_id ?? ''));
    const log = (outcome, extra = {}) => { h.logRow('code_index', 'rewrite', p, { tool: 'Read', kind: 'read-narrow', outcome, ms: Date.now() - t0, ...extra }); return null; };
    if (!names.length) return null;
    const root = h.findRoot(resolve(file, '..'));
    if (!root) return null;
    const r = await h.loadRepos();
    const db = await h.openIndexRo();
    if (!db) return log('pass:no-index');
    try {
      const view = db.prepare('SELECT view_id FROM view WHERE path = ? AND state = \'live\'').get(r.normPath(root));
      if (!view) return log('pass:not-indexed');
      const rel = relative(resolve(root), resolve(file)).split(sep).join('/');
      const q = db.prepare('SELECT s.start_line AS a, s.end_line AS b FROM view_file vf JOIN symbol s ON s.content_id = vf.content_id JOIN name n ON n.name_id = s.name_id WHERE vf.view_id = ? AND vf.path = ? AND n.name = ? ORDER BY s.start_line LIMIT 1');
      for (const name of [...names].reverse()) {
        const hit = q.get(view.view_id, rel, name);
        if (hit) {
          const start = Math.max(1, hit.a - NARROW_CONTEXT);
          h.logRow('code_index', 'rewrite', p, { tool: 'Read', kind: 'read-narrow', outcome: 'rewritten', path: r.hashId(resolve(file)), ms: Date.now() - t0 });
          return { start, end: hit.b + NARROW_CONTEXT, name };
        }
      }
      return log('pass:symbol-not-in-file');
    } finally { h.closeQuiet(db); }
  } catch { return null; }
}

const READ_CAP_LINES_DEFAULT = 300;
const SKIP_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.heic', '.avif', '.pdf', '.ipynb']);

// Line count of a file by chunked reads; null when the first 8 KB hold a NUL byte (binary). A last line without a newline counts.
function countLines(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(1024 * 1024);
    let lines = 0;
    let lastByte = 10;
    let first = true;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      if (first) { first = false; if (buf.subarray(0, Math.min(n, 8192)).includes(0)) return null; }
      const chunk = buf.subarray(0, n);
      for (let j = chunk.indexOf(10); j >= 0; j = chunk.indexOf(10, j + 1)) lines += 1; // native scan, not a JS byte loop
      lastByte = buf[n - 1];
    }
    return lastByte === 10 ? lines : lines + 1;
  } catch { return null; } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } } }
}

// The same 12-hex id read-dedupe.mjs writes for a path (sha256 of the normalised absolute path). Inlined so a Read does not load that
// 500-line module, and so a load error there cannot break this hook.
const pathHashOf = (absFile) => createHash('sha256').update(normalizePath(absFile)).digest('hex').slice(0, 12);

// null: let the Read run as it is. Else { updatedInput, text }.
export async function capRead(p, cap) {
  if (!p || p.tool_name !== 'Read' || !callerIsSubagent(p) || isServedCall(p)) return null;
  const input = p.tool_input;
  if (!input || typeof input !== 'object' || typeof input.file_path !== 'string' || !input.file_path) return null;
  if (input.limit !== undefined && input.limit !== null) return null;
  if (input.allow_large === true) return null; // the worker asked for the whole file on purpose
  if (input.pages !== undefined && input.pages !== null && input.pages !== '') return null;
  if (SKIP_EXT.has(extname(input.file_path).toLowerCase())) return null;
  const offset = Number.isInteger(input.offset) && input.offset >= 1 ? input.offset : 1;
  const file = resolve(typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd(), input.file_path);
  const st = statSync(file);
  if (!st.isFile() || st.size <= cap) return null; // at least one byte per line: at most `cap` lines
  const total = countLines(file);
  if (total === null || total - (offset - 1) <= cap) return null;
  if (offset === 1 && (input.offset === undefined || input.offset === null)) {
    const n = await narrowRange(p, file);
    if (n) {
      const limit = Math.min(n.end - n.start + 1, cap);
      const text = `[agent-companion] read cap: ${input.file_path} has ${total} lines; this Read was narrowed to lines ${n.start}-${n.start + limit - 1} (${n.name}, which you searched for) to keep your context small. `
        + `For other parts, Read with an offset and a limit of at most ${cap}.`;
      try { appendLog('read-cap.jsonl', { at: new Date().toISOString(), session_id: String(p.session_id ?? ''), agent_id: String(p.agent_id), path_hash: pathHashOf(file), file_lines: total, capped_to: limit, narrowed: true }); } catch { /* telemetry */ }
      return { updatedInput: { ...input, offset: n.start, limit }, text };
    }
  }
  const end = offset + cap - 1;
  const text = `[agent-companion] read cap: ${input.file_path} has ${total} lines, so this Read was capped to lines ${offset}-${end} (limit ${cap}) to keep your context small. `
    + `For the rest, Read with offset=${end + 1} and a limit of at most ${cap}, or grep -n for the names you need first and Read only those lines (offset and limit of at most 80).`;
  // 0.35.0: one telemetry/read-cap.jsonl row per capped Read; a failure here never changes the reply.
  try {
    appendLog('read-cap.jsonl', { at: new Date().toISOString(), session_id: String(p.session_id ?? ''), agent_id: String(p.agent_id), path_hash: pathHashOf(file), file_lines: total, capped_to: cap });
  } catch { /* telemetry never changes the Read */ }
  return { updatedInput: { ...input, limit: cap }, text };
}

if (IS_MAIN) try {
  if (!opt('read_cap', true)) passthrough();
  let cap = Number(opt('read_cap_lines', READ_CAP_LINES_DEFAULT));
  if (!Number.isFinite(cap) || cap < 1) cap = READ_CAP_LINES_DEFAULT;
  const r = await capRead(readStdin(), Math.floor(cap));
  if (!r) passthrough();
  writeAndExit(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: r.updatedInput, additionalContext: r.text } }));
} catch {
  passthrough();
}
