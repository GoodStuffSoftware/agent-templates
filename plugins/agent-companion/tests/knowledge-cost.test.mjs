// knowledge-cost: baseline and projection of rule-delivery cost, on synthetic transcripts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runScript } from './helpers.mjs';
import { telemetryDir, stateDir } from '../hooks/lib/context.mjs';
import {
  parseWindow, injectionUnits, denyUnits, channelOf, spawnSuffixChars, contextAt,
  baseline, project, DEFAULTS, scanFile,
} from '../scripts/lib/knowledge-cost.mjs';

const T0 = Date.now() - 3_600_000;
const at = (n) => new Date(T0 + n * 60e3).toISOString();
const asst = (n, id, ctx) => JSON.stringify({
  type: 'assistant', timestamp: at(n),
  message: { id, model: 'm', usage: { input_tokens: 10, cache_creation_input_tokens: ctx - 10, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0 } } },
});
const hook = (n, hookName, text) => JSON.stringify({
  type: 'attachment', timestamp: at(n), attachment: { type: 'hook_additional_context', hookName, hookEvent: hookName.split(':')[0], content: [text] },
});
const RULE_HEAD = '\n\n[agent-companion: standing rules]\n- ';
const rules = (chars) => RULE_HEAD + "x".repeat(chars - RULE_HEAD.length);

function build(fx) {
  const root = join(fx.dir, 'projects');
  const proj = join(root, 'proj-a');
  mkdirSync(join(proj, 'sess1', 'subagents'), { recursive: true });
  const lead = [
    hook(0, 'SessionStart', rules(2400)),
    asst(1, 'msg_1', 1000),
    asst(2, 'msg_2', 2000),
    hook(3, 'UserPromptSubmit', rules(480)),
    hook(3, 'UserPromptSubmit', '[other-plugin] not ours'),
    asst(4, 'msg_3', 3000),
    asst(4, 'msg_3', 3000), // same message id on a second content line: one turn
    asst(5, 'msg_4', 4000),
  ];
  writeFileSync(join(proj, 'sess1.jsonl'), lead.join('\n') + '\n');
  const HEAD = '[agent-companion: reporting contract]\n';
  const brief = `TYPE: x\n\nDo the thing.\n\n${HEAD}${'y'.repeat(2400 - HEAD.length)}`;
  const worker = [
    JSON.stringify({ type: 'user', timestamp: at(1), message: { role: 'user', content: brief } }),
    asst(2, 'msg_w1', 500), asst(3, 'msg_w2', 600),
  ];
  writeFileSync(join(proj, 'sess1', 'subagents', 'agent-aaa.jsonl'), worker.join('\n') + '\n');
  return root;
}

test('pure helpers', () => {
  assert.equal(Math.round(parseWindow('14d').days), 14);
  assert.throws(() => parseWindow('soon'));
  assert.equal(injectionUnits(100, 3), 100 * (1.25 + 0.3));
  assert.equal(denyUnits(1000), 100);
  assert.equal(channelOf('SessionStart:compact', rules(100)), 'session-start');
  assert.equal(channelOf('UserPromptSubmit', rules(100)), 'prompt');
  assert.equal(channelOf('UserPromptSubmit', '[agent-companion: delta]\nx'), 'delta');
  assert.equal(channelOf('UserPromptSubmit', '[other-plugin] x'), null);
  assert.equal(channelOf('PreToolUse:Bash', rules(100)), null);
  assert.equal(spawnSuffixChars('brief\n\n[agent-companion: a]\nbody'), '[agent-companion: a]\nbody'.length);
  assert.equal(spawnSuffixChars('no marker'), 0);
  assert.equal(contextAt([{ ts: 10, ctx: 1 }, { ts: 20, ctx: 2 }], 15), 1);
  assert.equal(contextAt([{ ts: 10, ctx: 1 }], 5), null);
});

test('baseline: lead and worker cost, deny turn, file written', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    writeFileSync(join(telemetryDir(), 'denials.jsonl'), [
      { at: at(2.5), session_id: 'sess1', outcome: 'deny', guard: 'fit' },        // lead, after turn 2 (ctx 2000)
      { at: at(2.5), session_id: 'sess1', outcome: 'warn', guard: 'fit' },        // not a deny
      { at: at(3.5), session_id: 'sess1', agent_id: 'aaa', outcome: 'deny' },     // worker, after turn 2 (ctx 600)
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');

    const r = await baseline({ since: '1d', root });
    const c = DEFAULTS;
    // lead: 4 turns. start 2400 chars at turn 0 carried 4 turns; prompt 480 chars after 2 turns, 2 left.
    const start = (2400 / c.charsPerToken) * (c.writeWeight + 4 * c.readWeight);
    const prompt = (480 / c.charsPerToken) * (c.writeWeight + 2 * c.readWeight);
    const leadDeny = 2000 * c.readWeight;
    assert.equal(r.lead.sessions, 1);
    assert.equal(r.lead.median, Math.round(start + prompt + leadDeny));
    assert.equal(r.channels['session-start'].chars, 2400);
    assert.equal(r.channels.prompt.n, 1);
    // worker: suffix 2400 chars, 2 turns.
    const suffix = (2400 / c.charsPerToken) * (c.writeWeight + 2 * c.readWeight);
    assert.equal(r.worker.sessions, 1);
    assert.equal(r.worker.median, Math.round(suffix + 600 * c.readWeight));
    assert.equal(r.channels.spawn.chars, 2400);
    assert.equal(r.deny_turns, 2);
    assert.equal(r.weekly_total_units, Math.round(r.window_total_units * 7 / 1));

    const file = join(stateDir(), 'knowledge-baseline.json');
    assert.ok(existsSync(file));
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).kind, 'knowledge-baseline');
    assert.ok(r.assumptions.length > 3);
  } finally { fx.cleanup(); }
});

test('baseline: empty root gives zero sessions, no crash', async () => {
  const fx = makeFixture();
  try {
    const r = await baseline({ since: '14d', root: join(fx.dir, 'none'), write: false });
    assert.equal(r.lead.sessions, 0);
    assert.equal(r.lead.median, null);
    assert.equal(r.weekly_total_units, 0);
  } finally { fx.cleanup(); }
});

test('project: absent fires file is reported, present file projects and compares', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    const none = await project({ since: '1d', root });
    assert.equal(none.available, false);

    const fires = [
      { ts: at(0), session: 'sess1', trigger: 'session-start', action: 'inject', chars: 600, would_deny: false },
      { ts: at(2.5), session: 'sess1', trigger: 'before-tool', action: 'deny', chars: 300, would_deny: true },
      { ts: at(2.6), session: 'sess1', trigger: 'before-tool', action: 'deny', chars: 300, would_deny: true },
      { ts: at(2.7), session: 'sess1', trigger: 'before-tool', action: 'deny', chars: 300, would_deny: true },
      { ts: at(2.8), session: 'sess1', trigger: 'before-tool', action: 'deny', chars: 300, would_deny: true },
      { ts: at(3), session: 'sess1', agent: 'aaa', trigger: 'spawn', action: 'inject', chars: 240 },
    ];
    writeFileSync(join(telemetryDir(), 'knowledge-fires.jsonl'), fires.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const p = await project({ since: '1d', root, suppressTexts: [], staticAdds: { lead_chars: 0, worker_chars: 0 } });
    assert.equal(p.available, true);
    assert.equal(p.fire_rows, 6);
    assert.equal(p.denies_over_cap_injected_instead, 1); // fourth deny: cap is 3
    assert.equal(p.lead.deny_turns_per_session, 3);
    assert.equal(p.sessions_compared, 2); // the lead and the worker of build()
    assert.ok(p.vs_baseline);
    assert.equal(p.vs_baseline.at_or_below, false); // nothing is taken out and the fires add cost: dearer than today
  } finally { fx.cleanup(); }
});

// Section H, like for like: baseline and projection are measured over the same sessions, and the projection takes out
// only the rules an active record replaces. `suppressTexts` is the text of those rules, as the store reports it.
test('project gate: knowledge cheaper than the legacy delivery passes, in one fixture over the same sessions', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx); // lead: 2400-char start block + 480-char prompt block, 4 turns; worker: 2400-char suffix
    writeFileSync(join(telemetryDir(), 'knowledge-fires.jsonl'), [
      { ts: at(0), session: 'sess1', trigger: 'session-start', chars: 300, would_deny: false },
      { ts: at(3), session: 'sess1', agent: 'aaa', trigger: 'spawn', chars: 120 },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    // The start block holds 'x' * 2300 after its header; the worker suffix 'y' * 2000 or so. Both are replaced rules.
    const p = await project({ since: '1d', root, suppressTexts: ['x'.repeat(2000), 'y'.repeat(2000)], staticAdds: { lead_chars: 500, worker_chars: 80 } });
    assert.equal(p.vs_baseline.at_or_below, true);
    assert.ok(p.lead.median < p.vs_baseline.lead_median.baseline);
    assert.ok(p.worker.median < p.vs_baseline.worker_median.baseline);
    assert.ok(p.lead.p90 <= p.vs_baseline.lead_p90.baseline);
    assert.equal(p.sessions_compared, 2);
    // The same session counts on both sides, so the lead baseline equals the stand-alone baseline for it.
    const b = await baseline({ since: '1d', root, write: false });
    assert.equal(p.vs_baseline.lead_median.baseline, b.lead.median);
    assert.equal(p.vs_baseline.worker_median.baseline, b.worker.median);
  } finally { fx.cleanup(); }
});

test('project gate: knowledge dearer than the legacy delivery fails, and a session with no fires still counts at its legacy cost', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    writeFileSync(join(telemetryDir(), 'knowledge-fires.jsonl'), [
      { ts: at(0), session: 'sess1', trigger: 'session-start', chars: 3000, would_deny: false },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    // Only a small rule is replaced, the fires and the static text outweigh it.
    const p = await project({ since: '1d', root, suppressTexts: ['x'.repeat(500)], staticAdds: { lead_chars: 600, worker_chars: 0 } });
    assert.equal(p.vs_baseline.at_or_below, false);
    assert.ok(p.lead.median > p.vs_baseline.lead_median.baseline);
    // The worker has no fire rows and nothing replaced: it is still in the set, at its legacy cost.
    assert.equal(p.sessions_compared, 2);
    assert.equal(p.worker.median, p.vs_baseline.worker_median.baseline);
  } finally { fx.cleanup(); }
});

test('CLI: baseline --json and bad window', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    const ok = runScript('scripts/knowledge-cost.mjs', ['baseline', '--since', '1d', '--root', root, '--json']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).lead.sessions, 1);
    const bad = runScript('scripts/knowledge-cost.mjs', ['baseline', '--since', 'soon', '--root', root]);
    assert.notEqual(bad.status, 0);
    const miss = runScript('scripts/knowledge-cost.mjs', ['project', '--root', root]);
    assert.notEqual(miss.status, 0);
  } finally { fx.cleanup(); }
});

// Spec H.3: a deny_first record whose denies cost more than injecting its text once is listed per record (inject_instead);
// a guard is never listed, and a deny shared by two records is split between them.
test('project: inject_instead lists a deny_first record whose denies cost more than carrying it, never a guard', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    const rowsOf = (ts, id, enforce, chars) => ({ ts: at(ts), session: 'sess1', id, enforce, trigger: 'before-tool', channel: 'before-tool', chars, would_deny: true });
    const fires = [
      // one decision (shared ts) denies two records: deny_first 'big-rule' with tiny text, and a guard
      rowsOf(2.5, 'big-rule', 'deny_first', 20), rowsOf(2.5, 'never-inject', 'guard', 20),
      // a second decision denies 'big-rule' alone
      rowsOf(2.6, 'big-rule', 'deny_first', 20),
      // 'long-text' is denied once but carrying it would cost far more than the deny turn
      rowsOf(2.7, 'long-text', 'deny_first', 60000),
    ];
    writeFileSync(join(telemetryDir(), 'knowledge-fires.jsonl'), fires.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const p = await project({ since: '1d', root, suppressTexts: [], staticAdds: { lead_chars: 0, worker_chars: 0 } });
    assert.equal(p.available, true);
    const ids = p.inject_instead.map((r) => r.id);
    assert.deepEqual(ids, ['big-rule'], JSON.stringify(p.inject_instead));
    assert.ok(!ids.includes('never-inject'), 'a guard denies every match and is never switched');
    assert.ok(!ids.includes('long-text'), 'carrying it costs more than denying it');
    const big = p.inject_instead[0];
    assert.equal(big.denies, 2);
    assert.ok(big.deny_units > big.carry_units);
    const top = Object.fromEntries(p.top_records.map((r) => [r.id, r]));
    assert.equal(top['never-inject'].denies, 1);
    assert.ok(top['never-inject'].deny_units < top['big-rule'].deny_units, 'the shared deny is split between its records');
  } finally { fx.cleanup(); }
});

test('scanFile: turns before the window are dropped like the injections (a stale session does not score as zero)', async () => {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 'old.jsonl');
    writeFileSync(f, [asst(-600, 'm_old1', 5000), asst(-590, 'm_old2', 6000), asst(1, 'm_new', 7000), hook(2, 'UserPromptSubmit', rules(480))].join('\n') + '\n');
    const inWindow = await scanFile({ path: f, kind: 'main', sessionId: 's' }, { sinceMs: T0 - 60e3 });
    assert.equal(inWindow.turns.length, 1);
    assert.equal(inWindow.turns[0].ctx, 7000);
    assert.equal(inWindow.injections.length, 1);
    assert.equal(inWindow.injections[0].turn, 1, 'the injection index counts the kept turns only');
    const stale = await scanFile({ path: f, kind: 'main', sessionId: 's' }, { sinceMs: T0 + 3_600_000 });
    assert.deepEqual([stale.turns.length, stale.injections.length], [0, 0]);
  } finally { fx.cleanup(); }
});
