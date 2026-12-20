// Last small fixes of the 0.36.22 release, from the review of the fix round: the hook's copy of the queue's state folder, the card history
// after a slow script read, the drive lookup (a failed one is not repeated, and it never keeps `run` alive or leaves a file behind), and the
// fingerprint of the day's lead transcripts. Each test fails on the code it was written against. Temporary folders only.

import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { queueStateDir, DRIVE_KINDS_FILE } from '../scripts/lib/gpu-command.mjs';
import { askGpu, saveDriveKinds, DRIVE_TRIED_FILE, KEY_MS, ASK_MS } from '../scripts/lib/gpu-ask.mjs';
import { budgetDir } from '../scripts/ci-budget.mjs';
import { claudeHome } from '../scripts/lib/resource-rules.mjs';
import { leadStatesDigest } from '../scripts/lib/usage/efficiency.mjs';
import { retryReason } from '../scripts/lib/usage/incomplete.mjs';

const tmpDir = (p = 'last-fix-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const here = path.dirname(fileURLToPath(import.meta.url));

// ------------------------------------------------------------------ 1. the hook's state folder is the queue's

test('state folder: the hook\'s copy (gpu-command.queueStateDir) is the queue\'s folder for every way the home can be named', () => {
  const cases = [
    { CI_BUDGET_DIR: '/b' },
    { CLAUDE_CONFIG_DIR: '/cfg' },
    { AGENT_COMPANION_HOME_OVERRIDE: '/home-x' },
    { CLAUDE_CONFIG_DIR: '/cfg', AGENT_COMPANION_HOME_OVERRIDE: '/home-x' },
    { CI_BUDGET_DIR: '/b', CLAUDE_CONFIG_DIR: '/cfg' },
    {},
  ];
  for (const env of cases) {
    const want = env.CI_BUDGET_DIR || path.join(claudeHome(env), 'agent-companion', 'ci-budget');
    assert.equal(queueStateDir(env), want, JSON.stringify(env));
    // the queue itself: on Windows budgetDir() is this folder (elsewhere the saved list is never written)
    if (process.platform === 'win32') assert.equal(queueStateDir(env), budgetDir(env), JSON.stringify(env));
  }
});

// ------------------------------------------------------------------ 2. the job's key has a limit of its own

test('key: a slow read of the script costs the job neither its record nor its place in the history', () => {
  let t = 0;
  const files = { '/w/train.py': 'x = 1\n' };
  const read = (p) => { t += 3 * ASK_MS; const v = files[String(p).replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')]; if (v === undefined) throw new Error('ENOENT'); return v; };
  const seen = [];
  const r = askGpu({
    command: ['python', 'train.py'], cwd: '/w', dir: '/ledger', env: {}, now: () => t,
    deps: { read, exists: () => false, platform: 'linux', record: (d, key) => { seen.push(key); return { usedCard: true, needMb: 4096 }; } },
  });
  assert.ok(t > ASK_MS, 'the read used the whole budget of the command');
  assert.ok(r.key, 'a key is made');
  assert.equal(seen.length, 1, 'the history was looked up');
  assert.equal(r.ask, true);
  assert.equal(r.source, 'record');
  assert.equal(r.needMb, 4096);
});

test('key: it is still cut short on its own small limit', () => {
  let t = 0;
  const r = askGpu({
    command: ['python', 'train.py'], cwd: '/w', dir: '/ledger', env: {}, now: () => { t += KEY_MS + 1; return t; },
    deps: { read: () => 'x = 1\n', exists: () => false, platform: 'linux', record: () => ({ usedCard: true, needMb: 1 }) },
  });
  assert.equal(r.key, null);
});

// ------------------------------------------------------------------ 3. the drive lookup

test('drives: a lookup that fails is stamped and not started again for 30 minutes; the saved list is kept', async () => {
  const dir = tmpDir();
  try {
    const t = 50_000_000;
    let asked = 0;
    const good = async () => new Map([['c', 'fixed']]);
    const bad = async () => { asked += 1; return null; };
    await saveDriveKinds(dir, { platform: 'win32', list: good, now: () => t });
    await saveDriveKinds(dir, { platform: 'win32', list: bad, now: () => t + 40 * 60_000 });
    assert.equal(asked, 1);
    assert.equal(saveDriveKinds(dir, { platform: 'win32', list: bad, now: () => t + 50 * 60_000 }), null, '10 minutes after the failure: not again');
    assert.equal(saveDriveKinds(dir, { platform: 'win32', list: bad, now: () => t + 69 * 60_000 }), null, 'still inside the 30 minutes');
    await saveDriveKinds(dir, { platform: 'win32', list: bad, now: () => t + 71 * 60_000 });
    assert.equal(asked, 2, 'after 30 minutes: tried again');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, DRIVE_KINDS_FILE), 'utf8')).fixed, ['c']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('drives: a lookup that throws counts as a failed one', async () => {
  const dir = tmpDir();
  try {
    const t = 60_000_000;
    let asked = 0;
    const boom = async () => { asked += 1; throw new Error('policy'); };
    await saveDriveKinds(dir, { platform: 'win32', list: boom, now: () => t });
    assert.equal(saveDriveKinds(dir, { platform: 'win32', list: boom, now: () => t + 60_000 }), null);
    assert.equal(asked, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('drives: an attempt that has not finished is stamped at once, and another run does not start a second one inside 5 minutes', async () => {
  const dir = tmpDir();
  try {
    const t = 70_000_000;
    let asked = 0;
    const hangs = () => { asked += 1; return new Promise(() => {}); };
    saveDriveKinds(dir, { platform: 'win32', list: hangs, now: () => t });
    const stamp = JSON.parse(fs.readFileSync(path.join(dir, DRIVE_TRIED_FILE), 'utf8'));
    assert.equal(stamp.done, false);
    assert.equal(stamp.at, t);
    await new Promise((r) => setImmediate(r));
    assert.equal(asked, 1);
    // a second process (a run started at the same time) reads the stamp; the in-process map would answer for the same process
    const other = path.join(dir, 'x');
    fs.mkdirSync(other);
    fs.copyFileSync(path.join(dir, DRIVE_TRIED_FILE), path.join(other, DRIVE_TRIED_FILE));
    assert.equal(saveDriveKinds(other, { platform: 'win32', list: hangs, now: () => t + 4 * 60_000 }), null);
    assert.equal(asked, 1);
    saveDriveKinds(other, { platform: 'win32', list: hangs, now: () => t + 6 * 60_000 });
    await new Promise((r) => setImmediate(r));
    assert.equal(asked, 2, 'a cut-off attempt is retried after 5 minutes');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('drives: a left-over drive-kinds.json.<pid>.tmp is swept, and only that name', async () => {
  const dir = tmpDir();
  try {
    const old = path.join(dir, 'drive-kinds.json.4242.tmp');
    const young = path.join(dir, 'drive-kinds.json.4243.tmp');
    const other = path.join(dir, 'lease-1.tmp');
    for (const f of [old, young, other]) fs.writeFileSync(f, '{}');
    const t = Date.now();
    fs.utimesSync(old, new Date(t - 10 * 60_000), new Date(t - 10 * 60_000));
    fs.utimesSync(young, new Date(t - 1000), new Date(t - 1000));
    fs.utimesSync(other, new Date(t - 10 * 60_000), new Date(t - 10 * 60_000));
    await saveDriveKinds(dir, { platform: 'win32', list: async () => new Map([['c', 'fixed']]), now: () => t });
    assert.equal(fs.existsSync(old), false, 'an old left-over is removed');
    assert.equal(fs.existsSync(young), true, 'one a moment old may be a write in progress');
    assert.equal(fs.existsSync(other), true, 'another file is not touched');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The real lookup code with a lookup that hangs: a process that starts it must end at once, and leave no child behind.
// `execFile` is replaced (before the module loads) by one that runs a child which never ends instead of PowerShell.
const HANG = `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
const real = cp.execFile;
cp.execFile = (file, args, opts, cb) => {
  const c = real(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], opts, cb);
  writeFileSync(process.env.CHILD_PID_FILE, String(c.pid));
  return c;
};
syncBuiltinESMExports();
const { saveDriveKinds } = await import(process.env.GPU_ASK_URL);
saveDriveKinds(process.env.STATE_DIR, { platform: 'win32' });
`;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('drives: the real lookup never keeps the process alive, and a lookup still going when it ends is stopped with it', async () => {
  const dir = tmpDir();
  let pid = 0;
  try {
    const pidFile = path.join(dir, 'child.pid');
    const env = { ...process.env, CHILD_PID_FILE: pidFile, STATE_DIR: dir, GPU_ASK_URL: new URL('../scripts/lib/gpu-ask.mjs', import.meta.url).href };
    const t0 = Date.now();
    const code = await new Promise((resolve, reject) => {
      const c = spawn(process.execPath, ['--input-type=module', '-e', HANG], { env, windowsHide: true, stdio: 'ignore', cwd: here });
      c.on('error', reject);
      c.on('exit', resolve);
    });
    const ms = Date.now() - t0;
    assert.equal(code, 0);
    assert.ok(ms < 6000, `the process ended after ${ms} ms: the 8 s lookup limit must not hold it`);
    pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(pid > 0, 'the hanging child was started');
    // the kill at exit is asynchronous on Windows: give it a moment, one wait
    if (alive(pid)) await new Promise((r) => setTimeout(r, 1500));
    assert.equal(alive(pid), false, 'the child was killed with its parent');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, DRIVE_TRIED_FILE), 'utf8')).done, false, 'the attempt is stamped');
  } finally {
    if (pid && alive(pid)) { try { process.kill(pid); } catch { /* gone */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 4. the fingerprint of the day's lead transcripts

const rowsFor = (sid) => [{ sid, proj: 'p', tok: { m: { m: [0, 0, 0, 0, 0, 3] } } }];

test('digest: a transcript that was read and then grows leaves it as it was; one that could not be read and now can changes it, though it was there all along', () => {
  const root = tmpDir('digest-');
  try {
    fs.mkdirSync(path.join(root, 'p'));
    const file = path.join(root, 'p', 's1.jsonl');
    const digest = () => leadStatesDigest({ rows: rowsFor('s1'), transcriptsRoot: root });
    fs.writeFileSync(file, '{"a":1}\n');
    const readable = digest();
    fs.appendFileSync(file, '{"a":2}\n'.repeat(500));
    assert.equal(digest(), readable, 'it only grew');
    // there, but cannot be read: a folder in the file's place
    fs.rmSync(file);
    fs.mkdirSync(file);
    const locked = digest();
    assert.notEqual(locked, readable, 'unreadable differs from readable');
    assert.equal(digest(), locked, 'unchanged while it stays unreadable');
    fs.rmdirSync(file);
    assert.notEqual(digest(), locked, 'missing differs from unreadable');
    fs.writeFileSync(file, '{"a":1}\n');
    assert.equal(digest(), readable, 'readable again');
    assert.notEqual(digest(), locked, 'it became readable');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('digest: the day is retried when an unlisted transcript that was there all along becomes readable', () => {
  const root = tmpDir('digest-');
  try {
    fs.mkdirSync(path.join(root, 'p'));
    const file = path.join(root, 'p', 's1.jsonl');
    fs.mkdirSync(file); // present, not readable
    const rows = rowsFor('s1');
    const res = { incomplete: { fields: ['compactions'], files: 25, why: '', unread: [], statesDigest: leadStatesDigest({ rows, transcriptsRoot: root }) } };
    const now = () => leadStatesDigest({ rows, transcriptsRoot: root });
    assert.equal(retryReason(res, root, undefined, null, now), '');
    fs.rmdirSync(file);
    fs.writeFileSync(file, '{"a":1}\n');
    assert.match(retryReason(res, root, undefined, null, now), /does not list/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
