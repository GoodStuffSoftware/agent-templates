// Memory anchors for the code index (ADR 0011, plan section 1.9, ruling 4).
//
// Frontmatter anchors are the source of truth; a memory file is never written
// here. Derived anchors are path-only rows computed from memory text against
// the indexed views; they live only in the anchor table (origin = 'derived').
// `suggestDerivedAnchors` is read-only: it issues SELECTs and nothing else.
// Zero dependencies: node:crypto and the caller's DatabaseSync handle.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { transaction, withWriteLock } from './db.mjs';

const FIELDS = ['repo', 'path', 'symbol', 'kind', 'sig_hash', 'body_hash', 'rev'];
const MAX_DERIVED = 20;

/** First 8 hex of sha256 over the whitespace-collapsed text (sig_hash, body_hash). */
export function hash8(text) {
  const norm = String(text ?? '').replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(norm).digest('hex').slice(0, 8);
}

function unquote(v) {
  v = v.trim();
  if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) return v.slice(1, -1);
  return v;
}

function normPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

function frontmatterBlock(text) {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text ?? ''));
  return m ? m[1] : null;
}

function cleanEntry(raw) {
  const out = {};
  for (const f of FIELDS) out[f] = raw[f] != null && raw[f] !== '' ? unquote(String(raw[f])) : null;
  if (out.path) out.path = normPath(out.path);
  if (!out.path) return null;
  if (!out.kind) out.kind = out.symbol ? 'symbol' : 'file';
  return out;
}

/**
 * Parse the `anchors:` list from a memory file's frontmatter. Accepts flow
 * entries (`- {repo: a/b, path: x}`) and block entries (`- repo: a/b` plus
 * indented `key: value` lines). Entries without a path are dropped.
 */
export function parseAnchors(text) {
  const fm = frontmatterBlock(text);
  if (fm == null) return [];
  const lines = fm.split(/\r?\n/);
  const start = lines.findIndex((l) => /^anchors:\s*$/.test(l));
  if (start < 0) return [];
  const rows = [];
  let cur = null;
  const flush = () => { if (cur) { const e = cleanEntry(cur); if (e) rows.push(e); cur = null; } };
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    if (/^\S/.test(line)) break; // next top-level key
    const item = /^\s*-\s*(.*)$/.exec(line);
    if (item) {
      flush();
      const rest = item[1].trim().replace(/\s+#.*$/, '');
      if (rest.startsWith('{')) {
        const body = rest.replace(/^\{/, '').replace(/\}\s*$/, '');
        const o = {};
        for (const part of body.split(',')) {
          const k = part.indexOf(':');
          if (k > 0) o[part.slice(0, k).trim()] = part.slice(k + 1);
        }
        cur = o; flush();
      } else {
        cur = {};
        const k = rest.indexOf(':');
        if (k > 0) cur[rest.slice(0, k).trim()] = rest.slice(k + 1);
      }
      continue;
    }
    const kv = /^\s+([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (kv && cur) cur[kv[1]] = kv[2].replace(/\s+#.*$/, '');
  }
  flush();
  return rows;
}

/** Read a memory file's frontmatter anchors; [] when unreadable. */
export function readMemoryAnchors(file) {
  try { return parseAnchors(readFileSync(file, 'utf8')); } catch { return []; }
}

/** Candidate repo-relative paths mentioned in memory text (slash + extension). */
export function extractPathMentions(text) {
  const body = String(text ?? '').replace(/^﻿?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  const seen = new Set();
  const re = /(?:^|[\s`'"(\[<,])((?:\.\/)?[A-Za-z0-9_.@-]+(?:[\\/][A-Za-z0-9_.@-]+)+\.[A-Za-z0-9]{1,8})(?=$|[\s`'")\]>,.:;]|\.(?:\s|$))/g;
  let m;
  while ((m = re.exec(body))) {
    const p = normPath(m[1]);
    if (/^[a-z]+:\/\//i.test(p) || /^[A-Za-z]:/.test(p)) continue;
    seen.add(p);
  }
  return [...seen];
}

/**
 * Derived path-only anchors for one memory, read-only. For each path mentioned
 * in the text that resolves to a file in a live view, returns a row with
 * origin 'derived'. A path already covered by a frontmatter anchor (passed in
 * `frontmatter`) is skipped: the frontmatter anchor wins.
 * Writes nothing; storeDerivedAnchors persists the result.
 */
export function suggestDerivedAnchors(db, memory, text, { frontmatter = parseAnchors(text) } = {}) {
  const covered = new Set(frontmatter.map((a) => `${a.repo ?? ''}\u0000${a.path}`));
  const coveredPaths = new Set(frontmatter.map((a) => a.path));
  const q = db.prepare(
    `SELECT DISTINCT r.key AS repo_key, vf.path AS path
       FROM view_file vf JOIN view v ON v.view_id = vf.view_id
       JOIN repo r ON r.repo_id = v.repo_id
      WHERE vf.path = ? AND v.state = 'live' AND r.excluded = 0
      ORDER BY r.key`);
  const out = [];
  for (const p of extractPathMentions(text)) {
    for (const hit of q.all(p)) {
      if (covered.has(`${hit.repo_key}\u0000${hit.path}`) || coveredPaths.has(hit.path)) continue;
      out.push({ memory, origin: 'derived', repo_key: hit.repo_key, path: hit.path, symbol: null,
        kind: 'file', sig_hash: null, body_hash: null, rev: null, status: 'path-only', resolved_path: hit.path });
      if (out.length >= MAX_DERIVED) return out;
    }
  }
  return out;
}

function putRows(db, memory, origin, rows, now) {
  withWriteLock(db, () => transaction(db, () => putRowsIn(db, memory, origin, rows, now)), { kind: 'anchors' });
}

function putRowsIn(db, memory, origin, rows, now) {
  db.prepare('DELETE FROM anchor WHERE memory = ? AND origin = ?').run(memory, origin);
  const ins = db.prepare(
    `INSERT INTO anchor(memory, origin, idx, repo_key, path, symbol, kind, sig_hash, body_hash, rev, status, resolved_path, checked_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  rows.forEach((r, idx) => ins.run(memory, origin, idx, r.repo_key ?? r.repo ?? null, r.path, r.symbol ?? null,
    r.kind ?? null, r.sig_hash ?? null, r.body_hash ?? null, r.rev ?? null, r.status, r.resolved_path ?? null, now));
}

/** Replace a memory's frontmatter anchor rows. Status starts path-only (no symbol) or fresh (to be checked). */
export function storeFrontmatterAnchors(db, memory, anchors, now = Date.now()) {
  const rows = anchors.map((a) => ({ ...a, status: a.symbol ? 'fresh' : 'path-only', resolved_path: a.path }));
  putRows(db, memory, 'frontmatter', rows, now);
  return rows.length;
}

/** Replace a memory's derived anchor rows (recomputed each build, never written to the memory file). */
export function storeDerivedAnchors(db, memory, rows, now = Date.now()) {
  putRows(db, memory, 'derived', rows, now);
  return rows.length;
}

/** Anchors on a file for recall: symbol anchors first, then path anchors; frontmatter before derived. */
export function anchorsForPath(db, repoKey, path) {
  return db.prepare(
    `SELECT memory, origin, idx, repo_key, path, symbol, kind, sig_hash, body_hash, rev, status, resolved_path
       FROM anchor WHERE repo_key = ? AND (path = ? OR resolved_path = ?)
      ORDER BY (symbol IS NULL), (origin = 'derived'), memory, idx`).all(repoKey, normPath(path), normPath(path));
}
