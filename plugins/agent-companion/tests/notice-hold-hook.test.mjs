// The notice hold, through the real dispatcher (hooks/dispatch.mjs --event UserPromptSubmit as a child process): a paused-worker
// notice is held without a model turn and handed over, once, on the next prompt that runs. Judge: tests/notice-hold.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, appendFileSync, utimesSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, childEnv, PLUGIN_ROOT } from './helpers.mjs';
import { takeHeld, pruneHeldNotices, heldDir, MAX_ATTEMPTS } from '../hooks/lib/notice-gate.mjs';

const DISPATCH = join(PLUGIN_ROOT, 'hooks', 'dispatch.mjs');
const SID = 'sess-1';
const NOTE = 'This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.';
const HELD_OUT = { decision: 'block', reason: 'Held: worker still running.', hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true } };

function notice({ id = 'aaa111', name = 'Job', result = 'WAITING FOR JOB' } = {}) {
  return `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n<output-file>C:\\t\\${id}.output</output-file>\n<status>completed</status>\n<summary>Agent "${name}" is waiting on its own background work</summary>\n<note>${NOTE}</note>\n<result>${result}</result>\n<usage><subagent_tokens>10</subagent_tokens><tool_uses>1</tool_uses></usage>\n</task-notification>`;
}
const row = (o) => JSON.stringify(o);
const RUNNING = [
  row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'sleep 40', run_in_background: true } }] } }),
  row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'Command running in background with ID: b1. Output is being written to: C:\\t\\b1.output.' }] } }),
  row({ type: 'assistant', message: { content: [{ type: 'text', text: 'WAITING FOR JOB' }] } }),
].join('\n') + '\n';
const ENDED = `${RUNNING}${row({ type: 'user', message: { content: '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>t</tool-use-id>\n<output-file>x</output-file>\n<status>completed</status>\n<summary>Background command "x" completed</summary>\n</task-notification>' } })}\n`;

// A scratch world: state folder, a one-handler registry (the handler records that it ran and prints PROBE_CHARS characters of context),
// a lead transcript and a worker transcript per agent id.
function world(t) {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const hooks = join(fx.dir, 'hooks');
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, 'probe.mjs'), [
    "import { appendFileSync, mkdirSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const dir = process.env.AGENT_COMPANION_STATE_DIR;",
    "mkdirSync(dir, { recursive: true });",
    "appendFileSync(join(dir, 'probe-ran.txt'), 'x');",
    "const n = Number(process.env.PROBE_CHARS || 20);",
    "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'P'.repeat(n) } }));",
    "process.exit(0);", '',
  ].join('\n'));
  writeFileSync(join(hooks, 'handlers.json'), JSON.stringify([{ id: 'probe', event: 'UserPromptSubmit', args: ['probe.mjs'], timeout: 5 }]));
  const proj = join(fx.dir, 'proj');
  mkdirSync(join(proj, 'lead-1', 'subagents'), { recursive: true });
  const lead = join(proj, 'lead-1.jsonl');
  writeFileSync(lead, row({ type: 'user', message: { content: 'hi' } }) + '\n');
  const w = {
    fx, lead, state: fx.stateDir,
    worker(id, text = RUNNING) { writeFileSync(join(proj, 'lead-1', 'subagents', `agent-${id}.jsonl`), text); },
    env(extra = {}) { return { ...childEnv({}), AC_DISPATCH_REGISTRY: join(hooks, 'handlers.json'), ...extra }; },
    payload(prompt, extra = {}) { return { session_id: SID, hook_event_name: 'UserPromptSubmit', transcript_path: lead, prompt, ...extra }; },
    run(prompt, { env = {}, payload = {} } = {}) {
      const r = spawnSync(process.execPath, [DISPATCH, '--event', 'UserPromptSubmit'], {
        windowsHide: true, input: JSON.stringify(w.payload(prompt, payload)), encoding: 'utf8', env: w.env(env), timeout: 60000,
      });
      return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
    },
    runAsync(prompt, env = {}) {
      return new Promise((resolve) => {
        const c = spawn(process.execPath, [DISPATCH, '--event', 'UserPromptSubmit'], { windowsHide: true, env: w.env(env), stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = ''; let stderr = '';
        c.stdout.on('data', (d) => { stdout += d; });
        c.stderr.on('data', (d) => { stderr += d; });
        c.on('close', (status) => resolve({ status, stdout, stderr }));
        c.stdin.end(JSON.stringify(w.payload(prompt)));
      });
    },
    probeRan: () => existsSync(join(fx.stateDir, 'probe-ran.txt')),
    dir: () => heldDir(fx.stateDir, SID),
    files: () => { try { return readdirSync(heldDir(fx.stateDir, SID)).sort(); } catch { return []; } },
    log: () => { try { return readFileSync(join(fx.stateDir, 'telemetry', 'notice-hold.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } },
  };
  return w;
}
const ctx = (stdout) => { try { return JSON.parse(stdout).hookSpecificOutput?.additionalContext ?? ''; } catch { return ''; } };
const old = (path) => { const d = new Date(Date.now() - 3600000); utimesSync(path, d, d); };

test('a paused notice for a worker still running is held: the exact block output, the text on disk, a log row', (t) => {
  const w = world(t);
  w.worker('aaa111');
  const r = w.run(notice());
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.deepEqual(JSON.parse(r.stdout), HELD_OUT);
  assert.equal(r.stdout.trim(), JSON.stringify(HELD_OUT));
  const files = w.files();
  assert.equal(files.length, 1);
  assert.match(files[0], /^\d{13}-\d+-[a-f0-9]+\.json$/);
  assert.match(readFileSync(join(w.dir(), files[0]), 'utf8'), /WAITING FOR JOB/);
  const rows = w.log();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'hold');
  assert.equal(rows[0].why, 'paused-running');
  assert.equal(rows[0].agent_id, 'aaa111');
});

test('a hold runs no other handler and writes none of their state', (t) => {
  const w = world(t);
  w.worker('aaa111');
  w.run(notice());
  assert.equal(w.probeRan(), false);
  assert.deepEqual(readdirSync(w.state).filter((n) => n !== 'README.txt').sort(), ['state', 'telemetry']); // README.txt: dispatch.mjs loads context.mjs after the reply, for timing; that is allowed, so only this test filters it (the gate alone writes none: see the notice-gate child test)
  // Only the gate's own log and the dispatcher's own timing row (no handler started, so none is listed in it).
  assert.deepEqual(readdirSync(join(w.state, 'telemetry')).sort(), ['hook-timing.jsonl', 'notice-hold.jsonl']);
  assert.deepEqual(readdirSync(join(w.state, 'state')), ['held-notices']);
});

test('a notice for a worker that has nothing left running is let through, and says why', (t) => {
  const w = world(t);
  w.worker('aaa111', ENDED);
  const r = w.run(notice());
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.equal(ctx(r.stdout), 'P'.repeat(20));
  assert.equal(w.probeRan(), true);
  assert.equal(w.files().length, 0);
  assert.deepEqual(w.log().map((x) => [x.kind, x.why]), [['let-through', 'launch-ended']]);
});

test('an ordinary prompt and a notice of another kind touch no hold state at all', (t) => {
  const w = world(t);
  for (const p of ['fix the bug', notice().replace('is waiting on its own background work', 'finished')]) {
    const r = w.run(p);
    assert.equal(ctx(r.stdout), 'P'.repeat(20));
    assert.equal(r.stderr, '');
  }
  assert.equal(existsSync(join(w.state, 'state', 'held-notices')), false);
  assert.equal(w.log().length, 0);
});

test('a disk write that fails lets the notice through instead of losing it', (t) => {
  const w = world(t);
  w.worker('aaa111');
  mkdirSync(join(w.state, 'state'), { recursive: true });
  writeFileSync(join(w.state, 'state', 'held-notices'), 'a file where the folder should be');
  const r = w.run(notice());
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.equal(ctx(r.stdout), 'P'.repeat(20));
  assert.equal(w.probeRan(), true);
  assert.deepEqual(w.log().map((x) => [x.kind, x.why]), [['let-through', 'write-failed']]);
});

test('the next prompt that runs gets the held texts: header, content, oldest first, after the other handlers', (t) => {
  const w = world(t);
  w.worker('aaa111'); w.worker('bbb222');
  w.run(notice({ id: 'aaa111', name: 'First', result: 'FIRST RESULT' }));
  w.run(notice({ id: 'bbb222', name: 'Second', result: 'SECOND RESULT' }));
  assert.equal(w.files().length, 2);
  const r = w.run('typed by hand');
  assert.equal(r.stderr, '');
  const c = ctx(r.stdout);
  assert.ok(c.startsWith('P'.repeat(20)), 'the other handlers come first');
  assert.match(c, /Notices held earlier.*batch [a-z0-9]{6}, 2 held prompts/);
  assert.ok(c.indexOf('FIRST RESULT') > 0 && c.indexOf('FIRST RESULT') < c.indexOf('SECOND RESULT'));
  assert.match(c, /\[First, agent aaa111, held \d{4}-/);
  assert.ok(c.length < 10000);
  const rows = w.log().filter((x) => x.kind === 'handover');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 2);
  assert.equal(rows[0].spilled, 0);
});

test('a hand-over keeps to 8000 characters and the rest goes to a spill file the header names', (t) => {
  const w = world(t);
  w.worker('aaa111'); w.worker('bbb222');
  const big = 'Q'.repeat(5000);
  w.run(notice({ id: 'aaa111', result: big }));
  w.run(notice({ id: 'bbb222', name: 'Other', result: `${big}END` }));
  const r = w.run('typed', { env: { PROBE_CHARS: '1000' } });
  const c = ctx(r.stdout);
  assert.ok(c.length - 1002 <= 8000, `hand-over is ${c.length - 1002}`); // 1000 from the other handler, 2 for the blank line between
  assert.ok(c.length < 10000);
  const spill = /in (\S+spill-[a-z0-9]+\.txt)/.exec(c);
  assert.ok(spill, 'the header names the spill file');
  const spilled = readFileSync(spill[1], 'utf8');
  assert.ok(spilled.endsWith(`${big}END`), 'the file holds the whole notice that did not fit');
  assert.equal(w.log().find((x) => x.kind === 'handover').spilled, 1);
});

test('an unconfirmed delivery is handed over again, a confirmed one never', (t) => {
  const w = world(t);
  w.worker('aaa111');
  w.run(notice({ result: 'ONLY ONCE PLEASE' }));
  const first = ctx(w.run('one').stdout);
  const batch1 = /batch ([a-z0-9]{6})/.exec(first)[1];
  assert.match(first, /ONLY ONCE PLEASE/);
  const [flight] = w.files();
  assert.match(flight, new RegExp(`\\.b-${batch1}-\\d+-[a-f0-9]{6}\\.a1\\.json$`));
  // Not in the transcript, and not young any more: the second prompt repeats it.
  old(join(w.dir(), flight));
  const second = ctx(w.run('two').stdout);
  assert.match(second, /ONLY ONCE PLEASE/);
  assert.match(second, /handed over again/);
  const batch2 = /batch ([a-z0-9]{6})/.exec(second)[1];
  assert.notEqual(batch2, batch1);
  // The transcript now carries the batch: confirmed, deleted, never again.
  appendFileSync(w.lead, `${row({ type: 'attachment', attachment: { type: 'hook_additional_context', content: [`Notices held earlier (batch ${batch2}, 1 held prompt)`] } })}\n`);
  const third = ctx(w.run('three').stdout);
  assert.equal(third, 'P'.repeat(20));
  assert.deepEqual(w.files(), []);
  assert.equal(ctx(w.run('four').stdout), 'P'.repeat(20));
  const kinds = w.log().map((x) => x.kind);
  assert.deepEqual(kinds, ['hold', 'handover', 'handover', 'confirmed']);
  assert.equal(w.log()[2].repeated, 1);
});

test('a delivery that is still being printed is not repeated by the next prompt', (t) => {
  const w = world(t);
  w.worker('aaa111');
  w.run(notice({ result: 'ONE COPY' }));
  assert.match(ctx(w.run('one').stdout), /ONE COPY/);
  assert.equal(ctx(w.run('two right away').stdout), 'P'.repeat(20));
});

test('after 4 unconfirmed hand-overs the text stops repeating but its file stays, and the row names it', (t) => {
  const w = world(t);
  w.worker('aaa111');
  w.run(notice({ result: 'KEEP ME' }));
  for (let i = 1; i <= MAX_ATTEMPTS; i++) {
    const c = ctx(w.run(`prompt ${i}`).stdout);
    assert.match(c, /KEEP ME/, `hand-over ${i}`);
    for (const f of w.files()) old(join(w.dir(), f));
  }
  assert.equal(ctx(w.run('prompt 5').stdout), 'P'.repeat(20));
  const files = w.files();
  assert.equal(files.length, 1);
  assert.match(files[0], /\.dropped-[a-z0-9]+\.json$/);
  assert.match(readFileSync(join(w.dir(), files[0]), 'utf8'), /KEEP ME/);
  const dropped = w.log().find((x) => x.kind === 'dropped');
  assert.equal(dropped.file, files[0]);
  assert.equal(dropped.why, 'unconfirmed');
  assert.deepEqual(dropped.agent_ids, ['aaa111']);
  assert.equal(ctx(w.run('prompt 6').stdout), 'P'.repeat(20));
  assert.deepEqual(w.files(), files);
  // The sweep keeps it until it is 14 days old.
  pruneHeldNotices({ root: w.state, now: Date.now() + 13 * 86400000 });
  assert.deepEqual(w.files(), files);
  pruneHeldNotices({ root: w.state, now: Date.now() + 15 * 86400000 });
  assert.deepEqual(w.files(), []);
});

test('two notices at the same moment are both held, in two files', async (t) => {
  const w = world(t);
  w.worker('aaa111'); w.worker('bbb222');
  const [a, b] = await Promise.all([w.runAsync(notice({ id: 'aaa111', result: 'AAA' })), w.runAsync(notice({ id: 'bbb222', name: 'Other', result: 'BBB' }))]);
  assert.deepEqual([JSON.parse(a.stdout), JSON.parse(b.stdout)], [HELD_OUT, HELD_OUT]);
  assert.equal(a.stderr + b.stderr, '');
  assert.equal(w.files().length, 2);
  const c = ctx(w.run('typed').stdout);
  assert.match(c, /AAA/);
  assert.match(c, /BBB/);
});

test('two prompts at the same moment never hand over the same file twice', async (t) => {
  const w = world(t);
  w.worker('aaa111');
  w.run(notice({ result: 'SINGLE COPY' }));
  const outs = await Promise.all([w.runAsync('a'), w.runAsync('b'), w.runAsync('c')]);
  const copies = outs.filter((o) => ctx(o.stdout).includes('SINGLE COPY')).length;
  assert.equal(copies, 1);
});

test('a claimed file is not claimed again: a second take in the same moment gets nothing', async (t) => {
  const w = world(t);
  w.worker('aaa111');
  w.run(notice({ result: 'CLAIMED' }));
  const payload = w.payload('x');
  const first = await takeHeld(payload, { root: w.state });
  const second = await takeHeld(payload, { root: w.state });
  assert.match(first, /CLAIMED/);
  assert.equal(second, '');
});

test('too little room for the header: the texts stay pending, none is marked in flight', async (t) => {
  const w = world(t);
  w.worker('aaa111');
  w.run(notice({ result: 'WAIT' }));
  const before = w.files();
  assert.equal(await takeHeld(w.payload('x'), { root: w.state, othersChars: 9000 }), '');
  assert.deepEqual(w.files(), before);
  assert.match(before[0], /^\d{13}-\d+-[a-f0-9]+\.json$/);
  // Through the dispatcher: the other handler fills the context, the notice waits, the next small prompt gets it.
  assert.equal(ctx(w.run('big', { env: { PROBE_CHARS: '9000' } }).stdout).includes('WAIT'), false);
  assert.deepEqual(w.files(), before);
  assert.match(ctx(w.run('small').stdout), /WAIT/);
});

test('a prompt another handler blocks marks nothing as handed over', (t) => {
  const w = world(t);
  w.worker('aaa111');
  w.run(notice({ result: 'NOT YET' }));
  const hooks = join(w.fx.dir, 'hooks');
  writeFileSync(join(hooks, 'blocker.mjs'), "process.stdout.write(JSON.stringify({ decision: 'block', reason: 'no' }));\nprocess.exit(0);\n");
  writeFileSync(join(hooks, 'handlers.json'), JSON.stringify([
    { id: 'probe', event: 'UserPromptSubmit', args: ['probe.mjs'], timeout: 5 },
    { id: 'blocker', event: 'UserPromptSubmit', args: ['blocker.mjs'], timeout: 5 },
  ]));
  const before = w.files();
  const r = w.run('blocked');
  assert.equal(JSON.parse(r.stdout).decision, 'block');
  assert.equal(r.stdout.includes('NOT YET'), false);
  assert.deepEqual(w.files(), before);
});

test('with the option off nothing is held, and what is stored is still handed over', (t) => {
  const w = world(t);
  w.worker('aaa111'); w.worker('bbb222');
  w.run(notice({ id: 'aaa111', result: 'STORED' }));
  const off = { CLAUDE_PLUGIN_OPTION_NOTICE_HOLD: 'false' };
  const r = w.run(notice({ id: 'bbb222', name: 'Other', result: 'LIVE' }), { env: off });
  assert.equal(r.stdout.includes('"decision"'), false);
  assert.equal(w.probeRan(), true);
  assert.match(ctx(r.stdout), /STORED/, 'the stored text rides along on the prompt that runs');
  assert.equal(w.log().find((x) => x.why === 'option-off').kind, 'let-through');
});

test('a broken state folder, transcript or stored file never crashes the hook or prints to stderr', (t) => {
  const w = world(t);
  w.worker('aaa111');
  // State folder that is a file.
  const bad = join(w.fx.dir, 'not-a-folder');
  writeFileSync(bad, 'x');
  for (const [prompt, extra] of [[notice(), { AGENT_COMPANION_STATE_DIR: bad }], ['typed', { AGENT_COMPANION_STATE_DIR: bad }]]) {
    const r = w.run(prompt, { env: extra });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
  }
  // Transcript that does not exist, and none at all.
  for (const payload of [{ transcript_path: join(w.fx.dir, 'nope.jsonl') }, { transcript_path: undefined }]) {
    const r = w.run(notice(), { payload });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
    assert.equal(r.stdout.includes('"decision"'), false);
  }
  // A stored file that is not JSON, and a prompt without a session id.
  mkdirSync(w.dir(), { recursive: true });
  writeFileSync(join(w.dir(), '1700000000000-1-abcdef.json'), '{not json');
  for (const payload of [{}, { session_id: undefined }]) {
    const r = w.run('typed', { payload });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
  }
  assert.deepEqual(w.files(), ['1700000000000-1-abcdef.json.bad']);
});

test('the sweep never removes an undelivered file younger than 14 days, and clears old temp files', (t) => {
  const w = world(t);
  const dir = w.dir();
  mkdirSync(dir, { recursive: true });
  const young = join(dir, '1700000000000-1-abcdef.json');
  const tmp = join(dir, 'x.json.1.abc.tmp');
  writeFileSync(young, '{}'); writeFileSync(tmp, '{}');
  const d = new Date(Date.now() - 13 * 86400000); utimesSync(young, d, d);
  const h = new Date(Date.now() - 2 * 3600000); utimesSync(tmp, h, h);
  pruneHeldNotices({ root: w.state });
  assert.deepEqual(w.files(), ['1700000000000-1-abcdef.json']);
  pruneHeldNotices({ root: w.state, now: Date.now() + 2 * 86400000 });
  assert.equal(existsSync(dir), false);
  rmSync(w.state, { recursive: true, force: true });
});

const storedOf = (w) => JSON.parse(readFileSync(join(w.dir(), w.files()[0]), 'utf8'));

test('a result that quotes a closing usage trailer is stored whole and handed over whole', (t) => {
  const w = world(t);
  w.worker('aaa111');
  const result = 'BEFORE </result><usage><X>1</X></usage></task-notification> AFTER-TEXT-9 END';
  assert.deepEqual(JSON.parse(w.run(notice({ result })).stdout), HELD_OUT);
  assert.equal(storedOf(w).notices[0].result, result);
  const c = ctx(w.run('typed').stdout);
  assert.ok(c.includes(result), 'the whole result, including what follows the quoted trailer');
});

test('a notice with a worktree block is stored as the notice, not as the raw prompt, and handed over whole', (t) => {
  const w = world(t);
  w.worker('aaa111');
  const wt = notice({ result: 'WT RESULT' }).replace('</task-notification>', '<worktree><worktreePath>C:\\w\\x</worktreePath><worktreeBranch>b</worktreeBranch></worktree>\n</task-notification>');
  assert.deepEqual(JSON.parse(w.run(wt).stdout), HELD_OUT);
  const stored = storedOf(w);
  assert.equal(stored.notices.length, 1);
  assert.equal(stored.notices[0].result, 'WT RESULT');
  const c = ctx(w.run('typed').stdout);
  assert.match(c, /\[Job, agent aaa111, held [^\]]+\]\nWT RESULT/);
  assert.equal(c.includes('<worktree>'), false);
});

test('leftover spill, dropped, .bad and .tmp files alone do not count as something to hand over', async (t) => {
  const { hasLiveFiles } = await import('../hooks/lib/dispatch-held.mjs');
  const left = ['spill-abc123.txt', '1700000000000-1-abcdef.dropped-abc123.json', '1700000000000-1-abcdef.json.bad', 'x.json.1.abc.tmp'];
  assert.equal(hasLiveFiles(left), false);
  assert.equal(hasLiveFiles([...left, '1700000000000-1-abcdef.json']), true);
  assert.equal(hasLiveFiles([...left, '1700000000000-1-abcdef.b-abc123.a1.json']), true);
  assert.equal(hasLiveFiles([...left, '1700000000000-1-abcdef.b-abc123-1234-abcdef.a1.json']), true);
  // Through the dispatcher: the leftovers stay as they are and nothing is added to the prompt.
  const w = world(t);
  mkdirSync(w.dir(), { recursive: true });
  for (const n of left) writeFileSync(join(w.dir(), n), 'x');
  const r = w.run('typed');
  assert.equal(ctx(r.stdout), 'P'.repeat(20));
  assert.deepEqual(w.files(), [...left].sort());
});

test('holdNotice in a child that imports only notice-gate.mjs writes no README.txt into the state folder', (t) => {
  const w = world(t);
  w.worker('aaa111');
  const script = join(w.fx.dir, 'hold-only.mjs');
  writeFileSync(script, [
    `import { holdNotice } from ${JSON.stringify(new URL('../hooks/lib/notice-gate.mjs', import.meta.url).href)};`,
    `import { stateRoot } from ${JSON.stringify(new URL('../hooks/lib/dispatch-state.mjs', import.meta.url).href)};`,
    'const out = await holdNotice(JSON.parse(process.env.HOLD_PAYLOAD), { root: stateRoot(process.env) });',
    'process.stdout.write(JSON.stringify(out));', '',
  ].join('\n'));
  const r = spawnSync(process.execPath, [script], { windowsHide: true, encoding: 'utf8', env: w.env({ HOLD_PAYLOAD: JSON.stringify(w.payload(notice())) }), timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(w.files().length, 1, 'the notice was held');
  assert.equal(existsSync(join(w.state, 'README.txt')), false);
  assert.deepEqual(readdirSync(w.state).sort(), ['state', 'telemetry']);
});

// Delivery confirmation reads forward from the transcript size stored at the hand-over.
const hookRow = (batch) => `${row({ type: 'attachment', attachment: { type: 'hook_additional_context', content: [`Notices held earlier (batch ${batch}, 1 held prompt)`] } })}\n`;
const FILLER = `${row({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(2000) }] } })}\n`;

test('more than 1 MB written after the hand-over: the batch is still found, confirmed, and not handed over again', (t) => {
  const w = world(t);
  w.worker('aaa111');
  w.run(notice({ result: 'LONG TURN RESULT' }));
  const first = ctx(w.run('one').stdout);
  const batch = /batch ([a-z0-9]{6})/.exec(first)[1];
  const [flight] = w.files();
  assert.match(flight, new RegExp(`\\.b-${batch}-\\d+-[a-f0-9]{6}\\.a1\\.json$`), 'the transcript size is in the claimed name');
  appendFileSync(w.lead, hookRow(batch));
  appendFileSync(w.lead, FILLER.repeat(700)); // ~1.4 MB after the batch row: the last 1 MB no longer holds it
  old(join(w.dir(), flight));
  const second = ctx(w.run('two').stdout);
  assert.equal(second, 'P'.repeat(20), 'not handed over again');
  assert.deepEqual(w.files(), []);
  assert.deepEqual(w.log().map((x) => x.kind), ['hold', 'handover', 'confirmed']);
});

test('a 3 MB row between the stored size and the hook-context row: still confirmed, not handed over again', (t) => {
  const w = world(t);
  w.worker('aaa111');
  w.run(notice({ result: 'BIG PROMPT' }));
  const batch = /batch ([a-z0-9]{6})/.exec(ctx(w.run('one').stdout))[1];
  appendFileSync(w.lead, `${row({ type: 'user', message: { content: [{ type: 'text', text: 'y'.repeat(3 * 1024 * 1024) }] } })}\n`);
  appendFileSync(w.lead, hookRow(batch));
  old(join(w.dir(), w.files()[0]));
  assert.equal(ctx(w.run('two').stdout), 'P'.repeat(20), 'not handed over again');
  assert.deepEqual(w.files(), []);
});

test('a transcript without the batch: the notice is handed over again, with or without a stored offset', (t) => {
  const w = world(t);
  w.worker('aaa111');
  w.run(notice({ result: 'NOT DELIVERED' }));
  ctx(w.run('one').stdout);
  appendFileSync(w.lead, FILLER.repeat(700)); // a long turn, no batch in it
  old(join(w.dir(), w.files()[0]));
  const second = ctx(w.run('two').stdout);
  assert.match(second, /NOT DELIVERED/);
  assert.match(second, /handed over again/);
  // A claimed file with no offset in its name falls back to the last 1 MB, as before.
  const batch = /batch ([a-z0-9]{6})/.exec(second)[1];
  const [flight] = w.files();
  const plain = flight.replace(/-\d+-[a-f0-9]{6}(\.a\d+\.json)$/, '$1');
  assert.notEqual(plain, flight);
  writeFileSync(join(w.dir(), plain), readFileSync(join(w.dir(), flight)));
  rmSync(join(w.dir(), flight));
  old(join(w.dir(), plain));
  appendFileSync(w.lead, hookRow(batch));
  assert.equal(ctx(w.run('three').stdout), 'P'.repeat(20), 'found in the tail');
  assert.deepEqual(w.files(), []);
});

test('a transcript smaller than the stored offset is searched in its last 1 MB', (t) => {
  const w = world(t);
  w.worker('aaa111');
  appendFileSync(w.lead, FILLER.repeat(50));
  w.run(notice({ result: 'SHRUNK' }));
  const batch = /batch ([a-z0-9]{6})/.exec(ctx(w.run('one').stdout))[1];
  writeFileSync(w.lead, hookRow(batch)); // rewritten, smaller than the stored offset
  old(join(w.dir(), w.files()[0]));
  assert.equal(ctx(w.run('two').stdout), 'P'.repeat(20));
  assert.deepEqual(w.files(), []);
});

function heldFile(w, n, result = 'R') {
  mkdirSync(w.dir(), { recursive: true });
  const name = `${String(1700000000000 + n)}-${n}-abcdef.json`;
  writeFileSync(join(w.dir(), name), JSON.stringify({ notices: [{ id: `id${n}`, name: 'Job', result: `${result}${n}`, at: '2026-01-01T00:00:00Z' }] }));
  return name;
}

test('one hand-over claims at most 40 files; the rest stay pending, in order, for the next prompt', async (t) => {
  const w = world(t);
  const names = [];
  for (let i = 1; i <= 45; i++) names.push(heldFile(w, i));
  const first = await takeHeld(w.payload('x'), { root: w.state });
  assert.match(first, /40 held prompts/);
  assert.ok(first.includes('R40') && !first.includes('R41'));
  const files = w.files();
  assert.equal(files.filter((n) => /\.b-/.test(n)).length, 40);
  assert.deepEqual(files.filter((n) => !/\.b-/.test(n)), names.slice(40), 'the last five, untouched and in order');
  const second = await takeHeld(w.payload('y'), { root: w.state });
  assert.match(second, /5 held prompts/);
  assert.ok(second.indexOf('R41') < second.indexOf('R45'));
});

test('the cut of the first notice that does not fit never splits a surrogate pair', async (t) => {
  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
  for (const others of [0, 1]) { // the cut point moves by one code unit, so one of the two lands between a pair's halves
    const w = world(t);
    heldFile(w, 1, '\u{1F600}'.repeat(6000));
    const text = await takeHeld(w.payload('x'), { root: w.state, othersChars: others });
    assert.match(text, /\[cut:/);
    assert.equal(lone.test(text), false, `othersChars ${others}`);
  }
});
