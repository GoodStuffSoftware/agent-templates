// Resource gate: classify a Bash command as heavy (or not) and say how to run it
// through the machine-wide resource queue (scripts/resource-queue.mjs).
//
// Pure logic, no hook I/O: hooks/bash-tail.mjs calls gateDecision() as the FIRST
// step of its single rewriting step (only one PreToolUse hook's updatedInput
// survives a call, and bash-tail already rewrites), then lets its output tail
// wrap whatever command that step produced. Classes, weights and per-user
// values live in config/resource-rules.json (loaded only when a command
// actually is heavy, so a plain `ls` costs a string scan and nothing else).
// Measured classes and the must-match / must-not-match lists: the 2026-10-17
// heavy-command research (tasks/usage-why-2026-10-06/r-heavy-commands-1017-detail.md).
//
// Rules of the classifier:
//   - a command is split into shell segments (&&, ||, ;, |, &, newline); each
//     segment is classified on its own words, so text inside quotes and heredoc
//     bodies is never a command (`echo "npm ci"`, `git commit -m "run vitest"`);
//   - `bash -c "..."`, `sh -c`, `cmd /c`, `powershell -Command` are looked into;
//   - VAR=x, env, cross-env, time, nohup, nice, command, start /b prefixes are
//     stripped; a segment led by RESOURCE_QUEUE=0 is skipped;
//   - a segment already wrapped (`... resource-queue.mjs run ... --`, ci-budget run)
//     passes through without looking at what is inside it;
//   - agent-templates' own ci-local (and a push in a repo whose pre-push is
//     ci-local) passes through: it holds its own lease.
// Rule of the rewrite: the whole command line goes into the queue, unchanged. The exception is a joined push
// (`git add . && git commit -m x && git push`) of an approved light hook: only its `git push` step is queued, the other steps run
// in the caller's shell. The one edit inside the queued text: a `node --test` segment gets a --test-concurrency flag sized to the lease (withTestConcurrency).
// Known gap: `npm test` whose script is `node --test` has no node word to put it after, so it keeps node's default.
// The PowerShell tool goes through the same classifier (shell 'powershell': backticks and backslashes
// blanked for the scan, `$env:RESOURCE_QUEUE = 0` opts out) and is rewritten into
// `$env:AC_RQ_COMMAND = '<line>'; node <launcher> run --class <id> --label <id> --shell powershell`
// (the line travels in the environment: a Windows PowerShell 5.1 argument loses its double quotes).
// bannedCommand() is separate from the heaviness classes: synthetic load and kill-by-image-name are denied outright.
// Everything fails open: any error here means "not heavy".

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, relative, resolve, isAbsolute, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isCloudSession } from './context.mjs';
import { APPROVED_CLASS, approvedPushClass, entryName, fileKey, lightPushDir, repoKey, submoduleSign, vouch } from './push-approval.mjs';
import { holdDenyMessage } from './release-watch-state.mjs';
import { vitestOwnLimit, commandLineLimit } from './vitest-config.mjs';
import { gpuCommand, gpuOffInText, knownOffDisk, queueStateDir, savedDriveKinds } from '../../scripts/lib/gpu-command.mjs';
export const HEAVY_DENY_PREFIX = 'Heavy command ('; // the deny text starts with it; designed-denies.mjs lists it

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');
export const GATE_MODES = ['rewrite', 'deny', 'hint', 'off'];
export const DEFAULT_GATE_MODE = 'deny';
export const TELEMETRY_STREAM = 'resource-gate.jsonl';
const MAX_DEPTH = 3;

/** The setting, normalised; anything unknown is the shipped default. */
export function gateMode(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return GATE_MODES.includes(v) ? v : DEFAULT_GATE_MODE;
}

/**
 * True when the environment of the hook says "do not queue": opt-out, or a cloud session (one disposable
 * sandbox with no shared box to protect; the rewritten command only looks suspicious to the cloud's own
 * classifier). AC_RESOURCE_LEASE is not such a sign: whatever a leased command leaves behind keeps it, so
 * only `run`, which reads the ledger, can tell whether a live lease still covers the command.
 */
export function gateDisabledByEnv(env = process.env) {
  if (isCloudSession(env)) return true;
  if (String(env.RESOURCE_QUEUE ?? '') === '0') return true;
  return false;
}

// ---------------------------------------------------------------- banned commands

// Empty infinite loops (the busy-loop load generators) and kill-by-process-name. The loops are matched on the
// raw text, so a heredoc that writes a script is caught too; the kills are matched on the scanned command words
// (first word taskkill, an argument /IM), so a grep, an echo or a commit message that only mentions them is not.
const SPIN_FOR = /for\s*\(\s*;\s*;\s*\)\s*(?:\{\s*\}|;)/;
const SPIN_WHILE = /while\s*\(\s*(?:true|1|\$true)\s*\)\s*(\{\s*\}|;)/g;
const ESCAPE_LEAD = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*AC_ALLOW_BANNED=1(?=\s)|^\s*\$env:AC_ALLOW_BANNED\s*=\s*['"]?1\b/;
const BANNED_ESCAPE = 'If this is a false positive, put AC_ALLOW_BANNED=1 at the start of the command (PowerShell: $env:AC_ALLOW_BANNED=1; ...).';

function spinsLoop(c) {
  if (SPIN_FOR.test(c)) return true;
  for (const m of c.matchAll(SPIN_WHILE)) {
    if (m[1] !== ';') return true; // `while (true) {}` can never end a do-while
    if (!/(?:\}|\bdo)\s*$/.test(c.slice(0, m.index))) return true; // `} while (true);` closes an ordinary do-while
  }
  return false;
}

const PS_NAME_FLAG = /^-n(?:a(?:m(?:e)?)?)?$/i;
const PS_ID_FLAG = /^-(?:id|inputobject)$/i;

/** True when one segment's words kill by process name (taskkill /IM or /FI IMAGENAME, Stop-Process -Name, pkill, killall, wmic). */
function killsByName(words, prev) {
  let w = stripPrefix(words).words;
  while (w.length && baseName(w[0]) === 'sudo') w = stripPrefix(w.slice(1)).words;
  if (!w.length) return false;
  const cmd = baseName(w[0]);
  const args = w.slice(1);
  if (cmd === 'taskkill') {
    if (args.some((a) => /^[/-]{1,2}im$/i.test(a))) return true;
    const i = args.findIndex((a) => /^[/-]{1,2}fi$/i.test(a));
    return i >= 0 && /imagename/i.test(args[i + 1] ?? '');
  }
  if (cmd === 'stop-process' || cmd === 'spps') {
    if (args.some((a) => PS_NAME_FLAG.test(a))) return true;
    // `Get-Process chrome | Stop-Process`: the pipe carries a name, not an id
    return args.every((a) => isFlag(a) && !PS_ID_FLAG.test(a)) && !!prev && /^(?:get-process|gps)$/.test(baseName(prev[0] ?? '')) && !prev.slice(1).some((a) => PS_ID_FLAG.test(a) || /^\d+$/.test(a));
  }
  if (cmd === 'pkill' || cmd === 'killall') return !args.some((a) => /^(?:--help|-h|-V|--version)$/.test(a));
  if (cmd === 'wmic') {
    const rest = args.join(' ');
    return /^process\b/i.test(rest) && /\bname\s*(?:=|like)/i.test(rest) && /\b(?:delete|terminate)\b/i.test(rest);
  }
  return false;
}

function killsByNameIn(text, depth = 0) {
  let segs;
  try { segs = scanCommand(text).segments; } catch { return false; }
  let prev = null;
  for (const seg of segs) {
    const words = wordsOf(seg.text);
    if (killsByName(words, prev)) return true;
    prev = stripPrefix(words).words;
    if (depth < MAX_DEPTH && prev.length) { // a shell given a script: look inside, as the classifier does
      const cmd = baseName(prev[0]);
      const args = prev.slice(1);
      let inner = null;
      if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(cmd)) {
        const i = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
        if (i >= 0 && args[i + 1] !== undefined) inner = args[i + 1];
      } else if (cmd === 'cmd') {
        const i = args.findIndex((a) => /^\/{1,2}[ck]$/i.test(a));
        if (i >= 0) inner = args.slice(i + 1).join(' ');
      } else if (cmd === 'powershell' || cmd === 'pwsh') {
        const i = args.findIndex((a) => /^-(?:c|command)$/i.test(a));
        if (i >= 0) inner = args.slice(i + 1).join(' ');
      }
      if (inner !== null && killsByNameIn(inner, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * { rule, text } when the command is banned outright (every gate mode but off, every shell), else null.
 * The one way around it is explicit: AC_ALLOW_BANNED=1 in the hook's environment or leading the command.
 */
export function bannedCommand(command, env = process.env) {
  const c = String(command ?? '');
  if (String(env?.AC_ALLOW_BANNED ?? '') === '1' || ESCAPE_LEAD.test(c)) return null;
  if (spinsLoop(c)) {
    return {
      rule: 'synthetic-load',
      text: `Synthetic load is banned on the shared box: an empty infinite loop (for(;;){} or while(true){}) starves every other session. To test load sensitivity, pin your own process to fewer cores instead (ProcessorAffinity), and run it through the machine-wide resource queue. ${BANNED_ESCAPE}`,
    };
  }
  if (killsByNameIn(c)) {
    return {
      rule: 'kill-by-image-name',
      text: `Killing by process name (taskkill /IM or /FI IMAGENAME, Stop-Process -Name, pkill, killall, wmic ... where name=) kills every process with that name on the shared box, including other sessions' work. Kill by process id instead (taskkill /PID <pid>, or Stop-Process -Id <pid>) after checking the pid is yours. ${BANNED_ESCAPE}`,
    };
  }
  return null;
}

// ---------------------------------------------------------------- lexing

/**
 * Parse the here-document operator whose `<<` is at s[i] the way bash reads its delimiter: optional `-`, blanks, then ONE word that
 * runs to the first unquoted blank, newline or one of ; & | ( ) < >. Quotes ('..', "..") and backslashes are removed from the word;
 * any of them makes it quoted (the body is then not expanded). Returns { word, strip, quoted, end } (end: index after the word), or
 * null when the word is missing or not read with certainty here ($'..' / $".." quoting, a backtick, `$(`, a backslash-newline,
 * an unterminated quote); the caller then treats the line as not understood.
 */
function heredocOp(s, i) {
  let p = i + 2;
  const strip = s[p] === '-';
  if (strip) p += 1;
  while (s[p] === ' ' || s[p] === '\t') p += 1;
  const from = p;
  let word = '';
  let quoted = false;
  for (; p < s.length; p += 1) {
    const c = s[p];
    if (/[ \t\n;&|()<>]/.test(c)) { if (c === '(' && s[p - 1] === '$') return null; break; }
    if (c === "'") {
      const e = s.indexOf("'", p + 1);
      if (e < 0) return null;
      word += s.slice(p + 1, e); quoted = true; p = e; continue;
    }
    if (c === '"') {
      let q = p + 1;
      for (; q < s.length && s[q] !== '"'; q += 1) {
        if (s[q] === '\\' && /[$`"\\]/.test(s[q + 1] ?? '')) q += 1;
        else if (s[q] === '\\' && s[q + 1] === '\n') return null;
        word += s[q];
      }
      if (q >= s.length) return null;
      quoted = true; p = q; continue;
    }
    if (c === '\\') {
      if (p + 1 >= s.length || s[p + 1] === '\n') return null;
      word += s[p + 1]; quoted = true; p += 1; continue;
    }
    if (c === '`' || (c === '$' && (s[p + 1] === "'" || s[p + 1] === '"'))) return null;
    word += c;
  }
  if (p === from) return null;
  return { word, strip, quoted, end: p, unsure: false };
}

/** Does this body line end the here-document h? Bash compares the whole line (`<<-` drops leading tabs only); a line that matches only after dropping a CR is a match here but marks h unsure. */
function terminates(line, h) {
  const t = h.strip ? line.replace(/^\t+/, '') : line;
  if (t === h.word) return true;
  if (t.endsWith('\r') && t.slice(0, -1) === h.word) { h.unsure = true; return true; }
  return false;
}

/**
 * Index of the `)` that closes the `$(` at s[i] (s.length when unbalanced). Quote and
 * heredoc aware: a heredoc body is data (apostrophes, quotes and parentheses in it do
 * not count), so a commit message in `"$(cat <<'EOF' ... EOF)"` never leaks out as commands.
 */
export function skipDollarParen(s, i) {
  let depth = 0;
  const pend = [];
  for (let j = i + 2; j < s.length; j += 1) {
    const c = s[j];
    if (c === '\\') { j += 1; continue; }
    if (c === "'") { const e = s.indexOf("'", j + 1); if (e < 0) return s.length; j = e; continue; }
    if (c === '"') {
      for (j += 1; j < s.length && s[j] !== '"'; j += 1) if (s[j] === '\\') j += 1;
      continue;
    }
    if (c === '<' && s[j + 1] === '<' && s[j + 2] !== '<') {
      const op = heredocOp(s, j);
      if (op) { pend.push(op); j = op.end - 1; continue; }
    }
    if (c === '\n' && pend.length) {
      let p = j + 1;
      while (pend.length) {
        const h = pend.shift();
        while (p < s.length) {
          let e = s.indexOf('\n', p);
          if (e < 0) e = s.length;
          const line = s.slice(p, e);
          p = Math.min(s.length, e + 1);
          if (terminates(line, h)) break;
        }
      }
      j = p - 1;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') { if (depth === 0) return j; depth -= 1; }
  }
  return s.length;
}

/**
 * Split a command into segments with their offsets: [{ start, end, text }], plus
 * the structure flags 'heredoc' and 'group' (parentheses or braces) that make an
 * in-place rewrite unsafe. Quotes, backslashes, comments, $(...) and backticks
 * are skipped as text; heredoc bodies are cut out.
 * `shell` 'powershell' reads it as PowerShell instead (scanPs).
 */
export function scanCommand(command, shell = 'bash') {
  if (shell === 'powershell') return { segments: scanPs(String(command ?? '')), flags: new Set(), heredocs: [] };
  const s = String(command ?? '');
  const segs = [];
  const flags = new Set();
  let start = 0;
  let quote = '';
  const pending = []; // heredoc terminators waiting for the next newline
  const heredocs = []; // { at, word, quoted, from, to }: where the operator is, its delimiter, whether the delimiter is quoted, and the body's span (terminator line included)
  const push = (end) => { const text = s.slice(start, end); if (text.trim()) segs.push({ start, end, text }); };
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    const n = s[i + 1];
    if (quote === "'") { if (c === "'") quote = ''; continue; }
    if (quote === '"') {
      if (c === '\\') { i += 1; continue; }
      if (c === '$' && n === '(') { i = skipDollarParen(s, i); continue; }
      if (c === '"') quote = '';
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '\\') { i += 1; continue; }
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(s[i - 1]))) {
      push(i);
      while (i < s.length && s[i] !== '\n') i += 1;
      start = i; i -= 1; // the newline ends the (empty) segment
      continue;
    }
    if (c === '$' && n === '(') {
      i = skipDollarParen(s, i);
      continue;
    }
    if (c === '`') { const j = s.indexOf('`', i + 1); i = j < 0 ? s.length : j; continue; }
    if (c === '<' && n === '<' && s[i + 2] === '<') { i += 2; continue; } // here-string
    if (c === '<' && n === '<') {
      flags.add('heredoc');
      const op = heredocOp(s, i);
      if (op) { const h = { ...op, at: i, from: -1, to: -1 }; pending.push(h); heredocs.push(h); i = op.end - 1; }
      else { heredocs.push({ at: i, word: null, quoted: false, from: -1, to: -1 }); i += 1; }
      continue;
    }
    if (c === '\n') {
      push(i);
      let j = i + 1;
      while (pending.length) {
        const h = pending.shift();
        h.from = j;
        for (;;) {
          if (j >= s.length) break;
          let e = s.indexOf('\n', j);
          if (e < 0) e = s.length;
          const line = s.slice(j, e);
          j = e + 1;
          if (terminates(line, h)) break;
        }
        h.to = Math.min(j, s.length);
        if (!h.quoted && /\\\n/.test(s.slice(h.from, h.to))) h.unsure = true; // bash joins `\`-newline lines in an unquoted body before comparing
        if (h.strip && h.word.startsWith('\t')) h.unsure = true;
      }
      i = Math.min(j, s.length) - 1;
      start = i + 1;
      continue;
    }
    if (c === '&' && n === '&') { push(i); i += 1; start = i + 1; continue; }
    if (c === '|') { push(i); if (n === '|' || n === '&') i += 1; start = i + 1; continue; }
    if (c === ';') { push(i); start = i + 1; continue; }
    if (c === '&') {
      if (n === '>' || s[i - 1] === '>' || s[i - 1] === '<') continue; // 2>&1, &>file, <&3
      push(i); start = i + 1; continue;
    }
    if (c === '(' || c === ')') { flags.add('group'); push(i); start = i + 1; continue; }
    if (c === '{' || c === '}') {
      if ((i === 0 || /\s/.test(s[i - 1])) && (n === undefined || /\s/.test(n))) { flags.add('group'); push(i); start = i + 1; }
      continue;
    }
  }
  push(s.length);
  return { segments: segs, flags, heredocs };
}

const REDIRECT_ONLY = /^\d*(?:>>?|<|&>>?|>&|<&)$/;
const REDIRECT_JOINED = /^(?:\d*(?:>>?|<|>&|<&)\S+|&>>?\S+)$/;

// PowerShell accepts the curly quotes as quotes. Same length, so offsets still index the original.
const psQuotes = (s) => s.replace(/[\u2018\u2019\u201A\u201B]/g, "'").replace(/[\u201C\u201D\u201E]/g, '"');

// The segments of a PowerShell command, for the guards that look for a command in it. A backslash is an ordinary character and the
// backtick is the escape. `;`, `|`, `&`, line breaks, parentheses and script-block braces separate; $(...) runs also inside "..." and
// @"..."@; '...' , @'...'@ and comments are data; after --% the rest of the line belongs to the same command.
function scanPs(command) {
  const s = psQuotes(command);
  const segs = [];
  // Reads code from `i`; `close` ')' returns at the matching parenthesis. Returns the index it stopped at.
  const read = (i, close, depth) => {
    let start = i;
    let braces = 0;
    const cut = (end, next = end + 1) => { const text = command.slice(start, end); if (text.trim()) segs.push({ start, end, text }); start = next; };
    const sub = (at) => (depth < 20 ? read(at + 2, ')', depth + 1) : s.length); // at: the `$` of `$(`
    // The text from `from` to the terminator is data, except $(...) when it expands.
    const data = (from, isEnd, expands) => {
      let j = from;
      for (; j < s.length && !isEnd(j); j += 1) {
        if (expands && s[j] === '`') j += 1;
        else if (expands && s[j] === '$' && s[j + 1] === '(') j = sub(j);
      }
      return j;
    };
    for (; i < s.length; i += 1) {
      const c = s[i];
      const n = s[i + 1];
      const opens = i === start || /[\s;&|(){},=]/.test(s[i - 1]);
      const here = c === '@' && (n === "'" || n === '"') ? /^[ \t]*\r?\n/.exec(s.slice(i + 2)) : null;
      if (c === '`') i += 1;
      else if (here) i = data(i + 2 + here[0].length, (j) => s[j] === n && s[j + 1] === '@' && (s[j - 1] === '\n' || s[j - 1] === '\r'), n === '"') + 1;
      else if (c === "'") { const e = s.indexOf("'", i + 1); i = e < 0 ? s.length : e; }
      else if (c === '"') i = data(i + 1, (j) => s[j] === '"', true);
      else if (c === '<' && n === '#') { const e = s.indexOf('#>', i + 2); i = e < 0 ? s.length : e + 1; }
      else if (c === '#' && (opens || s[i - 1] === "'" || s[i - 1] === '"')) {
        cut(i);
        while (i + 1 < s.length && s[i + 1] !== '\n' && s[i + 1] !== '\r') i += 1;
        start = i + 1;
      } else if (c === '-' && n === '-' && s[i + 2] === '%' && opens) {
        while (i + 1 < s.length && !/[\r\n|]/.test(s[i + 1])) i += 1;
      } else if (c === '$' && n === '{') { const e = s.indexOf('}', i + 2); i = e < 0 ? s.length : e; }
      else if (c === ';' || c === '|' || c === '&' || c === '\n' || c === '\r') cut(i);
      else if (c === '(') { cut(i); i = depth < 20 ? read(i + 1, ')', depth + 1) : s.length; start = i + 1; }
      else if (c === ')') { if (close) break; cut(i); }
      else if (c === '{') { braces += 1; cut(i); }
      else if (c === '}' && braces) { braces -= 1; cut(i); }
    }
    cut(Math.min(i, s.length));
    return i;
  };
  read(0, '', 0);
  return segs;
}

// The words of a PowerShell segment: a word that starts with a quote ends at the closing quote (a doubled quote is one literal quote),
// a quote inside a bare word joins it, and after --% only blanks and double quotes count.
function psWords(text) {
  const s = psQuotes(String(text));
  const out = [];
  let w = '';
  let has = false;
  let quote = '';
  let led = false; // this word started with a quote
  let raw = false; // after --%
  const end = () => { if (has) { out.push(w); if (w === '--%') raw = true; } w = ''; has = false; led = false; };
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quote) {
      if (c === '`' && quote === '"') { w += s[i + 1] ?? ''; i += 1; }
      else if (c !== quote) w += c;
      else if (s[i + 1] === quote) { w += c; i += 1; }
      else { quote = ''; if (led) end(); }
      continue;
    }
    if (/\s/.test(c)) end();
    else if (!raw && c === '<' && s[i + 1] === '#') { end(); const e = s.indexOf('#>', i + 2); i = e < 0 ? s.length : e + 1; }
    else if (raw) { if (c !== '"') { w += c; has = true; } }
    else if (c === '`') { const x = s[i + 1]; i += 1; if (x === '\r' || x === '\n' || x === undefined) end(); else { w += x; has = true; } }
    else if (c === "'" || c === '"') {
      if (w === '.' && !out.length) end(); // .'git' is the dot operator and then a string
      led = !has; quote = c; has = true;
    } else { w += c; has = true; }
  }
  end();
  return out;
}

/**
 * The unquoted words of a segment, redirections removed. `exact` reads bash's backslashes as bash does (the push-delete
 * guard): a backslash-newline is a line continuation, and inside "..." a backslash escapes only `\`, `"`, `$`, a backtick or
 * a newline. Without it every backslash outside '...' is dropped, which the other guards rely on.
 */
export function wordsOf(text, shell = 'bash', { exact = false } = {}) {
  if (shell === 'powershell') return dropRedirects(psWords(text));
  const s = String(text);
  const out = [];
  let w = '';
  let has = false;
  let quote = '';
  const end = () => { if (has) out.push(w); w = ''; has = false; };
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quote === "'") { if (c === "'") quote = ''; else w += c; continue; }
    if (quote === '"') {
      if (exact && c === '\\' && s[i + 1] === '\n') { i += 1; continue; }
      if (c === '\\' && i + 1 < s.length && (!exact || '\\"$`'.includes(s[i + 1]))) { w += s[i + 1]; i += 1; continue; }
      if (c === '"') quote = ''; else w += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; has = true; continue; }
    if (exact && c === '\\' && s[i + 1] === '\n') { i += 1; continue; }
    if (c === '\\' && i + 1 < s.length) { w += s[i + 1]; has = true; i += 1; continue; }
    if (/\s/.test(c)) { end(); continue; }
    w += c; has = true;
  }
  end();
  return dropRedirects(out);
}

function dropRedirects(out) {
  const words = [];
  for (let i = 0; i < out.length; i += 1) {
    if (REDIRECT_ONLY.test(out[i])) { i += 1; continue; }
    if (REDIRECT_JOINED.test(out[i])) continue;
    words.push(out[i]);
  }
  return words;
}

const baseName = (w) => String(w).replace(/\\/g, '/').split('/').pop().replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
const isFlag = (w) => /^-/.test(w);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);

/** Strip what can sit before the real command. Returns { words, optOut }. */
export function stripPrefix(words) {
  let w = words.slice();
  let optOut = false;
  for (let guard = 0; guard < 20 && w.length; guard += 1) {
    const b = baseName(w[0]);
    if (ASSIGN.test(w[0])) { if (/^RESOURCE_QUEUE=0$/.test(w[0])) optOut = true; w = w.slice(1); continue; }
    if (KEYWORDS.has(w[0])) { w = w.slice(1); continue; }
    if (b === 'env' || b === 'cross-env' || b === 'cross-env-shell') {
      w = w.slice(1);
      while (w.length && (isFlag(w[0]) || ASSIGN.test(w[0]))) { if (w[0] === 'RESOURCE_QUEUE=0') optOut = true; w = w.slice(1); }
      continue;
    }
    if (b === 'time' || b === 'nohup' || b === 'command' || b === 'nice' || b === 'exec') { w = w.slice(1); continue; }
    if (b === 'timeout' && w.length > 2) { w = w.slice(isFlag(w[1]) ? 3 : 2); continue; }
    if (b === 'start' && w.length > 1 && /^\/{1,2}[a-z]/i.test(w[1])) { w = w.slice(1); while (w.length && /^\/{1,2}[a-z]/i.test(w[0])) w = w.slice(1); continue; }
    break;
  }
  return { words: w, optOut };
}

// ---------------------------------------------------------------- context (fs seams)

function defaultCtx(cwd) {
  return { cwd: cwd || process.cwd(), exists: existsSync, read: (f) => readFileSync(f, 'utf8'), stat: (f) => { const st = statSync(f); return { isFile: st.isFile(), size: st.size }; } };
}

function findUp(ctx, name, from = ctx.cwd) {
  let dir = resolve(from);
  for (let i = 0; i < 8; i += 1) {
    if (ctx.exists(join(dir, name))) return join(dir, name);
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** { found, scripts } for the nearest package.json at or above cwd. */
function packageScripts(ctx) {
  const f = findUp(ctx, 'package.json');
  if (!f) return { found: false, scripts: {} };
  try {
    const j = JSON.parse(ctx.read(f));
    return { found: true, scripts: j && typeof j.scripts === 'object' && j.scripts ? j.scripts : {} };
  } catch { return { found: true, scripts: {} }; }
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// ---------------------------------------------------------------- classification

const TEST_MARK = /\.(?:test|spec)\.[cm]?[jt]sx?$|\.(?:test|spec)\./i;
const SHELL_GLOB = /[*?[\]{}]|\$\(|`/; // a wildcard or a substitution that expands to many files
const NODE_TEST_MANY_FILES = 8; // `node --test` over this many named files counts as a suite
const FILE_EXT = /\.[a-z0-9]{1,5}$/i;
const VITEST_VALUE_FLAGS = new Set(['-t', '--testNamePattern', '--reporter', '--outputFile', '--config', '-c', '--root', '-r', '--project', '--pool', '--shard',
  '--dir', '--environment', '--mode', '--maxWorkers', '--minWorkers', '--exclude', '--retry', '--bail', '--silent', '--logHeapUsage', '--testTimeout', '--hookTimeout']);
const PLAYWRIGHT_VALUE_FLAGS = new Set(['--project', '-p', '--reporter', '--config', '-c', '--grep', '-g', '--grep-invert', '--workers', '-j', '--retries', '--timeout', '--shard', '--output', '--max-failures']);

/** Positional (non-flag) tokens of args, skipping the values of known value flags. `--` itself is dropped. */
function positionals(args, valueFlags) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') continue;
    if (isFlag(a)) { if (!a.includes('=') && valueFlags.has(a)) i += 1; continue; }
    out.push(a);
  }
  return out;
}

const hasAny = (args, flags) => args.some((a) => flags.includes(a.split('=')[0]));

function vitestClass(args) {
  if (hasAny(args, ['--help', '-h', '--version', '--watch', '-w', '--ui', '--related', '--changed', '--shard', '-t', '--testNamePattern', '--typecheck'])) return null;
  const pos = positionals(args, VITEST_VALUE_FLAGS);
  const sub = pos[0];
  if (sub && ['list', 'init', 'related', 'bench', 'dev', 'watch', 'typecheck'].includes(sub)) return null;
  const rest = sub === 'run' ? pos.slice(1) : pos;
  if (!rest.length) return 'vitest-full';
  // Any positional is a filter. A directory-looking path still boots many files (medium); a file or substring is targeted.
  if (rest.every((p) => TEST_MARK.test(p) || (!/[\\/]/.test(p) && FILE_EXT.test(p)))) return null;
  if (rest.some((p) => /[\\/]/.test(p) && !TEST_MARK.test(p) && !FILE_EXT.test(p))) return 'vitest-dir';
  return null;
}

function e2eClass(args, valueFlags) {
  if (hasAny(args, ['--list', '--help', '-h', '--version', '-V', '--version'])) return null;
  const pos = positionals(args, valueFlags);
  return pos.length ? 'e2e-spec' : 'e2e';
}

/** tool name and its args for a runner invoked through npx / pnpm exec / yarn / npm exec, or the command itself. */
function peel(words) {
  const cmd = baseName(words[0]);
  let args = words.slice(1);
  if (cmd === 'npx' || cmd === 'pnpx' || cmd === 'bunx') {
    while (args.length && isFlag(args[0])) args = args.slice(args[0] === '-p' || args[0] === '--package' ? 2 : 1);
    return args.length ? { tool: baseName(args[0]), args: args.slice(1), raw: args[0] } : null;
  }
  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun') {
    let a = args;
    while (a.length && isFlag(a[0]) && a[0] !== '--') a = a.slice(1);
    const verb = a[0];
    if (verb === 'exec' || verb === 'dlx' || verb === 'x') {
      let r = a.slice(1);
      while (r.length && (isFlag(r[0]) || r[0] === '--')) r = r.slice(1);
      return r.length ? { tool: baseName(r[0]), args: r.slice(1), raw: r[0] } : null;
    }
    if (verb && cmd !== 'npm' && ['vitest', 'playwright', 'eslint', 'tsc', 'vue-tsc', 'biome'].includes(baseName(verb))) {
      return { tool: baseName(verb), args: a.slice(1), raw: verb };
    }
    return null;
  }
  return { tool: cmd, args, raw: words[0] };
}

function lintClass(tool, args) {
  if (hasAny(args, ['--version', '-v', '--help', '-h', '-V', '--init', '--print-config', '--list-files-only'])) return null;
  if (tool === 'biome') {
    const verb = args.find((a) => !isFlag(a));
    return verb === 'check' || verb === 'lint' ? 'lint' : null;
  }
  if (tool === 'eslint') {
    const pos = positionals(args, new Set(['--ext', '--config', '-c', '--format', '-f', '--rulesdir', '--parser', '--plugin', '--rule', '--cache-location', '--output-file', '-o', '--max-warnings', '--resolve-plugins-relative-to', '--ignore-pattern']));
    if (pos.length && pos.every((p) => /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i.test(p))) return null; // single files are quick
  }
  return 'lint';
}

function gradleClass(args) {
  const first = args.find((a) => !isFlag(a));
  if (hasAny(args, ['--version', '-v', '--help', '-h', '--stop', '--status'])) return null;
  if (first === undefined && !args.length) return null;
  if (first && ['tasks', 'help', 'projects', 'properties', 'dependencies', 'wrapper'].includes(first)) return null;
  return 'gradle';
}

const HELP_FLAGS = ['--help', '-h', '--version', '-v', '-V', '-version', '-help', '-?'];

/** mvn / mvnw / mvnd: any goal is a build; version and help are not. */
function mavenClass(args) {
  if (hasAny(args, HELP_FLAGS)) return null;
  return args.some((a) => !isFlag(a)) ? 'gradle' : null;
}

function cargoClass(args) {
  if (hasAny(args, HELP_FLAGS)) return null;
  const verb = args.find((a) => !isFlag(a) && !a.startsWith('+'));
  if (verb === 'test' || verb === 't' || verb === 'nextest') return 'test-suite';
  if (['build', 'b', 'check', 'c', 'clippy', 'bench', 'doc', 'install', 'rustc', 'fix'].includes(verb)) return 'build';
  return null;
}

function dotnetClass(args) {
  if (hasAny(args, HELP_FLAGS) || args.includes('-?')) return null;
  const verb = args.find((a) => !isFlag(a));
  if (verb === 'test' || verb === 'vstest') return 'test-suite';
  if (['build', 'publish', 'msbuild', 'pack', 'restore', 'clean'].includes(verb)) return verb === 'clean' ? null : 'build';
  return null;
}

function goClass(args) {
  if (hasAny(args, HELP_FLAGS)) return null;
  const verb = args.find((a) => !isFlag(a));
  if (verb === 'test') return 'test-suite';
  if (verb === 'build' || verb === 'install' || verb === 'vet') return 'build';
  return null;
}

const PYTEST_VALUE_FLAGS = new Set(['-k', '-m', '-n', '-p', '-c', '-o', '--maxfail', '--durations', '--junitxml', '--rootdir', '--tb', '--cov', '--cov-report', '--ignore', '--deselect', '--basetemp', '--log-level']);
function pytestClass(args) {
  if (hasAny(args, ['--help', '-h', '--version', '--collect-only', '--co', '--fixtures', '--markers'])) return null;
  const pos = positionals(args, PYTEST_VALUE_FLAGS);
  // A named test file or node id is a targeted run; no argument or a directory is the suite.
  if (pos.length && pos.every((p) => /::/.test(p) || /\.py$/i.test(p))) return null;
  return 'test-suite';
}

function jestClass(args) {
  if (hasAny(args, ['--findRelatedTests', '--onlyChanged', '-o', '--listTests', '--showConfig', '--init', '--clearCache'])) return null;
  const c = vitestClass(args.filter((a) => !/^--(?:testPathPattern|testNamePattern)=/.test(a)));
  return c;
}

function dockerClass(tool, args) {
  if (hasAny(args, ['--help', '-h', '--version', '-v'])) return null;
  let a = args.slice();
  const valued = new Set(['-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory', '-H', '--host', '--context', '-c']);
  const verbs = [];
  for (let i = 0; i < a.length; i += 1) {
    if (isFlag(a[i])) { if (valued.has(a[i])) i += 1; continue; }
    verbs.push(a[i]);
    if (verbs.length === 2) break;
  }
  const [v0, v1] = verbs;
  // `up` stays attached until stopped (a service, not a build) unless it is detached or told to exit.
  const upBounded = hasAny(a, ['-d', '--detach', '--wait', '--abort-on-container-exit', '--abort-on-container-failure', '--exit-code-from']);
  if (tool === 'docker-compose') return (v0 === 'up' && upBounded) || v0 === 'build' ? 'build' : null;
  if (v0 === 'build') return 'build';
  if (v0 === 'buildx') return v1 === 'build' || v1 === 'bake' ? 'build' : null;
  if (v0 === 'compose') return (v1 === 'up' && upBounded) || v1 === 'build' ? 'build' : null;
  return null;
}

function bundlerClass(tool, args) {
  if (hasAny(args, HELP_FLAGS)) return null;
  if (hasAny(args, ['--watch', '-w'])) return null; // a watcher runs until stopped
  const verb = args.find((a) => !isFlag(a));
  if (tool === 'webpack') return verb === undefined || verb === 'build' ? (args.includes('serve') ? null : 'build') : null;
  if (verb === 'build') return 'build';
  if ((tool === 'nuxt' || tool === 'nuxi') && (verb === 'generate' || verb === 'prepare')) return verb === 'generate' ? 'build' : null;
  return null;
}

function installClass(pm, args) {
  const flagsOnly = (a) => a.every((x) => isFlag(x));
  if (hasAny(args, ['-g', '--global', '--help', '-h', '--version'])) return null;
  if (pm === 'npm') {
    const verb = args.find((a) => !isFlag(a));
    if (verb === 'ci') return 'install';
    if (verb === 'install' || verb === 'i') return flagsOnly(args.slice(args.indexOf(verb) + 1)) ? 'install' : null;
    return null;
  }
  if (pm === 'pnpm') {
    const verb = args.find((a) => !isFlag(a));
    if (verb === 'install' || verb === 'i') return flagsOnly(args.slice(args.indexOf(verb) + 1)) ? 'install' : null;
    return null;
  }
  if (pm === 'yarn') {
    const verb = args.find((a) => !isFlag(a));
    if (verb === undefined || verb === 'install') return flagsOnly(args.slice(verb === undefined ? 0 : args.indexOf(verb) + 1)) ? 'install' : null;
    return null;
  }
  return null;
}

/**
 * The pre-push hook git would run for a push from `cwd`: { repo (the main checkout folder, or null), base (the tree the hook runs from), hookFile },
 * or null when there is none. `hooksPath` is a `-c core.hooksPath=` value.
 */
export function resolvePrePushHook(ctx, cwd, hooksPath = null) {
  const root = findUp(ctx, '.git', cwd);
  const base = root ? dirname(root) : cwd;
  const gitDir = root ? commonGitDir(ctx, root) : null;
  // When core.hooksPath is set, git runs only that folder: no fallback to the usual hook folders.
  let setPath = hooksPath;
  if (!setPath && gitDir) setPath = configHooksPath(ctx, gitDir);
  const candidates = setPath
    ? [isAbsolute(setPath) ? setPath : resolve(base, setPath)]
    : [join(base, '.husky'), join(base, '.githooks'), join(gitDir ?? join(base, '.git'), 'hooks')];
  const hookDir = candidates.find((d) => ctx.exists(join(d, 'pre-push')));
  if (!hookDir) return null;
  let hookFile = join(hookDir, 'pre-push');
  // husky v9: core.hooksPath is `.husky/_`, whose pre-push is a stub that runs `.husky/pre-push` only if it exists.
  if (huskyShim(ctx, hookDir, hookFile)) {
    hookFile = join(dirname(hookDir), 'pre-push');
    if (!ctx.exists(hookFile)) return null;
  }
  return { repo: gitDir ? dirname(gitDir) : null, base, hookFile };
}

/** The main checkout folder and the tree for a folder inside a repository, or null. */
export function repoOf(ctx, dir) {
  const root = findUp(ctx, '.git', dir);
  if (!root) return null;
  const gitDir = commonGitDir(ctx, root);
  return { repo: dirname(gitDir), base: dirname(root) };
}

// Hooks a push can start in a repository: its own pre-push and reference-transaction, and, for a push to the same repository, the receiving side's.
const START_HOOKS = new Set(['pre-push', 'reference-transaction', 'pre-receive', 'update', 'proc-receive', 'post-receive', 'post-update', 'push-to-checkout']);
const startsHook = (name) => !/\.sample$/i.test(name) && START_HOOKS.has(name.replace(/\.[^.]*$/, '').toLowerCase());
const gitEnv = (ctx) => ({ ...process.env, ...(ctx.env ?? {}) });
const gitOpts = (ctx, cwd) => ({ cwd, encoding: 'utf8', windowsHide: true, timeout: 3000, env: gitEnv(ctx), stdio: ['ignore', 'pipe', 'ignore'] });

/**
 * The pre-push hook git itself would run for a push from `dir`: { repo, base, hookFile, starts }, or null (no hook, or git could not say).
 * `starts` lists every file git may start for the push: the files in the hooks folder named for a hook a push can run (any extension,
 * not `.sample`; one `readdir`, no scanning) and, for husky's stub, also `h` and the parent hook. One call, `rev-parse --path-format=absolute
 * --git-path hooks`, run in the command's own folder, so includes, worktree config, global config and the environment all count.
 * No window, three seconds at most. Only for a repository with an approval entry; the guess in resolvePrePushHook covers the rest.
 */
export function gitPrePushHook(ctx, dir, run = spawnSync) {
  try {
    const where = repoOf(ctx, dir);
    if (!where) return null;
    const r = run('git', ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], gitOpts(ctx, dir));
    if (r.error || r.status !== 0) return null;
    const lines = String(r.stdout ?? '').split(/\r?\n/).filter((l) => l.trim());
    if (lines.length !== 1) return null;
    // An absolute answer is real: put it back on the lexical tree the command named (a link inside the tree must keep working).
    let hookDir = resolve(dir, lines[0].trim());
    for (const root of [where.base, where.repo]) {
      const rel = relative(realpathSync.native(root), hookDir);
      if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) { hookDir = join(root, rel); break; }
    }
    let hookFile = join(hookDir, 'pre-push');
    if (!ctx.exists(hookFile)) return null;
    // A folder named like a hook (pre-push.d) is not a start file; a link to a file, or an entry that cannot be read, still is.
    const isFolder = (n) => { try { return statSync(join(hookDir, n)).isDirectory(); } catch { return false; } };
    const starts = readdirSync(hookDir).filter((n) => startsHook(n) && !isFolder(n)).map((n) => join(hookDir, n));
    if (huskyShim(ctx, hookDir, hookFile)) {
      const h = join(hookDir, 'h');
      hookFile = join(dirname(hookDir), 'pre-push');
      if (!ctx.exists(h) || !ctx.exists(hookFile)) return null;
      starts.push(h, hookFile);
    }
    return { repo: where.repo, base: where.base, hookFile, starts };
  } catch { return null; }
}

const GIT_TREE_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE'];
/** True when the environment sets a variable that moves git's tree (names ignore case on Windows). */
const treeEnvSet = (ctx) => { const env = gitEnv(ctx); const win = process.platform === 'win32'; return Object.keys(env).some((n) => env[n] !== undefined && GIT_TREE_ENV.includes(win ? n.toUpperCase() : n)); };

/**
 * True when git, run in `dir`, uses `base` as its work tree and the git dir `base`'s `.git` names: the tree the push check read is the
 * tree the push uses. A second short call, made only for a push that would otherwise be light. Any doubt or error is false (push-gate).
 */
export function sameTree(ctx, dir, base, run = spawnSync) {
  try {
    if (treeEnvSet(ctx)) return false;
    const r = run('git', ['rev-parse', '--show-toplevel', '--absolute-git-dir'], gitOpts(ctx, dir));
    if (r.error || r.status !== 0) return false;
    const lines = String(r.stdout ?? '').split(/\r?\n/).filter((l) => l.trim());
    if (lines.length !== 2) return false;
    const real = (p) => { const x = realpathSync.native(resolve(p)); return process.platform === 'win32' ? x.toLowerCase() : x; };
    const dotGit = join(base, '.git');
    const m = statSync(dotGit).isFile() ? /^gitdir:\s*(.+?)\s*$/m.exec(String(ctx.read(dotGit))) : null;
    const own = statSync(dotGit).isFile() ? (m ? resolve(base, m[1]) : null) : dotGit;
    return own !== null && real(lines[0].trim()) === real(base) && real(lines[1].trim()) === real(own);
  } catch { return false; }
}

// Settings that make a push run more than the files read: submodule recursion (also for a gitlink with no .gitmodules), hooks defined in git config, a custom receive program.
const ROUTE_CONFIG = '^(push\\.recursesubmodules|submodule\\.recurse|hook\\..+|remote\\..+\\.(receivepack|vcs))$';
/** True unless git says (exit 1, no output) that none of those settings exists; any other answer, an error or a timeout counts as set. */
function routeConfigSet(ctx, dir, run = spawnSync) {
  try {
    const r = run('git', ['config', '--get-regexp', ROUTE_CONFIG], gitOpts(ctx, dir));
    return !(!r.error && r.status === 1 && !String(r.stdout ?? '').trim());
  } catch { return true; }
}

/**
 * The class a push from `dir` takes under the approval entry for its repository, or null when the repository has none (then no git
 * call is made). { class, stale? }: light only when every condition holds, in this order: no tree variables in the environment, git names
 * the hooks folder (call 1) and every file it starts is approved and matches, no submodule sign, git uses the tree that was read (call 2),
 * no setting that adds a route (call 3). Anything else is push-gate, with `stale` saying why. `entry` replaces the stored entry (the note
 * asks what an approval written now would do).
 */
export function pushDecision(ctx, rules, dir, { entry = null, read, run = spawnSync } = {}) {
  try {
    const where = repoOf(ctx, dir);
    if (!where) return null;
    const repo = toSlash(where.repo);
    const use = entry ? { ...rules, pushGate: { ...rules?.pushGate, repos: { [repo]: entry } } } : rules;
    if (entryName(use, where.repo) === undefined) return null;
    const gate = (reason, more = {}) => ({ class: 'push-gate', stale: { repo, reason, files: [], ...more } });
    if (treeEnvSet(ctx)) return gate('untraceable');
    const real = gitPrePushHook(ctx, dir, run);
    if (!real) return gate('untraceable');
    const sub = submoduleSign(ctx.exists, ctx.read, real.repo, real.base);
    if (sub) return gate('gitmodules', sub);
    const d = approvedPushClass(use, real, { read });
    if (d.class === 'push-gate') return d;
    if (!sameTree(ctx, dir, real.base, run)) return gate('untraceable');
    return routeConfigSet(ctx, dir, run) ? gate('config') : d;
  } catch { return null; }
}

/**
 * The entry `resource-queue.mjs push-light <repo> <names>` would write for the main checkout `repo`, or throws a plain message. The approve
 * command writes what this returns, and the note asks it, so the two cannot disagree. `names`: files as keys relative to `repo`.
 */
export function wouldApprove(ctx, rules, repo, names, run = spawnSync) {
  if (boxOf(rules, APPROVED_CLASS) < 1) throw new Error(`the rules have no ${APPROVED_CLASS} class with a box of 1 or more`);
  if (treeEnvSet(ctx)) throw new Error('the environment sets GIT_DIR, GIT_WORK_TREE or another variable that moves git\'s tree');
  if (submoduleSign(ctx.exists, ctx.read, repo, repo)) throw new Error(`${toSlash(repo)} has submodules (a .gitmodules file or a modules folder in .git); a push may run their hooks`);
  const hook = gitPrePushHook(ctx, repo, run);
  if (!hook) throw new Error(`git reports no pre-push hook in ${toSlash(repo)} (or could not be asked)`);
  if (!sameTree(ctx, repo, repo, run)) throw new Error(`git does not use ${toSlash(repo)} as its own work tree from there (a core.worktree setting)`);
  if (routeConfigSet(ctx, repo, run)) throw new Error('git config sets push.recurseSubmodules, submodule.recurse, a hook.* command or a receive program (or git could not be asked)');
  const where = { base: repo, repo };
  const missing = hook.starts.map((s) => fileKey(s, where) ?? (() => { throw new Error(`a file git would start for a push (${toSlash(s)}) lies outside the repository`); })()).filter((k) => !names.includes(k));
  if (missing.length) throw new Error(`git would run ${missing.join(', ')} for a push from ${toSlash(repo)}, and ${missing.length > 1 ? 'they are' : 'it is'} not among your files; add ${missing.length > 1 ? 'them' : 'it'}`);
  const files = {};
  for (const k of names) files[k] = vouch(repo, k, { read: ctx.read });
  return { class: APPROVED_CLASS, files };
}

/** `git push` that will run a heavy pre-push hook. Returns { class: 'push-gate', push } (see approvedPushClass), 'push-gate:self-leasing', 'ci-local' (passes) or null. */
function pushClass(words, ctx) {
  const args = words.slice(1);
  let cwd = ctx.cwd;
  let hooksPath = null;
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '-c' && args[i + 1]) { const m = /^core\.hookspath=(.*)$/i.exec(args[i + 1]); if (m) hooksPath = m[1]; i += 2; continue; }
    if (a === '-C' && args[i + 1]) { cwd = isAbsolute(args[i + 1]) ? args[i + 1] : resolve(cwd, args[i + 1]); i += 2; continue; }
    if (isFlag(a)) { i += 1; continue; }
    break;
  }
  if (args[i] !== 'push') return null;
  const rest = args.slice(i + 1);
  // --no-verify skips the pre-push hook, so nothing heavy runs.
  if (hasAny(rest, ['--dry-run', '-n', '--delete', '-d', '--help', '--no-verify'])) return null;
  const refs = rest.filter((a) => !isFlag(a));
  if (rest.includes('--tags') && refs.length <= 1) return null; // tags only (the remote name is the one positional)
  const found = resolvePrePushHook(ctx, cwd, hooksPath);
  if (!found) return null;
  const { base, hookFile } = found;
  // agent-templates: the pre-push hook is ci-local, which holds its own lease.
  if (ctx.exists(join(base, 'scripts', 'ci-local.mjs'))) return 'ci-local';
  if (lightPrePushHook(ctx, hookFile)) return null;
  if (selfLeasingPrePushHook(ctx, hookFile)) return 'push-gate:self-leasing';
  return { class: 'push-gate', push: found };
}

/** True for husky v9's generated stub: a hook folder named `_`, or a body that only sources `<dir>/h`. */
function huskyShim(ctx, hookDir, file) {
  if (basename(hookDir) === '_') return true;
  try {
    const lines = String(ctx.read(file) ?? '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    return lines.length > 0 && lines.every((l) => /^\.\s+.*\/h["']?$/.test(l));
  } catch { return false; }
}

/** The common git dir for a `.git` entry: the folder itself, or, for a worktree's `.git` file, the dir its `gitdir:` and `commondir` name. */
function commonGitDir(ctx, dotGit) {
  let text = '';
  try { text = String(ctx.read(dotGit) ?? ''); } catch { return dotGit; } // a folder cannot be read as a file
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!m) return dotGit;
  const own = isAbsolute(m[1]) ? m[1] : resolve(dirname(dotGit), m[1]);
  try {
    const c = String(ctx.read(join(own, 'commondir')) ?? '').trim();
    if (c) return isAbsolute(c) ? c : resolve(own, c);
  } catch { /* no commondir file: the gitdir is the common dir */ }
  return own;
}

/** `core.hooksPath` from the common git dir's config file, or null. */
function configHooksPath(ctx, gitDir) {
  let text;
  try { text = String(ctx.read(join(gitDir, 'config')) ?? ''); } catch { return null; }
  let inCore = false;
  for (const raw of text.split(/\r?\n/)) {
    const sec = /^\s*\[([^\]\s]+)[^\]]*\]/.exec(raw);
    if (sec) { inCore = sec[1].toLowerCase() === 'core'; continue; }
    const kv = inCore && /^\s*hookspath\s*=\s*(.*?)\s*$/i.exec(raw);
    if (kv && kv[1]) return kv[1].replace(/^"(.*)"$/, '$1');
  }
  return null;
}

/** True when the pre-push hook file itself calls the resource queue, so it leases each heavy step on its own. */
export function selfLeasingPrePushHook(ctx, file) {
  try { return /resource-queue/.test(String(ctx.read(file) ?? '').split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n')); } catch { return false; }
}

/**
 * True when a pre-push hook is known to be light: it has at least one command line
 * and every command line is git-lfs, echo, printf, true, `:` or exit (husky's
 * `. _/husky.sh` prelude is neutral). An unreadable, empty or unknown hook is
 * treated as heavy.
 */
export function lightPrePushHook(ctx, file) {
  let text;
  try { text = String(ctx.read(file) ?? ''); } catch { return false; }
  let commands = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^(?:\.|source)\s+.*husky\.sh["']?$/.test(line)) continue;
    if (/^(?:git[ -]lfs\b|command\s+-v\s+git-lfs\b|echo\b|printf\b|true\b|:(?:\s|$)|exit\s+\d+\s*$)/.test(line)) { commands += 1; continue; }
    return false;
  }
  return commands > 0;
}

/**
 * Classify one command's words. Returns { class } for a heavy command,
 * { pass: 'wrapped' | 'ci-local' } for one that must go through untouched, or null.
 * `ctx` has cwd/exists/read. `depth` bounds the look inside `bash -c`.
 */
export function classifyWords(rawWords, ctx, depth = 0) {
  const r = classifyWordsBase(rawWords, ctx, depth);
  if (r && (r.pass || r.gpu)) return r;
  // A command that loads the graphics card also gets the `gpu` slot; one that is not heavy otherwise is queued as class `gpu`.
  let g = null;
  try {
    const { words, optOut } = stripPrefix(rawWords);
    if (!optOut && words.length) g = gpuCommand(words, { rawWords, cwd: ctx.cwd, read: ctx.read, stat: ctx.stat, textOff: ctx.gpuOff === true, platform: ctx.platform, driveKind: ctx.driveKind });
  } catch { g = null; }
  if (!g || !g.gpu) return r;
  return r ? { ...r, gpu: true, gpuWhy: g.why } : { class: 'gpu', gpu: true, gpuWhy: g.why };
}

function classifyWordsBase(rawWords, ctx, depth = 0) {
  const { words, optOut } = stripPrefix(rawWords);
  if (optOut || !words.length) return optOut ? { pass: 'opt-out' } : null;
  const cmd = baseName(words[0]);
  const args = words.slice(1);

  // Already in the queue (or in ci-budget's run wrapper): never look inside.
  const scriptArg = cmd === 'node' ? args.find((a) => !isFlag(a)) : words[0];
  const scriptBase = scriptArg ? baseName(scriptArg).replace(/\.mjs$/, '') : '';
  if (scriptBase === 'resource-queue' || scriptBase === 'ci-budget') {
    const after = cmd === 'node' ? args.slice(args.indexOf(scriptArg) + 1) : args;
    if (after[0] === 'run') return { pass: 'wrapped' };
  }
  if (cmd === 'node' && scriptBase === 'ci-local') return { pass: 'ci-local' };

  // A shell given a script: look inside.
  if (depth < MAX_DEPTH) {
    let inner = null;
    if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(cmd)) {
      const i = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
      if (i >= 0 && args[i + 1] !== undefined) inner = args[i + 1];
    } else if (cmd === 'cmd') {
      const i = args.findIndex((a) => /^\/{1,2}[ck]$/i.test(a));
      if (i >= 0) inner = args.slice(i + 1).join(' ');
    } else if (cmd === 'powershell' || cmd === 'pwsh') {
      const i = args.findIndex((a) => /^-(?:c|command)$/i.test(a));
      if (i >= 0) inner = args.slice(i + 1).join(' ');
    }
    if (inner !== null) {
      const found = classifyText(inner, ctx, depth + 1);
      // Self-leasing only when every heavy step inside is (a self-leasing push beside a browser run still leaves the run unqueued otherwise);
      // otherwise the self-leasing steps do not count towards the heaviest class.
      const allSelf = found.heavy.length > 0 && found.heavy.every((h) => h.selfLeasing);
      const counted = allSelf ? found.heavy : found.heavy.filter((h) => !h.selfLeasing);
      const heavy = counted[0];
      // `alts`: every class found inside; the gate takes the heaviest by box once it has the rules (the plain form does the same).
      const innerGpu = found.heavy.find((h) => h.gpu);
      if (heavy) return { class: heavy.class, inner: true, ...(innerGpu ? { gpu: true, gpuWhy: innerGpu.gpuWhy } : {}), ...(found.heavy.length > 1 ? { alts: counted.map((h) => h.class) } : {}), ...(allSelf ? { selfLeasing: true } : {}), ...(heavy.push && found.heavy.length === 1 ? { push: heavy.push } : {}) };
      return found.passed.length ? { pass: found.passed[0] } : null;
    }
  }

  const p = peel(words);
  if (!p) {
    // package-manager verbs and scripts
    return classifyPackageManager(cmd, args, ctx, depth);
  }
  const { tool, args: targs } = p;
  if (tool === 'npm' || tool === 'pnpm' || tool === 'yarn') return classifyPackageManager(tool, targs, ctx, depth);
  if (tool === 'playwright') {
    return targs[0] === 'test' ? (e2eClass(targs.slice(1), PLAYWRIGHT_VALUE_FLAGS) ? { class: e2eClass(targs.slice(1), PLAYWRIGHT_VALUE_FLAGS) } : null) : null;
  }
  if (tool === 'vitest') { const c = vitestClass(targs); return c ? { class: c } : null; }
  if (tool === 'eslint' || tool === 'tsc' || tool === 'vue-tsc' || tool === 'biome') { const c = lintClass(tool, targs); return c ? { class: c } : null; }
  if (tool === 'emulator') {
    return targs.some((a) => a.startsWith('@')) || targs.includes('-avd') ? { class: 'emulator' } : null;
  }
  if (tool === 'gradlew' || tool === 'gradle') { const c = gradleClass(targs); return c ? { class: c } : null; }
  if (tool === 'mvn' || tool === 'mvnw' || tool === 'mvnd') { const c = mavenClass(targs); return c ? { class: c } : null; }
  if (tool === 'xcodebuild') return hasAny(targs, ['-version', '-help', '-usage', '-showsdks', '-list', '-showbuildsettings', '-showdestinations', '-checkfirstlaunchstatus', '-license']) ? null : { class: 'build' };
  if (tool === 'cargo') { const c = cargoClass(targs); return c ? { class: c } : null; }
  if (tool === 'dotnet') { const c = dotnetClass(targs); return c ? { class: c } : null; }
  if (tool === 'msbuild') return hasAny(targs, ['-version', '/version', '-help', '/help', '-?', '/?']) ? null : { class: 'build' };
  if (tool === 'go') { const c = goClass(targs); return c ? { class: c } : null; }
  if (tool === 'pytest' || tool === 'py.test') { const c = pytestClass(targs); return c ? { class: c } : null; }
  if (tool === 'python' || tool === 'python3' || tool === 'py') {
    const m = targs.indexOf('-m');
    if (m >= 0 && targs[m + 1] === 'pytest') { const c = pytestClass(targs.slice(m + 2)); return c ? { class: c } : null; }
    return null;
  }
  if (tool === 'jest') { const c = jestClass(targs); return c ? { class: c } : null; }
  if (tool === 'docker' || tool === 'docker-compose' || tool === 'podman') { const c = dockerClass(tool, targs); return c ? { class: c } : null; }
  if (tool === 'vite' || tool === 'quasar' || tool === 'nuxt' || tool === 'nuxi' || tool === 'next' || tool === 'webpack') {
    const c = bundlerClass(tool, targs); return c ? { class: c } : null;
  }
  if (tool === 'firebase') {
    return /^emulators:(?:start|exec)$/.test(targs.find((a) => !isFlag(a)) ?? '') ? { class: 'fs-emulator' } : null;
  }
  if (tool === 'cap') return ['sync', 'build', 'run'].includes(targs[0]) ? { class: 'gradle' } : null;
  if (tool === 'git') { const c = pushClass(words, ctx); return c === 'ci-local' ? { pass: 'ci-local' } : c === 'push-gate:self-leasing' ? { class: 'push-gate', selfLeasing: true } : c ? (typeof c === 'string' ? { class: c } : c) : null; }
  if (tool === 'node') {
    if (targs.includes('--test')) {
      const files = positionals(targs, new Set(['--test-concurrency', '--test-name-pattern', '--test-reporter', '--import', '--require', '-r', '--test-reporter-destination']));
      // Targeted = a few named test files. A glob (`tests/*.test.mjs` ends in `.test.mjs` too, but is the whole suite),
      // a directory, or a long file list is a full run.
      const targeted = files.length > 0 && files.length < NODE_TEST_MANY_FILES && files.every((f) => TEST_MARK.test(f) && !SHELL_GLOB.test(f));
      return targeted ? null : { class: 'node-test-full' };
    }
    const script = targs.find((a) => !isFlag(a));
    if (script && /(?:^|\/)scripts\/run-(?:test-e2e|affected-e2e)\.mjs$/.test(script.replace(/\\/g, '/'))) {
      const c = e2eClass(targs.slice(targs.indexOf(script) + 1), new Set());
      return c ? { class: c } : null;
    }
    return null;
  }
  return null;
}

function classifyPackageManager(pm, args, ctx, depth) {
  if (pm !== 'npm' && pm !== 'pnpm' && pm !== 'yarn' && pm !== 'bun') return null;
  let a = args;
  while (a.length && isFlag(a[0])) a = a.slice(1);
  let verb = a[0];
  let after = a.slice(1);
  let script = null;
  if (verb === 'run' || verb === 'run-script') {
    script = after[0]; after = after.slice(1);
  } else if (verb === 'test' || verb === 't' || verb === 'tst') {
    script = 'test';
  } else if (pm !== 'npm' && verb && !['install', 'i', 'add', 'ci', 'exec', 'dlx', 'x', 'remove', 'rm', 'update', 'up', 'upgrade', 'link', 'init', 'create', 'info', 'list', 'ls', 'why', 'config', 'cache', 'store', 'view', 'outdated', 'audit', 'pack', 'publish', 'login', 'logout', 'whoami'].includes(verb)) {
    script = verb;
  }
  if (script === null) {
    const c = installClass(pm, args);
    return c ? { class: c } : null;
  }
  // e2e scripts
  if (/^(?:test:)?e2e(?::(?!install$|report$|show-report$|codegen$|open$|ui$|debug$)[\w:.-]+)?$/.test(script)) {
    const c = e2eClass(after, new Set());
    return c ? { class: c } : null;
  }
  if (/^(?:build:apk\S*|android\S*|cap:(?:sync|build)\S*)$/.test(script)) return { class: 'gradle' };
  if (/^(?:lint|typecheck|type-check|check)$/.test(script)) return { class: 'lint' };
  if (/^build(?::(?!watch$|dev$|stub$)[\w-]+)*$/.test(script)) {
    // `npm run build -- --watch` (or -w after the --) is a watcher; before the -- npm reads -w as a workspace
    const dd = after.indexOf('--');
    return hasAny(after, ['--watch']) || (dd >= 0 && hasAny(after.slice(dd + 1), ['-w'])) ? null : { class: 'build' };
  }
  if (/^test(?::unit|:ci|:coverage)?$/.test(script)) return resolveTestScript(script, after, ctx, depth);
  return null;
}

function resolveTestScript(script, after, ctx, depth) {
  const { found, scripts } = packageScripts(ctx);
  const extra = after.filter((x) => x !== '--');
  const body = typeof scripts[script] === 'string' ? scripts[script] : null;
  const asVitest = () => { const c = vitestClass(extra); return c ? { class: c } : null; };
  if (body !== null && depth < MAX_DEPTH) {
    const found2 = classifyText(`${body} ${extra.map(shq).join(' ')}`, ctx, depth + 1);
    if (found2.heavy[0]) return { class: found2.heavy[0].class };
    if (found2.passed.length) return { pass: found2.passed[0] };
    // A runner we classify by name (vitest, playwright) already answered above; only an unnamed one is a full run.
    return /\b(?:jest|mocha|ava|tap|karma|cypress)\b/.test(body) && !/\b(?:vitest|playwright)\b/.test(body) ? asVitest() : null;
  }
  if (!found) return asVitest(); // no package.json to read: `npm test` is a full run
  return null;
}

/**
 * True when the segment `segs[k]` runs in the background of the line: a lone `&` ends it, or ends a `|`, `&&` or `||` list it belongs to
 * (also behind a closing `)`). The shell returns at once for such a step, so a lease taken around the line would end at once too.
 * Not when a later step of the line is `wait`: the line then holds until the job ends, so `python train.py & wait` is a foreground job
 * (the queue wrapper goes in front of the `&`, and `wait` waits for the wrapper).
 */
export function backgrounded(command, segs, k) {
  const s = String(command ?? '');
  for (let i = k; i < segs.length; i += 1) {
    let rest = s.slice(segs[i].end);
    if (rest[0] === ')') rest = rest.replace(/^\)\s*/, '');
    if (/^&(?!&)/.test(rest)) return !segs.slice(i + 1).some((g) => /^wait(?:\s|$)/.test(g.text.trimStart()));
    if (!/^(?:\|&?|&&|\|\|)/.test(rest)) return false;
  }
  return false;
}

/**
 * Classify a whole command. Returns { heavy: [{ class, start, end }], passed: [reason], flags }.
 * `start`/`end` index the original command string.
 */
export function classifyText(command, ctx, depth = 0) {
  const out = { heavy: [], passed: [], flags: new Set() };
  let scanned;
  try { scanned = scanCommand(command); } catch { return out; }
  out.flags = scanned.flags;
  if (depth === 0 && ctx.gpuOff === undefined) ctx = { ...ctx, gpuOff: gpuOffInText(command) };
  for (const [k, seg] of scanned.segments.entries()) {
    let r = null;
    // After a lone leading `cd <dir> &&` the segment runs in <dir>: judge it there (a start folder that is no repository must not hide it).
    const dir = depth === 0 ? segmentDir(command, seg.start, ctx.cwd, 'bash', ctx.exists, ctx) : ctx.cwd;
    const here = dir && dir !== ctx.cwd ? { ...ctx, cwd: dir } : ctx;
    try { r = classifyWords(wordsOf(seg.text), here, depth); } catch { r = null; }
    if (!r) continue;
    if (r.pass) { out.passed.push(r.pass); continue; }
    // A card job sent to the background inside the command would end its lease at once while it runs on: the graphics card is not asked for.
    if (r.gpu && backgrounded(command, scanned.segments, k)) { if (r.class === 'gpu') continue; const { gpu: _g, gpuWhy: _w, ...rest } = r; r = rest; }
    if (r.class) out.heavy.push({ class: r.class, start: seg.start, end: seg.end, ...(r.alts ? { alts: r.alts } : {}), ...(r.selfLeasing ? { selfLeasing: true } : {}), ...(r.push ? { push: r.push } : {}), ...(r.gpu ? { gpu: true, gpuWhy: r.gpuWhy } : {}) });
  }
  return out;
}

/** Classify with the real file system. */
export function classifyCommand(command, { cwd, exists, read, stat, shell = 'bash', env = process.env, platform, driveKind } = {}) {
  const ctx = defaultCtx(cwd);
  ctx.platform = platform;
  ctx.driveKind = driveKind ?? savedDriveKinds(queueStateDir(env)); // Windows: only a drive the queue saved as a fixed disk is read; the file is read on the first question
  if (exists) ctx.exists = exists;
  if (read) { ctx.read = read; ctx.stat = stat; } // a pretend read has no real file to stat
  return classifyText(shell === 'powershell' ? psScanText(command) : command, ctx, 0);
}

/**
 * PowerShell text for the scanner (same length, so offsets still index the original): the backtick is
 * PowerShell's escape and a backslash is a path separator, neither is bash's.
 */
export function psScanText(command) {
  // A backtick before a line break continues the line: blank both, so the scanner sees one command.
  return String(command ?? '')
    .replace(/`\r?\n/g, (m) => ' '.repeat(m.length))
    .replace(/[`\\]/g, (c) => (c === '\\' ? '/' : ' '));
}

// ---------------------------------------------------------------- rewriting

/**
 * The shell text that runs `text` under the queue as class `cls`. `--shell bash`
 * makes the queue run the text, byte for byte, with `bash -c 'eval "$AC_RQ_COMMAND"'`
 * (the text travels in that environment variable, so no second quoting layer and
 * no Windows command-line parsing touches it).
 */
const psq = (s) => `'${String(s).replace(/(['\u2018\u2019\u201A\u201B])/g, '$1$1')}'`;

/** The PowerShell text that runs `text` under the queue as class `cls` (see the header). */
export function wrapSegmentPs(text, cls, launcher, { gpu = false } = {}) {
  return `$env:AC_RQ_COMMAND = ${psq(text)}; node ${psq(launcher)} run --class ${cls}${gpu && cls !== 'gpu' ? ' --resource gpu' : ''} --label ${cls} --shell powershell`;
}

export function wrapSegment(text, cls, launcher, { checkPush = false, gpu = false } = {}) {
  // Git Bash rewrites an argument it takes for a POSIX path before node sees it: one that
  // starts with / or -, or whose first word is NAME=/... (`/usr/bin/x` arrives as
  // `C:/Program Files/Git/usr/bin/x`). A leading newline stops that and is a blank line to eval.
  const body = /^[/-]|^\S*=/.test(text) ? `\n${text}` : text;
  // `--check-push` needs a queue script that knows it: the copy beside this hook, not the stable launcher (which starts the newest
  // installed copy, possibly older than this hook during an install). A version mismatch must not fail a push.
  const withCheck = checkPush && cls === APPROVED_CLASS;
  const script = withCheck ? toSlash(join(SCRIPTS, 'resource-queue.mjs')) : launcher;
  return `node ${shq(script)} run --class ${cls}${gpu && cls !== 'gpu' ? ' --resource gpu' : ''} --label ${cls} --shell bash${withCheck ? ' --check-push' : ''} -- ${shq(body)}`;
}

// Test runners that take a concurrency flag, by class id, and where it goes. Under a lease of box N a runner that
// defaults to every core but one (`node --test`: 31 workers on a 32-core machine) would measure far above its box.
const NODE_TEST_VALUE_FLAGS = new Set(['--import', '--require', '-r', '--test-reporter', '--test-reporter-destination', '--test-name-pattern', '--test-skip-pattern']);

/** Words of `text` with their offsets and whether any quoting touched them; null when a quote is left open. */
function rawTokens(text, ps) {
  const out = []; let start = -1; let quote = ''; let quoted = false;
  const esc = ps ? '`' : '\\'; // PowerShell's escape is the backtick; a backslash there is a path separator
  const close = (i) => { if (start >= 0) out.push({ raw: text.slice(start, i), start, end: i, quoted }); start = -1; quoted = false; };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && c === esc) i += 1;
      continue;
    }
    if (/\s/.test(c)) { close(i); continue; }
    if (start < 0) start = i;
    if (c === "'" || c === '"') { quote = c; quoted = true; } else if (c === esc) { quoted = true; i += 1; }
  }
  if (quote) return null;
  close(text.length);
  return out;
}

/**
 * `text` (one heavy `node --test` segment) with a concurrency flag right after `--test`, so the runner uses the box its
 * lease declared instead of every core but one. The value is read where the command runs: the queue puts the declared
 * box in $AC_RESOURCE_BOX, and `fallbackBox` stands in when it is not there (an older queue, or a lease held further up).
 * Untouched (same string) when the segment sets a concurrency already, when `--test` is not a plain node option in front
 * of the first non-option word, when anything before it is quoted or unbalanced, or when no box size is known.
 */
export function withTestConcurrency(text, shell = 'bash', fallbackBox = 0) {
  const body = String(text);
  const box = Math.trunc(Number(fallbackBox));
  if (!(box > 0)) return body;
  const ps = shell === 'powershell';
  const toks = rawTokens(body, ps);
  if (!toks) return body;
  if (toks.some((t) => /^["']?--test-concurrency(?:=|["']?$)/.test(t.raw))) return body;
  const n = toks.findIndex((t) => !t.quoted && baseName(t.raw) === 'node');
  if (n < 0) return body;
  for (let i = n + 1; i < toks.length; i += 1) {
    const t = toks[i];
    if (t.quoted || !isFlag(t.raw)) return body;
    if (t.raw === '--test') {
      // shell 'cmd' (cmd.exe cannot expand ${VAR:-n}): the resolved number goes in as plain text.
      const value = ps ? `$(if ($env:AC_RESOURCE_BOX) { $env:AC_RESOURCE_BOX } else { ${box} })` : shell === 'cmd' ? String(box) : `"\${AC_RESOURCE_BOX:-${box}}"`;
      return `${body.slice(0, t.end)} --test-concurrency=${value}${body.slice(t.end)}`;
    }
    if (NODE_TEST_VALUE_FLAGS.has(t.raw)) i += 1;
  }
  return body;
}

/**
 * The argv form of withTestConcurrency: `argv` (`node ... --test ...`, one word per element) with
 * `--test-concurrency=<box>` right after `--test`. Argv words need no quoting. The same array comes back when a
 * concurrency is already set, `--test` is not a node option in front of the first non-option word, or no box is known.
 */
export function withTestConcurrencyArgv(argv, box = 0) {
  const n = Math.trunc(Number(box));
  if (!Array.isArray(argv) || !(n > 0)) return argv;
  if (argv.some((w) => /^--test-concurrency(?:=|$)/.test(String(w)))) return argv;
  if (!argv.length || baseName(argv[0]) !== 'node') return argv;
  for (let i = 1; i < argv.length; i += 1) {
    const w = String(argv[i]);
    if (!isFlag(w)) return argv;
    if (w === '--test') return [...argv.slice(0, i + 1), `--test-concurrency=${n}`, ...argv.slice(i + 1)];
    if (NODE_TEST_VALUE_FLAGS.has(w)) i += 1;
  }
  return argv;
}

// ---- vitest worker cap (cpu.testWorkers) ----
const VITEST_WORKERS_ENV = 'AC_TEST_WORKERS';
const VITEST_OTHER_COMMANDS = new Set(['watch', 'dev', 'bench', 'benchmark', 'related', 'list', 'init', 'typecheck', 'doctor']);
const VITEST_NPX = new Set(['npx', 'pnpx', 'bunx']);
const VITEST_PM = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const unq = (w) => String(w).replace(/^["']|["']$/g, '');

/**
 * Where a plain `vitest` run's own options start in `ws` (words of one command, quotes still on): { at } is the index the
 * flag goes after (the `vitest` word, or `run` when that follows). Null when the command is not a plain vitest run, or
 * when it already fixes its workers, turns file parallelism off, watches, benchmarks or debugs. With `ctx`
 * ({ cwd, env, exists, read }) it also looks at the project's own vitest config (vitest-config.mjs): a config with its own
 * limit, a minimum, a browser run, a workspace, or one it cannot follow means no flag. Without `ctx` only the command line counts.
 */
function vitestFlagSite(ws, ctx = null) {
  let i = 0;
  while (i < ws.length && ASSIGN.test(ws[i])) {
    if (/^["']?VITEST_(?:MIN|MAX)_(?:WORKERS|THREADS|FORKS)=/.test(ws[i])) return null;
    i += 1;
  }
  if (i >= ws.length) return null;
  const b = baseName(unq(ws[i]));
  if (VITEST_NPX.has(b)) {
    i += 1;
    while (i < ws.length && isFlag(unq(ws[i]))) {
      if (/^-(?:p|-package)$/.test(unq(ws[i]))) return null;
      i += 1;
    }
  } else if (VITEST_PM.has(b)) {
    i += 1;
    const sub = unq(ws[i] ?? '');
    if (['exec', 'x', 'dlx'].includes(sub)) i += 1;
    // npm keeps options placed after the command for itself unless a `--` comes first; the flag would be lost (and warned about)
    if (b === 'npm' && ['exec', 'x'].includes(sub) && unq(ws[i] ?? '') !== '--') return null;
    if (unq(ws[i] ?? '') === '--') i += 1;
  }
  if (i >= ws.length || baseName(unq(ws[i])) !== 'vitest') return null;
  const v = i;
  const rest = ws.slice(v + 1).map(unq);
  if (rest.some((w) => /^(?:--watch|-w|--inspect|--inspect-brk|--ui|--help|-h|--version)(?:=|$)/.test(w))) return null;
  const first = rest[0];
  if (first && VITEST_OTHER_COMMANDS.has(first)) return null;
  if (ctx ? vitestOwnLimit(rest, ctx) : commandLineLimit(rest)) return null;
  return { at: first === 'run' ? v + 1 : v };
}

/**
 * `text` (one plain `vitest run` / `npx vitest` command) with `--maxWorkers=<n>`, so the run uses the worker count the
 * queue chose at the grant instead of every core but one. `workers` is that number (a literal flag), or 'env' for the gate,
 * which writes the command before the lease exists: the flag then reads $AC_TEST_WORKERS where the command runs and is
 * empty when the queue exported none. Untouched (same string) when the command or the project's own config (see `ctx`,
 * vitestFlagSite) sets its workers, a minimum, file parallelism or a browser run, or the command watches, benchmarks, is
 * `npm test`, or when no size is known. VITEST_MAX_WORKERS is never set (vitest 4 and 5 let it take precedence over `fileParallelism: false`).
 */
export function withVitestWorkers(text, shell = 'bash', workers = 0, ctx = null) {
  const body = String(text);
  const viaEnv = workers === 'env';
  const n = viaEnv ? 0 : Math.trunc(Number(workers));
  if (!viaEnv && !(n > 0)) return body;
  const ps = shell === 'powershell';
  if (viaEnv && shell === 'cmd') return body; // cmd.exe cannot expand a variable with a default; the queue gives it the number
  const toks = rawTokens(body, ps);
  if (!toks) return body;
  const site = vitestFlagSite(toks.map((t) => t.raw), ctx);
  if (!site) return body;
  if (toks.slice(0, site.at + 1).some((t) => t.quoted && !ASSIGN.test(t.raw))) return body;
  let flag = `--maxWorkers=${n}`;
  if (viaEnv) flag = ps ? `$(if ($env:${VITEST_WORKERS_ENV}) { "--maxWorkers=$env:${VITEST_WORKERS_ENV}" })` : `\${${VITEST_WORKERS_ENV}:+--maxWorkers="$${VITEST_WORKERS_ENV}"}`;
  const t = toks[site.at];
  return `${body.slice(0, t.end)} ${flag}${body.slice(t.end)}`;
}

/** The argv form of withVitestWorkers: `argv` with `--maxWorkers=<n>` after the vitest word; the same array when untouched. */
export function withVitestWorkersArgv(argv, workers = 0, ctx = null) {
  const n = Math.trunc(Number(workers));
  if (!Array.isArray(argv) || !(n > 0)) return argv;
  const site = vitestFlagSite(argv.map(String), ctx);
  if (!site) return argv;
  return [...argv.slice(0, site.at + 1), `--maxWorkers=${n}`, ...argv.slice(site.at + 1)];
}

/** 'env' when the gate may put the env-driven flag in a vitest segment (the rule is on), else 0. The queue decides the number. */
function vitestWorkersFallback(rules) {
  return rules?.cpu?.testWorkers?.enabled === false ? 0 : 'env';
}

/**
 * The folder the command segment starting at `start` runs in: `cwd` when no `cd` comes before it, the folder of a lone
 * leading `cd <dir> &&`; null when it is anything else (another cd, a variable, a missing folder): the caller adds nothing.
 */
function segmentDir(command, start, cwd, shell, exists, { platform = process.platform, driveKind: kinds, env } = {}) {
  const pre = command.slice(0, start);
  if (!/(?:^|[\s;&|(])(?:cd|chdir|pushd|popd|sl|set-location|push-location|pop-location)(?=$|[\s;&|)])/i.test(pre)) return cwd;
  const lead = leadingCd(command, shell);
  if (!lead || !lead.dir || lead.cdEnd > start) return null; // a segment starts right after the `&&`, before the blank that lead.rest skips
  if (/(?:^|[\s;&|(])(?:cd|chdir|pushd|popd|sl|set-location|push-location|pop-location)(?=$|[\s;&|)])/i.test(pre.slice(lead.cdEnd))) return null;
  let p = lead.dir;
  if (/[$`~*?%]/.test(p) || p === '-') return null;
  // The platform the caller runs on (a test injects it; the process platform is the default). On Windows a share (`//host/share`, `\\host\share`)
  // or a drive that is not a fixed disk gets no file call, whichever spelling it has: a dead one stalls the hook. On Linux and macOS `//host` is a local path.
  const driveKind = kinds ?? (platform === 'win32' ? savedDriveKinds(queueStateDir(env)) : null); // a caller with no list of its own (rewriteCommand) reads the saved one
  if (platform === 'win32') {
    if (/^\/[a-zA-Z](?:\/|$)/.test(p)) p = `${p[1]}:${p.slice(2) || '/'}`; // Git Bash /c/x is C:/x
    else if (p.startsWith('/')) return null; // a POSIX path whose Windows place is not known here
    if (knownOffDisk(p, { platform, driveKind }) || knownOffDisk(cwd, { platform, driveKind })) return null;
  }
  const full = (platform === 'win32' ? win32.resolve : resolve)(cwd, p); // the caller's path rules, not only this process's
  if (knownOffDisk(full, { platform, driveKind })) return null;
  return exists(full) ? full : null;
}

/** How many named files a `node --test` word list covers (0 when it is not one). Value flags and their values are skipped. */
export function nodeTestFileCount(words) {
  if (!Array.isArray(words) || !words.length || baseName(words[0]) !== 'node') return 0;
  const t = words.findIndex((w, i) => i > 0 && w === '--test');
  if (t < 0) return 0;
  let count = 0;
  for (let i = t + 1; i < words.length; i += 1) {
    const w = String(words[i]);
    if (isFlag(w)) { if (NODE_TEST_VALUE_FLAGS.has(w)) i += 1; } else count += 1;
  }
  return count;
}

export const NODE_TEST_MANY = NODE_TEST_MANY_FILES;

/**
 * Rewrite a command so it runs through the queue. The WHOLE command line is wrapped,
 * unchanged (the one exception is a joined light push, where only the push steps are wrapped, see joinedPushes): a segment moved into a child shell loses every
 * shell variable, function and option set earlier in the same line (2026-10-18:
 * `M=$(git commit-tree ...); git push origin $M:refs/heads/b` had its push wrapped
 * alone, M was empty in the child, and git deleted the remote branch). The one thing
 * kept outside is a leading `cd <dir> &&`: nothing runs before it, so no state can be
 * lost, and the directory change still lasts past the call as it would unwrapped.
 * `heavyestOf(classes)` picks the class.
 */
export function rewriteCommand(command, heavy, flags, launcher, heavyestOf = (cs) => cs[0], shell = 'bash', boxFor = null, vitestFor = null, vitestCtx = null, { checkPush = false } = {}) {
  if (!heavy.length) return command;
  const gpu = heavy.some((h) => h.gpu);
  const orig = String(command);
  let s = orig;
  const cls = heavyestOf(heavy.map((h) => h.class));
  // Edits to a segment (all offsets are the ORIGINAL line's, so they are collected first and applied last segment first):
  // a `node --test` segment gets a concurrency flag sized to the lease (withTestConcurrency); a plain vitest segment gets
  // --maxWorkers (withVitestWorkers; the number is read from $AC_TEST_WORKERS where it runs, and nothing is added when the
  // project's own vitest config, found from the folder the segment runs in, has a limit of its own).
  const edits = [];
  const box = typeof boxFor === 'function' ? boxFor(cls) : 0;
  if (box > 0) {
    for (const h of heavy.filter((x) => x.class === 'node-test-full')) {
      const seg = orig.slice(h.start, h.end);
      const next = withTestConcurrency(seg, shell, box);
      if (next !== seg) edits.push({ start: h.start, end: h.end, next });
    }
  }
  if (typeof vitestFor === 'function') {
    for (const h of heavy.filter((x) => x.class === 'vitest-full' || x.class === 'vitest-dir')) {
      const n = vitestFor(h.class);
      if (!n) continue;
      let ctx = null;
      if (vitestCtx) {
        const dir = segmentDir(orig, h.start, vitestCtx.cwd, shell, vitestCtx.exists ?? existsSync, vitestCtx);
        if (!dir) continue;
        ctx = { ...vitestCtx, cwd: dir };
      }
      const seg = orig.slice(h.start, h.end);
      const next = withVitestWorkers(seg, shell, n, ctx);
      if (next !== seg) edits.push({ start: h.start, end: h.end, next });
    }
  }
  let floor = Infinity;
  for (const e of edits.sort((x, y) => y.start - x.start)) {
    if (e.end > floor) continue; // overlapping segments: the later one already won
    s = `${s.slice(0, e.start)}${e.next}${s.slice(e.end)}`;
    floor = e.start;
  }
  const wrap = shell === 'powershell' ? (t, c, l) => wrapSegmentPs(t, c, l, { gpu }) : (t, c, l) => wrapSegment(t, c, l, { checkPush, gpu });
  const lead = leadingCd(s, shell);
  if (lead && heavy.every((h) => h.start >= lead.cdEnd)) return `${s.slice(0, lead.rest)}${wrap(s.slice(lead.rest), cls, launcher)}`;
  return wrap(s, cls, launcher);
}

/** A leading `cd <dir> && ` (plain words, no heredoc): { rest } = where the rest starts; else null. */
function leadingCd(s, shell = 'bash') {
  const ps = shell === 'powershell';
  let scanned;
  try { scanned = scanCommand(ps ? psScanText(s) : s); } catch { return null; }
  const [first, second] = scanned.segments;
  if (!first || !second || s.slice(0, first.start).trim() !== '') return null;
  // `cd d && x`, `cd d; x` and `cd d` newline `x` all keep the cd outside the queue with the same meaning.
  const gap = s.slice(first.end, second.start);
  // `cd d && ( ... )`: the rest is one parenthesised group, wrapped whole (see groupRestOk).
  const groupGap = !ps && /^\s*(?:&&|;|\r?\n)\s*\(\s*$/.test(gap);
  if (!groupGap && !/^\s*(?:&&|;|\r?\n)\s*$/.test(gap)) return null;
  if (/<<|[`$]/.test(first.text)) return null;
  const w = wordsOf(first.text);
  if (ps ? !['cd', 'chdir', 'sl', 'set-location'].includes(String(w[0]).toLowerCase()) : w[0] !== 'cd') return null;
  // `cd -- <dir>` is `cd <dir>`; any other extra word (cd -P x, cd a b) is not verified.
  const args = w[1] === '--' ? w.slice(2) : w.slice(1);
  if (args.length > 1) return null;
  if (groupGap) {
    const open = s.indexOf('(', first.end);
    return groupRestOk(s.slice(open)) ? { rest: open, cdEnd: first.end, dir: args[0] ?? '' } : null;
  }
  return { rest: second.start + second.text.match(/^\s*/)[0].length, cdEnd: first.end, dir: args[0] ?? '' };
}

/**
 * True when `rest` (starting at a `(`) is one `( ... )` group, optionally followed by more
 * plain steps joined with `&&`, `;`, `|` or a newline, and holds no other group, brace group
 * or heredoc. Wrapping that text whole (the queue runs it in `bash -c`, from the directory
 * the hoisted cd set) keeps the cwd and the exit status. A `||` or a background `&` after
 * the group would change what a failed or detached cd means, so those stay denied.
 */
function groupRestOk(rest) {
  const close = skipDollarParen(`$${rest}`, 0) - 1; // matching `)` of the leading `(`
  if (close < 1 || close >= rest.length || rest[close] !== ')') return false;
  const after = rest.slice(close + 1);
  if (/\|\||(?<![&>\d])&(?![&>])/.test(after)) return false;
  for (const part of [rest.slice(1, close), after]) {
    let sc;
    try { sc = scanCommand(part); } catch { return false; }
    if (sc.flags.has('group') || sc.flags.has('heredoc')) return false;
  }
  return true;
}

/**
 * True when the part of `command` that would run inside the queue's child shell
 * changes the directory at the top level (cd, pushd, popd): wrapped, that change
 * would not last past the call. Rewrite mode denies such a command instead.
 */
export function wrapLosesCwd(command, shell = 'bash') {
  const ps = shell === 'powershell';
  const s = String(command);
  const lead = leadingCd(s, shell);
  let scanned;
  try { scanned = scanCommand(ps ? psScanText(lead ? s.slice(lead.rest) : s) : (lead ? s.slice(lead.rest) : s)); } catch { return false; }
  const names = ps ? ['cd', 'chdir', 'sl', 'set-location', 'pushd', 'popd', 'push-location', 'pop-location'] : ['cd', 'pushd', 'popd'];
  return scanned.segments.some((seg) => {
    const w = stripPrefix(wordsOf(seg.text)).words;
    return names.includes(ps ? String(w[0]).toLowerCase() : w[0]);
  });
}

function toSlash(p) { return String(p).replace(/\\/g, '/'); }

async function loadRulesSafe(env) {
  try {
    const m = await import(pathToFileURL(join(SCRIPTS, 'lib', 'resource-rules.mjs')).href);
    return { rules: m.loadRules(env), claudeHome: m.claudeHome(env) };
  } catch { return null; }
}

function launcherFor(claudeHome, exists = existsSync) {
  const stable = join(claudeHome, 'agent-companion', 'bin', 'resource-queue.mjs');
  return toSlash(exists(stable) ? stable : join(SCRIPTS, 'resource-queue.mjs'));
}

export const SELF_LEASE_NOTE = 'Resource gate: no push-gate lease taken, the pre-push hook leases its own steps.';
/** The note that goes with a rewrite: at most REWRITE_NOTE_MAX characters, whatever the class list. */
export const REWRITE_NOTE_MAX = 160;
export function rewriteNote(weight, classes) {
  const make = (w) => `Heavy command (${w}) queued: it runs through the resource queue and waits its turn if the box is busy.`;
  const t = make(weight);
  return t.length <= REWRITE_NOTE_MAX ? t : make(classes.join(', ')).slice(0, REWRITE_NOTE_MAX);
}

/** What an agent reads when a command was sent to the queue because it uses the graphics card: why, that it waits, how to say otherwise. */
export function gpuNote(why) {
  const reason = String(why || 'a GPU device flag, tool or script').slice(0, 120);
  return `Queued as a GPU job: this command uses the graphics card (${reason}). It waits while someone else is using the card. To run it on the CPU instead, pass a CPU device flag (such as --device cpu) or set CUDA_VISIBLE_DEVICES to empty or -1 on the command.`;
}

/** One line for a push that takes the slot because its approval no longer holds, with the command that approves it again when that would help. */
/** `help`: true when approving again would make this push light, else the reason it would not (a string). */
export function staleApprovalNote(stale, launcher, { short = false, help = true } = {}) {
  const q = (t) => (/^[\w@%+=:,./-]+$/.test(t) ? t : `'${String(t).replace(/'/g, `'\\''`)}'`);
  const files = [...new Set([...(stale.files ?? []), ...(stale.hookKey ? [stale.hookKey] : [])])];
  const again = `Approve again: node ${q(launcher)} push-light ${q(stale.repo)} ${files.length ? files.map(q).join(' ') : '<file>...'}`;
  const list = (ks) => `${ks.slice(0, 3).join(', ')}${ks.length > 3 ? `, +${ks.length - 3} more` : ''}`;
  const where = { main: 'in the main checkout', worktree: 'in this worktree', both: 'in the main checkout and this worktree' };
  const no = help !== true;
  const fix = no ? `Approve again would not help: ${help}.` : again;
  const SHORT_TAIL = no ? ' Approving the same files with push-light would not help: docs/resource-queue.md.' : ' Approve again with push-light (see "Light pushes" in docs/resource-queue.md).';
  const cap = (head, tail) => `${head}${tail}`.slice(0, REWRITE_NOTE_MAX);
  if (stale.reason === 'gitmodules') {
    const at = { worktree: 'this worktree has', main: 'the main checkout has', both: 'the main checkout and this worktree have' }[stale.in] ?? 'the repository has';
    const what = stale.file === false ? 'a submodule git dir (a modules folder)' : 'a .gitmodules file';
    return short ? cap('Queued as push-gate: submodules found.', ' A push may run submodule hooks; approving cannot help.') : `Queued as push-gate: ${at} ${what}, so a push may run submodule hooks and cannot be light. Approving again cannot change that.`;
  }
  if (stale.reason === 'untraceable') {
    return short ? cap('Queued as push-gate: the files git starts for this push could not be checked.', ' Approving again cannot change that.')
      : 'Queued as push-gate: the files git starts for this push could not be checked (git gave no answer, there is no hook or a husky helper file is missing, or git uses another work tree or git dir). Approving again cannot change that.';
  }
  if (stale.reason === 'hook' && !stale.hookKey && stale.where) {
    const other = stale.where === 'other-worktree';
    return short ? cap(`Queued as push-gate: the pre-push hook ${other ? 'belongs to another worktree' : 'is outside the approved files'}.`, ' Approving again cannot help.')
      : `Queued as push-gate: the pre-push hook git runs ${other ? 'lies in another linked worktree' : 'lies outside this repository, or could not be placed in it'}, so it cannot be approved. Approving again cannot change that.`;
  }
  if (stale.shared) {
    const is = stale.issues ?? [];
    const kinds = [...new Set(is.map((i) => i.issue))];
    const what = kinds.length === 1 && kinds[0] === 'missing' ? 'an approved file is missing' : kinds.length === 1 && kinds[0] === 'unreadable' ? 'an approved file cannot be read' : 'an approved file changed';
    const first = is[0] ?? { in: 'both' };
    const detail = is.map((i) => `${i.key} ${where[i.in]}`);
    if (short) return cap(`Queued as push-gate: ${what} ${where[first.in]}.`, SHORT_TAIL);
    return `Queued as push-gate: ${what} (${list(detail)}). ${fix}`;
  }
  if (short) {
    const head = `Queued as push-gate: ${stale.reason === 'changed' ? 'an approved file changed' : stale.reason === 'hook' ? 'the pre-push hook is not an approved file' : stale.reason === 'config' ? 'git config adds a route a push may run' : 'the approval entry is damaged'}.`;
    return cap(head, SHORT_TAIL);
  }
  const what = stale.reason === 'changed' ? `an approved file changed (${list(stale.changed)})`
    : stale.reason === 'config' ? 'git config sets submodule recursion, a hook command or a receive program, so a push may run more than the files read'
    : stale.reason === 'hook' ? `the pre-push hook (${stale.hookKey ?? 'unknown'}) is not among the approved files`
    : 'the pushGate.repos entry is damaged';
  return `Queued as push-gate: ${what}. ${fix}`;
}

/** True when the approve command, run now with the files named in `stale`, would make this push light; else the reason it would not. */
function approveVerdict(ctx, rules, dir, stale, read) {
  const NOT = 'the files differ between this worktree and the main checkout, or one cannot be read there';
  const WHY = { config: 'git config sets submodule recursion, a hook command or a receive program', hook: 'the pre-push hook is not a file the command can approve', damaged: NOT, changed: NOT, missing: NOT, gitmodules: 'the repository has submodules', untraceable: 'git could not be asked or uses another tree' };
  try {
    const entry = wouldApprove(ctx, rules, stale.repo, stale.files);
    const d = pushDecision(ctx, rules, dir, { entry, read });
    return d?.class === APPROVED_CLASS ? true : WHY[d?.stale?.reason] ?? 'the push would still not be light';
  } catch (e) {
    const m = String(e?.message ?? e).replace(/\.$/, '');
    return m.includes('ENOENT') ? `${m}; if the hook no longer runs that file, approve with the files it runs now` : m;
  }
}

const boxOf = (rules, id) => {
  const c = (rules?.classes ?? []).find((x) => x.id === id);
  return c ? Math.max(0, Math.trunc(c.box ?? 0)) : 0;
};
const isClass = (rules, id) => {
  const c = (rules?.classes ?? []).find((x) => x.id === id);
  return Boolean(c && ((c.box ?? 0) > 0 || Object.keys(c.resources ?? {}).length));
};

// Words that start something other than a plain step (a loop, a condition, a negation, a timer) and commands that can redefine `git`
// for the rest of the line. A line holding one is not a flat list of plain steps.
const NOT_PLAIN_FIRST = new Set(['for', 'while', 'until', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'case', 'esac', 'select', 'function', 'time', 'coproc', '!', '[[', 'alias', 'unalias', 'eval', 'source', '.', 'exec', 'trap', 'builtin', 'command']);
const CD_STEP = /(?:^|[\s;&|(`])(?:cd|chdir|pushd|popd)(?=$|[\s;&|)])/;
// Whether a step may change the folder. Only a plain `git` step with no substitution, backtick or subshell is judged by its parsed
// command words (so `cd` in a commit message is just text); a folder command is a move, and anything else (a shell, eval, `builtin cd`,
// a quoted substitution) keeps the raw-text test and stays a move when in doubt.
const movesDir = (text) => {
  const w = stripPrefix(wordsOf(text)).words;
  if (w.length && /^(?:cd|chdir|pushd|popd)$/.test(w[0])) return true;
  if (w.length && baseName(w[0]) === 'git' && !/\$\(|`|^\s*\(/.test(text)) return false;
  return CD_STEP.test(text);
};

// A step that only sets a variable. Risky when the name is one git, the shell or the hook check reads
// (GIT_*, PATH, HOME, ...) or one the environment already exports (setting it again would change what git gets).
const RISKY_NAME = /^(?:GIT_|XDG_|LD_|LC_|MSYS|NODE_|AC_|NPM_|HUSKY|PRE_COMMIT|BASH|SHELL$|PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAM|SYSTEM|WINDIR|COMSPEC|CDPATH$|IFS$|ENV$|PWD$|OLDPWD$|TMP|TEMP|LANG$|PS[0-9]$|PROMPT_COMMAND$|RESOURCE_QUEUE$|CI_LOCAL_LOCK$|CI$)/i;
/** 'plain' for an assignment of a harmless name (the value may be anything: it runs where it is written), 'risky' for any other assignment, else null. */
function assignmentKind(text, env) {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(text);
  if (!m || wordsOf(text).length !== 1) return null;
  const name = m[1].toLowerCase();
  return RISKY_NAME.test(m[1]) || Object.keys(env ?? {}).some((k) => k.toLowerCase() === name) ? 'risky' : 'plain';
}

// `cat > FILE <<'EOF'` or `cat >> FILE <<'EOF'` (either order, quoted delimiter): writes a script or note, nothing runs it.
const CAT_FILE = String.raw`(?:"[^"\`]*"|'[^']*'|[^\s<>|&;()'"\`]+)`;
const CAT_DELIM = String.raw`(?:'[^']*'|"[^"]*"|\\\w+)`;
const CAT_WRITE = new RegExp(`^cat\\s+(?:>>?\\s*(${CAT_FILE})\\s+<<-?\\s*${CAT_DELIM}|<<-?\\s*${CAT_DELIM}\\s+>>?\\s*(${CAT_FILE}))$`);
/** True for a step that is exactly such a write; FILE may hold a variable (`$X`, `${X}`) but no substitution, backtick, glob or brace. */
function catWriteStep(text) {
  const m = CAT_WRITE.exec(text.trim());
  const file = m && (m[1] ?? m[2]);
  if (!file) return false;
  if (file[0] === "'") return true;
  const bare = file.replace(/\$(?:\$|[A-Za-z_]\w*|\{[A-Za-z_]\w*\})/g, '');
  return !/[$`\\{}]/.test(bare) && (file[0] === '"' || !/[*?[]/.test(bare));
}

// git subcommands that take text on stdin and never run it. Aliases cannot shadow these built-ins, but a leading `-c` (or any global
// option not listed) can turn the step into something else (`-c alias.x=!sh x`), so those make the step not read.
const GIT_TEXT_READERS = new Set(['commit', 'tag', 'notes', 'apply', 'am', 'hash-object', 'commit-tree', 'mktag', 'update-ref', 'cat-file']);
const GIT_PLAIN_GLOBALS = new Set(['--no-pager', '--no-optional-locks', '--no-replace-objects', '--literal-pathspecs', '-P']);
/** True when the words (git first) are a built-in that only reads its input as text. */
function gitReadsOnly(w) {
  let i = 1;
  while (i < w.length && isFlag(w[i])) {
    if (w[i] === '-C' && i + 1 < w.length) { i += 2; continue; }
    if (!GIT_PLAIN_GLOBALS.has(w[i])) return false;
    i += 1;
  }
  return i < w.length && GIT_TEXT_READERS.has(w[i]);
}

/**
 * True when every heredoc of a scanned line is one the gate reads with certainty: the body belongs to a plain `git` step that ends its
 * line (git reads the text, nothing runs it), or to a `cat` that writes a file (catWriteStep, quoted delimiter), and an unquoted
 * delimiter has no `$(`, backtick or `$((` in the body (which would run). A heredoc fed to anything else (a shell, an interpreter,
 * tee, a pipe) is not read.
 */
function heredocsReadable(command, scanned) {
  for (const h of scanned.heredocs ?? []) {
    if (!h.word || h.unsure || h.from < 0 || h.to < 0) return false;
    const seg = scanned.segments.find((x) => x.start <= h.at && h.at < x.end);
    if (!seg || command[seg.end] !== '\n' || h.from !== seg.end + 1) return false;
    if (h.quoted && catWriteStep(seg.text)) continue;
    const w = stripPrefix(wordsOf(seg.text)).words;
    if (!w.length || baseName(w[0]) !== 'git' || /\$\(|`|^\s*\(/.test(seg.text)) return false;
    if (!gitReadsOnly(w)) return false;
    if (!h.quoted && /\$\(|`/.test(command.slice(h.from, h.to))) return false;
  }
  return true;
}

/** The text between two steps with the bodies of heredocs cut out. */
function gapBetween(command, from, to, heredocs) {
  let out = ''; let pos = from;
  for (const h of heredocs ?? []) {
    if (h.from >= pos && h.to <= to && h.to > h.from) { out += command.slice(pos, h.from); pos = h.to; }
  }
  return out + command.slice(pos, to);
}

/**
 * For a bash line that is a flat list of plain steps (joined by `&&`, `||`, `;` or a newline, a pipe only after a push) whose heavy
 * steps are all plain pushes: [{ start, end, text }] of each push step (surrounding blanks left out), else null. Only a guess for the
 * queue request: the queue decides with the directory and environment git really gets (`run --check-push`), once per push.
 * Allowed around the pushes: plain variable assignments (also before the leading `cd`), heredocs fed to git, a trailing `;`.
 */
function joinedPushes(command, hs, rules, ctx, shell) {
  try {
    if (shell !== 'bash' || !hs.length || hs.some((h) => !h.push) || !isClass(rules, APPROVED_CLASS)) return null;
    const scanned = scanCommand(command);
    if (scanned.flags.has('group')) return null;
    if (scanned.flags.has('heredoc') && !heredocsReadable(command, scanned)) return null;
    const segs = scanned.segments;
    if (segs.length < 2) return null;
    if (command.slice(0, segs[0].start).trim() !== '') return null;
    if (!/^(?:\s|;|#[^\n]*)*$/.test(gapBetween(command, segs[segs.length - 1].end, command.length, scanned.heredocs))) return null; // a last here-document's body is not text to read
    const env = { ...process.env, ...ctx.env };
    const kinds = segs.map((x) => assignmentKind(x.text, env));
    if (kinds.includes('risky')) return null;
    const assigned = kinds.includes('plain');
    for (let i = 0; i < segs.length; i += 1) {
      const w = wordsOf(segs[i].text);
      if (!w.length || NOT_PLAIN_FIRST.has(w[0]) || /^[\w.-]+\(\)$/.test(w[0])) return null;
      if (assigned && /^(?:set|shopt|declare|typeset|readonly|local)$/.test(w[0])) return null; // `set -a` would export the variables
      // another push the gate did not class as heavy (a push with its own hooksPath, say) is not read here: the whole line keeps its class
      if (!hs.some((h) => h.start === segs[i].start) && baseName(stripPrefix(w).words[0] ?? '') === 'git' && w.includes('push')) return null;
      if (i === 0) continue;
      const gap = gapBetween(command, segs[i - 1].end, segs[i].start, scanned.heredocs);
      if (!/^(?:\s|&&|\|\||\||;)*$/.test(gap)) return null; // no `&`, `|&`, comment or anything else between steps
    }
    const out = [];
    for (const h of hs) {
      const at = segs.findIndex((x) => x.start === h.start && x.end === h.end);
      if (at < 0) return null;
      // a pipe INTO the push
      if (at > 0 && /(?<!\|)\|(?!\|)/.test(gapBetween(command, segs[at - 1].end, segs[at].start, scanned.heredocs))) return null;
      const text = command.slice(h.start, h.end).trim();
      if (!text) return null;
      if (!lightPushDir(text, ctx.cwd, 'bash', env)) return null;
      // Whatever is piped from the push runs at the same time as its hook: only plain output filters (lightPushDir's own list) may follow.
      let last = at;
      while (last + 1 < segs.length && /(?<!\|)\|(?!\|)/.test(gapBetween(command, segs[last].end, segs[last + 1].start, scanned.heredocs))) last += 1;
      if (last > at && !lightPushDir(command.slice(h.start, segs[last].end).trim(), ctx.cwd, 'bash', env)) return null;
      // Where the push runs: from the shell's folder, or after one leading literal `cd` (only plain assignments may come before it;
      // any other directory change: left as it is today).
      const moveAt = segs.slice(0, at).findIndex((x) => movesDir(x.text));
      const moves = segs.slice(0, at).filter((x) => movesDir(x.text));
      if (moves.length > 1) return null;
      if (moves.length === 1) {
        if (moveAt < 0 || !segs.slice(0, moveAt).every((x) => assignmentKind(x.text, env) === 'plain')) return null;
      }
      const dir = lightPushDir(moves.length ? `${moves[0].text.trim()} && ${text}` : text, ctx.cwd, 'bash', env);
      // The decision for that folder, as of now, must be light (the queue asks again, from its real folder and environment, at the start).
      if (!dir || pushDecision(ctx, rules, dir, { read: ctx.read })?.class !== APPROVED_CLASS) return null;
      const lead = command.slice(h.start, h.end).length - command.slice(h.start, h.end).trimStart().length;
      out.push({ start: h.start + lead, end: h.start + lead + text.length, text });
    }
    return out;
  } catch { return null; }
}

/** The `--class` ids of the queue wrappers in a command (`resource-queue.mjs run --class vitest-full ...`); none for `--resource`-only runs. */
function queuedClasses(command) {
  const ids = [];
  for (const m of String(command).matchAll(/(?:resource-queue|ci-budget)(?:\.mjs)?['"]?\s+run\b[^\n]*?--class[ =]+['"]?([A-Za-z0-9._-]+)/g)) if (!ids.includes(m[1])) ids.push(m[1]);
  return ids;
}

/**
 * What the gate does with a Bash command.
 *   mode: 'rewrite' | 'deny' | 'hint' | 'off'
 *   rewriteAllowed: false (or a function of the wrapped command returning false) when the
 *     permission mode or a permission rule makes a rewrite unsafe; rewrite mode then denies
 * Returns { action: 'none' | 'deny' | 'hint' | 'rewrite', classes, command?, text?, queued? }; `queued: true` (action 'none') = the command
 * already runs through the queue wrapper, `classes` the wrapper's --class ids.
 * Never throws; any error is { action: 'none' }.
 */
export async function gateDecision(command, { cwd, mode = DEFAULT_GATE_MODE, env = process.env, rewriteAllowed = true, exists, read, rulesInline = null, shell = 'bash', payload = null } = {}) {
  const none = { action: 'none', classes: [] };
  try {
    if (mode === 'off' || typeof command !== 'string' || !command.trim()) return none;
    // Banned outright, whatever the opt-outs (RESOURCE_QUEUE=0, an inherited lease): they are not about queueing.
    const banned = bannedCommand(command, env);
    if (banned) return { action: 'deny', classes: [banned.rule], command: null, text: banned.text, banned: banned.rule };
    if (gateDisabledByEnv(env)) return none;
    if (shell === 'powershell' && /\$env:RESOURCE_QUEUE\s*=\s*['"]?0['"]?/i.test(command)) return none;
    const found = classifyCommand(command, { cwd, exists, read, shell, env });
    if (!found.heavy.length) {
      // A command that already runs through the queue wrapper passes untouched; say so, so the hook can write a `queued` row
      // (in deny mode this is the only trace that a denial was followed by a queue-wrapped retry).
      if (found.passed.includes('wrapped')) return { action: 'none', classes: queuedClasses(command), queued: true };
      return none;
    }
    const loaded = rulesInline ? { rules: rulesInline, claudeHome: rulesInline.claudeHome ?? '' } : await loadRulesSafe(env);
    if (!loaded) return none;
    const { rules } = loaded;
    let heavy = found.heavy.map((h) => (h.alts ? { ...h, class: h.alts.slice().sort((x, y) => boxOf(rules, y) - boxOf(rules, x))[0] } : h)).filter((h) => isClass(rules, h.class));
    // A pre-push hook that leases its own steps needs no outer push-gate lease (pushGate.trustSelfLeasingHooks, default true).
    if (rules?.pushGate?.trustSelfLeasingHooks !== false && heavy.some((h) => h.selfLeasing)) {
      heavy = heavy.filter((h) => !h.selfLeasing);
      if (!heavy.length) return { ...none, note: SELF_LEASE_NOTE };
    }
    if (!heavy.length) return none;
    // A repository whose pushGate.repos entry still matches the files read for it takes the entry's class instead of push-gate.
    let stale = null;
    let again = null; // { ctx, dir } of the push that went stale
    heavy = heavy.map((h) => {
      if (h.class !== 'push-gate' || !h.push) return h;
      // Light only for a form the gate fully understands, for the repository the command names, and for the hook git itself says it runs.
      if (!rules?.pushGate?.repos || !Object.keys(rules.pushGate.repos).length) return h;
      const ctx = { cwd: cwd || process.cwd(), env, exists: exists ?? existsSync, read: read ?? ((f) => readFileSync(f, 'utf8')) };
      const dir = lightPushDir(command, ctx.cwd, shell, { ...process.env, ...env });
      const d = dir && pushDecision(ctx, rules, dir, { read });
      if (!d) return h;
      if (d.stale && !stale) { stale = d.stale; again = { ctx, dir }; }
      return d.class === h.class ? h : { ...h, class: d.class };
    });
    // A flat line whose heavy steps are all plain pushes: only the pushes are wrapped (class guess push-light, checked by the queue).
    let joined = null;
    if (heavy.length === found.heavy.length && heavy.every((h) => h.class === 'push-gate' && h.push) && rules?.pushGate?.repos && Object.keys(rules.pushGate.repos).length) {
      joined = joinedPushes(command, heavy, rules, { cwd: cwd || process.cwd(), env, exists: exists ?? existsSync, read: read ?? ((f) => readFileSync(f, 'utf8')) }, shell);
      if (joined) heavy = heavy.map((h) => ({ ...h, class: APPROVED_CLASS }));
    }
    const classes = [...new Set(heavy.map((h) => h.class))];
    const heldText = holdDenyMessage('this heavy command', payload);
    if (heldText) return { action: 'deny', classes, command: null, text: heldText, held: true };
    const launcher = launcherFor(loaded.claudeHome, exists ?? existsSync);
    const heaviest = (cs) => cs.slice().sort((a, b) => boxOf(rules, b) - boxOf(rules, a))[0];
    const rewritten = rewriteCommand(command, heavy, found.flags, launcher, heaviest, shell, (c) => boxOf(rules, c), () => vitestWorkersFallback(rules), { cwd: cwd || process.cwd(), env, exists, read }, { checkPush: true });
    const wrapped = joined
      ? joined.slice().sort((x, y) => y.start - x.start).reduce((acc, j) => `${acc.slice(0, j.start)}${wrapSegment(j.text, APPROVED_CLASS, launcher, { checkPush: true })}${acc.slice(j.end)}`, command)
      : rewritten;
    const gpuHit = heavy.find((h) => h.gpu);
    const gpuText = gpuHit ? gpuNote(gpuHit.gpuWhy) : '';
    const weight = classes.map((c) => `${c} (box ${boxOf(rules, c)})`).join(', ');
    // Would approving again help? Build the entry the command would write and decide this push with it (no second note).
    let help = true;
    if (stale && !['gitmodules', 'untraceable'].includes(stale.reason)) help = approveVerdict(again.ctx, rules, again.dir, stale, read);
    const staleText = stale ? staleApprovalNote(stale, launcher, { help }) : '';
    const ra = typeof rewriteAllowed === 'function' ? rewriteAllowed(wrapped) : rewriteAllowed;
    // A caller may answer with { ok, why, chars, cap } so the denial can name the real reason.
    const raObj = ra && typeof ra === 'object' ? ra : null;
    const canRewrite = raObj ? raObj.ok !== false : Boolean(ra);
    const losesCwd = mode === 'rewrite' && canRewrite && !joined && wrapLosesCwd(command, shell);
    const effective = mode === 'rewrite' && (!canRewrite || losesCwd) ? 'deny' : mode;
    if (effective === 'rewrite') {
      return { action: 'rewrite', classes, command: wrapped, text: (stale ? staleApprovalNote(stale, launcher, { short: true, help }) : '') || gpuText || rewriteNote(weight, classes) };
    }
    const big = classes.some((c) => ['e2e', 'e2e-spec', 'push-gate', 'vitest-full', 'node-test-full', 'emulator', 'test-suite'].includes(c));
    const how = `Run it through the machine-wide resource queue so agents do not overload the box. Exact command to run instead:\n${wrapped}\n`;
    const bg = big ? 'For a full suite also pass run_in_background: true, since time spent waiting in the queue counts against the 10-minute foreground limit. ' : '';
    if (effective === 'hint') {
      return { action: 'hint', classes, command: wrapped, text: `Heavy command (${weight}). ${gpuText ? `${gpuText} ` : ''}${staleText ? `${staleText}\n` : ''}${how}${bg}`.trim() };
    }
    const why = !(mode === 'rewrite') ? ''
      : losesCwd ? ' (not rewritten: it changes directory after its first step, and inside the queue that change would not last past this call)'
        : raObj && raObj.why === 'size' ? ` (not rewritten: the wrapped command is ${raObj.chars} characters, above the ${raObj.cap}-character limit on commands the hooks produce; see max_wrapped_command_chars)`
        : ' (rewrite does not apply in this permission mode or next to a permission rule, so it is a denial)';
    // The project's own listed command for this kind of job (lib/project-commands.mjs), when it has a list.
    let listed = '';
    try { listed = (await import('./project-commands.mjs')).listedCommandFor(classes, cwd).trim(); } catch { /* fail open */ }
    return {
      action: 'deny', classes, command: wrapped,
      text: `${HEAVY_DENY_PREFIX}${weight}) not run${why}. ${gpuText ? `${gpuText} ` : ''}${staleText ? `${staleText}\n` : ''}${how}${bg}${listed ? `${listed} ` : ''}Prefix RESOURCE_QUEUE=0 only when the queue itself is broken.`,
    };
  } catch { return none; }
}
