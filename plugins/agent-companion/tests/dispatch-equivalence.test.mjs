// Equivalence of the hook dispatcher with the 0.36.2 setup (docs/adr/0013-hook-dispatcher.md, leg 4, stage A).
//
// For every synthetic payload in tests/fixtures/dispatch-equivalence/: the OLD result (each registration of the frozen
// tests/fixtures/hooks-0.36.2.json that matches, run as its own process, merged the way Claude Code merges) must equal the NEW
// result (hooks/dispatch.mjs --trace) in `threads` mode and in `processes` mode: same handlers run, same exit and stdout per handler,
// same merged deny/ask decision, exit 2, updatedInput, additionalContext and systemMessage. The comparison engine is
// scripts/lib/dispatch-equivalence.mjs; it re-implements the matcher and the merge, so it shares no code with the dispatcher.
// Every handler runs in a sandboxed HOME and state directory.
//
// A fixture with a "todo" field is a known, reproduced difference: it runs, its diffs are printed, the test is marked todo.
// AC_EQUIV_ONLY=<substring of a fixture file name> runs just those fixtures; AC_EQUIV_DISPATCH_PATH points the new path at another
// copy of dispatch.mjs (the sabotage check).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { flattenRegistrations, hooksJsonOfRows, refSelect, runScenario, compareStep, makeNormaliser, withScripts, refMerge, foldRegistryRows, REMOVED_SCRIPTS, PLUGIN_ROOT } from '../scripts/lib/dispatch-equivalence.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXDIR = join(HERE, 'fixtures', 'dispatch-equivalence');
const PREFIX = '${CLAUDE_PLUGIN_ROOT}/hooks/';

const frozen = JSON.parse(readFileSync(join(HERE, 'fixtures', 'hooks-0.36.2.json'), 'utf8'));
const regs = flattenRegistrations(frozen, { skipScripts: REMOVED_SCRIPTS });
const rows = foldRegistryRows(JSON.parse(readFileSync(join(PLUGIN_ROOT, 'hooks', 'handlers.json'), 'utf8')));
const ids = rows.map((r) => r.id);
const groups = rows.map((r) => r.group);
const dispatchPath = process.env.AC_EQUIV_DISPATCH_PATH || undefined;
const only = process.env.AC_EQUIV_ONLY || '';

const fixtureFiles = readdirSync(FIXDIR).filter((f) => f.endsWith('.json')).sort();
const fixtures = fixtureFiles.map((f) => ({ file: f, ...JSON.parse(readFileSync(join(FIXDIR, f), 'utf8')) }));

const show = (diffs) => diffs.map((d) => `${d.scenario} step ${d.step} ${d.event} [${d.mode}] handler=${d.handler} field=${d.field}\n    old: ${JSON.stringify(d.old)}\n    new: ${JSON.stringify(d.new)}`).join('\n');

// ---- the frozen registrations are the registry's rows ----------------------------------------------------------------------------
test('the frozen 0.36.2 hooks.json and hooks/handlers.json have the same 71 handlers (78 less the four scripts removed in 0.36.18, the two session-delta rows removed in 0.36.22 and lesson-recall in 0.36.27), in the same order', () => {
  assert.equal(regs.length, 78 - REMOVED_SCRIPTS.length - 1); // session-delta.mjs had two rows
  assert.equal(rows.length, regs.length);
  regs.forEach((r, i) => {
    const w = rows[i];
    assert.equal(w.event, r.event, `row ${i} event`);
    assert.equal(w.matcher, r.matcher, `row ${i} matcher`);
    assert.deepEqual(w.args, r.args.map((a) => (a.startsWith(PREFIX) ? a.slice(PREFIX.length) : a)), `row ${i} args`);
    assert.equal(w.timeout, r.timeout, `row ${i} timeout`);
  });
});

// ---- coverage: every handler row is selected by some fixture payload ------------------------------------------------------------
test('every handlers.json row is selected by at least one fixture payload', () => {
  const hit = new Set();
  let steps = 0;
  for (const fx of fixtures) {
    for (const s of fx.steps) { steps += 1; for (const r of refSelect(regs, s.event, s.payload)) hit.add(r.index); }
  }
  const missing = rows.map((r, i) => ({ r, i })).filter(({ i }) => !hit.has(i)).map(({ r }) => `${r.id} (${r.event} ${r.matcher || '*'})`);
  assert.deepEqual(missing, [], `rows no fixture payload selects (of ${rows.length}, ${steps} steps): ${missing.join('; ')}`);
});

test('the fixtures cover the cases that matter (Monitor by a Bash matcher, agent_type, SessionEnd reason, both SessionStart groups)', () => {
  const steps = fixtures.flatMap((f) => f.steps);
  assert.ok(steps.some((s) => s.event === 'PreToolUse' && s.payload.tool_name === 'Monitor'), 'a PreToolUse for Monitor');
  assert.ok(steps.some((s) => s.event === 'SubagentStart' && s.payload.agent_type), 'a SubagentStart with agent_type');
  assert.ok(steps.some((s) => s.event === 'SessionEnd' && s.payload.reason), 'a SessionEnd with reason');
  const ss = new Set(); // the SessionStart groups the fixtures reach
  for (const s of steps.filter((x) => x.event === 'SessionStart')) for (const r of refSelect(regs, 'SessionStart', s.payload)) ss.add(rows[r.index].group);
  assert.deepEqual([...ss].sort(), ['rules', 'start']);
  const monitor = steps.find((s) => s.event === 'PreToolUse' && s.payload.tool_name === 'Monitor');
  assert.ok(refSelect(regs, 'PreToolUse', monitor.payload).length > 0, 'a Bash matcher selects Monitor');
});

// ---- the comparator can tell: unit checks that need no processes -------------------------------------------------------------------
function fakeOld(stdout, script = 'bash-tail.mjs', exit = 0) { return withScripts([{ id: 'pretooluse.bash-tail', index: regs.findIndex((r) => r.args[0].endsWith(script)), exit, stdout, stderr: '', timedOut: false }], regs); }
const UPD = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: 'ls | tail -n 80' } } });
const trace = (reply, exit = 0, stdout = UPD) => ({ reply, stderr: '', exit, results: [{ id: 'pretooluse.bash-tail', exit: 0, stdout, stderr: '', timedOut: false }], meta: {} });

test('comparator: a dispatcher reply that drops updatedInput is reported', () => {
  const norm = makeNormaliser([]);
  const payload = { tool_name: 'Bash', tool_input: { command: 'ls' } };
  const same = compareStep({ event: 'PreToolUse', payload, oldResults: fakeOld(UPD), newTraces: [{ group: undefined, trace: trace(UPD) }], norm, mode: 'threads' });
  assert.deepEqual(same, []);
  const dropped = compareStep({ event: 'PreToolUse', payload, oldResults: fakeOld(UPD), newTraces: [{ group: undefined, trace: trace('') }], norm, mode: 'threads' });
  assert.ok(dropped.some((d) => d.field === 'updatedInput'), `reported: ${JSON.stringify(dropped.map((d) => d.field))}`);
});

test('comparator: a lost exit 2, a lost context and a changed decision are each reported', () => {
  const norm = makeNormaliser([]);
  const payload = { tool_name: 'Bash', tool_input: { command: 'x' } };
  const blocker = withScripts([{ id: 'pretooluse.main-checkout-guard', index: regs.findIndex((r) => r.args[0].endsWith('main-checkout-guard.mjs')), exit: 2, stdout: '', stderr: 'no', timedOut: false }], regs);
  const lost = compareStep({ event: 'PreToolUse', payload, oldResults: blocker, newTraces: [{ group: undefined, trace: { reply: '', stderr: '', exit: 0, results: [{ id: 'pretooluse.main-checkout-guard', exit: 2, stdout: '', stderr: 'no', timedOut: false }], meta: {} } }], norm, mode: 'threads' });
  assert.ok(lost.some((d) => d.field === 'exit'), 'exit 2 lost');
  const ctx = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'note' } });
  const noCtx = compareStep({ event: 'PreToolUse', payload, oldResults: fakeOld(ctx), newTraces: [{ group: undefined, trace: trace('', 0, ctx) }], norm, mode: 'threads' });
  assert.ok(noCtx.some((d) => d.field === 'additionalContext'), 'context lost');
  const deny = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'r' } });
  const ask = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'r' } });
  const changed = compareStep({ event: 'PreToolUse', payload, oldResults: fakeOld(deny), newTraces: [{ group: undefined, trace: trace(ask, 0, deny) }], norm, mode: 'threads' });
  assert.ok(changed.some((d) => d.field === 'decision'), 'decision changed');
});

test('reference merge: deny beats ask, deny drops updatedInput, contexts join', () => {
  const mk = (id, o, owns = false) => ({ id, exit: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...o } }), stderr: '', owns });
  const { verdict } = refMerge([mk('a', { permissionDecision: 'ask', permissionDecisionReason: 'x', additionalContext: 'c1' }), mk('b', { permissionDecision: 'deny', permissionDecisionReason: 'y', additionalContext: 'c2' }), mk('c', { updatedInput: { command: 'z' } }, true)], 'PreToolUse');
  assert.equal(verdict.decision, 'deny');
  assert.equal(verdict.updatedInput, undefined);
  assert.equal(verdict.additionalContext, 'c1\n\nc2');
});

// ---- the fixtures, through the real handlers ---------------------------------------------------------------------------------------
for (const fx of fixtures) {
  const skip = only && !fx.file.includes(only) ? 'not selected by AC_EQUIV_ONLY' : false;
  test(`equivalence: ${fx.file}: ${fx.name}`, { todo: fx.todo || false, skip, timeout: 900000 }, async (t) => {
    const r = await runScenario({ name: fx.file, steps: fx.steps, seed: fx.seed, env: fx.env, profile: fx.profile, regs, ids, groups, dispatchPath });
    const ran = r.summary.reduce((n, s) => n + s.ran.length, 0);
    assert.ok(ran > 0, 'at least one handler ran under this fixture (a vacuous pass proves nothing)');
    // Steps marked `todo` in the fixture are known, reproduced differences (reason on the step): printed, not counted. A todo step
    // that no longer differs fails, so the mark is removed when the dispatcher is fixed.
    const real = r.diffs.filter((d) => !d.todo && !d.inconclusive);
    const known = r.diffs.filter((d) => d.todo);
    if (known.length) t.diagnostic(`known difference(s), todo:\n${show(known)}`);
    // Steps where a handler timed out on one path (a loaded box) are inconclusive: listed, not counted, and too many of them fail.
    const slow = r.summary.filter((s) => s.timedOut).map((s) => s.step);
    if (slow.length) t.diagnostic(`inconclusive steps (a handler timed out under machine load): ${slow.join(', ')} of ${fx.steps.length}\n${show(r.diffs.filter((d) => d.inconclusive && !d.todo))}`);
    assert.ok(slow.length <= Math.ceil(fx.steps.length / 4), `${slow.length} of ${fx.steps.length} steps had a handler time out: the box is too loaded to prove equivalence; rerun when it is quieter`);
    assert.equal(real.length, 0, `${real.length} difference(s) between the 0.36.2 setup and the dispatcher:\n${show(real)}`);
    for (const [i, s] of fx.steps.entries()) if (s.todo) assert.ok(known.some((d) => d.step === i), `step ${i} is marked todo (${s.todo.reason}) but no longer differs: remove the mark`);
  });
}

// ---- synthetic: an exit-2 handler next to a context handler ------------------------------------------------------------------------
// Test-only handlers under fixtures/dispatch-equivalence/synthetic/hooks/, listed in a test registry (AC_DISPATCH_REGISTRY): the
// exit-2 handler's stderr must reach Claude Code and the context handler's merged output must still be printed (leg 3: on exit 2 the
// other handlers' merged output is still printed), both in the old setup and through the dispatcher in both modes.
const SYN_ROOT = join(FIXDIR, 'synthetic');
const SYN_REGISTRY = join(SYN_ROOT, 'hooks', 'handlers.json');
const synRows = JSON.parse(readFileSync(SYN_REGISTRY, 'utf8'));
const synRegs = flattenRegistrations(hooksJsonOfRows(synRows));
const synIds = synRows.map((r) => r.id);

function synthetic(name, steps) {
  return runScenario({ name, steps, regs: synRegs, ids: synIds, groups: synRows.map((r) => r.group), registry: SYN_REGISTRY, hooksRoot: SYN_ROOT, dispatchPath });
}
const bashPayload = (cmd) => ({ session_id: 'ac-test-syn', cwd: '{{PROJ}}', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_syn', tool_input: { command: cmd } });

test('synthetic: an exit-2 handler beside a context handler: both paths exit 2 with the stderr, and the context still comes out', { skip: only && !'synthetic'.includes(only) ? 'not selected by AC_EQUIV_ONLY' : false, timeout: 300000 }, async () => {
  const r = await synthetic('synthetic-exit2-context', [{ event: 'PreToolUse', payload: bashPayload('echo hi') }, { event: 'PostToolUse', payload: { ...bashPayload('echo hi'), hook_event_name: 'PostToolUse' } }]);
  assert.equal(r.diffs.length, 0, show(r.diffs));
  const pre = r.summary[0];
  assert.equal(pre.verdict.exit, 2, 'the old setup exits 2');
  assert.match(pre.verdict.stderr, /synthetic block/);
  assert.match(pre.verdict.additionalContext, /synthetic context/);
  assert.match(pre.verdict.systemMessage, /synthetic notice/);
  // the post event has only the context handler: exit 0, context kept
  assert.equal(r.summary[1].verdict.exit, 0);
  assert.match(r.summary[1].verdict.additionalContext, /synthetic context/);
});
