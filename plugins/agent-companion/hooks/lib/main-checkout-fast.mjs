// Dependency-free half of the main-checkout guard (node:fs and node:path only), so hooks/main-checkout-guard.mjs can
// decide "nothing to check" before it loads context.mjs and the rest of the guard. Everything here is pure path and text work.

import { statSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute, sep } from 'node:path';

export const EDIT_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
export const SHELL_TOOLS = ['Bash', 'PowerShell'];

// { root, main } for the repo holding `dir`, or null outside a repo. main: `.git` is a directory.
export function repoOf(dir) {
  let d = resolve(String(dir || ''));
  for (let i = 0; i < 64; i++) {
    const g = join(d, '.git');
    if (existsSync(g)) {
      try { return { root: d, main: statSync(g).isDirectory() }; } catch { return null; }
    }
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

// The main checkout root that a session started in `cwd` belongs to: the repo root itself, or for a linked worktree the root its
// `.git` file points back to (`gitdir: <main>/.git/worktrees/<name>`). null outside a repo or when the pointer cannot be read.
export function mainRootOf(cwd) {
  const r = repoOf(cwd);
  if (!r) return null;
  if (r.main) return r.root;
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(r.root, '.git'), 'utf8'));
    if (!m) return null;
    const gd = isAbsolute(m[1]) ? m[1] : resolve(r.root, m[1]);
    const i = gd.split(sep).join('/').lastIndexOf('/.git/worktrees/');
    return i < 0 ? null : gd.split(sep).join('/').slice(0, i);
  } catch { return null; }
}

export const sameDir = (a, b) => {
  const n = (x) => resolve(String(x)).split(sep).join('/').replace(/\/+$/, '');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};

const GIT_MUTATORS = /\bgit\s+((?:-C\s+(?:"[^"]*"|'[^']*'|\S+)\s+|-c\s+\S+\s+|--[a-z][a-z-]*(?:=\S+)?\s+)*)(commit|switch|checkout|reset|merge|rebase|cherry-pick|revert|am|pull|restore|stash\s+(?:pop|apply|drop)|branch\s+-[mM]|clean|apply|rm|mv|stash(?=\s*(?:$|[;&|]|push\b)))(?![\w-])/g;

// `git apply` with --check, --stat, --numstat or --summary writes nothing. Every other option must be one of these harmless
// ones (--apply, --no-*, -3 and any option taking a separate value are not), and nothing may be left for the shell to expand.
const APPLY_READ = /^--(?:check|stat|numstat|summary)$/;
const APPLY_BESIDE = /^(?:--(?:cached|index|verbose|reverse|recount|unidiff-zero|ignore-space-change|ignore-whitespace|allow-empty)|--(?:whitespace|exclude|include|directory)=.*|-[vRzq]|-p\d+)$/;

function readOnlyApply(rest) {
  const line = rest.replace(/(\s)\\\r?\n/g, '$1 ').split(/&&|\|\||[;|\n()]|(?<![<>])&(?![<>&])/)[0];
  // A backslash left at the end joins the next line onto this one, so what this line says is not the whole command.
  if (/\\\r?$/.test(line)) return false;
  if (/[$`{}]/.test(line) || (line.split('"').length - 1) % 2 || (line.split("'").length - 1) % 2) return false;
  let read = false;
  for (const raw of line.split(/\s+/)) {
    if (raw.startsWith('#')) break; // the rest is a comment: a flag written there is not one
    const w = raw.replace(/["'\\]/g, '');
    if (w === '--') break;
    if (!w.startsWith('-')) continue;
    if (APPLY_READ.test(w)) read = true;
    else if (!APPLY_BESIDE.test(w)) return false;
  }
  return read;
}

// A `cd X &&`, `cd X;`, `pushd X &&` or `Set-Location X;` earlier in the command moves the directory the git call runs in.
const CD = /(?:^|&&|;|\|\|)\s*(?:cd|pushd|Set-Location|sl)\s+(?:-Path\s+|-LiteralPath\s+)?(?:"([^"]*)"|'([^']*)'|([^\s;&|]+))\s*(?=&&|;|\|\|)/g;

function afterCds(before, cwd) {
  let dir = cwd;
  for (const m of before.matchAll(CD)) {
    const t = m[1] ?? m[2] ?? m[3];
    if (t && t !== '-') dir = isAbsolute(t) ? t : resolve(dir, t);
  }
  return dir;
}

// The directory a git command targets: its -C argument against the cwd (after any earlier cd), else that cwd.
// null when the command is not a mutator.
export function gitMutation(command, cwd) {
  const text = String(command || '');
  const m = [...text.matchAll(GIT_MUTATORS)].find((x) => x[2] !== 'apply' || !readOnlyApply(text.slice(x.index + x[0].length)));
  if (!m) return null;
  let dir = afterCds(text.slice(0, m.index), cwd);
  const c = /-C\s+(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(m[1] || '');
  if (c) { const t = c[1] ?? c[2] ?? c[3]; dir = isAbsolute(t) ? t : resolve(dir, t); }
  return { verb: m[2].split(/\s+/)[0], dir };
}

export const inWorktreesDir = (abs) => abs.split(sep).join('/').includes('/.claude/worktrees/');

// true when the call certainly needs no check: another tool, a shell command with no git mutator, an edit outside a
// main checkout. Never loads anything beyond this file.
export function quickPass(p) {
  const cwd = p.cwd || process.cwd();
  const ti = p.tool_input || {};
  if (EDIT_TOOLS.includes(p.tool_name)) {
    const f = ti.file_path || ti.notebook_path;
    if (!f) return true;
    const abs = isAbsolute(f) ? f : resolve(cwd, f);
    const repo = repoOf(dirname(abs));
    return !repo || !repo.main || inWorktreesDir(abs);
  }
  if (SHELL_TOOLS.includes(p.tool_name)) {
    if (!/\bgit\b/.test(String(ti.command || ''))) return true;
    const g = gitMutation(ti.command, cwd);
    if (!g) return true;
    const repo = repoOf(g.dir);
    return !repo || !repo.main;
  }
  return true;
}
