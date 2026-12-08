// Transcript search filters (--session, --since, --cwd), the JSON hit fields and the stats probe (0.36.1).
// Synthetic rows in a temp store; nothing touches the real state dir.
import './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sqliteAvailable, openCodeDb, openTranscriptsDb, closeDb } from '../scripts/lib/code-index/db.mjs';
import { openSearchDb, search } from '../scripts/lib/code-index/search.mjs';
import { compressText, ftsText, parseSinceArg, normCwd } from '../scripts/lib/code-index/transcripts.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'code-index.mjs');
const skip = !sqliteAvailable() ? 'node:sqlite with FTS5 is not available' : false;
const HOUR = 3600000;
const NOW = Date.now();

const SESSIONS = [
  { id: 'aaaaaaaa-1111-4000-8000-000000000001', cwd: 'D:\\code\\Dev\\Proj', src: '/acct1/projects/p/aaaaaaaa-1111.jsonl',
    entries: [{ ts: NOW - 10 * 24 * HOUR, text: 'quokka old note' }, { ts: NOW - 1 * HOUR, text: 'quokka fresh note' }] },
  { id: 'aaaaaaaa-2222-4000-8000-000000000002', cwd: 'd:/code/dev/project2', src: '/acct2/projects/p/aaaaaaaa-2222.jsonl',
    entries: [{ ts: NOW - 30 * HOUR, text: 'quokka in project two' }] },
  { id: 'bbbbbbbb-3333-4000-8000-000000000003', cwd: '/home/me/app', src: '/acct2/projects/q/bbbbbbbb-3333.jsonl',
    entries: [{ ts: NOW - 2 * HOUR, text: 'quokka on linux, token sk-ant-api03-abcdefghijklmnopqrstuvwx leaked' }] },
];

function paths(dir) { return { path: join(dir, 'code.db'), transcriptsPath: join(dir, 'transcripts.db') }; }

function fixture(populate = true) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-trfilter-'));
  const db = openCodeDb({ ...paths(dir), attachTranscripts: true });
  if (populate) {
    for (const s of SESSIONS) {
      db.prepare("INSERT INTO tr.session(session_id,kind,cwd,source,started_at,ended_at,source_mtime) VALUES(?,'main',?,?,?,?,?)")
        .run(s.id, s.cwd, s.src, s.entries[0].ts, s.entries[s.entries.length - 1].ts, s.entries[s.entries.length - 1].ts);
      s.entries.forEach((e, i) => {
        const text = e.text.replace(/sk-ant-\S+/, '[redacted]'); // what ingest stores
        const r = db.prepare("INSERT INTO tr.entry(session_id,uuid,ts,role,chars,text_z) VALUES(?,?,?,'user',?,?)").run(s.id, `${s.id}-${i}`, e.ts, text.length, compressText(text));
        db.prepare('INSERT INTO tr.entry_fts(rowid,text) VALUES(?,?)').run(Number(r.lastInsertRowid), ftsText(text));
      });
    }
  }
  closeDb(db);
  return { dir, ro: () => openSearchDb(paths(dir)), done: () => rmSync(dir, { recursive: true, force: true }) };
}

const find = (db, opts = {}) => search(db, opts.q ?? 'quokka', { kind: 'transcript', scope: 'all', ...opts });
const ids = (r) => r.hits.map((h) => h.sessionId).sort();
const [A, B, C] = SESSIONS.map((s) => s.id);

test('helpers: duration and ISO since, cwd normalisation', () => {
  assert.equal(parseSinceArg('36h', 1e9), 1e9 - 36 * HOUR);
  assert.equal(parseSinceArg('7d', 1e9), 1e9 - 7 * 24 * HOUR);
  assert.equal(parseSinceArg('2026-01-02T03:04:05Z'), Date.parse('2026-01-02T03:04:05Z'));
  assert.equal(parseSinceArg('soon'), null);
  assert.equal(normCwd('D:\\code\\Dev\\'), 'd:/code/dev');
  assert.equal(normCwd('/d/code/Dev'), 'd:/code/dev');
});

test('no filter: every session matches', { skip }, () => {
  const f = fixture(); const db = f.ro();
  try { assert.deepEqual(ids(find(db)), [A, A, B, C].sort()); } finally { closeDb(db); f.done(); }
});

test('--session: full id, 8-char prefix, unknown prefix, too-short prefix', { skip }, () => {
  const f = fixture(); const db = f.ro();
  try {
    assert.deepEqual(ids(find(db, { session: A })), [A, A]);
    assert.deepEqual(ids(find(db, { session: 'bbbbbbbb' })), [C]);
    assert.deepEqual(ids(find(db, { session: 'aaaaaaaa' })), [A, A, B]);
    assert.deepEqual(ids(find(db, { session: 'aaaaaaaa-2' })), [B]);
    assert.equal(find(db, { session: 'cccccccc' }).hits.length, 0);
    const short = find(db, { session: 'aaaa' });
    assert.equal(short.ok, false);
    assert.match(short.error, /8 or more/);
  } finally { closeDb(db); f.done(); }
});

test('--since: duration, ISO timestamp, bad value', { skip }, () => {
  const f = fixture(); const db = f.ro();
  try {
    assert.deepEqual(ids(find(db, { since: '3h' })), [A, C].sort());
    assert.deepEqual(ids(find(db, { since: '36h' })), [A, B, C].sort());
    assert.equal(find(db, { since: '30d' }).hits.length, 4);
    assert.deepEqual(ids(find(db, { since: new Date(NOW - 5 * HOUR).toISOString() })), [A, C].sort());
    assert.equal(find(db, { since: 'yesterdayish' }).ok, false);
  } finally { closeDb(db); f.done(); }
});

test('--cwd: prefix on a path boundary, case-insensitive, both slash styles', { skip }, () => {
  const f = fixture(); const db = f.ro();
  try {
    const cwd = (p) => ids(find(db, { cwdPrefix: p }));
    assert.deepEqual(cwd('D:\\code\\Dev\\Proj'), [A, A], 'backslash, stored with backslashes');
    assert.deepEqual(cwd('d:/code/dev/proj'), [A, A], 'forward slash and lower case against a mixed-case stored path');
    assert.deepEqual(cwd('D:/CODE/DEV/PROJECT2'), [B], 'upper case against a lower-case stored path');
    assert.deepEqual(cwd('/d/code/Dev/Proj/'), [A, A], 'Git Bash drive form, trailing slash');
    assert.deepEqual(cwd('d:/code/dev'), [A, A, B].sort(), 'parent folder matches both children');
    assert.deepEqual(cwd('d:/code/dev/pro'), [], 'a partial folder name is not a prefix');
    assert.deepEqual(cwd('/home/me'), [C]);
    assert.deepEqual(cwd('/home/me/ap'), []);
    assert.deepEqual(cwd('d:/code/de_'), [], 'LIKE wildcards are literal');
  } finally { closeDb(db); f.done(); }
});

test('filters combine with AND', { skip }, () => {
  const f = fixture(); const db = f.ro();
  try {
    assert.deepEqual(ids(find(db, { session: 'aaaaaaaa', since: '3h' })), [A]);
    assert.deepEqual(ids(find(db, { session: 'aaaaaaaa', cwdPrefix: 'd:/code/dev/project2' })), [B]);
    assert.deepEqual(ids(find(db, { cwdPrefix: 'd:/code/dev', since: '40h' })), [A, B].sort());
    assert.equal(find(db, { session: 'bbbbbbbb', cwdPrefix: 'd:/code' }).hits.length, 0);
    assert.equal(find(db, { session: A, since: '30m' }).hits.length, 0);
    assert.deepEqual(ids(find(db, { session: A, since: '3h', cwdPrefix: 'd:\\code\\dev\\proj' })), [A]);
  } finally { closeDb(db); f.done(); }
});

test('no words: a session or cwd filter lists that session newest first; a since-only filter needs words', { skip }, () => {
  const f = fixture(); const db = f.ro();
  try {
    const r = find(db, { q: '', session: A });
    assert.equal(r.ok, true);
    assert.deepEqual(r.hits.map((h) => h.ts), [NOW - HOUR, NOW - 10 * 24 * HOUR]);
    assert.equal(find(db, { q: '', cwdPrefix: '/home/me' }).hits.length, 1);
    assert.equal(find(db, { q: '', since: '1d' }).ok, false);
    assert.equal(find(db, { q: '' }).ok, false);
  } finally { closeDb(db); f.done(); }
});

test('hits carry cwd, sessionId, timestamp and the transcript path; secrets stay redacted', { skip }, () => {
  const f = fixture(); const db = f.ro();
  try {
    const h = find(db, { session: 'bbbbbbbb' }).hits[0];
    assert.equal(h.sessionId, C);
    assert.equal(h.session, C);
    assert.equal(h.cwd, '/home/me/app');
    assert.equal(h.transcriptPath, '/acct2/projects/q/bbbbbbbb-3333.jsonl');
    assert.equal(h.timestamp, new Date(NOW - 2 * HOUR).toISOString());
    assert.doesNotMatch(JSON.stringify(h), /sk-ant/);
    assert.match(h.snippet, /\[redacted\]/);
  } finally { closeDb(db); f.done(); }
});

// ---------- CLI ----------

function cliEnv(dir, storeOn) {
  return { ...process.env, AGENT_COMPANION_STATE_DIR: dir, CLAUDE_PLUGIN_OPTION_TRANSCRIPT_STORE: storeOn ? 'true' : 'false', RESOURCE_QUEUE: '0' };
}
const run = (args, env) => spawnSync(process.execPath, [CLI, ...args], { env, windowsHide: true, encoding: 'utf8' });

function cliFixture(populate) {
  const root = mkdtempSync(join(tmpdir(), 'ci-trcli-'));
  const idx = join(root, 'state', 'code-index');
  mkdirSync(idx, { recursive: true });
  const db = openCodeDb({ path: join(idx, 'code.db'), transcriptsPath: join(idx, 'transcripts.db'), attachTranscripts: true });
  if (populate) {
    for (const s of SESSIONS) {
      db.prepare("INSERT INTO tr.session(session_id,kind,cwd,source,started_at,ended_at,source_mtime) VALUES(?,'main',?,?,?,?,?)")
        .run(s.id, s.cwd, s.src, s.entries[0].ts, s.entries[s.entries.length - 1].ts, s.entries[s.entries.length - 1].ts);
      s.entries.forEach((e, i) => {
        const r = db.prepare("INSERT INTO tr.entry(session_id,uuid,ts,role,chars,text_z) VALUES(?,?,?,'user',?,?)").run(s.id, `${s.id}-${i}`, e.ts, e.text.length, compressText(e.text));
        db.prepare('INSERT INTO tr.entry_fts(rowid,text) VALUES(?,?)').run(Number(r.lastInsertRowid), ftsText(e.text));
      });
    }
  }
  closeDb(db);
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('cli search --json: filters through the command line, fields present', { skip }, () => {
  const f = cliFixture(true);
  try {
    const r = run(['search', 'quokka', '--kind', 'transcript', '--session', 'aaaaaaaa', '--since', '3h', '--cwd', 'D:\\code\\Dev', '--json'], cliEnv(f.root, true));
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.hits.length, 1);
    assert.equal(j.hits[0].sessionId, A);
    assert.equal(j.hits[0].transcriptPath, SESSIONS[0].src);
    assert.equal(j.hits[0].cwd, SESSIONS[0].cwd);
    const bad = JSON.parse(run(['search', 'quokka', '--kind', 'transcript', '--since', 'later', '--json'], cliEnv(f.root, true)).stdout);
    assert.equal(bad.ok, false);
  } finally { f.done(); }
});

test('stats --json: populated, empty and disabled stores', { skip }, () => {
  const pop = cliFixture(true); const empty = cliFixture(false);
  try {
    const p = run(['stats', '--json'], cliEnv(pop.root, true));
    assert.equal(p.status, 0, p.stderr);
    const j = JSON.parse(p.stdout);
    assert.deepEqual(Object.keys(j).sort(), ['enabled', 'lastIndexedAt', 'newest', 'oldest', 'rows', 'sessions', 'sizeBytes']);
    assert.equal(j.enabled, true);
    assert.equal(j.sessions, 3);
    assert.equal(j.rows, 4);
    assert.equal(j.oldest, new Date(NOW - 10 * 24 * HOUR).toISOString());
    assert.equal(j.newest, new Date(NOW - HOUR).toISOString());
    assert.equal(j.lastIndexedAt, new Date(NOW - HOUR).toISOString());
    assert.ok(j.sizeBytes > 0);

    const e = JSON.parse(run(['stats', '--json'], cliEnv(empty.root, true)).stdout);
    assert.equal(e.enabled, true);
    assert.equal(e.sessions, 0);
    assert.equal(e.rows, 0);
    assert.equal(e.oldest, null);
    assert.equal(e.newest, null);
    assert.equal(e.lastIndexedAt, null);

    const off = run(['stats', '--json'], cliEnv(pop.root, false));
    assert.equal(off.status, 0);
    assert.deepEqual(JSON.parse(off.stdout), { enabled: false });
  } finally { pop.done(); empty.done(); }
});
