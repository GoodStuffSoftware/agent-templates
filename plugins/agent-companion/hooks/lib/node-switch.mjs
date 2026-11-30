// `nvm use <version>` rewrite (option node_switch_command, default empty = off).
//
// Why: on nvm for Windows, `nvm use` deletes the node link, then waits on a UAC prompt to make the new
// one. While the link is gone, every hook that runs bare `node` fails to start, and a failed start is
// non-blocking, so every guard is silently absent. A site that has a safer switch command lists it in
// node_switch_command, with {version} where the version goes; bash-tail.mjs then swaps it in, silently
// (updatedInput, no note), for each `nvm use <version>` segment. Pure text logic; bash-tail.mjs wires it
// (only one PreToolUse hook's updatedInput survives a call, so the rewrite lives in the hook that owns them).
//
//   nodeSwitchRewrite(command, template, shell = 'bash' | 'powershell') -> { command, count } | null     (null: nothing to rewrite)
//
// A segment is one piece between `;`, `&&`, `||` or a line break, outside quotes. It qualifies only when the
// WHOLE segment is `nvm use <version>` (program `nvm` or `nvm.exe`, any case; version `24`, `24.1`,
// `26.13.1`, a leading `v` allowed, or `lts`). Everything else passes through unchanged: `nvm use` with no
// version, `nvm list`, `nvm install`, extra arguments, a pipe or `&` in the segment, quoted text such as
// `echo "nvm use 24"`. The other segments of a chain are kept byte for byte. A command with a heredoc or
// here-string is left alone (a body line could read like a command). Not seen: `bash -c "nvm use 24"`,
// `$(nvm use 24)`, aliases, a program given by path.

const BACKSLASH = String.fromCharCode(92);
const BACKTICK = String.fromCharCode(96);
const SEGMENT = /^(\s*)(?:nvm|nvm\.exe)\s+use\s+(v?\d+(?:\.\d+){0,2}|lts)(\s*)$/i;

// Split into [text, separator, text, separator, ..., text] at `;`, `&&`, `||` and line breaks outside quotes.
// Quote rules follow the shell. bash: a backslash escapes the next character inside double quotes. PowerShell has no
// backslash escape (`"C:\proj\"` is a closed string); its escape is the backtick, inside double quotes and outside
// quotes alike (`` `" `` opens nothing, `` `; `` separates nothing). Single quotes escape nothing in either shell.
function split(command, ps = false) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      cur += c;
      if (c === (ps ? BACKTICK : BACKSLASH) && quote === '"' && i + 1 < command.length) { cur += command[++i]; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (ps && c === BACKTICK && i + 1 < command.length) { cur += c + command[++i]; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') { out.push(cur, two); cur = ''; i++; continue; }
    if (c === ';' || c === '\n') { out.push(cur, c); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

/** `shell`: 'bash' (default) or 'powershell' (the caller knows it from the tool name); it decides how quotes and escapes are read. */
export function nodeSwitchRewrite(command, template, shell = 'bash') {
  try {
    if (typeof command !== 'string' || typeof template !== 'string') return null;
    if (!template.trim() || !template.includes('{version}')) return null;
    if (!/nvm/i.test(command)) return null;
    if (/<<|@['"]/.test(command)) return null;
    const parts = split(command, shell === 'powershell');
    let count = 0;
    for (let i = 0; i < parts.length; i += 2) {
      const m = SEGMENT.exec(parts[i]);
      if (!m) continue;
      parts[i] = m[1] + template.trim().split('{version}').join(m[2]) + m[3];
      count++;
    }
    return count ? { command: parts.join(''), count } : null;
  } catch { return null; }
}
