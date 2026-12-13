// The gate and bash must agree on where every here-document ends, and a heredoc may only count as plain text when its
// step is a git command that cannot run its input. Anything else keeps the whole line heavy (never light).
// Part 1 checks scanCommand against real bash (echo in place of a heavy command); part 2 checks the push class on a real repo.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { cli, bashFor } from '../scripts/resource-queue.mjs';
import { gateDecision, scanCommand } from '../hooks/lib/resource-gate.mjs';
import { queueFreeEnv } from './helpers.mjs';

const NL = '\n';
const slash = (p) => p.replace(/\\/g, '/');
const cleanEnv = () => { const e = queueFreeEnv(); delete e.AC_TEST_WORKERS; delete e.CI_LOCAL_LOCK; return e; };
const bash = bashFor(cleanEnv());

// [how the delimiter is written, the line that ends the body, leading text of that line]
const FORMS = [
  ['EOF', 'EOF'],
  ['END-OF-MSG', 'END-OF-MSG'],
  ['EOF.', 'EOF.'],
  ['A.B:C=D@E,F/G', 'A.B:C=D@E,F/G'],
  ["'END.X'", 'END.X'],
  ['"A-B"', 'A-B'],
  ["'a b'", 'a b'],
  ['E"O"F', 'EOF'],
  ["E'O'F", 'EOF'],
  ['\\EOF', 'EOF'],
  ['E\\OF', 'EOF'],
  ['A\\ B', 'A B'],
  ['"a\\$b"', 'a$b'],
  ['$X', '$X'],
  ['"A;B"', 'A;B'],
  ["'-EOF'", '-EOF'],
  ['\\-EOF', '-EOF'],
];

test('scanCommand ends each heredoc where bash does, for every way a delimiter is written', () => {
  for (const [form, term] of FORMS) {
    const cmd = `cat <<${form}${NL}body${NL}${term}${NL}echo AFTER`;
    const r = spawnSync(bash, ['-c', cmd], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.stdout, `body${NL}AFTER${NL}`, `bash on ${form}: ${r.stderr}`);
    const sc = scanCommand(cmd);
    assert.equal(sc.heredocs.length, 1, form);
    assert.equal(sc.heredocs[0].word, term, form);
    assert.equal(sc.heredocs[0].to, cmd.indexOf('echo AFTER'), form);
    assert.deepEqual(sc.segments.map((x) => x.text.trim()), ['cat <<' + form, 'echo AFTER'], form);
    // the word right at the end of a step: `;` and `&&` end the word, they are not part of it
    const cmd2 = `cat <<${form}; echo SAME${NL}body${NL}${term}${NL}echo AFTER`;
    const r2 = spawnSync(bash, ['-c', cmd2], { encoding: 'utf8', windowsHide: true });
    assert.equal(r2.stdout, `body${NL}SAME${NL}AFTER${NL}`, `bash ;: ${form}`);
    const sc2 = scanCommand(cmd2);
    assert.equal(sc2.heredocs[0].to, cmd2.indexOf('echo AFTER'), `; ${form}`);
  }
});

test('scanCommand: <<- drops leading tabs only; several heredocs on one line end in order', () => {
  const tab = `cat <<-EOF${NL}\tbody${NL}\t\tEOF${NL}echo AFTER`;
  assert.equal(scanCommand(tab).heredocs[0].to, tab.indexOf('echo AFTER'));
  assert.equal(spawnSync(bash, ['-c', tab], { encoding: 'utf8', windowsHide: true }).stdout, `body${NL}AFTER${NL}`);
  // spaces are not tabs: the indented line is still body, the real EOF line ends it
  const sp = `cat <<-EOF${NL}  EOF${NL}echo INBODY${NL}EOF${NL}echo AFTER`;
  const b = spawnSync(bash, ['-c', sp], { encoding: 'utf8', windowsHide: true });
  assert.equal(b.stdout, `  EOF${NL}echo INBODY${NL}AFTER${NL}`);
  assert.equal(scanCommand(sp).heredocs[0].to, sp.indexOf('echo AFTER'));
  // two on one line: the first body comes first
  const two = `cat <<A <<B${NL}x${NL}A${NL}y${NL}B${NL}echo AFTER`;
  assert.equal(spawnSync(bash, ['-c', two], { encoding: 'utf8', windowsHide: true }).stdout, `y${NL}AFTER${NL}`);
  const sc = scanCommand(two);
  assert.equal(sc.heredocs.length, 2);
  assert.equal(sc.heredocs[1].to, two.indexOf('echo AFTER'));
  assert.equal(sc.heredocs[0].to, sc.heredocs[1].from);
});

test('scanCommand: a delimiter it cannot read for certain is flagged, never guessed', () => {
  for (const cmd of [`cat <<$'E'${NL}x${NL}E${NL}echo AFTER`, `cat <<"E${NL}x${NL}E`, `cat <<\\${NL}x`, `cat <<${NL}x`]) {
    const sc = scanCommand(cmd);
    assert.ok(sc.heredocs.every((h) => h.word === null), cmd);
  }
  // CR before the terminator: a match here, not in bash, so the heredoc is marked unsure
  assert.equal(scanCommand(`cat <<EOF${NL}x${NL}EOF\r${NL}echo AFTER`).heredocs[0].unsure, true);
  // a continuation line in an unquoted body can build a terminator in bash
  assert.equal(scanCommand(`cat <<EOF${NL}EO\\${NL}F${NL}EOF${NL}echo AFTER`).heredocs[0].unsure, true);
});

// ---------------------------------------------------------------- the push class

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'push-delims-'));
  const repo = join(root, 'app');
  const remote = join(root, 'remote.git');
  mkdirSync(join(repo, '.githooks'), { recursive: true });
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  const run = (cwd, args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  run(root, ['init', '-q', '--bare', remote]);
  run(root, ['init', '-q', repo]);
  run(repo, ['checkout', '-q', '-b', 'main']);
  writeFileSync(join(repo, '.githooks', 'pre-push'), '#!/bin/sh\nnpm run check\n');
  writeFileSync(join(repo, 'scripts', 'check.mjs'), 'console.log("lint and unit checks");\n');
  writeFileSync(join(repo, 'package.json'), '{"name":"x","private":true,"scripts":{"check":"node scripts/check.mjs","e2e":"node scripts/check.mjs"}}\n');
  run(repo, ['add', '-A']);
  run(repo, ['commit', '-q', '-m', 'init']);
  run(repo, ['config', 'core.hooksPath', '.githooks']);
  run(repo, ['remote', 'add', 'origin', remote]);
  const home = join(root, 'home');
  mkdirSync(join(home, 'agent-companion', 'bin'), { recursive: true });
  const rulesFile = join(home, 'resource-rules.json');
  const s = { root, repo, home, rulesFile, env: { AC_RESOURCE_RULES: rulesFile, AGENT_COMPANION_HOME_OVERRIDE: home } };
  const err = [];
  const code = await cli(['push-light', repo, '.githooks/pre-push', 'scripts/check.mjs'], { env: s.env, out: () => {}, err: (l) => err.push(l), cwd: root });
  assert.equal(code, 0, err.join('\n'));
  return s;
}
const rulesOf = (s) => {
  const user = existsSync(s.rulesFile) ? JSON.parse(readFileSync(s.rulesFile, 'utf8')) : {};
  return { classes: [{ id: 'push-gate', box: 8 }, { id: 'push-light', box: 2 }, { id: 'vitest-full', box: 4 }], claudeHome: s.home, ...user };
};
const gate = (s, command) => gateDecision(command, { cwd: s.repo, mode: 'rewrite', env: s.env, rulesInline: rulesOf(s), shell: 'bash' });
const W = (s) => slash(s.repo);
const isLight = (d) => d.classes.includes('push-light') && (d.command ?? '').includes('--check-push');
const noLight = (d, why) => assert.ok(!isLight(d), `${why}: ${d.text ?? ''} ${d.command ?? ''}`);

test('a delimiter with a hyphen or a dot ends where bash ends it: the line after it is a real step, so the line is not light', async () => {
  const s = await setup();
  try {
    for (const [form, term] of [['END-OF-MSG', 'END-OF-MSG'], ['EOF.', 'EOF.'], ["'END-OF-MSG'", 'END-OF-MSG'], ['"E.OF"', 'E.OF'], ['E\\-OF', 'E-OF']]) {
      noLight(await gate(s, `cd ${W(s)} && git push && git commit -F - <<${form}${NL}msg${NL}${term}${NL}npm run e2e`), form);
      // the same shape with a push after the message is read and light
      const ok = await gate(s, `cd ${W(s)} && git commit -F - <<${form}${NL}msg${NL}${term}${NL}git push`);
      assert.ok(isLight(ok), `${form}: ${ok.text ?? ''} ${ok.command ?? ''}`);
    }
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('a heredoc counts as plain text only for a git command that cannot run it', async () => {
  const s = await setup();
  try {
    for (const git of [
      `git -c alias.zz='!sh' zz`,
      `git -calias.zz='!sh' zz`,
      'git zz',
      'git --exec-path=/x commit -F -',
      'git rebase',
      'git stash',
      'git -c core.editor=sh commit -F -',
    ]) {
      noLight(await gate(s, `cd ${W(s)} && git push && ${git} <<'EOF'${NL}npm run e2e${NL}EOF`), git);
      noLight(await gate(s, `cd ${W(s)} && ${git} <<'EOF'${NL}npm run e2e${NL}EOF${NL}git push`), `${git} then push`);
    }
    for (const git of ['git commit -F -', 'git -C . commit -F -', 'git --no-pager tag -F - v1', 'git notes add -F -']) {
      const d = await gate(s, `cd ${W(s)} && ${git} <<'EOF'${NL}message${NL}EOF${NL}git push`);
      assert.ok(isLight(d), `${git}: ${d.text ?? ''} ${d.command ?? ''}`);
    }
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});
