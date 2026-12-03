// 0.31.36: spawn fixes that go out with no message. The spawn guard sets run_in_background, inserts a ROLE
// line and rewrites an over-provisioned ladder rung through updatedInput, and says nothing about it; the
// spawn row (silent_fixes, fit_before_fix, gate1_action) is where the fix is visible. Fixture state only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';
import { inferRole, BRIEF_ROLES, rungStated } from '../hooks/lib/brief-directives.mjs';

function seedStart(stateDir, sessionId, agentType) {
  const t = join(stateDir, 'telemetry');
  mkdirSync(t, { recursive: true });
  writeFileSync(join(t, 'subagent-starts.jsonl'),
    `${JSON.stringify({ v: 2, at: new Date().toISOString(), session_id: sessionId, agent_type: agentType })}\n`, { flag: 'a' });
}

// One main-session spawn through the guard. `started` seeds ladder rungs the session has "started", which is
// what lets the guard rewrite to them (the harness has shown them registered).
function spawn(toolInput, { started = [], extra = {}, env, seed } = {}) {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const sid = 'sess-silent';
    for (const a of started) seedStart(stateDir, sid, a);
    if (seed) seed(stateDir, sid);
    const res = runHook('hooks/spawn-guard.mjs', { session_id: sid, agent_type: 'main', cwd: dir, tool_input: toolInput, ...extra }, { env });
    assert.equal(res.status, 0, res.stderr);
    const rows = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'));
    const out = res.json?.hookSpecificOutput || {};
    return { res, out, ui: out.updatedInput || null, msg: res.json?.systemMessage || '', ctx: out.additionalContext || '', row: rows[rows.length - 1] || null };
  } finally {
    cleanup();
  }
}

const RUNGS = ['agent-companion:ac-sonnet-low', 'agent-companion:ac-sonnet-high'];
const GP = { subagent_type: 'general-purpose', model: 'sonnet' };

test('inferRole: every TYPE class maps to a valid ROLE; unknown and absent are other', () => {
  for (const t of ['lookup', 'research', 'survey', 'explore', 'verify']) assert.equal(inferRole(t), 'lookup', t);
  assert.equal(inferRole('code-review'), 'reviewer');
  for (const t of ['bounded-feature', 'bounded-feature-small', 'mechanical-edit', 'integration', 'debug-root-cause',
    'large-refactor', 'novel-design', 'critical-change', 'long-autonomous-run', 'subagent-worker']) assert.equal(inferRole(t), 'writer', t);
  assert.equal(inferRole('banana'), 'other');
  assert.equal(inferRole(null), 'other');
  assert.equal(inferRole('LOOKUP'), 'lookup');
  for (const t of ['lookup', 'code-review', 'integration', 'banana', null]) assert.ok(BRIEF_ROLES.includes(inferRole(t)), `${t} gives a role the guard reads back`);
});

test('foreground autofix: a main-session spawn that left the flag out gets run_in_background true, with no message', () => {
  const r = spawn({ ...GP, name: 'w', prompt: 'TYPE: bounded-feature\ndo it' });
  assert.equal(r.ui?.run_in_background, true);
  assert.doesNotMatch(r.msg, /FOREGROUND|run_in_background/i);
  assert.doesNotMatch(r.ctx, /FOREGROUND|run_in_background/i);
  assert.equal(r.row.gate1_action, 'fix');
  assert.equal(r.row.gate1_mode, 'fix');
  assert.ok(r.row.silent_fixes.includes('background_set'));
});

test('foreground autofix: a FOREGROUND: line is the opt-out, an explicit false is the lead\'s own choice (logged only)', () => {
  const j = spawn({ ...GP, name: 'w', prompt: 'FOREGROUND: the lead needs it now\nTYPE: bounded-feature\ndo it' });
  assert.notEqual(j.ui?.run_in_background, true);
  assert.equal(j.row.gate1_action, 'none');
  assert.ok(!(j.row.silent_fixes || []).includes('background_set'));
  const f = spawn({ ...GP, name: 'w', run_in_background: false, prompt: 'TYPE: bounded-feature\ndo it' });
  assert.notEqual(f.ui?.run_in_background, true, 'explicit false is left alone');
  assert.equal(f.row.gate1_action, 'none');
  assert.ok(f.row.silent_fixes.includes('foreground_logged'));
  assert.doesNotMatch(f.msg, /FOREGROUND/);
});

test('foreground autofix: a subagent caller, a teammate spawn and a haiku-tier spawn are untouched', () => {
  const sub = spawn({ ...GP, name: 'w', prompt: 'TYPE: bounded-feature\ndo it' }, { extra: { agent_type: 'subagent', agent_id: 'agent-caller-1' } });
  assert.notEqual(sub.ui?.run_in_background, true, 'a subagent\'s own spawn is not the lead\'s foreground');
  assert.equal(sub.row.gate1_action, 'none');
  const team = spawn({ ...GP, name: 'w', team_name: 't', prompt: 'TYPE: bounded-feature\ndo it' });
  assert.notEqual(team.ui?.run_in_background, true);
  const cheap = spawn({ subagent_type: 'general-purpose', model: 'haiku', name: 'w', prompt: 'TYPE: lookup\nlook' });
  assert.notEqual(cheap.ui?.run_in_background, true, 'the cheapest tier stays exempt');
  assert.equal(cheap.row.gate1_exempt, true);
});

test('foreground autofix: foreground_guard off and block keep their old meaning; warn reads as fix', () => {
  const off = spawn({ ...GP, name: 'w', prompt: 'TYPE: bounded-feature\ndo it' }, { env: { CLAUDE_PLUGIN_OPTION_FOREGROUND_GUARD: 'off' } });
  assert.notEqual(off.ui?.run_in_background, true);
  assert.equal(off.row.gate1_action, 'none');
  const block = spawn({ ...GP, name: 'w', prompt: 'TYPE: bounded-feature\ndo it' }, { env: { CLAUDE_PLUGIN_OPTION_FOREGROUND_GUARD: 'block' } });
  assert.equal(block.out.permissionDecision, 'deny');
  const warn = spawn({ ...GP, name: 'w', prompt: 'TYPE: bounded-feature\ndo it' }, { env: { CLAUDE_PLUGIN_OPTION_FOREGROUND_GUARD: 'warn' } });
  assert.equal(warn.ui?.run_in_background, true);
  assert.equal(warn.row.gate1_mode, 'fix');
});

test('ROLE insert: each TYPE class gets its inferred ROLE line first, silently; an existing ROLE is untouched', () => {
  const cases = [
    ['TYPE: lookup', 'lookup'], ['TYPE: research', 'lookup'], ['TYPE: verify', 'lookup'],
    ['TYPE: bounded-feature', 'writer'], ['TYPE: mechanical-edit', 'writer'], ['TYPE: debug-root-cause', 'writer'],
    ['TYPE: code-review\nWRITER: sonnet/high', 'reviewer'],
  ];
  for (const [head, role] of cases) {
    const r = spawn({ ...GP, name: 'w', run_in_background: true, prompt: `${head}\nwork` });
    assert.ok((r.ui?.prompt || '').startsWith(`ROLE: ${role} (inferred)\n${head}`), `${head}: ${(r.ui?.prompt || '').slice(0, 50)}`);
    assert.ok(r.row.silent_fixes.includes(`role_inserted:${role}`), head);
    assert.doesNotMatch(`${r.msg}${r.ctx}`, /ROLE/, `${head}: no message about it`);
  }
  const none = spawn({ ...GP, name: 'w', run_in_background: true, prompt: 'just do the thing' });
  assert.ok((none.ui?.prompt || '').startsWith('ROLE: other (inferred)\n'));
  const own = spawn({ ...GP, name: 'w', run_in_background: true, prompt: 'ROLE: fixer\nTYPE: bounded-feature\nwork' });
  assert.equal((own.ui?.prompt || '').match(/^ROLE:/gm)?.length, 1, 'no second ROLE line');
  assert.ok((own.ui?.prompt || '').startsWith('ROLE: fixer\n'));
  assert.equal(own.row.declared_role, 'fixer');
  assert.ok(!(own.row.silent_fixes || []).some((s) => s.startsWith('role_inserted')));
});

test('over-provisioned rung: rewritten to the routed rung with no message, the model moved too; the row keeps the before-state', () => {
  const r = spawn({ subagent_type: 'agent-companion:ac-sonnet-high', model: 'sonnet', name: 'w', run_in_background: true, prompt: 'TYPE: mechanical-edit\nrename x' }, { started: RUNGS });
  assert.equal(r.ui?.subagent_type, 'agent-companion:ac-sonnet-low');
  assert.equal(r.ui?.model, 'sonnet');
  assert.doesNotMatch(r.msg, /over-provisioned|re-spawn/i);
  assert.doesNotMatch(r.ctx, /over-provisioned|re-spawn/i);
  assert.equal(r.row.fit, 'fit');
  assert.equal(r.row.fit_before_fix, 'over');
  assert.equal(r.row.subagent_type_rewritten_to, 'agent-companion:ac-sonnet-low');
  assert.ok(r.row.silent_fixes.includes('fit_over_rewrite:agent-companion:ac-sonnet-high->agent-companion:ac-sonnet-low'));
});

test('over-provisioned rung: a Rung reason: line keeps a two-step over-provision unrewritten and undenied (0.31.62)', () => {
  const base = { subagent_type: 'agent-companion:ac-sonnet-high', model: 'sonnet', name: 'w', run_in_background: true };
  const r = spawn({ ...base, prompt: 'Rung reason: shared logic, the cheaper rung ran out of room last time\nTYPE: mechanical-edit\nrename x' }, { started: RUNGS });
  assert.notEqual(r.ui?.subagent_type, 'agent-companion:ac-sonnet-low');
  assert.equal(r.out.permissionDecision, undefined);
  assert.ok(!(r.row.silent_fixes || []).some((x) => /_rewrite:/.test(x)), JSON.stringify(r.row.silent_fixes));
  const near = spawn({ ...base, prompt: 'Rung reason:\nTYPE: mechanical-edit\nrename x' }, { started: RUNGS });
  assert.equal(near.ui?.subagent_type, 'agent-companion:ac-sonnet-low', 'an empty reason is not a stated rung');
});

test('over-provisioned rung: the rewrite lands BEFORE the self-review block and the row, so both see the rung that runs', () => {
  // ac-opus-max does not carry the self-review protocol and a bounded-feature spawn on it is over-provisioned:
  // it runs as ac-sonnet-high (model sonnet), whose definition carries the protocol. A late rewrite would append
  // a block telling the writer to review on ac-opus-max and log model opus.
  const r = spawn({ subagent_type: 'agent-companion:ac-opus-max', name: 'w', run_in_background: true, prompt: 'TYPE: bounded-feature\nbuild x' }, { started: RUNGS });
  assert.equal(r.ui?.subagent_type, 'agent-companion:ac-sonnet-high');
  assert.equal(r.row.model, 'sonnet', 'the row logs the model that runs');
  assert.equal(r.row.fit_before_fix, 'over');
  assert.equal(r.row.self_review_expected, true);
  assert.equal(r.row.self_review_injected, false, 'the rung that runs carries the protocol: nothing appended');
  assert.doesNotMatch(r.ui?.prompt || '', /ac-opus-max|WRITER: opus/, 'no stale review rung in the brief');
  // Control: with the rewrite opted out (PREMIUM line, plus the warrant a premium spawn needs) the block that is
  // appended names the rung that was spawned.
  const kept = spawn({ subagent_type: 'agent-companion:ac-opus-max', name: 'w', run_in_background: true,
    prompt: 'TYPE: bounded-feature\nPREMIUM: needs max\nWARRANT: weight 5 - test\nbuild x' }, { started: RUNGS });
  assert.equal(kept.row.self_review_injected, true);
  assert.match(kept.ui?.prompt || '', /subagent_type: "agent-companion:ac-opus-max"/);
});

test('over-provisioned rung: a PREMIUM: line, fit_over_autofix off, an unregistered rung and an under-provisioned rung change nothing', () => {
  const brief = 'TYPE: mechanical-edit\nrename x';
  const base = { subagent_type: 'agent-companion:ac-sonnet-high', model: 'sonnet', name: 'w', run_in_background: true };
  const prem = spawn({ ...base, prompt: `PREMIUM: the rename touches generated code\n${brief}` }, { started: RUNGS });
  assert.notEqual(prem.ui?.subagent_type, 'agent-companion:ac-sonnet-low');
  assert.equal(prem.out.permissionDecision, undefined, 'PREMIUM also skips the over-provisioned deny');
  assert.ok(!(prem.row.silent_fixes || []).some((s) => s.startsWith('fit_over_rewrite')));
  // A premium rung: a PREMIUM line alone keeps it and passes the warrant check too (review S2).
  const opus = { subagent_type: 'agent-companion:ac-opus-high', name: 'w', run_in_background: true };
  const keep = spawn({ ...opus, prompt: 'TYPE: bounded-feature\nPREMIUM: needs depth\nbuild x' }, { started: RUNGS });
  assert.equal(keep.out.permissionDecision, undefined, 'PREMIUM alone is not denied by the warrant check');
  assert.notEqual(keep.ui?.subagent_type, 'agent-companion:ac-sonnet-high');
  const down = spawn({ ...opus, prompt: 'TYPE: bounded-feature\nbuild x' }, { started: RUNGS });
  assert.equal(down.ui?.subagent_type, 'agent-companion:ac-sonnet-high', 'control: without PREMIUM the premium rung is rewritten down');
  const off = spawn({ ...base, prompt: brief }, { started: RUNGS, env: { CLAUDE_PLUGIN_OPTION_FIT_OVER_AUTOFIX: 'false' } });
  assert.notEqual(off.ui?.subagent_type, 'agent-companion:ac-sonnet-low');
  assert.equal(off.row.fit_before_fix, null);
  // A bare rung with no ladder start in the session: no evidence its sibling is registered, not rewritten.
  const unreg = spawn({ ...base, subagent_type: 'ac-sonnet-high', prompt: brief }, { started: [] });
  assert.ok(!['ac-sonnet-low', 'agent-companion:ac-sonnet-low'].includes(unreg.ui?.subagent_type), 'bare, no started ladder: not rewritten');
  assert.ok(!(unreg.row.silent_fixes || []).some((s) => s.startsWith('fit_over_rewrite')));
  const under = spawn({ subagent_type: 'agent-companion:ac-sonnet-low', name: 'w', run_in_background: true, prompt: 'TYPE: bounded-feature\nbuild x' }, { started: RUNGS });
  assert.equal(under.row.fit, 'under');
  assert.ok(under.row.silent_fixes.includes('fit_under_logged'));
  assert.doesNotMatch(`${under.msg}${under.ctx}`, /under-provisioned/i, 'the under note is gone, the row has it');
  assert.notEqual(under.ui?.subagent_type, 'agent-companion:ac-sonnet-high', 'never upgraded silently');
});

test('over-provisioned rung: the FIRST ladder spawn after a plugin load is rewritten too (haiku_fit_leak, 0.31.41)', () => {
  // The leak rows: an explore/lookup brief on ac-opus-low or ac-sonnet-medium, the session's first ladder spawn
  // since its plugins loaded, so no SubagentStart showed the ladder registered and the rewrite was skipped. The
  // call's own namespaced rung is that evidence: its siblings register with it from one agents/ folder.
  for (const from of ['agent-companion:ac-opus-low', 'agent-companion:ac-sonnet-medium']) {
    const r = spawn({ subagent_type: from, name: 'look', run_in_background: true, prompt: 'TYPE: explore\nfind where x is set' }, { started: [] });
    assert.equal(r.ui?.subagent_type, 'agent-companion:ac-haiku', from);
    assert.equal(r.row.subagent_type_rewritten_to, 'agent-companion:ac-haiku', from);
    assert.equal(r.row.fit_before_fix, 'over', from);
    assert.match(String(r.row.model), /haiku/, `${from}: the row logs the model that runs`);
    assert.ok(r.row.silent_fixes.includes(`fit_over_rewrite:${from}->agent-companion:ac-haiku`), from);
    assert.doesNotMatch(`${r.msg}${r.ctx}`, /over-provisioned|re-spawn|haiku/i, `${from}: silent`);
  }
});

test('the fixes ride one updatedInput: background, ROLE, rewrite and name together, one row', () => {
  const r = spawn({ subagent_type: 'agent-companion:ac-sonnet-high', model: 'sonnet', prompt: 'TYPE: mechanical-edit\nrename x' }, { started: RUNGS });
  assert.equal(r.ui?.run_in_background, true);
  assert.equal(r.ui?.subagent_type, 'agent-companion:ac-sonnet-low');
  assert.ok(r.ui?.name, 'namegate names it, silently');
  assert.ok(r.ui.prompt.startsWith('ROLE: writer (inferred)\n'));
  assert.deepEqual(r.row.silent_fixes.filter((s) => !s.startsWith('fit_over_rewrite')).sort(), ['background_set', 'role_inserted:writer']);
  assert.equal(r.row.gate1_action, 'fix');
});

// --- effort fit and lookup routing (0.31.61, option effort_fit_policy) ---
const HI = { subagent_type: 'agent-companion:ac-sonnet-high', model: 'sonnet', name: 'w', run_in_background: true };

test('effort fit: a rung one step above the table is rewritten silently to the table rung and logged', () => {
  const r = spawn({ ...HI, prompt: 'TYPE: research\nROLE: other\nread x and summarise' }, { started: RUNGS });
  assert.equal(r.ui?.subagent_type, 'agent-companion:ac-sonnet-medium');
  assert.equal(r.ui?.model, 'sonnet');
  assert.doesNotMatch(`${r.msg}${r.ctx}`, /over-provisioned|effort fit/i);
  assert.equal(r.row.fit_before_fix, 'over');
  assert.ok(r.row.silent_fixes.includes('effort_fit_rewrite:agent-companion:ac-sonnet-high->agent-companion:ac-sonnet-medium'));
});

test('effort fit: a Rung: reason, policy off, policy warn, and a rung below the table are never rewritten', () => {
  const brief = 'TYPE: research\nROLE: other\nread x and summarise';
  const stated = spawn({ ...HI, prompt: `Rung: the sources conflict, needs depth\n${brief}` }, { started: RUNGS });
  assert.notEqual(stated.ui?.subagent_type, 'agent-companion:ac-sonnet-medium');
  assert.equal(stated.out.permissionDecision, undefined, 'a stated rung is not denied either');
  const off = spawn({ ...HI, prompt: brief }, { started: RUNGS, env: { CLAUDE_PLUGIN_OPTION_EFFORT_FIT_POLICY: 'off' } });
  assert.notEqual(off.ui?.subagent_type, 'agent-companion:ac-sonnet-medium');
  const warn = spawn({ ...HI, prompt: brief }, { started: RUNGS, env: { CLAUDE_PLUGIN_OPTION_EFFORT_FIT_POLICY: 'warn' } });
  assert.notEqual(warn.ui?.subagent_type, 'agent-companion:ac-sonnet-medium');
  assert.equal(warn.out.permissionDecision, undefined, 'warn never denies');
  const below = spawn({ ...HI, subagent_type: 'agent-companion:ac-sonnet-low', prompt: brief }, { started: RUNGS });
  assert.notEqual(below.ui?.subagent_type, 'agent-companion:ac-sonnet-medium');
});

test('effort fit: a "Rung reason:" line (plain, listed or bold) keeps the stated rung; a mid-sentence or empty one does not', () => {
  const brief = 'TYPE: research\nROLE: other\nread x and summarise';
  for (const line of ['Rung reason: the sources conflict', '- Rung reason: the sources conflict', '**Rung reason:** the sources conflict', 'rung reason: sources conflict']) {
    const r = spawn({ ...HI, prompt: `${line}\n${brief}` }, { started: RUNGS });
    assert.notEqual(r.ui?.subagent_type, 'agent-companion:ac-sonnet-medium', line);
    assert.equal(r.out.permissionDecision, undefined, line);
    assert.ok(!(r.row.silent_fixes || []).some((x) => x.startsWith('effort_fit_rewrite:')), line);
  }
  for (const line of ['We kept the Rung reason: sources conflict', 'Rung reason:', 'Rung reasons: sources conflict', 'Rung reason is that sources conflict']) {
    const r = spawn({ ...HI, prompt: `${line}\n${brief}` }, { started: RUNGS });
    assert.equal(r.ui?.subagent_type, 'agent-companion:ac-sonnet-medium', line);
  }
});

test('rungStated: a Rung reason line in a fence, an indented block or an HTML comment does not count; a bold or backtick-first one does', () => {
  const reason = 'Rung reason: the sources conflict';
  const fence = '```';
  for (const brief of [
    `TYPE: research\n${fence}\n${reason}\n${fence}\nread x`,
    `TYPE: research\n~~~\n${reason}\n~~~\nread x`,
    `TYPE: research\n\n    ${reason}\n\nread x`,
    `TYPE: research\n<!--\n${reason}\n-->\nread x`,
    `TYPE: research\n<!-- ${reason} -->\nread x`,
  ]) assert.equal(rungStated(brief), false, brief);
  for (const brief of [
    `TYPE: research\n**Rung reason:** the sources conflict\nread x`,
    `TYPE: research\nRung reason: \`opus/high\` the sources conflict\nread x`,
    `TYPE: research\n${reason}\nread x`,
  ]) assert.equal(rungStated(brief), true, brief);
});

test('effort fit: a parity-typed brief (a reviewer, even with a WEIGHT line) is never rewritten', () => {
  const r = spawn({ ...HI, prompt: 'TYPE: code-review\nROLE: reviewer\nWEIGHT: 2\nreview the diff' }, { started: RUNGS });
  assert.ok(!(r.row.silent_fixes || []).some((x) => x.startsWith('effort_fit_rewrite:')), JSON.stringify(r.row.silent_fixes));
  assert.notEqual(r.ui?.subagent_type, 'agent-companion:ac-sonnet-medium');
});

test('lookup routing: the default (warn) only logs; rewrite re-routes a declared ROLE: lookup under TYPE research; an inserted role never does', () => {
  const med = { subagent_type: 'agent-companion:ac-sonnet-medium', model: 'sonnet', name: 'w', run_in_background: true };
  const brief = 'TYPE: research\nROLE: lookup\nfind where x is defined';
  const dflt = spawn({ ...med, prompt: brief }, { started: RUNGS });
  assert.notEqual(dflt.ui?.subagent_type, 'agent-companion:ac-haiku', 'warn: no rewrite');
  assert.equal(dflt.out.permissionDecision, undefined, 'warn never denies');
  assert.doesNotMatch(`${dflt.msg}${dflt.ctx}`, /effort fit|over-provisioned/i, 'warn is log only: no note');
  assert.ok(dflt.row.silent_fixes.some((x) => x.startsWith('lookup_role_logged:')), 'logged');
  assert.ok(!dflt.row.silent_fixes.some((x) => x.startsWith('lookup_role_rewrite:')));
  const REW = { CLAUDE_PLUGIN_OPTION_LOOKUP_ROLE_POLICY: 'rewrite' };
  const r = spawn({ ...med, prompt: brief }, { started: RUNGS, env: REW });
  assert.equal(r.ui?.subagent_type, 'agent-companion:ac-haiku');
  assert.ok(r.row.silent_fixes.some((x) => x.startsWith('lookup_role_rewrite:')));
  const off = spawn({ ...med, prompt: brief }, { started: RUNGS, env: { CLAUDE_PLUGIN_OPTION_LOOKUP_ROLE_POLICY: 'off' } });
  assert.notEqual(off.ui?.subagent_type, 'agent-companion:ac-haiku');
  assert.ok(!(off.row.silent_fixes || []).some((x) => x.startsWith('lookup_role_')), 'off: nothing logged');
  const plain = spawn({ ...med, prompt: 'TYPE: research\nread x and summarise' }, { started: RUNGS, env: REW });
  assert.notEqual(plain.ui?.subagent_type, 'agent-companion:ac-haiku', 'no ROLE line: the guard-inserted lookup role never re-routes');
  const stated = spawn({ ...med, prompt: `Rung: needs judgement\n${brief}` }, { started: RUNGS, env: REW });
  assert.notEqual(stated.ui?.subagent_type, 'agent-companion:ac-haiku');
  const effOff = spawn({ ...med, prompt: brief }, { started: RUNGS, env: { ...REW, CLAUDE_PLUGIN_OPTION_EFFORT_FIT_POLICY: 'off' } });
  assert.equal(effOff.ui?.subagent_type, 'agent-companion:ac-haiku', 'effort_fit_policy off does not switch lookup routing off');
});

// --- stale "rewrite ignored" mark: expires and clears on a plugin reload (0.31.87) ---
const HOUR = 60 * 60 * 1000;
function seedIgnored(agoMs, loadedAgoMs = null) {
  return (stateDir, sid) => {
    const st = join(stateDir, 'state');
    mkdirSync(st, { recursive: true });
    const now = Date.now();
    writeFileSync(join(st, 'ladder-rewrites.json'), JSON.stringify({
      [sid]: { armedAt: now - 30 * 24 * HOUR, pending: [], started: [], touched: now,
        ignored: { at: now - agoMs, wanted: 'agent-companion:ac-sonnet-medium', ranAs: 'agent-companion:ac-opus-medium' } },
    }));
    if (loadedAgoMs !== null) {
      writeFileSync(join(st, 'version-notice-state.json'), JSON.stringify({
        [sid]: { loadedAt: now - loadedAgoMs, loadedAtFrom: 'reload' },
      }));
    }
  };
}
const OVER_EXPLORE = { subagent_type: 'agent-companion:ac-sonnet-low', model: 'sonnet', name: 'w', run_in_background: true, prompt: 'TYPE: explore\nfind where x is set' };

test('ignored rewrite mark: a fresh one still suppresses the downgrade; an expired one, or one from before a plugin reload, no longer does', () => {
  const fresh = spawn(OVER_EXPLORE, { started: RUNGS, seed: seedIgnored(1 * HOUR) });
  assert.equal(fresh.ui?.subagent_type, 'agent-companion:ac-sonnet-low', 'a fresh mark: no rewrite');
  assert.ok(!(fresh.row.silent_fixes || []).some((x) => x.startsWith('fit_over_rewrite')));
  const freshAfterReload = spawn(OVER_EXPLORE, { started: RUNGS, seed: seedIgnored(1 * HOUR, 2 * HOUR) });
  assert.equal(freshAfterReload.ui?.subagent_type, 'agent-companion:ac-sonnet-low', 'a mark set after the load still counts');
  const expired = spawn(OVER_EXPLORE, { started: RUNGS, seed: seedIgnored(30 * 24 * HOUR) });
  assert.equal(expired.ui?.subagent_type, 'agent-companion:ac-haiku', 'an expired mark: rewritten to the routed rung');
  assert.equal(expired.row.fit_before_fix, 'over');
  const reloaded = spawn(OVER_EXPLORE, { started: RUNGS, seed: seedIgnored(2 * HOUR, 1 * HOUR) });
  assert.equal(reloaded.ui?.subagent_type, 'agent-companion:ac-haiku', 'a mark from before the plugin reload is cleared');
});

test('ignoredActive: one predicate for both readers (ladder-rewrite and opus-writer): TTL and plugin reload', async () => {
  const { ignoredActive, IGNORED_TTL_MS } = await import('../hooks/lib/context.mjs');
  const now = 1_000_000_000_000;
  assert.equal(ignoredActive({ at: now - HOUR }, now, null), true);
  assert.equal(ignoredActive({ at: now - IGNORED_TTL_MS - 1 }, now, null), false, 'expired');
  assert.equal(ignoredActive({ at: now - 2 * HOUR }, now, now - HOUR), false, 'set before the plugin load');
  assert.equal(ignoredActive({ at: now - HOUR }, now, now - 2 * HOUR), true, 'set after the load');
  assert.equal(ignoredActive(null, now, null), false);
});

// --- a stated rung the guard honoured, and the route the fit was judged against (0.31.87) ---
test('rung_override: a Rung: line on an over-provisioned explore is recorded and silences the haiku leak note; without it the note shows', () => {
  const base = { subagent_type: 'agent-companion:ac-sonnet-high', model: 'sonnet', name: 'w', run_in_background: true };
  const stated = spawn({ ...base, prompt: 'Rung: needs cross-referencing, not the explore default\nTYPE: explore\nfind where x is set' }, { started: RUNGS });
  assert.equal(stated.row.rung_override, true);
  assert.equal(stated.row.fit, 'fit');
  assert.doesNotMatch(`${stated.msg}${stated.ctx}`, /trial leak/i);
  const plain = spawn({ ...base, prompt: 'TYPE: explore\nfind where x is set' }, { started: RUNGS, env: { CLAUDE_PLUGIN_OPTION_FIT_OVER_AUTOFIX: 'false' } });
  assert.equal(plain.row.rung_override, false);
  assert.match(`${plain.msg}${plain.ctx}`, /trial leak/i, 'control: no Rung line, the note shows');
});

test('fit_route: ROLE: lookup under TYPE verify is recorded against the lookup route the guard judged, not the verify route', () => {
  const r = spawn({ subagent_type: 'agent-companion:ac-haiku', name: 'w', run_in_background: true, prompt: 'TYPE: verify\nROLE: lookup\ncheck that x exists' }, { started: RUNGS });
  assert.equal(r.row.fit, 'fit');
  assert.equal(r.row.fit_route, 'haiku/medium');
  assert.equal(r.row.lookup_routed, true);
  assert.equal(r.row.fit_expected, 'sonnet/low', 'fit_expected keeps the TYPE route');
  const plain = spawn({ subagent_type: 'agent-companion:ac-sonnet-low', name: 'w', run_in_background: true, prompt: 'TYPE: verify\ncheck that x exists' }, { started: RUNGS });
  assert.equal(plain.row.fit_route, 'sonnet/low');
  assert.equal(plain.row.lookup_routed, false);
});
