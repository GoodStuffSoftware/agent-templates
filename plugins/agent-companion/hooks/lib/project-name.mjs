// projectName(cwd): the real repository a session works in, as a folder name.
//   a worktree          -> the folder name of its main checkout
//   a subfolder         -> the folder name of its repository root
//   a folder in no repo -> its own last segment
// Reads a few files, starts no git process: it walks up looking for `.git`. A `.git` file ("gitdir: <main>/.git/worktrees/<name>")
// is a linked worktree; a `.git` folder is the repository root. When the folder no longer exists (a deleted worktree) the
// `<repo>/.claude/worktrees/<name>` layout still names the main checkout. Never throws; cached per process.
import { readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';

const cache = new Map();
const CACHE_MAX = 500;
const ABS = /^(?:[A-Za-z]:)?\//;

const slashes = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '');
const lastSegment = (p) => slashes(p).split('/').filter(Boolean).pop() || '';

function gitEntry(dir) {
  try { return { dir, st: statSync(`${dir}/.git`) }; } catch { return null; }
}

function fromFileSystem(norm) {
  let dir = norm;
  for (let i = 0; i < 40 && dir; i += 1) {
    const e = gitEntry(dir);
    if (e) {
      if (e.st.isDirectory()) return lastSegment(dir);
      if (e.st.isFile()) {
        const m = /^\s*gitdir:\s*(.+?)\s*$/m.exec(readFileSync(`${dir}/.git`, 'utf8').slice(0, 2048));
        if (!m) return lastSegment(dir);
        let target = slashes(m[1]);
        if (!ABS.test(target)) target = posix.normalize(`${dir}/${target}`);
        const wt = /^(.*)\/\.git\/worktrees\/[^/]+$/i.exec(target);
        return lastSegment(wt ? wt[1] : dir);
      }
    }
    const cut = dir.lastIndexOf('/');
    if (cut <= 0 || /^[A-Za-z]:$/.test(dir.slice(0, cut))) return '';
    dir = dir.slice(0, cut);
  }
  return '';
}

export function projectName(cwd) {
  try {
    const raw = typeof cwd === 'string' ? cwd.trim() : '';
    if (!raw) return '';
    if (cache.has(raw)) return cache.get(raw);
    const norm = slashes(raw);
    let out = '';
    try { out = fromFileSystem(norm); } catch { out = ''; }
    if (!out) {
      const m = /(?:^|\/)([^/]+)\/\.claude\/worktrees\/[^/]+/.exec(norm);
      out = m ? m[1] : lastSegment(norm);
    }
    if (cache.size >= CACHE_MAX) cache.clear();
    cache.set(raw, out);
    return out;
  } catch {
    return '';
  }
}
