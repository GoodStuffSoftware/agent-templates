// Code index store core (ADR 0011): code.db and transcripts.db on node:sqlite.
//
// Zero dependencies. node:sqlite is loaded lazily so a Node without it (before
// 22.13) only turns the feature off: sqliteAvailable() says so, nothing throws
// at import time. State lives outside the plugin folder:
// <state root>/state/code-index/{code.db,transcripts.db}.
//
// Contract other legs import:
//   sqliteAvailable(), zstdAvailable(), codeIndexDir(), codeDbPath(), transcriptsDbPath(),
//   SCHEMA_VERSION, TRANSCRIPTS_SCHEMA_VERSION,
//   openCodeDb(opts), openTranscriptsDb(opts), closeDb(db),
//   transaction(db, fn), getMeta(db, key), setMeta(db, key, value),
//   internName(db, name), compressText(str), decompressText(buf),
//   withWriteLock(db, fn), takeLock, dropLock, refreshLock, touchLock, adoptLock, lockHolder, lockPath, LockBusyError
// Opened handles are plain node:sqlite DatabaseSync objects (prepare/exec/run).

import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { mkdirSync, existsSync, openSync, closeSync, writeSync, readFileSync, writeFileSync, unlinkSync, statSync, renameSync, linkSync } from 'node:fs';
import * as zlib from 'node:zlib';
import { stateDir } from '../../../hooks/lib/context.mjs';

const require = createRequire(import.meta.url);

export const SCHEMA_VERSION = 2;
export const TRANSCRIPTS_SCHEMA_VERSION = 2;
export const TOKENIZER_VERSION = 2;

let _sqlite;
function loadSqlite() {
  if (_sqlite !== undefined) return _sqlite;
  try {
    // Silence the ExperimentalWarning on Nodes where it still prints.
    const origEmit = process.emitWarning;
    process.emitWarning = (w, ...rest) => {
      const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
      if (type === 'ExperimentalWarning' || /sqlite/i.test(String(w))) return;
      return origEmit.call(process, w, ...rest);
    };
    try { _sqlite = require('node:sqlite'); } finally { process.emitWarning = origEmit; }
  } catch { _sqlite = null; }
  return _sqlite;
}

/** True when node:sqlite loads and the bundled SQLite has FTS5 with contentless_delete. */
let _avail;
export function sqliteAvailable() {
  if (_avail !== undefined) return _avail;
  const m = loadSqlite();
  if (!m || !m.DatabaseSync) return (_avail = false);
  try {
    const db = new m.DatabaseSync(':memory:');
    db.exec("CREATE VIRTUAL TABLE t USING fts5(a, content='', contentless_delete=1)");
    db.close();
    _avail = true;
  } catch { _avail = false; }
  return _avail;
}

export function zstdAvailable() {
  return typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function';
}

/** zstd (level 9) when node:zlib has it, else gzip; a one-byte tag says which. */
export function compressText(str) {
  const raw = Buffer.from(String(str), 'utf8');
  if (zstdAvailable()) {
    const z = zlib.zstdCompressSync(raw, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 9 } });
    return Buffer.concat([Buffer.from([1]), z]);
  }
  return Buffer.concat([Buffer.from([2]), zlib.gzipSync(raw)]);
}

export function decompressText(buf) {
  const b = Buffer.from(buf);
  const tag = b[0];
  const body = b.subarray(1);
  if (tag === 1) {
    if (!zstdAvailable()) throw new Error('zstd data but node:zlib has no zstd');
    return zlib.zstdDecompressSync(body).toString('utf8');
  }
  if (tag === 2) return zlib.gunzipSync(body).toString('utf8');
  throw new Error('unknown compression tag ' + tag);
}

export function codeIndexDir() {
  const d = join(stateDir(), 'code-index');
  try { mkdirSync(d, { recursive: true }); } catch { /* fail open */ }
  return d;
}
export const codeDbPath = () => join(codeIndexDir(), 'code.db');
export const transcriptsDbPath = () => join(codeIndexDir(), 'transcripts.db');

// ---- schemas ---------------------------------------------------------------

const CODE_V1 = `
CREATE TABLE repo(repo_id INTEGER PRIMARY KEY,
  common_dir TEXT NOT NULL UNIQUE,
  key TEXT NOT NULL UNIQUE,
  main_path TEXT NOT NULL, main_branch TEXT, origin TEXT,
  stack TEXT NOT NULL DEFAULT '[]',
  excluded INTEGER NOT NULL DEFAULT 0, exclude_reason TEXT, seen_at INTEGER NOT NULL);
CREATE TABLE view(view_id INTEGER PRIMARY KEY, repo_id INTEGER NOT NULL REFERENCES repo,
  path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK(kind IN ('main','worktree','clone')),
  branch TEXT, head TEXT, base TEXT,
  synced_at INTEGER, swept_at INTEGER, state TEXT NOT NULL DEFAULT 'live');
CREATE TABLE content(content_id INTEGER PRIMARY KEY, oid TEXT NOT NULL UNIQUE,
  lang TEXT, size INTEGER NOT NULL, parse TEXT NOT NULL,
  parser TEXT, indexed_at INTEGER NOT NULL);
CREATE TABLE view_file(view_id INTEGER NOT NULL REFERENCES view ON DELETE CASCADE, path TEXT NOT NULL,
  content_id INTEGER NOT NULL REFERENCES content, mtime_ms INTEGER, size INTEGER,
  PRIMARY KEY(view_id, path)) WITHOUT ROWID;
CREATE INDEX view_file_content ON view_file(content_id);
CREATE TABLE name(name_id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE symbol(symbol_id INTEGER PRIMARY KEY, content_id INTEGER NOT NULL REFERENCES content ON DELETE CASCADE,
  ord INTEGER NOT NULL, parent_ord INTEGER, name_id INTEGER NOT NULL, qual TEXT NOT NULL, kind TEXT NOT NULL,
  sig TEXT,
  sig_hash TEXT NOT NULL, body_hash TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
  UNIQUE(content_id, ord));
CREATE INDEX symbol_name ON symbol(name_id);
CREATE TABLE xref(content_id INTEGER NOT NULL REFERENCES content ON DELETE CASCADE, line INTEGER NOT NULL,
  name_id INTEGER NOT NULL, kind TEXT NOT NULL,
  in_ord INTEGER,
  PRIMARY KEY(content_id, line, name_id, kind)) WITHOUT ROWID;
CREATE INDEX xref_name ON xref(name_id);
CREATE VIRTUAL TABLE symbol_fts USING fts5(name, qual, sig, content='', contentless_delete=1,
  tokenize='unicode61 remove_diacritics 0', prefix='2 3');
CREATE VIRTUAL TABLE content_fts USING fts5(idents, content='', contentless_delete=1, detail='none',
  tokenize='unicode61 remove_diacritics 0');
CREATE TABLE anchor(memory TEXT NOT NULL, idx INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'frontmatter' CHECK(origin IN ('frontmatter','derived')),
  repo_key TEXT, path TEXT, symbol TEXT, kind TEXT,
  sig_hash TEXT, body_hash TEXT, rev TEXT,
  status TEXT NOT NULL,
  resolved_path TEXT, checked_at INTEGER, PRIMARY KEY(memory, origin, idx)) WITHOUT ROWID;
CREATE INDEX anchor_path ON anchor(repo_key, path);
`;

const TRANSCRIPTS_V1 = `
CREATE TABLE session(session_id TEXT PRIMARY KEY, parent_id TEXT, kind TEXT CHECK(kind IN ('main','subagent')),
  agent_type TEXT, project TEXT, cwd TEXT, branch TEXT, repo_key TEXT, view_path TEXT, pr INTEGER, pr_state TEXT,
  started_at INTEGER, ended_at INTEGER, source TEXT NOT NULL, source_size INTEGER, source_mtime INTEGER,
  ingested_to INTEGER) WITHOUT ROWID;
CREATE TABLE entry(entry_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, uuid TEXT UNIQUE,
  ts INTEGER NOT NULL, role TEXT NOT NULL CHECK(role IN ('user','assistant','brief','report')),
  chars INTEGER NOT NULL, text_z BLOB NOT NULL);
CREATE INDEX entry_session ON entry(session_id, ts);
CREATE VIRTUAL TABLE entry_fts USING fts5(text, content='', contentless_delete=1, detail='column',
  tokenize='porter unicode61 remove_diacritics 2');
`;

// 0.36.0 fix round. Both migrations are the forced rebuild: they empty the derived rows, and the next index pass or ingest
// refills them from the repos and the .jsonl files (nothing else holds the data, so nothing is lost).
// code V2: secret-named files (.env*, *.pem, *.key, credentials*.json) are now excluded; rows built before must go.
// What makes "the next pass refills it" true (a 0.36.0 review found it did not):
//  - the per-view directory snapshots (meta sweep.dirs.<id>) go too. A snapshot over an EMPTY view_file looks "unchanged" to the sweep,
//    so nothing would ever be queued for reindex and view.head would stay NULL for good;
//  - view.swept_at is cleared, so a non-forced freshen sees the view as due;
//  - the store tokenizer meta is set to 0 (not to the current version; migrate() leaves it alone on upgrades). That puts every view on
//    the existing forced whole-view route (viewTokenizerStale): the sweep reports full, the sweep command and the worker run reindexView,
//    which refills the view and marks it current again (markViewTokenized), and grep falls back to the real grep until then.
const CODE_V2 = `
DELETE FROM view_file;
DELETE FROM xref;
DELETE FROM symbol;
DELETE FROM content;
INSERT INTO symbol_fts(symbol_fts) VALUES('delete-all');
INSERT INTO content_fts(content_fts) VALUES('delete-all');
UPDATE view SET head=NULL, base=NULL, synced_at=NULL, swept_at=NULL;
DELETE FROM meta WHERE key LIKE 'sweep.dirs.%' OR key LIKE 'tokenizer.view.%';
INSERT INTO meta(key, value) VALUES('tokenizer', '0') ON CONFLICT(key) DO UPDATE SET value=excluded.value;
`;
// transcripts V2: stored text is now redacted (rows built before hold raw text and an FTS index of it), and sessions carry a
// head hash for the replaced-file check. The FTS table is contentless: drop and recreate it.
const TRANSCRIPTS_V2 = `
DELETE FROM entry;
DELETE FROM session;
DROP TABLE entry_fts;
CREATE VIRTUAL TABLE entry_fts USING fts5(text, content='', contentless_delete=1, detail='column',
  tokenize='porter unicode61 remove_diacritics 2');
ALTER TABLE session ADD COLUMN source_head TEXT;
`;

// Ordered migrations: MIGRATIONS[n-1] upgrades schema n-1 -> n. Append only.
const CODE_MIGRATIONS = [CODE_V1, CODE_V2];
const TRANSCRIPT_MIGRATIONS = [TRANSCRIPTS_V1, TRANSCRIPTS_V2];

function applyPragmas(db, { readOnly, busyTimeoutMs }) {
  db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyTimeoutMs))}`);
  db.exec('PRAGMA foreign_keys=ON');
  if (!readOnly) {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA synchronous=NORMAL');
  }
}

function schemaVersionOf(db) {
  const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='meta'").get();
  if (!has) return 0;
  const r = db.prepare("SELECT value FROM meta WHERE key='schema'").get();
  return r ? Number(r.value) || 0 : 0;
}

/** Schema version of an ATTACHed store (0 when it has no meta table). */
function attachedSchemaVersion(db, schema) {
  try { const r = db.prepare(`SELECT value FROM ${schema}.meta WHERE key='schema'`).get(); return r ? Number(r.value) || 0 : 0; } catch { return 0; }
}

/**
 * Run the schema migrations up to `target`. `lockFile` (code.db only) is the single-writer lock.json: an upgrade step (schema >= 1) EMPTIES
 * derived rows, which would pull content_id and view_file rows out from under a worker that is mid-batch, so it runs holding that lock
 * (waits LOCK_WAIT_MS, then LockBusyError). A process that already holds the lock (the index worker takes it before it opens the db) just
 * proceeds: taking it again would deadlock against itself. Creating a fresh store (schema 0) needs no lock. The transcripts store passes no
 * lockFile on purpose: its writers (ingest) are not under that lock and write in short SQLite transactions, which BEGIN IMMEDIATE below
 * already orders against the migration; waiting on a build's multi-minute lock would only make ingest fail.
 */
function migrate(db, migrations, target, lockFile = '') {
  const start = schemaVersionOf(db);
  if (start > target) throw new Error(`code-index store schema ${start} is newer than this plugin (${target})`);
  if (start >= target) return start;
  if (lockFile && start >= 1) return withMigrationLock(lockFile, () => migrateSteps(db, migrations, target));
  return migrateSteps(db, migrations, target);
}

function withMigrationLock(path, fn) {
  const held = parseLock(readLockRaw(path) || '');
  if (held && held.pid === process.pid) return fn(); // this process is the holder already
  const deadline = Date.now() + LOCK_WAIT_MS;
  let wait = 10;
  while (!takeLock({ kind: 'migrate' }, path)) {
    if (Date.now() >= deadline) throw new LockBusyError(path);
    sleepSync(wait);
    wait = Math.min(100, wait * 2);
  }
  try { return fn(); } finally { dropLock(path); }
}

function migrateSteps(db, migrations, target) {
  let v = schemaVersionOf(db);
  let created = false; // this call is building the store from nothing
  while (v < target) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Read the version again under the write lock: a second first-open that waited here must not run the DDL twice.
      v = schemaVersionOf(db);
      if (v >= target) { db.exec('COMMIT'); break; }
      const sql = migrations[v];
      if (v === 0) db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID');
      db.exec(sql);
      // FTS5 writes (delete-all, drop, create) can leave last_insert_rowid above 2^53, after which node:sqlite throws on the next run()
      // (see resetLastRowid). Put a small one back before the meta writes below.
      resetLastRowid(db);
      if (v === 0) created = true;
      v += 1;
      db.prepare("INSERT INTO meta(key, value) VALUES('schema', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(v));
      // A store built from nothing is current by definition, whatever its steps wrote (this stamp comes after the code V2 step's 0). An
      // UPGRADE must not claim that: the code V2 step sets it to 0 so every view is rebuilt, and an upgraded store keeps that 0.
      if (created) db.prepare("INSERT INTO meta(key, value) VALUES('tokenizer', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(TOKENIZER_VERSION));
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }
  return v;
}

function openRaw(path, { readOnly = false, busyTimeoutMs = 5000 } = {}) {
  const m = loadSqlite();
  if (!m || !sqliteAvailable()) throw new Error('node:sqlite with FTS5 is not available');
  const db = new m.DatabaseSync(path, readOnly ? { readOnly: true } : {});
  applyPragmas(db, { readOnly, busyTimeoutMs });
  return db;
}

/**
 * .vue rows get lang 'vue' so the refill reads them for symbols: rows stored before .vue was a language (lang NULL), and rows an older plugin
 * version wrote or reset to NULL since (several versions share this store, and an older retry pass rewrites lang). So no once-only mark: at most once
 * an hour per store, and only a read when nothing needs it. The attempt is short (a busy store skips it until the next open) and takes no other row.
 */
const VUE_RECHECK_MS = 3600_000;
function stampVueRows(db, busyTimeoutMs) {
  try {
    if (Date.now() - (Number(getMeta(db, 'vue-lang-at')) || 0) < VUE_RECHECK_MS) return;
    db.exec('PRAGMA busy_timeout=250');
    const due = db.prepare("SELECT 1 AS x FROM content c WHERE c.lang IS NULL AND EXISTS (SELECT 1 FROM view_file vf WHERE vf.content_id = c.content_id AND vf.path LIKE '%.vue') LIMIT 1").get();
    transaction(db, () => {
      if (due) db.exec("UPDATE content SET lang = 'vue' WHERE lang IS NULL AND content_id IN (SELECT content_id FROM view_file WHERE path LIKE '%.vue')");
      setMeta(db, 'vue-lang-at', Date.now());
    });
  } catch { /* best effort: tried again at the next open */ } finally { try { db.exec(`PRAGMA busy_timeout=${Math.floor(busyTimeoutMs)}`); } catch { /* ignore */ } }
}

/**
 * Open code.db. Writers (default) create and migrate it. readOnly handles (hooks)
 * never migrate and use a short busy timeout; they fail with an Error when the
 * file is missing or older than this plugin expects (callers fail open).
 * opts: {path, readOnly=false, busyTimeoutMs (5000 write, 50 readOnly), attachTranscripts=false}
 * With attachTranscripts the transcripts store is attached as schema `tr`.
 */
export function openCodeDb(opts = {}) {
  const readOnly = !!opts.readOnly;
  const path = opts.path || codeDbPath();
  const busyTimeoutMs = opts.busyTimeoutMs ?? (readOnly ? 50 : 5000);
  if (readOnly && !existsSync(path)) throw new Error('code index not built');
  const db = openRaw(path, { readOnly, busyTimeoutMs });
  if (!readOnly && path !== ':memory:') lockState(db).path = join(dirname(path), 'lock.json');
  try {
    if (readOnly) {
      if (schemaVersionOf(db) < SCHEMA_VERSION) throw new Error('code index schema too old');
    } else {
      migrate(db, CODE_MIGRATIONS, SCHEMA_VERSION, path === ':memory:' ? '' : join(dirname(path), 'lock.json'));
      stampVueRows(db, busyTimeoutMs);
    }
    if (opts.attachTranscripts) {
      const tpath = opts.transcriptsPath || (opts.path ? join(opts.path, '..', 'transcripts.db') : transcriptsDbPath());
      if (!readOnly) { const t = openRaw(tpath, { busyTimeoutMs }); try { migrate(t, TRANSCRIPT_MIGRATIONS, TRANSCRIPTS_SCHEMA_VERSION); } finally { t.close(); } }
      else if (!existsSync(tpath)) throw new Error('transcripts store not built');
      db.prepare('ATTACH DATABASE ? AS tr').run(tpath);
      // A read-only handle never migrates. A transcripts store older than this plugin still holds raw (unredacted) text and an FTS index of it:
      // treat it as absent (openSearchDb falls back to code-only) until a writer migrates it.
      if (readOnly && attachedSchemaVersion(db, 'tr') < TRANSCRIPTS_SCHEMA_VERSION) throw new Error('transcripts schema too old');
    }
  } catch (e) {
    try { db.close(); } catch { /* ignore */ }
    throw e;
  }
  return db;
}

/** Open transcripts.db standalone (same options as openCodeDb, minus attach). */
export function openTranscriptsDb(opts = {}) {
  const readOnly = !!opts.readOnly;
  const path = opts.path || transcriptsDbPath();
  const busyTimeoutMs = opts.busyTimeoutMs ?? (readOnly ? 50 : 5000);
  if (readOnly && !existsSync(path)) throw new Error('transcripts store not built');
  const db = openRaw(path, { readOnly, busyTimeoutMs });
  try {
    if (readOnly) { if (schemaVersionOf(db) < TRANSCRIPTS_SCHEMA_VERSION) throw new Error('transcripts schema too old'); }
    else migrate(db, TRANSCRIPT_MIGRATIONS, TRANSCRIPTS_SCHEMA_VERSION);
  } catch (e) {
    try { db.close(); } catch { /* ignore */ }
    throw e;
  }
  return db;
}

export function closeDb(db) {
  if (!db) return;
  try { db.close(); } catch { /* already closed */ }
}

/**
 * Delete rows of a contentless FTS5 table by rowid. FTS5 writes its shadow tables, which leaves the connection's
 * last-insert rowid beyond 2^53; node:sqlite reads it after EVERY run() and throws "Value is too large" for any statement
 * not in BigInt mode, until an ordinary INSERT replaces it. So the delete statement reads BigInts, and a one-row insert
 * into a temp table puts a small rowid back, so later plain run() calls on this connection keep working.
 */
export function ftsDelete(db, table, ids) {
  const del = db.prepare(`DELETE FROM ${table} WHERE rowid = ?`);
  del.setReadBigInts(true);
  let any = false;
  for (const id of ids) { del.run(id); any = true; }
  if (any) resetLastRowid(db);
}

/** Put a small last-insert rowid back after FTS5 shadow-table writes (see ftsDelete). */
export function resetLastRowid(db) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS _rowid_reset(x)');
  db.prepare('INSERT OR REPLACE INTO _rowid_reset(rowid, x) VALUES (1, 1)').run();
}

/** Run fn(db) in BEGIN IMMEDIATE ... COMMIT; rolls back and rethrows on error. Nested calls join the outer transaction. */
const _depth = new WeakMap();
export function transaction(db, fn) {
  const depth = _depth.get(db) || 0;
  if (depth > 0) { return fn(db); }
  db.exec('BEGIN IMMEDIATE');
  _depth.set(db, 1);
  try {
    const r = fn(db);
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    _depth.set(db, 0);
  }
}

// ---- single-writer lock ------------------------------------------------------------------------------------------
// One lock file next to code.db (<state>/code-index/lock.json: { pid, at, kind }). Every library write path (indexer,
// gc, anchor writes, sweep bookkeeping) runs inside withWriteLock, so the worker, the CLI and a hook-time freshen never
// write at once. The holder refreshes `at` as it makes progress; a lock is broken when its pid is dead or its heartbeat is
// older than LOCK_STALE_MS (a live worker touches it after every batch, so a stale heartbeat is a dead or hung holder). Locking is per process and re-entrant per db handle.

export const LOCK_STALE_MS = 15 * 60 * 1000; // a live holder touches the lock after every batch; an older heartbeat means a hung holder (or a recycled pid)
export const LOCK_WAIT_MS = 3000;
export const lockPath = () => join(codeIndexDir(), 'lock.json');

export class LockBusyError extends Error {
  constructor(path) { super('code index is being written by another process'); this.name = 'LockBusyError'; this.code = 'ELOCKBUSY'; this.path = path; }
}

function readLockRaw(path) { try { return readFileSync(path, 'utf8'); } catch { return null; } }
function parseLock(raw) { try { return JSON.parse(raw); } catch { return null; } }
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/** The live holder of the lock ({ pid, at, ... }), else null. A file being written (empty or half-written, under 5 s old) counts as held. */
export function lockHolder(now = Date.now(), path = lockPath()) {
  const raw = readLockRaw(path);
  if (raw === null) return null;
  const l = parseLock(raw);
  if (!l) {
    try { return now - statSync(path).mtimeMs < 5000 ? { pid: 0, at: now, pending: true } : null; } catch { return null; }
  }
  if (!pidAlive(l.pid)) return null;
  return now - Number(l.at || 0) > LOCK_STALE_MS ? null : l;
}

/**
 * Break the stale lock at `path` without deleting a lock another process created meanwhile: read it, move it to a unique name
 * (rename is atomic), and delete the moved file only when its contents are what was read. Otherwise the moved file is a fresh
 * lock that was swapped in: put it back (never over a newer one) and leave it alone.
 */
export function breakStale(path, seen = readLockRaw(path)) {
  const raw = seen;
  if (raw === null) return;
  const tmp = `${path}.stale-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  try { renameSync(path, tmp); } catch { return; } // another process broke it first
  if (readLockRaw(tmp) === raw) { try { unlinkSync(tmp); } catch { /* gone */ } return; }
  const moved = readLockRaw(tmp);
  try { linkSync(tmp, path); } catch (e) {
    if (e?.code !== 'EEXIST' && moved !== null) { try { writeFileSync(path, moved, { flag: 'wx' }); } catch { /* a newer lock exists */ } }
  }
  try { unlinkSync(tmp); } catch { /* gone */ }
}

/** Take the single-writer lock (O_EXCL); breaks one whose pid is dead or whose heartbeat is stale. True when this process now holds it. */
export function takeLock(info = {}, path = lockPath()) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), ...info }));
      closeSync(fd);
      return true;
    } catch (e) {
      if (e?.code !== 'EEXIST') return false;
      if (lockHolder(Date.now(), path)) return false;
      breakStale(path);
    }
  }
  return false;
}

/** Remove the lock when this process owns it. */
export function dropLock(path = lockPath()) {
  const l = parseLock(readLockRaw(path) || '');
  if (l && l.pid === process.pid) { try { unlinkSync(path); } catch { /* gone */ } }
}

/** Stamp `at` on a lock this process holds (progress heartbeat). */
export function refreshLock(path = lockPath()) {
  const l = parseLock(readLockRaw(path) || '');
  if (l && l.pid === process.pid) { try { writeFileSync(path, JSON.stringify({ ...l, at: Date.now() })); } catch { /* best effort */ } }
}

const _locks = new WeakMap();
function lockState(db) {
  let s = _locks.get(db);
  if (!s) { s = { path: '', depth: 0 }; _locks.set(db, s); }
  return s;
}

/** Heartbeat for the lock this handle holds; call after each batch of a long write job. */
export function touchLock(db) {
  const s = _locks.get(db);
  if (s && s.depth > 0 && s.path) refreshLock(s.path);
}

/** Tell a handle that its process already took the lock at `path` (the worker takes it before opening the db). Returns an undo. */
export function adoptLock(db, path) {
  const s = lockState(db);
  const prev = { path: s.path, depth: s.depth };
  s.path = path;
  s.depth = 1;
  return () => { s.path = prev.path; s.depth = prev.depth; };
}

/**
 * Run fn (sync or async) holding the single-writer lock. Waits up to waitMs for another holder, then throws LockBusyError.
 * Re-entrant per handle. A handle with no lock file (an in-memory db) just runs fn.
 */
export function withWriteLock(db, fn, { waitMs = LOCK_WAIT_MS, kind = 'write' } = {}) {
  const s = lockState(db);
  if (!s.path || s.depth > 0) {
    if (s.path) s.depth++;
    const done = () => { if (s.path) s.depth--; };
    let r;
    try { r = fn(); } catch (e) { done(); throw e; }
    if (r && typeof r.then === 'function') return r.finally(done);
    done();
    return r;
  }
  const deadline = Date.now() + waitMs;
  let wait = 10;
  while (!takeLock({ kind }, s.path)) {
    if (Date.now() >= deadline) throw new LockBusyError(s.path);
    sleepSync(wait);
    wait = Math.min(100, wait * 2);
  }
  s.depth = 1;
  const release = () => { s.depth = 0; dropLock(s.path); };
  let r;
  try { r = fn(); } catch (e) { release(); throw e; }
  if (r && typeof r.then === 'function') return r.finally(release);
  release();
  return r;
}

export function getMeta(db, key) {
  const r = db.prepare('SELECT value FROM meta WHERE key=?').get(key);
  return r ? r.value : null;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
}

/** Interned identifier id (inserts when new). */
export function internName(db, name) {
  db.prepare('INSERT OR IGNORE INTO name(name) VALUES(?)').run(name);
  return db.prepare('SELECT name_id FROM name WHERE name=?').get(name).name_id;
}

/** True while this view token rows predate TOKENIZER_VERSION (the store is not yet marked current and the view not yet rebuilt). */
export function viewTokenizerStale(db, viewId) {
  if (Number(getMeta(db, 'tokenizer') || 0) >= TOKENIZER_VERSION) return false;
  return Number(getMeta(db, `tokenizer.view.${viewId}`) || 0) < TOKENIZER_VERSION;
}

// Whether the STORE is stale is derived from the live views, never from a mark that some delete path forgot to update: the store is
// stale only while a live view that still exists on disk has not been re-tokenized. Deleting views (the vanished drop, sweep --landed,
// a .git-gone drop) can therefore never strand it. The 'tokenizer' meta is only a shortcut, set by settleTokenizerMark once nothing is stale.
function staleLiveViews(db, { includeMissing = false } = {}) {
  const out = [];
  for (const v of db.prepare("SELECT view_id, path FROM view WHERE state = 'live'").all()) {
    if (!includeMissing && !existsSync(v.path)) continue; // a vanished view is dropped by the full sweep; it must not hold the store back
    if (Number(getMeta(db, `tokenizer.view.${v.view_id}`) || 0) < TOKENIZER_VERSION) out.push(Number(v.view_id));
  }
  return out;
}

/** True while some live view on disk has token rows from an older tokenizer. Derived from the views; read only. */
export function tokenizerStoreStale(db) {
  if (Number(getMeta(db, 'tokenizer') || 0) >= TOKENIZER_VERSION) return false;
  return staleLiveViews(db).length > 0;
}

/**
 * Set the store mark once no live view is stale; call after any path that deletes views. Returns true when the store is current.
 * A view that is only missing for now (an unplugged drive, a renamed path) still counts here: its old-tokenizer rows are still in the
 * store, and once the mark is set the per-view marks stop being read, so the view would be trusted when it came back. It is settled once
 * its row is deleted (the sweep drops a vanished view) or rebuilt. Until then the per-view marks keep deciding.
 */
export function settleTokenizerMark(db) {
  if (Number(getMeta(db, 'tokenizer') || 0) >= TOKENIZER_VERSION) return true;
  if (staleLiveViews(db, { includeMissing: true }).length) return false;
  // Content rows no view holds any more (a dropped view's, a changed file's previous row) may still carry old-tokenizer token rows. Once the mark is
  // set nothing re-checks them, and a later file with the same text would reuse one as current: so they go before the mark is set.
  transaction(db, () => { purgeOrphanContent(db); setMeta(db, 'tokenizer', String(TOKENIZER_VERSION)); });
  return true;
}

function purgeOrphanContent(db) {
  const del = db.prepare('DELETE FROM content WHERE content_id = ?');
  for (const o of db.prepare('SELECT content_id FROM content WHERE content_id NOT IN (SELECT content_id FROM view_file)').all()) {
    ftsDelete(db, 'symbol_fts', db.prepare('SELECT symbol_id FROM symbol WHERE content_id = ?').all(o.content_id).map((r) => r.symbol_id));
    db.prepare('DELETE FROM symbol WHERE content_id = ?').run(o.content_id);
    db.prepare('DELETE FROM xref WHERE content_id = ?').run(o.content_id);
    ftsDelete(db, 'content_fts', [o.content_id]);
    del.run(o.content_id);
  }
}

// A view whose whole-view pass keeps throwing backs off: after n failures the next try waits RETOK_RETRY_BASE_MS * 2^n, capped at
// RETOK_RETRY_CAP_MS (the old 6 h sweep debounce). The count lives in meta tokenizer.fail.<viewId> as 'n,lastFailureMs' and clears on success.
export const RETOK_RETRY_BASE_MS = 10 * 60 * 1000;
export const RETOK_RETRY_CAP_MS = 6 * 3600 * 1000;
function retokFail(db, viewId) {
  const m = /^(\d+),(\d+)$/.exec(getMeta(db, `tokenizer.fail.${viewId}`) || '');
  return m ? { n: Number(m[1]), at: Number(m[2]) } : { n: 0, at: 0 };
}
const retokDelay = (n) => (n ? Math.min(RETOK_RETRY_CAP_MS, RETOK_RETRY_BASE_MS * 2 ** n) : RETOK_RETRY_BASE_MS);

/** Count one failed whole-view pass (call inside the write lock). */
export function recordRetokFailure(db, viewId, now = Date.now()) {
  setMeta(db, `tokenizer.fail.${viewId}`, `${retokFail(db, viewId).n + 1},${now}`);
}
export function clearRetokFailure(db, viewId) {
  db.prepare('DELETE FROM meta WHERE key = ?').run(`tokenizer.fail.${viewId}`);
}
/** True while a view's failed whole-view pass is still inside its backoff window (the sweep then does not ask for another). */
export function retokBackingOff(db, viewId, now = Date.now()) {
  const f = retokFail(db, viewId);
  return f.n > 0 && now - f.at < retokDelay(f.n);
}
/** How long the session-start sweep debounce should be: null when the store is not stale, else the shortest wait among the stale views. */
export function tokenizerSweepDelay(db) {
  if (Number(getMeta(db, 'tokenizer') || 0) >= TOKENIZER_VERSION) return null;
  const ids = staleLiveViews(db);
  if (!ids.length) return null;
  return Math.min(...ids.map((id) => retokDelay(retokFail(db, id).n)));
}
