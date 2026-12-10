// Follow-and-wait guard (0.36.11): a command that follows a log or output stream, `tail -f`, `tail -F`, `tail --follow`,
// PowerShell `Get-Content -Wait`, `docker logs -f`, `kubectl logs -f`, `journalctl -f`, is a wait that is not a shell loop,
// so the loop guard (hooks/lib/busy-loop.mjs) never saw it. The 0.36.6 post-release check found a worker that was refused a
// `until grep ...; do sleep 30; done` and then waited with `timeout 590 tail -n +1 -f <task output> | grep -m1 -A8 "^exit "`.
//
//   followScan(command, shell, { bounded })  -> { watchers, ends } | null
//   followWaitDeny(command, shell, { background }) -> { kind: 'follow', count } | null
//
// The policy is the one the guards already have for waits, applied to the follow shapes:
//   - A follow with nothing that ends it (bare, or piped only into filters with no stop condition) is a watcher: refused in the
//     foreground and in the background, like a wait loop (the loop guard does not look at run_in_background either).
//   - A follow that ends on its own is ONE completion wait. It ends when a later stage stops (`grep -m N` / `-q`, `head`, `sed '/x/q'`,
//     `awk '/x/{exit}'`, PowerShell `Select-Object -First N` / `Select-String -Quiet`), when `timeout <s>` wraps it, or when `tail --pid`
//     ties it to a process. In the background that is the sanctioned wait (workerWaitPattern: a background wait is the one-wait rule's
//     own form), so it passes. In the foreground it gets the worker one-wait rule's foreground treatment (workerWaitPattern returns
//     kind 'follow': one notice, a repeat is run in the background); it is not refused.
//   - A follow piped into something this file cannot read (`python`, a `while read` loop, `xargs`) is not judged: it passes.
// Not scanned: text inside quotes, heredoc bodies and comments (the program inside `bash -c '...'` / `pwsh -Command "..."` is scanned).
// The Monitor tool keeps allowing a stream: this is not called for it. Fails open: any error is null.

const HEREDOC_BODY = /(<<-?[ \t]*(["']?)([A-Za-z_]\w*)\2[^\n]*)\n[\s\S]*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$)/g;
const QUOTED = /"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g;
const MARK = '\u0001';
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

const expand = (text, quoted) => text.replace(/\u0001(\d+)\u0001/g, (_, i) => quoted[Number(i)] ?? '');
const baseName = (t) => String(t || '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();

const WRAPPERS = new Set(['sudo', 'nice', 'ionice', 'stdbuf', 'env', 'nohup', 'exec', 'command', 'time', 'setsid', 'builtin']);
const LEAD_WORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time', '!']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const PS_SHELLS = new Set(['pwsh', 'powershell']);
const LOGS_TOOLS = new Set(['docker', 'podman', 'docker-compose', 'podman-compose', 'kubectl', 'oc']);
const PS_CAT = new Set(['get-content', 'gc', 'type', 'cat']);
// Filters a follow can be piped into whose only effect is to pass or drop lines (a stop condition is read from their arguments).
const BASH_FILTERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'awk', 'gawk', 'mawk', 'nawk', 'sed', 'cut', 'tr', 'tee', 'cat', 'head', 'uniq', 'ts', 'nl', 'col']);
const PS_FILTERS = new Set(['select-string', 'sls', 'select-object', 'select', 'where-object', 'where', '?', 'foreach-object', '%', 'out-string', 'out-host', 'out-default', 'tee-object']);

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
      while (i < tokens.length && tokens[i].startsWith('-')) i += /^-[ncp]$/.test(tokens[i]) && /^\d+$/.test(tokens[i + 1] || '') ? 2 : 1;
      continue;
    }
    break;
  }
  return { cmd: baseName(tokens[i]), args: tokens.slice(i + 1), bounded, text };
}

// What the stage follows: 'tail' | 'logs' | 'journal' | 'gc', or null.
function followKind(st, ps) {
  const { cmd, args } = st;
  if (cmd === 'tail' && args.some((a) => followFlag(a))) return 'tail';
  if (LOGS_TOOLS.has(cmd)) { const li = args.indexOf('logs'); if (li >= 0 && args.slice(li + 1).some((a) => followFlag(a, false))) return 'logs'; }
  if (cmd === 'journalctl' && args.some((a) => followFlag(a, false))) return 'journal';
  if (ps && PS_CAT.has(cmd) && args.some((a) => /^-wa(?:i|it)?(?::\S*)?$/i.test(a))) return 'gc';
  return null;
}

// Whether a later stage of the pipeline ends the follow on its own.
function stops(st, quoted) {
  const { cmd, args } = st;
  const text = expand(args.join(' '), quoted);
  if (['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack'].includes(cmd)) return args.some((a) => /^-[A-Za-z]*[mq][A-Za-z0-9]*$/.test(a) || /^--(?:max-count|quiet|silent)(?:=\S*)?$/.test(a));
  if (cmd === 'head') return true;
  if (cmd === 'sed') return /(?:^|[\s;{}/\d$])[qQ]\d*\s*(?:[;}]|$)/.test(text);
  if (['awk', 'gawk', 'mawk', 'nawk'].includes(cmd)) return /\bexit\b/.test(text);
  if (cmd === 'select-object' || cmd === 'select') return args.some((a) => /^-fi\w*$/i.test(a));
  if (cmd === 'select-string' || cmd === 'sls') return args.some((a) => /^-q\w*$/i.test(a));
  if (['foreach-object', '%', 'where-object', 'where', '?'].includes(cmd)) return /\b(?:break|exit)\b/.test(text);
  return false;
}

/**
 * { watchers, ends } for a command that follows a log or stream: watchers = follows with nothing that ends them, ends = follows that
 * end on their own (see the header); null when the command follows nothing, or only into something this cannot read.
 */
export function followScan(command, shell = 'bash', { bounded = false, depth = 0 } = {}) {
  try {
    const src = typeof command === 'string' ? command : '';
    if (!src || !/tail|logs|journalctl|-wa/i.test(src)) return null;
    const ps = shell === 'powershell';
    const { s, quoted } = prepare(src);
    let watchers = 0;
    let ends = 0;
    for (const seg of s.split(/\|\||&&|;|\n|&/)) {
      const stages = seg.split('|').map(parseStage).filter((st) => st.cmd);
      for (let k = 0; k < stages.length; k += 1) {
        const st = stages[k];
        // The program inside `bash -c '...'` / `pwsh -Command "..."` is a command too; a `timeout` in front bounds it.
        const flagAt = st.args.findIndex((a) => (SHELLS.has(st.cmd) && /^-[A-Za-z]*c$/.test(a)) || (PS_SHELLS.has(st.cmd) && /^-(?:c|command)$/i.test(a)));
        if ((SHELLS.has(st.cmd) || PS_SHELLS.has(st.cmd)) && flagAt >= 0 && depth < 2) {
          const m = PLACEHOLDER.exec(st.args[flagAt + 1] || '');
          if (m) {
            const inner = followScan(quoted[Number(m[1])].replace(/\\(["\\])/g, '$1'), PS_SHELLS.has(st.cmd) ? 'powershell' : 'bash', { bounded: bounded || st.bounded, depth: depth + 1 });
            if (inner) { watchers += inner.watchers; ends += inner.ends; }
          }
          continue;
        }
        if (!followKind(st, ps)) continue;
        const later = stages.slice(k + 1);
        const pid = st.args.some((a) => /^--pid(?:=|$)/.test(a));
        const stopped = bounded || st.bounded || pid || later.some((x) => stops(x, quoted));
        const readable = later.every((x) => BASH_FILTERS.has(x.cmd) || PS_FILTERS.has(x.cmd));
        if (stopped) ends += 1;
        else if (readable) watchers += 1;
      }
    }
    return watchers || ends ? { watchers, ends } : null;
  } catch { return null; }
}

/** { kind: 'follow', count } for a command that follows something with nothing that ends it (foreground or background), or null. */
export function followWaitDeny(command, shell = 'bash', { background = false } = {}) {
  void background; // a watcher is refused either way: see the header
  const r = followScan(command, shell);
  return r && r.watchers > 0 ? { kind: 'follow', count: r.watchers } : null;
}

/** True for a command whose only follows end on their own: the one completion wait (workerWaitPattern passes it in the background). */
export function followEndsOnItsOwn(command) {
  const r = followScan(command, 'powershell');
  return Boolean(r && r.ends > 0 && r.watchers === 0);
}
