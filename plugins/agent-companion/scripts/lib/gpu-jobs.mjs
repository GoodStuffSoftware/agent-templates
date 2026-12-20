// What the queue remembers about jobs that used the graphics card: one file,
// gpu-jobs.json, in the ledger folder. Reads never throw (a missing, half
// written or odd file means "nothing known"); writes are atomic.

import fs from 'node:fs';
import path from 'node:path';

export const GPU_JOBS_FILE = 'gpu-jobs.json';
export const USED_CARD_MB = 1024;
export const KEEP_DAYS = 60;
export const MAX_ENTRIES = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

// ---- the key ------------------------------------------------------------

/** Split a command line into words, honouring single and double quotes. */
export function splitWords(text) {
  const out = [];
  let cur = '';
  let quote = null;
  let any = false;
  for (const ch of String(text)) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      any = true;
    } else if (/\s/.test(ch)) {
      if (cur || any) out.push(cur);
      cur = '';
      any = false;
    } else cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

const base = (w) => String(w).replace(/\\/g, '/').split('/').pop();
const progName = (w) => {
  const b = base(w).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  if (b === 'py' || b === 'pyw' || /^pythonw?[\d.]*$/.test(b)) return 'python';
  if (b === 'nodejs') return 'node';
  return b;
};
const flagValues = {
  uv: ['--with', '--python', '-p', '--project', '--directory', '--extra', '--group', '--env-file', '--with-requirements', '--package'],
  poetry: ['--directory', '-C', '--project'],
  npx: ['-p', '--package', '-c', '--call'],
};

/** Drop leading option words; `valued` lists options that take the next word. */
function skipFlags(words, i, valued = []) {
  while (i < words.length && words[i].startsWith('-') && words[i].length > 1) {
    const w = words[i];
    i += valued.includes(w) ? 2 : 1;
  }
  return i;
}

const SIMPLE = /^[^;&|<>`$(){}\n\r]*$/;

/** Look through launchers. Returns the words of the real command, or null. */
function unwrap(words) {
  for (let guard = 0; guard < 8; guard++) {
    if (!words.length) return null;
    const p = progName(words[0]);
    if ((p === 'uv' || p === 'poetry' || p === 'pipenv' || p === 'pdm' || p === 'hatch') && words[1]?.toLowerCase() === 'run') {
      words = words.slice(skipFlags(words, 2, flagValues[p]));
      if (words.length && /\.py$/i.test(words[0])) words = ['python', ...words];
    } else if (p === 'uvx' || p === 'pipx' && words[1] === 'run') {
      words = words.slice(skipFlags(words, p === 'uvx' ? 1 : 2, flagValues.uv));
    } else if (p === 'npx') {
      words = words.slice(skipFlags(words, 1, flagValues.npx));
    } else if ((p === 'pnpm' || p === 'yarn' || p === 'bun') && ['exec', 'dlx', 'x'].includes(words[1])) {
      words = words.slice(skipFlags(words, 2));
    } else if (p === 'cmd') {
      let i = 1;
      while (i < words.length && !/^\/[ck]$/i.test(words[i])) i++;
      if (i >= words.length) return null;
      const rest = words.slice(i + 1);
      if (!rest.length) return null;
      const text = rest.length === 1 ? rest[0] : rest.join(' ');
      if (!SIMPLE.test(text)) return null;
      words = rest.length === 1 ? splitWords(text) : rest;
    } else if (['bash', 'sh', 'zsh', 'dash'].includes(p)) {
      const i = words.findIndex((w, j) => j > 0 && /^-[a-z]*c$/.test(w));
      if (i < 0 || !words[i + 1]) return null;
      if (!SIMPLE.test(words[i + 1])) return null;
      words = splitWords(words[i + 1]);
    } else if (p === 'env') {
      let i = 1;
      while (i < words.length && (words[i].startsWith('-') || words[i].includes('='))) i++;
      words = words.slice(i);
    } else return words;
  }
  return null;
}

const SCRIPT_RUNNERS = {
  python: { valued: ['-W', '-X', '-Q'], inline: ['-c'], module: '-m' },
  node: { valued: ['-r', '--require', '--import', '--loader', '--env-file', '--experimental-loader'], inline: ['-e', '-p', '--eval', '--print'] },
  deno: { valued: [], inline: ['eval'], skipWords: ['run', 'task'] },
  bun: { valued: [], inline: ['-e'], skipWords: ['run'] },
  tsx: { valued: [], inline: ['-e'] },
  'ts-node': { valued: [], inline: ['-e'] },
};

const normPath = (p) => {
  const parts = [];
  for (const seg of String(p).replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..' && parts.length && parts[parts.length - 1] !== '..' && !/^[a-z]:$/i.test(parts[parts.length - 1])) parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
};

// The script is resolved against cwd (when it is not absolute), then named relative to root (the checkout's top folder) when
// it lies inside it. Started from a subfolder or from another worktree of the repository, the same job gives the same name.
function relativeScript(script, cwd, root) {
  const s = String(script).replace(/\\/g, '/');
  const isAbs = /^([a-z]:)?\//i.test(s);
  const norm = normPath(isAbs || !cwd ? s : `${String(cwd).replace(/\\/g, '/')}/${s}`).toLowerCase();
  if (!isAbs && !cwd) return norm;
  const top = root || cwd ? normPath(root || cwd).toLowerCase() : '';
  if (top && (norm === top || norm.startsWith(top + '/'))) return norm.slice(top.length + 1);
  return norm;
}

// Programs that run whatever their first arguments name (a script, a target, a test path): two runs with different arguments are
// two jobs, so the first two words that are not options are part of the key. Other programs are known by their name alone.
const LAUNCHERS = new Set(['npm', 'pnpm', 'yarn', 'make', 'gmake', 'cargo', 'pytest', 'py.test', 'tox', 'nox', 'go', 'gradle', 'gradlew', 'mvn', 'mvnw',
  'dotnet', 'ctest', 'ninja', 'just', 'task', 'rake', 'cmake', 'bazel', 'jest', 'vitest', 'mocha', 'unittest']);

/** The first two words after `from` that are not options, up to a bare `--`; paths are named from the checkout's top folder. */
function argsPart(list, from, cwd, root) {
  const out = [];
  for (let i = from; i < list.length && out.length < 2; i++) {
    const w = list[i];
    if (w === '--') break;
    if (w.startsWith('-') && w.length > 1) continue;
    out.push(/[\\/]/.test(w) ? relativeScript(w, cwd, root) : w.toLowerCase());
  }
  return out.join(' ');
}

/**
 * A key that is the same for the same job on the next run: repository,
 * program and first script or module. For a launcher (npm, make, pytest, ...) the first two
 * arguments that are not options are added, so `npm test` and `npm run train` are two jobs.
 * Other arguments do not matter.
 * root = the checkout's top folder (default: cwd); a relative script is taken from cwd.
 * Null when nothing sensible can be named.
 */
export function gpuJobKey({ repo, words, cwd, root } = {}) {
  let list = typeof words === 'string' ? splitWords(words) : Array.isArray(words) ? words.map(String) : [];
  list = list.filter((w) => w !== '');
  list = unwrap(list);
  if (!list || !list.length) return null;
  const prog = progName(list[0]);
  if (!prog || /^[-/]/.test(prog)) return null;
  let target = '';
  const r = SCRIPT_RUNNERS[prog];
  if (r) {
    let i = 1;
    while (i < list.length) {
      const w = list[i];
      if (r.skipWords?.includes(w)) { i++; continue; }
      if (r.inline.includes(w)) return null;
      if (r.module && w === r.module) {
        if (!list[i + 1]) return null;
        target = `-m ${list[i + 1].toLowerCase()}`;
        break;
      }
      if (w.startsWith('-') && w.length > 1) {
        i += r.valued.includes(w) ? 2 : 1;
        continue;
      }
      target = relativeScript(w, cwd, root);
      break;
    }
  }
  const name = base(String(repo || '')).toLowerCase();
  const parts = [name, prog, target];
  if (LAUNCHERS.has(prog)) parts.push(argsPart(list, 1, cwd, root));
  else if (prog === 'python' && target.startsWith('-m ') && LAUNCHERS.has(target.slice(3))) {
    parts.push(argsPart(list, list.findIndex((w, i) => i > 0 && w.toLowerCase() === target.slice(3)) + 1, cwd, root));
  }
  return parts.join('|');
}

// ---- the file -----------------------------------------------------------

const fileOf = (dir) => path.join(dir, GPU_JOBS_FILE);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

function cleanEntry(e) {
  if (!e || typeof e !== 'object') return null;
  const nums = (a, max) => (Array.isArray(a) ? a.map(num).filter((x) => x !== null).slice(-max) : []);
  const seen = num(e.seen);
  if (seen === null) return null;
  return { runs: num(e.runs) ?? 0, used: nums(e.used, 3), last: nums(e.last, 2), seen };
}

const READ_TRIES = 4;

/** The file's text: '' when there is none, null when it exists but cannot be read (after a few tries, e.g. a sharing error). */
function readText(dir) {
  for (let attempt = 0; attempt < READ_TRIES; attempt++) {
    try {
      return fs.readFileSync(fileOf(dir), 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return '';
      if (attempt < READ_TRIES - 1) sleepMs(20 * (attempt + 1));
    }
  }
  return null;
}

/** The entries; {} when the file is missing or is not JSON; null when it could not be read (never write then). */
function readAll(dir) {
  const text = readText(dir);
  if (text === null) return null;
  try {
    const data = JSON.parse(text);
    const src = data && typeof data === 'object' && data.jobs && typeof data.jobs === 'object' && !Array.isArray(data.jobs) ? data.jobs : {};
    const jobs = {};
    for (const [k, v] of Object.entries(src)) {
      const e = cleanEntry(v);
      if (e) jobs[k] = e;
    }
    return jobs;
  } catch {
    return {};
  }
}

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

function writeAll(dir, jobs) {
  const file = fileOf(dir);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, jobs }));
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, file);
        return true;
      } catch (err) {
        if (attempt >= 5 || !RETRY_CODES.has(err?.code)) throw err;
        sleepMs(20 * (attempt + 1));
      }
    }
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return false;
  }
}

function prune(jobs, now) {
  for (const [k, e] of Object.entries(jobs)) if (now - e.seen > KEEP_DAYS * DAY_MS) delete jobs[k];
  const keys = Object.keys(jobs);
  if (keys.length > MAX_ENTRIES) {
    keys.sort((a, b) => jobs[a].seen - jobs[b].seen);
    for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete jobs[k];
  }
}

/** After a run: the highest card memory measured for the job (0: no card use). */
export function noteGpuRun(dir, key, { memMb = 0, at = Date.now() } = {}) {
  if (!key || !dir) return false;
  const mem = num(memMb) ?? 0;
  const jobs = readAll(dir);
  if (jobs === null) return false; // the file exists but could not be read: write nothing, or everything is forgotten
  const e = jobs[key] || { runs: 0, used: [], last: [], seen: at };
  e.runs += 1;
  e.seen = at;
  e.last = [...e.last, mem].slice(-2);
  if (mem >= USED_CARD_MB) e.used = [...e.used, mem].slice(-3);
  else if (e.last.length === 2 && e.last.every((m) => m < USED_CARD_MB)) e.used = [];
  jobs[key] = e;
  prune(jobs, at);
  return writeAll(dir, jobs);
}

/** {needMb, usedCard, runs}, or null when nothing is known. */
export function gpuRecord(dir, key) {
  if (!key || !dir) return null;
  const e = readAll(dir)?.[key];
  if (!e) return null;
  const usedCard = e.used.length > 0;
  return { needMb: usedCard ? Math.max(...e.used) : 0, usedCard, runs: e.runs };
}
