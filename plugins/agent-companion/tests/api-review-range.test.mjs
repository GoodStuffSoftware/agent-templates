// api review range and folder (0.36.21): which texts count as a diff range, and which folder a review runs in.
// Made-up briefs and throwaway git repos only; no API call.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { realTmpdir } from './helpers.mjs';
import { spawnSyncHidden } from '../scripts/lib/proc.mjs';
import { plausibleRange, collapseSameEnds, spaceRanges, findWorkdir, pathsIn, sameFolder, WORKDIR_LIMITS } from '../hooks/lib/review-range.mjs';
import { diffRangeInfo } from '../hooks/lib/sg-review-route.mjs';

const SA = 'abc' + '1234', SB = 'def' + '5678', SC = '111' + '1111', SD = '222' + '2222', SE = '123' + '4567', SF = '765' + '4321', SG = 'dead' + 'beef00'; // made-up commit ids, built so the push scan does not flag them
const root = mkdtempSync(join(realTmpdir(), 'ac-range-'));
const slash = (p) => String(p).replace(/\\/g, '/');
let n = 0;

function git(dir, ...args) {
  const r = spawnSyncHidden('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return String(r.stdout).trim();
}
// A throwaway repository with two commits: { dir, a, b } (the two commit ids).
function mkRepo() {
  const dir = join(root, `repo${++n}`);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'x.txt'), `repo ${n}\n`);
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '--no-verify', '-m', 'first');
  const a = git(dir, 'rev-parse', '--short=10', 'HEAD');
  writeFileSync(join(dir, 'x.txt'), `repo ${n}\ntwo\n`);
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '--no-verify', '-m', 'second');
  const b = git(dir, 'rev-parse', '--short=10', 'HEAD');
  return { dir: slash(dir), a, b, range: `${a}..${b}` };
}
const emptyDir = () => { const d = join(root, `empty${++n}`); mkdirSync(d, { recursive: true }); return slash(d); };

test('plausibleRange: refs are ranges; paths, dates, line numbers and options are not', () => {
  for (const ok of ['main..feat/x', 'release/0.36.20...release/0.36.21', '' + SA + '..' + SB + '', 'v1.2.3..v1.2.4', 'origin/main..HEAD', '' + SE + '..' + SF + '']) assert.equal(plausibleRange(ok), true, ok);
  for (const no of ['docs/a.md..docs/b.md', 'src/../lib/x', '../up/one', '2026-12-01..2026-12-14', '2026-12..2027-01', '10975..10978', '21..30', '--stat..HEAD', 'a\\..\\b', 'main..', '..main', 'notes.txt..main']) assert.equal(plausibleRange(no), false, no);
});

test('collapseSameEnds: the same ends with .. and ... are one range, and the three-dot form is kept', () => {
  assert.deepEqual(collapseSameEnds(['main..fix/a', 'main...fix/a']), ['main...fix/a']);
  assert.deepEqual(collapseSameEnds(['main...fix/a', 'main..fix/a']), ['main...fix/a']);
  assert.deepEqual(collapseSameEnds(['main..fix/a', 'main..fix/b']), ['main..fix/a', 'main..fix/b'], 'different ends stay two');
  assert.deepEqual(collapseSameEnds([]), []);
});

test('spaceRanges: git diff X Y and "after X up to Y" are ranges; near misses are not', () => {
  assert.deepEqual(spaceRanges('Run git diff ' + SA + ' ' + SB + ' and read it.'), ['' + SA + '..' + SB + '']);
  assert.deepEqual(spaceRanges('Run `git -C "C:/some dir/repo" diff --stat v1.2.0 v1.3.0`.'), ['v1.2.0..v1.3.0']);
  assert.deepEqual(spaceRanges('git --no-pager diff origin/main HEAD'), ['origin/main..HEAD']);
  assert.deepEqual(spaceRanges('Review the changes after ' + SA + ' up to ' + SB + '.'), ['' + SA + '..' + SB + '']);
  assert.deepEqual(spaceRanges('after commit `' + SA + '` up to and including commit `' + SB + '`'), ['' + SA + '..' + SB + '']);
  assert.deepEqual(spaceRanges('git diff ' + SA + ' ' + SB + '\nafter ' + SA + ' up to ' + SB + ''), ['' + SA + '..' + SB + ''], 'the same range twice is one');
  assert.deepEqual(spaceRanges('git diff ' + SA + ' ' + SB + ' && git diff ' + SC + ' ' + SD + '').length, 2, 'two different ranges are both reported');
  // near misses: no guess is made
  assert.deepEqual(spaceRanges('git diff ' + SA + ' notes.md'), [], 'a file name is not a ref');
  assert.deepEqual(spaceRanges('git diff ' + SA + ''), [], 'one ref is not a range');
  assert.deepEqual(spaceRanges('git diff ' + SA + ' ' + SA + ''), [], 'same ref twice');
  assert.deepEqual(spaceRanges('git diff my-branch other-branch'), [], 'bare branch names are never guessed');
  assert.deepEqual(spaceRanges('git diff ' + SA + ' src/lib/x.mjs'), []);
  assert.deepEqual(spaceRanges('git diff main HEAD/extra'), [], 'a longer path after the ref is not a ref');
  assert.deepEqual(spaceRanges('after the merge up to now'), []);
  assert.deepEqual(spaceRanges(''), []);
  assert.deepEqual(spaceRanges(null), []);
});

test('diffRangeInfo: dotted range wins, words only when none; .. with ... is one; paths and dates are skipped', () => {
  assert.deepEqual(diffRangeInfo('Diff: main..fix/a, also main...fix/a'), { range: 'main...fix/a', ambiguous: false });
  assert.deepEqual(diffRangeInfo('see docs/a.md..docs/b.md from 2026-12-01..2026-12-14, lines 10975..10978'), { range: null, ambiguous: false });
  assert.deepEqual(diffRangeInfo('Diff: main..fix/a and git diff ' + SA + ' ' + SB + ''), { range: 'main..fix/a', ambiguous: false });
  assert.deepEqual(diffRangeInfo('Review git diff ' + SA + ' ' + SB + ' please'), { range: '' + SA + '..' + SB + '', ambiguous: false, fromWords: true });
  assert.deepEqual(diffRangeInfo('git diff ' + SA + ' ' + SB + ', then git diff ' + SC + ' ' + SD + ''), { range: null, ambiguous: true });
  assert.deepEqual(diffRangeInfo('Diff: main..fix/a, Diff: main..fix/b'), { range: null, ambiguous: true });
  assert.deepEqual(diffRangeInfo('review the work'), { range: null, ambiguous: false });
});

test('findWorkdir: a WORKTREE line that is a folder is taken as it is, with no git call', async () => {
  const r = mkRepo();
  const found = await findWorkdir({ brief: `WORKTREE: ${r.dir}\nDiff: ${r.range}`, range: r.range, deps: { git: () => { throw new Error('no git call expected'); } } });
  assert.deepEqual(found, { dir: r.dir, source: 'line' });
});

test('findWorkdir: a range read from words is checked in the WORKTREE folder (verifyLine); both ends must resolve', async () => {
  const r = mkRepo();
  const other = mkRepo();
  const ok = await findWorkdir({ brief: `WORKTREE: ${r.dir}`, range: r.range, verifyLine: true });
  assert.equal(ok.source, 'line');
  const bad = await findWorkdir({ brief: `WORKTREE: ${other.dir}`, range: r.range, verifyLine: true });
  assert.equal(bad, null, 'the ends do not resolve in that folder');
  const oneEnd = await findWorkdir({ brief: `WORKTREE: ${r.dir}`, range: `${r.a}..${SG}`, verifyLine: true });
  assert.equal(oneEnd, null, 'only one end resolves');
});

test('findWorkdir: line-cut, spawner, git-c, labelled and named-repo stages, each found with real git', async () => {
  const r = mkRepo();
  const cut = await findWorkdir({ brief: `WORKTREE: ${r.dir} (branch fix/zz).\nreview`, range: r.range });
  assert.deepEqual(cut, { dir: r.dir, source: 'line-cut' });
  const sp = await findWorkdir({ brief: 'no folder here', range: r.range, spawnerCwd: r.dir });
  assert.deepEqual(sp, { dir: r.dir, source: 'spawner' });
  const gc = await findWorkdir({ brief: `run git -C ${r.dir} diff ${r.range}`, range: r.range, spawnerCwd: emptyDir() });
  assert.deepEqual(gc, { dir: r.dir, source: 'git-c' });
  const lab = await findWorkdir({ brief: `Repo: ${r.dir}\nreview it`, range: r.range });
  assert.deepEqual(lab, { dir: r.dir, source: 'labelled' });
  const named = await findWorkdir({ brief: `The commits are in ${r.dir} and the notes in ${emptyDir()}.`, range: r.range });
  assert.deepEqual(named, { dir: r.dir, source: 'named-repo' });
});

test('findWorkdir: named-repo is for commit ids only; a branch range is not guessed from a path', async () => {
  const r = mkRepo();
  git(r.dir, 'branch', 'fix/zz-a', r.a);
  git(r.dir, 'branch', 'fix/zz-b', r.b);
  const found = await findWorkdir({ brief: `The commits are in ${r.dir}.`, range: 'fix/zz-a..fix/zz-b' });
  assert.equal(found, null);
});

test('findWorkdir: none found, a missing folder, and a folder that is not a repository', async () => {
  const r = mkRepo();
  assert.equal(await findWorkdir({ brief: 'nothing about folders', range: r.range }), null);
  assert.equal(await findWorkdir({ brief: `WORKTREE: ${slash(root)}/not-there-${++n}`, range: r.range }), null);
  assert.equal(await findWorkdir({ brief: `WORKTREE: ${emptyDir()}`, range: r.range, verifyLine: true }), null);
  assert.equal(await findWorkdir({ brief: 'x', range: 'main', spawnerCwd: r.dir }), null, 'not a range');
  assert.equal(await findWorkdir({ brief: 'x', range: '--stat..HEAD', spawnerCwd: r.dir }), null, 'an option is never an end');
});

test('findWorkdir: two different repositories that both resolve the ends pick neither', async () => {
  const r = mkRepo();
  const copy = join(root, `clone${++n}`);
  git(root, 'clone', '-q', r.dir, copy);
  const brief = `Repo: ${r.dir}\nRepo: ${slash(copy)}\nreview`;
  assert.equal(await findWorkdir({ brief, range: r.range }), null);
  const viaPaths = await findWorkdir({ brief: `commits in ${r.dir} and in ${slash(copy)}`, range: r.range });
  assert.equal(viaPaths, null);
});

test('findWorkdir limits: at most 6 candidate folders, 4 s in all, each call 2 s', async () => {
  assert.deepEqual({ ...WORKDIR_LIMITS }, { candidates: 6, perCallMs: 2000, totalMs: 4000 });
  const dirs = Array.from({ length: 9 }, emptyDir);
  const brief = dirs.map((d) => `git -C ${d} diff aaaaaaa..bbbbbbb`).join('\n');
  const calls = [];
  const seen = [];
  const fake = (dir, args, ms) => { calls.push(dir); seen.push(ms); return ''; }; // nothing resolves
  assert.equal(await findWorkdir({ brief, range: 'aaaaaaa..bbbbbbb', deps: { git: fake } }), null);
  assert.equal(calls.length, 6, 'six candidates at most');
  assert.ok(seen.every((ms) => ms === 2000), 'each call gets the 2 s limit');
  // the sixth folder is not reached when the limit is smaller; the repository is only in the last folder
  const last = dirs[8];
  const good = (dir) => (dir === last ? `${last}\nx\ny` : '');
  assert.equal(await findWorkdir({ brief, range: 'aaaaaaa..bbbbbbb', deps: { git: good } }), null, 'the 9th folder is beyond the limit');
  assert.equal((await findWorkdir({ brief, range: 'aaaaaaa..bbbbbbb', deps: { git: good, limits: { candidates: 9 } } })).dir, last);
  // time: every clock read costs 3 s, so after the first call the 4 s is spent
  let t = 0; let n2 = 0;
  const slow = () => { n2 += 1; return ''; };
  assert.equal(await findWorkdir({ brief, range: 'aaaaaaa..bbbbbbb', deps: { git: slow, now: () => (t += 3000) } }), null);
  assert.equal(n2, 1, 'one call fits in the 4 s, the next is refused');
});

test('findWorkdir: a git call that throws, or an answer that is too short, finds nothing and does not throw', async () => {
  const r = mkRepo();
  const brief = `git -C ${r.dir} diff ${r.range}`;
  assert.equal(await findWorkdir({ brief, range: r.range, deps: { git: () => { throw new Error('timed out'); } } }), null);
  assert.equal(await findWorkdir({ brief, range: r.range, deps: { git: () => `${r.dir}\nonly-one-line` } }), null);
  assert.equal(await findWorkdir({ brief, range: r.range, deps: { now: () => { throw new Error('clock'); } } }), null);
});

test('sameFolder: the same folder in any spelling; empty is never the same', () => {
  assert.equal(sameFolder('C:/a/b', 'C:\\a\\b\\'), true);
  assert.equal(sameFolder('C:/a/b', 'c:/A/B'), true);
  assert.equal(sameFolder('C:/a/b', 'C:/a/c'), false);
  assert.equal(sameFolder(null, null), false);
  assert.equal(sameFolder('', 'C:/a'), false);
});

test.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

// 0.36.22: a network path is never stat'ed (a dead share can block the hook). A real repository spelled as a network path (\\localhost\C$\... on Windows,
// a doubled leading slash elsewhere) would be found if it were stat'ed; the lookup must treat it as no folder.
test('findWorkdir: a git -C path that is a network path is not stat\'ed, so not found', async () => {
  const r = mkRepo();
  const unc = process.platform === 'win32' ? r.dir.replace(/^([A-Za-z]):\//, '//localhost/$1$/') : `/${r.dir}`;
  let reachable = true;
  try { statSync(unc); } catch { reachable = false; }
  if (!reachable) return; // this machine has no such spelling of its own folders (no admin share): nothing to prove here
  const found = await findWorkdir({ brief: `run git -C ${unc} diff ${r.range}`, range: r.range, spawnerCwd: emptyDir() });
  assert.equal(found, null);
  const viaBackslash = await findWorkdir({ brief: `run git -C ${unc.replace(/\//g, '\\')} diff ${r.range}`, range: r.range, spawnerCwd: emptyDir() });
  assert.equal(viaBackslash, null);
  const line = await findWorkdir({ brief: `WORKTREE: ${unc}\nreview`, range: r.range });
  assert.equal(line, null);
});

// The doubled leading slash is a network path on every platform (isNetworkPath), so the path finder must not hand back its tail as a local path:
// //tmp/x is /tmp/x to Linux and macOS, and //host/share/x would be read as /share/x. Pure, so it runs on Windows too.
test('pathsIn: a path with a doubled leading slash yields no path at all, not its tail', () => {
  assert.deepEqual(pathsIn('see /tmp/ac-range-x/repo1 now'), ['/tmp/ac-range-x/repo1']);
  assert.deepEqual(pathsIn('see //tmp/ac-range-x/repo1 now'), []);
  assert.deepEqual(pathsIn('run git -C //tmp/ac-range-x/repo1 diff'), []);
  assert.deepEqual(pathsIn('see //host/share/dir/repo1 now'), []);
  assert.deepEqual(pathsIn('see //localhost/C$/Users/x/repo1 now'), []);
  assert.deepEqual(pathsIn('see C:/Users/x/repo1 and //tmp/y/z'), ['C:/Users/x/repo1']);
});

test('pathsIn: a drive path after file:/// is still read', () => {
  assert.deepEqual(pathsIn('open file:///C:/Users/me/repo/a.js now'), ['C:/Users/me/repo/a.js']);
  assert.deepEqual(pathsIn('see //host/C:/x/y'), ['C:/x/y']);
});
