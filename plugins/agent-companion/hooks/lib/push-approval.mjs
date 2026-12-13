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
  const body = /(^|[\\/])package\.json$/i.test(file) ? sortedJson(JSON.parse(text)?.scripts) : text.replace(/\r\n/g, '\n'); // only CRLF: a lone CR is not a line end in sh
  return createHash('sha256').update(body).digest('hex');
}

/** The name of the entry for a repository folder in `pushGate.repos`, or undefined. */
export function entryName(rules, repo, platform = process.platform) {
  const repos = rules?.pushGate?.repos;
  if (!repo || !repos || typeof repos !== 'object' || Array.isArray(repos)) return undefined;
  const want = repoKey(repo, platform === 'win32');
  return Object.keys(repos).find((k) => repoKey(k, platform === 'win32') === want);
}

const PIPE_FILTERS = new Set(['tail', 'head', 'grep', 'cat', 'select-object', 'select']);
const CD_WORDS = { bash: ['cd'], powershell: ['cd', 'chdir', 'sl', 'set-location'] };

/** Words and operators of a command that holds nothing the gate cannot read literally; null for anything else. */
function lightTokens(text, ps) {
  if (/[`$(){}<\n\r\0]/.test(text)) return null;
  const out = [];
  let w = '';
  let has = false;
  const end = () => { if (has) out.push({ t: 'w', v: w }); w = ''; has = false; };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const n = text[i + 1];
    if (/\s/.test(c)) { end(); continue; }
    if (c === "'" || c === '"') {
      if (has) return null; // a quote inside or next to another part of a word
      const close = text.indexOf(c, i + 1);
      if (close < 0) return null;
      const body = text.slice(i + 1, close);
      if (!ps && c === '"' && body.includes('\\')) return null;
      if (ps && c === "'" && text[close + 1] === "'") return null;
      const after = text[close + 1];
      if (after !== undefined && !/[\s|;&>]/.test(after)) return null;
      out.push({ t: 'w', v: body });
      i = close;
      continue;
    }
    if (c === '\\' && !ps) return null;
    if (c === '&') {
      if (n === '&') { end(); out.push({ t: 'op', v: '&&' }); i += 1; continue; }
      if (n === '>') { end(); i += 1; if (text[i + 1] === '>') i += 1; out.push({ t: 'redir', v: 'file' }); continue; }
      return null;
    }
    if (c === '|') { if (n === '|' || n === '&') return null; end(); out.push({ t: 'op', v: '|' }); continue; }
    if (c === ';') { end(); out.push({ t: 'op', v: ';' }); continue; }
    if (c === '>') {
      if (has && !/^\d$/.test(w)) return null;
      w = ''; has = false;
      let j = i + 1;
      if (text[j] === '>') j += 1;
      const dup = /^&\d$/.exec(text.slice(j, j + 2));
      out.push({ t: 'redir', v: dup ? 'dup' : 'file' });
      i = dup ? j + 1 : j - 1;
      continue;
    }
    if (c === '#' && !has) return null;
    w += c; has = true;
  }
  end();
  return out;
}

const literalDir = (w) => typeof w === 'string' && w !== '' && !w.startsWith('-') && !/[*?[~%!]/.test(w);

/**
 * The folder a command pushes from, when the command has a form the gate fully understands, else null. The forms:
 * `git push ...` or `git -C <folder> push ...`, optionally after `cd <folder> &&` (or `;`), optionally followed by redirects and
 * a pipe into plain output filters (tail, head, grep, cat, Select-Object). Nothing set in front, no other git option, nothing
 * else in the chain, no substitution, no variable in a folder. Relative folders count from `cwd`.
 */
export function lightPushDir(command, cwd, shell = 'bash') {
  try {
    const ps = shell === 'powershell';
    const items = lightTokens(String(command).trim(), ps);
    if (!items || !items.length || !cwd) return null;
    let i = 0;
    const word = () => (items[i]?.t === 'w' ? items[i].v : undefined);
    let dir = resolve(cwd);
    const first = word();
    if (first !== undefined && CD_WORDS[ps ? 'powershell' : 'bash'].includes(ps ? first.toLowerCase() : first)) {
      i += 1;
      if (!ps && word() === '--') i += 1;
      const to = word();
      if (!literalDir(to)) return null;
      i += 1;
      if (items[i]?.t !== 'op' || (items[i].v !== '&&' && items[i].v !== ';')) return null;
      i += 1;
      dir = resolve(dir, to);
    }
    const g = word();
    if (g === undefined || !['git', 'git.exe'].includes(ps ? g.toLowerCase() : g)) return null;
    i += 1;
    if (word() === '-C') {
      i += 1;
      const to = word();
      if (!literalDir(to)) return null;
      i += 1;
      dir = resolve(dir, to);
    }
    if (word() !== 'push') return null;
    i += 1;
    // --recurse-submodules (any value) pushes submodules too, and each runs its own hook: not a form the approval covers
    const args = () => { while (i < items.length && items[i].t !== 'op') { if (items[i].t === 'w' && /^--(recurse-submodules|exec|receive-pack)\b/i.test(items[i].v)) return false; if (items[i].t === 'redir') { const dup = items[i].v === 'dup'; i += 1; if (!dup) { if (items[i]?.t !== 'w') return false; i += 1; } } else i += 1; } return true; };
    if (!args()) return null;
    while (i < items.length) {
      if (items[i].v !== '|') return null;
      i += 1;
      const f = word();
      if (f === undefined || !PIPE_FILTERS.has(f.toLowerCase())) return null;
      i += 1;
      if (!args()) return null;
    }
    return dir;
  } catch { return null; }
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
