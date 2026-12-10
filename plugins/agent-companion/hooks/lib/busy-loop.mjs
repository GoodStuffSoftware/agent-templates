// Wait-loop guard (0.36.6): a shell loop that waits and re-checks is refused, whatever it checks and however long it sleeps.
// The incident: `until grep -q "<marker>" <dir>/tasks/<id>.output; do :; done` spawned grep about 44 times a second for
// minutes, Defender scanned every start, and the whole shared machine slowed down. A 0.36.4 fix slowed such a loop to one
// pass every 2 s; that is still a process per pass, outside the resource queue. The operator's rule is "no loop watching":
// a wait is ONE blocking call with a timeout, or a harness notification.
//
//   waitLoopDeny(command, shell, { monitor }) -> { kind, count } | null
//
// What is refused (bash and PowerShell, and the Monitor tool's command):
//   1. a `while` / `until` / `do ... while|until` / `for (;;)` loop that contains a sleep (sleep, usleep, Start-Sleep,
//      Thread.Sleep, `timeout N`, a ping delay), whatever it tests;
//   2. a `while` / `until` loop that re-checks outside state with no pause and no blocking call (the busy loop);
//   3. a `while` / `until` loop that pauses or blocks and reads or tests a file, a log, CI or a process;
//   4. a counted `for` (`seq`, `{1..N}`, `for ((;;))`, PowerShell `for (...)`, `foreach ($i in 1..N)`, `1..N | ForEach-Object`)
//      that sleeps and re-checks (a file, output, process, CI or network test, or a `break`), or that re-checks and breaks;
//   5. a `for` over a list of items that sleeps and breaks on such a re-check.
// Each refusal names the one alternative that fits what the loop waits on (hooks/lib/loop-alternatives.mjs).
// Not refused: a `for` over a list of work items, even with a pacing sleep, that does not break on a re-check; `while read`
// streams; compute and counter loops that neither wait nor read outside state; a chain walk (`while ($p) { ...; $p = <parent of $p> }`).
// A Monitor command is refused for any `while` / `until` / `for (;;)` loop that re-checks, pauses, spins or runs forever: Monitor is
// for a stream of events (`tail -f x | grep ...`, `... | while read`), not a loop.
// Not scanned: text inside quotes, `$()` and backticks, a command with a heredoc (whole command), PowerShell
// here-strings (`@'...'@`, `@"..."@`) and comments. Fails open: any error is null.

import { words } from './wait-cap.mjs';
import { HEREDOC_BODY } from './follow-wait.mjs';

const HEREDOC = /(^|[^<])<<-?[ \t]*['"\\]?[A-Za-z_]/;

// ---- pauses and blocking calls (tested on the raw text, so a mention inside a string only makes the guard more cautious) ----
// A sleep: the call that is a wait by itself.
const SLEEP = [
  /(?<![\w$.-])u?sleep(?![\w-])/i, // sleep in any form, usleep, /bin/sleep, PowerShell's `sleep` alias
  /\bstart-sleep\b/i,
  /(?:\.|::)sleep\b/i, // Thread.Sleep, time.sleep(
  /(?<![\w$.-])timeout(?:\.exe)?\s+(?:\/t\b|(?:-\S+\s+(?:[a-z]{3,}\s+)?)*[\d$])/i,
  /(?<![\w$.-])ping(?:\.exe)?\b[^;&|\n]*\s-[nc]\s*\d/i,
];
const PAUSE_COMMON = [
  ...SLEEP,
  /\bwait-(?:job|process|event|debugger)\b/i,
  /\bread-host\b/i,
  /\breadline\b/i,
  /\.(?:wait|waitone)\s*\(/i,
  /\bwaitfor(?:exit|inputidle)\b/i,
  /\s-wait\b/i, // Get-Content -Wait, Start-Process -Wait, Receive-Job -Wait
  /--(?:wait|watch|follow)\b/i,
  /\[console\]::read/i,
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
const hasSleep = (text) => SLEEP.some((r) => r.test(text));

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
      // `for ((;;))` runs until it breaks: a wait loop like `while true`. Every other `for` walks a list or counts:
      // `for` is one of 'counter' (seq, {1..N}, (( )), plain numbers) or 'list' (items), and is judged by its body alone.
      const forever = l.kind === 'for' && /^\s*\(\(\s*[^;()]*;\s*;[^;()]*\)\)\s*[;\n]?\s*$/.test(header);
      if (l.kind === 'select') continue;
      const counted = l.kind === 'for' && !forever && /\(\(|\bseq\b|\bjot\b|\{\s*-?\d+\s*\.\.\s*-?\d+|^\s*\w+\s+in\s+(?:-?\d+\s+)*-?\d+\s*[;\n]*\s*$/.test(header);
      found.push({ kind: l.kind, header, body: src.slice(l.doEnd, w.start), doEnd: l.doEnd, forever, forLoop: l.kind === 'for' && !forever ? (counted ? 'counter' : 'list') : null });
    }
  }
  return found;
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
    if (/\d/.test(c) && !/[\w.$]/.test(src[i - 1] || ' ')) {
      // `1..30 | ForEach-Object { ... }`: a counted loop
      const rm = /^\d+\s*\.\.\s*(?:\d+|\$\w+)\s*\|\s*(?:ForEach-Object|foreach|%)\s*(?:-Process\s*)?\{/i.exec(src.slice(i, i + 80));
      if (rm) {
        const b = i + rm[0].length - 1;
        const bEnd = close(b);
        if (bEnd > 0) found.push({ cond: '', body: src.slice(b + 1, bEnd), forLoop: 'counter' });
      }
    }
    if (/[A-Za-z]/.test(c) && !/[\w-]/.test(src[i - 1] || ' ')) {
      const m = /^(while|do|foreach|for)\b/i.exec(src.slice(i, i + 8));
      if (m && /[;{}(\n|&]/.test(prev)) {
        const kw = m[1].toLowerCase();
        let j = i + kw.length;
        while (/[ \t\r\n]/.test(src[j] || '')) j += 1;
        if ((kw === 'for' || kw === 'foreach') && src[j] === '(') {
          // `for (;;)` has no condition and runs until it breaks: a wait loop. `for (init; cond; step)` counts, `foreach ($i in 1..N)`
          // counts, `foreach ($f in <items>)` walks a list; those three are judged by their body alone.
          const cEnd = close(j);
          const inner = cEnd > 0 ? src.slice(j + 1, cEnd) : '';
          let b = cEnd + 1;
          while (cEnd > 0 && /[ \t\r\n]/.test(src[b] || '')) b += 1;
          const bEnd = cEnd > 0 && src[b] === '{' ? close(b) : -1;
          if (bEnd > 0) {
            const body = src.slice(b + 1, bEnd);
            if (kw === 'foreach') found.push({ cond: '', body, forLoop: /\.\./.test(inner) ? 'counter' : 'list' });
            else {
              const parts = inner.split(';');
              if (parts.length === 3 && !parts[1].trim()) found.push({ cond: '', body, whileLoop: true, forever: true });
              else if (parts.length === 3) found.push({ cond: '', body, forLoop: 'counter' });
            }
          }
        } else if (kw === 'foreach') {
          // `... | foreach { }`: the pipeline alias, not a loop statement
        } else if (kw === 'while' && src[j] === '(') {
          const cEnd = close(j);
          let b = cEnd + 1;
          while (cEnd > 0 && /[ \t\r\n]/.test(src[b] || '')) b += 1;
          if (cEnd > 0 && src[b] === '{') {
            const bEnd = close(b);
            if (bEnd > 0) found.push({ cond: src.slice(j + 1, cEnd), body: src.slice(b + 1, bEnd), whileLoop: true });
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
                if (cEnd > 0) found.push({ cond: src.slice(t + 1, cEnd), body: src.slice(j + 1, bEnd), whileLoop: false });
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

// ---- the verdict ----------------------------------------------------------------------------------------------------------
// What a loop re-checks, by the one alternative that fits (hooks/lib/loop-alternatives.mjs). A re-check that fits none of these
// (a network probe, a `break` on a condition, a sleep around anything) is the 'generic' kind.
const AGENT_PATH = /subagents[\\/]|[\\/]agent-[0-9a-f]{6,}|transcript|\.jsonl\b/i;
// A gh call that changes something (merge, create, rerun ...) is work, not a re-check of CI.
const GH_MUTATION = /^(?:merge|create|close|reopen|edit|comment|review|ready|delete|rerun|cancel|lock|unlock|label|update-branch|checkout)$/;
const PS_CI = /(?<![\w.$:-])gh\b(?![^\n;|]*\b(?:merge|create|close|reopen|edit|comment|review|ready|delete|rerun|cancel|lock|unlock|label|update-branch|checkout)\b)[^\n;|]*?\b(?:run|pr|api|workflow|checks?)\b/i;
const PS_PROCESS = /(?<![\w.$:-])(?:Get-Process|gps|ps|tasklist|pgrep|Wait-Process)(?![\w-])|(?:Get-CimInstance|Get-WmiObject|gwmi)\b[^\n;|]*Win32_Process/i;
const PS_READ = /(?<![\w.$:-])(?:Get-Content|gc|cat|Select-String|sls|tail|head|grep|egrep|rg|wc)(?![\w-])/i;
const PS_TEST = /(?<![\w.$:-])(?:Test-Path|Get-Item|gi|Get-ChildItem|gci|ls|dir|stat|Resolve-Path)(?![\w-])|\[(?:System\.)?IO\.(?:File|Directory)\]::(?:Exists|GetFiles|Get\w+)/i;
const PS_NET = /(?<![\w.$:-])(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm|curl|wget|Test-Connection|Test-NetConnection|ping|nslookup|Resolve-DnsName)(?![\w-])/i;
const PS_BLOCKING_READ = /\breadline\b|\bread-host\b|\[console\]::read/i;
const BASH_READ = new Set(['tail', 'cat', 'head', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'less', 'more']);
const BASH_TEST = new Set(['ls', 'dir', 'stat', 'find']);
const BASH_PROCESS = new Set(['ps', 'pgrep', 'pidof', 'tasklist']);
const BASH_NET = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat', 'ping', 'nslookup', 'dig', 'host', 'telnet']);
const BREAK = /(?<![\w$.-])break(?![\w-])/i;

function bashKind(cmds, raw) {
  const has = (f) => cmds.some(f);
  if (has((x) => x.c === 'gh' && x.rest.some((r) => /^(?:run|pr|api|workflow|checks?)$/.test(r)) && !x.rest.some((r) => GH_MUTATION.test(r)))) return 'ci';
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

// What a loop does: { exempt, kind, net, sleeps, pause, spins, breaks }. A `for` loop is judged by its body alone: its header
// lists the items or counts, and a list built with `ls` or `Get-ChildItem` is not a re-check.
function loopFacts(l, shell) {
  if (shell === 'powershell') {
    if (PS_BLOCKING_READ.test(l.cond)) return { exempt: true };
    const H = scanPs(l.cond);
    const B = scanPs(l.body);
    const t = l.forLoop ? B.text : `${H.text}\n${B.text}`;
    return {
      exempt: false,
      kind: psKind(t, l.forLoop ? l.body : `${l.cond}\n${l.body}`),
      net: PS_NET.test(t),
      sleeps: hasSleep(t),
      pause: hasPause(t, shell),
      spins: l.forLoop ? false : polls(H, B, H.status),
      breaks: BREAK.test(B.text),
    };
  }
  const H = scanBash(l.header);
  const B = scanBash(l.body);
  if (!l.forLoop && H.cmds.some((x) => x.c === 'read' || x.c === 'mapfile' || x.c === 'readarray')) return { exempt: true }; // finite input, and read blocks
  if (!l.forLoop && B.cmds.some((x) => x.c === 'shift') && !hasSleep(B.text)) return { exempt: true }; // an argument-parsing loop consumes its input
  const cmds = l.forLoop ? B.cmds : [...H.cmds, ...B.cmds];
  const t = l.forLoop ? B.text : `${H.text}\n${B.text}`;
  return {
    exempt: false,
    kind: bashKind(cmds, l.forLoop ? l.body : `${l.header}\n${l.body}`),
    net: cmds.some((x) => BASH_NET.has(x.c)),
    sleeps: hasSleep(t),
    pause: hasPause(t, shell),
    spins: l.forLoop ? false : polls(H, B, false),
    breaks: BREAK.test(B.text),
  };
}

// The verdict for one loop: the kind of the deny, or null to let it pass. See the header for the five shapes.
function loopVerdict(l, f, monitor) {
  const recheck = Boolean(f.kind || f.net);
  const generic = f.kind || 'generic';
  if (l.forLoop === 'counter') {
    return (f.sleeps && (recheck || f.breaks)) || (recheck && f.breaks) ? generic : null;
  }
  if (l.forLoop === 'list') return f.sleeps && f.breaks && recheck ? generic : null;
  // while / until / do-while / for (;;)
  if (f.sleeps || (f.spins && !f.pause)) return generic;
  if (f.kind && (f.pause || f.spins || l.forever)) return f.kind;
  if (monitor && (f.pause || f.spins || l.forever)) return generic;
  return null;
}

/** { kind, count } for a command whose loop waits and re-checks (see above), or null. kind: output | ci | process | file | agent | generic. */
export function waitLoopDeny(command, shell = 'bash', { monitor = false, depth = 0 } = {}) {
  try {
    const src = typeof command === 'string' ? command : '';
    if (!src || HEREDOC.test(src) || !/\b(?:while|until|do|for|foreach)\b|\.\.\s*\d*\s*\|/i.test(src)) return null;
    let kind = null;
    let count = 0;
    for (const sh of monitor ? ['bash', 'powershell'] : [shell]) {
      for (const l of sh === 'powershell' ? psLoops(src) : bashLoops(src)) {
        const f = loopFacts(l, sh);
        if (f.exempt) continue;
        const k = loopVerdict(l, f, monitor);
        if (!k) continue;
        count += 1;
        kind = kind || k;
      }
    }
    if (!kind && depth < 2) {
      // The loop inside `bash -c '...'` / `pwsh -Command "..."` is still a loop: `timeout 600 bash -c 'until ...; do sleep 1; done'` is
      // the form this guard's own advice invites. Each quoted program is judged by itself.
      for (const m of src.matchAll(/(?<![\w.$-])((?:ba|z|da|k)?sh|pwsh|powershell)(?:\.exe)?\s+(?:-[\w-]+\s+)*?-(?:c|command)\s+(["'])((?:\\[\s\S]|(?!\2)[\s\S])*)\2/gi)) {
        const inner = waitLoopDeny(m[3], /sh$/i.test(m[1]) && !/^(?:pwsh|powershell)$/i.test(m[1]) ? 'bash' : 'powershell', { monitor, depth: depth + 1 });
        if (inner) return inner;
      }
    }
    return kind ? { kind, count } : null;
  } catch { return null; }
}

/** The option poll_guard_busy_loop: deny (the default; the old value `rewrite` means the same), warn (a note only) or off. */
export function busyLoopMode(v) {
  const s = String(v ?? 'deny').toLowerCase();
  if (s === 'false' || s === '0' || s === 'no' || s === 'none' || s === 'disabled') return 'off';
  return s === 'warn' || s === 'off' ? s : 'deny';
}

// ---- pure timers (0.36.13) ------------------------------------------------------------------------------------------------
// A command that only waits for the clock is not a wait on anything: `sleep infinity`, and a background `sleep N` / `Start-Sleep N`
// (N of 30 s or more) that is the whole command, optionally followed by one echo or one file read. A sleep inside a larger script
// (pacing) never matches: the command must be the sleep, and nothing else but that echo or read.
const TIMER_MIN_SECONDS = 30;
const SLEEP_STAGE = String.raw`(?:timeout(?:\.exe)?\s+(?:-\S+\s+)*\S+\s+)?`;
const INFINITE_SLEEP = new RegExp(String.raw`(?:^|[;&|\n(]\s*)${SLEEP_STAGE}sleep\s+(?:infinity|inf)\s*(?=$|[;&|\n)])`, 'i');
const TIMER_TAIL = String.raw`(?:\s*(?:;|&&)\s*(?:(?:echo|write-host|write-output)\b[^;&|\n]*|(?:cat|type|head|tail|get-content|gc)\s+[^;&|\n]*))?\s*$`;
const BG_SLEEP = new RegExp(String.raw`^\s*(?:start-sleep|sleep)\s+(?:-(?:s|seconds)\s+)?(\d+(?:\.\d+)?)([smhd]?)${TIMER_TAIL}`, 'i');

function timerSeconds(m) {
  const n = Number(m[1]);
  return n * ({ '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase()] || 1);
}

/** { kind: 'timer', count: 1 } for a command that is only a timer (see above), or null. background: the call has run_in_background. */
export function timerWaitDeny(command, shell = 'bash', { background = false } = {}) {
  try {
    const src = typeof command === 'string' ? command : '';
    if (!src || src.length > 2000 || !/sleep/i.test(src)) return null;
    const text = src.replace(HEREDOC_BODY, "$1").replace(/"(?:[^"\\]|\\[\s\S])*"|'[^']*'/g, '""');
    if (INFINITE_SLEEP.test(text)) return { kind: 'timer', count: 1 };
    if (background) {
      const m = BG_SLEEP.exec(text);
      if (m && timerSeconds(m) >= TIMER_MIN_SECONDS) return { kind: 'timer', count: 1 };
    }
    return null;
  } catch { return null; }
}
