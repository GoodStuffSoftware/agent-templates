// Push-delete guard: a `git push` that deletes refs on the remote is denied unless the
// command carries the destructive-git ack (`# guard-ack: destructive-git`), the marker
// the operator's command guard uses for the same class of command.
//
// Deleting forms: a refspec with an empty source (`:ref`, `+:ref`, quoted or not),
// --delete, a short option cluster holding d (`-d`, `-fd`), --prune and --mirror.
// Defence in depth for the 2026-10-18 incident, where a wrapped `git push origin
// $M:refs/heads/b` ran with M empty and deleted the branch: the hook cannot see a
// shell variable's value, so `$M:ref` is allowed (the queue wrap now keeps M set);
// a literal empty source is not.
//
// One exception: the merged-branch clean-up grammar the operator's command guard
// (hooks/command-guard.mjs under the Claude home) proves merged before it allows,
// `git -C <X:/abs/path> push <remote> --delete <name>...` or `... push <remote> :<name>...`
// as the whole command, is left to that guard when it is installed.
//
// Second exception, merged branches: `git [-C <dir>] push <remote> --delete <name>...` (or -d) is allowed when every name's
// remote-tracking ref is an ancestor of the remote's default-branch tracking ref (refs/remotes/<remote>/HEAD), so the delete
// loses no commit this clone knows of. Local refs only: the hook never reaches the network, so what it knows must be
// fresh: FETCH_HEAD, or each tracking ref's newest reflog entry, written in the last 15 minutes. A commit pushed to the
// branch from elsewhere after that fetch or update is still not seen. Nothing else qualifies: the `:ref` form (what an empty variable produces),
// --prune, --mirror, tags, main, master, the default and guard.mergeTarget, and any command that runs something before the
// delete (a `cd <dir> &&` is fine) or pushes again after it. A missing ref, a git error or timeout, or any doubt keeps the
// refusal.
// For the PowerShell tool the command is read both as bash and as PowerShell, and a delete found by either reading counts.
// A second, cruder check (psBackstop) then denies anything that still looks like deleting a protected branch.
// poll-guard.mjs wires it. Fails open.
//
// Threat model: this guard catches a worker's mistakes, not a worker that sets out to hide a command. It must stop any command
// a worker could plausibly write by accident that pushes to or deletes a protected branch (and, for the stopped-worker limit,
// anything that runs git outside the worker's repository). It must not refuse normal commands. In PowerShell it refuses what
// it cannot read with certainty. Forms that only appear when someone hides a command on purpose are out of scope.

import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { scanCommand, skipDollarParen, wordsOf } from './resource-gate.mjs';

export const PUSH_DELETE_ACK = /guard-ack:\s*destructive-git\b/;
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path']);
const PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);
const CLEANUP_GRAMMAR = /^git +-C +[A-Za-z]:\/[A-Za-z0-9._/-]* +push +[A-Za-z0-9._-]+(?: +--delete(?: +[A-Za-z0-9._/-]+)+|(?: +:[A-Za-z0-9._/-]+)+)$/;
// Commands that run the command given to them.
const PREFIX_CMDS = new Set(['env', 'command', 'time', 'nohup', 'nice', 'sudo', 'exec', 'timeout', 'xargs', 'stdbuf', 'ionice']);
// Where that command starts. `echo` and `printf` are here so that a printed preview of a delete is not read as one.
const PREFIX_TARGETS = new Set(['git', 'bash', 'sh', 'zsh', 'dash', 'ksh', 'echo', 'printf']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);

export const PUSH_DELETE_MSG = 'Remote delete refused: this `git push` deletes refs on the remote (an empty-source refspec `:<ref>` or `+:<ref>`, --delete, -d, --prune or --mirror). '
  + 'If a source was meant to be there, a shell variable was empty: check it before pushing. '
  + 'If the delete is intended: first push a backup ref of what it deletes (`git push <remote> <sha>:refs/heads/backup/<branch>-pre-<reason>-YYYY-MM-DD`) and verify it, '
  + 'then re-run the command with `# guard-ack: destructive-git` appended. '
  + 'No ack is needed when every branch is already merged into the default branch and this clone fetched or updated it in the last 15 minutes: '
  + 'run `git fetch <remote>` first as its own command, then `git -C <dir> push <remote> --delete <name>...` on its own.';

const base = (w) => String(w).replace(/\\/g, '/').split('/').pop().replace(/\.exe$/i, '').toLowerCase();

// The words of one segment without shell keywords, assignments and prefix commands.
function bareWords(rawWords) {
  let w = rawWords.slice();
  for (;;) {
    while (w.length && (SHELL_KEYWORDS.has(w[0]) || ASSIGNMENT.test(w[0]))) w = w.slice(1);
    if (!w.length || !PREFIX_CMDS.has(base(w[0]))) return w;
    // Their options take values (`timeout 60`, `nice -n 10`, `sudo -u bob`, `xargs -n 1`), so go to the command itself. A `git`
    // followed by `git` is such a value (`sudo -u git git push`).
    const at = w.findIndex((x, k) => k > 0 && !ASSIGNMENT.test(x) && PREFIX_TARGETS.has(base(x)) && (base(x) !== 'git' || base(w[k + 1] ?? '') !== 'git'));
    if (at > 0) { w = w.slice(at); continue; }
    w = w.slice(1);
    while (w.length && w[0].startsWith('-')) w = w.slice(1);
  }
}

// The arguments of a `git push`: the first deleting option (`flag`, or null), the positional words (remote, refspecs) and the
// `-C` folders. Null for anything else, and for a dry run.
function parsePush(w) {
  if (!w.length || base(w[0]) !== 'git') return null;
  const dirs = [];
  let i = 1;
  while (i < w.length && w[i].startsWith('-')) {
    if (w[i] === '-C') dirs.push(w[i + 1]);
    if (w[i] === '--git-dir') dirs.push(null);
    i += GIT_VALUE_OPTS.has(w[i]) ? 2 : 1;
  }
  if (w[i] !== 'push') return null;
  const args = w.slice(i + 1);
  const end = args.indexOf('--');
  const optArgs = end < 0 ? args : args.slice(0, end);
  if (optArgs.includes('--dry-run') || optArgs.some((a) => /^-[A-Za-z0-9]*n/.test(a) && !a.startsWith('--'))) return null; // changes nothing
  const positional = [];
  let flag = null;
  let opts = true;
  for (let j = 0; j < args.length; j += 1) {
    const a = args[j];
    if (opts && a === '--') { opts = false; continue; }
    if (opts && a.startsWith('--')) {
      if (a === '--delete' || a === '--prune' || a === '--mirror') flag ??= a;
      if (PUSH_VALUE_OPTS.has(a)) j += 1;
      continue;
    }
    if (opts && /^-[A-Za-z0-9]/.test(a)) {
      const letters = a.slice(1);
      for (let k = 0; k < letters.length; k += 1) {
        if (letters[k] === 'd') flag ??= '-d';
        if (letters[k] === 'o') { if (k === letters.length - 1) j += 1; break; } // -o takes a value
      }
      continue;
    }
    positional.push(a);
  }
  return { dirs, flag, positional };
}

const IEX = new Set(['iex', 'invoke-expression']);

// In PowerShell `&` and `.` call the command that follows.
const callWords = (words, shell) => {
  let w = bareWords(words);
  if (shell === 'powershell') while (w[0] === '.' || w[0] === '&') w = w.slice(1);
  return w;
};

// The commands bash runs from inside `command`: the text of every `$( ... )` and backtick pair, nested ones included, outside
// '...', comments and quoted here-documents. An opener with no match gives the rest of the text. `body`: the text is the body of an
// unquoted here-document, where quotes and # are ordinary characters.
function substitutions(command, out = [], level = 0, body = false) {
  const s = command;
  const docs = new Map(body ? [] : scanCommand(s).heredocs.filter((h) => h.from >= 0).map((h) => [h.from, h]));
  const add = (text) => { out.push(text); if (level < 20) substitutions(text, out, level + 1); };
  let quoted = false; // inside "..."
  for (let i = 0; i < s.length; i += 1) {
    const doc = quoted ? null : docs.get(i);
    if (doc && doc.to > i) {
      if (!doc.quoted) substitutions(s.slice(i, doc.to), out, level, true);
      i = doc.to - 1;
      continue;
    }
    const c = s[i];
    const n = s[i + 1];
    if (c === '\\') i += 1;
    else if (c === '$' && n === '(') {
      const end = skipDollarParen(s, i);
      add(s.slice(i + 2, end));
      i = end;
    } else if (c === '`') {
      let end = i + 1;
      while (end < s.length && s[end] !== '`') end += s[end] === '\\' ? 2 : 1;
      add(s.slice(i + 1, end).replace(quoted ? /\\([`$\\"])/g : /\\([`$\\])/g, '$1'));
      i = end;
    } else if (body) continue;
    else if (c === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (c === '$' && n === "'") {
      for (i += 2; i < s.length && s[i] !== "'"; i += 1) if (s[i] === '\\') i += 1;
    } else if (c === "'") {
      const end = s.indexOf("'", i + 1);
      i = end < 0 ? s.length : end;
    } else if (c === '#' && (i === 0 || /[\s;&|(]/.test(s[i - 1]))) {
      const end = s.indexOf('\n', i);
      i = end < 0 ? s.length : end - 1;
    }
  }
  return out;
}

/** The deleting form in one segment's words ('empty-source :x' | '--delete' | ...), or null. `subs`: also read `$(...)` and backticks in a wrapped shell. */
export function pushDeleteInWords(rawWords, depth = 0, shell = 'bash', subs = shell === 'bash') {
  const w = callWords(rawWords, shell);
  if (!w.length) return null;
  const cmd = base(w[0]);
  if (shell === 'powershell' && IEX.has(cmd) && depth < 2) {
    return pushDeleteHits(w.slice(1).filter((a) => !/^-c/i.test(a)).join(' '), depth + 1, shell, subs);
  }
  if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(cmd) && depth < 2) {
    const i = w.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
    return i >= 0 && w[i + 1] !== undefined ? pushDeleteHits(w[i + 1], depth + 1, 'bash', subs) : null;
  }
  const push = parsePush(w);
  if (!push) return null;
  if (push.flag) return push.flag;
  // positional[0] is the remote; the rest are refspecs.
  const empty = push.positional.slice(1).find((r) => /^\+?:./.test(r));
  return empty ? `empty-source ${empty}` : null;
}

// Every character PowerShell takes as a quote.
const PS_QUOTE_CHARS = /['"\u2018-\u201E]/g;

// Can the command hold a `push` at all? The text is looked at as the shell would join it: PowerShell drops backticks and quotes
// (`pu`sh`), bash drops a backslash-newline and the backslash before a letter (`pus\h`).
const mentionsPush = (s, shell) => (shell === 'powershell'
  ? /push/i.test(s.replace(/`/g, '').replace(PS_QUOTE_CHARS, ''))
  : /push/.test(s.replace(/\\\n/g, '').replace(/\\([A-Za-z])/g, '$1')));

/** The first deleting push in a command line, or null. Never throws. `subs` is off for everything read from a PowerShell command. */
export function pushDeleteHits(command, depth = 0, shell = 'bash', subs = shell === 'bash') {
  try {
    const s = String(command ?? '');
    if (!mentionsPush(s, shell)) return null;
    const texts = subs && shell === 'bash' ? [s, ...substitutions(s)] : [s];
    for (const as of shell === 'powershell' ? ['bash', 'powershell'] : ['bash']) {
      for (const text of texts) {
        for (const seg of scanCommand(text, as).segments) {
          const hit = pushDeleteInWords(wordsOf(seg.text, as, { exact: shell === 'bash' }), depth, as, subs);
          if (hit) return hit;
        }
      }
    }
    return null;
  } catch { return null; }
}

// --- PowerShell backstop -------------------------------------------------------------------------------
// The readings above follow PowerShell's rules, and any rule they miss is a delete that gets through. This one follows none: it
// takes the backticks and quotes out, cuts at every separator, and denies a piece that holds `git`, later `push`, and later a
// delete of a protected branch. So wrapper strings (iex, powershell -c, cmd /c, Start-Process) are judged too. The price is that
// text which only mentions such a command (a commit message, a comment) is denied as well.
const PROTECTED = ['main', 'master', 'head'];

// The pieces of each simplified copy: quotes dropped or turned into blanks ('x':main is two arguments), parentheses cutting or
// not (`git -C (pwd) push`, `-ArgumentList @('push', ...)`).
function backstopPieces(command) {
  const joined = String(command)
    .replace(/`(?:\r\n|\r|\n)/g, ' ') // a line continuation
    .replace(/`/g, '')
    .replace(/[\d*]?>&\d/g, ' '); // 2>&1 is not a separator
  const pieces = [];
  for (const copy of [joined.replace(PS_QUOTE_CHARS, ''), joined.replace(PS_QUOTE_CHARS, ' ')]) {
    pieces.push(...copy.split(/[;|&(){}\r\n]/), ...copy.replace(/@?\(|\)/g, ' ').split(/[;|&{}\r\n]/));
  }
  return pieces.map((p) => p.replace(/^\s*(?:\$[\w:]+\s*\+?=\s*)+/, '').split(/[\s,]+/).filter(Boolean));
}

// What one piece deletes: { flag } for --mirror and --prune, else the names deleted as [{ hit, name }].
function backstopDeletes(words) {
  const git = words.findIndex((w) => base(w) === 'git');
  const push = git < 0 ? -1 : words.findIndex((w, k) => k > git && w.toLowerCase() === 'push');
  if (push < 0) return { names: [] };
  const rest = words.slice(push + 1);
  const all = rest.find((w) => /^--(?:mirror|prune)$/i.test(w));
  if (all) return { flag: all.toLowerCase() };
  const flag = rest.some((w) => /^--delete$/i.test(w)) ? '--delete' : rest.some((w) => /^-[vqnfu46]*d[vqnfud46]*$/i.test(w)) ? '-d' : null;
  const short = (w) => w.replace(/^\+?:?/, '').replace(/^(?:refs\/)?heads\//i, '').toLowerCase();
  const names = rest.filter((w) => /^\+?:./.test(w)).map((w) => ({ hit: `empty-source ${w}`, name: short(w) }));
  if (flag) names.push(...rest.filter((w) => !w.startsWith('-')).map((w) => ({ hit: flag, name: short(w) })));
  return { names };
}

// guard.mergeTarget and each remote's default branch, as this clone knows them.
function extraProtected(cwd, until) {
  const out = [];
  try {
    const git = gitRunner(Math.min(until, Date.now() + GIT_MS));
    const target = git(cwd, ['config', '--get-all', 'guard.mergeTarget']);
    if (target.status === 0) for (const t of target.stdout.split(/\r?\n/).filter(Boolean)) out.push(t, t.split('/').pop());
    const heads = git(cwd, ['for-each-ref', '--format=%(symref)', 'refs/remotes/*/HEAD']);
    if (heads.status === 0) for (const h of heads.stdout.split(/\r?\n/).filter(Boolean)) out.push(h.replace(/^refs\/remotes\/[^/]+\//, ''));
  } catch { /* the built-in names still apply */ }
  return out.map((n) => n.toLowerCase());
}

/** A PowerShell command that looks like deleting a protected branch: the deleting form, or null. Never throws. */
export function psBackstop(command, cwd = null, { until = Date.now() + DEADLINE_MS } = {}) {
  try {
    const pieces = backstopPieces(command);
    const found = [];
    for (const words of pieces) {
      const d = backstopDeletes(words);
      if (d.flag) return d.flag;
      found.push(...d.names);
    }
    if (!found.length) return null;
    const known = (list) => found.find((f) => list.includes(f.name) || list.includes(f.name.split('/').pop()));
    return (known(PROTECTED) ?? (cwd ? known(extraProtected(cwd, until)) : undefined))?.hit ?? null;
  } catch { return null; }
}

function commandGuardInstalled(env = process.env) {
  const home = env.CLAUDE_CONFIG_DIR || join(env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude');
  return existsSync(join(home, 'hooks', 'command-guard.mjs'));
}

// A literal path or name: nothing the shell would expand.
const DIR = /("[^"$`\\\n]+"|'[^'\n]+'|[A-Za-z0-9._/:-]+)/.source;
const REMOTE = '([A-Za-z0-9._][A-Za-z0-9._-]*)';
const NAME = '[A-Za-z0-9_][A-Za-z0-9._/-]*';
const MERGED_DELETE = new RegExp(`^\\s*(?:cd +${DIR} *&& *)?git +(?:-C +${DIR} +)?push +(?:(?:-q|--quiet) +)*`
  + `(?:${REMOTE} +(?:--delete|-d)|(?:--delete|-d) +${REMOTE}) +(${NAME}(?: +${NAME})*)(?: +2>&1)?(?= *(?:$|[;|\\n]|&&))`);
const GIT_MS = 1500;
const DEADLINE_MS = 5000; // the merged-branch check's own budget
const SHARED_MS = 7000; // the merged-branch check and the telemetry lookup together, inside the 10 s row timeout
const FRESH_MS = 15 * 60 * 1000;

// When this working tree last fetched (FETCH_HEAD), or 0.
function fetchedAt(git, dir) {
  try {
    const r = git(dir, ['rev-parse', '--git-path', 'FETCH_HEAD']);
    return r.status === 0 ? statSync(resolve(dir, r.stdout.trim())).mtimeMs : 0;
  } catch { return 0; }
}

// When the tracking ref last changed (its newest reflog entry), or 0.
function refUpdatedAt(git, dir, ref) {
  const r = git(dir, ['log', '-g', '-1', '--format=%gd', '--date=unix', ref, '--']);
  const m = r.status === 0 && /@\{(\d+)\}/.exec(r.stdout);
  return m ? Number(m[1]) * 1000 : 0;
}

// Local git only: the hook must never reach the network. No call runs past `until`.
function gitRunner(until) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) delete env[k];
  return (cwd, args) => {
    const left = until - Date.now();
    if (left < 1) throw new Error('out of time');
    return spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: Math.min(GIT_MS, Math.ceil(left)), killSignal: 'SIGKILL' });
  };
}

const unquote = (p) => p.replace(/^(["'])(.*)\1$/, '$2');
const nativePath = (p) => (process.platform === 'win32' ? p.replace(/^\/([a-z])(?=\/|$)/i, '$1:') : p);

/** True only when the command is a delete of branches that are all merged into the remote's default branch. Never throws. */
export function deletesOnlyMerged(command, cwd, { now = Date.now(), until = Date.now() + DEADLINE_MS } = {}) {
  try {
    const m = MERGED_DELETE.exec(command);
    if (!m || !cwd || /\bpush\b/.test(command.slice(m[0].length))) return false;
    const [, cdDir, cDir, r1, r2, list] = m;
    let dir = cwd;
    for (const d of [cdDir, cDir]) if (d) dir = resolve(dir, nativePath(unquote(d)));
    const remote = r1 ?? r2;
    const git = gitRunner(Math.min(until, Date.now() + DEADLINE_MS));
    // The tracking refs must describe the remote pushed to, mapped the standard way.
    const fetchUrl = git(dir, ['remote', 'get-url', '--all', remote]);
    const pushUrl = git(dir, ['remote', 'get-url', '--push', '--all', remote]);
    if (fetchUrl.status !== 0 || pushUrl.status !== 0 || fetchUrl.stdout !== pushUrl.stdout) return false;
    const spec = git(dir, ['config', '--get-all', `remote.${remote}.fetch`]);
    const standard = `refs/heads/*:refs/remotes/${remote}/*`;
    if (spec.status !== 0 || spec.stdout.split(/\r?\n/).filter(Boolean).some((x) => x.replace(/^\+/, '') !== standard)) return false;
    const target = git(dir, ['config', '--get-all', 'guard.mergeTarget']);
    if (target.status !== 0 && target.status !== 1) return false;
    const kept = new Set(['main', 'master', 'HEAD', ...target.stdout.split(/\r?\n/).filter(Boolean).map((t) => t.split('/').pop())]);
    // One listing, matched exactly: a name that differs only in case must not resolve on a case-insensitive disk.
    const prefix = `refs/remotes/${remote}/`;
    const listed = git(dir, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', prefix, 'refs/tags/']);
    if (listed.status !== 0 || listed.stderr) return false;
    const refs = new Map();
    let head = null;
    for (const line of listed.stdout.split(/\r?\n/)) {
      const [ref, tip, symref] = line.split('\t');
      if (ref === `${prefix}HEAD`) head = symref;
      else if (tip) refs.set(ref, tip);
    }
    const baseTip = head?.startsWith(prefix) && refs.get(head);
    if (!baseTip) return false;
    const fetchFresh = now - fetchedAt(git, dir) <= FRESH_MS;
    for (const name of list.split(/ +/)) {
      const short = name.startsWith('refs/heads/') ? name.slice('refs/heads/'.length) : name;
      if (prefix + short === head || kept.has(short) || kept.has(short.split('/').pop())) return false;
      if (short === name && refs.has(`refs/tags/${name}`)) return false; // could name the tag
      const tip = refs.get(prefix + short);
      if (!tip || git(dir, ['merge-base', '--is-ancestor', tip, baseTip]).status !== 0) return false;
      if (!fetchFresh && now - refUpdatedAt(git, dir, prefix + short) > FRESH_MS) return false;
    }
    return true;
  } catch { return false; }
}

// For a refused delete's telemetry row: were the deleted branches' tips already in the remote's default branch? true: every one
// (the refusal cost nothing but a retry), false: at least one was not (commits would have been lost), null: not known. Read from
// this clone's tracking refs as they are, no fetch and no freshness test. Never throws.
const TIP_MS = 2000;
// A command that names another repository or moves the folder in a way that is not followed here gives null, not a wrong answer.
const OTHER_REPO = /--(?:git-dir|work-tree)\b|\bGIT_(?:DIR|WORK_TREE)\s*=|(?:^|[\s;&|(])(?:pushd|popd|Push-Location|Pop-Location)\b/i;
// PowerShell's location commands. One plain path after them is followed; anything else leaves the folder unknown (undefined).
const PS_CD = new Set(['cd', 'chdir', 'sl', 'set-location', 'push-location', 'pushd']);
const PS_LOST = new Set(['popd', 'pop-location', ...IEX]);
function psTarget(args) {
  const a = /^-(?:path|literalpath)$/i.test(args[0] ?? '') ? args.slice(1) : args;
  const t = a.length === 1 ? a[0] : '';
  return !t || /^[-+~]|[$`*?[\]]|^\\\\|^[^\\/]{2,}:/.test(t) ? undefined : t.replace(/\\/g, '/');
}

export function deletedTipMerged(command, cwd, { until = Date.now() + TIP_MS, shell = 'bash' } = {}) {
  try {
    const ps = shell === 'powershell';
    if (!cwd || (ps ? /--(?:git-dir|work-tree)\b|\bGIT_(?:DIR|WORK_TREE)\b/i : OTHER_REPO).test(String(command))) return null;
    const segments = scanCommand(String(command), shell).segments;
    const wordsIn = (s) => wordsOf(s.text, shell, { exact: !ps });
    // With two deleting pushes one answer cannot stand for both.
    if (segments.filter((s) => pushDeleteInWords(wordsIn(s), 0, shell)).length > 1) return null;
    let dir = cwd;
    for (const seg of segments) {
      const words = wordsIn(seg);
      const w = callWords(words, shell);
      if (ps && w.length) {
        const cmd = base(w[0]);
        if (PS_LOST.has(cmd) || words[0] === '.') return null; // a dot-sourced script can move too
        if (PS_CD.has(cmd)) {
          const to = psTarget(w.slice(1));
          if (to === undefined) return null;
          dir = resolve(dir, nativePath(to));
          continue;
        }
      }
      if (!ps && w[0] === 'cd') { if (!w[1] || /[$`]|^-$/.test(w[1])) return null; dir = resolve(dir, nativePath(unquote(w[1]))); continue; }
      const push = parsePush(w);
      if (!push) { if (pushDeleteInWords(w, 0, shell)) return null; continue; } // a wrapped shell: not followed
      const [remote, ...refs] = push.positional.filter((a) => !/[<>]/.test(a));
      const names = push.flag === '--delete' || push.flag === '-d' ? refs
        : refs.filter((r) => /^\+?:./.test(r)).map((r) => r.replace(/^\+?:/, ''));
      if (!push.flag && !names.length) continue;
      if (words.some((x) => base(x) === 'xargs')) return null; // more names can come from its input
      if (push.flag === '--prune' || push.flag === '--mirror' || !names.length) return null;
      for (const d of push.dirs) { if (!d || /[$`]/.test(d)) return null; dir = resolve(dir, nativePath(unquote(d))); }
      if ([remote, ...names].some((a) => /[$`*]/.test(a))) return null;
      const git = gitRunner(Math.min(until, Date.now() + TIP_MS));
      const prefix = `refs/remotes/${remote}/`;
      const head = git(dir, ['symbolic-ref', '-q', `${prefix}HEAD`]);
      if (head.status !== 0) return null;
      const headRef = head.stdout.trim();
      let unknown = false;
      for (const name of names) {
        const short = name.replace(/^refs\/heads\//, '');
        if (short.startsWith('refs/') || prefix + short === headRef) { unknown = true; continue; } // a tag, or the default itself
        const tip = git(dir, ['rev-parse', '--verify', '-q', `${prefix}${short}^{commit}`]);
        if (tip.status !== 0) { unknown = true; continue; }
        const anc = git(dir, ['merge-base', '--is-ancestor', tip.stdout.trim(), headRef]).status;
        if (anc === 1) return false;
        if (anc !== 0) unknown = true;
      }
      return unknown ? null : true;
    }
    return null;
  } catch { return null; }
}

// `M=; git push origin $M:refs/heads/x`: the variable is emptied in the same command, so the source is empty.
function emptyVariableSource(command) {
  for (const m of command.matchAll(/(?:^|[;&|\n])\s*([A-Za-z_]\w*)=(?:""|'')?(?=\s*(?:$|[;&|\n]))/g)) {
    const name = m[1];
    const rest = command.slice(m.index + m[0].length);
    if (new RegExp(`(?:^|[\\s;&|])${name}=[^\\s;&|]`).test(rest)) continue;
    const use = new RegExp(`^git\\b[^;&|\\n]*\\bpush\\b[^;&|\\n]* \\+?"?\\$\\{?${name}\\}?"?:[^ ;&|]`);
    if (rest.split(/[;&|\n]+/).some((seg) => use.test(seg.trim()))) return `empty-source from empty ${name}`;
  }
  return null;
}

/** Hook entry: { kind: 'push-delete', message, mode: 'deny', detail, rule, tipMerged } or null. */
export function pushDeleteGuard(payload, { env = process.env, guardInstalled = commandGuardInstalled, now } = {}) {
  const command = payload?.tool_input?.command;
  if (typeof command !== 'string' || PUSH_DELETE_ACK.test(command)) return null;
  const shell = payload?.tool_name === 'PowerShell' ? 'powershell' : 'bash';
  const parsed = pushDeleteHits(command, 0, shell) ?? emptyVariableSource(command);
  const until = Date.now() + SHARED_MS;
  const backstop = shell === 'powershell' ? psBackstop(command, payload?.cwd, { until }) : null;
  const hit = parsed ?? backstop;
  if (!hit) return null;
  if (CLEANUP_GRAMMAR.test(command.trim()) && guardInstalled(env)) return null;
  // A delete of a protected branch is never a merged-branch clean-up, whatever else the command starts with.
  if (!backstop && (hit === '--delete' || hit === '-d') && deletesOnlyMerged(command, payload?.cwd, { now, until })) return null;
  const rule = hit.startsWith('empty-source from empty ') ? 'empty-variable-source' : hit.split(' ')[0];
  return { kind: 'push-delete', message: PUSH_DELETE_MSG, mode: 'deny', detail: `${hit}: ${command}`, rule, tipMerged: deletedTipMerged(command, payload?.cwd, { until, shell }) };
}
