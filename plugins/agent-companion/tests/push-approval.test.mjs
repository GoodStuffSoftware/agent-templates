// pushGate.repos: an approval names the files someone read and a fingerprint of each; a push is push-light only while they hold.
// Real temporary git repositories and a temporary rules file; nothing touches the real ~/.claude.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { cli } from '../scripts/resource-queue.mjs';
import { gateDecision } from '../hooks/lib/resource-gate.mjs';
import { approvedPushClass, fingerprint } from '../hooks/lib/push-approval.mjs';

const slash = (p) => p.replace(/\\/g, '/');
const HOOK = '#!/bin/sh\nnpm run check\n';
const PKG = (v = '1.0.0', check = 'node scripts/check.mjs') => `${JSON.stringify({ name: 'demo', version: v, scripts: { check } }, null, 2)}\n`;
const CHECK = 'console.log("lint and unit checks");\n';

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
};

/** A temporary home with a rules file path and a git repository with a heavy pre-push hook. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'push-approval-'));
  const repo = join(root, 'app');
  mkdirSync(join(repo, '.githooks'), { recursive: true });
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  git(root, 'init', '-q', repo);
  writeFileSync(join(repo, '.githooks', 'pre-push'), HOOK);
  writeFileSync(join(repo, 'package.json'), PKG());
  writeFileSync(join(repo, 'scripts', 'check.mjs'), CHECK);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const rulesFile = join(root, 'home', 'resource-rules.json');
  return { root, repo, rulesFile, env: { AC_RESOURCE_RULES: rulesFile, AGENT_COMPANION_HOME_OVERRIDE: join(root, 'home') } };
}
const cleanup = (s) => rmSync(s.root, { recursive: true, force: true });

async function run(s, ...args) {
  const out = []; const err = [];
  const code = await cli(args, { env: s.env, out: (l) => out.push(l), err: (l) => err.push(l), cwd: s.root });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const approve = (s, ...files) => run(s, 'push-light', s.repo, ...(files.length ? files : ['.githooks/pre-push', 'package.json', 'scripts/check.mjs']));

const rulesOf = (s) => {
  const user = existsSync(s.rulesFile) ? JSON.parse(readFileSync(s.rulesFile, 'utf8')) : {};
  return { classes: [{ id: 'push-gate', box: 8 }, { id: 'push-light', box: 2 }], claudeHome: join(s.root, 'home'), ...user };
};
const push = (s, cwd = s.repo, command = 'git push -u origin feat/x') => gateDecision(command, { cwd, mode: 'deny', env: s.env, rulesInline: rulesOf(s) });

test('approve: a repository whose files are unchanged pushes as push-light, from its worktrees too', async () => {
  const s = setup();
  try {
    const r = await approve(s);
    assert.equal(r.code, 0, r.err);
    const d = await push(s);
    assert.deepEqual(d.classes, ['push-light']);
    assert.match(d.command, /--class push-light/);
    const wt = join(s.root, 'wt');
    git(s.repo, 'worktree', 'add', '-q', '-b', 'side', wt);
    assert.deepEqual((await push(s, wt)).classes, ['push-light']);
    // a change in the worktree's own tree counts, since the hook runs from there
    writeFileSync(join(wt, 'scripts', 'check.mjs'), `${CHECK}// edited\n`);
    const e = await push(s, wt);
    assert.deepEqual(e.classes, ['push-gate']);
    assert.deepEqual((await push(s)).classes, ['push-light']);
  } finally { cleanup(s); }
});

test('a changed, missing or unreadable file keeps the slot, and the output says so in one line with the approve command', async () => {
  const s = setup();
  try {
    await approve(s);
    const check = join(s.repo, 'scripts', 'check.mjs');
    writeFileSync(check, `${CHECK}run("e2e");\n`);
    const changed = await push(s);
    assert.deepEqual(changed.classes, ['push-gate']);
    assert.match(changed.text, /Queued as push-gate: an approved file changed \(scripts\/check\.mjs\)\. Approve again: node .*resource-queue\.mjs push-light .*\.githooks\/pre-push package\.json scripts\/check\.mjs/);
    const line = changed.text.split('\n').filter((l) => /Approve again/.test(l));
    assert.equal(line.length, 1);
    // rewrite mode says it in the note, still one line
    const rw = await gateDecision('git push', { cwd: s.repo, mode: 'rewrite', env: s.env, rulesInline: rulesOf(s) });
    assert.equal(rw.action, 'rewrite');
    assert.match(rw.text, /an approved file changed \(scripts\/check\.mjs\)\. Approve again: /);
    assert.ok(!rw.text.includes('\n'));
    // missing
    rmSync(check);
    assert.deepEqual((await push(s)).classes, ['push-gate']);
    // unreadable (a folder where the file was)
    mkdirSync(check);
    const unreadable = await push(s);
    assert.deepEqual(unreadable.classes, ['push-gate']);
    assert.match(unreadable.text, /an approved file changed \(scripts\/check\.mjs\)/);
    // approving again restores it
    rmSync(check, { recursive: true });
    writeFileSync(check, `${CHECK}run("e2e");\n`);
    assert.equal((await approve(s)).code, 0);
    assert.deepEqual((await push(s)).classes, ['push-light']);
  } finally { cleanup(s); }
});

test('a changed hook, or another hook path, keeps the slot', async () => {
  const s = setup();
  try {
    await approve(s);
    mkdirSync(join(s.repo, 'other'));
    writeFileSync(join(s.repo, 'other', 'pre-push'), HOOK);
    const other = await push(s, s.repo, 'git -c core.hooksPath=other push');
    assert.deepEqual(other.classes, ['push-gate']);
    assert.match(other.text, /the pre-push hook \(other\/pre-push\) is not among the approved files\. Approve again: /);
    writeFileSync(join(s.repo, '.githooks', 'pre-push'), `${HOOK}npx playwright test\n`);
    const edited = await push(s);
    assert.deepEqual(edited.classes, ['push-gate']);
    assert.match(edited.text, /\(\.githooks\/pre-push\)/);
  } finally { cleanup(s); }
});

test('a damaged entry keeps the slot, whatever is wrong with it', async () => {
  const s = setup();
  try {
    await approve(s);
    const good = JSON.parse(readFileSync(s.rulesFile, 'utf8'));
    const key = Object.keys(good.pushGate.repos)[0];
    const hook = '.githooks/pre-push';
    const cases = [
      'push-light', null, 7, [], {}, { class: 'push-light' }, { class: 'push-light', files: {} }, { class: 'push-light', files: [hook] },
      { class: 'push-light', files: { [hook]: '' } }, { class: 'push-light', files: { [hook]: 'abc' } }, { class: 'push-light', files: { [hook]: 7 } },
      { class: 'push-light', files: { '../x': 'a'.repeat(64), [hook]: good.pushGate.repos[key].files[hook] } },
      { class: 'no-such-class', files: good.pushGate.repos[key].files }, { class: 'push-gate', files: good.pushGate.repos[key].files },
      { files: good.pushGate.repos[key].files },
    ];
    for (const bad of cases) {
      const d = await gateDecision('git push', { cwd: s.repo, mode: 'deny', env: s.env, rulesInline: { ...rulesOf(s), pushGate: { repos: { [key]: bad } } } });
      assert.deepEqual(d.classes, ['push-gate'], JSON.stringify(bad));
    }
    // no entry at all: exactly as before the setting existed, no note
    const none = await gateDecision('git push', { cwd: s.repo, mode: 'deny', env: s.env, rulesInline: { ...rulesOf(s), pushGate: { repos: {} } } });
    assert.deepEqual(none.classes, ['push-gate']);
    assert.doesNotMatch(none.text, /Approve again|Queued as push-gate/);
    const other = await gateDecision('git push', { cwd: s.repo, mode: 'deny', env: s.env, rulesInline: { ...rulesOf(s), pushGate: { repos: { [slash(join(s.root, 'elsewhere'))]: good.pushGate.repos[key] } } } });
    assert.deepEqual(other.classes, ['push-gate']);
    assert.doesNotMatch(other.text, /Approve again/);
  } finally { cleanup(s); }
});

test('package.json counts by its scripts part, line endings do not count', async () => {
  const s = setup();
  try {
    await approve(s);
    writeFileSync(join(s.repo, 'package.json'), PKG('2.5.0').replace(/\n/g, '\r\n'));
    assert.deepEqual((await push(s)).classes, ['push-light'], 'a version bump and CRLF keep the approval');
    writeFileSync(join(s.repo, 'scripts', 'check.mjs'), CHECK.replace(/\n/g, '\r\n'));
    assert.deepEqual((await push(s)).classes, ['push-light'], 'CRLF in a script keeps it');
    writeFileSync(join(s.repo, 'package.json'), PKG('2.5.0', 'npx playwright test'));
    const d = await push(s);
    assert.deepEqual(d.classes, ['push-gate']);
    assert.match(d.text, /an approved file changed \(package\.json\)/);
    writeFileSync(join(s.repo, 'package.json'), '{ broken');
    assert.deepEqual((await push(s)).classes, ['push-gate'], 'an unparseable package.json cannot be vouched for');
  } finally { cleanup(s); }
});

test('an error in the check never blocks a push: it answers push-gate', () => {
  const boom = { get pushGate() { throw new Error('boom'); } };
  assert.deepEqual(approvedPushClass(boom, { repo: '/a', base: '/a', hookFile: '/a/h' }), { class: 'push-gate' });
  assert.deepEqual(approvedPushClass(null, null), { class: 'push-gate' });
  assert.deepEqual(approvedPushClass({ pushGate: { repos: { '/a': { class: 'push-light', files: { h: 'a'.repeat(64) } } } }, classes: [{ id: 'push-light', box: 2 }] }, { repo: '/a', base: '/a', hookFile: '/a/h' }, { read: () => { throw new Error('EIO'); } }).class, 'push-gate');
  assert.equal(fingerprint('x.txt', () => 'a\r\nb'), fingerprint('x.txt', () => 'a\nb'));
});

test('push-light command: refuses a hook that is not among the files, names the hook, writes nothing', async () => {
  const s = setup();
  try {
    const r = await approve(s, 'package.json', 'scripts/check.mjs');
    assert.equal(r.code, 2);
    assert.match(r.err, /git would run \.githooks\/pre-push .* not among your files/);
    assert.ok(!existsSync(s.rulesFile));
    const gone = await approve(s, '.githooks/pre-push', 'scripts/nope.mjs');
    assert.equal(gone.code, 2);
    assert.match(gone.err, /cannot read scripts\/nope\.mjs/);
    const outside = await approve(s, '.githooks/pre-push', join(s.root, 'x.txt'));
    assert.equal(outside.code, 2);
    assert.ok(!existsSync(s.rulesFile));
    // a hook git would run from core.hooksPath is the one that has to be listed
    git(s.repo, 'config', 'core.hooksPath', 'other');
    mkdirSync(join(s.repo, 'other'));
    writeFileSync(join(s.repo, 'other', 'pre-push'), HOOK);
    const wrongHook = await approve(s, '.githooks/pre-push');
    assert.equal(wrongHook.code, 2);
    assert.match(wrongHook.err, /git would run other\/pre-push/);
    assert.equal((await approve(s, 'other/pre-push')).code, 0);
    // a repository with no hook, a worktree folder and a plain folder
    const bare = join(s.root, 'nohook');
    git(s.root, 'init', '-q', bare);
    assert.match((await run(s, 'push-light', bare, 'x')).err, /no pre-push hook/);
    const wt = join(s.root, 'wt');
    git(s.repo, 'worktree', 'add', '-q', '-b', 'side', wt);
    assert.match((await run(s, 'push-light', wt, 'x')).err, /linked worktree/);
    assert.match((await run(s, 'push-light', s.root, 'x')).err, /not the main checkout/);
  } finally { cleanup(s); }
});

test('push-light command: keeps every other setting, lists and removes, never writes a damaged file', async () => {
  const s = setup();
  try {
    mkdirSync(join(s.root, 'home'), { recursive: true });
    const other = { cpu: { testWorkers: 3 }, pushGate: { trustSelfLeasingHooks: false, repos: { 'C:/keep/me': { class: 'push-light', files: { a: 'b'.repeat(64) } } } }, rules: [{ id: 'x', minCpuPct: 5 }] };
    writeFileSync(s.rulesFile, JSON.stringify(other));
    assert.equal((await approve(s)).code, 0);
    const after = JSON.parse(readFileSync(s.rulesFile, 'utf8'));
    assert.deepEqual(after.cpu, other.cpu);
    assert.deepEqual(after.rules, other.rules);
    assert.equal(after.pushGate.trustSelfLeasingHooks, false);
    assert.deepEqual(after.pushGate.repos['C:/keep/me'], other.pushGate.repos['C:/keep/me']);
    assert.equal(Object.keys(after.pushGate.repos).length, 2);
    // approving the same repository again replaces its entry
    assert.equal((await approve(s)).code, 0);
    assert.equal(Object.keys(JSON.parse(readFileSync(s.rulesFile, 'utf8')).pushGate.repos).length, 2);
    const list = await run(s, 'push-light', '--list');
    assert.equal(list.code, 0);
    assert.match(list.out, /3 file\(s\): \.githooks\/pre-push, package\.json, scripts\/check\.mjs/);
    assert.match(list.out, /C:\/keep\/me/);
    const rm = await run(s, 'push-light', '--remove', s.repo);
    assert.equal(rm.code, 0);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(s.rulesFile, 'utf8')).pushGate.repos), ['C:/keep/me']);
    assert.deepEqual((await push(s)).classes, ['push-gate']);
    assert.equal((await run(s, 'push-light', '--remove', s.repo)).code, 1);
    // damaged files: nothing is written
    for (const text of ['{ not json', '[1]', JSON.stringify({ pushGate: [] }), JSON.stringify({ pushGate: { repos: 'x' } })]) {
      writeFileSync(s.rulesFile, text);
      const r = await approve(s);
      assert.equal(r.code, 2, text);
      assert.match(r.err, /nothing was written/);
      assert.equal(readFileSync(s.rulesFile, 'utf8'), text);
      assert.equal((await run(s, 'push-light', '--remove', s.repo)).code, 2);
      assert.equal(readFileSync(s.rulesFile, 'utf8'), text);
    }
  } finally { cleanup(s); }
});
