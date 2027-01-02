// Code search trial (0.36.32): the parse, eligibility, half assignment and index lookup behind hooks/code-search-trial.mjs. When an agent
// searches for plain code names (the Grep tool, or grep / rg in a shell), half of those searches get the code index's file and line for
// each name next to the normal result; the search itself never changes, and both halves are logged.
//
// Everything here is read only and fails to "not eligible" or to an index_state that gives no answer. The static imports are the light
// hook helpers; db.mjs, repos.mjs and search.mjs load on demand, in lookup().

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { originalCommand } from './bash-exit.mjs';
import { CI_LOGS_CONFIG, closeQuiet, findRoot, indexDir, loadRepos, openIndexRo } from './code-index-hook.mjs';

export const ARM_SALT = 'cst48-2027-01'; // a new salt starts a new trial
export const MAX_NAMES = 5;
export const TRIAL_SOFT_MS = 400;
export const ANSWER_MAX = 600;
const PLACES_PER_NAME = 3;
const PATHS_MAX = 20;
const REPEAT_MS = 30 * 60 * 1000;
const REPEAT_KEEP = 20;
const SNIPPET_CUT = 200; // search.mjs cuts a text line here: a cut line may have lost the name
// The added text starts with this. The marker is the trial's own, so the feature ledger does not charge the text to code_index.
const ANSWER_HEAD = '[code-search] From the code index: ';
// rg --type names (and the Grep tool's `type`) that list only log and config files.
const LOG_TYPES = new Set(['log', 'json', 'yaml', 'toml', 'config', 'lock']);
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{2,}$/;
const WIN = process.platform === 'win32';

// ---------------------------------------------------------------- patterns --

/**
 * The names a search pattern asks for, de-duplicated in order, or null when any alternative is not a plain identifier.
 * flavor: 'basic' (grep: alternation is \|), 'fixed' (-F: one name), anything else (grep -E, egrep, rg, the Grep tool: alternation is |).
 * \b at the edges of an alternative is dropped, except in 'fixed', where it is literal text.
 */
export function namesOfPattern(pattern, flavor = 'tool') {
  if (typeof pattern !== 'string' || !pattern) return null;
  const parts = flavor === 'fixed' ? [pattern] : pattern.split(flavor === 'basic' ? '\\|' : '|');
  const names = [];
  for (let p of parts) {
    if (flavor !== 'fixed') p = p.replace(/^\\b/, '').replace(/\\b$/, '');
    if (!IDENT.test(p)) return null;
    if (!names.includes(p)) names.push(p);
  }
  return names;
}

// ---------------------------------------------------------------- paths --

/** Git Bash's /c/x spelled as Windows reads it. */
const toNative = (p) => (WIN && /^\/[a-zA-Z](\/|$)/.test(p) ? `${p[1].toUpperCase()}:/${p.slice(3)}` : p);

/** Absolute path of a shell operand, or null when it cannot be known (a variable, another user's home, an unknown folder). */
function resolveIn(dir, p) {
  if (dir === null || /[$%`]/.test(p)) return null;
  if (p.startsWith('~')) {
    if (!/^~([\\/]|$)/.test(p)) return null;
    return resolve(homedir(), p.slice(2));
  }
  return resolve(dir, toNative(p));
}

/** `abs` relative to `root` with forward slashes ('' for the root itself), or null when it is outside. */
function insideRel(root, abs) {
  const r = relative(root, abs);
  if (r === '..' || r.startsWith('..' + sep) || isAbsolute(r)) return null;
  return r.replace(/\\/g, '/');
}

function badPath(root, abs) {
  const rel = abs === null ? null : insideRel(root, abs);
  if (rel === null) return 'outside-root';
  return CI_LOGS_CONFIG.test(rel) ? 'logs-config' : null;
}

/** `a.{json,yaml}` as its alternatives. */
function braces(glob) {
  const m = /\{([^{}]*)\}/.exec(glob);
  return m ? m[1].split(',').flatMap((x) => braces(glob.slice(0, m.index) + x + glob.slice(m.index + m[0].length))) : [glob];
}

/** True when a search's file filter keeps only logs or config: every include glob, or every type. `!` globs only leave files out. */
function logsOnly(globs, types) {
  const wanted = globs.filter((g) => !g.startsWith('!')).flatMap(braces);
  return (wanted.length > 0 && wanted.every((g) => CI_LOGS_CONFIG.test(g))) || (types.length > 0 && types.every((t) => LOG_TYPES.has(t)));
}

// ---------------------------------------------------------------- the Grep tool --

const skip = (reason, extra = {}) => ({ skip: true, reason, log: false, ...extra });

/** Is this Grep call one the trial answers for? { form: 'grep_tool', list, names, stages, root } or { skip, reason, log: false }. */
export function eligibleGrep(input, root, { cwd = root } = {}) {
  if (!root) return skip('no-repo');
  if (input?.multiline === true) return skip('multiline');
  const names = namesOfPattern(input?.pattern, 'tool');
  if (!names) return skip('regex');
  if (names.length > MAX_NAMES) return skip('names:too-many');
  // the tool takes several globs, separated by spaces or by commas outside braces
  const globs = String(input.glob ?? '').match(/(?:\{[^{}]*\}|[^\s,{}])+/g) ?? [];
  if (logsOnly(globs, input.type ? [String(input.type)] : [])) return skip('logs-config');
  // the tool's count mode answers with numbers, as grep -c does
  if (input.output_mode === 'count') return skip('count_only', { log: true, form: 'grep_tool', list: names.length > 1, names, stages: [input.pattern], root });
  if (input.path) {
    const bad = badPath(root, resolve(toNative(String(cwd || root)), toNative(String(input.path))));
    if (bad) return skip(bad);
  }
  return { form: 'grep_tool', list: names.length > 1, names, stages: [input.pattern], root };
}

// ---------------------------------------------------------------- shell commands: splitting --

/**
 * Split a Bash or PowerShell command into statements (&&, ||, ;, line breaks) of piped stages of words, with the shell's quoting and
 * escapes applied. Returns { statements } or { error: 'heredoc' | 'background' | 'unparsable' } for what it cannot read.
 */
function lex(s, ps) {
  const statements = [];
  let stages = []; let words = []; let inputs = [];
  let cur = ''; let has = false; let redirect = null; let piping = false;
  const add = (t) => { cur += t; has = true; piping = false; };
  const endWord = () => {
    if (!has) return;
    if (redirect === 'in') inputs.push(cur); else if (redirect !== 'out') words.push(cur);
    redirect = null; cur = ''; has = false;
  };
  const endStage = () => {
    endWord();
    redirect = null;
    if (words.length || inputs.length) stages.push({ words, inputs });
    words = []; inputs = [];
  };
  const endStatement = () => { endStage(); if (stages.length) statements.push(stages); stages = []; };
  const fail = (error) => ({ error });

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const n = s[i + 1];
    if (c === ' ' || c === '\t' || c === '\r') endWord();
    else if (c === '\n') { if (!(piping && !has && !words.length)) endStatement(); }
    else if (c === ';') endStatement();
    else if (c === '|') {
      if (n === '|') { endStatement(); i++; }
      else { endStage(); piping = true; if (n === '&') i++; }
    } else if (c === '&') {
      if (n === '&') { endStatement(); i++; }
      else if (n === '>') { endWord(); i++; if (s[i + 1] === '>') i++; redirect = 'out'; }
      else if (ps && !has && !words.length) continue; // the call operator
      else return fail('background');
    } else if (c === '>') {
      if (has && /^(\d+|\*)$/.test(cur)) { cur = ''; has = false; } else endWord();
      if (n === '>' || n === '|') i++;
      if (s[i + 1] === '&') { i++; while (/[\d-]/.test(s[i + 1] ?? '')) i++; } else redirect = 'out';
    } else if (c === '<') {
      if (n === '<') return fail('heredoc');
      if (n === '(') return fail('unparsable');
      endWord(); redirect = 'in';
    } else if (c === '#' && !has) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++;
    } else if (c === "'") {
      let j = i + 1; let t = '';
      for (;;) {
        const k = s.indexOf("'", j);
        if (k < 0) return fail('unparsable');
        t += s.slice(j, k);
        if (ps && s[k + 1] === "'") { t += "'"; j = k + 2; continue; }
        i = k;
        break;
      }
      add(t);
    } else if (c === '"') {
      let t = ''; let j = i + 1;
      for (; j < s.length; j++) {
        const d = s[j];
        if (d === '$' && s[j + 1] === '(') return fail('unparsable');
        if (ps) {
          if (d === '`' && j + 1 < s.length) { j++; t += /[0abefnrtv]/.test(s[j]) ? ' ' : s[j]; continue; }
          if (d === '"') { if (s[j + 1] === '"') { t += '"'; j++; continue; } break; }
        } else {
          if (d === '`') return fail('unparsable');
          if (d === '\\' && '$`"\\\n'.includes(s[j + 1] ?? ' ')) { j++; if (s[j] !== '\n') t += s[j]; continue; }
          if (d === '"') break;
        }
        t += d;
      }
      if (j >= s.length) return fail('unparsable');
      add(t); i = j;
    } else if (!ps && c === '\\') {
      if (n === '\n') i++;
      else if (n === '\r' && s[i + 2] === '\n') i += 2;
      else if (n !== undefined) { add(n); i++; }
    } else if (c === '`') {
      if (!ps) return fail('unparsable');
      if (n === '\n') i++;
      else if (n === '\r' && s[i + 2] === '\n') i += 2;
      else if (n !== undefined) { add(n); i++; }
    } else if (c === '@' && ps && (n === '"' || n === "'") && /^\r?\n/.test(s.slice(i + 2, i + 4))) {
      return fail('heredoc');
    } else if (c === '$' && (n === '(' || (!ps && n === "'"))) {
      return fail('unparsable');
    } else if (c === '(' || c === ')') {
      return fail('unparsable');
    } else if (c === '{') {
      if (n === '}') { add('{}'); i++; }
      else if (!ps && (has || (n !== undefined && !/\s/.test(n)))) add(c);
      else return fail('unparsable');
    } else if (c === '}') {
      if (!ps && has) add(c); else return fail('unparsable');
    } else add(c);
  }
  endStatement();
  return { statements };
}

// ---------------------------------------------------------------- shell commands: reading one stage --

const KEYWORDS = new Set(['for', 'if', 'while', 'until', 'case', 'function', 'do', 'done', 'then', 'else', 'elif', 'fi', 'esac', 'foreach', 'switch', 'try']);
const GREPS = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const CD = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir', 'push-location']);
const CONTENT = new Set(['cat', 'head', 'tail', 'sed', 'nl', 'tac', 'sort', 'uniq', 'cut', 'type', 'get-content', 'gc']);
const LINE_FILTERS = new Set(['cat', 'head', 'tail', 'sed', 'nl', 'tac', 'sort', 'uniq', 'cut', 'tr']);
const LISTERS = new Set(['get-childitem', 'gci', 'ls', 'dir']);

function commandOf(all, ps) {
  let w = all;
  if (ps) {
    if (w.length > 2 && w[0].startsWith('$') && w[1] === '=') w = w.slice(2);
    // `a, b` is one array argument
    w = w.reduce((out, x) => { if (out.length && out[out.length - 1].endsWith(',')) out[out.length - 1] += x; else out.push(x); return out; }, []);
  }
  while (w.length && ((!ps && /^[A-Za-z_]\w*=/.test(w[0])) || w[0] === '!' || w[0] === 'time' || w[0] === 'command')) w = w.slice(1);
  return { name: String(w[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase(), args: w.slice(1), text: all.join(' ') };
}

const GREP_SHORT_VALUE = 'efmABCdD';
const RG_SHORT_VALUE = 'efgtTmABCMEjrd';
const GREP_LONG_VALUE = new Set(['regexp', 'file', 'max-count', 'after-context', 'before-context', 'context', 'include', 'exclude', 'exclude-dir',
  'include-dir', 'exclude-from', 'label', 'binary-files', 'devices', 'directories', 'group-separator']);
const RG_LONG_VALUE = new Set(['regexp', 'file', 'glob', 'iglob', 'type', 'type-not', 'type-add', 'type-clear', 'max-count', 'max-depth', 'maxdepth',
  'max-columns', 'after-context', 'before-context', 'context', 'encoding', 'replace', 'threads', 'sort', 'sortr', 'color', 'colors',
  'context-separator', 'field-match-separator', 'field-context-separator', 'max-filesize', 'engine', 'ignore-file', 'pre', 'pre-glob',
  'path-separator', 'dfa-size-limit', 'regex-size-limit', 'hyperlink-format']);

/** Patterns, operands and the flags that matter of one grep / egrep / fgrep / rg (or git grep) argument list. */
function parseGrep(name, args) {
  const rg = name === 'rg';
  const g = { patterns: [], operands: [], flavor: rg ? 'rust' : name === 'egrep' ? 'extended' : name === 'fgrep' ? 'fixed' : 'basic', invert: false, patternFile: false, recursive: false, listing: false, countOnly: false, withoutMatch: false, globs: [], types: [] };
  const words = [];
  let named = false; let end = false;
  const short = rg ? RG_SHORT_VALUE : GREP_SHORT_VALUE;
  const long = rg ? RG_LONG_VALUE : GREP_LONG_VALUE;
  const value = (key, v) => {
    if (key === 'e' || key === 'regexp') { g.patterns.push(v ?? ''); named = true; }
    else if (key === 'f' || key === 'file') { g.patternFile = true; named = true; }
    else if (key === 'include' || (rg && (key === 'g' || key === 'glob' || key === 'iglob'))) g.globs.push(v ?? '');
    else if (rg && (key === 't' || key === 'type')) g.types.push(v ?? '');
  };
  const flag = (key) => {
    if (key === 'v' || key === 'invert-match') g.invert = true;
    else if (key === 'c' || key === 'count' || (rg && key === 'count-matches')) g.countOnly = true;
    else if (key === 'files-without-match' || (!rg && key === 'L')) g.withoutMatch = true; // rg -L follows links
    else if (key === 'F' || key === 'fixed-strings') g.flavor = 'fixed';
    else if (!rg && (key === 'E' || key === 'extended-regexp' || key === 'P' || key === 'perl-regexp')) g.flavor = 'extended';
    else if (!rg && (key === 'G' || key === 'basic-regexp')) g.flavor = 'basic';
    else if (!rg && (key === 'r' || key === 'R' || key === 'recursive' || key === 'dereference-recursive')) g.recursive = true;
    else if (key === 'files' || key === 'type-list' || key === 'help' || key === 'version' || (rg && (key === 'h' || key === 'V'))) g.listing = true;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (end || a === '-' || !a.startsWith('-')) { words.push(a); continue; }
    if (a === '--') { end = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = eq < 0 ? a.slice(2) : a.slice(2, eq);
      if (long.has(key)) value(key, eq < 0 ? args[++i] : a.slice(eq + 1));
      else flag(key);
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      if (short.includes(a[j])) { value(a[j], j + 1 < a.length ? a.slice(j + 1) : args[++i]); break; }
      flag(a[j]);
    }
  }
  if (!named && words.length) g.patterns.push(words.shift());
  g.operands = words.filter((w) => w !== '-');
  return g;
}

/** The names of all patterns of one search, or null when any of them is not plain names. */
function namesOfAll(patterns, flavor) {
  const names = [];
  for (const p of patterns) {
    const got = namesOfPattern(p, flavor);
    if (!got) return null;
    for (const x of got) if (!names.includes(x)) names.push(x);
  }
  return names.length ? names : null;
}

/** Arguments of a PowerShell cmdlet: { named: { param: value }, switches: Set, positional: [] }. Parameter prefixes are accepted. */
function psArgs(args, valueParams) {
  const named = {}; const switches = new Set(); const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!/^-[A-Za-z]/.test(a)) { positional.push(a); continue; }
    const [key, inline] = a.slice(1).toLowerCase().split(/:(.*)/);
    const full = valueParams.find((p) => p.startsWith(key));
    if (full) named[full] = inline ?? args[++i] ?? '';
    else switches.add(key);
  }
  return { named, switches, positional };
}

const list = (v) => String(v ?? '').split(',').filter(Boolean);

function parseSelectString(args) {
  const a = psArgs(args, ['pattern', 'path', 'literalpath', 'context', 'include', 'exclude', 'encoding', 'culture']);
  const pos = [...a.positional];
  const pattern = a.named.pattern ?? pos.shift();
  const paths = [...list(a.named.path), ...list(a.named.literalpath), ...pos.flatMap(list)];
  const has = (name) => [...a.switches].some((s) => s.length > 1 && name.startsWith(s));
  return { patterns: list(pattern), paths, flavor: has('simplematch') ? 'fixed' : 'tool', invert: has('notmatch') };
}

function parseFindstr(args) {
  let pattern = null; let sub = false; const rest = [];
  for (const a of args) {
    const m = /^\/\/?([A-Za-z]{1,3})(?::(.*))?$/.exec(a);
    if (!m) { rest.push(a); continue; }
    if (m[1].toLowerCase() === 'c' && m[2] !== undefined) pattern = m[2];
    if (m[1].toLowerCase() === 's') sub = true;
  }
  if (pattern === null) pattern = rest.shift() ?? '';
  return { pattern, own: sub || rest.length > 0 };
}

/** The file operands of a command that prints file contents (cat, head, sed -n, Get-Content ...). */
function contentFiles(name, args, ps) {
  if (ps && (name === 'get-content' || name === 'gc' || name === 'cat' || name === 'type')) {
    const a = psArgs(args, ['path', 'literalpath', 'totalcount', 'tail', 'head', 'first', 'last', 'encoding', 'delimiter', 'readcount', 'filter', 'include', 'exclude', 'stream']);
    return [...list(a.named.path), ...list(a.named.literalpath), ...a.positional.flatMap(list)];
  }
  const takes = { head: /^-[nc]$/, tail: /^-[nc]$/, sed: /^-[ef]$/, cut: /^-[dfcb]$/, sort: /^-[ktoST]$/, uniq: /^-[fsw]$/, nl: /^-[bnsvilw]$/ }[name];
  const files = [];
  let script = name === 'sed';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-') && a.length > 1) {
      if (takes?.test(a)) { i++; if (name === 'sed') script = false; }
      continue;
    }
    if (a === '-' || /^\+\d+$/.test(a)) continue;
    if (script) { script = false; continue; }
    files.push(a);
  }
  return files;
}

function gitGrepArgs(args) {
  let i = 0; let chdir = null;
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '-C') chdir = args[i + 1] ?? null;
    i += args[i] === '-C' || args[i] === '-c' ? 2 : 1;
  }
  return args[i] === 'grep' ? { args: args.slice(i + 1), chdir } : null;
}

// ---------------------------------------------------------------- shell commands: eligibility --

const ORIG_REWRITE = /^\s*node(?:\.exe)?\s+(?:"[^"]*code-index\.mjs"|\S*code-index\.mjs)\s+grep\s+--orig\s+([A-Za-z0-9+/=]+)/;

/**
 * Is this shell command one the trial answers for?
 * - { form: 'simple'|'pipe'|'chain', list, names, stages, root, cwd } : at least one grep / rg over files, another search or a file's
 *   contents asks for plain names (`stages` holds those stages' text, `cwd` the folder the first of them ran in).
 * - { skip, reason, log: true, form, list, names, stages, root } : logged but never served: 'form:git-grep', 'form:findstr',
 *   'form:select-string', 'filters_command_output' (a grep over what a command printed), 'count_only' or 'files_without_match'.
 * - { skip, reason, log: false } : nothing to log.
 * `tool` is 'Bash' or 'PowerShell' (their quoting differs); `background` is tool_input.run_in_background.
 */
export function eligibleShell(command, cwd, { tool = 'Bash', background = false } = {}) {
  if (background) return skip('background');
  let text = originalCommand(command);
  const rewritten = ORIG_REWRITE.exec(text);
  if (rewritten) text = Buffer.from(rewritten[1], 'base64').toString('utf8');
  if (!/grep|\brg\b|findstr|select-string|\bsls\b/i.test(text)) return skip('no-search');
  const ps = tool === 'PowerShell';
  const parsed = lex(text, ps);
  if (parsed.error) return skip(parsed.error);

  const roots = new Map();
  let root = null; let first = null;
  const rootOf = (dir) => {
    if (root === null && dir !== null) {
      if (!roots.has(dir)) roots.set(dir, findRoot(dir));
      root = roots.get(dir);
      if (root !== null) first = dir;
    }
    return root;
  };
  const check = (dir, operands) => {
    if (!rootOf(dir)) return dir === null ? 'outside-root' : 'no-repo';
    for (const o of operands) { const bad = badPath(root, resolveIn(dir, o)); if (bad) return bad; }
    return null;
  };

  const counted = []; const logged = []; const filtered = []; const notPlain = []; const reasons = [];
  let dir = resolve(toNative(String(cwd || process.cwd())));

  for (const stages of parsed.statements) {
    // What the next stage reads on stdin: file contents or a search ('contents'), a file list, something excluded, or a command's output.
    let upstream = 'output';
    let badSource = null;
    for (let i = 0; i < stages.length; i++) {
      const piped = i > 0;
      const { inputs } = stages[i];
      let { name, args, text: stageText } = commandOf(stages[i].words, ps);
      if (KEYWORDS.has(name)) return skip('unparsable');
      if (CD.has(name) && stages.length === 1) {
        const to = args.find((a) => !a.startsWith('-'));
        dir = to === undefined ? (args.includes('-') ? null : homedir()) : resolveIn(dir, to);
        continue;
      }
      let viaXargs = false;
      if (name === 'xargs') {
        let k = 0;
        while (k < args.length && args[k].startsWith('-')) k += /^-[nPIdLsEa]$/.test(args[k]) ? 2 : 1;
        const inner = commandOf(args.slice(k), ps);
        if (GREPS.has(inner.name)) { ({ name, args } = inner); viaXargs = true; }
      }

      if (GREPS.has(name)) {
        const g = parseGrep(name, args);
        if (g.listing) { upstream = 'output'; continue; }
        const operands = [...g.operands.filter((o) => !(viaXargs && o.includes('{}'))), ...inputs];
        const names = g.invert || g.patternFile ? null : namesOfAll(g.patterns, g.flavor);
        const why = g.invert ? 'invert' : g.patternFile ? 'pattern-file' : 'regex';
        // A count, or the files without a match, is not a search for places: logged with its own reason, never served.
        const mode = g.withoutMatch ? 'files_without_match' : g.countOnly ? 'count_only' : null;
        const take = () => {
          if (!names) reasons.push(why);
          else if (mode) notPlain.push({ names, text: stageText, reason: mode });
          else counted.push({ names, text: stageText });
        };
        const own = viaXargs || operands.length > 0 || (!piped && (name === 'rg' || g.recursive));
        if (own) {
          const bad = logsOnly(g.globs, g.types) ? 'logs-config' : check(dir, operands.length ? operands : ['.']) ?? (viaXargs ? badSource : null);
          if (bad) { reasons.push(bad); upstream = 'excluded'; badSource = bad; continue; }
          upstream = 'contents';
          take();
        } else if (!piped) {
          reasons.push('not-a-search');
        } else if (upstream === 'contents') {
          take();
        } else if (upstream !== 'excluded' && names && rootOf(dir)) {
          filtered.push({ names, text: stageText });
        }
      } else if (name === 'git') {
        const gg = gitGrepArgs(args);
        if (!gg) { upstream = 'output'; continue; }
        const g = parseGrep('grep', gg.args);
        const names = g.invert || g.patternFile ? null : namesOfAll(g.patterns, g.flavor);
        const at = gg.chdir === null ? dir : resolveIn(dir, gg.chdir);
        if (names && rootOf(at)) logged.push({ form: 'git-grep', names, text: stageText });
        upstream = 'contents';
      } else if (name === 'findstr') {
        const f = parseFindstr(args);
        const names = namesOfPattern(f.pattern, 'fixed');
        const own = f.own || inputs.length > 0;
        if (names && (own || upstream === 'contents') && rootOf(dir)) logged.push({ form: 'findstr', names, text: stageText });
        else if (names && piped && upstream === 'output' && rootOf(dir)) filtered.push({ names, text: stageText });
        if (own) upstream = 'contents';
      } else if (name === 'select-string' || name === 'sls') {
        const s = parseSelectString(args);
        const names = s.invert ? null : namesOfAll(s.patterns, s.flavor);
        const operands = [...s.paths, ...inputs];
        if (operands.length || (piped && upstream === 'filelist')) {
          const bad = check(dir, operands.length ? operands : ['.']);
          if (bad) { reasons.push(bad); upstream = 'excluded'; continue; }
          if (names) logged.push({ form: 'select-string', names, text: stageText });
          upstream = 'contents';
        } else if (piped && upstream === 'contents') {
          if (names) counted.push({ names, text: stageText }); else reasons.push('regex');
        } else if (piped && upstream === 'output' && names && rootOf(dir)) {
          filtered.push({ names, text: stageText });
        }
      } else if (CONTENT.has(name)) {
        const files = [...contentFiles(name, args, ps), ...inputs];
        if (files.length) {
          const bad = check(dir, files);
          upstream = bad ? 'excluded' : 'contents';
          if (bad) { reasons.push(bad); badSource = bad; }
        } else if (!piped || !LINE_FILTERS.has(name)) upstream = 'output';
      } else if (name === 'tr') {
        if (!piped) upstream = 'output';
      } else if (name === 'find' || LISTERS.has(name)) {
        const end = args.findIndex((a) => a.startsWith('-') || a === '!');
        const paths = name === 'find' ? args.slice(0, end < 0 ? args.length : end) : args.filter((a) => !a.startsWith('-'));
        if (paths.length && rootOf(dir)) badSource = check(dir, paths) ?? badSource;
        upstream = ps && LISTERS.has(name) ? 'filelist' : 'output';
      } else upstream = 'output';
    }
  }

  const shape = (found) => {
    const names = [...new Set(found.flatMap((f) => f.names))];
    const form = parsed.statements.length > 1 ? 'chain' : parsed.statements[0]?.length > 1 ? 'pipe' : 'simple';
    return { form, list: found.some((f) => f.names.length > 1), names, stages: found.map((f) => f.text), root };
  };
  if (counted.length) {
    const hit = shape(counted);
    if (hit.names.length > MAX_NAMES) return skip('names:too-many');
    return { ...hit, cwd: first };
  }
  if (notPlain.length) return skip(notPlain[0].reason, { log: true, ...shape(notPlain) });
  if (logged.length) return skip(`form:${logged[0].form}`, { log: true, ...shape(logged) });
  if (filtered.length) return skip('filters_command_output', { log: true, ...shape(filtered) });
  return skip(reasons[0] ?? 'no-search');
}

// ---------------------------------------------------------------- the halves --

const joined = (names) => [...new Set(names)].sort().join(',');

/** Who the half is assigned to: the agent, else the session. */
export function armKey(payload) { return payload?.agent_id ? `agent:${payload.agent_id}` : `session:${payload?.session_id ?? ''}`; }

/** 'served' or 'control' for this agent's (or session's) search for these names, in any order and with repeats. */
export function armOf(key, names, salt = ARM_SALT) {
  return createHash('sha256').update(`${salt}\0${key}\0${joined(names)}`).digest()[0] % 2 === 0 ? 'served' : 'control';
}

/** Names "this search by this agent", for the repeat link. */
export function searchId(key, names) { return createHash('sha256').update(`${key}\0${joined(names)}`).digest('hex').slice(0, 16); }

/**
 * Note this search in the agent's own state file and return the tool_use_id of its earlier call with the same search id within 30
 * minutes, else null. The newest 20 are kept. An unreadable file means no repeat; a failed write changes nothing else.
 */
export function noteRepeat(sessionId, agentId, id, toolUseId, now = Date.now()) {
  const file = join(indexDir(), 'trial', createHash('sha256').update(`${sessionId}\0${agentId || ''}`).digest('hex').slice(0, 16) + '.json');
  let seen = [];
  try { const o = JSON.parse(readFileSync(file, 'utf8')); if (Array.isArray(o)) seen = o; } catch { /* first search, or unreadable */ }
  const earlier = seen.findLast((s) => s?.id === id && now - s.at <= REPEAT_MS);
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...seen, { id, tool_use_id: toolUseId, at: now }].slice(-REPEAT_KEEP)));
    renameSync(tmp, file);
  } catch { /* fail open */ }
  return earlier?.tool_use_id ?? null;
}

// ---------------------------------------------------------------- the index --

/** The places of one name in a search result that have a line: definitions of exactly that name first (`def: true`), then the text
 * matches in the order search() gave them. */
function placesOf(name, hits) {
  const want = name.toLowerCase();
  const places = []; const seen = new Set();
  for (const h of [...hits].sort((a, b) => (b.type === 'def') - (a.type === 'def'))) { // stable: search()'s order inside each kind
    let line = null; let kind = ''; let def = false;
    if (h.type === 'def' && String(h.name).toLowerCase() === want) { line = h.start; kind = h.kind || ''; def = true; }
    else if (h.type === 'text' && h.line && (String(h.snippet).toLowerCase().includes(want) || String(h.snippet).length >= SNIPPET_CUT)) line = h.line;
    if (!line || seen.has(`${h.path}:${line}`)) continue;
    seen.add(`${h.path}:${line}`);
    places.push({ path: h.path, line, kind, ...(def ? { def } : {}) });
  }
  return places;
}

/**
 * Ask the code index for the names, read only, in the repo at `root`. Never throws and never writes.
 * Returns { index_state, hits, paths, paths_total, lookup_ms }: index_state is 'fresh', 'stale' (head moved), 'dirty' (edits not yet
 * indexed), 'stale_file' (every place found is in a file changed since it was indexed), 'no_view', 'no_index', 'error' or 'timeout';
 * only 'fresh' carries hits ([{ name, places: [{ path, line, kind, def? }] }], names
 * with no place left out) and paths (repo relative, the first 20; paths_total counts all).
 * `search` and `now` are test seams.
 */
export async function lookup(root, names, { deadlineMs = TRIAL_SOFT_MS, search, now = Date.now } = {}) {
  const t0 = now();
  const done = (index_state, hits = [], paths = []) => ({ index_state, hits, paths: paths.slice(0, PATHS_MAX), paths_total: paths.length, lookup_ms: now() - t0 });
  const late = () => now() - t0 > deadlineMs;
  let db = null;
  try {
    if (!existsSync(join(indexDir(), 'code.db'))) return done('no_index');
    db = await openIndexRo();
    if (!db) return done('error');
    const r = await loadRepos();
    const view = db.prepare("SELECT view_id, head FROM view WHERE path = ? AND state = 'live'").get(r.normPath(root));
    if (!view) return done('no_view');
    const head = r.readHead(root);
    if (head && view.head && head !== view.head) return done('stale');
    const dirty = join(indexDir(), 'dirty', r.hashId(r.normPath(root)) + '.jsonl');
    if (existsSync(dirty) && statSync(dirty).size > 0) return done('dirty');
    const run = search ?? (await import('../../scripts/lib/code-index/search.mjs')).search;
    const hits = []; const paths = new Set();
    // The dirty list holds only edit-tool writes. sed, a formatter, a checkout or an outside editor leave old line numbers in the
    // index, so a place counts only while its file has the size and mtime it was indexed with.
    const indexed = db.prepare('SELECT size, mtime_ms FROM view_file WHERE view_id = ? AND path = ?');
    const checked = new Map(); let dropped = false;
    const unchanged = (path) => {
      if (!checked.has(path)) {
        let same = false;
        try {
          const was = indexed.get(view.view_id, path); const st = statSync(join(root, path));
          same = !!was && st.size === Number(was.size) && Math.floor(st.mtimeMs) === Number(was.mtime_ms);
        } catch { /* gone */ }
        checked.set(path, same);
      }
      return checked.get(path);
    };
    for (const name of new Set(names)) {
      if (late()) return done('timeout');
      const res = run(db, name, { kind: 'any', scope: 'here', cwd: root, lessons: false, gitGrep: false }); // no synchronous git grep: the time limit could not stop it
      if (!res.ok) return done('error');
      const places = [];
      for (const p of placesOf(name, res.hits)) {
        if (late()) return done('timeout');
        if (unchanged(p.path)) places.push(p); else dropped = true;
      }
      for (const p of places) paths.add(p.path);
      if (places.length) hits.push({ name, places });
    }
    if (late()) return done('timeout');
    if (dropped && !hits.length) return done('stale_file');
    return done('fresh', hits, [...paths]);
  } catch {
    return done('error');
  } finally { closeQuiet(db); }
}

/**
 * The text added next to a served search: up to 3 file:line places per name, at most ANSWER_MAX characters; '' when there is none.
 * The definitions of every name come before any text match, and once the limit has cut a definition no text match is added.
 */
export function answerText(results) {
  let out = ''; let last = null; let defCut = false;
  for (const defs of [true, false]) {
    if (!defs && defCut && out) break;
    for (const r of results ?? []) {
      for (const p of (r.places ?? []).slice(0, PLACES_PER_NAME)) {
        if (!!p.def !== defs) continue;
        const place = `${p.path}:${p.line}${p.kind ? ` (${p.kind})` : ''}`;
        const next = last === r.name ? `, ${place}` : `${out ? '; ' : ANSWER_HEAD}${r.name}: ${place}`;
        if (out.length + next.length > ANSWER_MAX) { defCut ||= defs; break; }
        out += next; last = r.name;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- what the search itself found --

/** The file of one output line (`path:line:text`, `path:text`, or a bare path from -l), or '' when it does not look like one. */
function pathOfLine(line) {
  const m = /^((?:[A-Za-z]:)?[^:]+):/.exec(line);
  const p = m ? m[1] : line;
  return !/\s/.test(p) && !/^\d+(-|$)/.test(p) && /[\\/]|\.[A-Za-z0-9]{1,8}$/.test(p) ? p : '';
}

/**
 * The files the search's own result names: { paths (repo relative, the first 20), total }. Grep: tool_response.filenames or the
 * path:line: lines of its content. Shell: the same lines of stdout. Files outside `root` are left out.
 */
export function grepPaths(tool, response, { root = '', cwd = root } = {}) {
  const seen = new Set();
  const add = (raw) => {
    if (!raw) return;
    const p = String(raw);
    const rel = root ? insideRel(root, resolve(toNative(String(cwd || root)), toNative(p))) : p.replace(/\\/g, '/').replace(/^\.\//, '');
    if (rel) seen.add(rel);
  };
  const text = typeof response === 'string' ? response : (tool === 'Grep' ? response?.content : response?.stdout);
  if (tool === 'Grep' && Array.isArray(response?.filenames)) response.filenames.forEach(add);
  if (typeof text === 'string') for (const l of text.split('\n')) add(pathOfLine(l.replace(/\r$/, '')));
  return { paths: [...seen].slice(0, PATHS_MAX), total: seen.size };
}
