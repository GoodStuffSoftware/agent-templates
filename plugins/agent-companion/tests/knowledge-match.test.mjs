import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { makeFixture } from './helpers.mjs';
import {
  matchKnowledge, openKnowledge, canonicalArgs, compileRegex, renderInjection, denyText, groupKey, checkExamples, effectiveRecord,
  eventRoles, projectMatches, RETRY_LINE,
} from '../hooks/lib/knowledge-match.mjs';
import { validateRecord, knowledgePath } from '../hooks/lib/knowledge-store.mjs';
process.env.AGENT_COMPANION_KNOWLEDGE_BUILTINS = 'off'; // these tests expect an empty store: leave the built-in records out (loadKnowledge reads this at call time)

const rec = (o) => {
  const v = validateRecord({ kind: 'rule', scope: { level: 'global' }, enforce: 'inform', status: 'active', ...o });
  assert.ok(v.ok, `${o.id}: ${v.errors.join('; ')}`);
  return v.record;
};
const ids = (r) => r.fires.map((f) => f.id);
const kn = (...records) => ({ records });
const bash = (command, extra = {}) => ({ channel: 'before-tool', tool: 'Bash', args: { command }, ...extra });

test('canonicalArgs: strings collapse, objects put known keys first and sort the rest', () => {
  assert.equal(canonicalArgs('a\n  b\t c'), 'a b c');
  assert.equal(canonicalArgs({ command: 'git  push', timeout: 5, description: 'x' }), 'git push x timeout=5');
  assert.equal(canonicalArgs({ file_path: 'C:/a/b.md', content: 'l1\nl2' }), 'C:/a/b.md content=l1 l2');
  assert.equal(canonicalArgs(undefined), '');
  assert.ok(canonicalArgs({ content: 'x'.repeat(50000) }).length <= 4000);
});

test('compileRegex: cached, case-insensitive, no length limit, skips invalid sources', () => {
  assert.equal(compileRegex('git push'), compileRegex('git push'));
  assert.ok(compileRegex('GIT').test('git'));
  assert.ok(compileRegex('a'.repeat(6000)).test('a'.repeat(6000)));
  assert.equal(compileRegex('('), null);
  assert.equal(compileRegex(''), null);
});

test('prompt, before-tool, after-tool, spawn, session-start, event-turn, frustration channels', () => {
  const k = kn(
    rec({ id: 'p', text: 'p', triggers: [{ on: 'prompt', match: 'remember' }] }),
    rec({ id: 'b', text: 'b', triggers: [{ on: 'before-tool', tool: '^Bash$', args: 'git push' }] }),
    rec({ id: 'a', text: 'a', triggers: [{ on: 'after-tool', tool: 'Bash', result: 'error' }] }),
    rec({ id: 's', text: 's', triggers: [{ on: 'spawn', match: 'migrate', roles: ['writer'] }] }),
    rec({ id: 'ss', text: 'ss', triggers: [{ on: 'session-start' }] }),
    rec({ id: 'et', text: 'et', triggers: [{ on: 'event-turn' }] }),
    rec({ id: 'fr', text: 'fr', triggers: [{ on: 'frustration' }] }),
    rec({ id: 'recall', text: 'recall only', triggers: [] }),
  );
  assert.deepEqual(ids(matchKnowledge({ channel: 'prompt', text: 'please Remember this' }, k)), ['p']);
  assert.deepEqual(ids(matchKnowledge({ channel: 'prompt', text: 'hello' }, k)), []);
  assert.deepEqual(ids(matchKnowledge(bash('git push origin x'), k)), ['b']);
  assert.deepEqual(ids(matchKnowledge(bash('git status'), k)), []);
  assert.deepEqual(ids(matchKnowledge({ channel: 'before-tool', tool: 'Read', args: { file_path: 'git push' } }, k)), []);
  assert.deepEqual(ids(matchKnowledge({ channel: 'after-tool', tool: 'Bash', args: {}, result: 'Fatal ERROR here' }, k)), ['a']);
  assert.deepEqual(ids(matchKnowledge({ channel: 'after-tool', tool: 'Bash', args: {}, result: 'ok' }, k)), []);
  assert.deepEqual(ids(matchKnowledge({ channel: 'spawn', text: 'please migrate the db', role: 'writer' }, k)), ['s']);
  assert.deepEqual(ids(matchKnowledge({ channel: 'spawn', text: 'please migrate the db', role: 'reviewer' }, k)), []);
  assert.deepEqual(ids(matchKnowledge({ channel: 'session-start' }, k)), ['ss']);
  assert.deepEqual(ids(matchKnowledge({ channel: 'event-turn' }, k)), ['et']);
  assert.deepEqual(ids(matchKnowledge({ channel: 'frustration' }, k)), ['fr']);
  assert.deepEqual(matchKnowledge({ channel: 'nope' }, k), { fires: [], shadow: [] });
  assert.deepEqual(matchKnowledge(null, k), { fires: [], shadow: [] });
});

test('scope: project globs over name, cwd segment and full cwd; roles lead vs worker and brief role', () => {
  const proj = rec({ id: 'pj', text: 'x', scope: { level: 'project', projects: ['acme-*'] }, triggers: [{ on: 'event-turn' }] });
  const path = rec({ id: 'pa', text: 'x', scope: { level: 'project', projects: ['C:/dev/**/api'] }, triggers: [{ on: 'event-turn' }] });
  const lead = rec({ id: 'ld', text: 'x', scope: { level: 'role', roles: ['lead'] }, triggers: [{ on: 'event-turn' }] });
  const wr = rec({ id: 'wr', text: 'x', scope: { level: 'role', roles: ['writer'] }, triggers: [{ on: 'event-turn' }] });
  const wk = rec({ id: 'wk', text: 'x', scope: { level: 'role', roles: ['worker'] }, triggers: [{ on: 'event-turn' }] });
  const k = kn(proj, path, lead, wr, wk);
  const ev = (o) => matchKnowledge({ channel: 'event-turn', ...o }, k);
  assert.deepEqual(ids(ev({ project: 'acme-web' })).sort(), ['ld', 'pj']);
  assert.deepEqual(ids(ev({ project: 'other' })), ['ld']);
  assert.deepEqual(ids(ev({ project: 'other', cwd: 'C:\\Users\\x\\acme-tools\\src' })).sort(), ['ld', 'pj']);
  assert.deepEqual(ids(ev({ cwd: 'C:\\dev\\team\\api' })).sort(), ['ld', 'pa']);
  assert.deepEqual(ids(ev({ isSubagent: true, role: 'writer' })).sort(), ['wk', 'wr']);
  assert.deepEqual(ids(ev({ isSubagent: true })).sort(), ['wk']);
  assert.deepEqual(eventRoles({ channel: 'spawn', role: 'reviewer' }), ['worker', 'reviewer']);
  assert.deepEqual(eventRoles({ channel: 'prompt' }), ['lead']);
  assert.ok(projectMatches(['Acme-*'], 'acme-sudoku', ''));
  assert.ok(!projectMatches(['acme'], 'acme-sudoku', ''));
});

test('a spawn event is scoped as worker + brief role even when the caller is the lead', () => {
  const w = rec({ id: 'w', text: 'x', scope: { level: 'role', roles: ['worker'] }, triggers: [{ on: 'spawn' }] });
  const l = rec({ id: 'l', text: 'x', scope: { level: 'role', roles: ['lead'] }, triggers: [{ on: 'spawn' }] });
  assert.deepEqual(ids(matchKnowledge({ channel: 'spawn', text: 't', isSubagent: false }, kn(w, l))), ['w']);
});

test('guard: denies unless matches; only on before-tool; remind and inform never deny', () => {
  const g = rec({ id: 'g', text: 'No force push.', enforce: 'guard', unless: 'backup/', triggers: [{ on: 'before-tool', tool: 'Bash', args: 'push.*--force' }] });
  const r = rec({ id: 'r', text: 'Careful.', enforce: 'remind', deny_first: true, triggers: [{ on: 'before-tool', tool: 'Bash', args: 'push' }] });
  const k = kn(g, r);
  const hit = matchKnowledge(bash('git push --force origin main'), k);
  assert.deepEqual(ids(hit), ['g', 'r']);
  assert.equal(hit.fires[0].deny, true);
  assert.equal(hit.fires[1].deny, false);
  assert.equal(hit.fires[1].denyFirst, true);
  assert.deepEqual(ids(matchKnowledge(bash('git push --force origin backup/x'), k)), ['r']);
  const g2 = rec({ id: 'g2', text: 'x', enforce: 'guard', triggers: [{ on: 'before-tool', tool: 'Bash' }, { on: 'prompt', match: 'x' }] });
  assert.deepEqual(ids(matchKnowledge({ channel: 'prompt', text: 'x' }, kn(g2))), []);
});

test('status: shadow is returned apart; pending, superseded and retired never fire', () => {
  const t = [{ on: 'event-turn' }];
  const k = kn(rec({ id: 'a', text: 'a', triggers: t }), rec({ id: 'sh', text: 'b', status: 'shadow', triggers: t }), rec({ id: 'pe', text: 'c', status: 'pending', triggers: t }),
    rec({ id: 'su', text: 'd', status: 'superseded', triggers: t }), rec({ id: 're', text: 'e', status: 'retired', triggers: t }));
  const r = matchKnowledge({ channel: 'event-turn' }, k);
  assert.deepEqual(ids(r), ['a']);
  assert.deepEqual(r.shadow.map((f) => f.id), ['sh']);
});

test('valid_from and valid_to bound a record', () => {
  const k = kn(rec({ id: 'w', text: 'a', valid_from: '2026-01-01T00:00:00Z', valid_to: '2026-02-01T00:00:00Z', triggers: [{ on: 'event-turn' }] }));
  const at = (iso) => ids(matchKnowledge({ channel: 'event-turn' }, k, { now: iso }));
  assert.deepEqual(at('2025-12-31T00:00:00Z'), []);
  assert.deepEqual(at('2026-01-15T00:00:00Z'), ['w']);
  assert.deepEqual(at('2026-02-01T00:00:00Z'), []);
});

test('activeFrom: off until reached; with after it is the old wording, then the overlay', () => {
  const t = [{ on: 'event-turn' }];
  const off = rec({ id: 'off', text: 'new', activeFrom: '2026-06-01T00:00:00Z', triggers: t });
  const ov = rec({ id: 'ov', text: 'old', activeFrom: '2026-06-01T00:00:00Z', after: { text: 'new', enforce: 'remind' }, triggers: t });
  const bad = rec({ id: 'bad', text: 'x', activeFrom: 'no-such-change', triggers: t });
  const k = kn(off, ov, bad);
  const before = matchKnowledge({ channel: 'event-turn' }, k, { now: '2026-05-31T00:00:00Z' });
  assert.deepEqual(before.fires.map((f) => [f.id, f.text, f.enforce]), [['ov', 'old', 'inform']]);
  const after = matchKnowledge({ channel: 'event-turn' }, k, { now: '2026-06-02T00:00:00Z' });
  assert.deepEqual(after.fires.map((f) => [f.id, f.text, f.enforce]), [['off', 'new', 'inform'], ['ov', 'new', 'remind']]);
  assert.equal(effectiveRecord({ id: 'z', scheduleInvalid: true }), null);
  const o = { ...ov, activeFrom: '2026-06-01T00:00:00Z' };
  assert.equal(o.text, 'old'); // the input is never mutated
  effectiveRecord(o, '2026-06-02T00:00:00Z');
  assert.equal(o.text, 'old');
});

test('a record with scheduleInvalid never fires', () => {
  const r = rec({ id: 'si', text: 'x', activeFrom: '  ', triggers: [{ on: 'event-turn' }] });
  assert.equal(r.scheduleInvalid, true);
  assert.deepEqual(ids(matchKnowledge({ channel: 'event-turn' }, kn(r))), []);
});

test('gate: satisfied via gateCheck, otherwise quiet', () => {
  const r = rec({ id: 'gt', text: 'x', gate: 'pr_wait', triggers: [{ on: 'event-turn' }] });
  assert.deepEqual(ids(matchKnowledge({ channel: 'event-turn' }, kn(r))), []);
  assert.deepEqual(ids(matchKnowledge({ channel: 'event-turn' }, kn(r), { gateCheck: () => true })), ['gt']);
  assert.deepEqual(ids(matchKnowledge({ channel: 'event-turn' }, kn(r), { gateCheck: () => false })), []);
  assert.deepEqual(ids(matchKnowledge({ channel: 'event-turn' }, kn(r), { gateCheck: () => { throw new Error('x'); } })), []);
  const seen = [];
  matchKnowledge({ channel: 'event-turn', sessionId: 's1' }, { records: [r], gateCheck: (g, s) => { seen.push([g, s]); return true; } });
  assert.deepEqual(seen, [['pr_wait', 's1']]);
});

test('a very long regex on an unvalidated record still matches; a broken one is skipped, not thrown', () => {
  const k = kn(
    { id: 'long', text: 'x', status: 'active', enforce: 'inform', triggers: [{ on: 'prompt', match: 'a'.repeat(6000) }] },
    { id: 'bad', text: 'x', status: 'active', enforce: 'inform', triggers: [{ on: 'prompt', match: '(' }] },
    { id: 'ok', text: 'x', status: 'active', enforce: 'inform', triggers: [{ on: 'prompt', match: 'hi' }] },
  );
  assert.deepEqual(ids(matchKnowledge({ channel: 'prompt', text: `${'a'.repeat(6000)} hi (` }, k)), ['long', 'ok']);
});

test('renderInjection keeps whole records, reports drops; denyText joins and can add the retry line', () => {
  const fires = ['one two three', 'four five six', 'seven'].map((text, i) => ({ id: `r${i}`, text }));
  const all = renderInjection(fires, { maxChars: 1000 });
  assert.equal(all.text, '- one two three\n- four five six\n- seven');
  assert.deepEqual(all.dropped, []);
  const cut = renderInjection(fires, { maxChars: 36 });
  assert.equal(cut.text, '- one two three\n- four five six');
  assert.deepEqual(cut.dropped, ['r2']);
  assert.equal(renderInjection([], {}).text, '');
  assert.equal(denyText(fires.slice(0, 2)), 'one two three\nfour five six');
  assert.equal(denyText(fires.slice(0, 1), { retry: true }), `one two three\n${RETRY_LINE}`);
  assert.equal(groupKey([{ id: 'b' }, { id: 'a' }]), 'a+b');
});

test('openKnowledge loads the file and attaches the gate checker only when a record has a gate', async () => {
  const { cleanup } = makeFixture();
  try {
    const file = knowledgePath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, records: [{ id: 'a', text: 'x', triggers: [{ on: 'event-turn' }] }] }));
    const k1 = await openKnowledge({ force: true });
    assert.equal(k1.gateCheck, null);
    assert.deepEqual(ids(matchKnowledge({ channel: 'event-turn' }, k1)), ['a']);
    writeFileSync(file, JSON.stringify({ version: 1, records: [{ id: 'a', text: 'x', gate: 'pr_wait', triggers: [{ on: 'event-turn' }] }] }));
    const k2 = await openKnowledge({ force: true });
    assert.equal(typeof k2.gateCheck, 'function');
    assert.deepEqual(ids(matchKnowledge({ channel: 'event-turn' }, k2)), ['a']); // pr_wait defaults on
  } finally { cleanup(); }
});

test('layer 1: every record example runs through the matcher', () => {
  const records = [
    rec({ id: 'force-push', text: 'No force push.', enforce: 'guard', unless: 'backup/', triggers: [{ on: 'before-tool', tool: 'Bash', args: 'push.*--force' }],
      examples: { fire: [{ tool: 'Bash', args: { command: 'git push --force origin main' } }], skip: [{ tool: 'Bash', args: { command: 'git push origin main' } }, { tool: 'Bash', args: { command: 'git push --force origin backup/x' } }] } }),
    rec({ id: 'remember', text: 'Save it.', triggers: [{ on: 'prompt', match: '\\bremember\\b' }], examples: { fire: ['please remember to lint'], skip: ['I remembered'] } }),
    rec({ id: 'lead-only', text: 'x', scope: { level: 'role', roles: ['lead'] }, triggers: [{ on: 'prompt', match: 'zzz' }], examples: { fire: ['zzz'], skip: [{ text: 'zzz', isSubagent: true, role: 'writer' }] } }),
  ];
  for (const r of records) {
    const res = checkExamples(r);
    assert.ok(res.ok, `${r.id}: ${JSON.stringify(res.failures)}`);
  }
  const wrong = checkExamples(rec({ id: 'w', text: 'x', triggers: [{ on: 'prompt', match: 'a' }], examples: { fire: ['b'], skip: ['a'] } }));
  assert.equal(wrong.ok, false);
  assert.equal(wrong.failures.length, 2);
  const noTool = checkExamples(rec({ id: 'nt', text: 'x', triggers: [{ on: 'before-tool', tool: 'Bash' }], examples: { fire: ['git push'] } }));
  assert.match(noTool.failures[0].reason, /needs an object/);
  assert.ok(checkExamples(rec({ id: 'none', text: 'x' })).ok);
});

test('timing: p95 <= 30 ms for 200 records on before-tool events', () => {
  const records = [];
  for (let i = 0; i < 200; i += 1) {
    records.push(rec({
      id: `rec-${i}`, text: `Rule number ${i} about things.`, enforce: i % 5 === 0 ? 'remind' : 'inform',
      scope: i % 3 === 0 ? { level: 'project', projects: [`proj-${i}-*`] } : { level: 'global' },
      triggers: [{ on: 'before-tool', tool: '^(Bash|Edit|Write)$', args: `(git|npm|node)\\s+(push|publish|run)\\s+\\S*${i}\\b` }, { on: 'prompt', match: `topic${i}` }],
    }));
  }
  const k = kn(...records);
  const durations = [];
  for (let n = 0; n < 400; n += 1) {
    const ev = bash(`git push origin branch-${n} && echo ${n}`, { project: 'proj-1-x', sessionId: 's', cwd: 'C:/dev/proj' });
    const t0 = process.hrtime.bigint();
    matchKnowledge(ev, k);
    durations.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  durations.sort((a, b) => a - b);
  const p95 = durations[Math.floor(durations.length * 0.95)];
  assert.ok(p95 <= 30, `p95 ${p95.toFixed(2)} ms over the 30 ms budget`);
});
