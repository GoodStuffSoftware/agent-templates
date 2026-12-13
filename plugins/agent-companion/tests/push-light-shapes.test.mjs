// Five everyday command shapes around a push in a repository whose pre-push hook is approved as light. Each takes the light class
// with only the push queued; every other step stays as written. Anything the gate cannot read with certainty stays heavy.
// Real temporary repositories; the lease is a fake (nothing touches the live queue state or the real ~/.claude).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cli, bashFor } from '../scripts/resource-queue.mjs';
import { gateDecision } from '../hooks/lib/resource-gate.mjs';
import { lightPushDir } from '../hooks/lib/push-approval.mjs';
import { queueFreeEnv } from './helpers.mjs';

const NL = '\n';
const slash = (p) => p.replace(/\\/g, '/');
const msys = (p) => { const s = slash(p); return /^[A-Za-z]:\//.test(s) ? `/${s[0].toLowerCase()}${s.slice(2)}` : s; };
const QUEUE_URL = new URL('../scripts/resource-queue.mjs', import.meta.url).href;
const HOOK = '#!/bin/sh\nnpm run check\n';
const CHECK = 'console.log("lint and unit checks");\n';
const FILES = ['.githooks/pre-push', 'scripts/check.mjs'];
const cleanEnv = () => { const e = queueFreeEnv(); delete e.AC_TEST_WORKERS; delete e.CI_LOCAL_LOCK; return e; };
const bash = bashFor(cleanEnv());

const run = (cwd, cmd, args) => spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true });
const git = (cwd, ...args) => {
  const r = run(cwd, 'git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args]);
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'push-shapes-'));
  const repo = join(root, 'app');
  const remote = join(root, 'remote.git');
  mkdirSync(join(repo, '.githooks'), { recursive: true });
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(join(repo, 'tools', 'some-folder'), { recursive: true });
  git(root, 'init', '-q', '--bare', remote);
  git(root, 'init', '-q', repo);
  git(repo, 'checkout', '-q', '-b', 'main');
  writeFileSync(join(repo, '.githooks', 'pre-push'), HOOK, { mode: 0o755 });
  chmodSync(join(repo, '.githooks', 'pre-push'), 0o755); // git on Linux ignores a hook without the executable bit
  writeFileSync(join(repo, 'scripts', 'check.mjs'), CHECK);
  writeFileSync(join(repo, 'tools', 'some-folder', 'x.txt'), 'x\n');
  writeFileSync(join(repo, 'package.json'), '{"name":"x","private":true,"scripts":{"check":"node scripts/check.mjs"}}\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'config', 'core.hooksPath', '.githooks');
  git(repo, 'remote', 'add', 'origin', remote);
  const home = join(root, 'home');
  mkdirSync(join(home, 'agent-companion', 'bin'), { recursive: true });
  const rulesFile = join(home, 'resource-rules.json');
  const log = join(root, 'grants.log');
  const s = { root, repo, remote, home, rulesFile, log, env: { AC_RESOURCE_RULES: rulesFile, AGENT_COMPANION_HOME_OVERRIDE: home } };
  const err = [];
  const code = await cli(['push-light', repo, ...FILES], { env: s.env, out: () => {}, err: (l) => err.push(l), cwd: root });
  assert.equal(code, 0, err.join('\n'));
  writeFileSync(join(home, 'agent-companion', 'bin', 'resource-queue.mjs'), [
    `import { appendFileSync } from 'node:fs';`,
    `import { cli } from ${JSON.stringify(QUEUE_URL)};`,
    `const rules = JSON.parse(process.env.JP_RULES);`,
    `const lease = { id: 'ab'.repeat(6), dir: '', trackable: false, bound: false, off: false, units: 0, release() {}, checkCleared: () => false };`,
    `const acquire = async (a) => { appendFileSync(process.env.JP_LOG, 'grant ' + a.cls + '\\n'); return { ...lease, units: a.box }; };`,
    `process.exitCode = await cli(process.argv.slice(2), { env: { ...process.env, RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, rules, acquire, leaseTmp: { on: false }, startHelper: () => null });`,
  ].join('\n'));
  return s;
}
const cleanup = (s) => rmSync(s.root, { recursive: true, force: true });
const rulesOf = (s) => {
  const user = existsSync(s.rulesFile) ? JSON.parse(readFileSync(s.rulesFile, 'utf8')) : {};
  return { classes: [{ id: 'push-gate', box: 8 }, { id: 'push-light', box: 2 }, { id: 'vitest-full', box: 4 }], claudeHome: s.home, ...user };
};
const gate = (s, command, { cwd = s.repo, mode = 'rewrite' } = {}) => gateDecision(command, { cwd, mode, env: s.env, rulesInline: rulesOf(s), shell: 'bash' });
const grants = (s) => (existsSync(s.log) ? readFileSync(s.log, 'utf8').split('\n').filter(Boolean) : []);
const W = (s) => slash(s.repo);
const M = (s) => msys(s.repo);

/** The gate's rewrite of `command`, run for real in bash from `cwd` with the stub launcher. */
async function runLine(s, command, { cwd = s.repo } = {}) {
  const d = await gate(s, command, { cwd });
  assert.equal(d.action, 'rewrite', d.text);
  const own = slash(fileURLToPath(new URL('../scripts/resource-queue.mjs', import.meta.url)));
  const stub = slash(join(s.home, 'agent-companion', 'bin', 'resource-queue.mjs'));
  const r = spawnSync(bash, ['-c', d.command.split(own).join(stub)], { cwd, encoding: 'utf8', windowsHide: true, env: { ...cleanEnv(), ...s.env, JP_LOG: s.log, JP_RULES: JSON.stringify(rulesOf(s)), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
  return { d, r };
}
const light = (d, n = 1) => {
  assert.deepEqual(d.classes, ['push-light'], d.text);
  assert.equal(d.action, 'rewrite', d.text);
  assert.equal((d.command.match(/--check-push/g) ?? []).length, n, d.command);
};
const lightIf = (d, why) => { try { light(d); } catch (e) { process.stderr.write(`LIGHT-FAIL: ${why}\n`); throw e; } };
const heavy = (d, why = '') => {
  assert.ok(!(d.command ?? '').includes('--check-push'), `${why}: ${d.command}`);
  assert.ok(!d.classes.includes('push-light'), `${why}: ${d.text}`);
};

test('shape 1: cd with the Git Bash form of the folder', { skip: process.platform !== 'win32' }, async () => {
  const s = await setup();
  try {
    const d = await gate(s, `cd ${M(s)} && git push`);
    light(d);
    assert.ok(d.command.startsWith(`cd ${M(s)} && node `), d.command);
    assert.equal(lightPushDir(`git -C ${M(s)} push`, tmpdir(), 'bash', {}), join(s.repo));
    const long = await gate(s, `cd ${M(s)} && git add a && git commit -qm x && git push origin HEAD`);
    light(long);
    // a Git Bash path that is not a drive letter is not mapped: it stays heavy
    heavy(await gate(s, 'cd /tmp && git push'), 'cd /tmp');
  } finally { cleanup(s); }
});

test('shape 2: a plain assignment before the cd keeps working and the push is light', async () => {
  const s = await setup();
  try {
    const line = `S=C:/tmp; cd ${W(s)} && git add a && git commit -qm x && git push`;
    const d = await gate(s, line);
    light(d);
    assert.ok(d.command.startsWith(`S=C:/tmp; cd ${W(s)} && git add a && git commit -qm x && node `), d.command);
    // run for real: the variable is still set after the push, the folder is the new one
    writeFileSync(join(s.repo, 'a'), 'a\n');
    const { r } = await runLine(s, `S=kept; cd ${W(s)} && git add a && git commit -qm x && git push -q origin main && echo "after $S $(basename "$PWD")"`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /after kept app/);
    assert.deepEqual(grants(s), ['grant push-light']);
    // two assignments, one with quotes
    light(await gate(s, `A=1; B='x y'; cd ${W(s)} && git push`));
  } finally { cleanup(s); }
});

test('shape 2 stays heavy for assignments that change what git or the hook check sees', async () => {
  const s = await setup();
  try {
    for (const a of ['GIT_DIR=x', 'GIT_WORK_TREE=x', 'PATH=/bin', 'HOME=/x', 'CDPATH=/x', 'GIT_CONFIG_COUNT=0', 'USERPROFILE=x', 'GIT_DIR=$(pwd)', 'PATH=$X']) {
      heavy(await gate(s, `${a}; cd ${W(s)} && git push`), a);
    }
    heavy(await gate(s, `S=1; set -a; cd ${W(s)} && git push`), 'set -a');
    heavy(await gate(s, `S=1; cd $S && git push`), 'cd with a variable');
    heavy(await gate(s, `S=1; cd "$(pwd)" && git push`), 'cd with a substitution');
    // a variable the environment already exports: the assignment changes what git gets
    const d = await gateDecision(`HOMEISH=1; cd ${W(s)} && git push`, { cwd: s.repo, mode: 'rewrite', env: { ...s.env, HOMEISH: '0' }, rulesInline: rulesOf(s), shell: 'bash' });
    heavy(d, 'exported name');
  } finally { cleanup(s); }
});

test('shape 3: a heredoc feeding git commit, then the push on the next line', async () => {
  const s = await setup();
  try {
    const line = `cd ${W(s)} && git add a && git commit -F - <<'EOF'${NL}message with $(not run) and \`ticks\`${NL}EOF${NL}git push`;
    const d = await gate(s, line);
    light(d);
    assert.ok(d.command.includes(["<<'EOF'", 'message with $(not run) and `ticks`', 'EOF', 'node '].join(NL)), d.command);
    // unquoted delimiter, plain body
    light(await gate(s, `cd ${W(s)} && git commit -F - <<EOF${NL}plain message $HOME${NL}EOF${NL}git push`));
    // real run
    writeFileSync(join(s.repo, 'a'), 'a\n');
    const { r } = await runLine(s, `cd ${W(s)} && git add a && git commit -q -F - <<'EOF'${NL}hello from a heredoc${NL}EOF${NL}git push -q origin main${NL}git log -1 --format=%s`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /hello from a heredoc/);
    assert.deepEqual(grants(s), ['grant push-light']);
  } finally { cleanup(s); }
});

test('shape 3 stays heavy: a heredoc fed to a shell or interpreter, an unquoted delimiter with a substitution in the body', async () => {
  const s = await setup();
  try {
    heavy(await gate(s, `cd ${W(s)} && bash <<'EOF'${NL}echo hi${NL}EOF${NL}git push`), 'bash');
    heavy(await gate(s, `cd ${W(s)} && sh <<EOF${NL}echo hi${NL}EOF${NL}git push`), 'sh');
    heavy(await gate(s, `cd ${W(s)} && node - <<'EOF'${NL}console.log(1)${NL}EOF${NL}git push`), 'node');
    heavy(await gate(s, `cd ${W(s)} && cat <<'EOF' | bash${NL}x${NL}EOF${NL}git push`), 'cat into a shell');
    heavy(await gate(s, `cd ${W(s)} && git commit -F - <<EOF${NL}m $(echo hi)${NL}EOF${NL}git push`), 'unquoted, $(');
    heavy(await gate(s, `cd ${W(s)} && git commit -F - <<EOF${NL}m \`echo hi\`${NL}EOF${NL}git push`), 'unquoted, backtick');
    heavy(await gate(s, `cd ${W(s)} && git commit -F - <<EOF${NL}m $((1+1))${NL}EOF${NL}git push`), 'unquoted, $((');
    heavy(await gate(s, `cd ${W(s)} && git push <<'EOF'${NL}x${NL}EOF`), 'a heredoc into the push');
    heavy(await gate(s, `cd ${W(s)} && git commit -F - <<'EOF' && git push${NL}m${NL}EOF`), 'a step after the heredoc line (the body sits between)');
  } finally { cleanup(s); }
});

test('shape 4: two pushes in one command, each queued alone, the steps between them as written', async () => {
  const s = await setup();
  try {
    const line = `cd ${W(s)} && git push origin HEAD && git fetch origin && git push origin HEAD:other`;
    const d = await gate(s, line);
    light(d, 2);
    assert.match(d.command, /^cd .* && node .* -- 'git push origin HEAD' && git fetch origin && node .* -- 'git push origin HEAD:other'$/, d.command);
    const { r } = await runLine(s, `cd ${W(s)} && git push -q origin HEAD && git fetch -q origin && git push -q origin HEAD:other && echo both`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /both/);
    assert.deepEqual(grants(s), ['grant push-light', 'grant push-light']);
    // a second push that is not a plain push keeps the whole line heavy
    heavy(await gate(s, `cd ${W(s)} && git push origin HEAD && git push origin $B`), 'variable in the second');
    heavy(await gate(s, `cd ${W(s)} && git push origin HEAD && git -c core.hooksPath=/x push origin HEAD`), '-c in the second');
  } finally { cleanup(s); }
});

test('shape 5: a push with 2>&1 and a pipe, then more steps and a trailing semicolon, from another checkout of the repository', async () => {
  const s = await setup();
  try {
    const other = join(s.root, 'other');
    git(s.repo, 'worktree', 'add', '-q', '-b', 'side', other);
    const line = `cd ${W(s)}; git push origin HEAD:refs/heads/x 2>&1 | tail -4; ls tools/some-folder | head; `;
    light(await gate(s, line, { cwd: other }));
    light(await gate(s, line));
    light(await gate(s, `cd ${W(s)}; git push | tail; ls tools | head`, { cwd: other }));
    light(await gate(s, `cd ${W(s)}; git push | tail; ls tools | head;`));
    light(await gate(s, `cd ${W(s)}; git push origin HEAD:refs/heads/x 2>&1 | tail -4; ls tools/some-folder | head`, { cwd: other }));
  } finally { cleanup(s); }
});

test('stay heavy: push inside a substitution, a subshell, a loop, an if, git -c core.hooksPath, a cd with a variable or a substitution', async () => {
  const s = await setup();
  try {
    for (const line of [
      `cd ${W(s)} && echo $(git push)`,
      `cd ${W(s)} && (git push)`,
      `cd ${W(s)} && for i in 1; do git push; done`,
      `cd ${W(s)} && if true; then git push; fi`,
      `cd ${W(s)} && git -c core.hooksPath=/x push`,
      `cd $D && git push`,
      `cd "$(pwd)" && git push`,
      `cd \`pwd\` && git push`,
      `S=1; git add a && cd ${W(s)} && git push`,
    ]) heavy(await gate(s, line), line);
  } finally { cleanup(s); }
});

test('no approval entry for the repository: the same shapes behave as before', async () => {
  const s = await setup();
  try {
    const rules = rulesOf(s); delete rules.pushGate;
    for (const line of [`cd ${M(s)} && git push`, `S=1; cd ${W(s)} && git push`, `cd ${W(s)} && git push && git fetch && git push origin x`]) {
      const d = await gateDecision(line, { cwd: s.repo, mode: 'rewrite', env: s.env, rulesInline: rules, shell: 'bash' });
      assert.ok(!(d.command ?? '').includes('--check-push'), line);
      assert.ok(!d.classes.includes('push-light'), line);
    }
  } finally { cleanup(s); }
});

// ---- two more forms: push output to a log file outside the repository, a script or note written in the same command ----

const LOGS = (s) => slash(join(s.root, 'logs'));
const logPath = (s, n = 'push.log') => `${LOGS(s)}/${n}`;

test('form A: push output to a log file outside the repository is light (all redirect spellings, drive and Git Bash forms)', async () => {
  const s = await setup();
  try {
    mkdirSync(join(s.root, 'logs'));
    const L = logPath(s);
    for (const r of [`> ${L} 2>&1`, `>> ${L} 2>&1`, `&> ${L}`, `2>&1 > ${L}`, `> ${L}`, `> ${L} 2> ${LOGS(s)}/err.log`]) lightIf(await gate(s, `cd ${W(s)} && git push origin main ${r}`), r);
    light(await gate(s, `cd ${W(s)} && git push origin main > ${L} 2>&1 | tail -3`));
    light(await gate(s, `cd ${W(s)}; git push origin main > ${L} 2>&1; echo done`));
    light(await gate(s, `git -C ${W(s)} push origin main > ${L} 2>&1`, { cwd: s.root }));
    if (process.platform === 'win32') light(await gate(s, `cd ${W(s)} && git push origin main > ${msys(L)} 2>&1`));
    // lightPushDir (also the queue's own check) agrees
    assert.equal(lightPushDir(`git -C ${W(s)} push > ${L} 2>&1`, s.root, 'bash', {}), join(s.repo));
    // real run: the log gets the push output, the push is queued light
    writeFileSync(join(s.repo, 'a'), 'a\n');
    const { r } = await runLine(s, `cd ${W(s)} && git add a && git commit -qm x && git push origin main > ${L} 2>&1 && echo pushed`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /pushed/);
    assert.match(readFileSync(join(s.root, 'logs', 'push.log'), 'utf8'), /lint and unit checks/);
    assert.deepEqual(grants(s), ['grant push-light']);
  } finally { cleanup(s); }
});

test('form A stays heavy: a log inside the repository or its git dirs, a git config or ignore file, a variable, a substitution, a glob, a path that cannot be placed', async () => {
  const s = await setup();
  try {
    mkdirSync(join(s.root, 'logs'));
    const other = join(s.root, 'other');
    git(s.repo, 'worktree', 'add', '-q', '-b', 'side', other);
    const L = LOGS(s);
    const cases = [
      '> push.log', `> ${W(s)}/push.log`, `> ${W(s)}/tools/push.log`, `> ${W(s)}/.git/hooks/pre-push`, `> ${W(s)}/.git/push.log`, `> ${W(s)}/.githooks/pre-push`,
      `> ${L}/.gitconfig`, `> ${L}/.gitignore`, `> ${L}/config`, `> ${L}/ignore`, `> ${L}/.gitattributes`, `> ${L}/exclude`,
      '> $LOGS/push.log', `> ${L}/$(date).log`, `> ${L}/\`date\`.log`, `> ${L}/*.log`, `> ${L}/p?.log`, '> ~/push.log', `> ${L}/$N.log`,
      `> ${L}/x.log > ${W(s)}/y.log`, `> ${L}/x.log 2> push.err`,
    ];
    if (process.platform === 'win32') cases.push('> /tmp/push.log', '> /usr/push.log');
    for (const r of cases) heavy(await gate(s, `cd ${W(s)} && git push origin main ${r} 2>&1`), r);
    // from a linked worktree: the main checkout and the git dirs count as the repository too
    heavy(await gate(s, `cd ${slash(other)} && git push origin side > ${W(s)}/push.log 2>&1`), 'main checkout');
    heavy(await gate(s, `cd ${slash(other)} && git push origin side > ${slash(other)}/push.log 2>&1`), 'the worktree');
    heavy(await gate(s, `cd ${slash(other)} && git push origin side > ${W(s)}/.git/worktrees/other/x.log 2>&1`), 'its git dir');
    light(await gate(s, `cd ${slash(other)} && git push origin side > ${L}/w.log 2>&1`));
    assert.equal(lightPushDir(`git -C ${W(s)} push > push.log`, s.repo, 'bash', {}), null);
    assert.equal(lightPushDir(`git -C ${W(s)} push > push.log`, s.root, 'bash', {}), join(s.repo)); // the shell is in the logs' parent, not in the repository
    assert.equal(lightPushDir(`git -C ${W(s)} push > ${W(s)}/x.log`, s.root, 'bash', {}), null);
    // no repository around the folder: nothing is known, so heavy
    assert.equal(lightPushDir(`git -C ${slash(s.root)} push > ${L}/x.log`, s.root, 'bash', {}), null);
  } finally { cleanup(s); }
});

test('form B: a script or note written with cat and a quoted here-document, before or after the push, stays out of the queue', async () => {
  const s = await setup();
  try {
    const lines = [
      `cd ${W(s)} && cat > note.txt <<'EOF'${NL}text with $(not run) and \`ticks\`${NL}EOF${NL}git push origin main`,
      `cd ${W(s)} && cat >> note.txt <<'EOF'${NL}more${NL}EOF${NL}git push origin main`,
      `cd ${W(s)} && cat <<'EOF' > note.txt${NL}text${NL}EOF${NL}git push origin main`,
      `cd ${W(s)} && cat <<"EOF" >> note.txt${NL}text${NL}EOF${NL}git push origin main`,
      `cd ${W(s)} && git push origin main${NL}cat > note.txt <<'EOF'${NL}text${NL}EOF`,
      `cd ${W(s)} && git push origin main${NL}cat > "$HOME/run-$$.sh" <<'EOF'${NL}echo hi${NL}EOF`,
      `cd ${W(s)} && cat > $TMPDIR/run.sh <<'EOF'${NL}echo hi${NL}EOF${NL}git push origin main`,
      `cd ${W(s)} && cat > \${NOTE}.txt <<'EOF'${NL}x${NL}EOF${NL}git push origin main`,
    ];
    for (const l of lines) lightIf(await gate(s, l), l);
    const both = `cd ${W(s)} && cat > note.txt <<'EOF'${NL}hello note${NL}EOF${NL}git push -q origin main${NL}git log -1 --format=%s${NL}cat note.txt`;
    const { r } = await runLine(s, both);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /hello note/);
    assert.deepEqual(grants(s), ['grant push-light']);
    // the variable in FILE is read by the caller's shell: the step is not wrapped
    const v = await gate(s, `cd ${W(s)} && cat > "$HOME/run.sh" <<'EOF'${NL}echo hi${NL}EOF${NL}git push origin main`);
    assert.ok(v.command.includes(`cat > "$HOME/run.sh" <<'EOF'${NL}echo hi${NL}EOF${NL}node `), v.command);
  } finally { cleanup(s); }
});

test('form B stays heavy: here-documents fed to a shell, an interpreter or tee, an unquoted delimiter with a substitution, a step that does not end its line', async () => {
  const s = await setup();
  try {
    const lines = [
      `cd ${W(s)} && cat <<'EOF' | bash${NL}echo hi${NL}EOF${NL}git push`,
      `cd ${W(s)} && cat > >(bash) <<'EOF'${NL}echo hi${NL}EOF${NL}git push`,
      `cd ${W(s)} && cat > note.txt <<EOF${NL}x $(echo hi)${NL}EOF${NL}git push`,
      `cd ${W(s)} && cat > note.txt <<EOF${NL}x \`echo hi\`${NL}EOF${NL}git push`,
      `cd ${W(s)} && cat > note.txt <<EOF${NL}x${NL}EOF${NL}git push`,
      `cd ${W(s)} && tee note.txt <<'EOF'${NL}x${NL}EOF${NL}git push`,
      `cd ${W(s)} && cat > note.txt <<'EOF' && git push${NL}x${NL}EOF`,
      `cd ${W(s)} && cat > $(echo n).txt <<'EOF'${NL}x${NL}EOF${NL}git push`,
      `cd ${W(s)} && cat > \`echo n\`.txt <<'EOF'${NL}x${NL}EOF${NL}git push`,
      `cd ${W(s)} && cat > n*.txt <<'EOF'${NL}x${NL}EOF${NL}git push`,
      `cd ${W(s)} && cat note.txt <<'EOF'${NL}x${NL}EOF${NL}git push`,
      `cd ${W(s)} && cat > note.txt other <<'EOF'${NL}x${NL}EOF${NL}git push`,
      `cd ${W(s)} && X=1 cat > note.txt <<'EOF'${NL}x${NL}EOF${NL}git push`,
      `cd ${W(s)} && cat > note.txt <<'EOF' | bash${NL}x${NL}EOF${NL}git push`,
      `cd ${W(s)} && cat > note.txt <<'EOF' > other.txt${NL}x${NL}EOF${NL}git push`,
    ];
    for (const l of lines) heavy(await gate(s, l), l);
  } finally { cleanup(s); }
});

test('forms A and B: no approval entry, or hook files that differ from the approval, stay as before', async () => {
  const s = await setup();
  try {
    mkdirSync(join(s.root, 'logs'));
    const A = `cd ${W(s)} && git push origin main > ${logPath(s)} 2>&1`;
    const B = `cd ${W(s)} && cat > note.txt <<'EOF'${NL}x${NL}EOF${NL}git push`;
    const rules = rulesOf(s); delete rules.pushGate;
    for (const line of [A, B]) {
      const d = await gateDecision(line, { cwd: s.repo, mode: 'rewrite', env: s.env, rulesInline: rules, shell: 'bash' });
      assert.ok(!(d.command ?? '').includes('--check-push'), line);
    }
    writeFileSync(join(s.repo, 'scripts', 'check.mjs'), `${CHECK}// changed\n`);
    for (const line of [A, B]) heavy(await gate(s, line), line);
  } finally { cleanup(s); }
});
