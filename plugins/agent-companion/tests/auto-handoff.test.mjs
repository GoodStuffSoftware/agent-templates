// Auto handoff record (0.31.67): hooks/lib/auto-handoff.mjs, called from hooks/subagent-context.mjs at the first hand-off notice
// (written once) and refreshed at the first hard-stop deny (the worker's next-steps lines are kept). Fixture transcripts, invented names;
// the git state comes from a temp repo with a bare temp origin.

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, existsSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { makeFixture, runHook } from './helpers.mjs';
import { warnText } from '../hooks/lib/handoff-limit.mjs';
import { stateDir } from '../hooks/lib/context.mjs';
import { redact, briefOutputDir, autoHandoffPath, writeBanned, buildRecord, writeAutoHandoff, scanTranscript, filesSection, AUTO_HANDOFF_MAX_BYTES, NEXT_STEPS_HEADING } from '../hooks/lib/auto-handoff.mjs';

const SID = 'sess-auto';
const AGENT = 'worker-auto-test-1';
const ON = {
  CLAUDE_PLUGIN_OPTION_SUBAGENT_AUTO_HANDOFF: 'true', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_HARD_TOKENS: '150000',
  CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_REPEAT_TOKENS: '15000', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_TOKENS: '110000',
  CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_HIGH_TOKENS: '110000',
};
const OFF = { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_AUTO_HANDOFF: 'false' };

const usage = (ctx) => ({ input_tokens: 5, output_tokens: 20, cache_read_input_tokens: ctx - 1005, cache_creation_input_tokens: 1000 });
const line = (o) => `${JSON.stringify(o)}\n`;
const user = (t) => line({ type: 'user', message: { role: 'user', content: t } });
const asst = (id, ctx, content) => line({ type: 'assistant', requestId: id, message: { id: `m_${id}`, model: 'claude-sonnet-5-5', usage: usage(ctx), content } });
const say = (id, ctx, t) => asst(id, ctx, [{ type: 'text', text: t }]);
const use = (id, ctx, name, input) => asst(`r_${id}`, ctx, [{ type: 'tool_use', id, name, input }]);
const result = (id, content, isError = false) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }] } });

function layout(fx) {
  const proj = join(fx.dir, 'projects', 'proj-a');
  const sub = join(proj, SID, 'subagents');
  mkdirSync(sub, { recursive: true });
  const lead = join(proj, `${SID}.jsonl`);
  writeFileSync(lead, '');
  return { lead, agentFile: join(sub, `agent-${AGENT}.jsonl`) };
}
const pre = (lead, cwd) => ({
  hook_event_name: 'PreToolUse', session_id: SID, transcript_path: lead, cwd, permission_mode: 'default',
  agent_id: AGENT, agent_type: 'ac-sonnet-high', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_1',
});
const run = (lead, cwd, env = ON) => runHook('hooks/subagent-context.mjs', pre(lead, cwd), { env });
const ctxText = (r) => String(r.json?.hookSpecificOutput?.additionalContext || '');
const reason = (r) => r.json?.hookSpecificOutput?.permissionDecisionReason || '';
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

// A bare origin with main, a clone on a feature branch with one commit ahead and one uncommitted file.
function makeRepo(fx) {
  const origin = join(fx.dir, 'origin.git');
  const work = join(fx.dir, 'work');
  mkdirSync(origin, { recursive: true });
  git(origin, 'init', '--bare', '-b', 'main');
  mkdirSync(work, { recursive: true });
  git(work, 'init', '-b', 'main');
  git(work, 'remote', 'add', 'origin', origin);
  writeFileSync(join(work, 'a.txt'), 'one\n');
  git(work, 'add', '.'); git(work, 'commit', '-m', 'base commit');
  git(work, 'push', '-u', 'origin', 'main');
  git(work, 'switch', '-c', 'feat/auto');
  writeFileSync(join(work, 'b.txt'), 'two\n');
  git(work, 'add', '.'); git(work, 'commit', '-m', 'feature commit alpha');
  writeFileSync(join(work, 'dirty.txt'), 'wip\n');
  return work;
}

const BRIEF = (dir) => `GOAL: build the widget.\nWrite your handoff to ${dir}/widget-handoff.md and your detail to ${dir}/widget-detail.md. Exact brief marker: ZETA-42.`;

function writeTranscript(agentFile, dir, extra = '') {
  writeFileSync(agentFile,
    user(BRIEF(dir))
    + say('a1', 40000, 'I will start with the parser.')
    + use('t_edit', 41000, 'Edit', { file_path: 'C:/proj/src/parser.mjs', old_string: 'a', new_string: 'b' }) + result('t_edit', 'ok')
    + use('t_bad', 41500, 'Edit', { file_path: 'C:/proj/src/never.mjs', old_string: 'a', new_string: 'b' }) + result('t_bad', 'String not found', true)
    + use('t_w', 42000, 'Write', { file_path: 'C:/proj/src/new.mjs', content: 'x' }) + result('t_w', 'ok')
    + use('t_test', 60000, 'Bash', { command: 'node --test tests/parser.test.mjs' })
    + result('t_test', 'Exit code 1\n# tests 3\n# pass 2\n# fail 1\nnot ok 3 - parses empty input', true)
    + say('a2', 80000, 'The empty-input case fails; fixing next.')
    + extra
    + say('a3', 118000, 'Parser fix drafted, tests still red on one case.'));
}

test('the record is written at the first hand-off notice, once, with every section', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    const dir = join(fx.dir, 'tasks', 'x').replace(/\\/g, '/');
    const cwd = makeRepo(fx);
    writeTranscript(agentFile, dir);
    const r = run(lead, cwd);
    const rec = join(dir, 'widget-' + AGENT.slice(0, 8) + '-auto-handoff.md');
    assert.equal(existsSync(rec), true, 'the record is at the brief\'s directory');
    const t = ctxText(r);
    assert.ok(t.includes(rec.replace(/\\/g, '/')) || t.includes(rec), 'the notice names the record');
    assert.match(t, /the record is at /);
    const body = readFileSync(rec, 'utf8');
    assert.ok(body.includes(BRIEF(dir)), 'brief verbatim');
    assert.match(body, /- branch: feat\/auto/);
    assert.match(body, /- HEAD: [0-9a-f]{40}/);
    assert.match(body, /commits ahead of origin\/main: 1/);
    assert.match(body, /feature commit alpha/);
    assert.match(body, /b\.txt/);
    assert.match(body, /uncommitted files: 1/);
    assert.match(body, /\?\? dirty\.txt/);
    assert.match(body, /upstream: none \(NOT pushed\)/);
    assert.match(body, /Files read and changed \(2\)/);
    assert.match(body, /- C:\/proj\/src\/parser\.mjs/);
    assert.match(body, /- C:\/proj\/src\/new\.mjs/);
    assert.doesNotMatch(body, /never\.mjs/, 'a failed edit is not listed');
    assert.match(body, /`node --test tests\/parser\.test\.mjs`: fail \(exit 1\)/);
    assert.match(body, /not ok 3 - parses empty input/);
    assert.match(body, /The empty-input case fails; fixing next\./);
    assert.match(body, /Parser fix drafted, tests still red/);
    assert.ok(body.trimEnd().endsWith(NEXT_STEPS_HEADING), 'empty next-steps heading last');
    // Once: a worker edit survives, a later call at the same size neither rewrites nor re-announces.
    writeFileSync(rec, `${body.trimEnd()}\n- first step I added\n`);
    const before = readFileSync(rec, 'utf8');
    const again = run(lead, cwd);
    assert.equal(readFileSync(rec, 'utf8'), before, 'not rewritten');
    assert.equal(again.stdout.trim(), '', 'no repeat below +15K');
  } finally { fx.cleanup(); }
});

test('the hard-stop refresh keeps the worker\'s next-steps lines and the deny names the record', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    const dir = join(fx.dir, 'tasks', 'x').replace(/\\/g, '/');
    writeTranscript(agentFile, dir);
    run(lead, fx.dir);
    const rec = join(dir, 'widget-' + AGENT.slice(0, 8) + '-auto-handoff.md');
    writeFileSync(rec, `${readFileSync(rec, 'utf8').trimEnd()}\n- NEXT: fix the empty-input case in parser.mjs line 40\n`);
    writeFileSync(agentFile, readFileSync(agentFile, 'utf8') + say('a4', 155000, 'Still working.'));
    const r = run(lead, fx.dir);
    assert.equal(r.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.ok(reason(r).includes('auto-handoff.md'), 'the deny reason names the record');
    const body = readFileSync(rec, 'utf8');
    assert.match(body, /NEXT: fix the empty-input case in parser\.mjs line 40/);
    assert.match(body, /Context 155K/, 'the record itself is refreshed');
    assert.equal((body.match(/## Next steps \(worker adds\)/g) || []).length, 1);
  } finally { fx.cleanup(); }
});

test('the record stays within 12 KB with an oversized brief and many messages', () => {
  const fx = makeFixture();
  try {
    const { agentFile } = layout(fx);
    const dir = join(fx.dir, 'tasks', 'x').replace(/\\/g, '/');
    let s = user(`${BRIEF(dir)}\n${'filler line of the brief. '.repeat(3000)}`);
    for (let i = 0; i < 30; i++) s += say(`m${i}`, 50000 + i, `message ${i} ${'long words '.repeat(200)}`);
    writeFileSync(agentFile, s);
    const file = writeAutoHandoff({ agent_id: AGENT, agent_type: 'ac-sonnet-high', cwd: fx.dir }, { transcript: agentFile, sig: { ctx: 118000 }, threshold: 110000, hard: 150000, brief: BRIEF(dir) });
    assert.ok(file);
    const size = statSync(file).size;
    assert.ok(size <= AUTO_HANDOFF_MAX_BYTES, `size ${size}`);
    assert.ok(readFileSync(file, 'utf8').trimEnd().endsWith(NEXT_STEPS_HEADING));
    // a refresh with a big worker tail still fits
    writeFileSync(file, `${readFileSync(file, 'utf8')}${'worker line\n'.repeat(1000)}`);
    writeAutoHandoff({ agent_id: AGENT, agent_type: 'ac-sonnet-high', cwd: fx.dir }, { transcript: agentFile, sig: { ctx: 155000 }, threshold: 110000, hard: 150000, brief: BRIEF(dir), refresh: true });
    assert.ok(statSync(file).size <= AUTO_HANDOFF_MAX_BYTES);
  } finally { fx.cleanup(); }
});

test('fail-open: missing transcript, a cwd that is not a git repo, an unwritable directory', () => {
  const fx = makeFixture();
  try {
    const p = { agent_id: AGENT, agent_type: 'ac-sonnet-high', cwd: fx.dir };
    const dir = join(fx.dir, 'tasks', 'y').replace(/\\/g, '/');
    // missing transcript: the record is still written
    const f1 = writeAutoHandoff(p, { transcript: join(fx.dir, 'nope.jsonl'), sig: { ctx: 118000 }, threshold: 110000, hard: 150000, brief: BRIEF(dir) });
    assert.ok(f1 && existsSync(f1));
    assert.match(readFileSync(f1, 'utf8'), /ZETA-42/, 'the brief the caller holds is used when the transcript cannot be read');
    assert.match(buildRecord(p, { transcript: join(fx.dir, 'nope.jsonl'), sig: { ctx: 1 }, threshold: 1, hard: 2 }), /not available: the transcript could not be read/);
    // not a git repository
    const b = buildRecord(p, { transcript: join(fx.dir, 'nope.jsonl'), sig: { ctx: 1 }, threshold: 1, hard: 2 });
    assert.match(b, /not a git repository/);
    // a nonexistent cwd
    assert.match(buildRecord({ ...p, cwd: join(fx.dir, 'gone') }, { transcript: '', sig: null }), /cwd unavailable/);
    // an unwritable directory (a file where the directory should be): null, no throw
    const blocker = join(fx.dir, 'blocker');
    writeFileSync(blocker, 'x');
    const bad = writeAutoHandoff(p, { transcript: '', sig: { ctx: 1 }, threshold: 1, hard: 2, brief: `write ${blocker.replace(/\\/g, '/')}/sub/widget-handoff.md` });
    assert.equal(bad, null);
    // no agent id: null
    assert.equal(writeAutoHandoff({ agent_type: 'x' }, { transcript: '', sig: null, brief: '' }), null);
    // the real hook with a nonexistent cwd and a missing transcript exits cleanly
    const { lead, agentFile } = layout(fx);
    writeTranscript(agentFile, dir);
    const r = run(lead, join(fx.dir, 'gone'));
    assert.equal(r.status, 0);
    assert.match(ctxText(r), /Context at 118K/);
  } finally { fx.cleanup(); }
});

test('redaction: secret-looking values are not copied into the record', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    const dir = join(fx.dir, 'tasks', 'x').replace(/\\/g, '/');
    const secrets = [
      'sk-ant-api03-AbCdEfGhIjKlMnOpQrSt', 'ghp_0123456789abcdefghijABCDEFGHIJ0123', 'abc123hunter2', 'Bearer eyJhbGciOiJIUzI1NiJ9abcdefgh',
      'swordfish99', 'xoxb-1234567890-abcdefghij', 'eyJhbGciOiJIUzI1NiIsInR5cCI6.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fw', 'AKIAIOSFODNN7EXAMPLE',
    ];
    const brief = `${BRIEF(dir)}\nAPI_KEY=abc123hunter2 and the token ${secrets[0]} and ${secrets[1]}.\nAuthorization: ${secrets[3]}\nUse https://deploy:swordfish99@host.example/repo.git\n${secrets[5]} ${secrets[6]} ${secrets[7]}`;
    writeFileSync(agentFile,
      user(brief)
      + use('t1', 50000, 'Bash', { command: 'npm test -- --password=swordfish99 && curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9abcdefgh"' })
      + result('t1', 'Exit code 1\nlogin failed password: swordfish99', true)
      + say('a1', 118000, `Set GITHUB_TOKEN=${secrets[1]} then ran it. client_secret: swordfish99`));
    run(lead, fx.dir);
    const rec = join(dir, 'widget-' + AGENT.slice(0, 8) + '-auto-handoff.md');
    const body = readFileSync(rec, 'utf8');
    for (const s of ['sk-ant-api03', 'ghp_0123', 'abc123hunter2', 'eyJhbGciOiJIUzI1NiJ9abcdefgh', 'swordfish99', 'xoxb-1234', 'SflKxwRJSMeKKF2QT4fw', 'AKIAIOSFODNN7EXAMPLE']) {
      assert.ok(!body.includes(s), `leaked: ${s}`);
    }
    assert.match(body, /\[redacted/);
    // unit cases
    assert.equal(redact('API_KEY=abc123'), 'API_KEY=[redacted]');
    assert.equal(redact('token: plainvalue99'), 'token: [redacted]');
    assert.match(redact('mysql://root:pw123@db/x'), /mysql:\/\/\[redacted\]@db\/x/);
    const sha = Array.from({ length: 40 }, (_, i) => ((i * 7) % 16).toString(16)).join('');
    assert.equal(redact(`commit ${sha} ok`), `commit ${sha} ok`, 'a git sha stays');
    assert.equal(redact('plain prose about nothing'), 'plain prose about nothing');
  } finally { fx.cleanup(); }
});

test('path convention: the brief\'s directory, a tasks path, else the state directory; the stem from the brief or the agent type', () => {
  const p = { agent_id: 'zebra-quill-9', agent_type: 'agent-companion:ac-sonnet-high' };
  // /tmp paths are absolute and recognised as paths on both Linux and Windows (a drive-letter path is not absolute on Linux)
  const W = '/tmp/w';
  const R = '/tmp/repo';
  assert.equal(briefOutputDir('write ' + W + '/tasks/a/foo-detail.md'), W + '/tasks/a');
  const claudeTasks = ['', 'tmp', 'work', '.claude', 'tasks', 'b'].join('/');
  assert.equal(briefOutputDir(`files go in ${claudeTasks}/ please`), claudeTasks);
  assert.equal(briefOutputDir('write ' + W + '/tasks/a/foo-verdict.md'), W + '/tasks/a');
  // a bare `tasks` folder (a source tree) is never the output directory
  assert.equal(briefOutputDir('read ' + R + '/src/tasks/runner.mjs and fix it'), null);
  assert.equal(briefOutputDir('files go in ' + W + '/tasks/b/ please'), null);
  assert.equal(briefOutputDir('see ' + R + '/src/tasks/x.ts'), null);
  assert.equal(briefOutputDir('see ' + W + '/tasks/../../etc/x-handoff.md'), null, 'no ..');
  assert.equal(briefOutputDir('relative/path/x-handoff.md and nothing else'), null);
  assert.equal(briefOutputDir(''), null);
  const norm = (s) => s.replace(/\\/g, '/');
  assert.equal(norm(autoHandoffPath(p, 'write ' + W + '/tasks/a/foo-handoff.md')), W + '/tasks/a/foo-zebra-qu-auto-handoff.md');
  const fb = norm(autoHandoffPath(p, 'no paths here'));
  assert.ok(fb.startsWith(norm(join(stateDir(), 'auto-handoff'))) && fb.endsWith('/ac-sonnet-high-zebra-qu-auto-handoff.md'), fb);
  assert.equal(autoHandoffPath({ agent_type: 'x' }, ''), null, 'no agent id');
});

test('scanTranscript reads a transcript with a tool-less brief array and survives garbage lines', () => {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 't.jsonl');
    writeFileSync(f, 'not json {"tool_use"\n' + line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'array brief' }] } }) + say('a', 10, 'hello'));
    const s = scanTranscript(f);
    assert.equal(s.brief, 'array brief');
    assert.deepEqual(s.messages, ['hello']);
    assert.equal(scanTranscript(join(fx.dir, 'none.jsonl')).readable, false);
  } finally { fx.cleanup(); }
});

test('option subagent_auto_handoff off: the 0.31.66 wording and no record', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    const dir = join(fx.dir, 'tasks', 'x').replace(/\\/g, '/');
    writeTranscript(agentFile, dir);
    const r = run(lead, fx.dir, OFF);
    const t = ctxText(r);
    assert.match(t, /write <task>-handoff\.md \(done, remaining/);
    assert.doesNotMatch(t, /the record is at/);
    assert.equal(existsSync(dir), false, 'nothing written next to the brief');
    assert.equal(existsSync(join(stateDir(), 'auto-handoff')), false);
    assert.deepEqual(readdirSync(fx.dir).filter((n) => n === 'tasks'), []);
    assert.ok(dirname(dir));
  } finally { fx.cleanup(); }
});

test('redaction stays linear: 200 KB of adversarial unbroken runs finishes well under a second, in redact() and in the record', () => {
  const fx = makeFixture();
  try {
    for (const run1 of ['a-'.repeat(100000), 'ab.'.repeat(70000), 'A_B-'.repeat(50000)]) {
      const t0 = Date.now();
      redact(run1);
      assert.ok(Date.now() - t0 < 1000, `redact took ${Date.now() - t0} ms`);
    }
    // the same through a transcript: a huge brief and a huge last message
    const f = join(fx.dir, 'big.jsonl');
    const blob = 'a-'.repeat(100000);
    writeFileSync(f, user(`GOAL: x\n${blob}`) + say('a1', 1000, blob));
    const t1 = Date.now();
    const rec = buildRecord({ agent_id: AGENT, agent_type: 'ac-sonnet-high', cwd: fx.dir }, { transcript: f, sig: { ctx: 1 }, threshold: 1, hard: 2 });
    assert.ok(Date.now() - t1 < 1000, `buildRecord took ${Date.now() - t1} ms`);
    assert.match(rec, /GOAL: x/);
    assert.ok(Buffer.byteLength(rec) <= AUTO_HANDOFF_MAX_BYTES);
  } finally { fx.cleanup(); }
});

test('redaction covers Stripe, Slack app, GitLab, DigitalOcean tokens, _KEY names, --key, -u user:pass and X-Auth headers', () => {
  const cases = [
    ['sk_live_abcdefghij0123456789', 'abcdefghij0123456789'],
    ['sk_test_abcdefghij0123456789', 'abcdefghij0123456789'],
    ['rk_live_abcdefghij0123456789', 'abcdefghij0123456789'],
    [['xapp', '1', 'Qwxzy' + 'KLMNPT', '4567', 'qrstuv'].join('-'), 'Qwxzy' + 'KLMNPT'],
    ['glpat-abcdefghij0123456789', 'abcdefghij0123456789'],
    ['dop_v1_' + 'q7w8e9r0' + 't1y2u3i4' + 'o5p6a1', 'q7w8e9r0' + 't1y2u3i4' + 'o5p6a1'],
    ['STRIPE_KEY=whsec9981zz', 'whsec9981zz'],
    ['deploy --key abc123zz now', 'abc123zz'],
    ['curl -u admin:hunter2 https://x.example/api', 'hunter2'],
    ['X-Auth: opensesame77', 'opensesame77'],
    ['GITHUB_PAT=ghx77pat', 'ghx77pat'],
  ];
  for (const [input, secret] of cases) {
    const out = redact(input);
    assert.ok(!out.includes(secret), `leaked ${secret} in: ${out}`);
    assert.match(out, /\[redacted/);
  }
  assert.equal(redact('keep the monkey and the key point'), 'keep the monkey and the key point');
});

test('a transcript too large to scan from the start: the brief comes from the caller, and the record says so honestly', () => {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 'huge.jsonl');
    const pad = Buffer.alloc(49 * 1024 * 1024, 'x');
    pad[pad.length - 1] = 10;
    writeFileSync(f, Buffer.concat([Buffer.from(user('GOAL: the real brief ZETA-77')), pad, Buffer.from(say('a1', 1000, 'late message here'))]));
    const p = { agent_id: AGENT, agent_type: 'ac-sonnet-high', cwd: fx.dir };
    const withBrief = buildRecord(p, { transcript: f, sig: { ctx: 1 }, threshold: 1, hard: 2, briefFallback: 'GOAL: the real brief ZETA-77' });
    assert.match(withBrief, /ZETA-77/);
    assert.match(withBrief, /late message here/);
    const without = buildRecord(p, { transcript: f, sig: { ctx: 1 }, threshold: 1, hard: 2 });
    assert.match(without, /too large to scan/);
    assert.doesNotMatch(without, /transcript could not be read/);
  } finally { fx.cleanup(); }
});

test('the record is not written into a source tree named tasks, and no .tmp file is left behind', () => {
  const fx = makeFixture();
  try {
    const src = join(fx.dir, 'repo', 'src', 'tasks').replace(/\\/g, '/');
    const p = { agent_id: AGENT, agent_type: 'ac-sonnet-high', cwd: fx.dir };
    const file = autoHandoffPath(p, `fix ${src}/runner.mjs`);
    assert.ok(!file.replace(/\\/g, '/').startsWith(src), file);
    assert.equal(existsSync(src), false, 'the source tree directory was not created');
    // a rename that fails (the target is a directory) leaves no .tmp file and returns null
    const out = join(fx.dir, 'out').replace(/\\/g, '/');
    const brief = `write ${out}/job-handoff.md`;
    const target = autoHandoffPath(p, brief);
    mkdirSync(target, { recursive: true });
    assert.equal(writeAutoHandoff(p, { transcript: '', sig: { ctx: 1 }, threshold: 1, hard: 2, brief }), null);
    assert.deepEqual(readdirSync(out).filter((n) => n.endsWith('.tmp')), []);
  } finally { fx.cleanup(); }
});

// --- 0.36.24 trial: files viewed and changed (option subagent_handoff_trial) ---------------------------------------

const P0 = { agent_id: AGENT, agent_type: 'ac-sonnet-high', cwd: '.' };
// A transcript from [name, input, resultText?, isError?] steps; every call gets its result.
function stepsTranscript(steps) {
  let s = user('GOAL: trial fixture');
  steps.forEach(([name, input, res = 'ok', err = false], i) => { s += use(`s${i}`, 1000 + i, name, input) + result(`s${i}`, res, err); });
  return s;
}
function scanSteps(steps, trial = true) {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 'trial.jsonl');
    writeFileSync(f, stepsTranscript(steps));
    return scanTranscript(f, Infinity, { trial });
  } finally { fx.cleanup(); }
}
const lines = (steps) => filesSection(scanSteps(steps).files).text.split('\n');
const sh = (command) => ['Bash', { command }];
const ps = (command) => ['PowerShell', { command }];
const numbered = (a, b) => `The file has been updated. Here's the result of running \`cat -n\` on a snippet:\n${Array.from({ length: b - a + 1 }, (_, i) => `${String(a + i).padStart(6)}\ttext ${a + i}`).join('\n')}\n`;

test('trial: Read ranges merge, a whole read wins, a range with only an offset runs to the end', () => {
  assert.deepEqual(lines([
    ['Read', { file_path: '/wk/a.mjs', offset: 10, limit: 20 }], ['Read', { file_path: '/wk/a.mjs', offset: 25, limit: 10 }], ['Read', { file_path: '/wk/a.mjs', offset: 100, limit: 5 }],
    ['Read', { file_path: '/wk/b.mjs' }], ['Read', { file_path: '/wk/b.mjs', offset: 3, limit: 3 }],
    ['Read', { file_path: '/wk/c.mjs', offset: 200 }], ['Read', { file_path: '/wk/d.mjs', limit: 30 }],
    ['Read', { file_path: '/wk/gone.mjs' }, 'no such file', true],
  ]), ['- /wk/b.mjs | viewed whole', '- /wk/c.mjs | viewed 200-end', '- /wk/a.mjs | viewed 10-34, 100-104', '- /wk/d.mjs | viewed 1-30']);
});

test('trial: Grep with a file path counts as viewed; a directory or no path adds nothing', () => {
  assert.deepEqual(lines([['Grep', { pattern: 'x', path: '/wk/src/a.mjs' }], ['Grep', { pattern: 'x', path: '/wk/src' }], ['Grep', { pattern: 'x' }]]), ['- /wk/src/a.mjs | viewed grep']);
});

test('trial: shell reads in Bash and PowerShell', () => {
  const got = lines([
    sh('cat /wk/a.txt'), sh('head -n 20 /wk/b.txt'), sh('head -5 /wk/b.txt'), sh('tail -n 7 /wk/c.txt'), sh('tail -n +40 /wk/d.txt'),
    sh("sed -n '10,20p' /wk/e.txt"), sh("sed -n -e '3p' -e '8,9p' /wk/e.txt"), sh("sed -n '30,$p' /wk/f.txt"),
    ps('Get-Content C:\\wk\\g.txt'), ps('Get-Content -Path C:\\wk\\h.txt -TotalCount 25'), ps('Get-Content -LiteralPath C:\\wk\\i.txt -Tail 9'), ps('gc C:\\wk\\j.txt -Encoding utf8'),
  ]);
  const has = (s) => assert.ok(got.includes(s), `${s} in ${JSON.stringify(got)}`);
  has('- /wk/a.txt | viewed whole'); has('- /wk/b.txt | viewed 1-20'); has('- /wk/c.txt | viewed last 7'); has('- /wk/d.txt | viewed 40-end');
  has('- /wk/e.txt | viewed 3, 8-20'); has('- /wk/f.txt | viewed 30-end');
  has('- C:/wk/g.txt | viewed whole'); has('- C:/wk/h.txt | viewed 1-25'); has('- C:/wk/i.txt | viewed last 9'); has('- C:/wk/j.txt | viewed whole');
});

test('trial: cat into a pipe is a partial read, not a whole one', () => {
  assert.deepEqual(lines([sh('cat /wk/p.txt | head -3')]), ['- /wk/p.txt | viewed partial']);
});

test('trial: shell edits in every form', () => {
  const got = lines([
    sh("sed -i 's/a/b/' /wk/s1.txt /wk/s2.txt"), sh("sed -i.bak -e 's/a/b/' /wk/s3.txt"), sh('echo x > /wk/r1.txt'), sh('echo x >> /wk/r2.txt && echo y 2>&1 >/dev/null'),
    sh('echo x | tee /wk/t1.txt'), sh('echo x | tee -a /wk/t2.txt'),
    sh('git apply <<\'EOF\'\ndiff --git a/lib/k.mjs b/lib/k.mjs\n--- a/lib/k.mjs\n+++ b/lib/k.mjs\n@@ -1 +1 @@\n-a\n+b\nEOF'),
    ps("Set-Content -Path C:\\wk\\c1.md -Value 'x'"), ps("Add-Content C:\\wk\\c2.md 'x'"), ps("'x' | Out-File -FilePath C:\\wk\\c3.md -Encoding utf8"), ps("sc -LiteralPath C:\\wk\\c4.md 'x'"),
    sh('cat > /wk/h1.txt <<eof\nbody > not-a-file\neof'),
  ]);
  for (const f of ['/wk/s1.txt', '/wk/s2.txt', '/wk/s3.txt', '/wk/r1.txt', '/wk/r2.txt', '/wk/t1.txt', '/wk/t2.txt', 'lib/k.mjs', 'C:/wk/c1.md', 'C:/wk/c2.md', 'C:/wk/c3.md', 'C:/wk/c4.md', '/wk/h1.txt']) {
    assert.ok(got.includes(`- ${f} | changed 1 edit`), `${f} in ${JSON.stringify(got)}`);
  }
  assert.equal(got.length, 13, 'nothing else: no /dev/null, no stderr redirect, no heredoc body');
});

test('trial: Edit and MultiEdit take the line range from the result; Write and a result without numbers give the count', () => {
  const got = lines([
    ['Edit', { file_path: '/wk/e.mjs', old_string: 'a', new_string: 'b' }, numbered(40, 52)], ['MultiEdit', { file_path: '/wk/e.mjs', edits: [] }, numbered(100, 110)],
    ['Edit', { file_path: '/wk/e.mjs', old_string: 'a', new_string: 'b' }, numbered(45, 60)],
    ['Write', { file_path: '/wk/new.mjs', content: 'x' }, 'File created successfully at: /wk/new.mjs'],
    ['Edit', { file_path: '/wk/z.mjs', old_string: 'a', new_string: 'b' }, 'updated'], ['Edit', { file_path: '/wk/z.mjs', old_string: 'c', new_string: 'd' }, 'updated'],
    ['Edit', { file_path: '/wk/never.mjs', old_string: 'a', new_string: 'b' }, 'String not found', true],
  ]);
  assert.deepEqual(got, ['- /wk/e.mjs | changed 40-60, 100-110', '- /wk/new.mjs | changed 1 edit', '- /wk/z.mjs | changed 2 edits']);
});

test('trial: one line per file with viewed and changed together, changed files first, then by size viewed', () => {
  assert.deepEqual(lines([
    ['Read', { file_path: '/wk/big.mjs' }], ['Read', { file_path: '/wk/small.mjs', offset: 1, limit: 10 }], ['Read', { file_path: '/wk/mid.mjs', offset: 1, limit: 300 }],
    ['Read', { file_path: '/wk/work.mjs', offset: 1, limit: 50 }], ['Edit', { file_path: '/wk/work.mjs', old_string: 'a', new_string: 'b' }, numbered(20, 30)],
  ]), ['- /wk/work.mjs | viewed 1-50 | changed 20-30', '- /wk/big.mjs | viewed whole', '- /wk/mid.mjs | viewed 1-300', '- /wk/small.mjs | viewed 1-10']);
});

test('trial: Windows paths with backslashes and drive letters are one file however they are spelled', () => {
  assert.deepEqual(lines([
    ['Read', { file_path: 'C:\\proj\\src\\a.mjs', offset: 1, limit: 10 }], ['Read', { file_path: 'c:/proj/src/a.mjs', offset: 11, limit: 10 }],
    ['Edit', { file_path: 'C:/proj/src/a.mjs', old_string: 'a', new_string: 'b' }, 'updated'], ps('Get-Content C:\\proj\\src\\b.mjs'),
  ]), ['- C:/proj/src/a.mjs | viewed 1-20 | changed 1 edit', '- C:/proj/src/b.mjs | viewed whole']);
});

test('trial: a command that cannot be read adds nothing and does not throw; broken lines do not stop the scan', () => {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 'broken.jsonl');
    writeFileSync(f, user('GOAL: x') + '{not json "tool_use"\n' + stepsTranscript([sh("echo 'unbalanced > /wk/x.txt"), sh('$(cat /wk/y.txt)'), sh('sed -n'), sh('>'), sh('cat'), ps('Get-Content'), sh('head -n'), sh('git apply'), ['Bash', { command: 42 }], ['Read', {}], ['Read', { file_path: 7 }], ['Grep', null], sh('cat /wk/ok.txt')]).replace(/^.*\n/, '') + '{"type":"user"\n');
    const r = scanTranscript(f, Infinity, { trial: true });
    assert.deepEqual(filesSection(r.files).text.split('\n').filter((l) => l.startsWith('- /wk/ok')), ['- /wk/ok.txt | viewed whole']);
    assert.doesNotThrow(() => scanTranscript(f, Infinity, { trial: true }));
  } finally { fx.cleanup(); }
});

test('trial: the section keeps to about 2 KB and counts the rest in one line', () => {
  const steps = [];
  for (let i = 0; i < 120; i++) steps.push(['Edit', { file_path: `/wk/dir/file-number-${i}.mjs`, old_string: 'a', new_string: 'b' }, numbered(10 + i, 20 + i)]);
  const sec = filesSection(scanSteps(steps).files);
  assert.equal(sec.count, 120);
  const bytes = Buffer.byteLength(sec.text);
  assert.ok(bytes <= 2048, `section ${bytes} bytes`);
  assert.ok(bytes > 1500, 'and it uses most of the budget');
  const last = sec.text.split('\n').at(-1);
  const m = /^- and (\d+) more files$/.exec(last);
  assert.ok(m, last);
  assert.equal(sec.text.split('\n').length - 1 + Number(m[1]), 120, 'shown plus counted is every file');
});

test('trial: a short list has no "more" line, and none at all reads (none)', () => {
  assert.doesNotMatch(filesSection(scanSteps([['Read', { file_path: '/wk/a.mjs' }]]).files).text, /more files/);
  assert.equal(filesSection(scanSteps([]).files).text, '(none)');
});

test('trial: the 12 KB cap holds with the files section and the worker\'s kept tail, and the tail stays whole', () => {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 'cap.jsonl');
    const steps = [];
    for (let i = 0; i < 80; i++) steps.push(['Read', { file_path: `/wk/long/path/file-${i}.mjs`, offset: 1, limit: 100 + i }]);
    let s = stepsTranscript(steps).replace('GOAL: trial fixture', `GOAL: ${'a long brief line. '.repeat(600)}`);
    for (let i = 0; i < 6; i++) s += say(`m${i}`, 5000 + i, `message ${i} ${'words '.repeat(300)}`);
    writeFileSync(f, s);
    const kept = `\n${'worker next step line\n'.repeat(60)}`;
    const text = buildRecord({ ...P0, cwd: fx.dir }, { transcript: f, sig: { ctx: 1 }, threshold: 1, hard: 2, kept, trial: true });
    assert.ok(Buffer.byteLength(text) <= AUTO_HANDOFF_MAX_BYTES, `size ${Buffer.byteLength(text)}`);
    assert.match(text, /## Files read and changed \(80\)/);
    assert.match(text, /- and \d+ more files/);
    const tail = text.slice(text.indexOf(NEXT_STEPS_HEADING));
    assert.ok(tail.startsWith(NEXT_STEPS_HEADING) && tail.includes('worker next step line'));
    assert.ok(Buffer.byteLength(tail) <= 3000);
  } finally { fx.cleanup(); }
});

test('trial off: the files section is the 0.36.23 list of edited paths, byte for byte, and the rest of the record is unchanged', () => {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 'off.jsonl');
    writeFileSync(f, stepsTranscript([
      ['Read', { file_path: '/wk/a.mjs' }], sh('cat /wk/b.txt'), sh('echo x > /wk/c.txt'), ['Edit', { file_path: '/wk/e1.mjs', old_string: 'a', new_string: 'b' }, numbered(1, 5)],
      ['Write', { file_path: '/wk/e2.mjs', content: 'x' }], ['Edit', { file_path: '/wk/e1.mjs', old_string: 'a', new_string: 'b' }, numbered(9, 12)],
    ]));
    const strip = (t) => t.replace(/\(\d{4}-[^)]*\)/, '(T)');
    const off = buildRecord({ ...P0, cwd: fx.dir }, { transcript: f, sig: { ctx: 1 }, threshold: 1, hard: 2, trial: false });
    assert.ok(off.includes('\n## Files edited or written (2)\n\n- /wk/e1.mjs\n- /wk/e2.mjs\n\n## Test and CI commands'), 'the exact old section');
    assert.doesNotMatch(off, /viewed|changed \d|Files read and changed/);
    const on = buildRecord({ ...P0, cwd: fx.dir }, { transcript: f, sig: { ctx: 1 }, threshold: 1, hard: 2, trial: true });
    const cut = (t) => strip(t).replace(/\n## Files [^\n]*\n\n[\s\S]*?\n(?=\n## Test and CI)/, '');
    assert.equal(cut(on), cut(off), 'only the files section differs');
    // the scan result is the old shape when the trial is off
    assert.equal('files' in scanTranscript(f, Infinity), false);
    assert.equal('files' in scanTranscript(f, Infinity, { trial: false }), false);
  } finally { fx.cleanup(); }
});

test('the option subagent_handoff_trial is read from the environment, default on', () => {
  const fx = makeFixture();
  const prev = process.env.CLAUDE_PLUGIN_OPTION_SUBAGENT_HANDOFF_TRIAL;
  try {
    const f = join(fx.dir, 'opt.jsonl');
    writeFileSync(f, stepsTranscript([['Read', { file_path: '/wk/a.mjs' }]]));
    const build = () => buildRecord({ ...P0, cwd: fx.dir }, { transcript: f, sig: { ctx: 1 }, threshold: 1, hard: 2 });
    delete process.env.CLAUDE_PLUGIN_OPTION_SUBAGENT_HANDOFF_TRIAL;
    assert.match(build(), /## Files read and changed \(1\)/);
    process.env.CLAUDE_PLUGIN_OPTION_SUBAGENT_HANDOFF_TRIAL = 'false';
    assert.match(build(), /## Files edited or written \(0\)/);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_SUBAGENT_HANDOFF_TRIAL; else process.env.CLAUDE_PLUGIN_OPTION_SUBAGENT_HANDOFF_TRIAL = prev;
    fx.cleanup();
  }
});

test('trial: the option is declared in plugin.json as a boolean, default true, labelled Trial', () => {
  const plugin = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'));
  const o = plugin.userConfig.subagent_handoff_trial;
  assert.equal(o.type, 'boolean');
  assert.equal(o.default, true);
  assert.match(o.description, /^Trial\./);
});

// --- 0.36.24 fixes: capped reads, /c/ paths, doubled separators, here-strings -----------------------------------------

const listing = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => `${String(a + i).padStart(6)}\ttext ${a + i}`).join('\n');
function scanWithFile(lineCount, shown, input = {}, fromLine = 1) {
  const fx = makeFixture();
  try {
    const file = join(fx.dir, 'big.txt').replace(/\\/g, '/');
    writeFileSync(file, `${Array.from({ length: lineCount }, (_, i) => `row ${i + 1}`).join('\n')}\n`);
    const f = join(fx.dir, 'cap.jsonl');
    writeFileSync(f, stepsTranscript([['Read', { file_path: file, ...input }, listing(fromLine, shown)]]));
    return filesSection(scanTranscript(f, Infinity, { trial: true }).files).text.split('\n').filter((l) => l.includes('big.txt')).map((l) => l.replace(/^- .*big\.txt/, '- big.txt'));
  } finally { fx.cleanup(); }
}

test('trial: a Read with no range that the cap cut short is listed by the lines it showed, not as whole', () => {
  assert.deepEqual(scanWithFile(1000, 300), ['- big.txt | viewed 1-300']);
});

test('trial: a Read with no range that reached the last line is listed as whole', () => {
  assert.deepEqual(scanWithFile(120, 120), ['- big.txt | viewed whole']);
});

test('trial: a Read with no range is listed by range when the file cannot be counted or the deadline has passed', () => {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 'gone.jsonl');
    writeFileSync(f, stepsTranscript([['Read', { file_path: join(fx.dir, 'missing.txt').replace(/\\/g, '/') }, listing(1, 40)]]));
    assert.match(filesSection(scanTranscript(f, Infinity, { trial: true }).files).text, /viewed 1-40/);
    const real = join(fx.dir, 'real.txt').replace(/\\/g, '/');
    writeFileSync(real, 'a\nb\n');
    writeFileSync(f, stepsTranscript([['Read', { file_path: real }, listing(1, 2)]]));
    assert.match(filesSection(scanTranscript(f, 0, { trial: true }).files).text, /viewed 1-2/); // deadline already passed: not counted
  } finally { fx.cleanup(); }
});

test('trial: a Git Bash /c/ path is the C: path when the drive exists (Windows) and stays as written when it does not', () => {
  const got = lines([['Read', { file_path: '/c/wk/a.txt', offset: 1, limit: 5 }], ['Read', { file_path: '/q/wk/b.txt', offset: 1, limit: 5 }]]);
  if (process.platform === 'win32') {
    assert.ok(got.includes('- C:/wk/a.txt | viewed 1-5'), got.join('|'));
    assert.ok(got.includes('- /q/wk/b.txt | viewed 1-5') || existsSync('q:/'), got.join('|'));
  } else {
    assert.ok(got.includes('- /c/wk/a.txt | viewed 1-5'), got.join('|'));
  }
});

test('trial: a path with doubled backslashes inside quotes is one file, not two', () => {
  const got = lines([sh('cat "C:\\\\wk\\\\dq.txt"'), ['Read', { file_path: 'C:\\wk\\dq.txt', offset: 1, limit: 5 }]]);
  assert.deepEqual(got.filter((l) => l.includes('dq.txt')), ['- C:/wk/dq.txt | viewed whole']);
});

test('trial: a here-string is not a heredoc and does not hide the rest of the command', () => {
  const got = lines([sh('cat <<< "x"\ncat /wk/after-here.txt')]);
  assert.ok(got.some((l) => l.startsWith('- /wk/after-here.txt')), got.join('|'));
  const real = lines([sh('cat <<eof > /wk/made.txt\nbody\neof\ncat /wk/after-doc.txt')]);
  assert.ok(real.some((l) => l.startsWith('- /wk/after-doc.txt')), real.join('|'));
});

// --- 0.36.30: only a folder the brief says to write in, and never against a brief that forbids it ------------------

test('a path the brief only names as reading material is never the record folder; a named output path still is', () => {
  const T = '/tmp/w/.claude/tasks/other-job/2027-01-01';
  for (const brief of [`Read ${T}/notes-detail.md first.`, `Evidence: ${T}/scan-handoff.md`, `The mapping is in ${T}/map.md, possibly incomplete.`, `See ${T}/ for background.`]) {
    assert.equal(briefOutputDir(brief), null, brief);
  }
  for (const brief of [`Write your hand-off to ${T}/mine-handoff.md.`, `Detail file: ${T}/mine-detail.md`, `Your task folder is ${T}.`]) {
    assert.equal(briefOutputDir(brief), T, brief);
  }
  assert.equal(briefOutputDir(`Read /tmp/w/.claude/tasks/other-job/a-detail.md. Write your detail to /tmp/scratch/b-detail.md.`), '/tmp/scratch');
});

test('writeBanned: a brief that forbids writing under a folder, and one that does not', () => {
  const rec = '/tmp/w/.claude/agent-companion/state/auto-handoff/x-auto-handoff.md';
  for (const brief of ['Write nothing under /tmp/w/.claude.', 'Do not write under /tmp/w/.claude or /tmp/other.', 'Never edit files in /tmp/w/.claude/', '/tmp/w/.claude is read-only', 'write nothing under .claude']) {
    assert.equal(writeBanned(brief, rec), true, brief);
  }
  for (const brief of ['Write your detail to /tmp/w/.claude/agent-companion/x-detail.md, not to chat.', 'Do not write to /tmp/w/.claude/settings.json.', 'Write nothing outside /tmp/w/.claude.', 'Read /tmp/w/.claude/CLAUDE.md, do not push.']) {
    assert.equal(writeBanned(brief, rec), false, brief);
  }
});

test('wording that only looks like a cue: no record folder from it, and no ban', () => {
  const T = '/tmp/w/.claude/tasks/other-job';
  for (const brief of [`Task: ${T}/a-detail.md`, `Notes: ${T}/a-detail.md`, `The report is ${T}/a-handoff.md`, `Another worker writes its notes to ${T}/a-detail.md.`,
    `The last worker put its notes in ${T}/a-handoff.md.`, `Do not write to ${T}/a-detail.md.`]) {
    assert.equal(briefOutputDir(brief), null, brief);
  }
  const rec = `${T}/x-auto-handoff.md`;
  for (const brief of [`Do not forget to write your hand-off to ${T}/mine-handoff.md.`, `Do not write to chat but to ${T}.`, `Do not stop until you write to ${T}.`,
    `If you cannot finish, write to ${T}.`, 'This is not a change to the plugin: write under /tmp/w/.claude']) {
    assert.equal(writeBanned(brief, rec), false, brief);
  }
  for (const brief of ['Never write, edit or create anything under /tmp/w/.claude', 'You are not allowed to write to /tmp/w/.claude']) {
    assert.equal(writeBanned(brief, rec), true, brief);
  }
});

test('the warn line does not ask for a handoff file when the brief forbids the record folder', () => {
  assert.match(warnText(100000, 110000, 150000, 'writer', null, false), /-handoff\.md/);
  assert.doesNotMatch(warnText(100000, 110000, 150000, 'writer', null, true), /-handoff\.md/);
});

test('hooks: reading material stays untouched, and a brief that forbids ~/.claude is not asked to write there', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    const other = join(fx.dir, '.claude', 'tasks', 'other-job', '2027-01-01').replace(/\\/g, '/');
    mkdirSync(other, { recursive: true });
    writeFileSync(agentFile, user(`GOAL: build it. Write nothing under ~/.claude. Read ${other}/map-detail.md first.`) + say('a1', 118000, 'working'));
    const t = ctxText(run(lead, fx.dir));
    assert.match(t, /write no handoff record/);
    assert.doesNotMatch(t, /Edit it to add|the record is at|write <task>-handoff/);
    assert.deepEqual(readdirSync(other), []);
    assert.equal(readdirSync(join(stateDir(), 'auto-handoff')).length, 1, 'the plugin keeps its own record in the default folder');
    writeFileSync(agentFile, say('a2', 155000, 'more'), { flag: 'a' });
    const d = reason(run(lead, fx.dir));
    assert.match(d, /write no handoff record/);
    assert.doesNotMatch(d, /Edit it to add|write a handoff file/);
    const end = runHook('hooks/runaway-check.mjs', { ...pre(lead, fx.dir), hook_event_name: 'SubagentStop', agent_transcript_path: agentFile, last_assistant_message: 'still going' }, { env: ON });
    assert.equal(end.json?.decision, undefined, 'the report stands as the handoff');
  } finally { fx.cleanup(); }
});

test('another worker, or a third person, never names the record folder', () => {
  const T = '/tmp/w/.claude/tasks/other-job';
  for (const brief of [`The failed worker's hand-off is ${T}/a-handoff.md`, `The audit put its results in ${T}/scan-detail.md`,
    `The previous hand-off is ${T}/a-handoff.md`, `Hand-off of the audit is ${T}/a-handoff.md`]) {
    assert.equal(briefOutputDir(brief), null, brief);
  }
  assert.equal(briefOutputDir(`Your hand-off file is ${T}/mine-handoff.md.`), T);
});

test('an earlier but or except does not drop the ban', () => {
  const rec = join(homedir(), '.claude', 'agent-companion', 'x-auto-handoff.md');
  for (const brief of ['You may read ~/.claude, but never write under ~/.claude.', 'Do not push, but write nothing under ~/.claude']) {
    assert.equal(writeBanned(brief, rec), true, brief);
  }
});

test('hooks: the ban holds with the auto hand-off option off', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    const off = { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_AUTO_HANDOFF: 'false' };
    writeFileSync(agentFile, user('GOAL: build it. Write nothing under ~/.claude.') + say('a1', 118000, 'working'));
    const t = ctxText(run(lead, fx.dir, off));
    assert.match(t, /write no handoff record/);
    assert.doesNotMatch(t, /handoff\.md/);
    writeFileSync(agentFile, say('a2', 155000, 'more'), { flag: 'a' });
    const d = reason(run(lead, fx.dir, off));
    assert.match(d, /write no handoff record/);
    assert.doesNotMatch(d, /write a handoff file/);
    const end = runHook('hooks/runaway-check.mjs', { ...pre(lead, fx.dir), hook_event_name: 'SubagentStop', agent_transcript_path: agentFile, last_assistant_message: 'still going' }, { env: off });
    assert.equal(end.json?.decision, undefined);
  } finally { fx.cleanup(); }
});
