// Busy-loop guard: a polling loop with no pause in its body re-runs its condition as fast as the machine
// allows. The incident: `until grep -q "<marker>" <dir>/tasks/<id>.output; do :; done` spawned grep about 44
// times a second for minutes, Defender scanned every start, and the whole shared machine slowed down.
//
//   busyLoopFix(command, shell, { pauseSeconds, taskPauseSeconds }) -> { command, count, taskOutput, forms } | null
//
// Chosen action: (a), a silent fix-up, not a deny. A pause is inserted at the top of the loop body
// (bash: `do sleep 2;`, PowerShell: `{ Start-Sleep -Seconds 2;`). Why not a deny:
//  - The operator's standing preference is a quiet fix through updatedInput wherever it is safe and unambiguous,
//    and adding a pause to a loop that has none changes only its speed, never its result.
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
// Detected: bash `until <cmd>`, `while ! <cmd>`, `while true`, `while :`; PowerShell `while (...) { }`,
// `do { } until (...)`, `do { } while (...)` when the condition is a bare true/negation or the loop reads state.
// Not detected: `for`, `select`, `while read ...` (a loop over input), a loop whose header or body already pauses
// (`sleep N` with N >= 1 or a variable, Start-Sleep, `timeout /t`, `ping -n`, `read -t`).
// Left alone entirely: a command with a heredoc, a command with no loop keyword. Fails open: any error is null.

import { words } from './wait-cap.mjs';

const HEREDOC = /(^|[^<])<<-?[ \t]*['"\\]?[A-Za-z_]/;
const TASK_OUTPUT = /tasks[\\/][^\s'"|;&]*\.output|\.output\b[^\n]*tasks|tasks[\\/]/i;

// A pause of at least one second. `sleep 0.5` and `sleep 0` do not count. A variable or substitution counts (unknown).
const PAUSE_RES = [
  /(?:^|[;&|(\n{]\s*|\bdo\s+|\bthen\s+|\|\|\s*|&&\s*)sleep\s+(?:(\d+(?:\.\d+)?)([smhd]?)(?![\w.])|[$"'`])/gi,
  /\bstart-sleep\b(?!\s+-m(?:illiseconds|s)\b)/i,
  /\btimeout(?:\.exe)?\s+\/t\b/i,
  /\bping(?:\.exe)?\s+(?:-\w+\s+\S+\s+)*-n\s+\d+/i,
  /\bread\s+(?:-\w+\s+)*-t\s*\d/i,
  /\[(?:System\.)?Threading\.Thread\]::Sleep\b/i,
];
const UNIT = { s: 1, m: 60, h: 3600, d: 86400 };

function hasPause(text) {
  const re = PAUSE_RES[0];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1] === undefined) return true;
    if (Number(m[1]) * UNIT[(m[2] || 's').toLowerCase()] >= 1) return true;
  }
  return PAUSE_RES.slice(1).some((r) => r.test(text));
}

// ---- bash -------------------------------------------------------------------------------------------------------
function bashLoops(src) {
  const stack = [];
  const found = [];
  const ws = words(src);
  for (let i = 0; i < ws.length; i += 1) {
    const w = ws[i];
    if (!w.cmd) continue;
    if (w.text === 'while' || w.text === 'until' || w.text === 'for' || w.text === 'select') {
      stack.push({ kind: w.text, start: w.start, headEnd: w.end, doStart: null, doEnd: null, firstIdx: i + 1 });
    } else if (w.text === 'do') {
      const top = stack[stack.length - 1];
      if (top && top.doEnd === null) { top.doStart = w.start; top.doEnd = w.end; }
    } else if (w.text === 'done') {
      const l = stack.pop();
      if (!l || l.doEnd === null || (l.kind !== 'while' && l.kind !== 'until')) continue;
      const header = src.slice(l.headEnd, l.doStart);
      const body = src.slice(l.doEnd, w.start);
      found.push({ kind: l.kind, header, body, doEnd: l.doEnd, firstWord: (ws[l.firstIdx] || {}).text, secondWord: (ws[l.firstIdx + 1] || {}).text });
    }
  }
  return found;
}

function bashPolling(l) {
  if (l.kind === 'until') return true;
  const h = l.header.trim().replace(/[;\s]+$/, '');
  if (/^!?\s*(?:IFS=\S*\s+)*read\b/.test(h)) return false; // a loop over input
  if (/^(?:true|:)$/.test(h)) return true;
  if (h.startsWith('!')) return true;
  // a task-output reader is the incident shape whatever its header
  if (TASK_OUTPUT.test(h)) return true;
  return false;
}

// ---- PowerShell -------------------------------------------------------------------------------------------------
const PS_STATE = /\b(?:Test-Path|Get-Content|Select-String|Get-Process|Get-Item|Get-ChildItem|Invoke-WebRequest|Invoke-RestMethod|curl|gh|git|Test-Connection|Test-NetConnection)\b|\.output\b|\btasks[\\/]/i;

// Index just past the string or comment starting at i, or i when none starts there.
function skipLiteral(s, i) {
  const c = s[i];
  if (c === '#') { while (i < s.length && s[i] !== '\n') i += 1; return i; }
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

// The offset of the bracket closing the one at `open`, or -1.
function matchClose(s, open) {
  const o = s[open];
  const c = o === '(' ? ')' : '}';
  let depth = 0;
  for (let i = open; i < s.length; i += 1) {
    const k = skipLiteral(s, i);
    if (k !== i) { i = k - 1; continue; }
    if (s[i] === o) depth += 1;
    else if (s[i] === c) { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

function psLoops(src) {
  const found = [];
  let prev = '\n';
  for (let i = 0; i < src.length; i += 1) {
    const k = skipLiteral(src, i);
    if (k !== i) { i = k - 1; prev = 'x'; continue; }
    const c = src[i];
    if (/[A-Za-z]/.test(c) && !/[\w-]/.test(src[i - 1] || ' ')) {
      const m = /^(while|do)\b/i.exec(src.slice(i, i + 6));
      if (m && /[;{}(\n|&]/.test(prev) ) {
        const kw = m[1].toLowerCase();
        let j = i + kw.length;
        while (/[ \t\r\n]/.test(src[j] || '')) j += 1;
        if (kw === 'while' && src[j] === '(') {
          const cEnd = matchClose(src, j);
          let b = cEnd + 1;
          while (cEnd > 0 && /[ \t\r\n]/.test(src[b] || '')) b += 1;
          if (cEnd > 0 && src[b] === '{') {
            const bEnd = matchClose(src, b);
            if (bEnd > 0) found.push({ cond: src.slice(j + 1, cEnd), body: src.slice(b + 1, bEnd), insertAt: b + 1, whileLoop: true });
          }
        } else if (kw === 'do' && src[j] === '{') {
          const bEnd = matchClose(src, j);
          if (bEnd > 0) {
            let t = bEnd + 1;
            while (/[ \t\r\n]/.test(src[t] || '')) t += 1;
            const tm = /^(until|while)\b/i.exec(src.slice(t, t + 6));
            if (tm) {
              t += tm[1].length;
              while (/[ \t\r\n]/.test(src[t] || '')) t += 1;
              if (src[t] === '(') {
                const cEnd = matchClose(src, t);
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

function psPolling(l) {
  const cond = l.cond.trim();
  if (/^(?:\$true|1)$/i.test(cond)) return true;
  if (/^(?:!|-not\b)/i.test(cond)) return true;
  return PS_STATE.test(cond) || PS_STATE.test(l.body);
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
      if (!psPolling(l) || hasPause(l.cond) || hasPause(l.body)) continue;
      out.push({ taskOutput: TASK_OUTPUT.test(l.cond) || TASK_OUTPUT.test(l.body), insertAt: l.insertAt, form: l.whileLoop ? 'ps-while' : 'ps-do' });
    }
  } else {
    if (!/\b(?:while|until)\b/.test(src)) return [];
    for (const l of bashLoops(src)) {
      if (!bashPolling(l) || hasPause(l.header) || hasPause(l.body)) continue;
      out.push({ taskOutput: TASK_OUTPUT.test(l.header) || TASK_OUTPUT.test(l.body), insertAt: l.doEnd, form: l.kind });
    }
  }
  return out;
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
  return s === 'warn' || s === 'off' ? s : 'rewrite';
}

export const BUSY_LOOP_NOTE = '[agent-companion] That loop polled with no pause, which starts the condition command as fast as the machine allows and loads the whole PC. A pause was added. To wait for your own background command, end the turn: its completion notice arrives on its own. To watch a file or a service, use Monitor with a loop that sleeps (`until <check>; do sleep 5; done`).';
export const BUSY_LOOP_TASK_NOTE = '[agent-companion] That loop read a background task\'s output file with no pause, and a pause was added. A background command you started notifies you when it finishes: end the turn and wait for that notice instead of polling its output file. To follow its output while it runs, use Monitor with a loop that sleeps.';
