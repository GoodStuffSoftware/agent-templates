// outside.mjs - what uses this machine outside the resource queue, grouped the way a person sees it.
//
// The operator opens the queue app to see what to end to get room back. This module compares two process
// snapshots and returns the OutsideView the page shows: cores and memory per group, with every process under it.
//
//  - Read only. Nothing here ends, changes or signals a process.
//  - One snapshot per reading. The previous one is kept, so a reading costs one `snap`; the first reading takes
//    two, about a second apart. Windows reads through the native helper (win-proc.mjs: no WMI, no PowerShell per
//    reading); other systems go through processSnapshot (reaper.mjs). The helper is started lazily, kept while the
//    sampler is open, and ended by close() and when this process ends.
//  - Cores of a process = cpu time used between the snapshots / time between them. A process is the same one only
//    if its pid AND its start time match (pids are reused).
//  - `short` = cores busy on the whole machine (os.cpus() differences over the same span) minus what the listed
//    processes account for, never below 0: work done by processes that came and went between the snapshots.
//  - Command lines can hold secrets: values that look like tokens, keys, passwords or credentials are masked, then
//    the line is cut to 300 characters. scrub.mjs was read first: it covers a repo URL, a GitHub token and paths, but
//    it exists to keep machine detail out of messages (it blanks every path, which would empty a command line), so
//    only the shapes it also knows (GitHub tokens, userinfo in an address) are repeated here.
//
// Everything that reads the machine is a seam (helper, snapshot, cpus, now, sleep, fsx, ...), so the grouping and
// the arithmetic are tested with made-up snapshots.

import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startHelper as realStartHelper, nativeFallbackReason } from '../win-proc.mjs';
import { protectedReason, processSnapshot, isDatabaseServer } from '../reaper.mjs';

export const MAX_CMD_CHARS = 300;
const PRE_CUT = 2000; // a longer line is cut before masking: nothing past 300 characters is shown anyway
const MAX_PROCS_PER_GROUP = 100;
const NEW_PROC_SLACK_MS = 500;

const round3 = (x) => Math.round(x * 1000) / 1000;
const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
// Memory in use now: the working set. memMb is the larger of working set and reserved (commit) memory, which adds up to more than the machine has.
const inUseMb = (r) => num(r.wsMb ?? r.memMb);

// ---------------------------------------------------------------- masking secrets in a command line

const SECRET_WORDS = new Set([
  'pass', 'password', 'passwd', 'pwd', 'passphrase', 'secret', 'secrets', 'token', 'tokens', 'key', 'keys',
  'apikey', 'credential', 'credentials', 'cred', 'creds', 'auth', 'authorization', 'bearer', 'cookie', 'cookies',
  'signature', 'sig', 'jwt', 'otp', 'pin',
]);
const SECRET_JOINED = /passw|secret|apikey|accesskey|privatekey|credential|authtoken|accesstoken|clientsecret/;

/** True when a flag, variable or field name says its value is a secret (words split on - _ . and camelCase). */
function secretName(name) {
  const spaced = String(name).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
  if (spaced.split(/[^a-z0-9]+/).some((w) => SECRET_WORDS.has(w))) return true;
  return SECRET_JOINED.test(spaced.replace(/[^a-z0-9]/g, ''));
}

const VALUE_KV = '"[^"]*"|\'[^\']*\'|"[^"]*$|\'[^\']*$|[^\\s"\'&;]+'; // value of NAME=value: also stops at & and ; (query strings, command chains)
const VALUE = '"[^"]*"|\'[^\']*\'|"[^"]*$|\'[^\']*$|[^\\s"\']+'; // quoted, an unterminated quote (to the end), or a bare word

const TOKEN_SHAPES = [
  /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_-])xox[abeprs]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}/g,
  /(?<![A-Za-z0-9_-])(?:npm|glpat|pypi)[_-][A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
];
const LONG_BLOB = /(?<![\w/\\.+=-])[A-Za-z0-9_-]{32,}={0,2}(?![\w/\\.+=-])/g; // a long unbroken run with a digit and a letter

// Short flags that carry a password for one named program only (-p is a port for most others). Checked per command of a chain.
// [program, other word the command must hold, flag pattern]
const TOOL_PASSWORD_FLAGS = [
  [/^(?:redis|valkey|keydb)-cli(?:\.exe)?$/i, null, /(\s)(-a)(\s+)(VALUE)/g],
  [/^(?:docker|podman|nerdctl)(?:\.exe)?$/i, /^login$/i, /(\s)(-p|--password)(\s+)(VALUE)/g],
  [/^sqlcmd(?:\.exe)?$/i, null, /(\s)(-P)(\s*)(VALUE)/g],
  [/^(?:psexec|psexec64)(?:\.exe)?$/i, null, /(\s)(-p)(\s+)(VALUE)/g],
  [/^(?:mongo|mongosh)(?:\.exe)?$/i, null, /(\s)(-p)(\s+)(VALUE)/g],
  [/^(?:curl|wget)(?:\.exe)?$/i, null, /(\s)(-u|--user|--proxy-user|-U)(\s+|=)(VALUE)/g, true],
];

function maskToolFlags(s) {
  return s.split(/([|;&]+)/).map((seg) => {
    const words = seg.trim().split(/\s+/);
    const prog = baseName(words.find((w) => !/^[A-Za-z_][\w]*=/.test(w)) ?? '').replace(/^["']|["']$/g, '');
    let out = seg;
    for (const [name, needs, flag, userPass] of TOOL_PASSWORD_FLAGS) {
      if (!name.test(prog) || (needs && !words.some((w) => needs.test(w)))) continue;
      const re = new RegExp(flag.source.replace('VALUE', VALUE), 'g');
      out = out.replace(re, (m, pre, fl, sep, val) => {
        if (val.startsWith('-')) return m;
        if (userPass) {
          const q = /^["']/.test(val) ? val[0] : '';
          const inner = q ? val.slice(1).replace(/["']$/, '') : val;
          const i = inner.indexOf(':');
          return i < 0 ? m : `${pre}${fl}${sep}${q}${inner.slice(0, i)}:***${q}`;
        }
        return `${pre}${fl}${sep}***`;
      });
    }
    return out;
  }).join('');
}

/** Mask values that look like secrets in a command line, then cut it to `max` characters. Never throws. */
export function maskCommand(cmd, max = MAX_CMD_CHARS) {
  let s = String(cmd ?? '');
  if (!s) return '';
  if (s.length > PRE_CUT) { // the last word is dropped: a half-cut secret would not match its pattern
    const cut = s.slice(0, PRE_CUT).replace(/\S*$/, '');
    if (!cut) return '***'; // one token over the limit: a marker, not an empty line
    s = cut;
  }
  try {
    // user:password@ in an address
    s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi, '$1***@');
    // the fragment of an address (#k=key of this app, #access_token=...): never sent to a server, so it is only ever a secret
    s = s.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s"'#]*)#[^\s"']+/gi, '$1#***');
    // header lines: Authorization: Bearer xyz, Cookie: ..., X-Api-Key: ...
    s = s.replace(new RegExp(`(\\b(?:proxy-)?authorization\\s*[:=]\\s*|\\b(?:x-api-key|x-auth-token|x-access-token|set-cookie|cookie)\\s*[:=]\\s*)(?:(?:Bearer|Basic|Token)\\s+)?(?:${VALUE})`, 'gi'), '$1***');
    s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 ***');
    // JSON fields and Python dictionaries: "apiKey":"abc", 'password': 'abc' (also the escaped form \"apiKey\":\"abc\")
    s = s.replace(/(\\?["']([\w.-]+)\\?["']\s*:\s*\\?["'])([^"'\\]*)/g, (m, head, name) => (secretName(name) ? `${head}***` : m));
    // user:password@host without a scheme (scp, rsync)
    s = s.replace(/(?<![\w:/.-])([A-Za-z][\w.-]+):[^\s:@/"']+@(?=[\w.-])/g, '$1:***@');
    // chat webhooks carry their secret in the path
    s = s.replace(/(hooks\.slack\.com\/services\/)[^\s"']+/gi, '$1***');
    s = s.replace(/(discord(?:app)?\.com\/api\/webhooks\/)[^\s"']+/gi, '$1***');
    // openssl -passin pass:secret, net use \\\\share secret
    s = s.replace(/(\s-pass(?:in|out)\s+(?:pass|env|file):)[^\s"']+/gi, '$1***');
    s = s.replace(/(\bnet(?:\.exe)?\s+use\s+(?:[A-Za-z]:\s+|\*\s+)?\\\\\S+\s+)(?![/*])[^\s"']+/gi, '$1***');
    s = maskToolFlags(s);
    // mysql -pSecret, sshpass -p secret
    s = s.replace(/\b(mysql|mysqladmin|mysqldump)(\.exe)?\b([^|;&]*?\s)-p(?!\s)\S+/gi, '$1$2$3-p***');
    s = s.replace(/\b(sshpass(?:\.exe)?\s+(?:[^|;&]*?\s)?-p\s+)\S+/gi, '$1***');
    // --flag value, --flag=value, -Flag value, /flag:value
    s = s.replace(new RegExp(`(^|[\\s"'])(--?[A-Za-z][\\w.-]*|/[A-Za-z][\\w.-]*(?=[:=]))([=:]|\\s+)(${VALUE})`, 'g'), (m, pre, flag, sep, val) => {
      if (!secretName(flag)) return m;
      if (/^\s+$/.test(sep) && val.startsWith('-')) return m; // that is the next flag, not a value
      return `${pre}${flag}${sep}***`;
    });
    // NAME=value anywhere: environment-style assignments, query parameters, -Dname=value
    s = s.replace(new RegExp(`([A-Za-z_][\\w.-]*)=(${VALUE_KV})`, 'g'), (m, name) => (secretName(name) ? `${name}=***` : m));
    // well-known token shapes, wherever they stand
    for (const re of TOKEN_SHAPES) s = s.replace(re, '***');
    s = s.replace(LONG_BLOB, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '***' : m));
  } catch { s = '[command line hidden]'; }
  return s.length > max ? `${s.slice(0, max - 1)}\u2026` : s;
}

// ---------------------------------------------------------------- small recognisers

const norm = (p) => String(p ?? '').replace(/\\/g, '/');
const lowerNorm = (p) => norm(p).toLowerCase();
const baseName = (p) => { const n = norm(p).replace(/\/+$/, ''); const i = n.lastIndexOf('/'); return i < 0 ? n : n.slice(i + 1); };
const exeDir = (p) => { const n = norm(p); const i = n.lastIndexOf('/'); return i > 0 ? n.slice(0, i).toLowerCase() : ''; };
const stem = (s) => String(s ?? '').replace(/\.(exe|com|bat|cmd)$/i, '');

export { isDatabaseServer }; // lives in lib/reaper.mjs: the queue wrappers use it too and must not load this module

const AV_NAMES = new Set([
  'msmpeng', 'nissrv', 'mpdefendercoreservice', 'mssense', 'senseir', 'sensecncproxy', 'sensendr', 'securityhealthservice',
  'securityhealthsystray', 'mpcmdrun', 'smartscreen', 'avp', 'avpui', 'avgsvc', 'avgui', 'avastsvc', 'avastui', 'aswengsrv',
  'mbamservice', 'mbam', 'mbamtray', 'ekrn', 'egui', 'bdagent', 'bdservicehost', 'vsserv', 'savservice', 'sophosui',
  'sophoshealth', 'mcshield', 'mfemms', 'mfevtps', 'cylancesvc', 'csfalconservice', 'csfalconcontainer', 'sentinelagent',
  'sentinelservicehost', 'sentinelstaticengine', 'wrsa', 'nortonsecurity', 'nsservice', 'ccsvchst', 'fsorsp', 'f-secure',
  'tmbmsrv', 'ntrtscan', 'pccntmon', 'xagt', 'cb', 'repmgr', 'avira.servicehost',
]);
const AV_PATH = /\/(windows defender|microsoft\/windows defender|mcafee|eset|kaspersky lab|malwarebytes|sophos|bitdefender|avast software|avg|norton|crowdstrike|sentinelone|cylance|trend micro|symantec|webroot|f-secure|comodo)\//;

const SYSTEM_NAMES_WIN = new Set([
  'system', 'system idle process', 'registry', 'memory compression', 'secure system', 'smss', 'csrss', 'wininit', 'winlogon',
  'services', 'lsass', 'lsaiso', 'lsm', 'svchost', 'fontdrvhost', 'dwm', 'sihost', 'taskhostw', 'runtimebroker', 'ctfmon',
  'wudfhost', 'spoolsv', 'audiodg', 'searchindexer', 'searchhost', 'startmenuexperiencehost', 'shellexperiencehost',
  'textinputhost', 'wmiprvse', 'explorer', 'applicationframehost', 'systemsettings', 'backgroundtaskhost', 'unsecapp',
  'wlanext', 'dashost', 'vmmem', 'vmmemwsl', 'vmcompute', 'wslservice',
]);
const SYSTEM_NAMES_POSIX = new Set(['systemd', 'launchd', 'kernel_task', 'init', 'kthreadd', 'systemd-journald', 'systemd-udevd', 'dbus-daemon', 'cron', 'rsyslogd', 'udevd']);
const SYSTEM_PATH_POSIX = /^\/(sbin|usr\/sbin|usr\/libexec|lib\/systemd|usr\/lib\/systemd|system\/library)\//;

function isSystemProcess(row, { systemRoot, platform }) {
  const name = stem(row.name).toLowerCase();
  const exe = lowerNorm(row.exe);
  if (row.pid <= 4 && platform === 'win32') return true;
  if ((row.pid === 1 || row.pid === 2) && platform !== 'win32') return true;
  if (/^nt authority\\(system|local service|network service)$/i.test(String(row.owner ?? ''))) return true;
  if (platform === 'win32') {
    const root = lowerNorm(systemRoot).replace(/\/+$/, '');
    if (root && exe.startsWith(`${root}/`) && !exe.startsWith(`${root}/temp/`)) return true;
    if (SYSTEM_NAMES_WIN.has(name) && (!exe || exe.includes('/windows/') || !exe.includes('/'))) return true;
    return false;
  }
  if (String(row.cmd ?? '').startsWith('[') && String(row.cmd).endsWith(']')) return true; // kernel threads
  if (SYSTEM_NAMES_POSIX.has(name)) return true;
  return SYSTEM_PATH_POSIX.test(exe);
}

// Commands agents run through the shell (Git for Windows' bash and its tools). One whose starter is gone has lost
// its link to the session, yet is still an agent's leftover: it is listed with the agents, not as a program of its own.
const isShellTool = (row) => /\/git\/(usr\/bin|bin|cmd|mingw(?:32|64)\/bin)\//.test(lowerNorm(row.exe));

// The queue's own processes, also when no lease holds their pid: a runner that still waits for its turn (resource-queue.mjs) and
// the native process reader (ac-proc-<hash>.exe) every reading uses.
const isQueueProcess = (row) => /^ac-proc-[0-9a-f]{12}$/i.test(stem(baseName(row.exe) || row.name))
  || (/^node(js)?$/i.test(stem(baseName(row.exe) || row.name)) && /(^|[\s"'\\/])resource-queue\.mjs(?=$|[\s"'])/i.test(String(row.cmd ?? '')));

const isAntivirus = (row) => AV_NAMES.has(stem(row.name).toLowerCase()) || AV_PATH.test(lowerNorm(row.exe));

// Programs whose product name is worth more than a tidy file name. Keyed by file name without extension, lower case.
const PRODUCTS = new Map(Object.entries({
  chrome: 'Google Chrome', msedge: 'Microsoft Edge', msedgewebview2: 'Edge WebView2', firefox: 'Firefox', brave: 'Brave',
  opera: 'Opera', code: 'Visual Studio Code', 'code - insiders': 'Visual Studio Code', cursor: 'Cursor', devenv: 'Visual Studio',
  idea64: 'IntelliJ IDEA', studio64: 'Android Studio', pycharm64: 'PyCharm', webstorm64: 'WebStorm', rider64: 'Rider',
  slack: 'Slack', discord: 'Discord', teams: 'Microsoft Teams', 'ms-teams': 'Microsoft Teams', zoom: 'Zoom', spotify: 'Spotify',
  outlook: 'Outlook', winword: 'Word', excel: 'Excel', powerpnt: 'PowerPoint', onenote: 'OneNote', onedrive: 'OneDrive',
  dropbox: 'Dropbox', steam: 'Steam', steamwebhelper: 'Steam', steamservice: 'Steam', epicgameslauncher: 'Epic Games Launcher',
  obs64: 'OBS Studio', 'notepad++': 'Notepad++', node: 'Node.js', python: 'Python', pythonw: 'Python', py: 'Python',
  java: 'Java', javaw: 'Java', dotnet: '.NET host', git: 'Git', bash: 'Bash',
  sh: 'Shell', dash: 'Shell', ash: 'Shell', ksh: 'Shell', csh: 'Shell', tcsh: 'Shell', zsh: 'Zsh', fish: 'Fish', perl: 'Perl', php: 'PHP', lua: 'Lua',
  wscript: 'Windows Script Host', cscript: 'Windows Script Host',
  powershell: 'PowerShell', pwsh: 'PowerShell', cmd: 'Command Prompt', ruby: 'Ruby', deno: 'Deno', bun: 'Bun',
  conhost: 'Console Window Host', windowsterminal: 'Windows Terminal', wt: 'Windows Terminal', 'com.docker.backend': 'Docker Desktop',
  'docker desktop': 'Docker Desktop', dockerd: 'Docker', adb: 'Android Debug Bridge', emulator: 'Android Emulator',
  'qemu-system-x86_64': 'Android Emulator', gradle: 'Gradle', msbuild: 'MSBuild', vbcscompiler: 'C# compiler server',
  streamdeck: 'Stream Deck', vmware: 'VMware', 'vmware-vmx': 'VMware', virtualbox: 'VirtualBox', vboxheadless: 'VirtualBox',
}));

// Other file names the same runtime goes by: python3, python3.12, pythonw3.12, nodejs, npm, npx, pnpm, yarn, tsx, bunx, ruby3.2, ...
// Anchored on the whole name, so "pythonista" or "nodemon" are ordinary programs.
const RUNTIME_ALIASES = [
  [/^py(?:thonw?)?\d*(?:\.\d+)*$/, 'python'],
  [/^(?:nodejs|npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack|tsx|ts-node)$/, 'node'],
  [/^bunx$/, 'bun'],
  [/^ruby\d+(?:\.\d+)*$/, 'ruby'],
  [/^(?:javaw?|java\d+)$/, 'java'],
];

// Runtimes and shells that many unrelated programs and sessions run on. A group of one of these is a pile of separate things, so
// "End all" is never offered for it (the page says so; end.mjs refuses an end of more than one process of it).
const SHARED_KEYS = new Set(['app:node.js', 'app:python', 'app:bash', 'app:git', 'app:powershell', 'app:command prompt', 'app:java', 'app:.net host',
  'app:ruby', 'app:deno', 'app:bun', 'app:shell', 'app:zsh', 'app:fish', 'app:perl', 'app:php', 'app:lua', 'app:windows script host', 'app:console window host', 'app:windows terminal', 'agents:unknown']);
export const isSharedGroup = (key) => SHARED_KEYS.has(key);

// A game's build suffix ("Game-Win64-Shipping", "Tool Win32 Shipping", "App-Shipping") is no part of its name.
const SHIPPING_END = /[ _-]*(?:win(?:32|64)|x64|x86)?[ _-]*(?:shipping|development|debug)$/i;

// "HarborQuest" -> "Harbor Quest". Only a single word of letters, split where a small letter meets a capital, and only when
// every part is at least three letters: an acronym or a brand written with an inner capital ("iPhone", "McAfee") stays whole.
function splitRunTogether(name) {
  if (!/^[A-Za-z]+$/.test(name) || !/[a-z][A-Z]/.test(name)) return name;
  const parts = name.replace(/([a-z])([A-Z])/g, '$1 $2').split(' ');
  return parts.length <= 4 && parts.every((w) => w.length >= 3) ? parts.join(' ') : name;
}

/** The program a process belongs to: {key, name}. Helpers count to the main program ("Code Helper (Renderer)" -> Code). */
export function programOf(row) {
  const base = stem(baseName(row.exe) || row.name || '').trim();
  if (!base) return { key: 'unknown', name: 'Unknown program' };
  const main = base
    .replace(/[ _-]helper(?: \((?:renderer|gpu|plugin|alerts)\))?$/i, '')
    .replace(/[ _-](?:renderer|gpu-process)$/i, '')
    .replace(/^crashpad[_-]handler$/i, 'crashpad handler');
  const lowerMain = main.toLowerCase();
  const product = PRODUCTS.get(RUNTIME_ALIASES.find(([re]) => re.test(lowerMain))?.[1] ?? lowerMain);
  if (product) return { key: product.toLowerCase(), name: product };
  const tidy = splitRunTogether(main.replace(SHIPPING_END, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim());
  const name = tidy === tidy.toLowerCase() ? tidy.replace(/(^|\s)([a-z])/g, (m, x, y) => x + y.toUpperCase()) : tidy;
  return { key: tidy.toLowerCase() || 'unknown', name: name || 'Unknown program' };
}

// ---------------------------------------------------------------- reasons a process is protected

const WHY = {
  queue: 'It belongs to a job the queue is running. End the job from the queue, not from here.',
  claude: 'The Claude app and its sessions. Ending these closes your conversations.',
  antivirus: 'Security software. Ending it leaves this computer unprotected.',
  system: 'Part of the operating system. Ending it can crash the computer or sign you out.',
  database: 'A database server. Ending it can lose or damage data, so it is never ended from here.',
  self: 'This is the queue app itself, or the program that started it.',
  streamdeck: 'Stream Deck software, which other apps depend on.',
  daemon: 'A shared background service (build, device or key tools) that other work depends on.',
};
const whyFor = (reason) => {
  if (String(reason).startsWith('reap_never:')) return `It is on your never-end list (${String(reason).slice(11)}).`;
  if (String(reason).startsWith('daemon:')) return WHY.daemon;
  return WHY[reason] ?? 'It is protected.';
};

// ---------------------------------------------------------------- project of an agent's command

const realFsx = {
  exists: (p) => { try { return fs.existsSync(p); } catch { return false; } },
  isFile: (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } },
  read: (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } },
};

function dirOf(p) {
  const n = norm(p);
  const i = n.lastIndexOf('/');
  if (i < 0) return null;
  if (i === 0) return n.length > 1 ? '/' : null;
  const d = n.slice(0, i);
  return /^[A-Za-z]:$/.test(d) ? `${d}/` : d;
}

function pathCandidates(cmd) {
  const out = [];
  const s = String(cmd ?? '').slice(0, 4000);
  const push = (p) => {
    let q = norm(p).replace(/["']+$/, '').replace(/\/+$/, '');
    const wsl = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(q) ?? /^\/([a-zA-Z])\/(.*)$/.exec(q); // WSL and Git Bash drive paths
    if (wsl) q = `${wsl[1].toUpperCase()}:/${wsl[2]}`;
    if (q.length > 3 && !out.includes(q)) out.push(q);
  };
  // quoted values first: a quoted path may hold spaces
  const quoted = /"([^"]{3,260})"|'([^']{3,260})'/g;
  let m;
  while ((m = quoted.exec(s)) && out.length < 12) {
    const inner = /^(?:[^=\s]{0,40}=)?([A-Za-z]:[\\/].*|\/[^\s/]+\/.*)$/.exec(m[1] ?? m[2]);
    if (inner) push(inner[1]);
  }
  // then every path without spaces, quoted or not
  const bare = /(?<![A-Za-z0-9])([A-Za-z]:[\\/][^\s"'<>|;,]*)|(?:^|[\s=])(\/[^\s"'<>|;,/]+\/[^\s"'<>|;,]+)/g;
  while ((m = bare.exec(s)) && out.length < 12) push(m[1] ?? m[2]);
  return out;
}

const PROJECT_TTL_MS = 5 * 60_000; // an answer about a folder is kept this long
const PROJECT_CACHE_MAX = 5000;

const execFileP = promisify(execFile);

/** "C:=3" lines -> Map(letter -> 'fixed' | 'other'): only drive type 3 (a local fixed disk) is 'fixed'. */
export function parseDriveList(text) {
  const kinds = new Map();
  for (const m of String(text ?? '').matchAll(/^\s*([A-Za-z]):=(\d+)\s*$/gm)) kinds.set(m[1].toLowerCase(), m[2] === '3' ? 'fixed' : 'other');
  return kinds;
}

const realListDrives = async () => {
  const { stdout } = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_LogicalDisk | ForEach-Object { $_.DeviceID + '=' + $_.DriveType }"], { windowsHide: true, timeout: 8000 });
  return parseDriveList(stdout);
};

/**
 * letter -> 'fixed' | 'other' | undefined (not known yet). Never waits: the first question starts one background
 * read of the drive list and answers undefined until it lands; it is read again now and then.
 */
export function createDriveKinds({ list = realListDrives, now = Date.now, retryMs = 60_000, refreshMs = 5 * 60_000 } = {}) {
  let kinds = null;
  let at = -Infinity;
  let busy = false;
  return (letter) => {
    if (!busy && now() - at >= (kinds ? refreshMs : retryMs)) {
      busy = true;
      at = now();
      Promise.resolve().then(list).then((m) => { if (m instanceof Map && m.size) kinds = m; }).catch(() => {}).finally(() => { busy = false; });
    }
    return kinds ? (kinds.get(String(letter).toLowerCase()) ?? 'other') : undefined;
  };
}

export function makeProjectFinder({ fsx, homeDir, systemRoot, now, platform = null, driveKind = null }) {
  const home = lowerNorm(homeDir).replace(/\/+$/, '');
  const sysDrive = /^([a-z]):/.exec(lowerNorm(systemRoot))?.[1] ?? null;
  const cache = new Map(); // dir -> {name, at}; kept between readings by the sampler
  // Windows only: a share, or a drive that is not a local fixed disk, is never touched (a dead one stalls a file check).
  // A drive whose type is not known yet is left alone too, except the system drive. Nothing is cached for it.
  const offDisk = (l) => {
    if (platform !== 'win32') return false;
    if (l.startsWith('//')) return true;
    const d = /^([a-z]):/.exec(l)?.[1];
    if (!d || !driveKind) return false;
    const k = driveKind(d);
    return k === 'fixed' ? false : !(k === undefined && d === sysDrive);
  };
  const skip = (p) => {
    const l = lowerNorm(p);
    if (offDisk(l)) return true;
    const root = lowerNorm(systemRoot).replace(/\/+$/, '');
    if (root && (l === root || l.startsWith(`${root}/`))) return true;
    if (home && l.startsWith(`${home}/.claude/`)) return true;
    return /^\/(usr|bin|sbin|lib|lib64|etc|proc|sys|dev|opt|system|library|applications|var)\//.test(l)
      || /^[a-z]:\/(program files|program files \(x86\)|programdata|windows)\//.test(l)
      || l.includes('/appdata/') || l.includes('/windowsapps/');
  };
  const repoName = (dir) => {
    const hit = cache.get(dir);
    if (hit && now() - hit.at < PROJECT_TTL_MS) return hit.name;
    let name = null;
    let d = dir;
    const walked = [];
    for (let i = 0; i < 40 && d; i += 1) {
      walked.push(d);
      if (home && lowerNorm(d).replace(/\/+$/, '') === home) break; // the home folder is never a project
      const g = d.endsWith('/') ? `${d}.git` : `${d}/.git`;
      if (fsx.exists(g)) {
        name = baseName(d) || null;
        if (fsx.isFile(g)) {
          const m = /^gitdir:\s*(.+?)\s*$/m.exec(String(fsx.read(g) ?? ''));
          if (m) {
            const parts = norm(m[1]).split('/');
            const w = parts.lastIndexOf('worktrees');
            if (w > 1 && parts[w - 1] === '.git') name = parts[w - 2] || name; // a worktree counts to its repository
          }
        }
        break;
      }
      const up = dirOf(d);
      if (!up || up === d) break;
      d = up;
    }
    if (cache.size + walked.length > PROJECT_CACHE_MAX) cache.clear();
    const at = now();
    for (const w of walked) cache.set(w, { name, at }); // every folder on the way up has the same answer
    return name;
  };
  return (cmd) => {
    for (const cand of pathCandidates(cmd)) {
      if (skip(cand)) continue;
      const name = repoName(cand);
      if (name) return name;
    }
    return null;
  };
}

// ---------------------------------------------------------------- who started a process (Claude session titles)

// A Claude session process names its session on its command line: --resume=<id> or --session-id <id>.
const SESSION_ID_RE = /--(?:resume|session-id)(?:=|\s+)["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
export const sessionIdOfCommand = (cmd) => SESSION_ID_RE.exec(String(cmd ?? '').slice(0, 4000))?.[1]?.toLowerCase() ?? null;
const TITLE_REREAD_MS = 60_000;
const TITLE_TAIL_BYTES = 65_536;

const realSessionFs = {
  dirs: (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; } },
  exists: (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } },
  chunk: (p, from, len) => { // from < 0: from the end
    let fd = null;
    try {
      fd = fs.openSync(p, 'r');
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, from < 0 ? size + from : from);
      const n = Math.min(len, size - start);
      if (n <= 0) return '';
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, start);
      return buf.toString('utf8');
    } catch { return ''; } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* gone */ } } }
  },
};

/**
 * Session id -> { title, cwd } | null, kept for the life of the sampler. The transcript is found once (the projects folder is
 * listed once a minute at most, and only when an id is new); the title is the last "custom-title" record in the tail of the
 * transcript (the same record hooks/lib/advisory-b.mjs titleOf reads; that module is not imported: it pulls in the hook
 * state), read again at most once a minute. An id that has no transcript yet is looked for again after a minute.
 */
export function createSessionLookup({ claudeHome = null, homeDir = os.homedir(), env = process.env, now = Date.now, sfs = realSessionFs } = {}) {
  const root = `${norm(claudeHome || env.CLAUDE_CONFIG_DIR || `${norm(homeDir)}/.claude`).replace(/\/+$/, '')}/projects`;
  const known = new Map(); // id -> { file, cwd, title, titleAt, missAt, project }
  let folders = null; let foldersAt = -Infinity;
  const readTitle = (e) => {
    let title = null;
    for (const line of sfs.chunk(e.file, -TITLE_TAIL_BYTES, TITLE_TAIL_BYTES).split('\n')) {
      if (!line.includes('"custom-title"')) continue;
      try { const r = JSON.parse(line); if (r.type === 'custom-title' && r.customTitle) title = String(r.customTitle).replace(/\s+/g, ' ').trim().slice(0, 80); } catch { /* torn line */ }
    }
    e.title = title; e.titleAt = now();
  };
  const find = (id) => {
    const t = now();
    if (folders === null || t - foldersAt >= TITLE_REREAD_MS || t < foldersAt) { folders = sfs.dirs(root); foldersAt = t; }
    for (const d of folders) { const file = `${root}/${d}/${id}.jsonl`; if (sfs.exists(file)) return file; }
    return null;
  };
  return {
    /** projectOf(cwd) -> project name | null, called once per session. */
    get(id, projectOf = () => null) {
      if (!id) return null;
      const t = now();
      let e = known.get(id);
      if (!e) { e = { file: null, cwd: null, title: null, titleAt: -Infinity, missAt: -Infinity, project: undefined }; known.set(id, e); if (known.size > 2000) known.delete(known.keys().next().value); }
      if (!e.file) {
        if (t - e.missAt < TITLE_REREAD_MS && t >= e.missAt) return null;
        e.file = find(id);
        if (!e.file) { e.missAt = t; return null; }
        const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(sfs.chunk(e.file, 0, 32_768));
        if (m) { try { e.cwd = JSON.parse(`"${m[1]}"`); } catch { e.cwd = null; } }
      }
      if (t - e.titleAt >= TITLE_REREAD_MS || t < e.titleAt) readTitle(e);
      if (e.project === undefined) { try { e.project = e.cwd ? projectOf(e.cwd) : null; } catch { e.project = null; } }
      return { title: e.title, cwd: e.cwd, project: e.project };
    },
  };
}

// ---------------------------------------------------------------- pure computation

/**
 * Compare two snapshots. Rows are {pid, ppid, name, exe, cmd, creationTime, memMb, cpuMs}.
 * `cpuPrev` / `cpuCur` are os.cpus() arrays taken with them. Returns the OutsideView (ok: true).
 */
export function computeOutside({
  prevRows, curRows, spanMs, at, cpuPrev = null, cpuCur = null, leasePids = [], ownPids = [], never = [],
  platform = process.platform, systemRoot = process.env.SystemRoot || 'C:\\Windows', homeDir = os.homedir(),
  fsx = realFsx, now = Date.now, totalCores = null, prevAt = null, sessions = null, findProject: findProjectIn = null, driveKind = null,
}) {
  const total = totalCores ?? (cpuCur?.length || os.availableParallelism?.() || 1);
  const rows = curRows.filter((r) => Number.isInteger(r.pid) && r.pid > 0);

  // cores per process: cpu time between the snapshots / time between them; same process = same pid AND start time
  const sameKey = (r) => (r.creationTime == null ? null : `${r.pid}|${r.creationTime}`);
  const before = new Map();
  for (const r of prevRows) { const k = sameKey(r); if (k) before.set(k, r); }
  const coresOf = (r) => {
    if (r.cpuMs == null) return 0;
    const k = sameKey(r);
    const p = k ? before.get(k) : null;
    let used;
    if (p && p.cpuMs != null) used = r.cpuMs - p.cpuMs;
    else if (r.creationTime != null && prevAt != null && r.creationTime >= prevAt - NEW_PROC_SLACK_MS) used = r.cpuMs; // started inside the window: all its time is in it
    else return 0; // cannot tell how much of its time falls in the window
    return Math.min(total, Math.max(0, used / spanMs));
  };

  // machine busy cores over the same span
  let busy = null;
  if (cpuPrev?.length && cpuCur?.length) {
    const sum = (list) => list.reduce((a, c) => {
      const t = c.times ?? {};
      return { idle: a.idle + num(t.idle), all: a.all + num(t.user) + num(t.nice) + num(t.sys) + num(t.idle) + num(t.irq) };
    }, { idle: 0, all: 0 });
    const a = sum(cpuPrev); const b = sum(cpuCur);
    const dAll = b.all - a.all; const dIdle = b.idle - a.idle;
    if (dAll > 0 && dIdle >= 0) busy = round3(Math.min(total, Math.max(0, total * (1 - dIdle / dAll))));
  }

  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const parentOf = (r) => {
    const p = byPid.get(r.ppid);
    return p && p.pid !== r.pid && !(p.creationTime != null && r.creationTime != null && r.creationTime < p.creationTime) ? p : null;
  };
  const parentEnded = (r) => {
    if (!(r.ppid > 0) || r.ppid === r.pid) return false;
    const p = byPid.get(r.ppid);
    if (!p) return true; // the parent is not running any more
    return p.creationTime != null && r.creationTime != null && r.creationTime < p.creationTime; // its pid now belongs to a later process
  };
  // What the page may say. Git Bash programs (bash, find, grep, everything under Git's usr/bin) start through a launcher whose
  // Windows parent always ends at once, whether or not the session that started them is alive: not known (null).
  const starterGone = (r) => (isShellTool(r) ? null : parentEnded(r));

  // queue: the lease processes and everything below them
  const kids = new Map();
  for (const r of rows) { const p = parentOf(r); if (p) { if (!kids.has(p.pid)) kids.set(p.pid, []); kids.get(p.pid).push(r); } }
  const inQueue = new Set();
  const lease = new Set((leasePids ?? []).filter(Number.isInteger));
  const stack = rows.filter((r) => lease.has(r.pid));
  while (stack.length) {
    const r = stack.pop();
    if (inQueue.has(r.pid)) continue;
    inQueue.add(r.pid);
    for (const c of kids.get(r.pid) ?? []) stack.push(c);
  }

  // the queue app itself and what started it: protected, wherever they are listed
  const own = new Set((ownPids ?? []).filter(Number.isInteger));
  for (const pid of [...own]) {
    let cur = byPid.get(pid);
    for (let i = 0; cur && i < 64; i += 1) { const p = parentOf(cur); if (!p || own.has(p.pid)) break; own.add(p.pid); cur = p; }
  }

  const isClaudeRow = (r) => !(r.pid <= 4) && protectedReason(r) === 'claude';
  const hasClaudeAbove = (() => {
    const memo = new Map();
    const up = (r, depth) => {
      if (memo.has(r.pid)) return memo.get(r.pid);
      let res = false;
      const p = depth < 64 ? parentOf(r) : null;
      if (p) res = isClaudeRow(p) || up(p, depth + 1);
      memo.set(r.pid, res);
      return res;
    };
    return (r) => up(r, 0);
  })();

  const findProject = findProjectIn ?? makeProjectFinder({ fsx, homeDir, systemRoot, now, platform, driveKind });
  const projectMemo = new Map();
  const projectOf = (r, depth = 0) => {
    if (projectMemo.has(r.pid)) return projectMemo.get(r.pid);
    let res = null;
    try { res = findProject(r.cmd); } catch { res = null; }
    if (!res && depth < 16) { const p = parentOf(r); if (p) res = projectOf(p, depth + 1); }
    projectMemo.set(r.pid, res);
    return res;
  };

  // the Claude session that started a process: walk up to the process whose command line names its session (the chain
  // broken, as it often is for Git Bash programs, means not known: never guessed)
  const sessionIdMemo = new Map();
  const sessionIdOf = (r, depth = 0) => {
    if (sessionIdMemo.has(r.pid)) return sessionIdMemo.get(r.pid);
    let id = sessionIdOfCommand(r.cmd);
    if (!id && depth < 64) { const p = parentOf(r); if (p) id = sessionIdOf(p, depth + 1); }
    sessionIdMemo.set(r.pid, id);
    return id;
  };
  const sessionOf = (r) => {
    if (!sessions) return null;
    const id = sessionIdOf(r);
    return id ? sessions.get(id, (cwd) => findProject(`"${cwd}"`)) : null;
  };

  // which group each process goes to
  // a helper started from the Claude app's own install folder is part of the app, not a command it ran
  const claudeHelper = (r, d = 0) => {
    const p = parentOf(r);
    return Boolean(p && r.exe && p.exe && exeDir(r.exe) === exeDir(p.exe) && d < 16 && (isClaudeRow(p) || claudeHelper(p, d + 1)));
  };
  // an add-on the Stream Deck software started (its plugins are programs of their own, with names nobody knows)
  const isStreamDeck = (r) => /^streamdeck$/i.test(stem(baseName(r.exe) || r.name));
  const underStreamDeck = (r) => {
    let cur = r;
    for (let i = 0; i < 16 && cur; i += 1) { const p = parentOf(cur); if (!p) return false; if (isStreamDeck(p)) return true; cur = p; }
    return false;
  };
  const classMemo = new Map();
  const classify = (r, depth = 0) => {
    if (classMemo.has(r.pid)) return classMemo.get(r.pid);
    let c;
    if (inQueue.has(r.pid) || isQueueProcess(r)) c = { kind: 'queue', key: 'queue', name: 'Resource queue jobs' };
    else if (isClaudeRow(r)) c = { kind: 'claude', key: 'claude', name: 'Claude app and sessions' };
    else if (claudeHelper(r)) c = { kind: 'claude', key: 'claude', name: 'Claude app and sessions' };
    else if (isAntivirus(r)) c = { kind: 'antivirus', key: 'antivirus', name: 'Antivirus' };
    else if (hasClaudeAbove(r) || (parentEnded(r) && isShellTool(r))) {
      const project = projectOf(r) ?? sessionOf(r)?.project ?? null;
      c = project
        ? { kind: 'agents', key: `agents:${project}`, name: `Agents: ${project}` }
        : { kind: 'agents', key: 'agents:unknown', name: 'Agents, project not known' };
    } else if (underStreamDeck(r)) {
      c = { kind: 'app', key: 'app:stream deck', name: 'Stream Deck' };
    } else if (isSystemProcess(r, { systemRoot, platform })) c = { kind: 'system', key: 'system', name: platform === 'win32' ? 'Windows and system services' : 'System and services' };
    else {
      const prog = programOf(r);
      c = { kind: 'app', key: `app:${prog.key}`, name: prog.name };
      // a helper in the same install folder as its parent program counts to that program
      const p = depth < 16 ? parentOf(r) : null;
      if (p && r.exe && p.exe && exeDir(r.exe) === exeDir(p.exe)) {
        const pc = classify(p, depth + 1);
        if (pc.kind === 'app' || pc.kind === 'claude') c = pc;
      }
    }
    classMemo.set(r.pid, c);
    return c;
  };

  const groups = new Map();
  for (const r of rows) {
    const c = classify(r);
    let g = groups.get(c.key);
    if (!g) { g = { key: c.key, name: c.name, kind: c.kind, cores: 0, memMb: 0, count: 0, procs: [] }; groups.set(c.key, g); }
    const cores = coresOf(r);
    let reason = null;
    if (c.kind === 'queue' || c.kind === 'claude' || c.kind === 'antivirus' || c.kind === 'system') reason = c.kind;
    else if (own.has(r.pid)) reason = 'self';
    else if (isDatabaseServer(r)) reason = 'database';
    else reason = protectedReason(r, never);
    g.cores += cores;
    g.memMb += inUseMb(r);
    g.count += 1;
    g.procs.push({ row: r, cores, reason });
  }

  const out = [];
  let accounted = 0;
  for (const g of groups.values()) {
    g.procs.sort((a, b) => b.cores - a.cores || inUseMb(b.row) - inUseMb(a.row) || a.row.pid - b.row.pid);
    const protectedCount = g.procs.filter((p) => p.reason).length;
    const reasons = new Set(g.procs.filter((p) => p.reason).map((p) => whyFor(p.reason)));
    const allProtected = protectedCount === g.count && g.count > 0;
    const shown = g.procs.slice(0, MAX_PROCS_PER_GROUP).map((p) => ({
      pid: p.row.pid,
      name: p.row.name,
      cmd: maskCommand(p.row.cmd),
      cmdKnown: Boolean(p.row.cmd),
      cores: round3(p.cores),
      memMb: Math.round(inUseMb(p.row)),
      startedAt: p.row.creationTime ?? null,
      starterGone: starterGone(p.row),
      startedBy: sessionOf(p.row)?.title ?? null,
      protected: Boolean(p.reason),
      why: p.reason ? whyFor(p.reason) : null,
    }));
    accounted += g.cores;
    out.push({
      key: g.key,
      name: g.name,
      kind: g.kind,
      cores: round3(g.cores),
      memMb: Math.round(g.memMb),
      count: g.count,
      protected: allProtected,
      protectedCount,
      ...(isSharedGroup(g.key) ? { shared: true } : {}),
      why: allProtected ? (reasons.size === 1 ? [...reasons][0] : 'Every process here is protected, for different reasons. Open the group to see each one.') : null,
      hidden: Math.max(0, g.count - shown.length),
      procs: shown,
    });
  }
  out.sort((a, b) => b.cores - a.cores || b.memMb - a.memMb || a.name.localeCompare(b.name));
  accounted = round3(accounted);
  return {
    v: 1, at, ok: true, error: null, spanMs,
    cores: { total, busy, accounted, short: busy === null ? null : round3(Math.max(0, busy - accounted)) },
    groups: out,
  };
}

// ---------------------------------------------------------------- the sampler

const failView = (at, error, total) => ({
  v: 1, at, ok: false, error, spanMs: null, cores: { total, busy: null, accounted: null, short: null }, groups: [],
});

/**
 * One sampler per server. sample({leasePids}) -> OutsideView; close() ends the helper. Seams: helper (a ready
 * {snap, close, pid, dead} - the sampler takes it over and closes it), startHelper, snapshot (async () => rows | null,
 * replaces the real reader), cpus, now, sleep, platform, pid, fsx, homeDir, systemRoot, never.
 */
export function createOutsideSampler({
  helper = null, now = Date.now, platform = process.platform, startHelper = realStartHelper, snapshot = null,
  cpus = () => os.cpus(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pid = process.pid, fsx = realFsx,
  homeDir = os.homedir(), systemRoot = process.env.SystemRoot || 'C:\\Windows', never = [], primeMs = 1000,
  maxSpanMs = 30_000, minSpanMs = 400, exitHook = true, sessions = null, claudeHome = null, env = process.env,
  driveKind = platform === 'win32' && fsx === realFsx ? createDriveKinds({ now }) : null,
} = {}) {
  const sessionLookup = sessions ?? createSessionLookup({ claudeHome, homeDir, env, now });
  const findProject = makeProjectFinder({ fsx, homeDir, systemRoot, now, platform, driveKind }); // one for the sampler: its answers outlive a reading
  let live = helper;
  let baseline = null; // {rows, at, cpu}
  let last = null; // the last good view, handed back for a call that comes right after it
  let inflight = null;
  let closed = false;
  const totalNow = () => { try { return cpus().length || 1; } catch { return 1; } };

  const closeHelper = () => { const h = live; live = null; try { h?.close?.(); } catch { /* gone */ } };
  const onExit = () => closeHelper();
  if (exitHook) process.on('exit', onExit);

  async function read() {
    let rows = null;
    if (snapshot) {
      try { rows = await snapshot(); } catch { rows = null; }
      if (!Array.isArray(rows)) return { error: 'The process list could not be read. It will be tried again on the next reading.' };
    } else if (platform === 'win32') {
      if (live?.dead) closeHelper();
      if (!live) {
        try { live = startHelper(); } catch { live = null; }
        if (!live) {
          const why = nativeFallbackReason();
          return { error: `The process reader could not be started${why ? ` (${why})` : ''}. It is tried again after a pause, and the list returns on its own.` };
        }
      }
      try { rows = await live.snap(); } catch { rows = null; }
      if (!Array.isArray(rows)) {
        if (live?.dead) closeHelper();
        return { error: 'The process reader did not answer. It will be tried again on the next reading.' };
      }
    } else {
      try { rows = processSnapshot({ platform }); } catch { rows = null; }
      if (!Array.isArray(rows)) return { error: 'The process list could not be read. It will be tried again on the next reading.' };
    }
    const at = now();
    let cpu = null;
    try { cpu = cpus(); } catch { cpu = null; }
    return { rows, at, cpu };
  }

  async function run(leasePids, fresh = false) {
    const started = now();
    const total = totalNow();
    if (closed) return failView(started, 'The queue app has closed its process reader.', total);
    let base = baseline;
    if (base) {
      const age = started - base.at;
      if (age <= 0 || age > maxSpanMs) base = baseline = null; // the clock jumped back, or the last reading is too old to mean "now"
      else if (age < minSpanMs && last && !fresh) return last; // End asks for fresh: a program started a moment ago must be in it
    }
    if (!base) {
      const a = await read();
      if (a.error) return failView(now(), a.error, total);
      baseline = base = a;
      await sleep(primeMs);
    }
    const b = await read();
    if (b.error) return failView(now(), b.error, total);
    if (b.at <= base.at) { baseline = b; return failView(b.at, 'The clock changed during the reading. The next one will be normal.', total); }
    baseline = b;
    const ownPids = [pid, live?.pid].filter(Number.isInteger);
    const view = computeOutside({
      prevRows: base.rows, curRows: b.rows, spanMs: b.at - base.at, at: b.at, prevAt: base.at, cpuPrev: base.cpu, cpuCur: b.cpu,
      leasePids, ownPids, never, platform, systemRoot, homeDir, fsx, now, totalCores: b.cpu?.length || total, sessions: sessionLookup, findProject,
    });
    view.readMs = Math.max(0, now() - started);
    last = view;
    return view;
  }

  return {
    sample({ leasePids = [], fresh = false } = {}) {
      if (fresh && inflight) return inflight.then(() => this.sample({ leasePids, fresh })); // the one in flight may have begun before the program did
      inflight ??= run(leasePids, fresh).catch((e) => failView(now(), `The outside part could not be read (${String(e?.message ?? e).slice(0, 120)}).`, totalNow())).finally(() => { inflight = null; });
      return inflight;
    },
    close() {
      if (closed) return;
      closed = true;
      if (exitHook) process.removeListener('exit', onExit);
      closeHelper();
    },
  };
}
