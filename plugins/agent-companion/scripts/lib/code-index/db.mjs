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
//   internName(db, name), compressText(str), decompressText(buf)
// Opened handles are plain node:sqlite DatabaseSync objects (prepare/exec/run).

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { mkdirSync, existsSync } from 'node:fs';
import * as zlib from 'node:zlib';
import { stateDir } from '../../../hooks/lib/context.mjs';

const require = createRequire(import.meta.url);

export const SCHEMA_VERSION = 1;
export const TRANSCRIPTS_SCHEMA_VERSION = 1;
// 2: the token bag also holds every [A-Za-z0-9_]+ run's whole form (grep -w and word boundaries see x-getUser, getUser$x, 404). A store made with 1 misses those.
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

// Ordered migrations: MIGRATIONS[n-1] upgrades schema n-1 -> n. Append only.
const CODE_MIGRATIONS = [CODE_V1];
const TRANSCRIPT_MIGRATIONS = [TRANSCRIPTS_V1];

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

function migrate(db, migrations, target) {
  let v = schemaVersionOf(db);
  if (v > target) throw new Error(`code-index store schema ${v} is newer than this plugin (${target})`);
  while (v < target) {
    const sql = migrations[v];
    db.exec('BEGIN IMMEDIATE');
    try {
      if (v === 0) db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID');
      db.exec(sql);
      v += 1;
      db.prepare("INSERT INTO meta(key, value) VALUES('schema', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(v));
      db.prepare("INSERT INTO meta(key, value) VALUES('tokenizer', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(TOKENIZER_VERSION));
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
  try {
    if (readOnly) {
      if (schemaVersionOf(db) < SCHEMA_VERSION) throw new Error('code index schema too old');
    } else {
      migrate(db, CODE_MIGRATIONS, SCHEMA_VERSION);
    }
    if (opts.attachTranscripts) {
      const tpath = opts.transcriptsPath || (opts.path ? join(opts.path, '..', 'transcripts.db') : transcriptsDbPath());
      if (!readOnly) { const t = openRaw(tpath, { busyTimeoutMs }); try { migrate(t, TRANSCRIPT_MIGRATIONS, TRANSCRIPTS_SCHEMA_VERSION); } finally { t.close(); } }
      else if (!existsSync(tpath)) throw new Error('transcripts store not built');
      db.prepare('ATTACH DATABASE ? AS tr').run(tpath);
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
