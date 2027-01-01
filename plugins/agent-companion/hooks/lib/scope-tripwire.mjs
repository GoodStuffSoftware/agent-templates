// New-file tripwire (token bleed guard, phase 2, part D). A helper that Writes a path that does
// not exist yet, when the brief (the first user message of its transcript) does not name that
// file, has built something beyond the ask. The guard counts those files per helper:
//
//   lookup-kind helper (lookup, research, survey, explore, verify): denied at the first one
//   writer-kind helper: a one-time note at the third, denied at the fourth and every one after
//
// opts.mode 'warn' (option scope_tripwire_mode) lets the write through wherever the above denies and
// adds a note instead.
//
// Kinds come from the brief's TYPE (else ROLE) through lib/scope-rule.mjs, the same selection
// the scope clause uses. A brief with no TYPE or ROLE, a review, an operate task: never counted.
// The lead's own session is never counted (the hook runs for a payload with agent_id only).
//
// Never counted: a file the brief names (full path, path from the working directory, file name,
// or a directory the brief names with a trailing slash), a <task>-detail.* or *handoff* file (the
// reporting contract and the context-ceiling note ask for those), anything under the helper's
// scratchpad directory, and temporary files (isTempFile). Fails open at every step: nothing
// readable means nothing counted.

import { existsSync, readdirSync, statSync, rmSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, relative, basename, dirname, join, posix } from 'node:path';
import { tmpdir } from 'node:os';
import { stateDir, claudeDir, readJson, writeJsonAtomic } from './context.mjs';
import { firstUserText, briefBody } from './brief-match.mjs';
import { briefDeclarations, declarationValue, BRIEF_ROLES } from './brief-directives.mjs';
import { scopeKind } from './scope-rule.mjs';
import { resolveAgentTranscript } from './runaway.mjs';

export const LOOKUP_DENY_REASON = 'Your brief asks for no new files: report the proposal instead.';
export const WRITER_DENY_REASON = 'Check in with the lead before building more beyond the brief.';
export const WRITER_NOTE = 'Scope check: this is the third new file the brief does not name. Build only what the brief asks; one more beyond it will be refused, so check in with the lead first.';
export const LOOKUP_WARN_NOTE = 'Scope check: your brief asks for no new files. This write goes ahead; report it to the lead with your result.';
export const WRITER_WARN_NOTE = 'Scope check: this new file is beyond what your brief names. This write goes ahead; build only what the brief asks and report the extra file to the lead.';
export const WRITER_WARN_THIRD_NOTE = 'Scope check: this is the third new file the brief does not name. Build only what the brief asks and report extra files to the lead.';
export const DEFAULTS = Object.freeze({ lookupDeny: 1, writerNote: 3, writerDeny: 4, mode: 'deny' });
const STATE_TTL_MS = 7 * 86400000;

const norm = (s) => String(s || '').replace(/\\/g, '/');
const safe = (s) => String(s || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');

function dirFor() {
  const d = join(stateDir(), 'scope-tripwire');
  try { mkdirSync(d, { recursive: true }); } catch { /* fail open */ }
  return d;
}

function prune(dir, now) {
  try {
    for (const n of readdirSync(dir)) {
      const f = join(dir, n);
      try { if (now - statSync(f).mtimeMs > STATE_TTL_MS) rmSync(f, { force: true }); } catch { /* best effort */ }
    }
  } catch { /* best effort */ }
}

// 'writer' | 'lookup' | null for a brief's text.
export function briefScopeKind(text) {
  try {
    const decls = briefDeclarations(String(text || ''));
    const tm = declarationValue(decls, 'TYPE', /([a-z][a-z0-9-]*)\b/.source);
    const rm = declarationValue(decls, 'ROLE', `(${BRIEF_ROLES.join('|')})\\b`);
    return scopeKind(tm ? tm[1].toLowerCase() : null, rm ? rm[1].toLowerCase() : null);
  } catch { return null; }
}

// Brief paths written as a pattern: `*` inside one segment, `**` across segments (only as a whole segment), and a
// <placeholder> (angle brackets round a word, no slash) for any one segment or file-name stem.
// A token is a PATH pattern only when it has a path separator or ends in a file extension: bold words (**Note**),
// emphasis, "2*3" and a bare `*` or `**` name nothing. Markdown emphasis is stripped before tokenizing.
// Matching is anchored: a relative pattern is tested against the path relative to the working directory or to the
// repo root (never as a suffix of an absolute path, never outside both); an absolute pattern against the absolute path.
// A pattern with no separator names a file at the top level of the working directory, or at any depth below it when its
// stem carries a literal letter or digit ("knowledge-replay*.test.mjs"); "*.mjs" alone covers only the top level.
const stripEmphasis = (t) => t
  .replace(/(^|[\s(])\*\*(?=[a-z0-9])([^*\n]*?[a-z0-9.:,)])\*\*(?![/*\w])/g, '$1$2')
  .replace(/(^|[\s(])__(?=[a-z0-9])([^_\n]*?[a-z0-9.:,)])__(?![/_\w])/g, '$1$2')
  .replace(/(^|[\s(])\*(?=[a-z])([^*\n/]*?[a-z0-9])\*(?![/*\w.])/g, '$1$2');

function patternRegex(tok) {
  let re = '';
  for (let i = 0; i < tok.length;) {
    const wholeSeg = (i === 0 || tok[i - 1] === '/');
    if (tok.startsWith('**/', i) && wholeSeg) { re += '(?:.*/)?'; i += 3; }
    else if (tok.startsWith('**', i) && wholeSeg && i + 2 === tok.length) { re += '.*'; i += 2; }
    else if (tok[i] === '*') { while (tok[i + 1] === '*') i += 1; re += '[^/]*'; i += 1; }
    else if (tok[i] === '<') {
      const j = tok.indexOf('>', i);
      if (j > i + 1 && !tok.slice(i, j).includes('/')) { re += '[^/]+'; i = j + 1; }
      else { re += '<'; i += 1; }
    } else { re += tok[i].replace(/[.+?^${}()|[\]\\]/g, '\\$&'); i += 1; }
  }
  return new RegExp(`^${re}$`);
}

function patternNames(text, abs, rels) {
  const toks = stripEmphasis(text).match(/(?:<[^<>/\n]+>|[^\s`'"(),;<>])+/g) || [];
  for (let tok of toks) {
    if (!/[*]|<[^<>/]+>/.test(tok)) continue;
    tok = tok.replace(/^\.\//, '').replace(/[.:]+$/, '');
    const bare = tok.replace(/<[^<>/]+>/g, '');
    if (!/[a-z0-9]/.test(bare)) continue;
    const hasSep = tok.includes('/');
    if (!hasSep && !/\.[a-z0-9]+$/.test(tok)) continue; // "**note**", "2*3": prose, not a path
    let rx;
    try { rx = patternRegex(tok); } catch { continue; }
    if (/^(?:\/|[a-z]:\/)/.test(tok)) { if (rx.test(abs)) return true; continue; }
    for (const rel of rels) {
      if (!rel) continue;
      if (rx.test(rel)) return true;
      if (!hasSep && rel.includes('/')) {
        // any depth below the directory only for a stem with a literal letter or digit
        const stem = tok.replace(/\.[a-z0-9]+$/, '').replace(/<[^<>/]+>/g, '');
        if (/[a-z0-9]/.test(stem) && rx.test(rel.slice(rel.lastIndexOf('/') + 1))) return true;
      }
    }
  }
  return false;
}

function repoRootOf(cwd) {
  try {
    for (let d = resolve(cwd); ; d = dirname(d)) {
      if (existsSync(join(d, '.git'))) return d;
      if (dirname(d) === d) return '';
    }
  } catch { return ''; }
}

// The real spelling of a path that may not exist yet: its nearest existing folder, resolved.
function realPathOf(p) {
  const rest = [];
  for (let d = resolve(String(p || '')); ; d = dirname(d)) {
    try { return join(realpathSync.native(d), ...rest); } catch { /* not on disk: try the folder above */ }
    if (dirname(d) === d) return '';
    rest.unshift(basename(d));
  }
}

// A temporary file: under the session scratchpad, the session's tasks folder (beside the scratchpad,
// or <claude dir>/tasks/<session id>), or an OS temp directory (os.tmpdir(), TEMP, TMP). Both
// separators are read as one and Windows paths ignore case. A working tree that itself sits in a
// temp directory is the helper's project, so its files are not temporary.
export function isTempFile(filePath, {
  cwd = '', scratchDir = '', sessionId = '', env = process.env, tmp = tmpdir(), claude = claudeDir(), platform = process.platform,
} = {}) {
  const clean = (p) => {
    const s = posix.normalize(String(p || '').replace(/\\/g, '/')).replace(/\/+$/, '');
    return platform === 'win32' ? s.toLowerCase() : s;
  };
  // Absolute, and never a bare "/" or drive: that would exempt everything.
  const usable = (p) => /^(?:[a-z]:)?\/[^/]/i.test(p);
  const under = (p, roots) => roots.some((r) => p.startsWith(`${r}/`));
  const forms = (list) => list.filter(Boolean).flatMap((p) => {
    let real = '';
    try { real = realpathSync.native(p); } catch { /* not on disk: the spelling given is enough */ }
    return [p, real].filter(Boolean).map(clean).filter(usable);
  });

  const file = clean(filePath);
  const session = [];
  if (scratchDir) session.push(scratchDir, posix.join(posix.dirname(clean(scratchDir)), 'tasks'));
  if (sessionId && /^[A-Za-z0-9._-]+$/.test(sessionId) && !/^\.+$/.test(sessionId)) session.push(join(claude, 'tasks', sessionId));
  if (under(file, forms(session))) return true;

  const temps = forms([tmp, env.TEMP, env.TMP]);
  if (!under(file, temps)) return false;
  if (cwd && under(clean(cwd), temps)) {
    const root = repoRootOf(cwd);
    const project = forms([root && under(clean(root), temps) ? root : cwd]);
    // The folder and the file may spell one place two ways (a linked temp root, a Windows short name).
    if ([file, clean(realPathOf(filePath))].some((f) => under(f, project))) return false;
  }
  return true;
}

// Is the file one the brief names, or one the contract always allows?
export function isNamedOrExempt(filePath, cwd, brief, scratchDir = '') {
  const abs = norm(isAbsolute(filePath) ? filePath : resolve(cwd || process.cwd(), filePath));
  const base = basename(abs);
  if (/-detail\.[A-Za-z0-9]+$/i.test(base) || /handoff/i.test(base)) return true;
  if (scratchDir) {
    const sd = norm(resolve(scratchDir)).replace(/\/+$/, '');
    if (abs.toLowerCase().startsWith(`${sd.toLowerCase()}/`)) return true;
  }
  const text = norm(briefBody(brief) || brief).toLowerCase();
  const rel = cwd ? norm(relative(cwd, abs)) : '';
  const cands = [abs.toLowerCase()];
  if (rel && !rel.startsWith('..')) cands.push(rel.toLowerCase());
  if (base.length >= 3) cands.push(base.toLowerCase());
  if (cands.some((c) => text.includes(c))) return true;
  const rels = [];
  if (rel && !rel.startsWith('..')) rels.push(rel.toLowerCase());
  const root = cwd ? repoRootOf(cwd) : '';
  if (root) { const rr = norm(relative(root, abs)).toLowerCase(); if (rr && !rr.startsWith('..') && !rels.includes(rr)) rels.push(rr); }
  if (patternNames(text, abs.toLowerCase(), rels)) return true;
  // A directory the brief names ("write the output under docs/out/").
  if (rel && !rel.startsWith('..')) {
    let d = norm(dirname(rel));
    while (d && d !== '.' && d !== '/') {
      // At a path boundary: "scripts/" inside "x/scripts/prune.mjs" or "myscripts/" is not it.
      const needle = `${d.toLowerCase()}/`;
      for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
        if (i === 0 || !/[a-z0-9._/-]/.test(text[i - 1])) {
          // A brief that names a FILE in that directory names the file, not the directory.
          if (!/^(?:<[^<>/\n]+>|[^\s`'")\],;<>])+\.[a-z0-9]+/.test(text.slice(i + needle.length))) return true;
        }
      }
      const up = norm(dirname(d));
      if (up === d) break;
      d = up;
    }
  }
  return false;
}

// What the hook does for one PreToolUse Write payload: { action: 'pass' | 'note' | 'deny', ... }.
export function checkNewFile(p, { opts = DEFAULTS, now = Date.now() } = {}) {
  const pass = { action: 'pass' };
  try {
    const filePath = p && p.tool_input && p.tool_input.file_path;
    if (!p || !p.agent_id || typeof filePath !== 'string' || !filePath) return pass;
    const cwd = p.cwd || process.cwd();
    const abs = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
    if (existsSync(abs)) return pass; // an overwrite, not a new file
    const brief = firstUserText(resolveAgentTranscript(p));
    if (!brief) return pass;
    const kind = briefScopeKind(brief);
    if (!kind) return pass;
    if (isTempFile(abs, { cwd, scratchDir: p.scratchpad_dir || '', sessionId: String(p.session_id || '') })) return pass;
    if (isNamedOrExempt(abs, cwd, brief, p.scratchpad_dir || '')) return pass;

    const dir = dirFor();
    const f = join(dir, `${safe(p.agent_id)}.json`);
    const st = readJson(f, null);
    const paths = Array.isArray(st && st.paths) ? st.paths : [];
    const key = norm(abs).toLowerCase();
    if (!paths.includes(key)) paths.push(key);
    const n = paths.length;
    const noted = !!(st && st.noted);
    let action = 'pass';
    if (kind === 'lookup') {
      if (n >= opts.lookupDeny) action = 'deny';
    } else if (n >= opts.writerDeny) action = 'deny';
    else if (n >= opts.writerNote && !noted) action = 'note';
    writeJsonAtomic(f, { paths, noted: noted || action === 'note', kind, at: new Date(now).toISOString() });
    prune(dir, now);
    const row = { kind, count: n, file: key, agent_id: String(p.agent_id), agent_type: p.agent_type || null };
    const warn = String(opts.mode || '').trim().toLowerCase() === 'warn';
    if (action === 'deny') {
      if (warn) return { action: 'note', note: kind === 'lookup' ? LOOKUP_WARN_NOTE : WRITER_WARN_NOTE, row: { ...row, mode: 'warn' } };
      return { action, reason: kind === 'lookup' ? LOOKUP_DENY_REASON : WRITER_DENY_REASON, row };
    }
    if (action === 'note') return { action, note: warn ? WRITER_WARN_THIRD_NOTE : WRITER_NOTE, row };
    return { ...pass, row };
  } catch { return pass; }
}
