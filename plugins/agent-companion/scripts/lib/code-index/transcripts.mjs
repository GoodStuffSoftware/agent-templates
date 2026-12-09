// Transcript index (ADR 0011, plan 1.8): reads Claude Code session .jsonl files and
// writes searchable rows into the transcripts.db tables. Leaf module: no hooks, no CLI.
//
// Contract with the store core (db.mjs): every function takes a node:sqlite DatabaseSync
// plus opts.schema (default '' = main; 'transcripts' when transcripts.db is ATTACHed).
// ensureSchema() creates the 1.8 tables when the store core has not already done so.
//
// Rules: main sessions keep typed user text and assistant text blocks; subagent sessions keep
// the first user message (brief) and the last assistant text (report), read from the file head
// and tail only. Incremental by byte offset (only complete lines are consumed). Entries dedupe
// on uuid, so a resumed or copied transcript never counts a line twice. Text stays local:
// nothing here uploads or returns text to telemetry (counts only).

import { openSync, readSync, closeSync, fstatSync, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { redact } from '../../../hooks/lib/auto-handoff.mjs';
import { ftsDelete, resetLastRowid, compressText as dbCompressText, decompressText as dbDecompressText, zstdAvailable as dbZstdAvailable } from './db.mjs';
import { splitIdentifier } from './tokens.mjs';

export const ENTRY_TEXT_CAP = 64 * 1024;
export const CUT_MARKER = '\n[... cut at 64 KB ...]';
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 256 * 1024;
const READ_CHUNK = 4 * 1024 * 1024;

export function transcriptsDdl(schema = '') {
  const p = schema ? `${schema}.` : '';
  return [
    `CREATE TABLE IF NOT EXISTS ${p}session(session_id TEXT PRIMARY KEY, parent_id TEXT, kind TEXT CHECK(kind IN ('main','subagent')),
  agent_type TEXT, project TEXT, cwd TEXT, branch TEXT, repo_key TEXT, view_path TEXT, pr INTEGER, pr_state TEXT,
  started_at INTEGER, ended_at INTEGER, source TEXT NOT NULL, source_size INTEGER, source_mtime INTEGER,
  ingested_to INTEGER, source_head TEXT) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS ${p}entry(entry_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, uuid TEXT UNIQUE,
  ts INTEGER NOT NULL, role TEXT NOT NULL CHECK(role IN ('user','assistant','brief','report')),
  chars INTEGER NOT NULL, text_z BLOB NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS ${p}entry_session ON entry(session_id, ts)`,
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${p}entry_fts USING fts5(text, content='', contentless_delete=1, detail='column',
  tokenize='porter unicode61 remove_diacritics 2')`,
  ];
}

export function ensureSchema(db, opts = {}) {
  for (const sql of transcriptsDdl(opts.schema || '')) db.exec(sql);
}

// After an FTS5 contentless delete, run() reports a lastInsertRowid beyond 2^53 and node:sqlite throws
// converting it; BigInt reads avoid that.
function runBig(db, sql, ...params) {
  const st = db.prepare(sql);
  st.setReadBigInts(true);
  return st.run(...params);
}

const pre = (opts) => (opts && opts.schema ? `${opts.schema}.` : '');

// ---------- text helpers ----------

// One codec for both stores (db.mjs): zstd when node:zlib has it, else gzip, one tag byte says which. A row written
// before the tag existed is a bare zstd frame (magic 28 B5 2F FD); it still decodes.
export const compressText = dbCompressText;

export function decompressText(blob) {
  const b = Buffer.from(blob);
  if (b.length >= 4 && b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd) {
    if (!dbZstdAvailable()) throw new Error('zstd data but node:zlib has no zstd');
    return zlib.zstdDecompressSync(b).toString('utf8');
  }
  return dbDecompressText(b);
}

export function stripSystemReminders(text) {
  return String(text).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

// Secrets never enter the index: every stored text passes the plugin's own redact() (hooks/lib/auto-handoff.mjs: token shapes,
// PEM blocks, Bearer values, secret-named assignments, credentials in URLs). On top of it, a bare key/token/secret/password name
// with a long value (redact() only knows compound names such as api_key or client_secret).
const BARE_SECRET = /(\b(?:key|token|secret|passw(?:or)?d|passwd|pwd)["']?\s*[=:]\s*["']?)[A-Za-z0-9_\-+/=.~]{16,}/gi;
export function redactText(text) {
  return redact(text).replace(BARE_SECRET, '$1[redacted]');
}

// The first min(4 KB, ingested_to) bytes, as "<len>:<sha1>": a file replaced at the same path changes this.
const HEAD_HASH_BYTES = 4096;
function headHash(fd, upTo) {
  const len = Math.min(HEAD_HASH_BYTES, Math.max(0, upTo));
  return `${len}:${createHash('sha1').update(readRange(fd, 0, len)).digest('hex')}`;
}
function headMatches(fd, stored) {
  const m = /^(\d+):/.exec(stored || '');
  if (!m) return true; // nothing stored to compare
  return headHash(fd, Number(m[1])) === stored;
}

export function capText(text) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= ENTRY_TEXT_CAP) return text;
  // cut on a character boundary: drop a partial trailing sequence
  return buf.subarray(0, ENTRY_TEXT_CAP).toString('utf8').replace(/�+$/, '') + CUT_MARKER;
}

// Identifier pre-split for FTS: appends, for each identifier-like word (snake, camel, kebab,
// digits), its whole lowercased form without separators and its parts, so "get user name"
// finds getUserName. The split is the code index's own (tokens.mjs), so both stores agree.
export { splitIdentifier };

export function ftsText(text) {
  const extra = [];
  const seen = new Set();
  const re = /[A-Za-z_][A-Za-z0-9_-]{2,}/g;
  let m;
  while ((m = re.exec(text)) !== null && extra.length < 4000) {
    const w = m[0];
    if (!/[_-]|[a-z][A-Z]|[A-Z]{2,}[a-z]|[0-9]/.test(w)) continue;
    if (seen.has(w)) continue;
    seen.add(w);
    const parts = splitIdentifier(w);
    if (parts.length < 2) continue;
    extra.push(parts.join(''), ...parts);
  }
  return extra.length ? `${text}\n${extra.join(' ')}` : text;
}

// ---------- line parsing ----------

export function parseLine(line) {
  const s = typeof line === 'string' ? line.trim() : '';
  if (!s || s[0] !== '{') return null;
  try {
    const o = JSON.parse(s);
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch {
    return null; // malformed or half-written line: skipped, never fatal
  }
}

function tsOf(o) {
  const t = typeof o.timestamp === 'string' || typeof o.timestamp === 'number' ? Date.parse(o.timestamp) : NaN;
  return Number.isFinite(t) ? t : null;
}

function blocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.filter((b) => b && typeof b === 'object') : [];
}

// Typed user text of a user line: null for tool results, meta lines and empty text.
export function userText(o) {
  if (!o || o.type !== 'user' || o.isMeta === true) return null;
  const bs = blocks(o.message && o.message.content);
  if (bs.some((b) => b.type === 'tool_result')) return null;
  const text = stripSystemReminders(bs.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n'));
  return text || null;
}

// Assistant text blocks only (no thinking, no tool_use); null when there is none.
export function assistantText(o) {
  if (!o || o.type !== 'assistant') return null;
  const bs = blocks(o.message && o.message.content);
  const text = bs.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n').trim();
  return text || null;
}

// Rows a main-session line yields: [{uuid, ts, role, text}] (0 or 1 element).
export function extractMainEntry(o) {
  if (!o || typeof o.uuid !== 'string') return null;
  const ts = tsOf(o);
  if (ts === null) return null;
  const u = userText(o);
  if (u) return { uuid: o.uuid, ts, role: 'user', text: u };
  const a = assistantText(o);
  if (a) return { uuid: o.uuid, ts, role: 'assistant', text: a };
  return null;
}

// ---------- file layout ----------

// <projects>/<proj>/<session>.jsonl = main; <projects>/<proj>/<session>/subagents/<agent>.jsonl = subagent.
export function classifySource(file) {
  const id = basename(file).replace(/\.jsonl$/i, '');
  const dir = dirname(file);
  if (basename(dir) === 'subagents') {
    return { kind: 'subagent', session_id: id, parent_id: basename(dirname(dir)) || null };
  }
  return { kind: 'main', session_id: id, parent_id: null };
}

function readRange(fd, start, length) {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, start + got);
    if (n <= 0) break;
    got += n;
  }
  return buf.subarray(0, got);
}

// Complete lines in [start, size): returns {lines, end} where end is the byte offset after the
// last newline consumed (a trailing partial line stays for the next run). Streams in chunks.
function* completeLines(fd, start, size) {
  let pos = start;
  let carry = Buffer.alloc(0);
  while (pos < size) {
    const chunk = readRange(fd, pos, Math.min(READ_CHUNK, size - pos));
    if (!chunk.length) break;
    pos += chunk.length;
    let buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const consumedBase = pos - buf.length;
    let from = 0;
    let nl;
    while ((nl = buf.indexOf(0x0a, from)) !== -1) {
      yield { line: buf.subarray(from, nl).toString('utf8'), end: consumedBase + nl + 1 };
      from = nl + 1;
    }
    carry = Buffer.from(buf.subarray(from));
  }
}

// ---------- ingest ----------

function upsertSession(db, p, row) {
  db.prepare(
    `INSERT INTO ${p}session(session_id,parent_id,kind,agent_type,project,cwd,branch,started_at,ended_at,source,source_size,source_mtime,ingested_to,source_head)
     VALUES(@session_id,@parent_id,@kind,@agent_type,@project,@cwd,@branch,@started_at,@ended_at,@source,@source_size,@source_mtime,@ingested_to,@source_head)
     ON CONFLICT(session_id) DO UPDATE SET
       parent_id=excluded.parent_id, kind=excluded.kind,
       agent_type=COALESCE(excluded.agent_type, agent_type),
       project=COALESCE(excluded.project, project), cwd=COALESCE(excluded.cwd, cwd),
       branch=COALESCE(excluded.branch, branch),
       started_at=MIN(COALESCE(started_at, excluded.started_at), COALESCE(excluded.started_at, started_at)),
       ended_at=MAX(COALESCE(ended_at, excluded.ended_at), COALESCE(excluded.ended_at, ended_at)),
       source=excluded.source, source_size=excluded.source_size, source_mtime=excluded.source_mtime,
       ingested_to=excluded.ingested_to, source_head=excluded.source_head`
  ).run(row);
}

function insertEntry(db, p, sessionId, e) {
  const text = capText(redactText(e.text));
  const r = db
    .prepare(`INSERT OR IGNORE INTO ${p}entry(session_id,uuid,ts,role,chars,text_z) VALUES(?,?,?,?,?,?)`)
    .run(sessionId, e.uuid, e.ts, e.role, text.length, compressText(text));
  if (Number(r.changes) !== 1) return false; // uuid already stored: a resume copy or a re-read
  db.prepare(`INSERT INTO ${p}entry_fts(rowid,text) VALUES(?,?)`).run(Number(r.lastInsertRowid), ftsText(text));
  return true;
}

function deleteSessionEntries(db, p, sessionId, roles) {
  const ph = roles.map(() => '?').join(',');
  const ids = db.prepare(`SELECT entry_id FROM ${p}entry WHERE session_id=? AND role IN (${ph})`).all(sessionId, ...roles);
  ftsDelete(db, `${p}entry_fts`, ids.map((r) => r.entry_id));
  runBig(db, `DELETE FROM ${p}entry WHERE session_id=? AND role IN (${ph})`, sessionId, ...roles);
}

function projectOf(file) {
  const parts = file.split(/[\\/]/);
  const i = parts.lastIndexOf('subagents');
  const dirIdx = i >= 0 ? i - 2 : parts.length - 2;
  return dirIdx >= 0 ? parts[dirIdx] : null;
}

// Ingest one transcript file. Returns counts only: {session_id, kind, entries, skipped, bytes, resumed, unchanged}.
export function ingestFile(db, file, opts = {}) {
  const p = pre(opts);
  const st = statSync(file);
  const cls = classifySource(file);
  const cur = db.prepare(`SELECT source, source_size, source_mtime, ingested_to, source_head FROM ${p}session WHERE session_id=?`).get(cls.session_id);
  const mtime = Math.floor(st.mtimeMs);
  const sameFile = cur && cur.source === file;
  if (sameFile && cur.source_size === st.size && cur.source_mtime === mtime) {
    return { session_id: cls.session_id, kind: cls.kind, entries: 0, skipped: 0, bytes: 0, resumed: false, unchanged: true };
  }
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    if (cls.kind === 'subagent') return ingestSubagent(db, p, fd, file, cls, size, mtime, opts);
    // A file replaced whole at the same path (a sync tool): shorter than the stored offset, or its head no longer matches
    // what was indexed. Drop its rows and read from 0.
    const known = cur && sameFile;
    const replaced = !!known && ((cur.ingested_to || 0) > size || !headMatches(fd, cur.source_head));
    const start = known && !replaced ? cur.ingested_to || 0 : 0;
    return ingestMain(db, p, fd, file, cls, size, mtime, start, opts, replaced);
  } finally {
    closeSync(fd);
  }
}

function ingestMain(db, p, fd, file, cls, size, mtime, start, opts, reset = false) {
  let entries = 0;
  let skipped = 0;
  let end = start;
  let cwd = null;
  let branch = null;
  let first = null;
  let last = null;
  db.exec('BEGIN');
  try {
    if (reset) {
      deleteSessionEntries(db, p, cls.session_id, ['user', 'assistant']);
      // keep the session row and its links (repo_key, view_path, pr, pr_state); reset only what the replaced file defined
      db.prepare(`UPDATE ${p}session SET ingested_to=0, source_head=NULL, started_at=NULL, ended_at=NULL WHERE session_id=?`).run(cls.session_id);
    }
    for (const { line, end: lineEnd } of completeLines(fd, start, size)) {
      end = lineEnd;
      const o = parseLine(line);
      if (!o) {
        if (line.trim()) skipped++;
        continue;
      }
      if (typeof o.cwd === 'string' && o.cwd) cwd = o.cwd;
      if (typeof o.gitBranch === 'string' && o.gitBranch && o.gitBranch !== 'HEAD') branch = o.gitBranch;
      const t = tsOf(o);
      if (t !== null) {
        if (first === null || t < first) first = t;
        if (last === null || t > last) last = t;
      }
      const e = extractMainEntry(o);
      if (e && insertEntry(db, p, cls.session_id, e)) entries++;
    }
    upsertSession(db, p, {
      session_id: cls.session_id, parent_id: cls.parent_id, kind: 'main', agent_type: null,
      project: projectOf(file), cwd, branch, started_at: first, ended_at: last,
      source: file, source_size: size, source_mtime: mtime, ingested_to: end, source_head: headHash(fd, end),
    });
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already closed */ }
    throw err;
  }
  return { session_id: cls.session_id, kind: 'main', entries, skipped, bytes: end - start, resumed: start > 0, replaced: reset, unchanged: false };
}

function ingestSubagent(db, p, fd, file, cls, size, mtime, opts) {
  const headLines = [];
  for (const { line } of completeLines(fd, 0, Math.min(size, HEAD_BYTES))) headLines.push(line);
  // tail: last TAIL_BYTES; drop the first (possibly partial) line unless the read starts at 0
  const tailStart = Math.max(0, size - TAIL_BYTES);
  const tailBuf = readRange(fd, tailStart, size - tailStart).toString('utf8');
  let tailLines = tailBuf.split('\n');
  if (tailStart > 0) tailLines = tailLines.slice(1);
  let brief = null;
  let cwd = null;
  let branch = null;
  let first = null;
  let last = null;
  let agentType = opts.agentType || null;
  let skipped = 0;
  for (const line of headLines) {
    const o = parseLine(line);
    if (!o) { if (line.trim()) skipped++; continue; }
    if (typeof o.cwd === 'string' && o.cwd && !cwd) cwd = o.cwd;
    if (typeof o.gitBranch === 'string' && o.gitBranch && o.gitBranch !== 'HEAD' && !branch) branch = o.gitBranch;
    if (!agentType && typeof o.agentType === 'string') agentType = o.agentType;
    const t = tsOf(o);
    if (t !== null && first === null) first = t;
    if (!brief && typeof o.uuid === 'string' && t !== null) {
      const u = userText(o);
      if (u) brief = { uuid: o.uuid, ts: t, role: 'brief', text: u };
    }
  }
  let report = null;
  for (let i = tailLines.length - 1; i >= 0; i--) {
    const o = parseLine(tailLines[i]);
    if (!o) continue;
    const t = tsOf(o);
    if (t !== null && last === null) last = t;
    if (!report && typeof o.uuid === 'string' && t !== null) {
      const a = assistantText(o);
      if (a) report = { uuid: o.uuid, ts: t, role: 'report', text: a };
    }
    if (report && last !== null) break;
  }
  let entries = 0;
  db.exec('BEGIN');
  try {
    // a still-running subagent grows: replace the previous brief/report, never accumulate
    deleteSessionEntries(db, p, cls.session_id, ['brief', 'report']);
    if (brief && insertEntry(db, p, cls.session_id, brief)) entries++;
    if (report && (!brief || report.uuid !== brief.uuid) && insertEntry(db, p, cls.session_id, report)) entries++;
    upsertSession(db, p, {
      session_id: cls.session_id, parent_id: cls.parent_id, kind: 'subagent', agent_type: agentType,
      project: projectOf(file), cwd, branch, started_at: first, ended_at: last,
      source: file, source_size: size, source_mtime: mtime, ingested_to: size, source_head: null,
    });
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
  const bytes = Math.min(size, HEAD_BYTES) + (size - tailStart);
  return { session_id: cls.session_id, kind: 'subagent', entries, skipped, bytes, resumed: false, unchanged: false };
}

// ---------- links: session -> view -> branch -> PR ----------

const norm = (s) => String(s).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

// views: [{path, repo_key}] (live views from code.db). Longest path prefix of session.cwd wins.
export function linkSessionToView(db, sessionId, views, opts = {}) {
  const p = pre(opts);
  const row = db.prepare(`SELECT cwd FROM ${p}session WHERE session_id=?`).get(sessionId);
  if (!row || !row.cwd) return null;
  const cwd = norm(row.cwd);
  let best = null;
  for (const v of views || []) {
    const vp = norm(v.path);
    if ((cwd === vp || cwd.startsWith(vp + '/')) && (!best || vp.length > best.len)) best = { len: vp.length, v };
  }
  if (!best) return null;
  db.prepare(`UPDATE ${p}session SET repo_key=?, view_path=? WHERE session_id=?`).run(best.v.repo_key ?? null, best.v.path, sessionId);
  return { repo_key: best.v.repo_key ?? null, view_path: best.v.path };
}

export function linkUnlinkedSessions(db, views, opts = {}) {
  const p = pre(opts);
  let n = 0;
  for (const { session_id } of db.prepare(`SELECT session_id FROM ${p}session WHERE view_path IS NULL AND cwd IS NOT NULL`).all()) {
    if (linkSessionToView(db, session_id, views, opts)) n++;
  }
  return n;
}

export function setSessionPr(db, sessionId, pr, prState, opts = {}) {
  const p = pre(opts);
  db.prepare(`UPDATE ${p}session SET pr=?, pr_state=? WHERE session_id=?`).run(pr ?? null, prState ?? null, sessionId);
}

// ---------- query and retention ----------

function ftsQuery(q) {
  const terms = String(q).match(/[A-Za-z0-9]+/g) || [];
  return terms.map((t) => `"${t}"`).join(' ');
}

// ---------- search filters (0.36.1) ----------

/** --since: a duration (36h, 7d, 30m, 2w, 90s) counted back from `now`, or an ISO timestamp. Epoch ms, or null when unreadable. */
export function parseSinceArg(s, now = Date.now()) {
  const str = String(s ?? '').trim();
  const m = /^(\d+(?:\.\d+)?)\s*([smhdw])$/i.exec(str);
  if (m) return now - Number(m[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 }[m[2].toLowerCase()];
  if (!/^\d{4}-\d{2}-\d{2}/.test(str)) return null;
  const t = Date.parse(str);
  return Number.isNaN(t) ? null : t;
}

/** A path as compared by --cwd: slashes forward, no trailing slash, lower case, `/c/x` (Git Bash) read as `c:/x`. */
export function normCwd(s) {
  let n = String(s).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const m = /^\/([a-z])(\/.*)?$/.exec(n);
  if (m) n = `${m[1]}:${m[2] || ''}`;
  return n;
}
const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
// The same normalisation in SQL: the stored cwd keeps its original spelling.
const SQL_CWD = "lower(replace(s.cwd, char(92), '/'))";
const SQL_CWD_GITBASH = "CASE WHEN substr(%c,1,1)='/' AND substr(%c,3,1)='/' THEN substr(%c,2,1)||':'||substr(%c,3) ELSE %c END".replace(/%c/g, SQL_CWD);

export function sessionPrefixError(prefix) {
  return /^[0-9A-Za-z_-]{8,}$/.test(String(prefix)) ? null : 'session needs 8 or more letters, digits, - or _';
}

/**
 * Filters shared by the ranked and the unranked query. All AND-ed, all in SQL.
 * opts.session: exact id or prefix (8+ chars; range scan on the entry_session index). opts.since: epoch ms (entry ts).
 * opts.cwd: path prefix on a component boundary, tested on the small session table.
 */
function filterSql(opts) {
  const where = []; const args = [];
  if (opts.sessionId) { where.push('e.session_id=?'); args.push(opts.sessionId); }
  if (opts.session) { where.push('e.session_id >= ? AND e.session_id < ?'); args.push(String(opts.session), `${opts.session}\uffff`); }
  if (opts.since != null) { where.push('e.ts >= ?'); args.push(Math.floor(Number(opts.since))); }
  if (opts.cwd) {
    const n = normCwd(opts.cwd);
    where.push(`(${SQL_CWD_GITBASH} = ? OR ${SQL_CWD_GITBASH} LIKE ? ESCAPE '\\')`);
    args.push(n, `${likeEscape(n)}/%`);
  }
  return { where, args };
}

const hasFilter = (o) => !!(o.sessionId || o.session || o.since != null || o.cwd);

export function searchEntries(db, query, opts = {}) {
  const p = pre(opts);
  const fq = ftsQuery(query);
  const f = filterSql(opts);
  const cols = 'e.entry_id, e.session_id, e.ts, e.role, e.chars, e.text_z, s.branch, s.pr, s.repo_key, s.cwd, s.source';
  const limit = opts.limit || 20;
  let rows;
  if (fq) {
    rows = db.prepare(
      `SELECT ${cols}
       FROM ${p}entry_fts JOIN ${p}entry e ON e.entry_id=entry_fts.rowid LEFT JOIN ${p}session s ON s.session_id=e.session_id
       WHERE entry_fts MATCH ? ${f.where.map((w) => `AND ${w}`).join(' ')} ORDER BY bm25(entry_fts) LIMIT ?`
    ).all(fq, ...f.args, limit);
  } else if (hasFilter(opts) && (opts.session || opts.sessionId || opts.cwd)) {
    // no words: list matching entries, newest first. Needs a session or cwd filter so it never walks the whole entry table.
    rows = db.prepare(
      `SELECT ${cols}
       FROM ${p}session s JOIN ${p}entry e ON e.session_id=s.session_id
       WHERE ${f.where.join(' AND ')} ORDER BY e.ts DESC, e.entry_id DESC LIMIT ?`
    ).all(...f.args, limit);
  } else return [];
  return rows.map(({ text_z, ...r }) => ({ ...r, text: decompressText(text_z) }));
}

export function pruneOlderThan(db, keepDays, opts = {}) {
  if (!keepDays || keepDays <= 0) return { sessions: 0, entries: 0 };
  const p = pre(opts);
  const cutoff = (opts.now ?? Date.now()) - keepDays * 86400000;
  const old = db.prepare(`SELECT session_id FROM ${p}session WHERE COALESCE(ended_at, started_at, 0) < ?`).all(cutoff);
  let entries = 0;
  db.exec('BEGIN');
  try {
    for (const { session_id } of old) {
      const eids = db.prepare(`SELECT entry_id FROM ${p}entry WHERE session_id=?`).all(session_id).map((r) => r.entry_id);
      ftsDelete(db, `${p}entry_fts`, eids);
      entries += eids.length;
      runBig(db, `DELETE FROM ${p}entry WHERE session_id=?`, session_id);
      runBig(db, `DELETE FROM ${p}session WHERE session_id=?`, session_id);
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
  return { sessions: old.length, entries };
}

export function purgeTranscripts(db, opts = {}) {
  const p = pre(opts);
  const entries = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${p}entry`).get().n);
  const sessions = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${p}session`).get().n);
  db.exec('BEGIN');
  try {
    db.exec(`DELETE FROM ${p}entry_fts`);
    resetLastRowid(db);
    db.exec(`DELETE FROM ${p}entry`);
    db.exec(`DELETE FROM ${p}session`);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
  return { sessions, entries };
}

export function transcriptStats(db, opts = {}) {
  const p = pre(opts);
  const r = db.prepare(`SELECT COUNT(*) AS entries, COALESCE(SUM(chars),0) AS chars, COALESCE(SUM(LENGTH(text_z)),0) AS stored FROM ${p}entry`).get();
  const s = db.prepare(`SELECT COUNT(*) AS n FROM ${p}session`).get();
  return { sessions: Number(s.n), entries: Number(r.entries), chars: Number(r.chars), stored_bytes: Number(r.stored) };
}

// Convenience for the CLI: ingest many files, return summed counts.
export function ingestMany(db, files, opts = {}) {
  const tot = { files: 0, entries: 0, skipped: 0, bytes: 0, unchanged: 0, errors: 0 };
  for (const f of files) {
    try {
      const r = ingestFile(db, f, opts);
      tot.files++;
      tot.entries += r.entries;
      tot.skipped += r.skipped;
      tot.bytes += r.bytes;
      if (r.unchanged) tot.unchanged++;
    } catch {
      tot.errors++;
    }
  }
  return tot;
}
