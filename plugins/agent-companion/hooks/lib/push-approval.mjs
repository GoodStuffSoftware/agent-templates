// plugins/agent-companion/hooks/lib/push-approval.mjs: the check behind `pushGate.repos`.
//
// A repository's entry lists the files someone read to vouch for its pre-push hook (the hook and the scripts it runs) and a
// fingerprint of each. A push from that repository, or one of its worktrees, takes the entry's class (`push-light`, no
// `app-e2e` slot) only while every listed file still has that content in the tree the hook runs from, and the hook git
// would run is one of them. Anything else keeps push-gate. The command that writes the entry is `resource-queue.mjs push-light`.
//
// Entry: { "class": "push-light", "files": { "<path inside the tree>": "<sha256>" } }. A path under `.git/` is read from the
// main checkout (a hook in the shared git dir); every other path from the tree the push runs in.
// A push from a linked worktree can run the main checkout's hook (core.hooksPath set to an absolute path there). The approval then
// holds only while every listed file matches in BOTH the main checkout and the worktree (see sharedHook below).
// Runs on every push: a few file reads, no scanning, no process. Any error means push-gate.

import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';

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
  if (ps) text = text.replace(/(>>?\s*)\$null(?![\w$])/gi, '$1NUL'); // `> $null` is the one variable a redirect may name
  if (/[`$(){}<\n\r\0\u2018-\u201f]/.test(text)) return null; // \u2018-\u201f: typographic quotes, which PowerShell reads as quotes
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

// `git push` options that change nothing about which hooks run. Anything else (also an abbreviation of a long option) keeps the slot.
// (The option that skips the hook never reaches this check: the gate sees no heavy command then.)
const PUSH_OPTIONS = new Set(['-u', '--set-upstream', '-f', '--force', '--force-with-lease', '--force-if-includes', '--tags', '--follow-tags', '--all', '--delete', '-d', '-q', '--quiet', '-v', '--verbose',
  '--progress', '--no-progress', '--porcelain', '-n', '--dry-run', '--atomic', '--no-recurse-submodules']);
const pushOptionOk = (w) => !w.startsWith('-') || PUSH_OPTIONS.has(w) || /^--force-with-lease=/.test(w) || /^-[ufqvnd]+$/.test(w);
const NO_OUTPUT = new Set(['/dev/null', 'nul']); // the only files a redirect may name

/**
 * The folder a command pushes from, when the command has a form the gate fully understands, else null. The forms:
 * `git push [known options] ...` or `git -C <folder> push ...`, optionally after `cd <folder> &&` (PowerShell: also `;` when the
 * folder exists), optionally followed by redirects to /dev/null, NUL or another stream and a pipe into plain output filters (tail,
 * head, grep, cat, Select-Object). Nothing set in front, no other git option, nothing else in the chain, no substitution, no
 * variable in a folder. Relative folders count from `cwd`; with CDPATH set, a bash `cd` folder must start with ./ or ../.
 */
export function lightPushDir(command, cwd, shell = 'bash', env = process.env) {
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
      if (!ps && env?.CDPATH && !isAbsolute(to) && !/^\.{1,2}(\/|$)/.test(to)) return null; // bash would look in CDPATH first
      i += 1;
      const target = resolve(dir, to);
      const sep = items[i];
      if (sep?.t !== 'op' || !(sep.v === '&&' || (ps && sep.v === ';' && existsSync(target)))) return null; // a failed cd before `;` pushes from here
      i += 1;
      dir = target;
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
    const args = (strict) => {
      while (i < items.length && items[i].t !== 'op') {
        const it = items[i];
        i += 1;
        if (it.t === 'w') { if (strict && !pushOptionOk(it.v)) return false; continue; }
        if (it.v === 'dup') continue;
        if (items[i]?.t !== 'w' || !NO_OUTPUT.has(items[i].v.toLowerCase())) return false;
        i += 1;
      }
      return true;
    };
    if (!args(true)) return null;
    while (i < items.length) {
      if (items[i].v !== '|') return null;
      i += 1;
      const f = word();
      if (f === undefined || !PIPE_FILTERS.has(f.toLowerCase())) return null;
      i += 1;
      if (!args(false)) return null;
    }
    return dir;
  } catch { return null; }
}

const inside = (rel) => Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
const isGitKey = (k) => k === '.git' || k.startsWith('.git/');
const realFs = {
  real: (p) => realpathSync.native(p),
  isDir: (p) => { try { return statSync(p).isDirectory(); } catch { return false; } },
  isFile: (p) => { try { return statSync(p).isFile(); } catch { return false; } },
  exists: (p) => existsSync(p),
};

/**
 * { R, B } (real paths of the main checkout and the worktree) when `base` is a linked worktree of `repo`, else null. The link is
 * checked from both ends: the worktree's `.git` file names a folder under the main checkout's `.git/worktrees`, and that folder's
 * `gitdir` file names the worktree's `.git` file back. A `.git` file that points elsewhere fails.
 */
function linkedWorktree({ base, repo }, x, read) {
  const R = x.real(repo);
  const B = x.real(base);
  if (repoKey(R) === repoKey(B) || !x.isDir(join(R, '.git'))) return null;
  const dotGit = join(B, '.git');
  if (!x.isFile(dotGit)) return null;
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(String(read(dotGit)));
  if (!m) return null;
  const own = x.real(isAbsolute(m[1]) ? m[1] : resolve(B, m[1]));
  if (repoKey(dirname(own)) !== repoKey(x.real(join(R, '.git', 'worktrees')))) return null;
  const back = String(read(join(own, 'gitdir'))).trim();
  if (!back || repoKey(x.real(isAbsolute(back) ? back : resolve(own, back))) !== repoKey(x.real(dotGit))) return null;
  return { R, B };
}

/**
 * The hook git runs for a worktree push when it lies in the main checkout of the same repository: { key, R, B } (key relative to
 * the main checkout), or { where } ('outside': not in this repository's main checkout, or not provably so; 'other-worktree': in
 * another linked worktree that lives inside the main checkout's folder). A hook reached through a link out of the checkout, or into
 * the worktree itself, is 'outside'.
 */
function sharedHook(push, x, read) {
  try {
    const t = linkedWorktree(push, x, read);
    if (!t) return { where: 'outside' };
    const H = x.real(push.hookFile);
    const rel = relative(t.R, H);
    if (!inside(rel) || inside(relative(t.B, H))) return { where: 'outside' };
    const key = slash(rel);
    if (isGitKey(key)) return { where: 'outside' }; // the shared .git/hooks is fileKey's case
    for (let d = dirname(H); inside(relative(t.R, d)); d = dirname(d)) if (x.exists(join(d, '.git'))) return { where: 'other-worktree' };
    return { key, ...t };
  } catch { return { where: 'outside' }; }
}

const boxOf = (rules, id) => { const c = (rules?.classes ?? []).find((x) => x.id === id); return c ? Math.trunc(c.box ?? 0) : 0; };

/**
 * The class a push takes. `push` is { repo, base, hookFile } from the gate. Returns { class: 'push-gate' } when there is no entry
 * (or on any error), { class: <id> } when the approval holds, and { class: 'push-gate', stale: { repo, reason, files, ... } } when
 * an entry exists but no longer holds (reason 'changed' with `changed`, 'hook' with `hookKey`, or 'damaged').
 */
export function approvedPushClass(rules, push, { read, platform = process.platform, fs = realFs } = {}) {
  const rd = read ?? ((f) => readFileSync(f, 'utf8'));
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
    let hookKey = fileKey(push.hookFile, push);
    let tree = null; // set when the hook lies in the main checkout and the push comes from a linked worktree
    if (!hookKey) {
      if (!push.repo || repoKey(push.repo, win) === repoKey(push.base, win)) return stale('hook', { files: keys, hookKey: null }); // not a linked worktree
      const s = sharedHook(push, fs, rd);
      if (!s.key) return stale('hook', { files: keys, hookKey: null, where: s.where });
      hookKey = s.key;
      tree = s;
    }
    if (!keys.includes(hookKey)) return stale('hook', { files: keys, hookKey });
    if (tree) return sharedDecision(id, keys, files, push, tree, fs, rd, stale);
    const changed = [];
    for (const k of keys) {
      try { if (fingerprint(keyPath(k, push), read) !== files[k]) changed.push(k); } catch { changed.push(k); }
    }
    return changed.length ? stale('changed', { files: keys, changed }) : { class: id };
  } catch { return keep; }
}

/**
 * The decision when the hook is in the main checkout and the push is from a linked worktree: every approved file must match its
 * fingerprint in the main checkout AND in the worktree (an entry under `.git/` in the main checkout only). Each file that does
 * not goes into `issues` as { key, issue: 'changed' | 'missing' | 'unreadable', in: 'main' | 'worktree' | 'both', fixable }.
 * `fixable` is true when approving again would make the next push light: the main checkout's copy is the one that moved and the
 * worktree already has that same content. `again` is true when every issue is fixable.
 */
function sharedDecision(id, keys, files, push, { R, B }, fs, rd, stale) {
  const probe = (root, realRoot, k) => {
    const p = join(root, k);
    try {
      if (!inside(relative(realRoot, fs.real(p)))) return { s: 'unreadable' }; // a link out of the tree
      return { s: 'ok', fp: fingerprint(p, rd) };
    } catch (e) { return { s: e?.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
  };
  const issues = [];
  for (const k of keys) {
    const m = probe(push.repo, R, k);
    const w = isGitKey(k) ? m : probe(push.base, B, k);
    const bad = (r) => r.s !== 'ok' || r.fp !== files[k];
    const inMain = bad(m);
    const inWt = bad(w);
    if (!inMain && !inWt) continue;
    const at = inMain && inWt ? 'both' : inMain ? 'main' : 'worktree';
    const worst = [inMain ? m : null, inWt ? w : null].filter(Boolean);
    const kind = worst.some((r) => r.s === 'unreadable') ? 'unreadable' : worst.some((r) => r.s === 'missing') ? 'missing' : 'changed';
    const fixable = kind === 'changed' && inMain && m.s === 'ok' && w.s === 'ok' && m.fp === w.fp;
    issues.push({ key: k, issue: kind, in: at, fixable });
  }
  if (!issues.length) return { class: id };
  const kinds = new Set(issues.map((i) => i.issue));
  return stale(kinds.size === 1 && kinds.has('missing') ? 'missing' : 'changed', {
    files: keys, changed: issues.map((i) => i.key), shared: true, issues, again: issues.every((i) => i.fixable),
  });
}
