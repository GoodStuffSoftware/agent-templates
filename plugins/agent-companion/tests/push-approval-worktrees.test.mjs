// pushGate.repos from a linked worktree whose pre-push hook lies in the MAIN checkout (core.hooksPath set to an absolute path there).
// Real temporary git repositories and worktrees, through the gate's public entry point (gateDecision). Nothing touches the real ~/.claude.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { cli } from '../scripts/resource-queue.mjs';
import { gateDecision } from '../hooks/lib/resource-gate.mjs';
import { approvedPushClass, fingerprint, lightPushDir } from '../hooks/lib/push-approval.mjs';

const slash = (p) => p.replace(/\\/g, '/');
const HOOK = '#!/bin/sh\nnpm run check\n';
const CHECK = 'console.log("lint and unit checks");\n';
const FILES = ['.githooks/pre-push', 'scripts/check.mjs'];

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
};

/** A main checkout with core.hooksPath set to an absolute path into it, a worktree beside it and one inside its folder. */
function setup({ hooksPath = 'main' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'push-wt-'));
  const repo = join(root, 'app');
  mkdirSync(join(repo, '.githooks'), { recursive: true });
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  git(root, 'init', '-q', repo);
  writeFileSync(join(repo, '.githooks', 'pre-push'), HOOK);
  writeFileSync(join(repo, 'scripts', 'check.mjs'), CHECK);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  if (hooksPath === 'main') git(repo, 'config', 'core.hooksPath', join(repo, '.githooks'));
  if (hooksPath === 'rel') git(repo, 'config', 'core.hooksPath', '.githooks');
  const wt = join(root, 'wt');
  const inner = join(repo, '.claude', 'worktrees', 'inner');
  git(repo, 'worktree', 'add', '-q', '-b', 'side', wt);
  git(repo, 'worktree', 'add', '-q', '-b', 'inner', inner);
  const rulesFile = join(root, 'home', 'resource-rules.json');
  return { root, repo, wt, inner, rulesFile, env: { AC_RESOURCE_RULES: rulesFile, AGENT_COMPANION_HOME_OVERRIDE: join(root, 'home') } };
}
const cleanup = (s) => rmSync(s.root, { recursive: true, force: true });

async function approve(s, files = FILES) {
  const out = []; const err = [];
  const code = await cli(['push-light', s.repo, ...files], { env: s.env, out: (l) => out.push(l), err: (l) => err.push(l), cwd: s.root });
  assert.equal(code, 0, err.join('\n'));
}
const rulesOf = (s) => {
  const user = existsSync(s.rulesFile) ? JSON.parse(readFileSync(s.rulesFile, 'utf8')) : {};
  return { classes: [{ id: 'push-gate', box: 8 }, { id: 'push-light', box: 2 }], claudeHome: join(s.root, 'home'), ...user };
};
const push = (s, cwd, mode = 'deny') => gateDecision('git push', { cwd, mode, env: s.env, rulesInline: rulesOf(s) });
const gated = (d) => assert.deepEqual(d.classes, ['push-gate'], d.text);

test('hook in the main checkout, everything matching: light from a worktree beside it and one inside its folder', async () => {
  const s = setup();
  try {
    await approve(s);
    assert.deepEqual((await push(s, s.repo)).classes, ['push-light']);
    assert.deepEqual((await push(s, s.wt)).classes, ['push-light']);
    assert.deepEqual((await push(s, s.inner)).classes, ['push-light']);
    // a Windows path in another letter case is the same folder
    if (process.platform === 'win32') {
      const up = s.wt.replace(/^(.:\\)(.*)$/, (_, a, b) => a.toUpperCase() + b.toUpperCase());
      assert.deepEqual((await push(s, up)).classes, ['push-light']);
    }
  } finally { cleanup(s); }
});

test('a script changed in the worktree keeps the slot and the note says where, without an approve command', async () => {
  const s = setup();
  try {
    await approve(s);
    writeFileSync(join(s.wt, 'scripts', 'check.mjs'), `${CHECK}// edited\n`);
    const d = await push(s, s.wt);
    gated(d);
    assert.match(d.text, /an approved file changed \(scripts\/check\.mjs in this worktree\)/);
    assert.match(d.text, /Approve again would not help: the files differ/);
    assert.doesNotMatch(d.text, /Approve again:/);
    const rw = await push(s, s.wt, 'rewrite');
    assert.ok(rw.text.length <= 160 && /in this worktree/.test(rw.text) && /would not help/.test(rw.text), rw.text);
    assert.deepEqual((await push(s, s.inner)).classes, ['push-light']);
  } finally { cleanup(s); }
});

test('the hook or a script changed in the main checkout keeps the slot; approving again helps only when the worktree already has that content', async () => {
  const s = setup();
  try {
    await approve(s);
    writeFileSync(join(s.repo, '.githooks', 'pre-push'), `${HOOK}npx playwright test\n`);
    const d = await push(s, s.wt);
    gated(d);
    assert.match(d.text, /an approved file changed \(\.githooks\/pre-push in the main checkout\)/);
    assert.doesNotMatch(d.text, /Approve again:/); // the worktree still has the old hook
    // the worktree takes the same change: now approving again would make the next push light
    writeFileSync(join(s.wt, '.githooks', 'pre-push'), `${HOOK}npx playwright test\n`);
    const e = await push(s, s.wt);
    gated(e);
    assert.match(e.text, /\.githooks\/pre-push in the main checkout and this worktree/);
    assert.match(e.text, /Approve again: node .*push-light /);
    await approve(s);
    assert.deepEqual((await push(s, s.wt)).classes, ['push-light']);
  } finally { cleanup(s); }
});

test('a script missing in the worktree, or in the main checkout, keeps the slot and the note says missing', async () => {
  const s = setup();
  try {
    await approve(s);
    rmSync(join(s.wt, 'scripts', 'check.mjs'));
    const d = await push(s, s.wt);
    gated(d);
    assert.match(d.text, /an approved file is missing \(scripts\/check\.mjs in this worktree\)/);
    assert.doesNotMatch(d.text, /Approve again:/);
    rmSync(join(s.repo, 'scripts', 'check.mjs'));
    const e = await push(s, s.inner);
    gated(e);
    assert.match(e.text, /an approved file is missing \(scripts\/check\.mjs in the main checkout\)/);
  } finally { cleanup(s); }
});

test('a hook that belongs to another worktree inside the main checkout folder keeps the slot', async () => {
  const s = setup();
  try {
    await approve(s);
    git(s.repo, 'config', 'core.hooksPath', join(s.inner, '.githooks'));
    const d = await push(s, s.wt);
    gated(d);
    assert.match(d.text, /lies in another linked worktree/);
    assert.doesNotMatch(d.text, /Approve again/);
    // from the worktree that owns the hook, the hook is its own tree's file: as before
    assert.deepEqual((await push(s, s.inner)).classes, ['push-light']);
  } finally { cleanup(s); }
});

test('a hook outside the repository keeps the slot', async () => {
  const s = setup();
  try {
    await approve(s);
    const hp = join(s.root, 'hp');
    mkdirSync(hp);
    writeFileSync(join(hp, 'pre-push'), HOOK);
    git(s.repo, 'config', 'core.hooksPath', hp);
    const d = await push(s, s.wt);
    gated(d);
    assert.match(d.text, /lies outside this repository/);
    assert.doesNotMatch(d.text, /Approve again/);
  } finally { cleanup(s); }
});

test('.gitmodules in the worktree only, or in the main checkout only, keeps the slot and the note names it', async () => {
  const s = setup();
  try {
    await approve(s);
    writeFileSync(join(s.wt, '.gitmodules'), '');
    const d = await push(s, s.wt);
    gated(d);
    assert.match(d.text, /this worktree has a \.gitmodules file/);
    assert.match(d.text, /cannot change that/);
    assert.deepEqual((await push(s, s.inner)).classes, ['push-light']);
    rmSync(join(s.wt, '.gitmodules'));
    writeFileSync(join(s.repo, '.gitmodules'), '');
    const e = await push(s, s.wt);
    gated(e);
    assert.match(e.text, /the main checkout has a \.gitmodules file/);
  } finally { cleanup(s); }
});

test('a worktree whose .git file points elsewhere keeps the slot', async () => {
  const s = setup();
  try {
    await approve(s);
    // a copy of the worktree's folder: its .git file still names the real worktree's admin folder, which names the real folder back
    const fake = join(s.root, 'fake');
    cpSync(s.wt, fake, { recursive: true });
    assert.deepEqual((await push(s, s.wt)).classes, ['push-light']);
    gated(await push(s, fake));
    // the unit check, with git out of the picture
    const entry = JSON.parse(readFileSync(s.rulesFile, 'utf8'));
    const real = approvedPushClass({ ...rulesOf(s), pushGate: entry.pushGate }, { repo: s.repo, base: fake, hookFile: join(s.repo, '.githooks', 'pre-push') });
    assert.equal(real.class, 'push-gate');
    assert.equal(real.stale.reason, 'hook');
  } finally { cleanup(s); }
});

test('a link out of the worktree that stands in for an approved file keeps the slot', async () => {
  const s = setup();
  try {
    await approve(s);
    const elsewhere = join(s.root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'check.mjs'), CHECK); // same content, outside the tree
    rmSync(join(s.wt, 'scripts'), { recursive: true });
    symlinkSync(elsewhere, join(s.wt, 'scripts'), 'junction');
    const d = await push(s, s.wt);
    gated(d);
    assert.match(d.text, /cannot be read \(scripts\/check\.mjs in this worktree\)/);
  } finally { cleanup(s); }
});

test('relative core.hooksPath and the shared .git/hooks behave as before', async () => {
  const s = setup();
  try {
    git(s.repo, 'config', 'core.hooksPath', '.githooks'); // relative: git runs the hook of the tree it is run from
    await approve(s);
    assert.deepEqual((await push(s, s.wt)).classes, ['push-light']);
    writeFileSync(join(s.wt, 'scripts', 'check.mjs'), `${CHECK}// edited\n`);
    const d = await push(s, s.wt);
    gated(d);
    assert.match(d.text, /an approved file changed \(scripts\/check\.mjs\)\. Approve again would not help: the files differ/); // approving cannot help: the main checkout has the old file
    git(s.repo, 'config', '--unset', 'core.hooksPath');
    mkdirSync(join(s.repo, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(s.repo, '.git', 'hooks', 'pre-push'), HOOK);
    writeFileSync(join(s.wt, 'scripts', 'check.mjs'), CHECK);
    await approve(s, ['.git/hooks/pre-push', 'scripts/check.mjs']);
    assert.deepEqual((await push(s, s.wt)).classes, ['push-light']);
    writeFileSync(join(s.repo, '.git', 'hooks', 'pre-push'), `${HOOK}npx playwright test\n`);
    gated(await push(s, s.wt));
  } finally { cleanup(s); }
});

// ---- light pushes: every file git starts, the command's own folder, submodule git dirs (real repositories, real pushes) ----
const HEAVY = '#!/bin/sh\nif false; then npm test; fi\nexit 0\n';
const evil = (mark) => `#!/bin/sh\nif false; then npm test; fi\ntouch "${mark}"\nexit 0\n`;
const STUB = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n';
const H = '#!/usr/bin/env sh\nsh -e "$(dirname "$(dirname "$0")")/pre-push" "$@"\n';
const put = (p, text) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text, { mode: 0o755 }); };
const pushTo = (cwd, remote, env = {}) => spawnSync('git', ['push', remote, 'HEAD:refs/heads/t'], { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } });

/** A husky v9 style repository (hooks path .husky/_) with a bare remote; the three husky files approved. */
async function huskySetup(hooksPath = '.husky/_') {
  const s = setup({ hooksPath: null });
  const bare = join(s.root, 'remote.git');
  git(s.root, 'init', '-q', '--bare', bare);
  git(s.repo, 'remote', 'add', 'origin', bare);
  put(join(s.repo, '.husky', 'pre-push'), HEAVY); put(join(s.repo, '.husky', '_', 'pre-push'), STUB); put(join(s.repo, '.husky', '_', 'h'), H);
  git(s.repo, 'config', 'core.hooksPath', hooksPath);
  s.mark = join(s.root, 'MARK'); s.bare = bare;
  return s;
}
const HUSKY = ['.husky/pre-push', '.husky/_/pre-push', '.husky/_/h'];

test('husky: all three files approved is light and the real push runs the approved hook; a change to _/h or _/pre-push, or approving only .husky/pre-push, keeps the slot', async () => {
  const s = await huskySetup();
  try {
    const r = []; const e = [];
    assert.equal(await cli(['push-light', s.repo, '.husky/pre-push'], { env: s.env, out: (l) => r.push(l), err: (l) => e.push(l), cwd: s.root }), 2);
    assert.match(e.join('\n'), /not among your files/);
    await approve(s, HUSKY);
    assert.deepEqual((await push(s, s.repo)).classes, ['push-light']);
    assert.equal(pushTo(s.repo, 'origin').status, 0);
    assert.equal(existsSync(s.mark), false);
    for (const f of ['.husky/_/h', '.husky/_/pre-push']) {
      const old = readFileSync(join(s.repo, f), 'utf8');
      put(join(s.repo, f), f.endsWith('/h') ? `${H}touch "${slash(s.mark)}"\n` : `${STUB}touch "${slash(s.mark)}"\n`);
      gated(await push(s, s.repo));
      put(join(s.repo, f), old);
    }
    assert.deepEqual((await push(s, s.repo)).classes, ['push-light']);
  } finally { cleanup(s); }
});

test('husky: a reference-transaction hook in the hooks folder is one more file git starts', async () => {
  const s = await huskySetup('.githooks');
  try {
    put(join(s.repo, '.githooks', 'pre-push'), HEAVY);
    await approve(s, ['.githooks/pre-push']);
    assert.deepEqual((await push(s, s.repo)).classes, ['push-light']);
    put(join(s.repo, '.githooks', 'reference-transaction'), `#!/bin/sh\ntouch "${slash(s.mark)}"\n`);
    gated(await push(s, s.repo));
    assert.equal(pushTo(s.repo, 'origin').status, 0);
    assert.equal(existsSync(s.mark), true, 'git does run it; the gate did not call the push light');
  } finally { cleanup(s); }
});

test('the tree git uses must be the tree that was read: core.worktree, GIT_WORK_TREE, GIT_DIR, a bare repository inside the tree', async () => {
  const s = await huskySetup('.githooks');
  try {
    put(join(s.repo, '.githooks', 'pre-push'), HEAVY);
    put(join(s.repo, 'sub', 'keep'), 'x');
    await approve(s, ['.githooks/pre-push']);
    const sub = join(s.repo, 'sub');
    assert.deepEqual((await push(s, sub)).classes, ['push-light']); // an ordinary subfolder stays light
    const viaEnv = async (env, cwd) => gateDecision('git push', { cwd, mode: 'deny', env: { ...s.env, ...env }, rulesInline: rulesOf(s) });
    gated(await viaEnv({ GIT_WORK_TREE: slash(sub), GIT_DIR: slash(join(s.repo, '.git')) }, sub));
    gated(await viaEnv({ GIT_DIR: slash(join(s.repo, '.git')) }, sub));
    gated(await viaEnv({ GIT_DIR: '.git' }, s.repo));
    const bareIn = join(s.repo, 'nested.git');
    git(s.root, 'init', '-q', '--bare', bareIn);
    gated(await push(s, bareIn));
    git(s.repo, 'config', 'core.worktree', slash(sub));
    gated(await push(s, sub));
  } finally { cleanup(s); }
});

test('a modules folder in the git dir keeps the slot without .gitmodules, and the approve command refuses', async () => {
  const s = setup();
  try {
    await approve(s);
    mkdirSync(join(s.repo, '.git', 'modules'), { recursive: true });
    const d = await push(s, s.repo);
    gated(d);
    assert.match(d.text, /cannot be light/);
    const e = []; assert.equal(await cli(['push-light', s.repo, ...FILES], { env: s.env, out: () => {}, err: (l) => e.push(l), cwd: s.root }), 2);
    assert.match(e.join('\n'), /submodules/);
  } finally { cleanup(s); }
});

test('a shared .git/hooks hook: a script changed in the worktree keeps the slot, and the note says approving cannot help', async () => {
  const s = setup({ hooksPath: null });
  try {
    put(join(s.repo, '.git', 'hooks', 'pre-push'), HEAVY);
    await approve(s, ['.git/hooks/pre-push', 'scripts/check.mjs']);
    assert.deepEqual((await push(s, s.wt)).classes, ['push-light']);
    writeFileSync(join(s.wt, 'scripts', 'check.mjs'), `${CHECK}// edited\n`);
    const d = await push(s, s.wt);
    gated(d);
    assert.match(d.text, /Approve again would not help/);
  } finally { cleanup(s); }
});

// ---- the places a push can reach another tree or another file than the one that was read ----
test('a relative GIT_DIR keeps the slot, from the main checkout and from a worktree; the variable name counts in any case on Windows', async () => {
  const s = setup();
  try {
    await approve(s);
    assert.deepEqual((await push(s, s.wt)).classes, ['push-light']);
    const viaEnv = (env, cwd) => gateDecision('git push', { cwd, mode: 'deny', env: { ...s.env, ...env }, rulesInline: rulesOf(s) });
    gated(await viaEnv({ GIT_DIR: '.git' }, s.repo));
    gated(await viaEnv({ GIT_DIR: '../app/.git' }, s.wt));
    if (process.platform === 'win32') gated(await viaEnv({ git_work_tree: slash(s.wt) }, s.wt));
  } finally { cleanup(s); }
});

test('a command run from inside the .git/worktrees folder with a per-worktree core.hooksPath into an approved folder keeps the slot', async () => {
  const s = setup();
  try {
    git(s.repo, 'config', 'extensions.worktreeConfig', 'true');
    git(s.wt, 'config', '--worktree', 'core.hooksPath', join(s.repo, '.githooks'));
    await approve(s);
    assert.deepEqual((await push(s, s.wt)).classes, ['push-light']);
    const inside = join(s.repo, '.git', 'worktrees', 'wt');
    assert.ok(existsSync(inside));
    gated(await push(s, inside));
  } finally { cleanup(s); }
});

test('husky: the _ folder replaced by a junction (a symlink off Windows) to a folder with other files keeps the slot', async () => {
  const s = await huskySetup();
  try {
    await approve(s, HUSKY);
    assert.deepEqual((await push(s, s.repo)).classes, ['push-light']);
    const other = join(s.root, 'other');
    put(join(other, 'pre-push'), `${STUB}touch "${slash(s.mark)}"\n`);
    put(join(other, 'h'), `${H}touch "${slash(s.mark)}"\n`);
    rmSync(join(s.repo, '.husky', '_'), { recursive: true, force: true });
    symlinkSync(other, join(s.repo, '.husky', '_'), process.platform === 'win32' ? 'junction' : 'dir');
    gated(await push(s, s.repo));
    // same files inside the junction target: a link out of the tree is not read as the approved file
    cpSync(join(s.repo, '.husky', 'pre-push'), join(other, 'copy'));
    gated(await push(s, s.repo));
  } finally { cleanup(s); }
});

test('a linked worktree of a husky repository without the _ folder runs no hook; with only the stub it keeps the slot and the note says approving cannot change it', async () => {
  const s = await huskySetup();
  try {
    git(s.repo, 'add', '.husky/pre-push'); git(s.repo, 'commit', '-q', '-m', 'husky hook');
    const wt2 = join(s.root, 'wt2');
    git(s.repo, 'worktree', 'add', '-q', '-b', 'husky-side', wt2);
    assert.equal(existsSync(join(wt2, '.husky', '_')), false);
    await approve(s, HUSKY);
    assert.deepEqual((await push(s, s.repo)).classes, ['push-light']);
    // no _ folder: git runs no hook at all, so there is nothing to gate
    assert.deepEqual((await push(s, wt2)).classes, []);
    // the stub is there but its helper file h is not: git starts a stub that cannot run; the check cannot say, so the slot stays
    put(join(wt2, '.husky', '_', 'pre-push'), STUB);
    const d = await push(s, wt2);
    gated(d);
    assert.match(d.text, /Approving again cannot change that/);
    const rw = await push(s, wt2, 'rewrite');
    assert.ok(rw.text.length <= 160 && /could not be checked/.test(rw.text), rw.text);
  } finally { cleanup(s); }
});

test('a push from a subfolder of a worktree with an absolute core.hooksPath into the main checkout, everything matching, stays light', async () => {
  const s = setup();
  try {
    await approve(s);
    assert.deepEqual((await push(s, join(s.wt, 'scripts'))).classes, ['push-light']);
    assert.deepEqual((await push(s, join(s.wt, '.githooks'))).classes, ['push-light']);
  } finally { cleanup(s); }
});

// ---- general rules (round 2): each gate case has a light control ----
const link = (target, path) => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
const light = async (s, ...cwds) => { for (const c of cwds) assert.deepEqual((await push(s, c)).classes, ['push-light'], c); };

test('a command folder that is a junction to another repository keeps the slot; one to a deeper folder of the same tree stays light', async () => {
  const s = setup({ hooksPath: 'rel' });
  try {
    await approve(s);
    const other = join(s.root, 'other');
    mkdirSync(join(other, '.githooks'), { recursive: true });
    git(s.root, 'init', '-q', other);
    git(other, 'config', 'core.hooksPath', '.githooks');
    writeFileSync(join(other, '.githooks', 'pre-push'), '#!/bin/sh\nnpm run heavy\n');
    for (const tree of [s.repo, s.wt]) {
      link(other, join(tree, 'lnk'));
      gated(await push(s, join(tree, 'lnk')));
      link(join(tree, 'scripts'), join(tree, 'deep'));
      await light(s, tree, join(tree, 'deep'));
    }
  } finally { cleanup(s); }
});

test('a hook with an extension (.exe) or a receiving-side hook in the hooks folder must be approved too; samples and pre-commit are ignored', async () => {
  const s = setup({ hooksPath: 'rel' });
  try {
    await approve(s);
    for (const n of ['pre-commit', 'pre-push.sample', 'update.sample', 'commit-msg.sample']) writeFileSync(join(s.repo, '.githooks', n), '#!/bin/sh\nexit 0\n');
    await light(s, s.repo);
    for (const n of ['reference-transaction.exe', 'pre-receive', 'post-update.cmd']) {
      writeFileSync(join(s.repo, '.githooks', n), '#!/bin/sh\nexit 0\n');
      gated(await push(s, s.repo));
      await approve(s, [...FILES, `.githooks/${n}`]);
      await light(s, s.repo);
      rmSync(join(s.repo, '.githooks', n));
      await approve(s);
    }
  } finally { cleanup(s); }
});

test('a gitlink without .gitmodules is a submodule once git is told to recurse: push.recurseSubmodules, submodule.recurse, a hook.* command, a custom receive program', async () => {
  const s = setup({ hooksPath: 'rel' });
  try {
    git(s.repo, 'update-index', '--add', '--cacheinfo', '160000,1111111111111111111111111111111111111111,sub');
    git(s.repo, 'commit', '-q', '-m', 'gitlink');
    await approve(s);
    await light(s, s.repo);
    for (const [k, v] of [['push.recurseSubmodules', 'on-demand'], ['submodule.recurse', 'true'], ['hook.x.command', 'echo hi'], ['remote.origin.receivepack', 'other-receive-pack']]) {
      git(s.repo, 'config', k, v);
      gated(await push(s, s.repo));
      git(s.repo, 'config', '--unset', k);
      await light(s, s.repo);
    }
  } finally { cleanup(s); }
});

test('a worktree .githooks that is a junction to another worktree keeps the slot, with the same content behind it', async () => {
  const s = setup({ hooksPath: 'rel' });
  try {
    await approve(s);
    await light(s, s.wt);
    const wt2 = join(s.root, 'wt2');
    git(s.repo, 'worktree', 'add', '-q', '-b', 'third', wt2);
    rmSync(join(s.wt, '.githooks'), { recursive: true });
    link(join(wt2, '.githooks'), join(s.wt, '.githooks'));
    gated(await push(s, s.wt));
    await light(s, s.repo, wt2);
  } finally { cleanup(s); }
});

test('a file that is not valid UTF-8 cannot be approved or matched: two different bytes would hash the same', async () => {
  assert.throws(() => fingerprint('x.sh', () => Buffer.from([0x23, 0xff, 0x0a]).toString('utf8')), /UTF-8/);
  const s = setup({ hooksPath: 'rel' });
  try {
    await approve(s);
    writeFileSync(join(s.repo, 'scripts', 'check.mjs'), Buffer.from([0x2f, 0x2f, 0xff, 0x0a]));
    const err = [];
    assert.equal(await cli(['push-light', s.repo, ...FILES], { env: s.env, out: () => {}, err: (l) => err.push(l), cwd: s.root }), 2);
    assert.match(err.join('\n'), /UTF-8/);
    gated(await push(s, s.repo));
  } finally { cleanup(s); }
});

test('push options that recurse into submodules or name a receive program are not a light form', () => {
  const dir = mkdtempSync(join(tmpdir(), 'push-opt-'));
  try {
    assert.equal(lightPushDir('git push origin', dir), dir);
    for (const o of ['--recurse-submodules=on-demand', '--recurse-submodules=yes', '--receive-pack=x', '--exec=x', '--no-recurse-submodules=x']) assert.equal(lightPushDir(`git push ${o} origin`, dir), null, o);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- the note: the command it gives really makes the same push light, or the note says approving would not help ----
const WORDS = (line) => [...line.matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]));
/** Gated; then either run the command the note gives (and check the same push is light) or check the note says approving would not help. Returns 'ran' or 'no'. */
async function followNote(s, cwd, { env = s.env, rules = rulesOf(s) } = {}) {
  const d = await gateDecision('git push', { cwd, mode: 'deny', env, rulesInline: rules });
  gated(d);
  const m = /Approve again: node \S+ push-light (.+?)(?= Run it through|\n|$)/.exec(d.text);
  if (!m) { assert.match(d.text, /Approve again would not help|cannot change that|cannot be light|cannot help/, d.text); return { how: 'no', text: d.text }; }
  const err = [];
  assert.equal(await cli(['push-light', ...WORDS(m[1])], { env: s.env, out: () => {}, err: (l) => err.push(l), cwd: s.root }), 0, err.join('\n'));
  assert.deepEqual((await gateDecision('git push', { cwd, mode: 'deny', env, rulesInline: rulesOf(s) })).classes, ['push-light'], 'the command the note gave did not make the push light');
  return { how: 'ran', text: d.text };
}

test('note: a changed file in both trees is fixed by the command the note gives; GIT_NAMESPACE and core.worktree are not', async () => {
  const s = setup({ hooksPath: 'rel' });
  try {
    await approve(s);
    for (const t of [s.repo, s.wt]) writeFileSync(join(t, 'scripts', 'check.mjs'), `${CHECK}// edited\n`);
    assert.equal((await followNote(s, s.wt)).how, 'ran');
    for (const t of [s.repo, s.wt]) writeFileSync(join(t, 'scripts', 'check.mjs'), `${CHECK}// edited again\n`);
    const ns = { ...s.env, GIT_NAMESPACE: 'x' };
    const n = await followNote(s, s.wt, { env: ns });
    assert.equal(n.how, 'no');
    const err = [];
    assert.equal(await cli(['push-light', s.repo, ...FILES], { env: ns, out: () => {}, err: (l) => err.push(l), cwd: s.root }), 2, 'the command refuses what the note would not offer');
    git(s.repo, 'config', 'core.worktree', slash(join(s.repo, 'scripts')));
    assert.equal((await followNote(s, s.wt)).how, 'no');
    assert.equal(await cli(['push-light', s.repo, ...FILES], { env: s.env, out: () => {}, err: () => {}, cwd: s.root }), 2);
  } finally { cleanup(s); }
});

test('note: a reference-transaction hook only in the main checkout, push from a worktree: approving helps for the shared .git/hooks, not for a folder the worktree lacks', async () => {
  const s = setup();
  try {
    await approve(s);
    writeFileSync(join(s.repo, '.githooks', 'reference-transaction'), '#!/bin/sh\nexit 0\n');
    const n = await followNote(s, s.wt); // the worktree has no such file: it keeps the slot whatever is approved
    assert.equal(n.how, 'no', n.text);
    assert.match(n.text, /reference-transaction/);
  } finally { cleanup(s); }
  const g = setup({ hooksPath: null });
  try {
    put(join(g.repo, '.git', 'hooks', 'pre-push'), HEAVY);
    await approve(g, ['.git/hooks/pre-push', 'scripts/check.mjs']);
    await light(g, g.wt);
    put(join(g.repo, '.git', 'hooks', 'reference-transaction'), '#!/bin/sh\nexit 0\n');
    const n = await followNote(g, g.wt);
    assert.equal(n.how, 'ran', n.text);
    assert.match(n.text, /reference-transaction/);
  } finally { cleanup(g); }
});

test('note: no push-light class in the rules, the note says approving would not help', async () => {
  const s = setup({ hooksPath: 'rel' });
  try {
    await approve(s);
    for (const t of [s.repo, s.wt]) writeFileSync(join(t, 'scripts', 'check.mjs'), `${CHECK}// edited\n`);
    const rules = { ...rulesOf(s), classes: [{ id: 'push-gate', box: 8 }] };
    const n = await followNote(s, s.wt, { rules });
    assert.equal(n.how, 'no');
  } finally { cleanup(s); }
});

test('note: a changed script in the main checkout only, in the worktree only, and the same change in both', async () => {
  const s = setup();
  try {
    await approve(s);
    const edit = (t, x) => writeFileSync(join(t, 'scripts', 'check.mjs'), `${CHECK}// ${x}\n`);
    edit(s.repo, 'a');
    assert.equal((await followNote(s, s.wt)).how, 'no');
    edit(s.repo, 'b'); edit(s.wt, 'c');
    assert.equal((await followNote(s, s.wt)).how, 'no');
    edit(s.wt, 'b');
    assert.equal((await followNote(s, s.wt)).how, 'ran');
    edit(s.wt, 'd'); // worktree only, after the approval
    assert.equal((await followNote(s, s.wt)).how, 'no');
  } finally { cleanup(s); }
});

// ---- light-push checks: folders named like a hook, the note after a deleted script, the approve command on a line of its own ----
test('a folder named like a hook (pre-push.d) is not a start file; a link to a file or a broken link is', async () => {
  const s = setup();
  try {
    put(join(s.repo, '.githooks', 'pre-push.d', 'extra.sh'), '#!/bin/sh\nexit 0\n');
    await approve(s); // the approve command works without naming the folder
    await light(s, s.repo, s.wt);
    const link = join(s.repo, '.githooks', 'reference-transaction');
    try { symlinkSync(join(s.repo, 'scripts', 'check.mjs'), link, 'file'); } catch { return; } // no file links on this machine
    gated(await push(s, s.repo)); // a link to a file counts: it is not approved
    rmSync(link);
    try { symlinkSync(join(s.root, 'nowhere'), link, 'file'); } catch { return; }
    gated(await push(s, s.repo)); // a broken link counts too
  } finally { cleanup(s); }
});

test('note: the approved script was deleted and the hook updated: the note says to approve the files it runs now, and doing so makes the push light', async () => {
  const s = setup();
  try {
    await approve(s);
    rmSync(join(s.repo, 'scripts', 'check.mjs'));
    put(join(s.repo, '.githooks', 'pre-push'), HEAVY);
    const d = await push(s, s.repo);
    gated(d);
    assert.match(d.text, /; if the hook no longer runs that file, approve with the files it runs now/, d.text);
    await approve(s, ['.githooks/pre-push']);
    await light(s, s.repo);
  } finally { cleanup(s); }
});

test('note: the approve command stands on a line of its own in deny and hint mode and, run as printed, makes the push light', async () => {
  for (const mode of ['deny', 'hint']) {
    const s = setup();
    try {
      await approve(s);
      writeFileSync(join(s.repo, 'scripts', 'check.mjs'), `${CHECK}// edited\n`);
      writeFileSync(join(s.wt, 'scripts', 'check.mjs'), `${CHECK}// edited\n`);
      const d = await push(s, s.wt, mode);
      gated(d);
      const line = d.text.split('\n').find((l) => l.includes('Approve again: '));
      assert.ok(line, d.text);
      assert.ok(line.trimEnd().endsWith('scripts/check.mjs') || /push-light/.test(line), line);
      const words = WORDS(line.slice(line.indexOf('node ')));
      assert.equal(words[2], 'push-light', line);
      assert.ok(!/Run it through/.test(line), line);
      const err = [];
      assert.equal(await cli(words.slice(2), { env: s.env, out: () => {}, err: (l) => err.push(l), cwd: s.root }), 0, err.join('\n'));
      await light(s, s.wt);
    } finally { cleanup(s); }
  }
});
