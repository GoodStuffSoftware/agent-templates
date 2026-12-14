// Which checkout a `--path` (search) or a file argument (outline) belongs to, and what filter it leaves.
//
// `--path` is a filter inside the checkout the command runs in. A folder or file of ANOTHER checkout (a sibling or nested worktree, another
// repository) used to find nothing and say "no matches". resolvePathTarget() tells the commands apart:
//
//   { kind: 'same' }                         leave the argument exactly as written (the old behaviour)
//   { kind: 'same', path }                   inside this checkout, but written in a way the prefix filter cannot read (`.`, `..`, `~/x`, `/c/x`):
//                                            use `path` (checkout-relative, '' = the whole checkout) instead
//   { kind: 'other', root, path }            run as if `--cwd <root>` had been given, filtered to `path` (view-relative; '' = the whole checkout)
//   { kind: 'error', error }                 the argument names something that cannot be searched: say what is wrong
//
// Only a path WRITTEN as a folder or file (absolute, `~`, `.`, `..`, `./x`) can be an error. A plain name or pattern (`src/lib`, `auth`) that
// resolves inside the current checkout, outside any checkout, or does not exist, stays a prefix filter as before. Used by `search` and `outline`; `grep` needs no
// change: an operand outside the view already sends the real grep.

import { existsSync, statSync, realpathSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { checkoutRootOf } from './new-views.mjs';
import { normPath } from './repos.mjs';

const IS_WIN = process.platform === 'win32';
const SAME = { kind: 'same' };

/** True when the text is written as a folder or file: absolute (`/x`, `C:\x`), `~`, `.`, `..`, `./x`, `../x`, `.\x`. */
export function writtenAsPath(text) {
  return /^([A-Za-z]:)?[\\/]/.test(text) || /^~([\\/]|$)/.test(text) || /^\.{1,2}([\\/]|$)/.test(text);
}

/** The absolute path a spelling names: `~` expanded, `/c/x` read as `C:/x` on Windows when that exists, the rest resolved against cwd. */
function absoluteOf(text, cwd) {
  let t = text;
  if (/^~([\\/]|$)/.test(t)) t = homedir() + t.slice(1);
  if (IS_WIN) {
    const m = /^\/([A-Za-z])(?:\/(.*))?$/.exec(t.replace(/\\/g, '/'));
    if (m) { const drive = `${m[1]}:/${m[2] || ''}`; if (existsSync(drive)) return resolve(drive); }
  }
  return resolve(String(cwd), t);
}

function sameFolder(a, b) {
  if (normPath(a) === normPath(b)) return true;
  try { return normPath(realpathSync.native(a)) === normPath(realpathSync.native(b)); } catch { return false; }
}

/** A `.` or `..` segment after any leading `./`: the part the prefix filter cannot read when it is not at the start. */
const hasDotSegment = (t) => /(^|\/)\.\.?(\/|$)/.test(t.replace(/\\/g, '/').replace(/^(\.\/)+/, ''));
/** `./x` and a plain `x` are read from the checkout's top, so a dot segment in them is resolved from there, not from the working folder. */
const fromTop = (t) => { const u = t.replace(/\\/g, '/').replace(/^(\.\/)+/, ''); return !/^(~|\.\.(\/|$)|[A-Za-z]:|\/)/.test(u) && !/^\.$/.test(u) && hasDotSegment(u); };

const isUp = (rel) => rel === '..' || rel.startsWith('../') || isAbsolute(rel);

/**
 * The filter (relative to the checkout's top, '' = all of it) for a spelling that lies inside the current checkout but that the plain
 * prefix filter cannot read: `.`, `./`, `..`, `../x`, `~/x`, the top folder itself, `/c/x/...` on Windows. null = leave the argument as
 * written: a plain name or prefix, `./x` (read from the checkout's top, as always) and an absolute path below the top, which already match.
 */
function insidePath(text, abs, own) {
  const t = text.replace(/\\/g, '/');
  const dots = hasDotSegment(t);
  if (!dots && !writtenAsPath(text)) return null;
  if (!dots && /^\.\/./.test(t)) return null;
  if (!dots && /^([A-Za-z]:)?\//.test(t)) {
    const root = own.replace(/\\/g, '/').replace(/\/+$/, '');
    if (t.toLowerCase().startsWith(root.toLowerCase() + '/')) return null;
  }
  let rel = relative(own, abs);
  if (isUp(rel)) { try { rel = relative(realpathSync.native(own), realpathSync.native(abs)); } catch { /* keep */ } }
  if (isUp(rel)) return null;
  rel = rel.replace(/\\/g, '/');
  if (!rel) return '';
  let isDir = false;
  try { isDir = statSync(abs).isDirectory(); } catch { /* a file or not there: a prefix */ }
  return isDir ? `${rel}/` : rel;
}

/**
 * @param {string} raw   the `--path` value or the outline file argument
 * @param {string} cwd   where the command runs from
 * @param {string} what  how the argument is named in a message ('--path' for search, 'file' for outline)
 * @returns {{kind:'same'}|{kind:'other',root:string,path:string}|{kind:'error',error:string}}
 */
export function resolvePathTarget(raw, cwd, what = '--path') {
  const text = String(raw ?? '').trim();
  if (!text) return SAME;
  const own = checkoutRootOf(cwd);
  const abs = absoluteOf(text, own && fromTop(text) ? own : cwd);
  const there = checkoutRootOf(abs); // walks up from abs, so it also answers for a path that is not there (yet)
  if (own && there && sameFolder(own, there)) { // inside the current checkout, a missing path included: a prefix
    const p = insidePath(text, abs, own);
    return p == null ? SAME : { kind: 'same', path: p };
  }
  const exists = existsSync(abs);
  if (!exists) return writtenAsPath(text) ? { kind: 'error', error: `${what} ${text}: no such file or folder` } : SAME;
  if (!there) return writtenAsPath(text) ? { kind: 'error', error: `${what} ${text}: not inside a git checkout, so nothing is indexed there` } : SAME; // a plain name outside any checkout stays a filter
  let isDir = false;
  try { isDir = statSync(abs).isDirectory(); } catch { /* a file */ }
  const rel = relative(there, abs).replace(/\\/g, '/');
  return { kind: 'other', root: there, path: rel ? (isDir ? `${rel}/` : rel) : '' };
}

/** The line the header gains when a command ran in another checkout than its working directory. */
export const otherCheckoutNote = (root, what = '--path') => ` (${what} is in another checkout: searched ${root.replace(/\\/g, '/')})`;
