// review-range.mjs: which range and which folder an API review runs on, read from the brief (0.36.21).
//
// Measured over two weeks, 72 API tries failed with "cannot resolve the range head" (64 because the brief had no usable `WORKTREE:` line
// and the spawner's folder was not the repository), and 185 review briefs gave no `<base>..<head>` range. This module reads what the brief
// already says, and trusts nothing it cannot check:
//   - plausibleRange / collapseSameEnds: a `..` token that is a file path, a date span or line numbers is not a range, and the same two
//     ends written with `..` and with `...` are one range, not two (they used to be called ambiguous);
//   - spaceRanges: `git diff X Y` and "after X up to Y" are ranges (X..Y). A guess from a branch name is NOT made: a wrong range is worse
//     than none;
//   - findWorkdir: the folder the review runs in, when the brief has no usable `WORKTREE:` line. A folder counts only when it exists and
//     both ends of the range resolve in it (one `git rev-parse` per candidate folder; at most WORKDIR_LIMITS.candidates of them, inside
//     a time limit, windowsHide, no repo-locating variable inherited). Nothing found: the caller keeps today's choice.
// Pure except findWorkdir, which reads the file system and runs git; every failure answers "nothing found".

import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_ROOT = (() => {
  try { return join(dirname(fileURLToPath(import.meta.url)), '..', '..').replace(/\\/g, '/'); } catch { return '.'; }
})();

// At most one git call per candidate folder, this many folders, inside this time (each call and all calls together).
export const WORKDIR_LIMITS = Object.freeze({ candidates: 6, perCallMs: 2000, totalMs: 4000 });

// ---- what is a range ---------------------------------------------------------------------------------------------------------
const FILE_END = /\.[A-Za-z][A-Za-z0-9]{0,4}$/; // `.md`, `.mjs`; a tag or branch ends in a digit (v1.2, release/0.36.21)
const splitRange = (r) => { const m = /^(.*?)(\.{2,3})(.*)$/.exec(String(r)); return m ? { a: m[1], dots: m[2], b: m[3] } : null; };

// A `..` token that is a range and not a path, a date span or line numbers. Pure.
export function plausibleRange(tok) {
  const s = splitRange(tok);
  if (!s || !s.a || !s.b) return false;
  const t = String(tok);
  if (t.includes('/..') || t.startsWith('../') || t.includes('\\')) return false; // a path with a `..` segment
  for (const e of [s.a, s.b]) {
    if (e.startsWith('-')) return false; // never an option
    if (/^\d+$/.test(e) && e.length < 7) return false; // line numbers (10975..10978), a day (21..30); a 7-digit sha is still one
    if (/^\d{4}-\d{2}(?:-\d{2})?$/.test(e)) return false; // a date
    if (FILE_END.test(e)) return false; // a file name (docs/a.md..b.md)
  }
  return true;
}

// The same two ends written `..` and `...` are one range; the three-dot form (changes since the merge base) is kept.
export function collapseSameEnds(list) {
  const out = new Map();
  for (const tok of list) {
    const s = splitRange(tok);
    const key = s ? `${s.a}\u0000${s.b}` : tok;
    const prev = out.get(key);
    if (!prev || (s && s.dots === '...' && splitRange(prev).dots !== '...')) out.set(key, tok);
  }
  return [...out.values()];
}

// `git diff X Y` and "after X up to Y". Only strict ref shapes: a commit id, HEAD, origin/<x>, main/master/develop/trunk, a tag
// (v1.2.3) or a branch with a kind prefix (feat/, fix/, release/ ...), each optionally with ^ or ~N. No bare branch-name guess.
const T = '[`\'"]*';
const SHA = '(?=[0-9a-f]*\\d)[0-9a-f]{7,40}';
const KINDS = 'feat|feature|fix|bugfix|hotfix|chore|docs|release|perf|test|refactor|ci|build|land|ux|claude|worktree';
const REF = `(?:${SHA}|(?:origin|upstream)/[\\w./-]*[\\w-]|HEAD|main|master|develop|trunk|v\\d[\\w.]*|(?:${KINDS})/[\\w./-]*[\\w-])(?:[\\^~]\\d*)*`;
const END = '(?![\\w/-]|\\.\\w)'; // the ref ends here: no longer word, path or file name follows
const GIT_DIFF = new RegExp(`\\bgit\\s+(?:-C\\s+(?:"[^"\\n]+"|'[^'\\n]+'|\\S+)\\s+)?(?:--no-pager\\s+)?diff\\s+(?:-{1,2}[\\w-]+(?:=\\S+)?\\s+)*${T}(${REF})${T}\\s+${T}(${REF})${T}${END}`, 'g');
const AFTER_UP_TO = new RegExp(`\\b[Aa]fter\\s+(?:commit\\s+)?${T}(${REF})${T}\\s+up\\s+to\\s+(?:and\\s+including\\s+)?(?:commit\\s+)?${T}(${REF})${T}${END}`, 'g');
const okRef = (t) => !!t && !t.startsWith('-') && !FILE_END.test(t);

// The distinct `X..Y` ranges the brief gives in these two spoken forms (usually none or one). Pure.
export function spaceRanges(brief) {
  const text = String(brief || ''); // code blocks count: a `git diff X Y` is usually in one
  const out = [];
  for (const re of [GIT_DIFF, AFTER_UP_TO]) {
    for (const m of text.matchAll(re)) {
      if (okRef(m[1]) && okRef(m[2]) && m[1] !== m[2]) out.push(`${m[1]}..${m[2]}`);
    }
  }
  return [...new Set(out)];
}

// ---- the folder -------------------------------------------------------------------------------------------------------------
const WIN = process.platform === 'win32';
// A leading // is a network path (isNetworkPath): the lookbehind keeps its tail (//host/share/x -> /share/x, //tmp/x -> /tmp/x, //localhost/C$/x -> /x) from being read as a local path.
const PATH_RE = /(?:(?<![\w.~-])[A-Za-z]:[\\/]|(?<![\w.~/$-])(?:\/[a-z]\/(?=[\w.-])|\/(?=[\w.-]+\/)))[^\s`'",;()<>|*?[\]]*[^\s`'",;()<>|*?[\].:]/g;

// The raw value of the brief's own `WORKTREE:` (or `CWD:`) line, or null.
export function worktreeLineValue(brief) {
  const m = /^[ \t>*_`-]*(?:WORKTREE|CWD)[ \t]*:[ \t]*\**[ \t]*`?([^`\r\n]+?)`?[ \t]*$/im.exec(String(brief || ''));
  return (m && m[1].trim()) || null;
}
const slash = (p) => String(p).replace(/\\/g, '/');
const canon = (p) => { const s = slash(p); return s.replace(/^\/([a-z])\//i, (_, d) => (WIN ? `${d.toUpperCase()}:/` : `/${d}/`)).replace(/\/+$/, ''); };
const key = (p) => canon(p).toLowerCase();
// 0.36.22: a network path (\\server\share or //server/share) is never stat'ed: a dead share can block the hook (the same skip as handoff-file.mjs).
const isNetworkPath = (p) => /^[\\/]{2}/.test(String(p));
function isDir(p) { if (isNetworkPath(p)) return false; try { return statSync(p).isDirectory(); } catch { return false; } }
function dirOf(p, fileToo) { // an existing folder for a named path (a file names its folder, only when asked), else null
  if (isNetworkPath(p)) return null;
  try { const st = statSync(p); if (st.isDirectory()) return p; if (fileToo && st.isFile()) return dirname(p); } catch { /* not there */ }
  return null;
}
export const pathsIn = (text) => [...String(text).matchAll(PATH_RE)].map((m) => canon(m[0].replace(/[.,:;)\]]+$/, '')));
const uniq = (a) => { const seen = new Set(); return a.filter((x) => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; }); };

// `C:/x/tree (branch feat/y).` -> `C:/x/tree`: the value cut where prose starts.
function cutValue(raw) {
  const v = String(raw).trim();
  const out = [v.replace(/[\s.,;:)\]`'"]+$/, '')];
  const m = /^(.*?)(?:\s+\(|\s+[-\u2013\u2014]\s|\s+on\s|\s+branch\b|\s+@\s|[,;]\s)/.exec(v);
  if (m) out.push(m[1].replace(/[\s.,;:)\]`'"]+$/, ''));
  return out.filter(Boolean);
}

const isCommitLike = (e) => /^[0-9a-f]{7,40}(?:[\^~]\d*)*$/.test(String(e));

async function loadGit() {
  const mod = await import(pathToFileURL(join(PLUGIN_ROOT, 'scripts', 'lib', 'git-env.mjs')).href);
  return (dir, args, timeout) => mod.gitClean(['-C', dir, ...args], { timeout, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, maxBuffer: 1 << 20 });
}

// The folder to review `range` in, from the brief; `{ dir, source }` or null. Order (the first that holds wins, none is guessed):
//   line         the brief's `WORKTREE:` value when it is an existing folder (taken as it is, no git call: the old behaviour), unless
//                `verifyLine` (a range read from words must be checked in it);
//   line-cut     the same value cut where prose starts ("<path> (branch x)."), existing and verified;
//   spawner      the spawner's own folder when both ends resolve in it (so a review that worked before keeps its folder);
//   git-c        the folder of `git -C <path>` in the brief;
//   labelled     a line saying Worktree / Tree / Repo / Checkout with a folder on it;
//   named-repo   a commit-id range only: the one repository among the named paths where both ids resolve.
// A stage that verifies two different repositories picks neither. `deps.git(dir, args, timeoutMs)` and `deps.now` are test seams.
export async function findWorkdir({ brief, range, spawnerCwd = null, verifyLine = false, deps = {} }) {
  try {
    const rg = splitRange(range);
    if (!rg || !rg.b || rg.a.startsWith('-') || rg.b.startsWith('-')) return null;
    const lim = { ...WORKDIR_LIMITS, ...(deps.limits || {}) };
    const nowMs = deps.now || Date.now;
    const t0 = nowMs();
    let used = 0;
    let git = deps.git || null;
    const tried = new Map(); // folder key -> the repository top or null
    // One git call: the repository top and both ends as commits. Null when the folder is not that repository or a limit is reached.
    const verify = async (dir) => {
      const k = key(dir);
      if (tried.has(k)) return tried.get(k);
      if (used >= lim.candidates || nowMs() - t0 >= lim.totalMs) return null;
      used += 1;
      let top = null;
      try {
        if (!git) git = await loadGit();
        const out = String(git(dir, ['rev-parse', '--show-toplevel', `${rg.a || 'HEAD'}^{commit}`, `${rg.b}^{commit}`], lim.perCallMs)).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
        if (out.length >= 3) top = canon(out[0]);
      } catch { top = null; }
      tried.set(k, top);
      return top;
    };
    // The one repository that verifies among these folders; `many` when two different ones do.
    const pick = async (dirs) => {
      const tops = new Map();
      for (const d of uniq(dirs)) { const top = await verify(d); if (top) tops.set(key(top), top); }
      if (tops.size === 1) return { dir: [...tops.values()][0] };
      return { many: tops.size > 1 };
    };

    const raw = worktreeLineValue(brief);
    if (raw) {
      const asIs = [raw, canon(raw)].find((c) => isDir(c));
      if (asIs) {
        if (!verifyLine) return { dir: raw, source: 'line' };
        if (await verify(asIs)) return { dir: raw, source: 'line' };
      } else {
        for (const c of cutValue(raw)) {
          const d = isDir(c) ? c : (isDir(canon(c)) ? canon(c) : null);
          if (d && await verify(d)) return { dir: d, source: 'line-cut' };
        }
      }
    }
    if (spawnerCwd && isDir(spawnerCwd) && await verify(spawnerCwd)) return { dir: spawnerCwd, source: 'spawner' };

    const text = String(brief || '');
    // git -C <path> ...
    const gitC = [...text.matchAll(/\bgit\s+-C\s+(?:"([^"\n]+)"|'([^'\n]+)'|(\S+))\s+(?:--no-pager\s+)?(?:diff|log|show|rev-parse|rev-list|merge-base)\b/g)]
      .map((m) => canon(m[1] || m[2] || m[3] || '').replace(/[.,:;)\]`]+$/, '')).filter(Boolean);
    let r = await pick(gitC.map((p) => dirOf(p, false)).filter(Boolean));
    if (r.dir) return { dir: r.dir, source: 'git-c' };

    // A line that names the tree: "Worktree: <path>", "Tree <path>", "Repo: <path>", "in worktree <path>".
    const LABEL = /^[ \t>*_`#-]*(?:repo(?:sitory)?[ \t/]*)?(?:work[ -]?tree|tree|repo(?:sitory)?|checkout|working[ ]dir(?:ectory)?)\b|\b(?:work[ -]?)?tree\s*:?\s+[A-Za-z]:|\bin (?:the )?(?:git )?work[ -]?tree\b/i;
    const labelled = [];
    for (const line of text.split(/\r?\n/)) {
      if (!LABEL.test(line)) continue;
      const kw = line.search(/(?:work[ -]?tree|tree|repo(?:sitory)?|checkout|working[ ]dir)/i);
      const first = pathsIn(line.slice(Math.max(0, kw)))[0];
      const d = first && !FILE_END.test(first) ? dirOf(first, false) : null;
      if (d) labelled.push(d);
    }
    r = await pick(labelled);
    if (r.dir) return { dir: r.dir, source: 'labelled' };

    // A range of commit ids belongs to one repository: the one named repository holding both.
    if (isCommitLike(rg.a) && isCommitLike(rg.b)) {
      r = await pick(pathsIn(text).map((p) => dirOf(p, true)).filter(Boolean));
      if (r.dir) return { dir: r.dir, source: 'named-repo' };
    }
    return null;
  } catch { return null; }
}

export const sameFolder = (a, b) => !!a && !!b && key(a) === key(b);
