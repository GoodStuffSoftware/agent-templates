import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gpuJobKey, noteGpuRun, gpuRecord, GPU_JOBS_FILE, splitWords } from '../scripts/lib/gpu-jobs.mjs';

const DAY = 24 * 60 * 60 * 1000;
const T0 = 5 * DAY; // injected clock, small numbers
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-jobs-'));
const key = (words, extra = {}) => gpuJobKey({ repo: 'proj', words, cwd: 'C:/work/proj', ...extra });

test('key: same job, same key; arguments after the script do not matter', () => {
  assert.equal(key(['python', 'train.py', '--epochs', '5']), key(['python', 'train.py', '--epochs', '9']));
  assert.notEqual(key(['python', 'train.py']), key(['python', 'eval.py']));
  assert.notEqual(key(['python', 'train.py']), gpuJobKey({ repo: 'other', words: ['python', 'train.py'], cwd: 'C:/work/proj' }));
});

test('key: a virtual environment python equals the system python', () => {
  const a = key(['python', 'train.py']);
  assert.equal(key(['C:\\work\\proj\\.venv\\Scripts\\python.exe', 'train.py']), a);
  assert.equal(key(['python3.12', 'train.py']), a);
  assert.equal(key(['py', 'train.py']), a);
});

test('key: script path is relative to the repository when inside it', () => {
  assert.equal(key(['python', 'C:\\work\\proj\\src\\train.py']), key(['python', 'src/train.py']));
  assert.equal(key(['python', './src/train.py']), key(['python', 'src/train.py']));
  assert.notEqual(key(['python', 'D:/elsewhere/train.py']), key(['python', 'train.py']));
});

test('key: module runs use the module name', () => {
  assert.notEqual(key(['python', '-m', 'trainer.a']), key(['python', '-m', 'trainer.b']));
  assert.equal(key(['python', '-u', '-m', 'trainer.a', '--x']), key(['python', '-m', 'trainer.a']));
});

test('key: node scripts, options with values are skipped', () => {
  assert.equal(key(['node', '--import', 'x.mjs', 'run.mjs', 'a']), key(['node', 'run.mjs']));
  assert.notEqual(key(['node', 'run.mjs']), key(['node', 'other.mjs']));
});

test('key: programs without a script use the program name', () => {
  assert.equal(key(['ffmpeg', '-i', 'a.mp4', 'b.mp4']), key(['ffmpeg', '-i', 'c.mp4', 'd.mp4']));
  assert.notEqual(key(['ffmpeg', '-i', 'a']), key(['trainer.exe', '--x']));
  assert.equal(key(['C:/tools/Trainer.exe', '--x']), key(['trainer', '--y']));
});

test('key: wrappers are looked through', () => {
  const direct = key(['python', 'train.py']);
  assert.equal(key(['uv', 'run', 'train.py']), direct);
  assert.equal(key(['uv', 'run', '--with', 'torch', 'python', 'train.py', '--a']), direct);
  assert.equal(key(['poetry', 'run', 'python', 'train.py']), direct);
  assert.equal(key(['cmd', '/c', 'python train.py --a']), direct);
  assert.equal(key(['cmd', '/c', 'python', 'train.py']), direct);
  assert.equal(key(['bash', '-c', 'python train.py --a']), direct);
  assert.equal(key(['bash', '-lc', "python 'train.py'"]), direct);
  assert.equal(key(['npx', '-y', 'node', 'run.mjs']), key(['node', 'run.mjs']));
});

test('key: bash -c with more than one command, inline code and nothing at all give null', () => {
  assert.equal(key(['bash', '-c', 'cd x && python train.py']), null);
  assert.equal(key(['bash', '-c', 'python a.py | tee log']), null);
  assert.equal(key(['python', '-c', 'print(1)']), null);
  assert.equal(key([]), null);
  assert.equal(key(undefined), null);
  assert.equal(key(['cmd']), null);
  assert.equal(gpuJobKey({}), null);
});

test('key: a command given as one string is split', () => {
  assert.equal(key('python "train.py" --a 1'), key(['python', 'train.py']));
  assert.deepEqual(splitWords(`a "b c" 'd e' f`), ['a', 'b c', 'd e', 'f']);
});

test('record: unknown job is null', () => {
  const d = tmp();
  assert.equal(gpuRecord(d, 'nope'), null);
  assert.equal(gpuRecord(d, null), null);
});

test('record: a run that reached 1024 MB used the card; 1023 did not', () => {
  const d = tmp();
  noteGpuRun(d, 'a', { memMb: 1023, at: T0 });
  assert.deepEqual(gpuRecord(d, 'a'), { needMb: 0, usedCard: false, runs: 1 });
  noteGpuRun(d, 'b', { memMb: 1024, at: T0 });
  assert.deepEqual(gpuRecord(d, 'b'), { needMb: 1024, usedCard: true, runs: 1 });
});

test('record: need is the highest of the last 3 runs that used the card', () => {
  const d = tmp();
  for (const [i, m] of [9000, 5000, 3000, 4000].entries()) noteGpuRun(d, 'a', { memMb: m, at: T0 + i });
  assert.equal(gpuRecord(d, 'a').needMb, 5000); // 9000 fell out of the last 3; not just the last run
  noteGpuRun(d, 'a', { memMb: 2000, at: T0 + 5 });
  assert.equal(gpuRecord(d, 'a').needMb, 4000); // 5000 fell out too
  noteGpuRun(d, 'a', { memMb: 0, at: T0 + 10 }); // a run without the card is not one of them
  assert.equal(gpuRecord(d, 'a').needMb, 4000);
  assert.equal(gpuRecord(d, 'a').runs, 6);
});

test('record: one run without the card keeps usedCard, two in a row clear it', () => {
  const d = tmp();
  noteGpuRun(d, 'a', { memMb: 5000, at: T0 });
  noteGpuRun(d, 'a', { memMb: 0, at: T0 + 1 });
  assert.equal(gpuRecord(d, 'a').usedCard, true);
  noteGpuRun(d, 'a', { memMb: 10, at: T0 + 2 });
  assert.deepEqual(gpuRecord(d, 'a'), { needMb: 0, usedCard: false, runs: 3 });
  noteGpuRun(d, 'a', { memMb: 3000, at: T0 + 3 });
  assert.deepEqual(gpuRecord(d, 'a'), { needMb: 3000, usedCard: true, runs: 4 });
});

test('record: miss, use, miss is still used', () => {
  const d = tmp();
  noteGpuRun(d, 'a', { memMb: 0, at: T0 });
  noteGpuRun(d, 'a', { memMb: 4000, at: T0 + 1 });
  noteGpuRun(d, 'a', { memMb: 0, at: T0 + 2 });
  assert.equal(gpuRecord(d, 'a').usedCard, true);
});

test('prune: entries not seen for 60 days go', () => {
  const d = tmp();
  noteGpuRun(d, 'old', { memMb: 4000, at: T0 });
  noteGpuRun(d, 'mid', { memMb: 4000, at: T0 + 30 * DAY });
  noteGpuRun(d, 'new', { memMb: 4000, at: T0 + 61 * DAY });
  assert.equal(gpuRecord(d, 'old'), null);
  assert.ok(gpuRecord(d, 'mid'));
  assert.ok(gpuRecord(d, 'new'));
  noteGpuRun(d, 'x', { memMb: 4000, at: T0 + 60 * DAY }); // exactly 60 days: kept
  assert.ok(gpuRecord(d, 'x'));
});

test('prune: at most 500 entries, oldest go first', () => {
  const d = tmp();
  for (let i = 0; i < 505; i++) noteGpuRun(d, `k${i}`, { memMb: 2000, at: T0 + i });
  const jobs = JSON.parse(fs.readFileSync(path.join(d, GPU_JOBS_FILE), 'utf8')).jobs;
  assert.equal(Object.keys(jobs).length, 500);
  assert.equal(gpuRecord(d, 'k0'), null);
  assert.equal(gpuRecord(d, 'k4'), null);
  assert.ok(gpuRecord(d, 'k5'));
  assert.ok(gpuRecord(d, 'k504'));
});

test('file: missing, empty, half-written and odd files mean nothing known', () => {
  const d = tmp();
  const f = path.join(d, GPU_JOBS_FILE);
  assert.equal(gpuRecord(d, 'a'), null);
  for (const body of ['', '{"v":1,"jobs":{"a":{"runs":2,', 'null', '[]', '"x"', '{"jobs":[1]}', '{"jobs":{"a":5}}', '{"jobs":{"a":{"seen":"x"}}}', '\u0000\u0000']) {
    fs.writeFileSync(f, body);
    assert.equal(gpuRecord(d, 'a'), null, body);
  }
  fs.writeFileSync(f, '{"v":1,"jobs":{"a":{"runs":2,');
  assert.equal(noteGpuRun(d, 'a', { memMb: 3000, at: T0 }), true); // an odd file is replaced
  assert.equal(gpuRecord(d, 'a').needMb, 3000);
});

test('file: a folder that cannot be written does not throw', () => {
  const d = tmp();
  const blocker = path.join(d, 'file');
  fs.writeFileSync(blocker, 'x');
  assert.equal(noteGpuRun(path.join(blocker, 'sub'), 'a', { memMb: 3000, at: T0 }), false);
  assert.equal(gpuRecord(path.join(blocker, 'sub'), 'a'), null);
});

test('file: no temp files are left behind, and the stored file is valid JSON', () => {
  const d = tmp();
  for (let i = 0; i < 5; i++) noteGpuRun(d, 'a', { memMb: 2000 + i, at: T0 + i });
  assert.deepEqual(fs.readdirSync(d), [GPU_JOBS_FILE]);
  JSON.parse(fs.readFileSync(path.join(d, GPU_JOBS_FILE), 'utf8'));
});

test('file: two writers at once never leave a broken file', async () => {
  const d = tmp();
  const { fork } = await import('node:child_process');
  const script = path.join(d, 'writer.mjs');
  const lib = new URL('../scripts/lib/gpu-jobs.mjs', import.meta.url).href;
  fs.writeFileSync(script, `import { noteGpuRun } from ${JSON.stringify(lib)};
const [dir, tag] = process.argv.slice(2);
for (let i = 0; i < 40; i++) noteGpuRun(dir, tag + (i % 5), { memMb: 2000 + i, at: ${T0} + i });`);
  const run = (tag) => new Promise((res) => fork(script, [d, tag], { windowsHide: true }).on('exit', res));
  await Promise.all([run('p'), run('q')]);
  const raw = fs.readFileSync(path.join(d, GPU_JOBS_FILE), 'utf8');
  const data = JSON.parse(raw);
  assert.ok(Object.keys(data.jobs).length >= 1);
  assert.ok(gpuRecord(d, 'p0') || gpuRecord(d, 'q0'));
});

test('bad memory values count as no card use', () => {
  const d = tmp();
  noteGpuRun(d, 'a', { memMb: NaN, at: T0 });
  noteGpuRun(d, 'b', { memMb: -5, at: T0 });
  assert.equal(gpuRecord(d, 'a').usedCard, false);
  assert.equal(gpuRecord(d, 'b').usedCard, false);
});

// ---- read faults and the root ------------------------------------------------

function withReadFailures(failures, fn) {
  const real = fs.readFileSync;
  let left = failures;
  fs.readFileSync = function patched(file, ...rest) {
    if (String(file).endsWith(GPU_JOBS_FILE) && left > 0) {
      left -= 1;
      throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
    }
    return real.call(this, file, ...rest);
  };
  try { return fn(); } finally { fs.readFileSync = real; }
}

test('file: a read that fails for a moment is tried again, nothing is forgotten', () => {
  const d = tmp();
  noteGpuRun(d, 'old', { memMb: 4000, at: T0 });
  withReadFailures(2, () => assert.equal(noteGpuRun(d, 'new', { memMb: 2000, at: T0 + 1 }), true));
  assert.equal(gpuRecord(d, 'old').needMb, 4000);
  assert.equal(gpuRecord(d, 'new').needMb, 2000);
});

test('file: a file that cannot be read at all is left alone: nothing written, old entries stay', () => {
  const d = tmp();
  noteGpuRun(d, 'old', { memMb: 4000, at: T0 });
  const before = fs.readFileSync(path.join(d, GPU_JOBS_FILE), 'utf8');
  withReadFailures(100, () => assert.equal(noteGpuRun(d, 'new', { memMb: 2000, at: T0 + 1 }), false));
  assert.equal(fs.readFileSync(path.join(d, GPU_JOBS_FILE), 'utf8'), before);
  assert.equal(gpuRecord(d, 'old').needMb, 4000);
  assert.equal(gpuRecord(d, 'new'), null);
});

test('file: a read that always fails gives no record, and does not throw', () => {
  const d = tmp();
  noteGpuRun(d, 'old', { memMb: 4000, at: T0 });
  withReadFailures(100, () => assert.equal(gpuRecord(d, 'old'), null));
});

test('key: the same job from a subfolder or another worktree gives the same key', () => {
  const k = (words, cwd, root) => gpuJobKey({ repo: 'proj', words, cwd, root });
  const here = k(['python', 'src/train.py'], 'C:/work/proj', 'C:/work/proj');
  assert.equal(k(['python', 'train.py'], 'C:/work/proj/src', 'C:/work/proj'), here);
  assert.equal(k(['python', '../src/train.py'], 'C:/work/proj/tools', 'C:/work/proj'), here);
  assert.equal(k(['python', 'C:\\work\\proj\\src\\train.py'], 'C:/work/proj/tools', 'C:/work/proj'), here);
  assert.equal(k(['python', 'train.py'], 'C:/work/proj-wt/src', 'C:/work/proj-wt'), here);
  assert.notEqual(k(['python', 'train.py'], 'C:/work/proj', 'C:/work/proj'), here); // another file, not the same job
  assert.notEqual(k(['python', 'train.py'], 'D:/other/src', 'C:/work/proj'), here); // outside the root: kept absolute
});
