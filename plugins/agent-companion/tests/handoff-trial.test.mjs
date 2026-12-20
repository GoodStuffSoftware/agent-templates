import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  measure, runBaseline, runCheck, verdictOf, checkDue, shellReadFiles, isSymbolRead, runTrialCheck, trialFile, readTrial, parseArgs, CHARS_PER_TOKEN, normPath,
} from '../scripts/handoff-trial.mjs';
import { weeklyRun } from '../scripts/weekly-ledger-run.mjs';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const ago = (d) => new Date(NOW - d * 864e5).toISOString();
const tmp = () => mkdtempSync(join(tmpdir(), 'handoff-trial-'));
const jl = (rows) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

let seq = 0;
const use = (name, input) => { const id = `tu${++seq}`; return { id, line: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } } }; };
const result = (id, text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
/** A transcript from steps [name, input, resultText]. */
function transcript(brief, steps) {
  const lines = [{ type: 'user', message: { role: 'user', content: brief } }];
  for (const [name, input, text] of steps) { const u = use(name, input); lines.push(u.line, result(u.id, text ?? 'ok')); }
  return jl(lines);
}
/** Lay out a session in a project folder (a worktree folder name works too). */
function put(projects, folder, session, agentId, text) {
  const dir = join(projects, folder, session, 'subagents'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `agent-${agentId}.jsonl`), text);
}
const rec = (type, id8) => `C:\\x\\state\\auto-handoff\\${type}-${id8}-auto-handoff.md`;

/** n predecessor/successor pairs; each successor re-reads `chars` characters of a file its predecessor read. */
function world({ pairs = 3, chars = 2400, daysAgo = 2, folder = 'proj--claude-worktrees-w1' } = {}) {
  const root = tmp(); const telemetry = join(root, 'telemetry'); const projects = join(root, 'projects'); mkdirSync(telemetry); mkdirSync(projects);
  const handoffs = []; const starts = [];
  for (let i = 0; i < pairs; i++) {
    const session = `sess-${i}`; const pid = `p${String(i).padStart(7, '0')}abcdefghi`; const id8 = pid.slice(0, 8); const sid = `s${String(i).padStart(7, '0')}abcdefghi`;
    handoffs.push({ at: ago(daysAgo), session_id: session, agent_id: pid, agent_type: 'agent-companion:ac-sonnet-high', path: rec('ac-sonnet-high', id8), found: true, changed: true });
    starts.push({ at: ago(daysAgo + 0.1), session_id: session, agent_id: pid }, { at: ago(daysAgo - 0.1), session_id: session, agent_id: sid });
    put(projects, folder, session, pid, transcript('do work', [['Read', { file_path: `C:/r/a${i}.mjs` }, 'x'.repeat(100)], ['Edit', { file_path: `C:/r/b${i}.mjs` }, 'ok']]));
    put(projects, folder, session, sid, transcript(`continue from ${rec('ac-sonnet-high', id8)} please`, [
      ['Read', { file_path: `C:\\r\\A${i}.MJS` }, 'y'.repeat(chars)], // seen by the predecessor (case, slash differ)
      ['Read', { file_path: `C:/r/other${i}.mjs` }, 'z'.repeat(9999)], // new file: not counted
    ]));
  }
  writeFileSync(join(telemetry, 'handoff-file.jsonl'), jl(handoffs)); writeFileSync(join(telemetry, 'subagent-starts.jsonl'), jl(starts));
  return { root, telemetry, projects };
}
const span = (d1, d2) => ({ from: NOW - d1 * 864e5, to: NOW - d2 * 864e5 });

test('successor matching and re-viewed counting, in a worktree project folder', async () => {
  const w = world({ pairs: 3, chars: 2400 });
  const m = await measure({ telemetry: w.telemetry, projects: w.projects, ...span(7, -1), now: NOW });
  assert.equal(m.A.n, 3);
  assert.equal(m.A.meanTokens, Math.round((2400 / CHARS_PER_TOKEN) * 10) / 10);
  assert.equal(m.A.medianTokens, m.A.meanTokens);
  assert.equal(m.partial, false);
  rmSync(w.root, { recursive: true, force: true });
});

test('Edit and Grep count as views; a changed file by the predecessor counts as viewed', async () => {
  const w = world({ pairs: 1 }); const root = w.root;
  put(w.projects, 'p2', 'sess-0', 'p0000000abcdefghi', transcript('go', [['Read', { file_path: 'C:/r/a.mjs' }, 'q'], ['Edit', { file_path: 'C:/r/e.mjs' }, 'ok'], ['Write', { file_path: 'C:/r/w.mjs' }, 'ok']]));
  put(w.projects, 'p2', 'sess-0', 's0000000abcdefghi', transcript(`see ${rec('ac-sonnet-high', 'p0000000')}`, [
    ['Edit', { file_path: 'C:/r/e.mjs' }, 'E'.repeat(240)],
    ['Grep', { path: 'C:/r/a.mjs', pattern: 'x' }, 'G'.repeat(240)],
    ['Grep', { pattern: 'x' }, 'N'.repeat(5000)], // no path: not counted
    ['Bash', { command: 'sed -n "1,20p" C:/r/w.mjs | head -5' }, 'S'.repeat(240)],
    ['Write', { file_path: 'C:/r/w.mjs' }, 'W'.repeat(5000)], // a write is not a view
  ]));
  const m = await measure({ telemetry: w.telemetry, projects: w.projects, ...span(7, -1), now: NOW });
  assert.equal(m.A.n, 1);
  assert.equal(m.A.meanTokens, Math.round(((240 * 3) / CHARS_PER_TOKEN) * 10) / 10);
  rmSync(root, { recursive: true, force: true });
});

test('shell read parsing and the symbol read pattern', () => {
  assert.deepEqual(shellReadFiles('cat a.txt b.txt'), ['a.txt', 'b.txt']);
  assert.deepEqual(shellReadFiles('head -n 20 "C:/x y/z.mjs" | wc -l'), ['C:/x y/z.mjs']);
  assert.deepEqual(shellReadFiles("sed -n '1,5p' f.mjs && tail -5 g.mjs"), ['f.mjs', 'g.mjs']);
  assert.deepEqual(shellReadFiles('Get-Content -TotalCount 40 -Path C:\\a\\b.mjs'), ['C:\\a\\b.mjs']);
  assert.deepEqual(shellReadFiles('git status'), []);
  assert.equal(isSymbolRead('node "C:/p/scripts/code-index.mjs" outline src/a.mjs --symbol foo'), true);
  assert.equal(isSymbolRead('node code-index.mjs outline src/a.mjs'), false);
  assert.equal(isSymbolRead('echo outline --symbol'), false);
  assert.equal(normPath('C:\\A\\b/'), 'c:/a/b');
  assert.equal(normPath('/c/Users/x'), 'c:/users/x');
});

test('figure B: symbol reads and whole-file read then edit, per 100 workers', async () => {
  const root = tmp(); const telemetry = join(root, 't'); const projects = join(root, 'p'); mkdirSync(telemetry);
  const ids = ['w1', 'w2', 'w3', 'w4'];
  writeFileSync(join(telemetry, 'subagent-starts.jsonl'), jl(ids.map((id) => ({ at: ago(1), session_id: 'S', agent_id: id }))));
  // w1: whole read then edit (counts); w2: whole read, partial read between, then edit (no); w3: symbol read via Bash and PowerShell; w4: whole read of a non-code file, edit (no)
  put(projects, 'x', 'S', 'w1', transcript('b', [['Read', { file_path: 'C:/a.ts' }], ['Edit', { file_path: 'C:/a.ts' }], ['Edit', { file_path: 'C:/a.ts' }]]));
  put(projects, 'x', 'S', 'w2', transcript('b', [['Read', { file_path: 'C:/a.py' }], ['Read', { file_path: 'C:/a.py', offset: 5, limit: 10 }], ['Edit', { file_path: 'C:/a.py' }]]));
  put(projects, 'y--claude-worktrees-q', 'S', 'w3', transcript('b', [['Bash', { command: 'node "C:/p/code-index.mjs" outline a.mjs --symbol f' }], ['PowerShell', { command: 'node C:/p/code-index.mjs outline a.mjs --symbol g' }]]));
  put(projects, 'x', 'S', 'w4', transcript('b', [['Read', { file_path: 'C:/a.md' }], ['Edit', { file_path: 'C:/a.md' }]]));
  const m = await measure({ telemetry, projects, ...span(7, -1), now: NOW });
  assert.equal(m.B.workers, 4); assert.equal(m.B.symbolReads, 2); assert.equal(m.B.symbolReadsPer100, 50);
  assert.equal(m.B.wholeReadThenEdit, 1); assert.equal(m.B.wholeReadThenEditPer100, 25);
  rmSync(root, { recursive: true, force: true });
});

test('windows: baseline takes the 7 days before now; rows outside the window and broken lines are skipped', async () => {
  const w = world({ pairs: 2, daysAgo: 2 });
  const old = world({ pairs: 1, daysAgo: 12 });
  const rows = readFileSync(join(w.telemetry, 'handoff-file.jsonl'), 'utf8') + readFileSync(join(old.telemetry, 'handoff-file.jsonl'), 'utf8').replace(/sess-0/g, 'sess-0');
  writeFileSync(join(w.telemetry, 'handoff-file.jsonl'), rows.replace(/\n$/, '\n') + '{not json\n\n' + '{"at":"bad"}\n');
  const out = await runBaseline({ state: join(w.root, 'state'), telemetry: w.telemetry, projects: w.projects, now: NOW });
  assert.equal(out.ok, true);
  const t = readTrial(join(w.root, 'state'));
  assert.equal(t.baseline.A.badLines, 1); assert.equal(t.baseline.A.handoffRows, 2);
  assert.equal(t.baseline.from, new Date(NOW - 7 * 864e5).toISOString());
  assert.ok(existsSync(trialFile(join(w.root, 'state'))));
  assert.match(trialFile('s').replace(/\\/g, '/'), /s\/trial\/handoff-trial\.json$/);
  const again = await runBaseline({ state: join(w.root, 'state'), telemetry: w.telemetry, projects: w.projects, now: NOW });
  assert.equal(again.ok, false); // never overwrites without --force
  rmSync(w.root, { recursive: true, force: true }); rmSync(old.root, { recursive: true, force: true });
});

test('check waits 7 days, then measures the week after the baseline and gives the verdict', async () => {
  const before = world({ pairs: 2, chars: 4800, daysAgo: 10 });
  const state = join(before.root, 'state');
  await runBaseline({ state, telemetry: before.telemetry, projects: before.projects, now: NOW - 8 * 864e5 + 0 });
  assert.equal((await runCheck({ state, telemetry: before.telemetry, projects: before.projects, now: NOW - 6 * 864e5 })).ok, false); // too early
  // the "after" week: 20 successors re-viewing less
  const after = world({ pairs: 20, chars: 1200, daysAgo: 2 });
  const r = await runCheck({ state, telemetry: after.telemetry, projects: after.projects, now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.trial.check.A.n, 20);
  assert.equal(r.trial.verdict.status, 'fail'); // A passes (-75%), B has no symbol reads
  assert.equal(r.trial.verdict.A.pass, true); assert.equal(r.trial.verdict.B.pass, false);
  assert.match(r.trial.verdict.follows.join(' '), /outline text out of the injected line/);
  rmSync(before.root, { recursive: true, force: true }); rmSync(after.root, { recursive: true, force: true });
});

test('verdict rule: 20 percent, symbol reads, the 20-successor floor, partial runs', () => {
  const fig = (n, mean, sym = 1, partial = false) => ({ measuredAt: 'T', partial, A: { n, meanTokens: mean }, B: { symbolReads: sym } });
  const base = fig(30, 1000);
  assert.equal(verdictOf(base, fig(20, 800)).status, 'pass'); // exactly 20% fewer
  const f = verdictOf(base, fig(20, 801));
  assert.equal(f.status, 'fail'); assert.match(f.follows[0], /subagent_handoff_trial off/);
  assert.equal(verdictOf(base, fig(20, 500, 0)).status, 'fail');
  const few = verdictOf(base, fig(19, 100)); assert.equal(few.status, 'no-verdict'); assert.match(few.reason, /19 successors.*check again a week later/);
  assert.equal(verdictOf(base, fig(40, 100, 1, true)).status, 'no-verdict');
  assert.equal(verdictOf(fig(0, 0), fig(40, 100)).status, 'no-verdict');
});

test('a no-verdict check is repeated a week later over the longer window', async () => {
  const w = world({ pairs: 3, daysAgo: 2 });
  const state = join(w.root, 'state');
  await runBaseline({ state, telemetry: w.telemetry, projects: w.projects, now: NOW - 8 * 864e5 });
  const r = await runCheck({ state, telemetry: w.telemetry, projects: w.projects, now: NOW });
  assert.equal(r.trial.verdict.status, 'no-verdict');
  assert.equal(checkDue(r.trial, NOW + 1 * 864e5), false);
  assert.equal(checkDue(r.trial, NOW + 7 * 864e5), true);
  rmSync(w.root, { recursive: true, force: true });
});

test('checkDue: needs a baseline, 7 days, and no final verdict', () => {
  const b = { measuredAt: ago(8) };
  assert.equal(checkDue(null, NOW), false);
  assert.equal(checkDue({ baseline: { measuredAt: ago(3) } }, NOW), false);
  assert.equal(checkDue({ baseline: b }, NOW), true);
  assert.equal(checkDue({ baseline: b, verdict: { status: 'pass' } }, NOW), false);
  assert.equal(checkDue({ baseline: b, check: { measuredAt: ago(1) }, verdict: { status: 'no-verdict' } }, NOW), false);
});

test('the time limit gives a partial run', async () => {
  const w = world({ pairs: 3 });
  const m = await measure({ telemetry: w.telemetry, projects: w.projects, ...span(7, -1), limitMs: -1, now: NOW });
  assert.equal(m.partial, true);
  rmSync(w.root, { recursive: true, force: true });
});

test('missing telemetry and projects give zero figures, no throw', async () => {
  const root = tmp();
  const m = await measure({ telemetry: join(root, 'no'), projects: join(root, 'none'), ...span(7, -1), now: NOW });
  assert.equal(m.A.n, 0); assert.equal(m.B.workers, 0);
  rmSync(root, { recursive: true, force: true });
});

test('weekly hook-in: runs the check only when due, and a failure never reaches the weekly run', () => {
  const root = tmp(); const state = join(root, 'state');
  const calls = [];
  const spawnFn = (...a) => { calls.push(a); return { status: 0 }; };
  assert.equal(runTrialCheck({ now: NOW, state, spawnFn }), false); // no baseline
  mkdirSync(join(state, 'trial'), { recursive: true });
  writeFileSync(trialFile(state), JSON.stringify({ baseline: { measuredAt: ago(8) } }));
  assert.equal(runTrialCheck({ now: NOW, state, spawnFn }), true);
  assert.equal(calls.length, 1); assert.deepEqual(calls[0][1].slice(1), ['check', '--state', state]); assert.equal(calls[0][2].windowsHide, true);
  assert.equal(runTrialCheck({ now: NOW, state, spawnFn: () => { throw new Error('boom'); } }), false); // fails soft
  writeFileSync(trialFile(state), '{broken');
  assert.equal(runTrialCheck({ now: NOW, state, spawnFn }), false);
  // weeklyRun: the ledger exit code survives a throwing trial hook, and the hook is called
  let called = 0; const err = process.stderr.write; process.stderr.write = () => true;
  try {
    const code = weeklyRun([], { dir: join(root, 'ledger'), now: NOW, repeatsFn: () => {}, ledgerFn: () => 4, trialFn: () => { called++; throw new Error('x'); } });
    assert.equal(code, 4); assert.equal(called, 1);
  } finally { process.stderr.write = err; }
  rmSync(root, { recursive: true, force: true });
});

test('options parse', () => {
  const o = parseArgs(['check', '--state', 's', '--telemetry', 't', '--projects', 'p', '--json', '--limit-ms', '5']);
  assert.deepEqual([o.cmd, o.state, o.telemetry, o.projects, o.json, o.limitMs], ['check', 's', 't', 'p', true, '5']);
});
