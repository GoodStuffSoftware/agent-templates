#!/usr/bin/env node
// api-worker.mjs — run a WRITER brief on the Agent SDK with the Console API key, so the work is billed to the plan's
// API credits (workers workspace) and not to the subscription. The plan's API credits cover the Claude API and the
// Agent SDK, NOT Claude Code, so this never runs `claude -p` (platform.claude.com api-credits-for-subscribers).
//
//   node api-worker.mjs run [--mode write | --mode plan --plan-file <f>] --brief-file <f> --cwd <worktree> [--model sonnet] [--max-usd 3] [--max-turns 60]
//                           [--workspace-id <id>] [--result-file <f>] [--meta <label>]
//                           [--allow-read <dir>]... [--allow-write <dir>]...   (opt-in dirs inside ~/.claude; see README)
//
// stdout: the worker's final text, then one line `API-WORKER {json}` (status, cost_usd, turns, model, apiKeySource, reason).
// Exit: 0 done; 2 bad usage; 3 refused before any work (no key, no workspace id, Opus, budget, wrong auth source: nothing was
// spent); 4 the run stopped or failed (spend cap, turn cap, error): the worktree may hold partial work, read the text.
// Run it in the background (run_in_background) and wait for its notification: a foreground Bash call is cut at 10 minutes.
//
// Guarantees (docs checked 2026-11-15, https://code.claude.com/docs/en/agent-sdk/typescript and /env-vars):
//   - the child env is rebuilt from a small allow-list (sdkEnv in lib/api-sdk-run.mjs): the key goes in ANTHROPIC_API_KEY only, the
//     OAuth/auth-token variables are removed, CLAUDE_CONFIG_DIR is a private empty dir (no subscription login to fall back on);
//   - the workspace header goes in ANTHROPIC_CUSTOM_HEADERS ("anthropic-workspace-id: <id>"); with no id the run is refused;
//   - the init message must report apiKeySource "ANTHROPIC_API_KEY" or the run is aborted before any tool runs
//     (tools are also denied by the PreToolUse hook until the init was verified);
//   - api-credits.mjs decide workers (CLI) runs before the run and record workers <usd> after it;
//   - a PreToolUse hook denies shell commands that would print the environment or a secret (envDumpReason);
//   - the key is never printed, logged or written: every output is scrubbed of it.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { spawnSyncHidden } from './lib/proc.mjs';
import { priceUsage } from './lib/pricing.mjs';
import { opt, stateFile, REVIEWER_SESSION_ENV } from '../hooks/lib/context.mjs';
import { loadConfig, resolveKey, resolveTargets, targetOf, recordFailure, TargetError, PRIMARY } from './lib/api-credits.mjs';
import { validKeyShape, scrub, resolveModel, isCapFailure, isEnforcedSpendCap, isWorkspaceLimit } from './lib/api-run.mjs';
import { parseCommands, baseName } from '../hooks/lib/process-kill-guard.mjs';
import { envDumpHits } from '../hooks/lib/env-dump-guard.mjs';
import { accessReason, bashPathReason, normDirs, validateAllowDir, normPath, expandHome, staticDir, claudeDir, isUnder, denyNameReason, WRITE_BLOCKED } from './lib/api-worker-paths.mjs';
import { loadSdk, sdkEnv, initProof, DEFAULT_SDK_VERSION, DEFAULT_COMPACT_WINDOW, compactWindowOption, sdkSettings, REQUIRED_KEY_SOURCE, SDK_READ_DENY } from './lib/api-sdk-run.mjs';

export const WORKSPACE_ENV = 'AC_API_WORKERS_WORKSPACE_ID';
export const CATEGORY = 'workers';
export const DEFAULT_MAX_USD = 3;
export const DEFAULT_MAX_TURNS = 60;
export const HUNG_MS = 15 * 60 * 1000;
export const EXIT = { done: 0, usage: 2, refused: 3, failed: 4 };
// Edit and Write are what a writer needs on top of the reviewer's reads; the shell is Bash (Git Bash on Windows; the SDK's PowerShell tool is off by default).
export const WORKER_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'];
// Plan mode: read-only research plus Write, which the hook narrows to the one plan file. No shell, no Edit.
export const PLAN_TOOLS = ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'Write'];
export const PLAN_DISALLOWED = ['Bash', 'PowerShell', 'Edit', 'MultiEdit'];
export const MODES = ['write', 'plan'];
// With an allowance the broad Read(~/.claude/**) rule is replaced by these file rules; the PreToolUse hook then confines ~/.claude to the allowed dirs.
const ALLOW_READ_DENY = [...SDK_READ_DENY.filter((r) => r !== 'Read(~/.claude/**)'), ...['.credentials.json', 'settings.json', 'settings.local.json'].flatMap((n) => [`Read(~/.claude/${n})`, `Read(~/.claude/**/${n})`]), 'Read(~/.claude/**/secrets/**)'];
const WORKER_DISALLOWED = ['Task', 'Agent', 'Skill', 'TodoWrite', 'NotebookEdit', 'Read(//proc/**)'];
// Destructive git stays with the lead: scoped denials hold in every permission mode.
// Any `git push` (the lead pushes) and `git -C <dir> push|reset --hard` (the -C form dodges a plain prefix rule; gitDenyReason in the hook covers every option order).
export const WORKER_BASH_DENY = [
  ...['push', 'push --force', 'push -f', 'reset --hard', 'clean'].map((s) => `Bash(git ${s}:*)`),
  'Bash(git -C * push:*)', 'Bash(git -C * reset --hard:*)', 'Bash(git -C * clean:*)',
];
// 0.31.81: with allowPush only these two (a plain push) are lifted; every other entry above, the force forms included, stays denied. The hook
// (pushFormReason) judges the rest of the push forms: force, delete, +refspec, :ref and --mirror stay refused whatever the option order.
export const PUSH_ALLOW_LIFTS = ['Bash(git push:*)', 'Bash(git -C * push:*)'];
// Walk each parsed simple command: env assignments, control keywords and sudo are skipped; wrapper commands are unwrapped with their
// option arguments (WRAP_ARGS); the string payload of eval, sh -c and find -exec is scanned again. Unsure = deny: after any wrapper, a
// git word anywhere later is judged too.
const WRAP_ARGS = {
  nice: ['-n', '--adjustment'], time: ['-f', '--format', '-o', '--output'], timeout: ['-s', '--signal', '-k', '--kill-after'],
  env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'], xargs: ['-n', '-I', '-L', '-P', '-s', '-d', '-E', '-a', '-l', '-i', '--max-args', '--replace', '--max-procs', '--delimiter', '--arg-file'],
  stdbuf: ['-i', '-o', '-e'], ionice: ['-c', '-n', '-p', '-t', '-P', '-u'], doas: ['-u', '-C'], command: [], builtin: [], exec: ['-a'], nohup: [], setsid: [], sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U'],
};
const WRAPPERS = new Set(Object.keys(WRAP_ARGS));
const KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', 'call', '{', '(']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const OPAQUE = new Set(['watch', 'flock', 'su', 'runuser', 'busybox', 'script', 'parallel', 'unbuffer', 'chronic', 'sg', 'setpriv', 'chroot', 'strace', 'ltrace', 'taskset', 'numactl', 'xvfb-run']);
const GIT_ARG_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix']);
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const bname = (t) => baseName(t).replace(/\.exe$/i, '').toLowerCase();
// Skip env assignments (quoted ones too) and control keywords.
function skipLead(words, i) {
  while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i].t) || (!words[i].q && KEYWORDS.has(words[i].t)))) i++;
  return i;
}
// Config keys that can hide or re-route a push (aliases, URL rewrites, push URLs, hooks, ssh/credential commands, includes).
const RISKY_KEY = /^(?:alias\.|url\.|remote\.[^.]+\.(?:push|url|mirror)|core\.(?:sshcommand|hookspath|fsmonitor|gitproxy)|credential|include|protocol|pushinsteadof)/i;
// Set only for the duration of one synchronous gitDenyReason call with allowPush (a task whose opt-in allows git push).
let pushOk = false;
// A task that may push still may not force, delete or mirror: force flags (--force, -f, --force-with-lease, --force-if-includes), --delete / -d /
// --prune, --mirror, a +refspec and a :ref refspec (git accepts any unique abbreviation of a long option, so every prefix of those names counts).
const PUSH_LONG_DENY = ['force', 'force-with-lease', 'force-if-includes', 'delete', 'mirror', 'prune'];
export function pushFormReason(args) {
  for (const a of args) {
    if (a.startsWith('--')) {
      const name = a.slice(2).split('=')[0].toLowerCase();
      if (name.length >= 1 && PUSH_LONG_DENY.some((n) => n.startsWith(name))) return 'a force, delete or mirror push stays with the lead';
    } else if (/^-[A-Za-z0-9]+$/.test(a) && /[fd]/.test(a)) return 'a force or delete push (-f, -d) stays with the lead';
    else if (a.startsWith('+') || a.startsWith(':')) return 'a push of a +refspec or a :ref (force or delete) stays with the lead';
  }
  return null;
}
function gitSub(rest) {
  let i = 0;
  while (i < rest.length && rest[i].startsWith('-')) {
    if (rest[i] === '-c' && RISKY_KEY.test(rest[i + 1] || '')) return 'git -c alias.*, url.*, push-URL and hook settings can hide a git push';
    if (/^-c(?:alias|url|core\.(?:sshcommand|hookspath)|credential|include|remote)/i.test(rest[i])) return 'git -c alias.*, url.*, push-URL and hook settings can hide a git push';
    if (/^--config-env=(?:alias|url|core\.(?:sshcommand|hookspath)|credential|include|remote)/i.test(rest[i])) return 'git config aliases and URL rewrites can hide a git push';
    i += GIT_ARG_OPTS.has(rest[i]) ? 2 : 1;
  }
  const sub = (rest[i] || '').toLowerCase();
  if (sub === 'config' && rest.slice(i + 1).some((a) => RISKY_KEY.test(a))) return 'git config of aliases, URL rewrites, push URLs or hooks can hide a git push';
  if (sub === 'push' || sub === 'send-pack' || sub === 'http-push') {
    if (!pushOk) return 'git push stays with the lead';
    const form = pushFormReason(rest.slice(i + 1));
    if (form) return form;
  }
  if (sub === 'reset' && rest.slice(i + 1).some((a) => a === '--hard')) return 'git reset --hard stays with the lead';
  if (sub === 'clean') return 'git clean stays with the lead';
  return null;
}
function gitReasonOf(words, depth) {
  if (depth > 6) return 'the git command could not be checked (nested too deep)';
  let ws = words;
  let wrapped = false;
  for (let guard = 0; guard < 40; guard++) {
    const k = skipLead(ws, 0);
    if (k >= ws.length) break;
    ws = ws.slice(k);
    const b = bname(ws[0].t);
    if (WRAPPERS.has(b)) {
      wrapped = true;
      const takes = WRAP_ARGS[b];
      let i = 1;
      while (i < ws.length) {
        const t = ws[i].t;
        if (t === '--') { i++; break; }
        if (/^[A-Za-z_]\w*=/.test(t) && !ws[i].q) { i++; continue; }
        if (!t.startsWith('-') || t === '-') {
          if (b === 'timeout' && /^\d/.test(t)) { i++; continue; }
          break;
        }
        if (b === 'env') {
          // -S / --split-string carries a whole command line: judge it as one.
          const payload = (t === '-S' || t === '--split-string') ? (ws[i + 1] ? ws[i + 1].t : '') : /^-S./.test(t) ? t.slice(2) : /^--split-string=/.test(t) ? t.slice(15) : null;
          if (payload !== null) { const r = gitReasonIn(payload, depth + 1); if (r) return r; }
        }
        i += takes.includes(t) ? 2 : 1;
      }
      ws = ws.slice(i);
      continue;
    }
    if (OPAQUE.has(b)) {
      // The command line is an argument of a program we cannot unwrap (watch, flock, su -c, busybox, script, parallel ...): judge each word as a command line, and the words as a command.
      const rest = ws.slice(1);
      for (const w of rest) { const r = gitReasonIn(w.t, depth + 1); if (r) return r; }
      const r2 = gitReasonOf(rest, depth + 1);
      if (r2) return r2;
      wrapped = true;
      break;
    }
    if (b === 'eval') {
      const r = gitReasonIn(ws.slice(1).map((w) => w.t).join(' '), depth + 1);
      if (r) return r;
      wrapped = true;
      break;
    }
    if (SHELLS.has(b)) {
      for (let j = 1; j < ws.length; j++) {
        if (/^-[a-z]*c[a-z]*$/i.test(ws[j].t) && ws[j + 1]) return gitReasonIn(ws[j + 1].t, depth + 1);
      }
      return null;
    }
    if (b === 'find') {
      for (let j = 1; j < ws.length; j++) {
        if (!FIND_EXEC.has(ws[j].t)) continue;
        let e = j + 1;
        while (e < ws.length && ws[e].t !== ';' && ws[e].t !== '\;' && ws[e].t !== '+') e++;
        const r = gitReasonOf(ws.slice(j + 1, e), depth + 1);
        if (r) return r;
      }
      return null;
    }
    if (b === 'git') return gitSub(ws.slice(1).map((w) => w.t));
    break;
  }
  if (wrapped) {
    for (let j = 0; j < ws.length; j++) {
      if (bname(ws[j].t) === 'git') { const r = gitSub(ws.slice(j + 1).map((w) => w.t)); if (r) return r; }
    }
  }
  return null;
}
const PUSH_TEXT = /\bgit\b[^\n]*\bpush\b/i;
function gitReasonIn(text, depth = 0) {
  const cmds = parseCommands(String(text), 'bash', depth, { nextChain: 0, steps: 0 });
  for (const c of cmds) {
    const r = gitReasonOf(c.words, depth);
    if (r) return r;
  }
  // `echo git push | sh`: a shell that reads its command from stdin or a script file has no text to unwrap; a push named anywhere beside it is refused.
  const bareShell = cmds.some((c) => { const k = skipLead(c.words, 0); const w = c.words.slice(k); return w.length && SHELLS.has(bname(w[0].t)) && !w.slice(1).some((x) => /^-[a-z]*c[a-z]*$/i.test(x.t)); });
  if (bareShell && PUSH_TEXT.test(String(text))) {
    if (!pushOk) return 'git push stays with the lead (a shell fed a push on stdin)';
    const after = String(text).split(/\bpush\b/i).slice(1).join(' ').split(/\s+/).filter(Boolean);
    if (pushFormReason(after)) return 'a force, delete or mirror push stays with the lead (a shell fed a push on stdin)';
  }
  return null;
}
// Backstop that does not read the command text: every git the worker runs gets url.<x>.pushInsteadOf entries (git's own env config,
// GIT_CONFIG_COUNT/KEY_n/VALUE_n) that rewrite the push URL of every remote form we can name to an unknown scheme, so `git push` fails in git
// itself ("'remote-pushblocked' is not a git command"), through any wrapper, script, alias or shell. Fetch and clone are untouched.
// Not covered: a push to a bare relative directory name or a scp-like host:path (the text guard above is the first line there).
export function gitPushBlockEnv() {
  const prefixes = ['https://', 'http://', 'ssh://', 'git://', 'file://', 'ftp://', 'ftps://', 'HTTPS://', 'HTTP://', 'SSH://', 'GIT://', 'FILE://', 'git+ssh://', 'ssh+git://', 'Https://', 'Http://', 'Ssh://', 'git@', '/', '.', '\\', '~'];
  for (const l of 'abcdefghijklmnopqrstuvwxyz') prefixes.push(`${l}:`, `${l.toUpperCase()}:`);
  const e = { GIT_CONFIG_COUNT: String(prefixes.length) };
  prefixes.forEach((p, n) => { e[`GIT_CONFIG_KEY_${n}`] = 'url.pushblocked://api-worker-no-push/.pushInsteadOf'; e[`GIT_CONFIG_VALUE_${n}`] = p; });
  return e;
}
// null when the command is fine; else the reason. Backs the PreToolUse hook (permission rules alone miss option-order variants).
export function gitDenyReason(command, { allowPush = false } = {}) {
  // The backstop lives in GIT_CONFIG_*; a command that names it (to unset or change it) is refused.
  if (/GIT_CONFIG/i.test(String(command ?? ''))) return 'GIT_CONFIG_* is part of the push block and may not be touched';
  pushOk = !!allowPush;
  try { return gitReasonIn(command); } catch { return 'the git command could not be checked'; } finally { pushOk = false; }
}
const STRIP_ENV = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', REVIEWER_SESSION_ENV];

// --- the env-dump guard ----------------------------------------------------------------------

const SECRET = '(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)';
// $NAME / ${NAME} (bash, PowerShell), %NAME% (cmd): upper-case names only, so $key and $monkey stay usable.
const PLAIN_VAR = new RegExp(`(?:\\$\\{?|%)[A-Z0-9_]*${SECRET}[A-Z0-9_]*`);
// Forms that name the environment itself, any case (PowerShell and Windows names are case-insensitive).
const ENV_VAR = new RegExp(`(?:\\$\\{?env:|(?<![\\w$])env:[\\\\/]?|process\\.env\\.|process\\.env\\[\\s*['"]|os\\.environ(?:\\.get\\()?[\\[(]\\s*['"]|ENV\\[\\s*['"]|getenv\\(\\s*['"]|GetEnvironmentVariable\\(\\s*['"])[A-Za-z0-9_]*(?:${SECRET}|ANTHROPIC|OAUTH)`, 'i');
const ANTHROPIC_VAR = /(?:\$\{?|%)(?:ANTHROPIC|CLAUDE_CODE_OAUTH|AC_API)[A-Z0-9_]*/;
const DUMP_PATTERNS = [
  // PowerShell env-drive forms only (a cmdlet or alias, then env:), not words like "fix env: handling" or grep "env:".
  [/(?:^|[;&|(\n\x60]|-Command\s+['"])\s*(?:Get-ChildItem|Get-Item|Get-Content|gci|ls|dir|gi|gc|cat|type|Set-Location|cd)\s+(?:-\w+\s+)*['"]?env:/i, 'Get-ChildItem env: and similar read the whole environment'],
  [/\bGetEnvironmentVariables\b/i, 'GetEnvironmentVariables dumps the environment'],
  [/process\.env(?![.\[\w])/, 'process.env dumps the environment'],
  [/os\.environ(?!\.get\b|\s*\[)/, 'os.environ dumps the environment'],
  [/\/proc\/[^\s'"]*\/environ/, '/proc/.../environ is the environment'],
  [/\breg(?:\.exe)?\s+query\s+\S*\\Environment/i, 'the registry Environment key holds user variables'],
  [/\.credentials\.json|[\\/]\.ssh[\\/]|[\\/]\.aws[\\/]|\.npmrc\b|\.netrc\b|\.git-credentials\b|config[\\/]gh[\\/]hosts\.yml|\.claude[\\/]\.cred/i, 'credential files are off limits'],
];
const HEAD = String.raw`(?:^|[;&|(\n\x60]|-c\s+['"]|-Command\s+['"]|/c\s+['"]?)\s*(?:(?:sudo|command|builtin|exec|call|time|nohup)\s+|&\s*)*['"]?`;
const BARE_ENV = new RegExp(`${HEAD}(?:env|printenv)(?=['"]?\\s*(?:$|[;&|)\\x60\\n]|>|-\\w))`, 'i');
const PRINTENV = new RegExp(`${HEAD}printenv\\b`, 'i');
const BARE_BUILTIN = new RegExp(`${HEAD}(?:set|export|declare|typeset|compgen\\s+-[ev]|export\\s+-p|declare\\s+-[px]+)['"]?\\s*(?:$|[;&|)\\x60\\n>])`, 'i');

// null when the command is fine; else a short reason (shown to the model). A guard rail, not a sandbox.
// The plugin's own env-dump parser (hooks/lib/env-dump-guard.mjs, the one poll-guard uses) runs first; the patterns below add what a
// worker must never do on top of it (a secret-named variable in ANY command, credential files).
export function envDumpReason(command, shell = 'bash') {
  const c = String(command ?? '');
  if (!c.trim()) return null;
  const hit = envDumpHits(c, shell).env;
  if (hit) return `the command would print the environment (${String(hit).slice(0, 80)})`;
  for (const [re, why] of DUMP_PATTERNS) if (re.test(c)) return why;
  if (PRINTENV.test(c)) return 'printenv prints the environment';
  if (BARE_ENV.test(c)) {
    // `env FOO=1 cmd` runs a command and is fine; a bare `env` (or only flags) prints the environment.
    const m = c.match(new RegExp(`${HEAD}env((?:\\s+[^\\s;&|)\\x60]+)*)`, 'i'));
    const rest = m ? m[1].trim().split(/\s+/).filter((t) => t && !t.startsWith('-') && !/^\w+=/.test(t)) : [];
    if (!rest.length) return 'a bare env prints the environment';
  }
  if (BARE_BUILTIN.test(c)) return 'set, export, declare and typeset with no arguments print the environment';
  if (ENV_VAR.test(c) || PLAIN_VAR.test(c) || ANTHROPIC_VAR.test(c)) return 'the command reads a variable that may hold a key, token or secret';
  return null;
}

// The credential files the Bash patterns (DUMP_PATTERNS) cover, for the Read/Grep/Glob path inputs.
const CRED_PATH = /(?:^|\/)(?:\.ssh|\.aws)(?:\/|$)|(?:^|\/)(?:\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.credentials\.json)$|\/\.claude\/\.cred|\/gh\/hosts\.yml$/i;
const ROOT_DIR = /^(?:\/|~\/?|[A-Za-z]:\/?)$/;
const samePathKey = (p) => { const n = String(p).replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? n.toLowerCase() : n; };
// null when a Read/Grep/Glob path or glob is fine; else the reason. A search root of /, ~, the home dir or a drive root would recurse into /proc
// and credentials. ~, $HOME, ${HOME} and %USERPROFILE% are expanded first and .. is resolved, so ~/../.. is judged as the root it is.
export function pathReason(value, cwd, allow = {}) {
  const base = cwd || process.cwd();
  const raw = expandHome(value);
  const target = raw ? normPath(raw, base) : '';
  const dir = raw ? normPath(staticDir(raw) || '.', base) : '';
  const home = normPath('~', '/');
  const probes = [raw, target, dir];
  if (probes.some((p) => CRED_PATH.test(p))) return 'credential files are off limits';
  if (probes.some((p) => /^\/proc(?:\/|$)/.test(p))) return '/proc is off limits (it holds the process environment)';
  if (raw && (ROOT_DIR.test(raw.trim()) || ROOT_DIR.test(target) || ROOT_DIR.test(dir) || isUnder(home, target) || isUnder(home, dir))) return 'a search root of /, ~ (the home dir or a parent of it) or a drive root is off limits (it would reach /proc and credentials)';
  return raw ? accessReason(value, base, 'read', allow) : null;
}
const SHELL_TOOLS =new Set(['Bash', 'PowerShell']);
// PreToolUse hook callback: no tool runs before the init message proved the auth source; shells are checked for env dumps.
export function makeGuardHooks(state) {
  const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
  const cb = async (input) => {
    if (!state.authOk) return deny('the run has not been verified to use the API key; no tool may run');
    const name = String((input && input.tool_name) || '');
    if (state.mode === 'plan') {
      if (name === 'Bash' || name === 'PowerShell' || name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') { state.denied.push(`plan mode: ${name} is off`); return deny(`blocked: ${name} is not available in plan mode (read, search and write the plan file only)`); }
      if (name === 'Write') {
        const ti = (input && input.tool_input) || {};
        const t = ti.file_path ? samePathKey(resolve(state.cwd || process.cwd(), String(ti.file_path))) : '';
        if (!state.planFile || t !== samePathKey(state.planFile)) { state.denied.push('plan mode: Write outside the plan file'); return deny('blocked: in plan mode Write is allowed only to the plan file'); }
      }
    }
    const allow = { allowRead: state.allowRead || [], allowWrite: state.allowWrite || [] };
    if (state.mode !== 'plan' && (name === 'Write' || name === 'Edit' || name === 'MultiEdit')) {
      const ti = (input && input.tool_input) || {};
      const p = ti.file_path || ti.path;
      const why = p ? accessReason(p, state.cwd || process.cwd(), 'write', allow) : null;
      if (why) { state.denied.push(why); return deny(`blocked: ${why}`); }
    }
    if (name === 'Read' || name === 'Grep' || name === 'Glob') {
      const ti = input.tool_input || {};
      const fields = name === 'Read' ? [ti.file_path, ti.path] : name === 'Grep' ? [ti.path, ti.glob] : [ti.path, ti.pattern];
      for (const f of fields) {
        let why = f ? pathReason(f, state.cwd, allow) : null;
        // Plan mode can fetch from the web: credential-like names (.env*, *.pem, *.key, *token*) are off limits everywhere, not only in allowed dirs.
        if (!why && f && state.mode === 'plan') why = denyNameReason(normPath(f, state.cwd || process.cwd())) || denyNameReason(normPath(staticDir(expandHome(f)) || '.', state.cwd || process.cwd()));
        if (why) { state.denied.push(why); return deny(`blocked: ${why}`); }
      }
    }
    if (SHELL_TOOLS.has(name)) {
      const pr = bashPathReason(input.tool_input && input.tool_input.command, state.cwd, allow);
      if (pr) { state.denied.push(pr); return deny(`blocked: ${pr}`); }
      const git = gitDenyReason(input.tool_input && input.tool_input.command, { allowPush: !!state.allowPush });
      if (git) { state.denied.push(git); return deny(`blocked: ${git}. ${state.allowPush ? 'Only the git operations the brief asks for.' : 'Commit only; the lead pushes.'}`); }
      const why = envDumpReason(input.tool_input && input.tool_input.command, name === 'PowerShell' ? 'powershell' : 'bash');
      if (why) { state.denied.push(why); return deny(`blocked: ${why}. Do not print the environment or any secret.`); }
    }
    return {};
  };
  return { PreToolUse: [{ matcher: '.*', hooks: [cb] }] };
}

// --- the budget, through the api-credits CLI only ------------------------------------------------

const CREDITS_CLI = join(dirname(fileURLToPath(import.meta.url)), 'api-credits.mjs');
// The decide/record child reads the workspace from AC_API_WORKERS_WORKSPACE_ID (loadSpendConfig): a --workspace-id flag reaches it as that variable.
export const creditsEnv = (env, workspaceId = '') => (String(workspaceId || '').trim() ? { ...env, [WORKSPACE_ENV]: String(workspaceId).trim() } : env);
export function cliCredits(baseEnv = process.env, workspaceId = '') {
  const env = creditsEnv(baseEnv, workspaceId);
  const call = (args) => {
    const r = spawnSyncHidden(process.execPath, [CREDITS_CLI, ...args], { env, encoding: 'utf8', timeout: 60000 });
    if (r.error) throw new Error(`api-credits failed: ${r.error.code || r.error.message}`);
    return String(r.stdout || '').trim().split(/\r?\n/);
  };
  return {
    // 0.31.72: target = a named API target (--target); the answer carries the target the governor chose ("target: <name>" line) when it is not the primary.
    decide: (category, target = null) => {
      const lines = call(['decide', category, ...(target ? ['--target', target] : [])]);
      const [decision, ...why] = lines.filter((l) => !/^target: /.test(l));
      const t = lines.map((l) => /^target: (.+)$/.exec(l)).find(Boolean);
      return { decision, reason: why.join(' '), ...(t ? { target: t[1] } : {}) };
    },
    // alreadyBooked: the sum already booked turn by turn with spend(); the entry carries the whole run, the lane total only the rest.
    record: (category, usd, meta, target = null, alreadyBooked = 0, { success = true, startedAt = null } = {}) => {
      const [first] = call(['record', category, String(usd), meta, '--api-key-source', 'ANTHROPIC_API_KEY', ...(alreadyBooked > 0 ? ['--already-booked', String(alreadyBooked)] : []), ...(success ? [] : ['--failed']), ...(startedAt ? ['--started-at', new Date(startedAt).toISOString()] : []), ...(target && target !== PRIMARY ? ['--target', target] : [])]);
      if (!/^recorded/.test(first || '')) throw new Error(String(first || 'no answer').slice(0, 80));
    },
    // One paid turn, booked as it happens so a run that is killed partway still leaves its cost in the ledger.
    spend: (category, usd, target = null) => {
      const [first] = call(['spend', category, String(usd), ...(target && target !== PRIMARY ? ['--target', target] : [])]);
      if (!/^spent/.test(first || '')) throw new Error(String(first || 'no answer').slice(0, 80));
    },
  };
}

// --- environment and options -----------------------------------------------------------------

export function workerEnv({ key, workspace, base = process.env, configDir = '', allowPush = false }) {
  const e = sdkEnv({ key, workspace, base, configDir });
  for (const k of Object.keys(e)) if (STRIP_ENV.includes(k.toUpperCase()) || /^GIT_CONFIG_/i.test(k)) delete e[k];
  return allowPush ? e : { ...e, ...gitPushBlockEnv() };
}

export const planSystem = (maxTurns) => [
  'You are a planner running on an API worker. The brief is your task: research the repository and the web, then write the plan to the plan file named in the brief or the command, and nothing else.',
  `You have about ${Math.max(1, maxTurns - 3)} tool turns. You can read, search and fetch; Write works for the plan file only; there is no shell and no Edit.`,
  'Never print or look for secrets or credential files.',
  'Your final message is the report the lead reads: say what the plan covers, the plan file path, and anything you could not finish.',
].join(' ');

export const workerSystem = (maxTurns) => [
  'You are a writer running on an API worker. The brief is your task: do it exactly, in your working directory (a git worktree), and nothing else.',
  `You have about ${Math.max(1, maxTurns - 3)} tool turns: commit your work (git add, git commit) before they run out. Do not push; the lead pushes.`,
  'Never print the environment or any secret (env, printenv, set, echoing a KEY, TOKEN or SECRET variable): those commands are blocked.',
  'Your final message is the report the lead reads: say what you did, the files changed, the commands you ran and their results, and anything you could not finish.',
].join(' ');

export function workerOptions({ cwd, modelId, key, workspace, base = process.env, configDir = '', maxUsd, maxTurns, abortController, hooks, mode = 'write', allowRead = [], allowWrite = [], allowPush = false, system = '', compactWindow = DEFAULT_COMPACT_WINDOW }) {
  const plan = mode === 'plan';
  const tools = [...(plan ? PLAN_TOOLS : WORKER_TOOLS)];
  return {
    cwd, model: modelId, env: workerEnv({ key, workspace, base, configDir, allowPush }),
    settingSources: ['project'], plugins: [], skills: [], mcpServers: {}, strictMcpConfig: true,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: system || (plan ? planSystem : workerSystem)(maxTurns) },
    tools, allowedTools: [...tools, ...(plan ? [] : allowWrite.flatMap((d) => { const r = String(d).replace(/^([a-z]):/i, (m, l) => `//${l.toLowerCase()}`).replace(/^\/(?!\/)/, '//'); return ['Write', 'Edit'].map((t) => `${t}(${r}/**)`); }))], disallowedTools: [...(plan ? PLAN_DISALLOWED : []), ...WORKER_DISALLOWED, ...(allowRead.length || allowWrite.length ? ALLOW_READ_DENY : SDK_READ_DENY), ...WORKER_BASH_DENY.filter((r) => !(allowPush && PUSH_ALLOW_LIFTS.includes(r)))],
    permissionMode: 'dontAsk', maxTurns, maxBudgetUsd: maxUsd, persistSession: false,
    settings: sdkSettings(compactWindow), // a project settings `env` block must not redirect the key; the compaction window is explicit (api_auto_compact_window)
    ...(abortController ? { abortController } : {}), ...(hooks ? { hooks } : {}),
  };
}

// --- the run ----------------------------------------------------------------------------------

const usageOf = (u) => {
  const c = (u && u.cache_creation) || {};
  return { input: Number(u && u.input_tokens) || 0, output: Number(u && u.output_tokens) || 0, cacheRead: Number(u && u.cache_read_input_tokens) || 0, cacheWrite: Number(u && u.cache_creation_input_tokens) || 0, cacheWrite1h: Number(c.ephemeral_1h_input_tokens) || 0 };
};
const textOf = (m) => (m && Array.isArray(m.content) ? m.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n').trim() : '');

// Never throws. Returns { status, ok, exit, text, usd, turns, model, apiKeySource, reason, booked, denied }.
// status: done | stopped_budget | stopped_turns | failed | refused_key | refused_workspace | refused_model | refused_budget | refused_auth
export async function runWorker({
  prompt, cwd = process.cwd(), model = null, mode = 'write', planFile = '', maxUsd = DEFAULT_MAX_USD, maxTurns = DEFAULT_MAX_TURNS, workspaceId = '', meta = 'worker',
  env = process.env, cfg = null, credits = null, sdk = null, load = loadSdk, sdkVersion = String(opt('api_sdk_version', DEFAULT_SDK_VERSION)), compactWindow = compactWindowOption(),
  opusPolicy = null, hungMs = HUNG_MS, configDir = null, allowRead = [], allowWrite = [], target = null, allowPush = false, system = '', onSpend = null, signals = true,
}) {
  const allowR = normDirs(allowRead, cwd);
  const allowW = normDirs(allowWrite, cwd);
  let key = '';
  const plan = mode === 'plan';
  model = model || (plan ? 'opus' : 'sonnet');
  const planAbs = plan && planFile ? resolve(cwd, String(planFile)) : '';
  const out = (status, extra = {}) => {
    const refused = status.startsWith('refused_');
    return {
      status, ok: status === 'done', exit: status === 'done' ? EXIT.done : refused ? EXIT.refused : EXIT.failed, usd: 0, turns: 0, model: String(model),
      apiKeySource: null, booked: false, denied: [], mode: plan ? 'plan' : 'write', ...(plan ? { planFile: planAbs } : {}), allow_read: allowR, allow_write: allowW, ...extra,
      reason: scrub(extra.reason || '', key).replace(/\s+/g, ' ').slice(0, 300), text: scrub(extra.text || '', key),
    };
  };
  try {
    if (!MODES.includes(mode)) return out('refused_model', { reason: `unknown mode ${mode} (write or plan)` });
    if (plan && !planAbs) return out('refused_model', { reason: 'plan mode needs a plan file' });
    // 1. Model: Opus does not write (opus_writer_policy); plan mode may use it.
    const policy = String(opusPolicy ?? opt('opus_writer_policy', 'sonnet')).toLowerCase();
    const m = resolveModel(model);
    // Allow-list: only sonnet and haiku write; Opus and anything else (a new family included) need opus_writer_policy allow.
    if (!plan && !/sonnet|haiku/i.test(m.id) && policy !== 'allow') return out('refused_model', { reason: `Opus plans, Sonnet writes (opus_writer_policy): an API worker runs on sonnet or haiku only, not ${m.id}; use sonnet` });
    if (!priceUsage({ input: 1 }, m.id)) return out('refused_model', { reason: `no price for model ${m.id} in config/model-pricing.json, so its cost cannot be metered` });
    cfg = cfg || loadConfig();
    // 0.31.72: the ordered targets for workers (primary only with the options unset), or --target <name> and the ones after it in the list.
    let chain;
    try { chain = resolveTargets(CATEGORY, cfg, target); } catch (e) { if (e instanceof TargetError) return out('refused_target', { reason: e.message }); throw e; }
    const explicitTarget = target !== null && target !== undefined && String(target).trim() !== '';
    // One attempt on one target: 2 key, 3 workspace, 4 budget, 5 the SDK, the run, the booking. A "redirect" answer means the governor chose another
    // target for this run; a result with capped:true means the run ended on a spend-limit 400, the enforced 429 or credit exhausted, before it did any work.
    const attempt = async (tgt) => {
    const T = targetOf(cfg, tgt);
    // 2. Key.
    key = '';
    try { key = resolveKey(T.keySource, env, cfg.bwsTokenSource); } catch (e) { return out('refused_key', { keyFailed: true, reason: `no API key: ${String((e && e.message) || e)}` }); }
    if (!validKeyShape(key)) return out('refused_key', { reason: 'the configured secret is not a Console API key (it must start sk-ant-; admin and OAuth tokens are refused)' });
    // 3. Workspace: without the header a personal key bills to no workspace. A named target brings its own (optional) workspace.
    const named = !!tgt && tgt !== PRIMARY;
    const ws = named ? String(T.workspace || '').trim() : String(workspaceId || env[WORKSPACE_ENV] || opt('api_workers_workspace_id', '') || '').trim();
    if (!ws && !named) return out('refused_workspace', { reason: `no workers workspace id: set ${WORKSPACE_ENV} (or the api_workers_workspace_id option, or --workspace-id). A personal key is not tied to a workspace, so the run would not be billed to the workers workspace` });
    if (ws && !/^[A-Za-z0-9_.-]+$/.test(ws)) return out('refused_workspace', { reason: 'the workspace id is malformed (letters, digits, _ . - only)' });
    // 4. Budget, through the api-credits CLI.
    const cr = credits || cliCredits(env, named ? '' : ws);
    let d;
    // Only the options-unset, flag-unset run asks the plain way (as 0.31.71 did); anything else names the target it is on, primary included.
    const listed = named || explicitTarget || chain.length > 1;
    try { d = listed ? cr.decide(CATEGORY, tgt || PRIMARY) : cr.decide(CATEGORY); } catch (e) { d = { decision: 'plan', reason: `budget check failed: ${String((e && e.message) || e)}` }; }
    if (d.decision !== 'api') return out('refused_budget', { reason: `api-credits decide ${CATEGORY}: ${d.decision} (${d.reason})` });
    if ((d.target || PRIMARY) !== (tgt || PRIMARY)) return { redirect: d.target && d.target !== PRIMARY ? d.target : null };
    // 5. The SDK.
    try { sdk = sdk || await load({ version: sdkVersion }); } catch (e) { return out('refused_auth', { reason: `the Agent SDK is not available: ${String((e && e.message) || e)}`.slice(0, 200) }); }

    const state = { authOk: false, denied: [], cwd, mode: plan ? 'plan' : 'write', planFile: planAbs, allowRead: allowR, allowWrite: allowW, allowPush: !!allowPush };
    const ac = new AbortController();
    let abortReason = null;
    let wake = () => {};
    const aborted = new Promise((r) => { wake = r; });
    const abort = (why) => { if (!abortReason) { abortReason = why; ac.abort(); wake(); } };
    let hungTimer = null;
    const armHung = () => { clearTimeout(hungTimer); hungTimer = setTimeout(() => abort('hung'), Math.max(1, hungMs)); if (hungTimer.unref) hungTimer.unref(); };
    let cd = configDir;
    if (cd === null) { try { cd = stateFile(join('sdk', 'config-worker')); mkdirSync(cd, { recursive: true }); } catch { cd = ''; } }
    const options = workerOptions({ cwd, modelId: m.id, key, workspace: ws, base: env, configDir: cd, maxUsd, maxTurns, abortController: ac, hooks: makeGuardHooks(state), mode: plan ? 'plan' : 'write', allowRead: allowR, allowWrite: allowW, allowPush: !!allowPush, system, compactWindow });

    const seen = new Map();
    let usd = 0; let turns = 0; let lastText = ''; let result = null; let apiKeySource = null; let authFailed = false;
    const runStartedAt = Date.now(); let booked = 0; let loopError = null; let spendNote = '';
    // 0.31.81: spend is booked turn by turn (as lib/api-sdk-run.mjs does), so an exception or a kill partway keeps its cost in the ledger.
    // A credits object without spend() (an older stub) books once at the end, as before.
    const bookTurn = (delta) => {
      if (!(delta > 0) || !cr || typeof cr.spend !== 'function') return;
      try { cr.spend(CATEGORY, delta, named ? tgt : null); booked += delta; } catch (e) { spendNote = ` (turn booking failed: ${String((e && e.message) || e).slice(0, 60)})`; }
    };
    const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];
    const onSig = () => abort('signal');
    let it = null;
    // Registered inside the try: a synchronous throw from sdk.query still reaches the finally that removes them.
    try {
      if (signals) for (const sn of STOP_SIGNALS) { try { process.once(sn, onSig); } catch { /* not available here */ } }
      armHung();
      const q = sdk.query({ prompt: plan ? `Plan file (write the plan here, the only file you may Write): ${planAbs}

${prompt}` : prompt, options });
      it = q[Symbol.asyncIterator]();
      for (;;) {
        const nxt = it.next();
        nxt.catch(() => {});
        const step = await Promise.race([nxt, aborted.then(() => ({ done: true }))]);
        if (step.done) break;
        armHung();
        const msg = step.value;
        if (!msg || typeof msg !== 'object') continue;
        if (msg.type === 'system' && msg.subtype === 'init') {
          apiKeySource = initProof(msg).apiKeySource;
          if (apiKeySource !== REQUIRED_KEY_SOURCE) { authFailed = true; abort('auth'); break; } // before any tool runs
          state.authOk = true;
        } else if (msg.type === 'assistant' && msg.message) {
          const am = msg.message;
          const id = String(am.id || `anon-${seen.size}`);
          const u = usageOf(am.usage);
          const old = seen.get(id) || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
          const dlt = {}; const nw = {};
          for (const k of Object.keys(old)) { dlt[k] = Math.max(0, u[k] - old[k]); nw[k] = Math.max(old[k], u[k]); }
          seen.set(id, nw);
          const p = priceUsage(dlt, m.id);
          usd += p ? p.usd : 0;
          if (p) bookTurn(p.usd);
          if (typeof onSpend === 'function') { try { onSpend(usd); } catch { /* a progress callback never stops the run */ } }
          turns = seen.size;
          const t = textOf(am);
          if (t) lastText = t;
        } else if (msg.type === 'result') { result = msg; break; }
      }
    } catch (e) {
      loopError = e;
    } finally {
      clearTimeout(hungTimer);
      if (signals) for (const sn of STOP_SIGNALS) { try { process.removeListener(sn, onSig); } catch { /* ignore */ } }
      if (it && typeof it.return === 'function') {
        let t2;
        await Promise.race([Promise.resolve().then(() => it.return()).catch(() => {}), new Promise((r) => { t2 = setTimeout(r, 2000); if (t2.unref) t2.unref(); })]);
        clearTimeout(t2);
      }
    }
    const sdkUsd = result && Number.isFinite(Number(result.total_cost_usd)) ? Number(result.total_cost_usd) : 0;
    if (sdkUsd > usd) usd = sdkUsd;
    if (result && Number.isFinite(Number(result.num_turns))) turns = Number(result.num_turns);

    // Fail closed: no init message (apiKeySource still null) is as bad as a wrong source; nothing is booked.
    if (authFailed || apiKeySource !== REQUIRED_KEY_SOURCE) return out('refused_auth', { apiKeySource, denied: state.denied, reason: apiKeySource === null ? `no init message arrived, so the auth source (${REQUIRED_KEY_SOURCE}) was never verified: refused, nothing booked` : `the SDK run authenticates with "${apiKeySource}", not ${REQUIRED_KEY_SOURCE}: it would not be billed to the API credits; aborted before any tool ran` });

    // Book what was spent, whatever the outcome.
    let isBooked = false;
    let bookNote = spendNote;
    if (usd > 0 || booked > 0) {
      try { cr.record(CATEGORY, usd, `${meta} ${basename(resolve(cwd))}`.trim(), named ? tgt : null, booked, { success: !loopError && !abortReason && !!result && result.subtype === 'success' && !result.is_error, startedAt: runStartedAt }); isBooked = true; } catch (e) { bookNote += ` (booking failed: ${String((e && e.message) || e).slice(0, 80)})`; isBooked = booked > 0; }
    }
    const base = { usd, turns, apiKeySource, booked: isBooked, denied: state.denied, model: m.id };
    if (loopError) return out('failed', { ...base, text: lastText, reason: `the SDK run threw: ${String((loopError && loopError.message) || loopError).slice(0, 160)}${bookNote}` });
    if (abortReason === 'signal') return out('failed', { ...base, signaled: true, text: lastText, reason: `the run was stopped by a signal; the spend so far is booked${bookNote}` });
    if (abortReason === 'hung') return out('failed', { ...base, text: lastText, reason: `no message for ${Math.round(hungMs / 60000)} minutes; stopped${bookNote}` });
    if (!result) return out('failed', { ...base, text: lastText, reason: `the SDK run ended without a result${bookNote}` });
    const text = (result.subtype === 'success' && typeof result.result === 'string' && result.result.trim()) || lastText;
    if (result.subtype === 'success' && !result.is_error) return out('done', { ...base, text, reason: bookNote.trim() });
    const errs = Array.isArray(result.errors) ? result.errors.join('; ') : '';
    const status = result.subtype === 'error_max_budget_usd' ? 'stopped_budget' : result.subtype === 'error_max_turns' ? 'stopped_turns' : 'failed';
    // A run that did no work and ended on a cap (spend-limit 400, the enforced 429, credit exhausted) is capped: this target's lane trips at once and the loop below moves on.
    const why = `${errs} ${text}`;
    const capped = status === 'failed' && !(usd > 0) && (isCapFailure({ status: 400, text: why, raw: why }) || isEnforcedSpendCap({ status: 429, raw: why }));
    // Only with named targets in play (a named lane, or a list with a later target to fail over to): with the options unset nothing is tripped, as 0.31.71.
    if (capped && (named || chain.length > 1)) { try { recordFailure(`worker run capped: ${why.replace(/\s+/g, ' ').slice(0, 80)}`, { cfg, hard: true, target: named ? tgt : null, category: CATEGORY, workspace: isWorkspaceLimit({ status: 400, text: why }) }); } catch { /* the loop still moves on */ } }
    return out(status, { ...base, text, ...(capped ? { capped: true } : {}), reason: `${result.subtype}${errs ? `: ${errs}` : ''}${bookNote}` });
    };
    // The first target (primary only with the options unset); a capped run goes to the next target the governor still answers api for. Past the last, the refusal is the plan, as today.
    let tgt = chain[0].name === PRIMARY ? null : chain[0].name;
    const noted = [];
    let r = null;
    for (let hops = 0; hops <= 2 * chain.length + 2; hops++) {
      r = await attempt(tgt);
      if (r.redirect !== undefined) { tgt = r.redirect; r = null; continue; }
      if (!r.capped && !r.keyFailed) break;
      const at = chain.findIndex((t) => t.name === (tgt || PRIMARY));
      const next = chain[at + 1];
      noted.push(r.keyFailed ? `target ${tgt || PRIMARY} has no usable key (${String(r.reason).slice(0, 80)}), skipped` : `target ${tgt || PRIMARY} is capped`);
      if (!next) break;
      tgt = next.name === PRIMARY ? null : next.name;
    }
    if (!r) return out('refused_budget', { reason: 'no target answered api' });
    const { keyFailed: _kf, ...res } = r; // keyFailed is the loop's own signal, not part of the result
    return { ...res, ...(tgt ? { target: tgt } : {}), ...(noted.length ? { notes: noted } : {}) };
  } catch (e) {
    return out('failed', { reason: String((e && e.message) || e) });
  }
}

// --- CLI -----------------------------------------------------------------------------------------

export async function main(argv, { write = (s) => process.stdout.write(`${s}\n`), env = process.env, ...inject } = {}) {
  const [cmd, ...rest] = argv;
  const a = {};
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) { write(`unexpected argument ${rest[i]}`); return EXIT.usage; }
    const k = rest[i].slice(2);
    if (k === 'allow-read' || k === 'allow-write') {
      const v = rest[++i];
      if (v === undefined || v.startsWith('--')) { write(`--${k} needs a directory`); return EXIT.usage; }
      (a[k] = a[k] || []).push(v);
    } else a[k] = rest[++i];
  }
  const allowCwd = a.cwd ? resolve(a.cwd) : process.cwd();
  for (const k of ['allow-read', 'allow-write']) {
    for (const d of a[k] || []) {
      const bad = validateAllowDir(d, allowCwd);
      if (bad) { write(`--${k}: ${bad}`); return EXIT.usage; }
      if (k === 'allow-write' && isUnder(normPath(d, allowCwd), claudeDir())) { write(`--allow-write ${d}: ${WRITE_BLOCKED}`); return EXIT.usage; }
    }
  }
  const num = (v, d) => (v === undefined ? d : Number(v));
  const maxUsd = num(a['max-usd'], Number(opt('api_workers_max_usd', DEFAULT_MAX_USD)) || DEFAULT_MAX_USD);
  const maxTurns = num(a['max-turns'], DEFAULT_MAX_TURNS);
  const mode = a.mode === undefined ? 'write' : a.mode;
  const modeBad = !MODES.includes(mode) || (mode === 'plan' && !a['plan-file']) || (mode === 'write' && a['plan-file'] !== undefined);
  if (cmd !== 'run' || !a['brief-file'] || !a.cwd || !(maxUsd > 0) || !(maxTurns > 0) || modeBad) {
    if (modeBad && cmd === 'run') write(mode === 'plan' ? '--mode plan needs --plan-file <path>' : mode === 'write' ? '--plan-file is only valid with --mode plan' : `--mode must be write or plan, not ${mode}`);
    write('usage: api-worker.mjs run --brief-file <f> --cwd <worktree> [--mode write|plan --plan-file <f> (plan only)] [--model sonnet (opus in plan mode)] [--max-usd 3] [--max-turns 60] [--workspace-id <id>] [--target <name>] [--result-file <f>] [--meta <label>] [--allow-read <dir>]... [--allow-write <dir>]...');
    return EXIT.usage;
  }
  // 0.31.72: --target names an API target (api_targets); an unknown name is a usage error. Only an explicit flag is passed on (unset = the configured list, as today).
  if (a.target !== undefined) {
    if (!String(a.target).trim() || String(a.target).startsWith('--')) { write('--target needs a target name'); return EXIT.usage; }
    try { resolveTargets(CATEGORY, inject.cfg || loadConfig(), a.target); } catch (e) { if (e instanceof TargetError) { write(e.message); return EXIT.usage; } throw e; }
  }
  let prompt;
  try { prompt = readFileSync(a['brief-file'], 'utf8'); } catch { write(`cannot read the brief file ${a['brief-file']}`); return EXIT.usage; }
  if (!prompt.trim()) { write('the brief file is empty'); return EXIT.usage; }
  const r = await runWorker({ prompt, cwd: resolve(a.cwd), model: a.model || (mode === 'plan' ? 'opus' : 'sonnet'), mode, planFile: mode === 'plan' ? resolve(resolve(a.cwd), a['plan-file']) : '', maxUsd, maxTurns, workspaceId: a['workspace-id'] || '', ...(a.target !== undefined ? { target: a.target } : {}), allowRead: a['allow-read'] || [], allowWrite: a['allow-write'] || [], meta: a.meta || 'worker', env, ...inject });
  const summary = { status: r.status, cost_usd: Number(r.usd.toFixed(4)), turns: r.turns, model: r.model, mode: r.mode, ...(r.mode === 'plan' ? { planFile: r.planFile } : {}), apiKeySource: r.apiKeySource, ...(r.target ? { target: r.target } : {}), booked: r.booked, allow_read: r.allow_read, allow_write: r.allow_write, denied_commands: r.denied.length, reason: r.reason || undefined };
  if (a['result-file']) { try { writeFileSync(a['result-file'], `${JSON.stringify({ ...summary, text: r.text }, null, 2)}\n`); } catch { /* the stdout copy stands */ } }
  if (r.text) write(r.text);
  write(`API-WORKER ${JSON.stringify(summary)}`);
  return r.exit;
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
