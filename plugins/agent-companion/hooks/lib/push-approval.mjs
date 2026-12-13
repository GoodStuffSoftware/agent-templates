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
  if (text.includes('�')) throw new Error(`${file} is not valid UTF-8`); // two different bad bytes would decode and hash the same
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
 * One rule for every approved file: its real path lies inside the real root of its tree, and no folder between the file and that
 * root (the root itself excluded) holds a `.git` (a nested repository or another linked worktree). { path } (the real path) or
 * { out: 'outside' | 'other-worktree' }. Throws when the file or the root cannot be resolved.
 */
export function within(x, root, file) {
  const R = x.real(root);
  const F = x.real(file);
  if (!inside(relative(R, F))) return { out: 'outside' };
  for (let d = dirname(F); inside(relative(R, d)); d = dirname(d)) if (x.exists(join(d, '.git'))) return { out: x.isFile(join(d, '.git')) ? 'other-worktree' : 'outside' };
  return { path: F };
}

/** A file a linked worktree's push starts that lies in the main checkout: { key } (relative to it) or { where } ('outside' | 'other-worktree'). */
function sharedHook(push, t, x, file) {
  try {
    const w = within(x, push.repo, file);
    if (!w.path) return { where: w.out };
    const key = slash(relative(t.R, w.path));
    return inside(relative(t.B, w.path)) || isGitKey(key) ? { where: 'outside' } : { key }; // a link into the worktree itself, or the shared .git/hooks (fileKey's case)
  } catch { return { where: 'outside' }; }
}

const boxOf = (rules, id) => { const c = (rules?.classes ?? []).find((x) => x.id === id); return c ? Math.trunc(c.box ?? 0) : 0; };

/** The fingerprint the approve command records for `key` in the main checkout, or throws a plain message. */
export function vouch(repo, key, { read, fs = realFs } = {}) {
  const p = join(repo, key);
  try {
    const w = within(fs, repo, p);
    if (!w.path) throw new Error(`${slash(p)} ${w.out === 'other-worktree' ? 'lies inside a linked worktree of the repository' : 'is reached through a link or a nested repository out of the main checkout'}; name the file as it is in ${slash(repo)}`);
    return fingerprint(p, read);
  } catch (e) { throw new Error(e.code ? `cannot read ${key} (${e.message})` : e.message); }
}

/**
 * Where a push may run submodule hooks: null, or { in: 'repo' | 'main' | 'worktree' | 'both', file } (`file` true when a .gitmodules
 * file shows it). Besides `.gitmodules`, a `modules` folder in the common git dir or in the worktree's own git dir counts: it stays
 * when the tracked `.gitmodules` is deleted, and `push.recurseSubmodules` still makes the push run each submodule's hook.
 */
export function submoduleSign(exists, read, repo, base) {
  const linked = repoKey(repo) !== repoKey(base);
  let own = null;
  if (linked) { try { const m = /^gitdir:\s*(.+?)\s*$/m.exec(String(read(join(base, '.git')))); own = m ? resolve(base, m[1]) : null; } catch { /* no .git file */ } }
  const main = exists(join(repo, '.gitmodules')) || exists(join(repo, '.git', 'modules'));
  const tree = linked && (exists(join(base, '.gitmodules')) || Boolean(own && exists(join(own, 'modules'))));
  if (!main && !tree) return null;
  return { in: !linked ? 'repo' : main && tree ? 'both' : main ? 'main' : 'worktree', file: exists(join(repo, '.gitmodules')) || (linked && exists(join(base, '.gitmodules'))) };
}

const probe = (fs, rd, root, k) => {
  const p = join(root, k);
  try {
    if (!within(fs, root, p).path) return { s: 'unreadable' }; // a link out of the tree, or a nested repository or another worktree on the way
    return { s: 'ok', fp: fingerprint(p, rd) };
  } catch (e) { return { s: e?.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
};

/**
 * Would approving again help? Answers: if the approve command ran now in the main checkout with `names`, would this same push be
 * light? Checks what the command checks (each file readable there, no submodules) and what the push check then checks (the same
 * content in the worktree, read the way the push check reads it). { again: true } or { again: false, why: 'main' | 'worktree' | 'differs' | 'submodules' }.
 */
function approveHelp(names, push, t, fs, rd) {
  try {
    const { repo, base } = push;
    const linked = repoKey(repo) !== repoKey(base);
    if (submoduleSign(fs.exists, rd, repo, base)) return { again: false, why: 'submodules' };
    for (const k of names) {
      let m;
      if (t) m = probe(fs, rd, repo, k);
      else { try { m = { s: 'ok', fp: vouch(repo, k, { read: rd, exists: fs.exists }) }; } catch { m = { s: 'bad' }; } }
      if (m.s !== 'ok') return { again: false, why: 'main' };
      if (linked && !isGitKey(k)) {
        const w = probe(fs, rd, base, k);
        if (w.s !== 'ok') return { again: false, why: 'worktree' };
        if (w.fp !== m.fp) return { again: false, why: 'differs' };
      }
    }
    return { again: true };
  } catch { return { again: false, why: 'main' }; }
}

/**
 * The class a push takes. `push` is { repo, base, hookFile, starts } from the gate (`starts`: every file git starts for the push; just
 * the hook file when absent). Returns { class: 'push-gate' } when there is no entry (or on any error), { class: <id> } when the
 * approval holds, and { class: 'push-gate', stale: { repo, reason, files, again, why, ... } } when an entry exists but no longer holds
 * (reason 'changed' with `changed`, 'hook' with `hookKey`, or 'damaged'). `again` false: approving again would not make the push light.
 * Every file git starts must be approved and must match; when one lies in the main checkout (or under `.git/`) and the push comes
 * from a linked worktree, every approved file must match in both trees (`.git/` entries in the main checkout only).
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
    const files = entry && typeof entry === 'object' ? entry.files : null;
    const keys = files && typeof files === 'object' && !Array.isArray(files) ? Object.keys(files) : [];
    const id = entry?.class;
    const linked = want !== repoKey(push.base, win);
    // every file git starts, as its key; `both` when one lies in the main checkout and the push is from a linked worktree
    const startKeys = [];
    let both = false;
    let outside = null;
    let tree = null;
    if (linked) { try { tree = linkedWorktree(push, fs, rd); } catch { /* not provably a worktree of the repository */ } }
    for (const f of push.starts?.length ? push.starts : [push.hookFile]) {
      let key = fileKey(f, push);
      if (!key) {
        if (!linked) { outside = {}; break; } // not a linked worktree
        const s = tree ? sharedHook(push, tree, fs, f) : { where: 'outside' };
        if (!s.key) { outside = { where: s.where }; break; }
        key = s.key;
        both = true;
      }
      if (linked && isGitKey(key)) both = true;
      startKeys.push(key);
    }
    if (both && !outside && !tree) outside = { where: 'outside' };
    if (!both) tree = null;
    const validKeys = keys.filter((k) => k && !isAbsolute(k) && !/(^|[\\/])\.\.([\\/]|$)/.test(k));
    const names = [...new Set([...validKeys, ...startKeys])];
    const stale = (reason, more = {}) => ({ class: 'push-gate', stale: { repo: slash(push.repo), reason, files: names, ...more } });
    const staleHelp = (reason, more = {}) => stale(reason, { ...more, ...approveHelp(names, push, tree, fs, rd) });
    if (typeof id !== 'string' || !id || id === 'push-gate' || boxOf(rules, id) < 1 || !keys.length
      || keys.some((k) => !k || isAbsolute(k) || /(^|[\\/])\.\.([\\/]|$)/.test(k) || typeof files[k] !== 'string' || !HEX.test(files[k]))) return outside ? stale('damaged') : staleHelp('damaged');
    if (outside) return stale('hook', { hookKey: null, ...(outside.where ? { where: outside.where } : {}) });
    const absent = startKeys.find((k) => !keys.includes(k));
    if (absent !== undefined) return staleHelp('hook', { hookKey: absent });
    if (tree) return sharedDecision(id, keys, files, push, tree, fs, rd, stale, () => approveHelp(names, push, tree, fs, rd));
    const changed = [];
    for (const k of keys) if (probe(fs, rd, isGitKey(k) ? push.repo : push.base, k).fp !== files[k]) changed.push(k);
    return changed.length ? staleHelp('changed', { changed }) : { class: id };
  } catch { return keep; }
}

/**
 * The decision when a file git starts is in the main checkout (or under `.git/`) and the push is from a linked worktree: every
 * approved file must match its fingerprint in the main checkout AND in the worktree (an entry under `.git/` in the main checkout
 * only). Each file that does not goes into `issues` as { key, issue: 'changed' | 'missing' | 'unreadable', in: 'main' | 'worktree' | 'both' }.
 */
function sharedDecision(id, keys, files, push, { R, B }, fs, rd, stale, help) {
  const issues = [];
  for (const k of keys) {
    const m = probe(fs, rd, push.repo, k);
    const w = isGitKey(k) ? m : probe(fs, rd, push.base, k);
    const bad = (r) => r.s !== 'ok' || r.fp !== files[k];
    const inMain = bad(m);
    const inWt = bad(w);
    if (!inMain && !inWt) continue;
    const at = inMain && inWt ? 'both' : inMain ? 'main' : 'worktree';
    const worst = [inMain ? m : null, inWt ? w : null].filter(Boolean);
    const kind = worst.some((r) => r.s === 'unreadable') ? 'unreadable' : worst.some((r) => r.s === 'missing') ? 'missing' : 'changed';
    issues.push({ key: k, issue: kind, in: at });
  }
  if (!issues.length) return { class: id };
  const kinds = new Set(issues.map((i) => i.issue));
  return stale(kinds.size === 1 && kinds.has('missing') ? 'missing' : 'changed', { changed: issues.map((i) => i.key), shared: true, issues, ...help() });
}
