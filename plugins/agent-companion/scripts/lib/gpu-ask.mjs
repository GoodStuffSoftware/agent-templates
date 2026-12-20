// gpu-ask.mjs: before `resource-queue.mjs run` queues a command, find out whether the command will load the graphics card, so the
// run can ask for the `gpu` slot by itself. Two sources: the command (gpu-command.mjs reads its words and, for a Python script, the
// script and the modules it imports) and the job's own past runs (gpu-jobs.mjs, keyed by repository, program and first script, plus the first arguments for a launcher such as npm or pytest).
// Never throws and never waits for long: the command is read within about 100 ms, whatever it names (after that nothing is asked and nothing is remembered).
// The job's key has a small limit of its own (KEY_MS) that starts after the card check, so a slow script read does not cost the job its history.

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gpuCommand, gpuOffInText, offDisk, savedDriveKinds, winPath, DRIVE_KINDS_FILE, RUN_LIMITS, SERVER_OFF } from './gpu-command.mjs';
import { parseDriveList } from './queue-app/outside.mjs';
import { gpuJobKey, gpuRecord } from './gpu-jobs.mjs';
import { scanCommand, wordsOf, stripPrefix, psScanText, backgrounded } from '../../hooks/lib/resource-gate.mjs';
import { projectLabel } from '../ci-budget.mjs';

export const ASK_MS = 100;
export const KEY_MS = 20;
const DRIVE_REFRESH_MS = 30 * 60_000;
const DRIVE_PENDING_MS = 5 * 60_000;
export const DRIVE_TRIED_FILE = 'drive-kinds.tried.json';
const MAX_DEPTH = 3;
const baseName = (w) => String(w ?? '').replace(/\\/g, '/').split('/').pop().replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
const OFF_VALUE = /^\s*(?:-1)?\s*$/;

// The lookup never keeps `run` alive: the child and its pipes are unref'd, the 8 s limit is a timer that is unref'd too, and a child still going when
// `run` ends is killed with it (a PowerShell nobody waits for would be left behind). So a lookup that has not finished when `run` ends writes nothing.
const LOOKUP_MS = 8000;
const realDriveList = () => new Promise((done) => {
  let child = null;
  let timer = null;
  const stop = () => { try { child?.kill(); } catch { /* already gone */ } };
  const finish = (v) => { clearTimeout(timer); process.removeListener('exit', stop); done(v); };
  try {
    child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_LogicalDisk -Property DeviceID,DriveType | ForEach-Object { $_.DeviceID + '=' + $_.DriveType }"],
    { windowsHide: true }, (e, out) => finish(e ? null : parseDriveList(out)));
    for (const h of [child, child.stdin, child.stdout, child.stderr]) { try { h?.unref?.(); } catch { /* not a handle */ } }
    timer = setTimeout(() => { stop(); finish(null); }, LOOKUP_MS);
    timer.unref();
    process.once('exit', stop);
  } catch { finish(null); }
});
const savingNow = new Map();
const readAt = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
/** Left-over `drive-kinds.json.<pid>.tmp` files (a write that died before its rename), older than a minute. */
function sweepDriveTemps(dir, now) {
  try {
    for (const name of readdirSync(dir)) {
      if (!/^drive-kinds\.json\.\d+\.tmp$/.test(name)) continue;
      try { if (now() - statSync(join(dir, name)).mtimeMs > 60_000) unlinkSync(join(dir, name)); } catch { /* gone, or in use */ }
    }
  } catch { /* no folder */ }
}
/**
 * Windows: save which drives are fixed disks, in the queue's state folder, for the hook (it cannot ask Windows itself: that is a slow call).
 * Started in the background, never awaited by `run`; not started when the saved file is under 30 minutes old. Every attempt is stamped
 * (DRIVE_TRIED_FILE), so a lookup that fails is not repeated for 30 minutes, and one that is still going (or was cut short when `run` ended)
 * is not started again by a run in the next 5 minutes. Returns the promise or null.
 */
export function saveDriveKinds(dir, { platform = process.platform, now = Date.now, list = realDriveList } = {}) {
  if (platform !== 'win32' || !dir) return null;
  if (savingNow.has(dir)) return savingNow.get(dir);
  const file = join(dir, DRIVE_KINDS_FILE);
  const tried = join(dir, DRIVE_TRIED_FILE);
  const young = (j, ms) => Boolean(j) && Math.abs(now() - Number(j.at)) < ms;
  const stamped = readAt(tried);
  if (young(readAt(file), DRIVE_REFRESH_MS) || young(stamped, stamped?.done ? DRIVE_REFRESH_MS : DRIVE_PENDING_MS)) return null;
  sweepDriveTemps(dir, now);
  const stamp = (done) => { try { writeFileSync(tried, JSON.stringify({ at: now(), done })); } catch { /* the folder is not writable: the next run tries again */ } };
  stamp(false);
  const p = Promise.resolve().then(list).then((m) => {
    if (!(m instanceof Map) || !m.size) { stamp(true); return; }
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ at: now(), fixed: [...m].filter(([, k]) => k === 'fixed').map(([l]) => l) }));
      renameSync(tmp, file);
    } catch (e) { try { unlinkSync(tmp); } catch { /* not written */ } throw e; }
  }).catch(() => { stamp(true); }).finally(() => savingNow.delete(dir));
  savingNow.set(dir, p);
  return p;
}

/** The checkout's top folder: the nearest folder at or above `cwd` that holds `.git` (a folder, or a file in a linked worktree). */
export function checkoutRoot(cwd, exists = existsSync, platform = process.platform, driveKind = null) {
  if (offDisk(cwd, { platform, driveKind })) return resolve(cwd); // a share or a drive that is not a fixed disk: no file call (a dead one stalls it)
  let d = resolve(cwd);
  for (let i = 0; i < 40; i += 1) {
    if (exists(join(d, '.git'))) return d;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return resolve(cwd);
}

const quote = (t) => (/^[\w@%+=:,./-]+$/.test(t) ? t : `'${String(t).replace(/'/g, `'\\''`)}'`);

/** The command as the one text the gate reads (the same form classFromCommand builds). */
export function commandText(command, shell) {
  return shell || command.length === 1 ? String(command[0]) : command.map((t) => quote(String(t).replace(/\\/g, '/'))).join(' ');
}

/** The text a shell wrapper runs (bash -c, cmd /c, powershell -Command), or null. */
function innerText(w) {
  const cmd = baseName(w[0]);
  const args = w.slice(1);
  if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(cmd)) {
    const i = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : null;
  }
  if (cmd === 'cmd') {
    const i = args.findIndex((a) => /^\/{1,2}[ck]$/i.test(a));
    return i >= 0 ? args.slice(i + 1).join(' ') : null;
  }
  if (cmd === 'powershell' || cmd === 'pwsh') {
    const i = args.findIndex((a) => /^-(?:c|command)$/i.test(a));
    return i >= 0 ? args.slice(i + 1).join(' ') : null;
  }
  return null;
}

/**
 * Every plain command inside the text: segments split as the gate splits them, shell wrappers opened up to MAX_DEPTH.
 * A leading `cd <dir>` moves the folder for what follows. Returns [{ raw, words, cwd }].
 */
function leaves(text, cwd, depth, out, platform, bgOuter = false, clock = { over: () => false, cut: false }) {
  let here = cwd;
  const scanned = scanCommand(text).segments;
  for (const [k, seg] of scanned.entries()) {
    if (clock.cut || clock.over()) { clock.cut = true; return out; } // out of time: the caller gives the answer it gives for a line it cannot read
    const bg = bgOuter || backgrounded(text, scanned, k);
    const raw = wordsOf(seg.text);
    if (!raw.length) continue;
    const { words } = stripPrefix(raw);
    if (!words.length) continue;
    const head = baseName(words[0]);
    if ((head === 'cd' || head === 'pushd') && words[1] && !words[1].startsWith('-')) { here = resolve(here, winPath(words[1], platform)); continue; }
    const inner = depth < MAX_DEPTH ? innerText(words) : null;
    if (inner !== null) leaves(inner, here, depth + 1, out, platform, bg, clock);
    else out.push({ raw, words: words.map((x) => winPath(x, platform)), cwd: here, bg }); // Git Bash writes C:/x as /c/x
  }
  return out;
}

// Commands that only set the stage; a line is never remembered under one of them.
const HOUSEKEEPING = new Set([
  'echo', 'printf', 'cd', 'pushd', 'popd', 'pwd', 'test', '[', '[[', 'export', 'set', 'unset', 'source', '.', 'mkdir', 'cp', 'mv', 'rm', 'cat', 'tee',
  'sleep', 'true', 'false', 'exit', 'git', 'ls', 'touch', 'type', 'head', 'tail', 'grep', 'wait', 'read', 'eval', 'env', 'date', 'time', 'timeout', 'nohup',
]);

/**
 * The key a command line is remembered under: the first command that names a script, else the first one that is not housekeeping,
 * else none. It depends on the line only, so the same line gives the same key on every run.
 */
function jobKey(found, exists, platform, driveKind, expired = () => false) {
  let second = null;
  const folders = new Map(); // each folder is looked up once per call: the repository label and checkout root read the disk
  const look = (cwd) => {
    if (!folders.has(cwd)) {
      let r = { off: offDisk(cwd, { platform, driveKind }) };
      if (!r.off) { try { r = { off: false, repo: projectLabel(cwd), root: checkoutRoot(cwd, exists, platform, driveKind) }; } catch { r = { off: true }; } }
      folders.set(cwd, r);
    }
    return folders.get(cwd);
  };
  for (const lf of found) {
    if (expired()) return null; // out of time: the answer the hook gives, nothing remembered
    let key = null;
    const f = look(lf.cwd);
    if (f.off) continue; // the repository label and checkout root look at the disk: not for a share, so no key
    try { key = gpuJobKey({ repo: f.repo, words: lf.words, cwd: lf.cwd, root: f.root }) ?? null; } catch { key = null; }
    if (!key) continue;
    if (key.split('|')[2]) return key;
    if (second === null && !HOUSEKEEPING.has(baseName(lf.words[0]))) second = key;
  }
  return second;
}

const mbText =(mb) => `${(mb / 1024).toFixed(1)} GB`;

/**
 * What `run` should know about the command's use of the card.
 * in: { command: string[], shell, cwd, env, dir (ledger folder), noGpu, declared (the request already names gpu), now, deps }
 * out: { ask: boolean, key, needMb, why, server, record }
 *   ask   - add the `gpu` slot (the command uses the card, or its record says it did); false when declared or a server
 *   key   - the job's key for the ledger of past runs, or null
 *   needMb - the card memory to wait for: the record's, else 0 (the caller puts --gpu-mem in front)
 *   source - 'command' (the guess) or 'record' (past runs); --no-gpu turns both off and leaves the run out of the history
 *   saveDrives - true only from the queue's own run command: starts the background lookup of drive types (a hidden PowerShell on Windows)
 *   why   - one plain line saying why `ask` is true
 */
export function askGpu({ command, shell = '', cwd = process.cwd(), env = process.env, dir = '', noGpu = false, declared = false, saveDrives = false, now = Date.now, deps = {} } = {}) {
  const out = { ask: false, key: null, needMb: 0, why: '', server: false, record: null, source: '' };
  if (!Array.isArray(command) || !command.length) return out;
  const t0 = now();
  const text0 = commandText(command, shell);
  const text = shell === 'powershell' ? psScanText(text0) : text0;
  // A step sent to the background inside the command returns at once, so a slot taken for it would end at once while it runs on: such a
  // step is not asked about (the command is left as it is), and neither is its record.
  const platform = deps.platform ?? process.platform;
  // Drives the queue saved as fixed disks may be read (the system drive always); the file is read on the first question.
  const driveKind = deps.driveKind ?? (dir ? savedDriveKinds(dir) : null);
  if (saveDrives && dir && !deps.read && platform === process.platform) { try { saveDriveKinds(dir, { platform, list: deps.listDrives }); } catch { /* the next run tries again */ } }
  const clock = { over: () => now() - t0 > ASK_MS, cut: false };
  const found = leaves(text, cwd, 0, [], platform, false, clock).filter((lf) => !lf.bg);
  if (clock.cut || !found.length) return out; // out of time: not asked, nothing remembered, as the hook answers
  const envOff = Object.prototype.hasOwnProperty.call(env, 'CUDA_VISIBLE_DEVICES') && OFF_VALUE.test(String(env.CUDA_VISIBLE_DEVICES ?? ''));
  const textOff = envOff || gpuOffInText(text0);

  let hit = null; let offBy = '';
  // --no-gpu drops the guess from the command, but a server is still a server and an explicit off switch still counts.
  if (!declared) {
    for (const lf of found) {
      const left = ASK_MS - (now() - t0);
      if (left <= 0) break;
      const g = gpuCommand(lf.words, { rawWords: lf.raw, cwd: lf.cwd, textOff, limits: { ...RUN_LIMITS, ms: Math.max(5, left) }, platform: deps.platform, driveKind, ...(deps.read ? { read: deps.read, stat: deps.stat } : {}) });
      if (g.gpu) { if (!noGpu) { hit = { lf, why: g.why }; break; } } else if (g.off === SERVER_OFF) out.server = true;
      else if (g.off) offBy = g.off;
    }
  }
  if (hit) out.server = false;

  // --no-gpu: the run is not asked about, and it is not added to the history of card use either
  const tKey = now();
  out.key = noGpu ? null : jobKey(found, deps.exists, platform, driveKind, () => now() - tKey > KEY_MS);

  if (out.key && dir) {
    try { out.record = (deps.record ?? gpuRecord)(dir, out.key); } catch { out.record = null; }
  }
  out.needMb = out.record?.usedCard ? out.record.needMb : 0;

  if (out.server) return out; // a server is left alone, whatever the record says
  const recordYes = Boolean(out.record?.usedCard) && !offBy && !noGpu;
  if (declared) return out;
  if (hit) {
    out.ask = true; out.source = 'command';
    out.why = `this command uses the graphics card (${hit.why}), so it also takes the gpu slot`;
  } else if (recordYes) {
    out.ask = true; out.source = 'record';
    out.why = `this job used ${mbText(out.record.needMb)} of the graphics card last time, so it also takes the gpu slot`;
  }
  return out;
}
