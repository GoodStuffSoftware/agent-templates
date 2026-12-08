// Transcript index leaf module. Synthetic fixtures only; all state in a temp dir.
import './helpers.mjs';
import test from 'node:test';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, rmSync, appendFileSync, writeFileSync, utimesSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* skipped below */ }
const T = await import('../scripts/lib/code-index/transcripts.mjs');
const L1 = await import('../scripts/lib/code-index/db.mjs');

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'code-index-transcripts');
const skip = !DatabaseSync ? 'node:sqlite unavailable' : false; // the codec falls back to gzip, so zstd is not required

test('codec: shared with db.mjs, gzip rows decode, a bare legacy zstd frame still decodes', () => {
  assert.equal(T.compressText, L1.compressText);
  const s = 'héllo transcript '.repeat(20);
  assert.equal(T.decompressText(T.compressText(s)), s);
  assert.equal(T.decompressText(Buffer.concat([Buffer.from([2]), zlib.gzipSync(Buffer.from(s))])), s); // what a node without zstd writes
  if (L1.zstdAvailable()) {
    const legacy = zlib.zstdCompressSync(Buffer.from(s));
    assert.deepEqual([...legacy.subarray(0, 4)], [0x28, 0xb5, 0x2f, 0xfd]);
    assert.equal(T.decompressText(legacy), s);
  }
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ci-transcripts-'));
  cpSync(FIX, dir, { recursive: true });
  const db = L1.openTranscriptsDb({ path: join(dir, 'transcripts.db') });
  return { dir, db, main: join(dir, 'proj-a', 'sess-main-1.jsonl'), fork: join(dir, 'proj-a', 'sess-main-1-fork.jsonl'),
    sub: join(dir, 'proj-a', 'sess-main-1', 'subagents', 'agent-s1.jsonl'), done() { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const texts = (db, sid) => db.prepare('SELECT role, text_z FROM entry WHERE session_id=? ORDER BY ts, entry_id').all(sid).map((r) => [r.role, T.decompressText(r.text_z)]);

test('pure helpers: reminders stripped, cap, identifier split, malformed lines', () => {
  assert.equal(T.stripSystemReminders('a <system-reminder>x\ny</system-reminder> b'), 'a  b');
  assert.equal(T.parseLine('not json'), null);
  assert.equal(T.parseLine('{"a":'), null);
  assert.equal(T.parseLine('[1]'), null);
  assert.deepEqual(T.splitIdentifier('getUserName'), ['get', 'user', 'name']);
  assert.deepEqual(T.splitIdentifier('HTTPServer'), ['http', 'server']);
  assert.match(T.ftsText('call get_user_name now'), /getusername/);
  const big = T.capText('x'.repeat(100000));
  assert.ok(big.endsWith(T.CUT_MARKER) && big.length < 70000);
  assert.equal(T.classifySource('/p/s/subagents/agent-1.jsonl').kind, 'subagent');
  assert.equal(T.classifySource('/p/s/subagents/agent-1.jsonl').parent_id, 's');
  assert.equal(T.classifySource('/p/s.jsonl').kind, 'main');
});

test('main session: typed text and assistant text only, malformed line skipped', { skip }, () => {
  const s = setup();
  try {
    const r = T.ingestFile(s.db, s.main);
    assert.equal(r.kind, 'main');
    assert.equal(r.entries, 3);
    assert.equal(r.skipped, 1);
    const rows = texts(s.db, 'sess-main-1');
    assert.deepEqual(rows.map((x) => x[0]), ['user', 'assistant', 'assistant']);
    assert.ok(!rows[0][1].includes('hidden context'));
    assert.ok(!rows.some((x) => x[1].includes('private thoughts') || x[1].includes('meta line')));
    const ses = s.db.prepare('SELECT * FROM session WHERE session_id=?').get('sess-main-1');
    assert.equal(ses.cwd, '/work/demo/app');
    assert.equal(ses.branch, 'feat/widget');
    assert.equal(ses.started_at, Date.parse('2026-01-01T10:00:00.000Z'));
    assert.equal(ses.ended_at, Date.parse('2026-01-01T10:01:00.000Z'));
    assert.equal(ses.ingested_to, ses.source_size);
  } finally { s.done(); }
});

test('incremental: unchanged file is skipped; appended tail only; partial line waits', { skip }, () => {
  const s = setup();
  try {
    T.ingestFile(s.db, s.main);
    assert.equal(T.ingestFile(s.db, s.main).unchanged, true);
    appendFileSync(s.main, '{"type":"user","uuid":"u-2","timestamp":"2026-01-01T11:00:00.000Z","message":{"role":"user","content":"second prompt"}}\n');
    appendFileSync(s.main, '{"type":"assistant","uuid":"a-4","timestamp":"2026-01-01T11:00:05.000Z","message":{"role":"assis');
    const r = T.ingestFile(s.db, s.main);
    assert.equal(r.resumed, true);
    assert.equal(r.entries, 1);
    appendFileSync(s.main, 'tant","content":[{"type":"text","text":"second reply"}]}}\n');
    const r2 = T.ingestFile(s.db, s.main);
    assert.equal(r2.entries, 1);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM entry').get().n, 5);
  } finally { s.done(); }
});

test('rewritten shorter file re-ingests from zero without double counting', { skip }, () => {
  const s = setup();
  try {
    T.ingestFile(s.db, s.main);
    writeFileSync(s.main, '{"type":"user","uuid":"u-1","timestamp":"2026-01-01T10:00:00.000Z","message":{"role":"user","content":"x"}}\n');
    const r = T.ingestFile(s.db, s.main);
    assert.equal(r.resumed, false);
    assert.equal(r.replaced, true);
    assert.equal(r.entries, 1);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM entry WHERE session_id=?').get('sess-main-1').n, 1); // old rows of the replaced file are gone
  } finally { s.done(); }
});

test('forked copy: shared uuids dedupe, only the new line counts', { skip }, () => {
  const s = setup();
  try {
    T.ingestFile(s.db, s.main);
    const r = T.ingestFile(s.db, s.fork);
    assert.equal(r.entries, 1);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM entry').get().n, 4);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM entry_fts').get().n, 4);
    assert.equal(s.db.prepare('SELECT branch FROM session WHERE session_id=?').get('sess-main-1-fork').branch, 'feat/widget-fork');
  } finally { s.done(); }
});

test('subagent: first user message is the brief, last assistant text the report', { skip }, () => {
  const s = setup();
  try {
    const r = T.ingestFile(s.db, s.sub);
    assert.equal(r.kind, 'subagent');
    assert.equal(r.entries, 2);
    const rows = texts(s.db, 'agent-s1');
    assert.deepEqual(rows.map((x) => x[0]), ['brief', 'report']);
    assert.match(rows[0][1], /list every caller/);
    assert.match(rows[1][1], /Final report/);
    const ses = s.db.prepare('SELECT * FROM session WHERE session_id=?').get('agent-s1');
    assert.equal(ses.parent_id, 'sess-main-1');
    // growing subagent: report is replaced, not accumulated
    appendFileSync(s.sub, '{"type":"assistant","uuid":"s-a4","timestamp":"2026-01-01T10:01:30.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Amended final answer."}]}}\n');
    T.ingestFile(s.db, s.sub);
    const rows2 = texts(s.db, 'agent-s1');
    assert.equal(rows2.length, 2);
    assert.match(rows2[1][1], /Amended/);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM entry_fts').get().n, 2);
  } finally { s.done(); }
});

test('search finds split identifiers and decompresses text', { skip }, () => {
  const s = setup();
  try {
    T.ingestFile(s.db, s.main);
    const hits = T.searchEntries(s.db, 'fetch display name');
    assert.equal(hits.length, 1);
    assert.match(hits[0].text, /fetch_display_name/);
    assert.equal(T.searchEntries(s.db, 'getUserName').length, 1);
    assert.deepEqual(T.searchEntries(s.db, '***'), []);
  } finally { s.done(); }
});

test('links: longest view prefix wins; PR set; prune and purge', { skip }, () => {
  const s = setup();
  try {
    T.ingestFile(s.db, s.main);
    const views = [{ path: '/work/demo', repo_key: 'demo' }, { path: '/work/demo/app', repo_key: 'demo-app' }, { path: '/work/other', repo_key: 'o' }];
    assert.equal(T.linkSessionToView(s.db, 'sess-main-1', views).repo_key, 'demo-app');
    assert.equal(T.linkSessionToView(s.db, 'nope', views), null);
    T.setSessionPr(s.db, 'sess-main-1', 42, 'merged');
    const row = s.db.prepare('SELECT pr, pr_state, view_path FROM session').get();
    assert.equal(row.pr, 42);
    assert.equal(row.view_path, '/work/demo/app');
    assert.equal(T.transcriptStats(s.db).entries, 3);
    assert.deepEqual(T.pruneOlderThan(s.db, 0), { sessions: 0, entries: 0 });
    assert.equal(T.pruneOlderThan(s.db, 1, { now: Date.parse('2026-01-01T12:00:00Z') }).sessions, 0);
    assert.equal(T.pruneOlderThan(s.db, 1, { now: Date.parse('2026-03-01T00:00:00Z') }).entries, 3);
    T.ingestFile(s.db, s.sub);
    assert.equal(T.purgeTranscripts(s.db).entries, 2);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM entry_fts').get().n, 0);
  } finally { s.done(); }
});

test('ATTACHed schema (openCodeDb attachTranscripts)', { skip }, () => {
  const s = setup();
  try {
    const db = L1.openCodeDb({ path: join(s.dir, 'code.db'), attachTranscripts: true });
    assert.equal(T.ingestFile(db, s.main, { schema: 'tr' }).entries, 3);
    assert.equal(T.searchEntries(db, 'renamed', { schema: 'tr' }).length, 2);
    db.close();
  } finally { s.done(); }
});

test('ingestMany counts a missing file as an error, not a crash', { skip }, () => {
  const s = setup();
  try {
    const t = T.ingestMany(s.db, [s.main, join(s.dir, 'missing.jsonl')]);
    assert.equal(t.files, 1);
    assert.equal(t.errors, 1);
    utimesSync(s.main, new Date(), new Date());
  } finally { s.done(); }
});

test('prune and purge leave the connection usable for a plain UPDATE (FTS rowid reset)', { skip }, () => {
  const s = setup();
  try {
    T.ingestFile(s.db, s.main);
    assert.equal(T.pruneOlderThan(s.db, 1, { now: Date.parse('2026-03-01T00:00:00Z') }).entries, 3);
    assert.doesNotThrow(() => s.db.prepare('UPDATE session SET pr = 1 WHERE 0').run());
    T.ingestFile(s.db, s.main);
    T.purgeTranscripts(s.db);
    assert.doesNotThrow(() => s.db.prepare('UPDATE session SET pr = 1 WHERE 0').run());
  } finally { s.done(); }
});

test('same-size file with a different head is replaced: old rows dropped, reindexed from 0', { skip }, () => {
  const s = setup();
  try {
    T.ingestFile(s.db, s.main);
    const orig = readFileSync(s.main, 'utf8');
    const swapped = orig.replace('Please rename', 'Plexse rename'); // same length, different head
    assert.equal(swapped.length, orig.length);
    assert.notEqual(swapped, orig);
    writeFileSync(s.main, swapped);
    utimesSync(s.main, new Date(), new Date(Date.now() + 5000));
    const r = T.ingestFile(s.db, s.main);
    assert.equal(r.replaced, true);
    assert.equal(r.resumed, false);
    const rows = texts(s.db, 'sess-main-1');
    assert.equal(rows.length, 3);
    assert.ok(rows.some((x) => x[1].includes('Plexse rename')));
    assert.ok(!rows.some((x) => x[1].includes('Please rename')));
  } finally { s.done(); }
});

test('a replaced file keeps the session links (repo_key, view_path, pr, pr_state)', { skip }, () => {
  const s = setup();
  try {
    T.ingestFile(s.db, s.main);
    s.db.prepare("UPDATE session SET repo_key='r/k', view_path='/v/p', pr=42, pr_state='open' WHERE session_id=?").run('sess-main-1');
    const orig = readFileSync(s.main, 'utf8');
    writeFileSync(s.main, orig.replace('Please rename', 'Plexse rename'));
    utimesSync(s.main, new Date(), new Date(Date.now() + 5000));
    const r = T.ingestFile(s.db, s.main);
    assert.equal(r.replaced, true);
    const row = s.db.prepare('SELECT repo_key, view_path, pr, pr_state, ingested_to, source_head FROM session WHERE session_id=?').get('sess-main-1');
    assert.deepEqual({ ...row, ingested_to: row.ingested_to > 0, source_head: !!row.source_head },
      { repo_key: 'r/k', view_path: '/v/p', pr: 42, pr_state: 'open', ingested_to: true, source_head: true });
    assert.equal(texts(s.db, 'sess-main-1').length, 3);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM entry WHERE session_id=?').get('sess-main-1').n, 3);
  } finally { s.done(); }
});

test('an appended file keeps its head hash: no replacement, tail only', { skip }, () => {
  const s = setup();
  try {
    T.ingestFile(s.db, s.main);
    appendFileSync(s.main, '{"type":"user","uuid":"u-9","timestamp":"2026-01-01T12:00:00.000Z","message":{"role":"user","content":"more"}}\n');
    const r = T.ingestFile(s.db, s.main);
    assert.equal(r.replaced, false);
    assert.equal(r.resumed, true);
    assert.equal(r.entries, 1);
  } finally { s.done(); }
});

// One secret per pattern, with a near-miss that must survive.
const SECRETS = [
  ['Anthropic key', 'sk-ant-api03-QrStUvWxYz987654QrStUvWxYz987654', 'sk-ant-x'],
  ['generic sk key', 'sk-proj1234567890abcdefghij', 'sk-short'],
  ['GitHub ghp', 'ghp_k1m2n3p4q5r6s7t8u9v0QRSTUVWXYZ9876', 'ghp_short'],
  ['GitHub gho', 'gho_k1m2n3p4q5r6s7t8u9v0QRSTUVWXYZ9876', 'gho_short'],
  ['GitHub ghs', 'ghs_k1m2n3p4q5r6s7t8u9v0QRSTUVWXYZ9876', 'ghs_short'],
  ['GitHub ghu', 'ghu_k1m2n3p4q5r6s7t8u9v0QRSTUVWXYZ9876', 'ghu_short'],
  ['GitHub fine-grained', 'github_pat_11QRSTUVWXYZ_zyxwvutsrqponmlkjih', 'github_pat_short'],
  ['AWS key id', 'AKIAIOSFODNN7EXAMPLE', 'AKIA1234'],
  ['Google API key', 'AIzaSyAk1m2n3p4q5r6s7t8u9v0klmnopqrstuv', 'AIzaShort'],
  ['Slack token', 'xoxb-1234567890-abcdefghij', 'xoxb-1'],
  ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fw', 'eyJhbGci.short'],
  ['Bearer', 'Authorization: Bearer qrstuvwxyz987654ABCDEF', 'the Bearer of news'],
  ['PEM block', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAzyxwvutsrq\n-----END RSA PRIVATE KEY-----', '-----BEGIN CERTIFICATE-----\nMIIC\n-----END CERTIFICATE-----'],
  ['key assignment', 'key = "qrstuvwxyz987654abcdef"', 'key = short'],
  ['token assignment', 'token: qrstuvwxyz987654abcdef', 'the token count is short'],
  ['secret assignment', 'secret=qrstuvwxyz987654abcdef', 'a secret garden'],
  ['password assignment', 'password: "hunter2hunter2hunter2"', 'password policy: none'],
];
for (const [name, secret, near] of SECRETS) {
  test(`redaction: ${name}`, () => {
    const out = T.redactText(`before ${secret} after`);
    const needle = secret.split(/[\s=:"]+/).filter((w) => w.length >= 12).pop() || secret;
    assert.ok(!out.includes(needle), `secret left in: ${out}`);
    assert.match(out, /redacted/);
    assert.equal(T.redactText(`before ${near} after`), `before ${near} after`); // near miss untouched
  });
}

test('redaction: a secret in a transcript never reaches the rows, the FTS index or a hit', { skip }, () => {
  const s = setup();
  try {
    const line = JSON.stringify({ type: 'user', uuid: 'u-sec', timestamp: '2026-01-01T13:00:00.000Z', message: { role: 'user', content: 'deploy with sk-ant-api03-QrStUvWxYz987654QrStUvWxYz987654 and ghp_k1m2n3p4q5r6s7t8u9v0QRSTUVWXYZ9876 now' } });
    appendFileSync(s.main, line + '\n');
    T.ingestFile(s.db, s.main);
    const rows = texts(s.db, 'sess-main-1');
    assert.ok(rows.some((x) => x[1].includes('deploy with')));
    assert.ok(!rows.some((x) => /QrStUvWxYz987654|ghp_k1m2/.test(x[1])));
    assert.equal(s.db.prepare("SELECT COUNT(*) n FROM entry_fts WHERE entry_fts MATCH 'qrstuvwxyz987654qrstuvwxyz987654'").get().n, 0);
  } finally { s.done(); }
});

test('V2 migration: a v1 store with raw rows is emptied and gains source_head', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-tr-mig-'));
  try {
    const path = join(dir, 'old.db');
    const raw = new DatabaseSync(path);
    raw.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID; INSERT INTO meta VALUES('schema','1'),('tokenizer','2')");
    for (const sql of T.transcriptsDdl().map((q) => q.replace('ingested_to INTEGER, source_head TEXT)', 'ingested_to INTEGER)'))) raw.exec(sql);
    raw.exec("INSERT INTO session(session_id,kind,source) VALUES('s','main','/x'); INSERT INTO entry(session_id,uuid,ts,role,chars,text_z) VALUES('s','u',1,'user',1,x'00')");
    raw.close();
    const db = L1.openTranscriptsDb({ path });
    assert.equal(db.prepare('SELECT COUNT(*) n FROM entry').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM session').get().n, 0);
    assert.ok(db.prepare('PRAGMA table_info(session)').all().some((c) => c.name === 'source_head'));
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
