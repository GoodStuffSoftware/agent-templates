// Follow-and-wait guard (0.36.11): a command that follows a log or output stream, `tail -f`, `tail -F`, `tail --follow`,
// PowerShell `Get-Content -Wait`, `docker logs -f`, `kubectl logs -f`, `journalctl -f`, is a wait that is not a shell loop,
// so the loop guard (hooks/lib/busy-loop.mjs) never saw it. The 0.36.6 post-release check found a worker that was refused a
// `until grep ...; do sleep 30; done` and then waited with `timeout 590 tail -n +1 -f <task output> | grep -m1 -A8 "^exit "`.
//
//   followScan(command, shell, { bounded })  -> { watchers, ends } | null
//   followWaitDeny(command, shell)           -> { kind: 'follow', count } | null
//
// The policy is the one the guards already have for waits, applied to the follow shapes:
//   - A follow with nothing that ends it (bare, or piped only into filters with no stop condition) is a watcher: refused in the
//     foreground and in the background, like a wait loop (the loop guard does not look at run_in_background either). `tail -f x &`
//     is a watcher too.
//   - A follow that ends on its own is ONE completion wait. It ends when a later stage stops (`grep -m N` / `-q`, `head`, `sed '/x/q'`,
//     `awk '/x/{exit}'`, PowerShell `Select-Object -First N` / `Select-String -Quiet`), when `timeout <s>` wraps it or a later stage,
//     or when `tail --pid` ties it to a process. In the background that is the sanctioned wait (workerWaitPattern: a background wait is
//     the one-wait rule's own form), so it passes. In the foreground it gets the worker one-wait rule's foreground treatment
//     (workerWaitPattern returns kind 'follow': one notice, a repeat is run in the background); it is not refused.
//   - 0.36.13: a follow whose only file is /dev/null or nul (no `--pid`) is a timer in disguise and is a watcher even with `timeout`
//     or a stop stage: the file never produces a line. `tail --pid=<pid> -f /dev/null` ends with the process and stays allowed.
//   - A follow piped into something this file cannot read (`python`, a `while read` loop) is not judged: it passes.
// Read through: `$(...)`, backticks and `<(...)` bodies, the program inside `bash -c '...'` / `pwsh -Command "..."`, the remote command
// of `ssh host ...`, `docker|podman exec c ...`, `kubectl exec p -- ...`, and the command of `xargs ...` and `sudo [-u user] ...`.
// Not scanned: text inside quotes, heredoc bodies and comments. A command over MAX_SCAN_CHARS is not judged (fails open).
// The Monitor tool keeps allowing a stream: this is not called for it. Fails open: any error is null.

const MAX_SCAN_CHARS = 60000;
export const HEREDOC_BODY = /(<<-?[ \t]*(["']?)([A-Za-z_]\w*)\2[^\n]*)\n[\s\S]*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$)/g;
// Unrolled loop: each character is consumed one way only, so a failed match backtracks in linear time.
const QUOTED = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|'[^']*'/g;
const MARK = '\u0001';
const SUB = '\u0002';
const PLACEHOLDER = /^\u0001(\d+)\u0001$/;

// Heredoc bodies dropped, quoted strings replaced by a numbered placeholder, comments dropped, redirections of a stream blanked.
function prepare(src) {
  const quoted = [];
  let s = src.replace(HEREDOC_BODY, '$1');
  s = s.replace(QUOTED, (m) => { quoted.push(m.slice(1, -1)); return `${MARK}${quoted.length - 1}${MARK}`; });
  s = s.replace(/(^|\s)#[^\n]*/g, '$1');
  s = s.replace(/\|&|\d*>&\d*|&>>?/g, (m) => (m === '|&' ? '|' : ' '));
  return { s, quoted };
}

// `$(...)`, `<(...)`, `>(...)` and (bash only) backtick bodies are commands of their own: pulled out, and a marker left in the text,
// so a `|` inside them does not split the outer pipeline.
function extractSubst(s, ps) {
  const inner = [];
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if ((c === '$' || c === '<' || c === '>') && s[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      while (j < s.length && depth > 0) { if (s[j] === '(') depth += 1; else if (s[j] === ')') depth -= 1; j += 1; }
      if (depth === 0) { inner.push(s.slice(i + 2, j - 1)); out += SUB; i = j; continue; }
    } else if (c === '`' && !ps) {
      const j = s.indexOf('`', i + 1);
      if (j > 0) { inner.push(s.slice(i + 1, j)); out += SUB; i = j + 1; continue; }
    }
    out += c;
    i += 1;
  }
  return { outer: out, inner };
}

const expand = (text, quoted) => text.replace(/\u0001(\d+)\u0001/g, (_, i) => quoted[Number(i)] ?? '');
const unescapeDq = (text) => text.replace(/\\(["\\])/g, '$1');
const baseName = (t) => String(t || '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();

const WRAPPERS = new Set(['sudo', 'nice', 'ionice', 'stdbuf', 'env', 'nohup', 'exec', 'command', 'time', 'setsid', 'builtin']);
const LEAD_WORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time', '!']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const PS_SHELLS = new Set(['pwsh', 'powershell']);
const LOGS_TOOLS = new Set(['docker', 'podman', 'docker-compose', 'podman-compose', 'kubectl', 'oc']);
const PS_CAT = new Set(['get-content', 'gc', 'type', 'cat']);
// Filters a follow can be piped into whose only effect is to pass or drop lines (a stop condition is read from their arguments).
// The PowerShell sinks (Out-File, Set-Content, Add-Content, Tee-Object) write the lines somewhere and never stop.
const BASH_FILTERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'awk', 'gawk', 'mawk', 'nawk', 'sed', 'cut', 'tr', 'tee', 'cat', 'head', 'uniq', 'ts', 'nl', 'col']);
const PS_FILTERS = new Set(['select-string', 'sls', 'select-object', 'select', 'where-object', 'where', '?', 'foreach-object', '%', 'out-string', 'out-host', 'out-default', 'tee-object', 'out-file', 'set-content', 'add-content']);

const followFlag = (t, upper = true) => (upper ? /^-[A-Za-z]*[fF][A-Za-z0-9]*$/ : /^-[A-Za-z]*f[A-Za-z0-9]*$/).test(t) || /^--follow(?:=(?!false\b)\S*)?$/.test(t);

// The command a stage runs, after leading keywords, env assignments and wrappers (timeout marks the stage bounded).
function parseStage(text) {
  const tokens = text.trim().split(/\s+/).map((t) => t.replace(/^[({!]+|[)}]+$/g, '')).filter(Boolean);
  let i = 0;
  let bounded = false;
  while (i < tokens.length && LEAD_WORDS.has(tokens[i])) i += 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_]\w*=/.test(t)) { i += 1; continue; }
    const name = baseName(t);
    if (name === 'timeout') {
      bounded = true;
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) i += /^-[sk]$/.test(tokens[i]) ? 2 : 1;
      i += 1; // the duration
      continue;
    }
    if (WRAPPERS.has(name)) {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        // sudo -u user, -g group, ...: the flag's value is skipped with it; nice -n 5, ionice -c 3, stdbuf-style numbers likewise
        const takesValue = name === 'sudo' ? /^-[ughprtCDRTU]$/.test(tokens[i]) : /^-[ncp]$/.test(tokens[i]) && /^\d+$/.test(tokens[i + 1] || '');
        i += takesValue ? 2 : 1;
      }
      continue;
    }
    break;
  }
  return { cmd: baseName(tokens[i]), args: tokens.slice(i + 1), bounded, text };
}

// Tokens of the command a stage hands to another program: `ssh [opts] host <cmd>`, `docker|podman exec [opts] c <cmd>`,
// `kubectl|oc exec ... -- <cmd>`, `xargs [opts] <cmd>`. null when the stage is none of those.
function remoteTokens(st) {
  const { cmd, args } = st;
  const skipFlags = (from, valueFlag) => {
    let i = from;
    while (i < args.length && args[i].startsWith('-') && args[i] !== '--') i += valueFlag.test(args[i]) ? 2 : 1;
    return i;
  };
  if (cmd === 'ssh') return args.slice(skipFlags(0, /^-[bcDEeFIiJLlmOopQRSWwB]$/) + 1); // the host is skipped
  if (cmd === 'xargs') return args.slice(skipFlags(0, /^-[nILPsdaE]$|^--(?:max-args|max-lines|max-procs|delimiter|arg-file|replace|eof)$/));
  if ((cmd === 'kubectl' || cmd === 'oc') && args.includes('exec')) { const d = args.indexOf('--'); return d >= 0 ? args.slice(d + 1) : []; }
  if (LOGS_TOOLS.has(cmd) && args.includes('exec')) return args.slice(skipFlags(args.indexOf('exec') + 1, /^(?:-[uwe]|--user|--workdir|--env|--env-file|--detach-keys)$/) + 1); // the container is skipped
  return null;
}

// What the stage follows: 'tail' | 'logs' | 'journal' | 'gc', or null.
function followKind(st, ps) {
  const { cmd, args } = st;
  if (cmd === 'tail' && args.some((a) => followFlag(a))) return 'tail';
  if (LOGS_TOOLS.has(cmd)) { const li = args.indexOf('logs'); if (li >= 0 && args.slice(li + 1).some((a) => followFlag(a, false))) return 'logs'; }
  if (cmd === 'journalctl' && args.some((a) => followFlag(a, false))) return 'journal';
  // -Wait, -Wai, -Wa; `-Wait:$false` (or :0) turns the wait off
  if (ps && PS_CAT.has(cmd) && args.some((a) => /^-wa(?:i|it)?(?::(?!\$?false$|0$)\S*)?$/i.test(a))) return 'gc';
  return null;
}

// awk program text with its regex literals and strings blanked, so `exit` inside a pattern (/exit code/) is not read as the statement.
const awkStatements = (text) => text.replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/\/(?:\\.|[^/\\\n])+\//g, '//');

// Whether a later stage of the pipeline ends the follow on its own.
function stops(st, quoted) {
  const { cmd, args } = st;
  const text = expand(args.join(' '), quoted);
  if (['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack'].includes(cmd)) return args.some((a) => /^-[A-Za-z]*[mq][A-Za-z0-9]*$/.test(a) || /^--(?:max-count|quiet|silent)(?:=\S*)?$/.test(a));
  if (cmd === 'head') return true;
  if (cmd === 'sed') return /(?:^|[\s;{}/\d$])[qQ]\d*\s*(?:[;}]|$)/.test(text);
  if (['awk', 'gawk', 'mawk', 'nawk'].includes(cmd)) return /(?:^|[;{}])\s*exit\b/.test(awkStatements(text));
  if (cmd === 'select-object' || cmd === 'select') return args.some((a) => /^-fi\w*$/i.test(a));
  if (cmd === 'select-string' || cmd === 'sls') return args.some((a) => /^-q\w*$/i.test(a));
  if (['foreach-object', '%', 'where-object', 'where', '?'].includes(cmd)) return /\b(?:break|exit)\b/.test(text);
  return false;
}

const addTo = (acc, r) => { if (r) { acc.watchers += r.watchers; acc.ends += r.ends; acc.nulls += r.nulls || 0; } };

const NULL_FILES = new Set(['/dev/null', 'nul', 'nul:', '$null', '/dev/zero']);
// True when every file operand of a follow stage is the null device (flag values such as -n 5, -c 10, -Tail 5 are not operands).
function nullSource(st, quoted) {
  const ops = [];
  for (let i = 0; i < st.args.length; i += 1) {
    const a = expand(st.args[i], quoted);
    if (/^-(?:n|c|s|-lines|-bytes|-sleep-interval|-max-unchanged-stats|Tail|TotalCount|Head|ReadCount|Encoding|Delimiter)$/i.test(a)) { i += 1; continue; }
    if (/^-(?:Path|LiteralPath|PSPath)$/i.test(a)) { ops.push(expand(st.args[i + 1] || '', quoted)); i += 1; continue; }
    if (a.startsWith('-')) continue;
    ops.push(a);
  }
  return ops.length > 0 && ops.every((o) => NULL_FILES.has(o.toLowerCase()));
}

// One stage of a pipeline, with the stages after it. `bounded`: an enclosing `timeout` or a stop in a later stage of the outer pipeline.
function judge(st, later, bounded, ctx, acc) {
  const { quoted, ps, depth } = ctx;
  const laterStops = later.some((x) => x.bounded || stops(x, quoted));
  const ended = bounded || st.bounded || laterStops;
  // The program inside `bash -c '...'` / `pwsh -Command "..."` is a command too; a `timeout` in front or a stop after it bounds it.
  const flagAt = st.args.findIndex((a) => (SHELLS.has(st.cmd) && /^-[A-Za-z]*c$/.test(a)) || (PS_SHELLS.has(st.cmd) && /^-(?:c|command)$/i.test(a)));
  if ((SHELLS.has(st.cmd) || PS_SHELLS.has(st.cmd)) && flagAt >= 0) {
    const m = depth < 2 ? PLACEHOLDER.exec(st.args[flagAt + 1] || '') : null;
    if (m) addTo(acc, followScan(unescapeDq(quoted[Number(m[1])]), PS_SHELLS.has(st.cmd) ? 'powershell' : 'bash', { bounded: ended, depth: depth + 1 }));
    return;
  }
  // The command handed to ssh, docker exec, kubectl exec, xargs.
  const rest = remoteTokens(st);
  if (rest) {
    if (rest.length === 1 && PLACEHOLDER.test(rest[0])) {
      if (depth < 2) addTo(acc, followScan(unescapeDq(quoted[Number(PLACEHOLDER.exec(rest[0])[1])]), 'bash', { bounded: ended, depth: depth + 1 }));
    } else if (rest.length) {
      judge(parseStage(rest.join(' ')), later, bounded || st.bounded, ctx, acc);
    }
    return;
  }
  if (!followKind(st, ps)) return;
  const pid = st.args.some((a) => /^--pid(?:=|$)/.test(a));
  const readable = later.every((x) => BASH_FILTERS.has(x.cmd) || PS_FILTERS.has(x.cmd));
  // 0.36.13: a follow of /dev/null or nul never produces a line, so `timeout N tail -f /dev/null` is only a timer: a watcher, whatever
  // wraps it or follows it. `--pid` outranks this: `tail --pid=<pid> -f /dev/null` is the sanctioned wait on a process.
  if (!pid && nullSource(st, quoted)) { acc.watchers += 1; acc.nulls += 1; return; }
  if (ended || pid) acc.ends += 1;
  else if (readable) acc.watchers += 1;
}

function scanSegments(text, ctx, level) {
  const acc = { watchers: 0, ends: 0, nulls: 0 };
  const { outer, inner } = extractSubst(text, ctx.ps);
  if (level < 4) for (const t of inner) addTo(acc, scanSegments(t, ctx, level + 1));
  for (const seg of outer.split(/\|\||&&|;|\n|&/)) {
    const stages = seg.split('|').map(parseStage).filter((st) => st.cmd);
    for (let k = 0; k < stages.length; k += 1) judge(stages[k], stages.slice(k + 1), ctx.bounded, ctx, acc);
  }
  return acc;
}

/**
 * { watchers, ends } for a command that follows a log or stream: watchers = follows with nothing that ends them, ends = follows that
 * end on their own (see the header); null when the command follows nothing, or only into something this cannot read.
 */
export function followScan(command, shell = 'bash', { bounded = false, depth = 0 } = {}) {
  try {
    const src = typeof command === 'string' ? command : '';
    if (!src || src.length > MAX_SCAN_CHARS || !/tail|logs|journalctl|-wa/i.test(src)) return null;
    const { s, quoted } = prepare(src);
    const r = scanSegments(s, { quoted, ps: shell === 'powershell', bounded, depth }, 0);
    return r.watchers || r.ends ? r : null;
  } catch { return null; }
}

/** { kind: 'follow', count } for a command that follows something with nothing that ends it (foreground or background), or null. */
export function followWaitDeny(command, shell = 'bash') {
  const r = followScan(command, shell);
  return r && r.watchers > 0 ? { kind: 'follow', count: r.watchers, nullSource: r.nulls > 0 } : null;
}

/** True for a command whose only follows end on their own: the one completion wait (workerWaitPattern passes it in the background). */
export function followEndsOnItsOwn(command) {
  const r = followScan(command, 'powershell');
  return Boolean(r && r.ends > 0 && r.watchers === 0);
}
