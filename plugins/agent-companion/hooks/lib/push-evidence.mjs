// Proof scan for a `pushGate.repos` entry: is a repository's pre-push hook light?
// The hook counts as light only when every command it can run is known to be light, or was followed to
// its end and is light. Anything that cannot be read, parsed, resolved or recognised keeps the push
// slot (`push-gate`), so there is no list of bad cases to keep complete. The owner's entry says the
// repository wants to be light; this scan has to agree.
// Pure: the file system comes in as `exists(path)` and `read(path)`; nothing is run.
// Bounded in files, bytes per file, nesting depth, work items, commands per text and time.
import { join, dirname, isAbsolute, resolve, relative, basename } from 'node:path';

export const MAX_FILES = 30;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_DEPTH = 8;
export const MAX_ITEMS = 400;
export const MAX_COMMANDS = 3000;
export const MAX_MS = 2000;

// Names of end-to-end tooling. A hit on any text read is a veto on top of the proof rules below.
const WORDS = /playwright|cypress|puppeteer|webdriver|selenium|testcafe|detox|maestro|chromium|emulator|simctl|xcodebuild|e2e/i;
const ADB = /\badb\b/i;

// Commands that read or write files and text, or test things, and run nothing named by their arguments.
const LIGHT = new Set([
  'echo', 'printf', 'true', 'false', ':', 'exit', 'return', 'test', '[', '[[', 'read', 'set', 'shift', 'export', 'unset',
  'local', 'declare', 'readonly', 'pwd', 'cat', 'head', 'tail', 'wc', 'sort', 'uniq', 'tr', 'cut', 'tee', 'grep', 'egrep',
  'fgrep', 'rg', 'diff', 'cmp', 'ls', 'dirname', 'basename', 'realpath', 'readlink', 'stat', 'mkdir', 'rm', 'rmdir', 'cp',
  'mv', 'ln', 'touch', 'chmod', 'mktemp', 'date', 'uname', 'id', 'whoami', 'hostname', 'sleep', 'seq', 'expr', 'jq',
  'continue', 'break', 'sha256sum', 'sha1sum', 'md5sum', 'cksum', 'git', 'wait', 'getopts', 'type', 'hash', 'which', 'tput',
]);
// Linters, type checkers and unit test runners, called by name. Their own configuration is not read.
const TOOLS = new Set([
  'eslint', 'tsc', 'prettier', 'biome', 'stylelint', 'markdownlint', 'markdownlint-cli2', 'vitest', 'jest', 'mocha', 'ava',
  'c8', 'nyc', 'tap', 'oxlint', 'knip', 'depcheck', 'cspell', 'shellcheck', 'actionlint',
]);
const SYSTEMCTL_READ = new Set(['show', 'is-active', 'is-enabled', 'status']);
const NPM_QUIET_FLAGS = new Set(['-s', '--silent', '-q', '--quiet', '--if-present', '--no-color', '--no-progress']);
const DYN = (v = '') => ({ v, dyn: true });
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash']);
const JS_EXT = ['', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '/index.js', '/index.mjs'];
const PROCESS_PKGS = /^(?:zx|execa|shelljs|cross-spawn|node-pty|child-process-promise|npm-run-all2?|concurrently|foreman)$/;

class Unparsable extends Error {}

const evidenceIn = (text) => {
  const m = WORDS.exec(text) ?? ADB.exec(text);
  return m ? m[0].toLowerCase() : null;
};

/* ----------------------------- shell text ----------------------------- */

// Index of the `)` that closes the `(` at `open`, quote-aware; -1 when none.
function matchParen(t, open) {
  let depth = 0;
  for (let i = open; i < t.length; i++) {
    const c = t[i];
    if (c === '\\') { i++; continue; }
    if (c === "'") { const j = t.indexOf("'", i + 1); if (j < 0) return -1; i = j; continue; }
    if (c === '"') {
      for (i++; i < t.length && t[i] !== '"'; i++) if (t[i] === '\\') i++;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/**
 * Split shell text into simple commands. `sq` says whether single quotes quote (sh does; the Windows
 * command shell, which also runs package scripts, does not).
 * @returns {{ cmds: { words: {v: string, dyn: boolean}[], heredoc: boolean }[], subs: string[], defs: string[] }}
 */
function tokenize(text, sq) {
  const cmds = [];
  const subs = [];
  const defs = [];
  let words = [];
  let heredoc = false;
  let buf = '';
  let has = false;
  let dyn = false;
  let skip = 0; // redirection targets still to drop
  const pending = []; // here-documents waiting for the end of the line
  let i = 0;
  const n = text.length;
  const endWord = () => {
    if (!has) return;
    if (/\\/.test(buf)) dyn = true;
    if (buf === '[' || buf === '[[') dyn = false;
    if (skip > 0) skip--;
    else words.push({ v: buf, dyn });
    buf = ''; has = false; dyn = false;
  };
  const endCmd = () => {
    endWord();
    if (words.length) cmds.push({ words, heredoc });
    words = []; heredoc = false; skip = 0;
  };
  const sub = (inner) => { subs.push(inner); dyn = true; has = true; };
  while (i < n) {
    const c = text[i];
    if (c === '\\') {
      if (i + 1 >= n) throw new Unparsable('trailing backslash');
      if (text[i + 1] === '\n') { i += 2; continue; }
      if (text[i + 1] === '\r' && text[i + 2] === '\n') { i += 3; continue; }
      if (sq) { buf += text[i + 1]; has = true; i += 2; } else { buf += '\\'; has = true; i++; }
      continue;
    }
    if (c === "'" && sq) {
      const j = text.indexOf("'", i + 1);
      if (j < 0) throw new Unparsable('open quote');
      buf += text.slice(i + 1, j); has = true; i = j + 1;
      continue;
    }
    if (c === '"') {
      has = true; i++;
      for (;;) {
        if (i >= n) throw new Unparsable('open quote');
        const d = text[i];
        if (d === '"') { i++; break; }
        if (d === '\\' && sq) {
          const e = text[i + 1];
          if (e === '$' || e === '`' || e === '"' || e === '\\') { buf += e; i += 2; continue; }
          if (e === '\n') { i += 2; continue; }
          buf += '\\'; i++; continue;
        }
        if (d === '$' && text[i + 1] === '(') {
          if (text[i + 2] === '(') throw new Unparsable('arithmetic in quotes');
          const j = matchParen(text, i + 1);
          if (j < 0) throw new Unparsable('open substitution');
          sub(text.slice(i + 2, j)); i = j + 1; continue;
        }
        if (d === '`') {
          const j = text.indexOf('`', i + 1);
          if (j < 0) throw new Unparsable('open backtick');
          sub(text.slice(i + 1, j)); i = j + 1; continue;
        }
        if (d === '$' && text[i + 1] === '{') {
          const j = text.indexOf('}', i + 2);
          if (j < 0 || /\$\(|`/.test(text.slice(i, j))) throw new Unparsable('parameter expansion');
          dyn = true; i = j + 1; continue;
        }
        if (d === '$') { dyn = true; buf += d; i++; continue; }
        if (d === '%') dyn = true;
        buf += d; i++;
      }
      continue;
    }
    if (c === '$') {
      if (text[i + 1] === '(') {
        if (text[i + 2] === '(') {
          const j = matchParen(text, i + 1);
          if (j < 0 || /\$\(|`/.test(text.slice(i + 3, j))) throw new Unparsable('arithmetic');
          dyn = true; has = true; i = j + 1; continue;
        }
        const j = matchParen(text, i + 1);
        if (j < 0) throw new Unparsable('open substitution');
        sub(text.slice(i + 2, j)); i = j + 1; continue;
      }
      if (text[i + 1] === '{') {
        const j = text.indexOf('}', i + 2);
        if (j < 0 || /\$\(|`/.test(text.slice(i, j))) throw new Unparsable('parameter expansion');
        dyn = true; has = true; i = j + 1; continue;
      }
      dyn = true; has = true; buf += c; i++;
      while (i < n && /[A-Za-z0-9_@*#?!$-]/.test(text[i])) { buf += text[i]; i++; }
      continue;
    }
    if (c === '`') {
      const j = text.indexOf('`', i + 1);
      if (j < 0) throw new Unparsable('open backtick');
      sub(text.slice(i + 1, j)); i = j + 1; continue;
    }
    if (c === '%' && !sq) { dyn = true; buf += c; has = true; i++; continue; }
    if (c === '#' && !has) {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; continue; }
    if (c === '\n') {
      endCmd(); i++;
      while (pending.length) {
        const h = pending.shift();
        const lines = [];
        let found = false;
        while (i < n) {
          let j = text.indexOf('\n', i);
          if (j < 0) j = n;
          let line = text.slice(i, j).replace(/\r$/, '');
          i = Math.min(n, j + 1);
          if ((h.dash ? line.replace(/^\t+/, '') : line) === h.delim) { found = true; break; }
          lines.push(line);
        }
        if (!found) throw new Unparsable('open here-document');
        if (!h.quoted && /\$\(|`/.test(lines.join('\n'))) throw new Unparsable('substitution in a here-document');
      }
      continue;
    }
    if (c === ';') { endCmd(); i++; if (text[i] === ';') i++; continue; }
    if (c === '|') { endCmd(); i++; if (text[i] === '|' || text[i] === '&') i++; continue; }
    if (c === '&') {
      if (text[i + 1] === '>') { // &> and &>> : a redirection
        endWord(); i += 2; if (text[i] === '>') i++; skip = 1; continue;
      }
      endCmd(); i++; if (text[i] === '&') i++; continue;
    }
    if (c === '<' || c === '>') {
      if (has && /^\d+$/.test(buf) && !dyn) { buf = ''; has = false; } else endWord();
      let op = c; i++;
      while (i < n && /[<>&|-]/.test(text[i]) && op.length < 3) { op += text[i]; i++; }
      if (text[i] === '(' ) throw new Unparsable('process substitution');
      if (op.startsWith('<<') && op !== '<<<') {
        const dash = op === '<<-';
        while (text[i] === ' ' || text[i] === '\t') i++;
        let q = false; let d = '';
        while (i < n && !/[\s;&|()<>]/.test(text[i])) {
          if (text[i] === "'" || text[i] === '"') { q = true; i++; continue; }
          if (text[i] === '\\') { q = true; i++; continue; }
          d += text[i]; i++;
        }
        if (!d) throw new Unparsable('here-document without a marker');
        pending.push({ delim: d, quoted: q, dash });
        heredoc = true;
        continue;
      }
      if (op.endsWith('&') || op.endsWith('-')) { // >&2, <&0, >&-: the target is part of the operator
        while (i < n && /[0-9-]/.test(text[i])) i++;
        if (!op.endsWith('-') || op === '<&-' || op === '>&-') continue;
      }
      skip = 1;
      continue;
    }
    if (c === '(') {
      endWord();
      if (text[i + 1] === '(') { // (( arithmetic ))
        const j = matchParen(text, i);
        if (j < 0 || /\$\(|`/.test(text.slice(i, j))) throw new Unparsable('arithmetic command');
        i = j + 1; continue;
      }
      let j = i + 1;
      while (text[j] === ' ' || text[j] === '\t') j++;
      if (text[j] === ')' && words.length === 1 && !words[0].dyn) { // name() { ... }
        defs.push(words[0].v); words = []; i = j + 1; continue;
      }
      endCmd(); i++; continue;
    }
    if (c === ')') { endCmd(); i++; continue; }
    if (c === '*' || c === '?' || c === '[') { dyn = true; buf += c; has = true; i++; continue; }
    buf += c; has = true; i++;
  }
  if (pending.length) throw new Unparsable('open here-document');
  endCmd();
  return { cmds, subs, defs };
}

const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}', 'fi', 'done', 'esac', 'time', 'coproc']);

/* ------------------------------ JS text ------------------------------- */

// The source of each top-level argument of the call whose `(` is at `open`; null when it cannot be split.
function callArgs(t, open) {
  const out = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < t.length; i++) {
    const c = t[i];
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < t.length && t[i] !== c; i++) if (t[i] === '\\') i++;
      if (i >= t.length) return null;
      continue;
    }
    if (c === '/' && t[i + 1] === '/') { while (i < t.length && t[i] !== '\n') i++; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) { const a = t.slice(start, i).trim(); if (a) out.push(a); return out; }
    } else if (c === ',' && depth === 1) { out.push(t.slice(start, i).trim()); start = i + 1; }
  }
  return null;
}

function splitTop(src) { // the items of `[a, b, ...c]` source
  const s = src.trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return null;
  const inner = `(${s.slice(1, -1)})`;
  return callArgs(inner, 0);
}

const strLit = (s) => {
  const m = /^(['"`])([^\\]*)\1$/.exec(s.trim());
  return m && !(m[1] === '`' && m[2].includes('${')) && m[2] !== undefined && !m[2].includes(m[1]) ? m[2] : null;
};

// A `//` line that starts the line is a comment, but only in a file with no template literal (one could hold such a line as data).
function dropLineComments(raw) {
  if (raw.includes('`')) return raw;
  return raw.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
}

/* ------------------------------- the scan ------------------------------ */

/**
 * @param {{ hookFile: string, base: string, exists: (p: string) => boolean, read: (p: string) => string, now?: () => number }} a
 *   base: the work tree being pushed (relative paths resolve against it).
 * @returns {{ veto: string | null }} veto is `<what> in <file>` or a reason for a limit or an unreadable file; null: light, proven.
 */
export function scanPushEvidence({ hookFile, base, exists, read, now = Date.now }) {
  const show = (f) => { const r = relative(base, f).replace(/\\/g, '/'); return r && !r.startsWith('..') && !isAbsolute(r) ? r : basename(f); };
  const within = (p) => { const r = relative(base, p); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };
  const deadline = now() + MAX_MS;
  let reads = 0;
  let items = 0;
  const cache = new Map();
  const seen = new Set();
  const queue = [];
  const pkgs = new Map();
  const fail = (what, where) => { const e = new Error(`${what} in ${where}`); e.veto = true; return e; };

  const load = (f) => {
    if (cache.has(f)) return cache.get(f);
    if (reads >= MAX_FILES) throw fail(`more than ${MAX_FILES} files to scan`, show(f));
    reads += 1;
    let text;
    try { text = String(read(f) ?? ''); } catch { throw fail('unreadable file', show(f)); }
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw fail(`file over ${MAX_FILE_BYTES / 1024} KB`, show(f));
    cache.set(f, text);
    return text;
  };
  const push = (item) => {
    const key = `${item.k}|${item.path ?? item.text}|${item.cwd ?? ''}|${item.sq ?? ''}`;
    if (seen.has(key)) return;
    if (item.depth > MAX_DEPTH) throw fail(`nesting deeper than ${MAX_DEPTH}`, item.label);
    if (++items > MAX_ITEMS) throw fail(`more than ${MAX_ITEMS} things to follow`, item.label);
    seen.add(key);
    queue.push(item);
  };

  // A path word to an absolute path inside the work tree, or null (run-time part, glob, home, outside).
  const resolveWord = (w, cwd) => {
    if (!w || w.dyn || cwd === null || !w.v || w.v.startsWith('~') || /[*?[{]/.test(w.v)) return null;
    const p = resolve(cwd, w.v);
    return within(p) ? p : null;
  };
  const findFile = (p) => {
    for (const e of JS_EXT) if (exists(p + e) && !(e === '' && !looksFile(p))) return p + e;
    return null;
  };
  const looksFile = (p) => /\.[A-Za-z0-9]+$/.test(p) || exists(p);

  const pkgOf = (cwd, label) => {
    if (cwd === null) throw fail('package folder unknown', label);
    let dir = cwd;
    for (;;) {
      const f = join(dir, 'package.json');
      if (exists(f)) {
        if (!pkgs.has(f)) {
          const text = load(f).replace(/^﻿/, '');
          let j;
          try { j = JSON.parse(text); } catch { throw fail('package.json not readable', show(f)); }
          if (!j || typeof j !== 'object') throw fail('package.json not readable', show(f));
          pkgs.set(f, { dir, scripts: j.scripts && typeof j.scripts === 'object' ? j.scripts : {}, file: f });
        }
        return pkgs.get(f);
      }
      if (relative(base, dir) === '') break;
      const up = dirname(dir);
      if (up === dir || !within(up)) break;
      dir = up;
    }
    throw fail('no package.json to read', label);
  };

  const runScript = (cwd, name, ifPresent, depth, label) => {
    const pkg = pkgOf(cwd, label);
    const defined = typeof pkg.scripts[name] === 'string';
    if (!defined && !ifPresent) throw fail(`no script ${name}`, show(pkg.file));
    for (const n of [`pre${name}`, name, `post${name}`]) {
      const v = pkg.scripts[n];
      if (v === undefined) continue;
      if (typeof v !== 'string') throw fail(`script ${n} is not text`, show(pkg.file));
      const w = evidenceIn(v);
      if (w) throw fail(w, show(pkg.file));
      for (const sq of [true, false]) push({ k: 'sh', text: v, label: show(pkg.file), cwd: pkg.dir, sq, depth: depth + 1 });
    }
  };

  const followShellFile = (path, cwd, depth, label) => {
    const text = load(path);
    const w = evidenceIn(text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n'));
    if (w) throw fail(w, show(path));
    const sb = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(text);
    if (sb) {
      const interp = basename(sb[1] === '/usr/bin/env' || basename(sb[1]) === 'env' ? sb[2] ?? '' : sb[1]);
      if (/^node(?:js)?$/.test(interp)) { push({ k: 'js', path, label: show(path), cwd, depth: depth + 1 }); return; }
      if (!SHELLS.has(interp)) throw fail(`interpreter ${interp} is not followed`, show(path));
    } else if (/\.[A-Za-z0-9]+$/.test(path) && !/\.(?:sh|bash)$/.test(path)) {
      throw fail('a file that is not a shell script', show(path));
    }
    push({ k: 'sh', text, label: show(path), cwd, sq: true, depth: depth + 1 });
  };

  const followNode = (words, cwd, depth, label) => {
    let i = 0;
    for (; i < words.length; i++) {
      const w = words[i];
      if (w.dyn && w.v.startsWith('-')) throw fail('option built at run time', label);
      if (w.v === '--test') return; // node's own test runner: unit tests
      if (!w.v.startsWith('-') || w.v === '-') break;
      if (/^(?:-r|--require|--import|--loader|--experimental-loader|-e|--eval|-p|--print|-i|--interactive|--watch|--run)$/.test(w.v) || /^--(?:require|import|loader|experimental-loader|eval|print)=/.test(w.v)) {
        throw fail(`node ${w.v} is not followed`, label);
      }
    }
    if (i >= words.length || words[i].v === '-') throw fail('node with no script file', label);
    const p = resolveWord(words[i], cwd);
    if (!p) throw fail(`script path not resolvable: ${words[i].v.slice(0, 40)}`, label);
    const f = findFile(p);
    if (!f) throw fail(`script not found: ${show(p)}`, label);
    push({ k: 'js', path: f, label: show(f), cwd, depth: depth + 1 });
  };

  // Decide one command. Returns nothing when light; throws a veto otherwise. `cwdRef.cwd` may change (cd).
  const command = (rawWords, st, depth, label) => {
    let words = rawWords;
    for (;;) { // assignments, wrappers
      while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0].v)) words = words.slice(1);
      if (!words.length) return;
      const h = words[0];
      if (h.dyn) throw fail('command built at run time', label);
      if (h.v === 'exec' || h.v === 'nohup' || h.v === 'time') { words = words.slice(1); continue; }
      if (h.v === 'command') { if (words[1] && /^-[vV]$/.test(words[1].v)) return; words = words.slice(1); continue; }
      if (h.v === 'env') {
        let k = 1;
        while (k < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k].v) || words[k].v === '-i')) k++;
        if (k < words.length && words[k].v.startsWith('-')) throw fail('env option is not followed', label);
        words = words.slice(k); continue;
      }
      break;
    }
    const joined = words.map((w) => w.v).join(' ');
    const ev = evidenceIn(joined);
    if (ev) throw fail(ev, label);
    const name = words[0].v;
    const args = words.slice(1);
    if (st.defs.has(name)) return;
    const lower = name.toLowerCase().replace(/\.exe$/, '');
    const bare = lower.includes('/') ? '' : lower;

    if (name.includes('/') || name.startsWith('.') && name !== '.' && name !== '..') {
      const p = resolveWord(words[0], st.cwd);
      if (!p) throw fail(`command path not resolvable: ${name.slice(0, 40)}`, label);
      if (!exists(p)) throw fail(`command not found: ${show(p)}`, label);
      followShellFile(p, st.cwd, depth, label);
      return;
    }
    if (bare === 'source' || bare === '.') {
      const p = resolveWord(args[0], st.cwd);
      if (!p || !exists(p)) throw fail('sourced file not resolvable', label);
      followShellFile(p, st.cwd, depth, label);
      return;
    }
    if (SHELLS.has(bare)) {
      let k = 0;
      let code = false;
      for (; k < args.length; k++) {
        const a = args[k].v;
        if (a === '--') { k++; break; }
        if (a === '-o' || a === '+o') { k++; continue; }
        if (!/^[-+][A-Za-z]+$/.test(a)) break;
        if (a.includes('c')) { code = true; k++; break; }
      }
      if (code) {
        const t = args[k];
        if (!t || t.dyn) throw fail('shell text built at run time', label);
        push({ k: 'sh', text: t.v, label, cwd: st.cwd, sq: true, depth: depth + 1, defs: st.defs });
        return;
      }
      if (k >= args.length) throw fail('shell reading its input', label);
      const p = resolveWord(args[k], st.cwd);
      if (!p || !exists(p)) throw fail(`script path not resolvable: ${args[k].v.slice(0, 40)}`, label);
      followShellFile(p, st.cwd, depth, label);
      return;
    }
    if (bare === 'node' || bare === 'nodejs' || bare === 'tsx') { followNode(args, st.cwd, depth, label); return; }
    if (bare === 'cd') {
      const a = args.filter((x) => x.v !== '--');
      if (a.length !== 1) { st.cwd = null; return; }
      const p = resolveWord(a[0], st.cwd);
      st.cwd = p;
      return;
    }
    if (bare === 'trap') {
      const t = args[0];
      if (t && !t.v.startsWith('-')) {
        if (t.dyn) throw fail('trap text built at run time', label);
        push({ k: 'sh', text: t.v, label, cwd: st.cwd, sq: true, depth: depth + 1, defs: st.defs });
      }
      return;
    }
    if (bare === 'systemctl') {
      const first = args.find((a) => !a.v.startsWith('-'));
      if (first && !first.dyn && SYSTEMCTL_READ.has(first.v)) return;
      throw fail('systemctl action is not read-only', label);
    }
    if (bare === 'npm' || bare === 'pnpm' || bare === 'yarn') { packageManager(bare, args, st, depth, label); return; }
    if (bare === 'npx' || bare === 'pnpx') { runner(args, st, depth, label); return; }
    if (TOOLS.has(bare)) { tool(bare, args, label); return; }
    if (LIGHT.has(bare)) return;
    throw fail(`unrecognised command ${name.slice(0, 40)}`, label);
  };

  const tool = (name, args, label) => {
    if (args.some((a) => /^--?browser/.test(a.v) || a.v === '--ui')) throw fail(`${name} with a browser option`, label);
  };

  const runner = (args, st, depth, label) => { // npx, npm exec, pnpm exec/dlx, yarn exec/dlx: the first plain word names the tool
    let k = 0;
    for (; k < args.length; k++) {
      const a = args[k].v;
      if (a === '--') { k++; break; }
      if (!a.startsWith('-')) break;
      if (!['--no-install', '--yes', '-y', '--no', '--silent', '-s', '--quiet', '-q', '--prefer-offline', '--no-update-notifier'].includes(a)) throw fail(`option ${a} is not followed`, label);
    }
    const t = args[k];
    if (!t || t.dyn) throw fail('tool built at run time', label);
    const nm = t.v.toLowerCase();
    if (TOOLS.has(nm)) { tool(nm, args.slice(k + 1), label); return; }
    throw fail(`unrecognised tool ${t.v.slice(0, 40)}`, label);
  };

  const packageManager = (pm, args, st, depth, label) => {
    let k = 0;
    for (; k < args.length; k++) {
      const a = args[k].v;
      if (!a.startsWith('-')) break;
      if (!NPM_QUIET_FLAGS.has(a)) throw fail(`${pm} option ${a} is not followed`, label);
    }
    const sub = args[k];
    if (!sub || sub.dyn) throw fail(`${pm} with no command`, label);
    const rest = args.slice(k + 1);
    const ifPresent = args.some((a) => a.v === '--if-present');
    const scriptName = () => {
      for (const a of rest) {
        if (a.v === '--') break;
        if (a.v.startsWith('-')) { if (!NPM_QUIET_FLAGS.has(a.v)) throw fail(`${pm} option ${a.v} is not followed`, label); continue; }
        if (a.dyn) throw fail('script name built at run time', label);
        return a.v;
      }
      throw fail(`${pm} run with no script name`, label);
    };
    const s = sub.v;
    if (s === 'run' || s === 'run-script' || s === 'rum' || s === 'urn') { runScript(st.cwd, scriptName(), ifPresent, depth, label); return; }
    if (s === 'test' || s === 't' || s === 'tst') { runScript(st.cwd, 'test', ifPresent, depth, label); return; }
    if (s === 'start' || s === 'stop') { runScript(st.cwd, s, ifPresent, depth, label); return; }
    if (s === 'exec' || s === 'x' || s === 'dlx') { runner(rest, st, depth, label); return; }
    if (pm !== 'npm') { // `yarn <script>`, `pnpm <script>`, `yarn <tool>`
      const pkg = pkgOf(st.cwd, label);
      if (typeof pkg.scripts[s] === 'string') { runScript(st.cwd, s, false, depth, label); return; }
      if (pm === 'yarn' && TOOLS.has(s.toLowerCase())) { tool(s.toLowerCase(), rest, label); return; }
    }
    throw fail(`${pm} ${s.slice(0, 30)} is not followed`, label);
  };

  // JS text: what it imports, whether it can start processes, and what it starts.
  const javascript = (item) => {
    const raw = load(item.path);
    const w = evidenceIn(dropLineComments(raw));
    if (w) throw fail(w, item.label);
    const bad = /(?:^|[^\w$.])eval\s*\(|\bnew\s+Function\b|(?:^|[^\w$.])Function\s*\(|process\.binding|\bnew\s+Worker\s*\(|\bBun\.|\bDeno\./.exec(raw);
    if (bad) throw fail(`${bad[0].replace(/^[^\w$]/, '').slice(0, 20)} cannot be followed`, item.label);
    const dir = dirname(item.path);
    const mods = [];
    for (const m of raw.matchAll(/\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1/g)) mods.push(m[2]);
    for (const m of raw.matchAll(/\bimport\s*(['"])([^'"]+)\1/g)) mods.push(m[2]);
    for (const m of raw.matchAll(/\b(?:import|require)\s*\(([^)]*)\)/g)) {
      const lit = strLit(m[1]);
      if (lit === null) throw fail('import built at run time', item.label);
      mods.push(lit);
    }
    let usesCp = false;
    for (const spec of mods) {
      const bareName = spec.replace(/^node:/, '');
      if (bareName === 'child_process') { usesCp = true; continue; }
      if (/^(?:vm|worker_threads|cluster|repl)$/.test(bareName) || PROCESS_PKGS.test(bareName)) throw fail(`module ${bareName} runs code`, item.label);
      if (spec.startsWith('.')) {
        const p = resolve(dir, spec);
        const f = within(p) ? findFile(p) : null;
        if (!f) throw fail(`import not resolvable: ${spec.slice(0, 40)}`, item.label);
        push({ k: 'js', path: f, label: show(f), cwd: item.cwd, depth: item.depth + 1 });
      } else if (spec.startsWith('/') || /^[A-Za-z]:/.test(spec) || spec.startsWith('file:')) {
        throw fail(`import not resolvable: ${spec.slice(0, 40)}`, item.label);
      }
    }
    if (!usesCp && !/child_process/.test(raw)) return;
    // Process starts: every use of a starter must be a call whose command can be read.
    if (/\b(?:execFileSync|execFile|spawnSync|spawn|execSync|exec|fork)\s*:\s*\w|\bas\s+(?:execFileSync|execFile|spawnSync|spawn|execSync|exec|fork)\b/.test(raw)) throw fail('child_process function renamed', item.label);
    const text = raw.split(/\r?\n/).map((l) => (/^\s*(?:\*|\/\*|\/\/)/.test(l) ? '' : l)).join('\n')
      .replace(/\bimport\s*\{[^}]*\}\s*from\s*(['"])[^'"]*\1/g, ' ')
      .replace(/\b(?:const|let|var)\s*\{[^}]*\}\s*=\s*require\s*\([^)]*\)/g, ' ');
    const st = { cwd: item.cwd, defs: new Set() };
    for (const m of text.matchAll(/\b(execFileSync|execFile|spawnSync|spawn|execSync|exec|fork)\b(?!\s*:)/g)) {
      let j = m.index + m[0].length;
      while (/\s/.test(text[j] ?? '')) j++;
      if (text[j] !== '(') {
        if (text[m.index - 1] === '.' || /^\s*[:=]/.test(text.slice(j, j + 3))) throw fail(`${m[1]} used as a value`, item.label);
        throw fail(`${m[1]} used as a value`, item.label);
      }
      const a = callArgs(text, j);
      if (!a || !a.length) throw fail(`${m[1]} call not readable`, item.label);
      const callSrc = a.join(',');
      const kind = m[1];
      if (kind === 'fork') {
        const lit = strLit(a[0]);
        const p = lit && lit.startsWith('.') ? resolve(dir, lit) : null;
        const f = p && within(p) ? findFile(p) : null;
        if (!f) throw fail('fork target not resolvable', item.label);
        push({ k: 'js', path: f, label: show(f), cwd: item.cwd, depth: item.depth + 1 });
        continue;
      }
      if (/\bshell\b/.test(a.slice(2).join(','))) throw fail('process started through a shell option', item.label);
      const stc = { ...st, cwd: /\bcwd\b/.test(callSrc) ? null : item.cwd };
      if (kind === 'exec' || kind === 'execSync') {
        const lit = strLit(a[0]);
        if (lit === null || lit.includes('\\')) throw fail('command built at run time', item.label);
        push({ k: 'sh', text: lit, label: item.label, cwd: stc.cwd, sq: true, depth: item.depth + 1 });
        continue;
      }
      const head = a[0].trim();
      const cmdLit = /^process\.(?:execPath|argv0)$/.test(head) ? 'node' : strLit(head);
      if (cmdLit === null) throw fail('command built at run time', item.label);
      const argv = [{ v: cmdLit, dyn: false }];
      if (a[1]) {
        const items2 = splitTop(a[1]);
        if (items2 === null) {
          if (/^(?:\{|\w+\s*:)/.test(a[1].trim())) { /* options object, no argument list */ } else argv.push(DYN('args'));
        } else {
          for (const e of items2) {
            const lit = e.startsWith('...') ? null : strLit(e);
            argv.push(lit === null || lit.includes('\\') ? DYN(e.startsWith('...') ? '' : '') : { v: lit, dyn: false });
          }
        }
      }
      command(argv, stc, item.depth, item.label);
    }
  };

  const shell = (item) => {
    const st = { cwd: item.cwd, defs: new Set(item.defs ?? []) };
    let tk;
    try { tk = tokenize(item.text, item.sq); } catch (e) { if (e instanceof Unparsable) throw fail(`cannot parse shell text (${e.message})`, item.label); throw e; }
    for (const d of tk.defs) st.defs.add(d);
    // functions defined as `function name`
    for (const c of tk.cmds) if (c.words[0].v === 'function' && c.words[1] && !c.words[1].dyn) st.defs.add(c.words[1].v);
    for (const s of tk.subs) push({ k: 'sh', text: s, label: item.label, cwd: item.cwd, sq: item.sq, depth: item.depth + 1, defs: st.defs });
    if (tk.cmds.length > MAX_COMMANDS) throw fail(`more than ${MAX_COMMANDS} commands`, item.label);
    for (const c of tk.cmds) {
      let words = c.words;
      while (words.length && !words[0].dyn && KEYWORDS.has(words[0].v)) words = words.slice(1);
      if (!words.length) continue;
      const h = words[0];
      if (!h.dyn && (h.v === 'for' || h.v === 'select')) { // loop header: the word list holds no command
        const ev = evidenceIn(words.map((w) => w.v).join(' '));
        if (ev) throw fail(ev, item.label);
        continue;
      }
      if (!h.dyn && h.v === 'function') continue;
      if (c.heredoc) {
        const hn = (words[0].v || '').toLowerCase();
        if (words[0].dyn || !LIGHT.has(hn)) throw fail(`here-document given to ${words[0].v.slice(0, 20)}`, item.label);
      }
      if (now() > deadline) throw fail('scan time limit', item.label);
      command(words, st, item.depth, item.label);
    }
  };

  try {
    const hook = load(hookFile);
    const first = { k: 'sh', text: hook, label: show(hookFile), cwd: resolve(base), sq: true, depth: 0 };
    // The hook's own file may name functions its subshells call: carry the definitions down.
    queue.push(first);
    seen.add(`sh|${hook}|${first.cwd}|true`);
    while (queue.length) {
      if (now() > deadline) throw fail('scan time limit', show(hookFile));
      const item = queue.shift();
      if (item.k === 'sh') shell(item); else javascript(item);
    }
    return { veto: null };
  } catch (e) {
    if (e && e.veto) return { veto: e.message };
    return { veto: 'scan failed' };
  }
}
