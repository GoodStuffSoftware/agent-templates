// Code index grep-compat (ADR 0011): answer a grep / rg command line from the index, byte for byte, or say "not handled".
//
// The rewrite target of the Bash hook: `grep -rn getUserName src` becomes an index lookup that prints exactly what grep would
// print for the files that can contain the pattern, verified line by line with the real regex semantics. Anything that is not
// provably identical returns { handled: false, reason } and the caller runs the original command. A wrong answer is worse
// than no answer, so every doubt is a "not handled".
//
// Contract other legs import:
//   tokenizeCommand(text)                 -> argv[] or null (anything beyond one simple command: pipes, redirects, globs, $, ...)
//   parseGrepCommand(text)                -> { ok, reason?, tool: 'grep'|'rg', patterns, operands, ...flags }
//   parseGrepToolInput(input)             -> the same shape for a Grep-tool input ({ pattern, path, -i, -n, output_mode })
//   compileGrepPattern(parsed)            -> { regex, plan, usesBoundary, usesLineEnd } or { error }
//   answerGrep(parsed, opts)              -> { handled: true, output: Buffer|null, exitCode, matches, files, scanned }
//                                            or { handled: false, reason }
//   runGrepCommand(text, opts)            -> parseGrepCommand + answerGrep
//   dbIndex(db, viewId, { extra })        -> index access object over code.db (candidates(plan), has(path))
//
// opts of answerGrep:
//   root     absolute view root (required)         cwd    absolute working directory of the command (default root)
//   index    { candidates(plan) -> paths, has(path) -> bool }  paths are root-relative with "/" (dbIndex builds one)
//   extra    root-relative paths scanned whatever the index says (dirty and not-yet-indexed files)
//   scope    'index' (default) | 'exact'. grep -r and rg over a directory read the indexed files only: ignored, vendored,
//            oversize and binary files are outside the index, exactly as the plan's rewrite accepts. 'exact' refuses any
//            directory operand, so only explicit indexed files are answered.
//   env, platform  for tests (RIPGREP_CONFIG_PATH; the path separator rg prints)
//
// Flags handled
//   grep: -r --recursive, -n, -i (-y), -w, -F, -E, -G, -H, -h, -l, -c, -s, -e PATTERN (one), --, --color=never|auto|no|none,
//         and the long forms of these; egrep and fgrep. Patterns are ASCII literals/identifiers with optional \b ^ $ at the
//         edges and (with -E) a top-level alternation of plain identifiers: whatever tokens.regexRequiredTokens accepts.
//   rg:   -n, -N, -i, -s, -S, -w, -F, -l, -c, -H, -I, -e PATTERN (one), --no-heading, --color never|auto, --sort path,
//         --no-messages, --, and the long forms.
//   Not handled: context (-A -B -C), -v -o -m -x -L -q -z -P -a, --include/--exclude/-g/-t, -u/--hidden, git grep, findstr,
//         several patterns, pipelines and redirects, directory operands without -r, missing or unindexed file operands.
//
// Order. grep -r prints in directory order: path-sorted here (case-insensitive on win32 as NTFS lists), exact for a tree whose
// names sort the same either way. rg orders multi-file output nondeterministically (threads); here it is path-sorted. On win32
// rg prints "\" between the directory it walked and the rest; so does this.

import { lstatSync, readFileSync, existsSync } from 'node:fs';
import { resolve, relative, isAbsolute, join } from 'node:path';
import { regexRequiredTokens } from './tokens.mjs';

const MAX_SCAN_FILES = 500;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

const no = (reason) => ({ ok: false, reason });
const notHandled = (reason) => ({ handled: false, reason });

// ---------- command line ----------

/**
 * Split one simple shell command into words, or null when it holds anything a shell would interpret that this parser does
 * not reproduce: unquoted | & ; < > ( ) $ ` \ * ? [ ] { } ~ # ! or a line break; $ ` or \ (other than \" and \\) inside
 * double quotes.
 */
export function tokenizeCommand(text) {
  const s = String(text ?? '');
  if (/[\r\n\0]/.test(s)) return null;
  const argv = [];
  let cur = '';
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return null;
      cur += s.slice(i + 1, j); has = true; i = j;
    } else if (c === '"') {
      has = true;
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\') {
          if (s[j + 1] === '"' || s[j + 1] === '\\') { cur += s[j + 1]; j++; continue; }
          if (s[j + 1] === '$' || s[j + 1] === '`' || s[j + 1] === undefined) return null;
          cur += '\\'; continue; // a backslash before anything else stays literal in double quotes
        }
        if (s[j] === '$' || s[j] === '`') return null;
        cur += s[j];
      }
      if (j >= s.length) return null;
      i = j;
    } else if (c === ' ' || c === '\t') {
      if (has) { argv.push(cur); cur = ''; has = false; }
    } else if ('|&;<>()$`\\*?[]{}~#!'.includes(c)) {
      return null;
    } else { cur += c; has = true; }
  }
  if (has) argv.push(cur);
  return argv;
}

const GREP_LONG = {
  recursive: 'recursive', 'line-number': 'lineNumber', 'ignore-case': 'ignoreCase', 'no-ignore-case': 'caseSensitive',
  'word-regexp': 'word', 'fixed-strings': 'fixed', 'extended-regexp': 'extended', 'basic-regexp': 'basic',
  'with-filename': 'withFilename', 'no-filename': 'noFilename', 'files-with-matches': 'listFiles', count: 'count',
  'no-messages': 'noop',
};
const RG_LONG = {
  'line-number': 'lineNumber', 'no-line-number': 'noLineNumber', 'ignore-case': 'ignoreCase', 'case-sensitive': 'caseSensitive',
  'smart-case': 'smartCase', 'word-regexp': 'word', 'fixed-strings': 'fixed', 'files-with-matches': 'listFiles', count: 'count',
  'with-filename': 'withFilename', 'no-filename': 'noFilename', 'no-heading': 'noop', 'no-messages': 'noop',
};

function blankParsed(tool, source) {
  return {
    ok: true, tool, source, patterns: [], operands: [], recursive: false, lineNumber: false, ignoreCase: false, caseSensitive: false,
    smartCase: false, word: false, fixed: false, extended: false, withFilename: false, noFilename: false, listFiles: false, count: false,
  };
}

/** Parse a grep / egrep / fgrep / rg command line (one simple command). { ok: false, reason } when it is not supported. */
export function parseGrepCommand(text) {
  const argv = tokenizeCommand(text);
  if (!argv || !argv.length) return no('not a simple command');
  const prog = argv[0];
  const tool = prog === 'rg' ? 'rg' : (prog === 'grep' || prog === 'egrep' || prog === 'fgrep') ? 'grep' : null;
  if (!tool) return no('not grep or rg');
  const p = blankParsed(tool, 'command');
  if (prog === 'egrep') p.extended = true;
  if (prog === 'fgrep') p.fixed = true;
  const words = [];
  let endOpts = false;
  const setOpt = (key) => { if (key === 'noop') return true; p[key] = true; return true; };
  const colorOk = (v) => ['never', 'auto', 'no', 'none'].includes(v);
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (endOpts || a === '-' || !a.startsWith('-')) { words.push(a); continue; }
    if (a === '--') { endOpts = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
      const val = eq < 0 ? null : a.slice(eq + 1);
      const table = tool === 'rg' ? RG_LONG : GREP_LONG;
      if (name in table && val === null) { setOpt(table[name]); continue; }
      if (name === 'regexp') {
        let v = val;
        if (v === null) { v = argv[++i]; if (v === undefined) return no('missing pattern'); }
        p.patterns.push(v); continue;
      }
      if (name === 'color' || name === 'colour') {
        let v = val;
        if (v === null) v = tool === 'rg' ? argv[++i] : 'auto';
        if (!colorOk(v)) return no('color');
        continue;
      }
      if (tool === 'rg' && name === 'sort') {
        let v = val;
        if (v === null) v = argv[++i];
        if (v !== 'path') return no('sort');
        continue;
      }
      return no(`flag --${name}`);
    }
    // short cluster
    const shortMap = tool === 'rg'
      ? { n: 'lineNumber', N: 'noLineNumber', i: 'ignoreCase', s: 'caseSensitive', S: 'smartCase', w: 'word', F: 'fixed', l: 'listFiles', c: 'count', H: 'withFilename', I: 'noFilename' }
      : { r: 'recursive', n: 'lineNumber', i: 'ignoreCase', y: 'ignoreCase', w: 'word', F: 'fixed', E: 'extended', G: 'basic', H: 'withFilename', h: 'noFilename', l: 'listFiles', c: 'count', s: 'noop' };
    for (let k = 1; k < a.length; k++) {
      const f = a[k];
      if (f === 'e') {
        let v = a.slice(k + 1);
        if (!v) { v = argv[++i]; if (v === undefined) return no('missing pattern'); }
        p.patterns.push(v);
        break;
      }
      if (!(f in shortMap)) return no(`flag -${f}`);
      setOpt(shortMap[f]);
    }
  }
  if (!p.patterns.length) {
    if (!words.length) return no('no pattern');
    p.patterns.push(words.shift());
  }
  p.operands = words;
  if (p.patterns.length !== 1) return no('several patterns');
  if (p.listFiles && p.count) return no('-l with -c');
  if (p.withFilename && p.noFilename) return no('-H with -h');
  if (p.ignoreCase && (p.caseSensitive || p.smartCase)) return no('conflicting case flags');
  if (p.caseSensitive && p.smartCase) return no('conflicting case flags');
  if (p.lineNumber && p.noLineNumber) return no('-n with -N');
  return p;
}

/** Parse a Grep-tool input as ripgrep semantics. Unsupported inputs (glob, type, context, multiline, paging) are not ok. */
export function parseGrepToolInput(input) {
  const i = input || {};
  if (typeof i.pattern !== 'string' || !i.pattern) return no('no pattern');
  for (const k of ['glob', 'type', '-A', '-B', '-C', 'context', 'multiline', 'head_limit', 'offset']) {
    if (i[k] !== undefined && i[k] !== null && i[k] !== false && i[k] !== 0) return no(`input ${k}`);
  }
  const mode = i.output_mode || 'files_with_matches';
  if (!['files_with_matches', 'content', 'count'].includes(mode)) return no('output_mode');
  const p = blankParsed('rg', 'tool');
  p.patterns = [i.pattern];
  p.operands = i.path ? [String(i.path)] : [];
  p.ignoreCase = !!i['-i'];
  p.lineNumber = mode === 'content' && i['-n'] !== false;
  p.listFiles = mode === 'files_with_matches';
  p.count = mode === 'count';
  p.outputMode = mode;
  return p;
}

// ---------- pattern ----------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
const isWordChar = (c) => /[A-Za-z0-9_]/.test(c);

function branchToJs(b) {
  let p = b;
  let pre = '';
  let post = '';
  if (p.startsWith('\\b')) { pre = '\\b'; p = p.slice(2); } else if (p.startsWith('^')) { pre = '^'; p = p.slice(1); }
  if (p.endsWith('\\b') && !p.endsWith('\\\\b')) { post = '\\b'; p = p.slice(0, -2); } else if (p.endsWith('$') && !p.endsWith('\\$')) { post = '$'; p = p.slice(0, -1); }
  let lit = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\') {
      const n = p[i + 1];
      if (n === undefined || !'.*[$^\\'.includes(n)) return null;
      lit += n; i++;
    } else if ('.*+?()[]{}^$|'.includes(c)) return null;
    else lit += c;
  }
  if (!lit) return null;
  return { src: pre + escapeRe(lit) + post, lit, boundary: !!pre.startsWith('\\b') || post === '\\b', lineEnd: pre === '^' || post === '$' };
}

/** The JS RegExp equal to the pattern for the supported subset, plus the index plan. { error } when it is not provably equal. */
export function compileGrepPattern(parsed) {
  const pattern = parsed.patterns[0];
  if (typeof pattern !== 'string' || !/^[\x20-\x7e]+$/.test(pattern)) return { error: 'pattern is not plain ASCII' };
  const tool = parsed.tool;
  const fixed = !!parsed.fixed;
  const extended = tool === 'rg' || !!parsed.extended;
  if (!fixed && tool === 'grep' && !extended && pattern.includes('|')) return { error: 'basic regex alternation' };
  const plan = regexRequiredTokens(pattern, { fixed, word: !!parsed.word });
  if (!plan || !plan.tokens || !plan.tokens.length) return { error: 'pattern does not decompose into identifier tokens' };
  let branches;
  let usesBoundary = !!parsed.word;
  let usesLineEnd = false;
  if (fixed) {
    branches = [{ src: escapeRe(pattern), lit: pattern }];
  } else {
    branches = [];
    for (const b of pattern.split('|')) {
      const j = branchToJs(b);
      if (!j) return { error: 'unsupported regex construct' };
      if (j.boundary) usesBoundary = true;
      if (j.lineEnd) usesLineEnd = true;
      branches.push(j);
    }
  }
  if (parsed.word) {
    for (const b of branches) if (!isWordChar(b.lit[0]) || !isWordChar(b.lit[b.lit.length - 1])) return { error: '-w with a non-word edge' };
  }
  let src = branches.map((b) => b.src).join('|');
  if (parsed.word) src = `(?<![A-Za-z0-9_])(?:${src})(?![A-Za-z0-9_])`;
  let insensitive = !!parsed.ignoreCase;
  if (parsed.smartCase && !parsed.caseSensitive) insensitive = !/[A-Z]/.test(pattern);
  let regex;
  try { regex = new RegExp(src, insensitive ? 'i' : ''); } catch { return { error: 'regex does not compile' }; }
  return { regex, plan, usesBoundary, usesLineEnd };
}

// ---------- index access over code.db ----------

/**
 * Candidate lookup over code.db for one view (plan 1.3 tables content_fts, view_file). A read-only handle is enough.
 * candidates(plan) -> root-relative paths whose token bag holds the plan's tokens (all, or any for mode 'any');
 * has(path) -> true when the path is a file of the view's index.
 */
export function dbIndex(db, viewId) {
  const q = (t) => `"${String(t).replace(/"/g, '""')}"`;
  const hasStmt = db.prepare('SELECT 1 AS x FROM view_file WHERE view_id = ? AND path = ?');
  const candStmt = db.prepare(
    'SELECT vf.path AS path FROM content_fts JOIN view_file vf ON vf.content_id = content_fts.rowid WHERE content_fts MATCH ? AND vf.view_id = ?');
  return {
    candidates(plan) {
      const match = plan.tokens.map(q).join(plan.mode === 'any' ? ' OR ' : ' AND ');
      return candStmt.all(match, viewId).map((r) => r.path);
    },
    has(path) { return !!hasStmt.get(viewId, path); },
  };
}

// ---------- answer ----------

const slashRel = (a, b) => relative(a, b).split('\\').join('/');
const inside = (rel) => rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
const asciiPath = (s) => /^[\x20-\x7e]*$/.test(s);

function pathCompare(win) {
  const key = (s) => (win ? s.toUpperCase() : s);
  return (a, b) => {
    const x = key(a).split('/');
    const y = key(b).split('/');
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      if (x[i] < y[i]) return -1;
      if (x[i] > y[i]) return 1;
    }
    return x.length - y.length;
  };
}

const utf8Valid = (buf) => { try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return true; } catch { return false; } };

/**
 * Answer a parsed grep/rg command from the index. Returns { handled: false, reason } unless the answer is provably what the
 * real command prints; otherwise { handled: true, output (Buffer, null for a Grep-tool input), exitCode (0 match, 1 none),
 * matches: [{ path, line, text }] (path = display path), files: [display path of matching files], scanned }.
 */
export function answerGrep(parsed, opts = {}) {
  if (!parsed || !parsed.ok) return notHandled(parsed?.reason || 'not parsed');
  const { root, index, extra = [], scope = 'index', env = process.env, platform = process.platform } = opts;
  if (!root || !index) return notHandled('no index');
  const cwd = opts.cwd || root;
  const tool = parsed.tool;
  const win = platform === 'win32';
  if (tool === 'rg' && env && env.RIPGREP_CONFIG_PATH) return notHandled('RIPGREP_CONFIG_PATH is set');

  const comp = compileGrepPattern(parsed);
  if (comp.error) return notHandled(comp.error);
  const { regex, plan, usesBoundary, usesLineEnd } = comp;

  // operands
  const operands = parsed.operands.length ? parsed.operands : [];
  if (tool === 'grep' && !operands.length && !parsed.recursive) return notHandled('grep reads stdin');
  const scopes = []; // { text, isDir, rel (root-relative, '' = root), none: no operand given }
  if (!operands.length) {
    const rel = slashRel(root, cwd);
    if (!inside(rel)) return notHandled('cwd outside the view');
    scopes.push({ text: '', isDir: true, rel: rel === '' ? '' : rel, none: true });
  }
  for (const op of operands) {
    if (/\\/.test(op) || /\/\/|(^|\/)\.\.(\/|$)/.test(op) || !asciiPath(op)) return notHandled('operand form');
    const abs = resolve(cwd, op);
    const rel = slashRel(root, abs);
    if (!inside(rel)) return notHandled('operand outside the view');
    let st;
    try { st = lstatSync(abs); } catch { return notHandled('operand missing'); }
    if (st.isSymbolicLink()) return notHandled('symlink operand');
    if (st.isDirectory()) {
      if (tool === 'grep' && !parsed.recursive) return notHandled('directory without -r');
      scopes.push({ text: op, isDir: true, rel });
    } else if (st.isFile()) {
      if (!index.has(rel) && !extra.includes(rel)) return notHandled('file operand not indexed');
      scopes.push({ text: op, isDir: false, rel });
    } else return notHandled('operand is not a file');
  }
  if (scope === 'exact' && scopes.some((s) => s.isDir)) return notHandled('directory scan outside the index');
  for (let i = 0; i < scopes.length; i++) {
    for (let j = 0; j < scopes.length; j++) {
      if (i === j) continue;
      const a = scopes[i].rel; const b = scopes[j].rel;
      if (a === b || a === '' || (b + '/').startsWith(`${a}/`)) return notHandled('overlapping operands');
    }
  }
  if (tool === 'rg') {
    for (const s of scopes) {
      if (!s.isDir) continue;
      for (const f of ['.ignore', '.rgignore']) {
        if (existsSync(join(root, f)) || existsSync(join(root, s.rel, f))) return notHandled(`${f} present`);
      }
    }
  }
  if (parsed.count && tool === 'grep' && scopes.some((s) => s.isDir)) return notHandled('grep -c over a directory lists every file');

  // candidates
  const cands = new Set([...index.candidates(plan), ...extra]);
  const under = (rel, s) => (s.isDir ? (s.rel === '' || rel.startsWith(`${s.rel}/`)) : rel === s.rel);
  const cmp = pathCompare(win);
  const sep = tool === 'rg' && win ? '\\' : '/';

  const perScope = scopes.map((s) => {
    let list = [...cands].filter((r) => under(r, s));
    if (tool === 'rg' && s.isDir) {
      // rg skips hidden files and directories found while walking (not the operand itself)
      list = list.filter((r) => !(s.rel ? r.slice(s.rel.length + 1) : r).split('/').some((seg) => seg.startsWith('.')));
    }
    list.sort(cmp);
    return list;
  });
  const total = perScope.reduce((n, l) => n + l.length, 0);
  if (total > MAX_SCAN_FILES) return notHandled('too many candidate files');

  const anyDir = scopes.some((s) => s.isDir);
  const showName = parsed.noFilename ? false : parsed.withFilename ? true : (scopes.length >= 2 || anyDir);
  const displayOf = (s, rel) => {
    if (!s.isDir) return s.text;
    const rest = s.rel === '' ? rel : rel.slice(s.rel.length + 1);
    if (s.none) return sep === '/' ? rest : rest.split('/').join(sep); // no operand: relative to the cwd, no prefix
    if (tool === 'grep') return `${s.text.replace(/\/+$/, '')}/${rest}`;
    const restSep = sep === '/' ? rest : rest.split('/').join(sep);
    return /[\\/]$/.test(s.text) ? `${s.text}${restSep}` : `${s.text}${sep}${restSep}`;
  };

  const matches = [];
  const files = [];
  const counts = []; // { display, n } per scanned file (grep -c lists zero-count files)
  let scanned = 0;
  let totalBytes = 0;
  const out = [];
  const lineNo = parsed.lineNumber && !parsed.noLineNumber;
  const handleFile = (s, rel) => {
    const abs = join(root, rel);
    if (!asciiPath(rel)) return 'non-ASCII path';
    let buf;
    try {
      const st = lstatSync(abs);
      if (!st.isFile()) return 'candidate is not a regular file';
      if (st.size > MAX_SCAN_BYTES) return 'candidate file is large';
      totalBytes += st.size;
      if (totalBytes > MAX_SCAN_BYTES * 4) return 'too many bytes to scan';
      buf = readFileSync(abs);
    } catch { return 'candidate unreadable'; }
    scanned++;
    if (buf.includes(0)) return 'NUL byte in a candidate file';
    if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) return 'UTF-16 byte order mark';
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return 'UTF-8 byte order mark';
    const text = buf.toString('latin1');
    if (usesLineEnd && text.includes('\r')) return 'CR with an end-of-line anchor';
    const lines = text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const display = displayOf(s, rel);
    if (!asciiPath(display)) return 'non-ASCII display path';
    let n = 0;
    let checkedUtf8 = false;
    for (let i = 0; i < lines.length; i++) {
      if (!regex.test(lines[i])) continue;
      if (!checkedUtf8) {
        checkedUtf8 = true;
        if (!utf8Valid(buf)) return 'invalid UTF-8 in a matching file';
        // Git for Windows grep prints text-mode lines without the CR; other builds keep it: not provable, so refuse
        if (text.includes('\r')) return 'CR in a matching file';
      }
      if (usesBoundary && /[^\x00-\x7f]/.test(lines[i])) return 'word boundary next to non-ASCII text';
      n++;
      matches.push({ path: display, line: i + 1, text: lines[i] });
      if (!parsed.listFiles && !parsed.count) out.push(`${showName ? `${display}:` : ''}${lineNo ? `${i + 1}:` : ''}${lines[i]}\n`);
    }
    counts.push({ display, n });
    if (n) files.push(display);
    return '';
  };

  for (let k = 0; k < scopes.length; k++) {
    for (const rel of perScope[k]) {
      const why = handleFile(scopes[k], rel);
      if (why) return notHandled(why);
    }
  }
  if (parsed.listFiles) for (const f of files) out.push(`${f}\n`);
  if (parsed.count) {
    if (tool === 'grep') {
      // grep -c reports every file operand, zero or not
      for (const s of scopes) {
        const display = s.text;
        const hit = counts.find((c) => c.display === display);
        out.push(`${showName ? `${display}:` : ''}${hit ? hit.n : 0}\n`);
      }
    } else {
      for (const c of counts) if (c.n) out.push(`${showName ? `${c.display}:` : ''}${c.n}\n`);
    }
  }
  const exitCode = matches.length ? 0 : 1;
  const output = parsed.source === 'tool' ? null : Buffer.from(out.join(''), 'latin1');
  return { handled: true, output, exitCode, matches, files, scanned };
}

/** parseGrepCommand + answerGrep. */
export function runGrepCommand(text, opts = {}) {
  return answerGrep(parseGrepCommand(text), opts);
}
