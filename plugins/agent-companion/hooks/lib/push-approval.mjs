// plugins/agent-companion/hooks/lib/push-approval.mjs: the check behind `pushGate.repos`.
//
// A repository's entry lists the files someone read to vouch for its pre-push hook (the hook and the scripts it runs) and a
// fingerprint of each. A push from that repository, or one of its worktrees, takes the entry's class (`push-light`, no
// `app-e2e` slot) only while every listed file still has that content in the tree the hook runs from, and the hook git
// would run is one of them. Anything else keeps push-gate. The command that writes the entry is `resource-queue.mjs push-light`.
//
// Entry: { "class": "push-light", "files": { "<path inside the tree>": "<sha256>" } }. A path under `.git/` is read from the
// main checkout (a hook in the shared git dir); every other path from the tree the push runs in.
// Runs on every push: a few file reads, no scanning. Any error means push-gate.

import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { readFileSync } from 'node:fs';

export const APPROVED_CLASS = 'push-light';
const HEX = /^[0-9a-f]{64}$/;

const slash = (p) => String(p).replace(/\\/g, '/');
/** Comparable form of a repository folder: forward slashes, no trailing slash, lower case on Windows. */
export const repoKey = (p, win = process.platform === 'win32') => { const k = slash(p).replace(/\/+$/, ''); return win ? k.toLowerCase() : k; };

/** The name a file goes by in an entry: relative to the tree, or `.git/...` relative to the main checkout. Null when it lies outside both. */
export function fileKey(file, { base, repo }) {
  const clean = (rel) => (rel && !rel.startsWith('..') && !isAbsolute(rel) ? slash(rel) : null);
  const abs = resolve(file);
  if (repo) {
    const r = clean(relative(resolve(repo), abs));
    if (r && (r === '.git' || r.startsWith('.git/'))) return r;
  }
  return clean(relative(resolve(base), abs));
}

/** The path a key names for this push. */
export const keyPath = (key, { base, repo }) => (key === '.git' || key.startsWith('.git/') ? join(repo ?? base, key) : join(base, key));

const sortedJson = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${sortedJson(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));

/** sha256 of a file's content: line endings do not count; package.json counts by its `scripts` part only. Throws when unreadable. */
export function fingerprint(file, read = (f) => readFileSync(f, 'utf8')) {
  const text = String(read(file)).replace(/^﻿/, '');
  const body = /(^|[\\/])package\.json$/i.test(file) ? sortedJson(JSON.parse(text)?.scripts) : text.replace(/\r\n?/g, '\n');
  return createHash('sha256').update(body).digest('hex');
}

const boxOf = (rules, id) => { const c = (rules?.classes ?? []).find((x) => x.id === id); return c ? Math.trunc(c.box ?? 0) : 0; };

/**
 * The class a push takes. `push` is { repo, base, hookFile } from the gate. Returns { class: 'push-gate' } when there is no entry
 * (or on any error), { class: <id> } when the approval holds, and { class: 'push-gate', stale: { repo, reason, files, ... } } when
 * an entry exists but no longer holds (reason 'changed' with `changed`, 'hook' with `hookKey`, or 'damaged').
 */
export function approvedPushClass(rules, push, { read, platform = process.platform } = {}) {
  const keep = { class: 'push-gate' };
  try {
    const repos = rules?.pushGate?.repos;
    if (!push?.repo || !push.hookFile || !repos || typeof repos !== 'object' || Array.isArray(repos)) return keep;
    const win = platform === 'win32';
    const want = repoKey(push.repo, win);
    const name = Object.keys(repos).find((k) => repoKey(k, win) === want);
    if (name === undefined) return keep;
    const entry = repos[name];
    const stale = (reason, more = {}) => ({ class: 'push-gate', stale: { repo: slash(push.repo), reason, files: [], ...more } });
    const files = entry && typeof entry === 'object' ? entry.files : null;
    const keys = files && typeof files === 'object' && !Array.isArray(files) ? Object.keys(files) : [];
    const id = entry?.class;
    if (typeof id !== 'string' || !id || id === 'push-gate' || boxOf(rules, id) < 1 || !keys.length
      || keys.some((k) => !k || isAbsolute(k) || /(^|[\\/])\.\.([\\/]|$)/.test(k) || typeof files[k] !== 'string' || !HEX.test(files[k]))) return stale('damaged', { files: keys });
    const hookKey = fileKey(push.hookFile, push);
    if (!hookKey || !keys.includes(hookKey)) return stale('hook', { files: keys, hookKey });
    const changed = [];
    for (const k of keys) {
      try { if (fingerprint(keyPath(k, push), read) !== files[k]) changed.push(k); } catch { changed.push(k); }
    }
    return changed.length ? stale('changed', { files: keys, changed }) : { class: id };
  } catch { return keep; }
}
