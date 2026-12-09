// Busy-loop guard: a polling loop with no pause in its body re-runs its condition as fast as the machine
// allows. The incident: `until grep -q "<marker>" <dir>/tasks/<id>.output; do :; done` spawned grep about 44
// times a second for minutes, Defender scanned every start, and the whole shared machine slowed down.
//
//   busyLoopFix(command, shell, { pauseSeconds, taskPauseSeconds }) -> { command, count, taskOutput, forms } | null
//
// Chosen action: (a), a silent fix-up, not a deny. A pause is inserted at the top of the loop body
// (bash: `do sleep 2;`, PowerShell: `{ Start-Sleep -Seconds 2;`). Why not a deny:
//  - The operator's standing preference is a quiet fix through updatedInput wherever it is safe and unambiguous.
//    The fix is safe only for a loop that polls state outside the shell and never pauses; the rule below keeps it
//    to those, and a loop whose body reads `$?` is left alone because the inserted `sleep` would reset it.
//  - Claude Code's docs (tools reference, Bash tool) say a foreground command that hits its timeout moves to the
//    background "unless the command starts with `sleep`"; they do not forbid `sleep` inside a loop. The harness's own
//    refusal of a leading `sleep N` points agents at an until-loop that sleeps (`until <check>; do sleep 2; done`),
//    so the loop this fix produces is the form the harness itself recommends and does not trip it. The command
//    still starts with `until`/`while`, never with `sleep`.
//  - Agents write the sleepless form to dodge that leading-sleep refusal, so a deny here would send them back into it.
//  - Only one hook's updatedInput survives a call (hooks/lib/dispatch-merge.mjs: the registry row that owns the
//    rewrite for the tool wins, a second rewriter is dropped as a conflict), and bash-tail.mjs is that owner for Bash
//    and PowerShell. So the fix lives in bash-tail's ordered pipeline (step 0a-busy), not in a second handler: the
//    pause, the wait-loop cap, the resource gate and the output tail all land in one updatedInput.
// A loop that reads a background task's own output file (`tasks/<id>.output`) gets a longer pause and a note: the
// completion notice (or Monitor over a sleeping loop) is the right wait, and the poll is the wrong one.
//
// The rule (one rule, both shells). A `while` or `until` loop is flagged when
//   1. it polls state outside the shell: its condition runs an external command or a file or path test (bash:
//      `grep`, `cat`, `ls`, `gh`, `curl`, `[ -f x ]`, `kill -0`; PowerShell: `Test-Path`, `Get-*`, `gh`, `git`, ...), or
//      its condition is constant (`true`, `:`, `$true`) or only reads the status of the last command and its body runs
//      such a command, or the condition tests a variable the body re-reads from outside (`r=$(cat f)`), and
//   2. neither the condition nor the body pauses or blocks: `sleep` in any form (sub-second counts), `Start-Sleep`,
//      `wait`, `read`, `tail -f`, `inotifywait`, `gh ... watch`, `timeout N`, `curl --max-time`, `nc -l`, `ping -n`,
//      `Wait-Job`, `Wait-Process`, `ReadLine`, `Read-Host`, `-Wait`, and the like.
// Left alone: counter and compute loops (the condition only tests shell variables, or tests a variable the body
// advances by arithmetic or a pure command, which is a bounded walk and not a wait), `for` and `select`, `while read`
// loops (read blocks), and any loop whose header or body reads `$?` or PIPESTATUS (bash) or `$?` in the body
// (PowerShell): the inserted pause would change that value. The pause goes at the top of the body, so the loop's
// own exit status and output are those of the original.
// Not scanned: text inside quotes, `$()` and backticks, a command with a heredoc (whole command), PowerShell
// here-strings (`@'...'@`, `@"..."@`) and comments. Fails open: any error is null.

import { words } from './wait-cap.mjs';

const HEREDOC = /(^|[^<])<<-?[ \t]*['"\\]?[A-Za-z_]/;
const TASK_OUTPUT = /tasks[\\/]|\.output\b[^\n]{0,200}tasks/i;

// ---- pauses and blocking calls (tested on the raw text, so a mention inside a string only makes the guard more cautious) ----
const PAUSE_COMMON = [
  /(?<![\w$.-])u?sleep(?![\w-])/i, // sleep in any form, usleep, /bin/sleep, PowerShell's `sleep` alias
  /\bstart-sleep\b/i,
  /(?:\.|::)sleep\b/i, // Thread.Sleep, time.sleep(
  /\bwait-(?:job|process|event|debugger)\b/i,
  /\bread-host\b/i,
  /\breadline\b/i,
  /\.(?:wait|waitone)\s*\(/i,
  /\bwaitfor(?:exit|inputidle)\b/i,
  /\s-wait\b/i, // Get-Content -Wait, Start-Process -Wait, Receive-Job -Wait
  /--(?:wait|watch|follow)\b/i,
  /\[console\]::read/i,
  /(?<![\w$.-])timeout(?:\.exe)?\s+(?:\/t\b|(?:-\S+\s+(?:[a-z]{3,}\s+)?)*[\d$])/i,
  /(?<![\w$.-])ping(?:\.exe)?\b[^;&|\n]*\s-[nc]\s*\d/i,
  /(?<![\w$.-])tail\b[^;&|\n]*\s(?:-[a-z]*f[a-z]*\b|--follow\b)/i,
  /(?<![\w$.-])(?:inotifywait|inotifywatch|fswatch|entr|watchman-wait|socat)(?![\w-])/i,
  /(?<![\w$.-])(?:nc|ncat|netcat)\b[^;&|\n]*\s-[a-z]*l/i, // listening
  /(?<![\w$.-])gh\b[^;&|\n]*\bwatch\b/i,
  /(?<![\w$.-])(?:curl|wget)\b[^;&|\n]*\s(?:--max-time|--connect-timeout|--retry|--timeout|--tries|--waitretry|-m\s*\d|-T\s*\d|-t\s*\d)/i, // a fetch with its own wait
];
const PAUSE_BASH = [
  /(?<![\w$.-])wait(?![\w-])/,
  /(?<![\w$.-])read(?![\w-])/,
];

function hasPause(text, shell) {
  if (PAUSE_COMMON.some((r) => r.test(text))) return true;
  return shell !== 'powershell' && PAUSE_BASH.some((r) => r.test(text));
}

// Whether the loop is a poll of outside state, from what the condition (H) and the body (B) do.
//   H, B: { ext: runs a command or test that reads outside state, vars: Set of names read, assigns: [{ name, state }] }
function polls(H, B, statusCond) {
  const cv = H.vars;
  const state = new Set(B.assigns.filter((a) => a.state).map((a) => a.name));
  const compute = new Set(B.assigns.filter((a) => !a.state).map((a) => a.name));
  const sharesState = [...cv].some((v) => state.has(v));
  const sharesCompute = [...cv].some((v) => compute.has(v));
  if (sharesCompute && !sharesState) return false; // the body advances what the condition tests: a counter or a walk
  if (H.ext) return true;
  if (sharesState) return true;
  if (cv.size === 0 || statusCond) return B.ext; // a constant condition, or the status of a command in the body
  return false; // the condition only tests shell variables
}

// ---- bash -------------------------------------------------------------------------------------------------------
const E = '\u0001E'; // a command substitution that runs an outside command
const P = '\u0001P'; // a command substitution of shell builtins only
const A = '\u0001A'; // arithmetic
const TAG_OPEN = '\u0002'; // after E: the names of the variables the substitution reads, comma-joined, up to TAG_CLOSE
const TAG_CLOSE = '\u0003';
const T = '\u0001T'; // a [[ ]] test

const BUILTINS = new Set([':', 'true', 'false', 'echo', 'printf', 'test', '[', 'let', 'export', 'local', 'declare', 'typeset', 'readonly', 'unset', 'set', 'shift', 'break', 'continue', 'return', 'exit', 'cd', 'pwd', 'read', 'wait', 'trap', 'alias', 'unalias', 'umask', 'getopts', 'mapfile', 'readarray', 'pushd', 'popd', 'dirs', 'jobs', 'fg', 'bg', 'times', 'ulimit', 'shopt', 'kill', 'history', 'help', 'enable', 'builtin']);
const PURE_EXT = new Set(['dirname', 'basename', 'expr', 'seq', 'tr', 'bc', 'rev']);
const FILE_TEST = /(?:^|\s)-(?:[bcdefghkprsuwxGLNOS]|nt|ot|ef)(?=\s|$)/;
const ASSIGN = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?(\+?)=([\s\S]*)$/;
const LEAD = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', 'time']);
const SKIP = new Set(['fi', 'done', 'esac', 'in', 'for', 'select', 'case', 'function']);
const ARITH_WRITE = [/(?:^|[^\w$])([A-Za-z_]\w*)\s*(?:\+\+|--|[-+*/%&|^]?=(?!=))/g, /(?:\+\+|--)\s*([A-Za-z_]\w*)/g];
const RE_VAR = /\$([A-Za-z_]\w*)/y;

// The index of the `)` closing the `(` at i, or -1. Quotes are skipped.
function matchParen(s, i) {
  let d = 0;
  for (let j = i; j < s.length; j += 1) {
    const c = s[j];
    if (c === '\\') { j += 1; continue; }
    if (c === "'") { const k = s.indexOf("'", j + 1); if (k < 0) return -1; j = k; continue; }
    if (c === '"') { j += 1; while (j < s.length && s[j] !== '"') { if (s[j] === '\\') j += 1; j += 1; } continue; }
    if (c === '(') d += 1;
    else if (c === ')') { d -= 1; if (d === 0) return j; }
  }
  return -1;
}

/** What a stretch of bash does: { ext, vars, assigns }. Quoted text is blanked; substitutions are scanned. */
function scanBash(text, depth = 0) {
  const info = { ext: false, vars: new Set(), assigns: [], cmds: [], text: '' };
  const n = text.length;
  const arith = (content) => {
    if (content.includes('$(') || content.includes('`')) info.ext = true;
    for (const m of content.matchAll(/[A-Za-z_]\w*/g)) info.vars.add(m[0]);
    for (const re of ARITH_WRITE) for (const m of content.matchAll(re)) info.assigns.push({ name: m[1], state: false });
  };
  const subst = (inner) => {
    if (depth >= 4) { info.ext = true; return E; }
    const r = scanBash(inner, depth + 1);
    for (const v of r.vars) info.vars.add(v);
    info.cmds.push(...r.cmds);
    if (r.ext) { info.ext = true; return E + TAG_OPEN + [...r.vars].join(',') + TAG_CLOSE; }
    return P;
  };
  let s = '';
  let i = 0;
  // The expansion starting at text[i] ('$' or a backtick): returns its stand-in text and moves i past it.
  const expansion = () => {
    const c = text[i];
    if (c === '`') {
      let j = i + 1;
      while (j < n && text[j] !== '`') { if (text[j] === '\\') j += 1; j += 1; }
      const inner = text.slice(i + 1, j);
      i = Math.min(j + 1, n);
      return subst(inner);
    }
    const nx = text[i + 1];
    if (nx === '(') {
      const close = matchParen(text, i + 1);
      const end = close < 0 ? n - 1 : close;
      if (text[i + 2] === '(') { arith(text.slice(i + 3, Math.max(i + 3, end - 1))); i = end + 1; return A; }
      const inner = text.slice(i + 2, end);
      i = end + 1;
      return subst(inner);
    }
    if (nx === '{') {
      const close = text.indexOf('}', i + 2);
      const end = close < 0 ? n - 1 : close;
      const m = /^[!#]?([A-Za-z_]\w*)/.exec(text.slice(i + 2, end));
      if (m) info.vars.add(m[1]);
      i = end + 1;
      return m ? `$${m[1]}` : '$x';
    }
    RE_VAR.lastIndex = i;
    const m = RE_VAR.exec(text);
    if (m) { info.vars.add(m[1]); i += m[0].length; return m[0]; }
    if (nx !== undefined && /[?#@*!$0-9-]/.test(nx)) { i += 2; return `$${nx}`; }
    i += 1;
    return '$';
  };
  while (i < n) {
    const c = text[i];
    if (c === '\\') { s += ' '; i += 2; continue; }
    if (c === "'") { const k = text.indexOf("'", i + 1); i = k < 0 ? n : k + 1; s += "''"; continue; }
    if (c === '"') {
      i += 1;
      let lit = '';
      while (i < n && text[i] !== '"') {
        const d = text[i];
        if (d === '\\') { i += 2; continue; }
        if (d === '$' || d === '`') { lit += expansion(); continue; }
        i += 1;
      }
      i += 1;
      s += `"${lit}"`;
      continue;
    }
    if (c === '$' || c === '`') { s += expansion(); continue; }
    if (c === '(' && text[i + 1] === '(') {
      const close = matchParen(text, i);
      if (close > i + 2 && text[close - 1] === ')') { arith(text.slice(i + 2, close - 1)); s += ` ${T} `; i = close + 1; continue; }
    }
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(text[i - 1]))) { while (i < n && text[i] !== '\n') i += 1; continue; }
    s += c;
    i += 1;
  }
  s = s.replace(/(?<![\w$])\[\[\s([\s\S]*?)\s\]\]/g, (m, inner) => {
    if (FILE_TEST.test(` ${inner}`)) { info.ext = true; info.cmds.push({ c: '[[', rest: inner.trim().split(/\s+/) }); }
    return ` ${T} `;
  });
  info.text = s;
  // simple commands: split on ; & | newline and subshell parens; a `)` with no `(` ends a case pattern and is dropped
  const segs = [];
  let cur = '';
  let open = 0;
  for (let j = 0; j < s.length; j += 1) {
    const ch = s[j];
    if (ch === '&' && (s[j - 1] === '>' || s[j - 1] === '<' || s[j + 1] === '>')) { cur += ch; continue; }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '\n') { segs.push(cur); cur = ''; continue; }
    if (ch === '(') { segs.push(cur); cur = ''; open += 1; continue; }
    if (ch === ')') { if (open > 0) { open -= 1; segs.push(cur); } cur = ''; continue; }
    if ((ch === '{' || ch === '}') && (j === 0 || /\s/.test(s[j - 1])) && (j + 1 >= s.length || /\s/.test(s[j + 1]))) { segs.push(cur); cur = ''; continue; }
    cur += ch;
  }
  segs.push(cur);
  // An assignment from an outside command is state the loop waits on, unless the value is computed from the variable
  // itself (`p=$(ps -o ppid= -p $p)`): that walks a chain, it does not poll.
  const note = (m) => {
    const rhs = m[3];
    const tag = rhs.includes(TAG_OPEN) ? rhs.slice(rhs.indexOf(TAG_OPEN) + 1, rhs.indexOf(TAG_CLOSE)).split(',') : [];
    const selfRef = tag.includes(m[1]) || new RegExp(`\\$\\{?${m[1]}\\b`).test(rhs);
    info.assigns.push({ name: m[1], state: rhs.includes(E) && !selfRef });
  };
  for (const seg of segs) {
    const w = seg.trim().split(/\s+/).filter(Boolean);
    let k = 0;
    while (k < w.length && LEAD.has(w[k])) k += 1;
    if (k >= w.length || SKIP.has(w[k])) continue;
    for (let m = ASSIGN.exec(w[k] || ''); m; m = ASSIGN.exec(w[k] || '')) { note(m); k += 1; }
    if (k >= w.length) continue;
    while (k < w.length && /^\d*[<>]/.test(w[k])) k += /^\d*[<>]+$/.test(w[k]) ? 2 : 1;
    if (k >= w.length) continue;
    const c = w[k].replace(/^["']+/, '');
    const rest = w.slice(k + 1);
    if (c === T || c === A) continue;
    info.cmds.push({ c: c.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase(), rest });
    if (['export', 'local', 'declare', 'typeset', 'readonly'].includes(c)) { for (const r of rest) { const m = ASSIGN.exec(r); if (m) note(m); } continue; }
    if (c === 'let') { for (const r of rest) arith(r); continue; }
    if (c === '[' || c === 'test') { if (FILE_TEST.test(` ${rest.join(' ')}`)) info.ext = true; continue; }
    if (c === 'kill') { if (rest[0] === '-0') info.ext = true; continue; }
    if (BUILTINS.has(c) || PURE_EXT.has(c)) continue;
    info.ext = true; // an external command, a path, a function or a variable used as a command
  }
  return info;
}

function bashLoops(src) {
  const stack = [];
  const found = [];
  const ws = words(src);
  for (let i = 0; i < ws.length; i += 1) {
    const w = ws[i];
    if (!w.cmd) continue;
    if (w.text === 'while' || w.text === 'until' || w.text === 'for' || w.text === 'select') {
      stack.push({ kind: w.text, start: w.start, headEnd: w.end, doStart: null, doEnd: null });
    } else if (w.text === 'do') {
      const top = stack[stack.length - 1];
      if (top && top.doEnd === null) { top.doStart = w.start; top.doEnd = w.end; }
    } else if (w.text === 'done') {
      const l = stack.pop();
      if (!l || l.doEnd === null) continue;
      const header = src.slice(l.headEnd, l.doStart);
      // `for ((;;))` runs until it breaks: the one `for` that is a wait loop. Every other `for` walks a list or counts.
      const forever = l.kind === 'for' && /^\s*\(\(\s*[^;()]*;\s*;[^;()]*\)\)\s*[;\n]?\s*$/.test(header);
      if (l.kind !== 'while' && l.kind !== 'until' && !forever) continue;
      found.push({ kind: l.kind, header, body: src.slice(l.doEnd, w.start), doEnd: l.doEnd, forever });
    }
  }
  return found;
}

const STATUS_BASH = /\$\?|\$\{\?|PIPESTATUS/;

function bashPolling(l) {
  if (STATUS_BASH.test(l.header) || STATUS_BASH.test(l.body)) return false; // the inserted pause would reset $?
  return polls(scanBash(l.header), scanBash(l.body), false);
}

// ---- PowerShell -------------------------------------------------------------------------------------------------
const PS_EXT = new RegExp(
  '(?<![\\w.$:-])(?:Test-Path|Test-Connection|Test-NetConnection|Select-String|Resolve-DnsName'
  + '|Get-(?!Date\\b|Random\\b|Variable\\b|Location\\b|Host\\b|Member\\b|Culture\\b|Unique\\b|Alias\\b|Command\\b|Help\\b|Verb\\b)[A-Za-z]+'
  + '|Invoke-(?:WebRequest|RestMethod|Sqlcmd)|iwr|irm|gci|gc|gi|gps|gsv|ls|dir|cat|gh|git|curl|wget|grep|findstr|ping|nslookup|netstat|tasklist|docker|kubectl|ssh|stat|pgrep)(?![\\w-])'
  + '|\\[(?:System\\.)?IO\\.(?:File|Directory)\\]::(?:Exists|ReadAll|GetFiles)', 'i');
const PS_AUTO = new Set(['true', 'false', 'null', '_', 'lastexitcode', 'args', 'psitem', 'error', 'input', 'host', 'pid', 'pwd', 'home', 'env', 'this']);

// Index just past the string, comment or here-string starting at i, or i when none starts there.
function skipLiteral(s, i) {
  const c = s[i];
  if (c === '#') { while (i < s.length && s[i] !== '\n') i += 1; return i; }
  if (c === '<' && s[i + 1] === '#') { const e = s.indexOf('#>', i + 2); return e < 0 ? s.length : e + 2; }
  if (c === '@' && (s[i + 1] === "'" || s[i + 1] === '"')) {
    const q = s[i + 1];
    let j = i + 2;
    while (s[j] === ' ' || s[j] === '\t') j += 1;
    if (s[j] === '\r') j += 1;
    if (s[j] !== '\n') return i; // not a here-string
    const e = s.indexOf(`\n${q}@`, j);
    return e < 0 ? s.length : e + 3;
  }
  if (c === "'" || c === '"') {
    let j = i + 1;
    while (j < s.length) {
      if (c === '"' && s[j] === '`') { j += 2; continue; }
      if (s[j] === c) { if (s[j + 1] === c) { j += 2; continue; } return j + 1; }
      j += 1;
    }
    return s.length;
  }
  return i;
}

// Every matching bracket pair in one pass: Map(open offset -> close offset). Strings and comments are skipped.
function bracketPairs(s) {
  const pairs = new Map();
  const stack = [];
  for (let i = 0; i < s.length; i += 1) {
    const k = skipLiteral(s, i);
    if (k !== i) { i = k - 1; continue; }
    const c = s[i];
    if (c === '(' || c === '{') stack.push(i);
    else if (c === ')' || c === '}') {
      const want = c === ')' ? '(' : '{';
      for (let t = stack.length - 1; t >= 0 && t >= stack.length - 64; t -= 1) {
        if (s[stack[t]] === want) { pairs.set(stack[t], i); stack.length = t; break; }
      }
    }
  }
  return pairs;
}

function psLoops(src) {
  const found = [];
  const pairs = bracketPairs(src);
  const close = (o) => (pairs.has(o) ? pairs.get(o) : -1);
  let prev = '\n';
  for (let i = 0; i < src.length; i += 1) {
    const k = skipLiteral(src, i);
    if (k !== i) { i = k - 1; prev = 'x'; continue; }
    const c = src[i];
    if (/[A-Za-z]/.test(c) && !/[\w-]/.test(src[i - 1] || ' ')) {
      const m = /^(while|do|for)\b/i.exec(src.slice(i, i + 6));
      if (m && /[;{}(\n|&]/.test(prev)) {
        const kw = m[1].toLowerCase();
        let j = i + kw.length;
        while (/[ \t\r\n]/.test(src[j] || '')) j += 1;
        if (kw === 'for' && src[j] === '(') {
          // `for (;;)`: no condition, runs until it breaks. A `for` with a condition counts or walks a list: not a wait loop.
          const cEnd = close(j);
          const parts = cEnd > 0 ? src.slice(j + 1, cEnd).split(';') : [];
          let b = cEnd + 1;
          while (cEnd > 0 && /[ \t\r\n]/.test(src[b] || '')) b += 1;
          if (parts.length === 3 && !parts[1].trim() && src[b] === '{') {
            const bEnd = close(b);
            if (bEnd > 0) found.push({ cond: '', body: src.slice(b + 1, bEnd), insertAt: b + 1, whileLoop: true, forever: true });
          }
        } else if (kw === 'while' && src[j] === '(') {
          const cEnd = close(j);
          let b = cEnd + 1;
          while (cEnd > 0 && /[ \t\r\n]/.test(src[b] || '')) b += 1;
          if (cEnd > 0 && src[b] === '{') {
            const bEnd = close(b);
            if (bEnd > 0) found.push({ cond: src.slice(j + 1, cEnd), body: src.slice(b + 1, bEnd), insertAt: b + 1, whileLoop: true });
          }
        } else if (kw === 'do' && src[j] === '{') {
          const bEnd = close(j);
          if (bEnd > 0) {
            let t = bEnd + 1;
            while (/[ \t\r\n]/.test(src[t] || '')) t += 1;
            const tm = /^(until|while)\b/i.exec(src.slice(t, t + 6));
            if (tm) {
              t += tm[1].length;
              while (/[ \t\r\n]/.test(src[t] || '')) t += 1;
              if (src[t] === '(') {
                const cEnd = close(t);
                if (cEnd > 0) found.push({ cond: src.slice(t + 1, cEnd), body: src.slice(j + 1, bEnd), insertAt: j + 1, whileLoop: false });
              }
            }
          }
        }
      }
      // skip the rest of the word
      while (/[\w-]/.test(src[i + 1] || '')) i += 1;
      prev = 'x';
      continue;
    }
    if (!/[ \t\r]/.test(c)) prev = c;
  }
  return found;
}

// The text with string contents and comments blanked; `$name` and `$( )` inside double quotes stay visible.
function psScrub(t, depth = 0) {
  let out = '';
  const n = t.length;
  for (let i = 0; i < n; i += 1) {
    const c = t[i];
    if (c === '<' && t[i + 1] === '#') { const e = t.indexOf('#>', i + 2); i = e < 0 ? n : e + 1; continue; }
    if (c === '#' && (i === 0 || /[\s;{(]/.test(t[i - 1]))) { while (i < n && t[i] !== '\n') i += 1; out += '\n'; continue; }
    if (c === "'") {
      let j = i + 1;
      while (j < n) { if (t[j] === "'") { if (t[j + 1] === "'") { j += 2; continue; } break; } j += 1; }
      i = j;
      out += "''";
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let lit = '';
      while (j < n && t[j] !== '"') {
        if (t[j] === '`') { j += 2; continue; }
        if (t[j] === '$' && t[j + 1] === '(') {
          let d = 0;
          let e = j + 1;
          for (; e < n; e += 1) { if (t[e] === '(') d += 1; else if (t[e] === ')') { d -= 1; if (d === 0) break; } }
          lit += ` ${depth < 4 ? psScrub(t.slice(j + 2, e), depth + 1) : ''} `;
          j = e + 1;
          continue;
        }
        if (t[j] === '$') { const m = /^\$\{?([A-Za-z_]\w*)\}?/.exec(t.slice(j, j + 80)); if (m) { lit += `$${m[1]} `; j += m[0].length; continue; } }
        j += 1;
      }
      i = j;
      out += `"${lit}"`;
      continue;
    }
    out += c;
  }
  return out;
}

function scanPs(raw) {
  const t = psScrub(raw);
  const vars = new Set();
  for (const m of t.matchAll(/\$\{?(?:(?:script|global|local|private):)?([A-Za-z_]\w*)/gi)) {
    const v = m[1].toLowerCase();
    if (!PS_AUTO.has(v)) vars.add(v);
  }
  const assigns = [];
  for (const m of t.matchAll(/\$(?:\w+:)?([A-Za-z_]\w*)\s*(?:\+\+|--)/g)) assigns.push({ name: m[1].toLowerCase(), state: false });
  for (const m of t.matchAll(/(?:\+\+|--)\s*\$(?:\w+:)?([A-Za-z_]\w*)/g)) assigns.push({ name: m[1].toLowerCase(), state: false });
  // A value computed from the variable itself (`$p = (Get-CimInstance ... "ProcessId=$p").ParentProcessId`) walks a chain: not state.
  for (const m of t.matchAll(/\$(?:\w+:)?([A-Za-z_]\w*)\s*([-+*/%]?)=\s*([^\n;]*)/g)) {
    const selfRef = new RegExp(`\\$(?:\\w+:)?\\{?${m[1]}\\b`, 'i').test(m[3]);
    assigns.push({ name: m[1].toLowerCase(), state: m[2] === '' && PS_EXT.test(m[3]) && !selfRef });
  }
  return { ext: PS_EXT.test(t), vars, assigns, status: /\$(?:lastexitcode|\?)/i.test(t), text: t };
}

function psPolling(l) {
  if (/\$\?/.test(l.body) || (/\$\?/.test(l.cond) && !l.body.trim())) return false; // the inserted pause would reset $?
  const H = scanPs(l.cond);
  return polls(H, scanPs(l.body), H.status);
}

// ---- entry ------------------------------------------------------------------------------------------------------

/** The loops that poll with no pause: [{ taskOutput, insertAt }] in source order. Exposed for tests. */
export function busyLoops(command, shell = 'bash') {
  const src = typeof command === 'string' ? command : '';
  if (!src || HEREDOC.test(src)) return [];
  const out = [];
  if (shell === 'powershell') {
    if (!/\b(?:while|do)\b/i.test(src)) return [];
    for (const l of psLoops(src)) {
      if (l.forever) continue; // `for (;;)` is a wait loop for waitLoopDeny only; the pause rewrite leaves it as it was
      if (hasPause(l.cond, shell) || hasPause(l.body, shell) || !psPolling(l)) continue;
      out.push({ taskOutput: TASK_OUTPUT.test(l.cond) || TASK_OUTPUT.test(l.body), insertAt: l.insertAt, form: l.whileLoop ? 'ps-while' : 'ps-do' });
    }
  } else {
    if (!/\b(?:while|until)\b/.test(src)) return [];
    for (const l of bashLoops(src)) {
      if (l.forever || hasPause(l.header, shell) || hasPause(l.body, shell) || !bashPolling(l)) continue;
      out.push({ taskOutput: TASK_OUTPUT.test(l.header) || TASK_OUTPUT.test(l.body), insertAt: l.doEnd, form: l.kind });
    }
  }
  return out;
}

// ---- the deny: a loop that waits on a file, a log, CI or a process (0.36.6) ----------------------------------------------
// The pause above only slows a wait loop down; a loop that re-checks a file, a log, CI or a process is the wrong wait at
// any speed (a process per check, outside the resource queue, scanned by antivirus). So such a loop is refused, whatever
// its sleep, with the one alternative that fits what it waits on (hooks/lib/loop-alternatives.mjs). Which loops:
//   - bash `while` / `until` / `for ((;;))`, PowerShell `while` / `do ... while|until` / `for (;;)`;
//   - the loop's condition or body reads or tests a file, runs `gh run|pr|api`, or checks a process (kinds below);
//   - and it either pauses (any sleep) or spins (the same test as the pause fix: it polls outside state).
// Not refused: `for` loops over a list or a counter, `while read` loops (finite input), counter and compute loops, loops
// with no file read, CI call or process check, and a chain walk (`while ($p) { ...; $p = <parent of $p> }`).
// A Monitor command is refused for any such loop (`monitor: true`), categorised or not: Monitor is for a stream of events,
// not for a loop that re-checks. Fails open: any error is null.
const AGENT_PATH = /subagents[\\/]|[\\/]agent-[0-9a-f]{6,}|transcript|\.jsonl\b/i;
const PS_CI = /(?<![\w.$:-])gh\b[^\n;|]*?\b(?:run|pr|api|workflow|checks?)\b/i;
const PS_PROCESS = /(?<![\w.$:-])(?:Get-Process|gps|ps|tasklist|pgrep|Wait-Process)(?![\w-])|(?:Get-CimInstance|Get-WmiObject|gwmi)\b[^\n;|]*Win32_Process/i;
const PS_READ = /(?<![\w.$:-])(?:Get-Content|gc|cat|Select-String|sls|tail|head|grep|egrep|rg|wc)(?![\w-])/i;
const PS_TEST = /(?<![\w.$:-])(?:Test-Path|Get-Item|gi|Get-ChildItem|gci|ls|dir|stat|Resolve-Path)(?![\w-])|\[(?:System\.)?IO\.(?:File|Directory)\]::(?:Exists|GetFiles|Get\w+)/i;
const PS_BLOCKING_READ = /\breadline\b|\bread-host\b|\[console\]::read/i;
const BASH_READ = new Set(['tail', 'cat', 'head', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'less', 'more']);
const BASH_TEST = new Set(['ls', 'dir', 'stat', 'find']);
const BASH_PROCESS = new Set(['ps', 'pgrep', 'pidof', 'tasklist']);

function bashKind(cmds, raw) {
  const has = (f) => cmds.some(f);
  if (has((x) => x.c === 'gh' && x.rest.some((r) => /^(?:run|pr|api|workflow|checks?)$/.test(r)))) return 'ci';
  if (has((x) => BASH_PROCESS.has(x.c) || (x.c === 'kill' && x.rest[0] === '-0'))) return 'process';
  const reads = has((x) => BASH_READ.has(x.c) || ((x.c === '[' || x.c === 'test' || x.c === '[[') && x.rest.includes('-s')));
  const tests = has((x) => BASH_TEST.has(x.c) || ((x.c === '[' || x.c === 'test' || x.c === '[[') && FILE_TEST.test(` ${x.rest.join(' ')}`)));
  if ((reads || tests) && AGENT_PATH.test(raw)) return 'agent';
  if (reads) return 'output';
  if (tests) return 'file';
  return null;
}

function psKind(t, raw) {
  if (PS_CI.test(t)) return 'ci';
  if (PS_PROCESS.test(t)) return 'process';
  const reads = PS_READ.test(t);
  const tests = PS_TEST.test(t);
  if ((reads || tests) && AGENT_PATH.test(raw)) return 'agent';
  if (reads) return 'output';
  if (tests) return 'file';
  return null;
}

// What a loop does: { exempt, kind, pause, spins }.
function loopFacts(l, shell) {
  if (shell === 'powershell') {
    if (PS_BLOCKING_READ.test(l.cond)) return { exempt: true };
    const H = scanPs(l.cond);
    const B = scanPs(l.body);
    const t = `${H.text}\n${B.text}`;
    return { exempt: false, kind: psKind(t, `${l.cond}\n${l.body}`), pause: hasPause(t, shell), spins: polls(H, B, H.status) };
  }
  const H = scanBash(l.header);
  const B = scanBash(l.body);
  if (H.cmds.some((x) => x.c === 'read' || x.c === 'mapfile' || x.c === 'readarray')) return { exempt: true }; // finite input, and read blocks
  return {
    exempt: false,
    kind: bashKind([...H.cmds, ...B.cmds], `${l.header}\n${l.body}`),
    pause: hasPause(`${H.text}\n${B.text}`, shell),
    spins: polls(H, B, false),
  };
}

/** { kind, count } for a command whose loop waits on something (see above), or null. kind: output | ci | process | file | agent | generic. */
export function waitLoopDeny(command, shell = 'bash', { monitor = false } = {}) {
  try {
    const src = typeof command === 'string' ? command : '';
    if (!src || HEREDOC.test(src) || !/\b(?:while|until|do|for)\b/i.test(src)) return null;
    let kind = null;
    let count = 0;
    for (const sh of monitor ? ['bash', 'powershell'] : [shell]) {
      for (const l of sh === 'powershell' ? psLoops(src) : bashLoops(src)) {
        const f = loopFacts(l, sh);
        if (f.exempt) continue;
        if (monitor ? !(f.kind || f.pause || f.spins || l.forever) : !(f.kind && (f.pause || f.spins || l.forever))) continue;
        count += 1;
        kind = kind || f.kind || 'generic';
      }
    }
    return kind ? { kind, count } : null;
  } catch { return null; }
}

export function busyLoopFix(command, shell = 'bash', { pauseSeconds = 2, taskPauseSeconds = 5 } = {}) {
  try {
    const loops = busyLoops(command, shell);
    if (!loops.length) return null;
    let out = command;
    // Last loop first: each insert only shifts the text after it.
    for (const l of [...loops].sort((a, b) => b.insertAt - a.insertAt)) {
      const n = l.taskOutput ? taskPauseSeconds : pauseSeconds;
      const ins = shell === 'powershell' ? ` Start-Sleep -Seconds ${n};` : ` sleep ${n};`;
      out = out.slice(0, l.insertAt) + ins + out.slice(l.insertAt);
    }
    return { command: out, count: loops.length, taskOutput: loops.some((l) => l.taskOutput), forms: loops.map((l) => l.form) };
  } catch { return null; }
}

export function busyLoopMode(v) {
  const s = String(v ?? 'rewrite').toLowerCase();
  if (s === 'false' || s === '0' || s === 'no' || s === 'none' || s === 'disabled') return 'off';
  return s === 'warn' || s === 'off' ? s : 'rewrite';
}

export const BUSY_LOOP_NOTE = '[agent-companion] That loop polled with no pause, which starts the condition command as fast as the machine allows and loads the whole PC. A pause was added, but a loop that re-checks is the wrong wait at any speed. Run what you wait on with run_in_background and a timeout and act on its completion notice. For something you did not start, end the turn and let its owner wake you, or ask the owner with SendMessage to report when it is done.';
export const BUSY_LOOP_TASK_NOTE = '[agent-companion] That loop read a background task output file with no pause, and a pause was added. Do not poll an output file: run the command that writes it with run_in_background and a timeout; the harness notifies when it exits. Read the output once, after that notice.';
