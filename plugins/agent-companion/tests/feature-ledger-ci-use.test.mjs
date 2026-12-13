// code_index use figures for the feature ledger: share answered, repeat searches by the same agent, characters returned, rewrites.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codeIndexUse } from '../scripts/lib/feature-ledger-ci-use.mjs';
import { scanTranscripts } from '../scripts/lib/feature-ledger-lib.mjs';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const q = (sec, extra) => ({ action: 'query', session: 's1', _t: T0 + sec * 1000, source: 'cli', ...extra });

test('searches: share answered, characters, worker and main come from the matched transcript call', () => {
  const calls = { s1: [
    { t: T0, k: 'i', s: 0, w: ['alpha'] },
    { t: T0 + 20000, k: 'i', s: 1, a: 'w1', w: ['beta'] },
    { t: T0 + 40000, k: 'i', s: 1, a: 'w1', w: ['gamma'] },
  ] };
  const rows = [
    q(0, { outcome: 'answered', out_chars: 300, ms: 10 }),
    q(20, { outcome: 'empty', out_chars: 40, ms: 30 }),
    q(40, { outcome: 'ambiguous', out_chars: 600, ms: 20 }),
    q(500, { outcome: 'off', out_chars: 90, ms: 1 }),
  ];
  const u = codeIndexUse({ calls, rows });
  assert.deepEqual([u.searches.n, u.searches.answered, u.searches.ambiguous, u.searches.empty, u.searches.off], [4, 1, 1, 1, 1]);
  assert.equal(u.searches.share_answered, 1 / 3, 'a store-off query is not a search');
  assert.equal(u.searches.chars_returned, 1030);
  assert.equal(u.searches.by_source.main.n, 1);
  assert.equal(u.searches.by_source.worker.n, 2);
  assert.equal(u.searches.by_source.unknown.n, 1);
  assert.match(u.saving, /^not measured/);
});

test('repeat: only the same agent counts, only the same term, only the next five calls', () => {
  const g = (sec, a, w) => ({ t: T0 + sec * 1000, k: 'g', s: a ? 1 : 0, a, w });
  const calls = { s1: [
    { t: T0, k: 'i', s: 1, a: 'w1', w: ['alpha'] },
    g(1, 'w2', ['alpha']), // another agent's grep: not a repeat
    g(2, 'w1', ['other']), // other term
    g(3, 'w1', ['alpha']), // the same agent, the same term: a repeat
    { t: T0 + 100000, k: 'i', s: 1, a: 'w1', w: ['beta'] },
    ...[101, 102, 103, 104, 105].map((s) => ({ t: T0 + s * 1000, k: 'r', s: 1, a: 'w1' })),
    g(106, 'w1', ['beta']), // the sixth call after the query: too late
  ] };
  const rows = [q(0, { outcome: 'answered' }), q(100, { outcome: 'answered' })];
  const u = codeIndexUse({ calls, rows });
  assert.equal(u.repeat.events, 1);
  assert.equal(u.repeat.opportunities, 2);
  assert.equal(u.repeat.rate, 0.5);
});

test('rewrites: the hook row joins the CLI rows by command key; fallbacks keep their reason', () => {
  const hook = (cmd, agent) => ({ action: 'rewrite', kind: 'grep-compat', outcome: 'rewritten', session: 's1', agent, cmd, _t: T0 });
  const rows = [
    hook('k1', ''), hook('k2', 'w9'), hook('k3', ''), hook('k4', ''),
    { action: 'query', source: 'rewrite', session: 's1', cmd: 'k1', out_chars: 250, _t: T0 },
    { action: 'query', source: 'rewrite', session: 's1', cmd: 'k2', out_chars: 50, _t: T0 },
    { action: 'fallback-exec', source: 'rewrite', session: 's1', cmd: 'k3', reason: 'pass:too-broad', _t: T0 },
    { action: 'rewrite', kind: 'grep-compat', outcome: 'pass:stale', session: 's1', _t: T0 },
  ];
  const w = codeIndexUse({ rows }).rewrites;
  assert.deepEqual([w.rewritten, w.answered, w.fell_back, w.unjoined, w.chars_returned, w.workers], [4, 2, 1, 1, 300, 1]);
  assert.deepEqual(w.fallback_reasons, { 'pass:too-broad': 1 });
});

test('no rows and no calls: zeros and nulls, never a throw', () => {
  const u = codeIndexUse({});
  assert.equal(u.searches.n, 0);
  assert.equal(u.searches.share_answered, null);
  assert.equal(u.repeat.rate, null);
});

// Real transcripts through the scan: a worker file carries its own id on its calls, so a repeat is counted per agent.
test('repeat per agent from transcripts: a worker file gives calls[].a; the main session and other workers do not count for each other', async () => {
  const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100 };
  const at = (sec) => new Date(T0 + sec * 1000).toISOString();
  let n = 0;
  const file = (steps) => steps.map(([sec, name, input]) => {
    const id = `tu${++n}`;
    return JSON.stringify({ type: 'assistant', timestamp: at(sec), message: { model: 'claude-sonnet-5-5', id: `m${n}`, usage, content: [{ type: 'tool_use', id, name, input }] } })
      + '\n' + JSON.stringify({ type: 'user', timestamp: at(sec + 0.1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] } });
  }).join('\n') + '\n';
  const ci = (w) => ['Bash', { command: `node code-index.mjs search ${w}` }];
  const gr = (w) => ['Grep', { pattern: w }];
  const dir = mkdtempSync(join(tmpdir(), 'ledger-ci-use-'));
  try {
    const proj = join(dir, 'projects', 'projA'); const subs = join(proj, 's1', 'subagents');
    mkdirSync(subs, { recursive: true });
    writeFileSync(join(subs, 'agent-w1.jsonl'), file([
      [100, ...ci('beta')], [102, ...gr('other')], // worker w1, other term: no repeat
      [301, ...gr('delta')], // w1 greps the main session's term: not a repeat of main's search, and not w1's own search
    ]));
    writeFileSync(join(subs, 'agent-w2.jsonl'), file([
      [200, ...ci('gamma')], [201, ...gr('gamma')], // worker w2 repeats its own search: counts
    ]));
    // main: repeats its own alpha (counts); greps beta inside w1's next calls (must not count for w1); delta then another term (no repeat)
    writeFileSync(join(proj, 's1.jsonl'), file([
      [0, ...ci('alpha')], [2, ...gr('alpha')], [101, ...gr('beta')], [300, ...ci('delta')], [320, ...gr('epsilon')],
    ]));
    const scan = await scanTranscripts({ root: join(dir, 'projects'), since: T0 - 1000, until: T0 + 1e7 });
    const calls = scan.calls.s1;
    assert.deepEqual([...new Set(calls.filter((c) => c.s).map((c) => c.a))].sort(), ['agent-w1', 'agent-w2']);
    assert.ok(calls.filter((c) => !c.s).every((c) => !c.a), 'main calls carry no agent id');
    const rows = [q(0), q(100), q(200), q(300)].map((r) => ({ ...r, outcome: 'answered' }));
    const u = codeIndexUse({ calls: scan.calls, rows });
    assert.equal(u.searches.by_source.main.n, 2);
    assert.equal(u.searches.by_source.worker.n, 2);
    assert.equal(u.repeat.opportunities, 4);
    assert.equal(u.repeat.events, 2, 'main alpha and w2 gamma only');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 0.36.19 review fixes
import { ciCapture, codeIndexGuards } from '../scripts/lib/feature-ledger-lib.mjs';
import { renderTable } from '../scripts/feature-ledger.mjs';

test('ciCapture: the terms of a code-index call come from what follows "search", whatever the path form', () => {
  const forms = [
    'node "C:/Users/someone/.claude/plugins/cache/agent-templates/agent-companion/0.36.18/scripts/code-index.mjs" search "handleEvent"',
    'node C:/Users/someone/.claude/plugins/cache/agent-templates/agent-companion/0.36.18/scripts/code-index.mjs search handleEvent',
    'node "C:\\Users\\someone\\.claude\\plugins\\cache\\agent-templates\\agent-companion\\0.36.18\\scripts\\code-index.mjs" search handleEvent --kind def --limit 5',
    '"C:\\Program Files\\nodejs\\node.exe" \'C:\\Users\\someone\\.claude\\plugins\\cache\\agent-companion\\scripts\\code-index.mjs\' search handleEvent --json',
    'node code-index.mjs search handleEvent',
  ];
  for (const command of forms) {
    const st = {};
    ciCapture({ type: 'assistant', timestamp: new Date(T0).toISOString(), message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command } }] } }, st);
    assert.equal(st.ci[0].k, 'i');
    assert.deepEqual(st.ci[0].w, ['handleevent'], command);
  }
});

test('repeat: a real repeat counts for the full-path form, an unrelated grep of a path word does not', () => {
  const full = 'node "C:/Users/someone/.claude/plugins/cache/agent-templates/agent-companion/0.36.18/scripts/code-index.mjs" search "handleEvent"';
  const st = {};
  const tu = (id, sec, name, input) => ciCapture({ type: 'assistant', timestamp: new Date(T0 + sec * 1000).toISOString(), message: { content: [{ type: 'tool_use', id, name, input }] } }, st);
  tu('a', 0, 'Bash', { command: full }); tu('b', 2, 'Grep', { pattern: 'handleEvent' });
  tu('c', 100, 'Bash', { command: full }); tu('d', 102, 'Grep', { pattern: 'scripts' });
  const calls = { s1: st.ci.map(({ i, ...e }) => e) };
  const u = codeIndexUse({ calls, rows: [q(0, { outcome: 'answered' }), q(100, { outcome: 'answered' })] });
  assert.equal(u.repeat.events, 1);
});

test('searches: an error answer is logged as an error and left out of the share answered', () => {
  const rows = [q(0, { outcome: 'answered' }), q(1, { outcome: 'error' }), q(2, { outcome: 'off' })];
  const u = codeIndexUse({ calls: {}, rows });
  assert.equal(u.searches.error, 1);
  assert.equal(u.searches.share_answered, 1);
  assert.equal(u.searches.searched, 1);
});

test('rewrites: identical commands in one session join one to one in time order; tool use ids win where both sides have them', () => {
  const hook = (sec, extra) => ({ action: 'rewrite', kind: 'grep-compat', outcome: 'rewritten', session: 's1', cmd: 'k1', _t: T0 + sec * 1000, ...extra });
  const rows = [
    hook(0), hook(100),
    { action: 'query', source: 'rewrite', session: 's1', cmd: 'k1', out_chars: 100, _t: T0 + 1000 },
    { action: 'fallback-exec', source: 'rewrite', session: 's1', cmd: 'k1', reason: 'no index', _t: T0 + 101000 },
  ];
  const w = codeIndexUse({ rows }).rewrites;
  assert.deepEqual([w.rewritten, w.answered, w.fell_back, w.unjoined, w.chars_returned], [2, 1, 1, 0, 100]);
  const byId = [
    hook(0, { tool_use_id: 'x1' }), hook(100, { tool_use_id: 'x2' }),
    { action: 'query', source: 'rewrite', session: 's1', cmd: 'k1', tool_use_id: 'x2', out_chars: 7, _t: T0 + 101000 },
    { action: 'fallback-exec', source: 'rewrite', session: 's1', cmd: 'k1', tool_use_id: 'x1', reason: 'no index', _t: T0 + 102000 },
  ];
  const v = codeIndexUse({ rows: byId }).rewrites;
  assert.deepEqual([v.answered, v.fell_back, v.unjoined, v.chars_returned], [1, 1, 0, 7]);
});

test('rewrites: fallback_reasons hold a short fixed code, never message text', () => {
  const rows = [
    { action: 'rewrite', kind: 'grep-compat', outcome: 'rewritten', session: 's1', cmd: 'k1', _t: T0 },
    { action: 'fallback-exec', source: 'rewrite', session: 's1', cmd: 'k1', reason: 'error: EACCES C:/Users/someone/private/file', _t: T0 + 1 },
  ];
  assert.deepEqual(codeIndexUse({ rows }).rewrites.fallback_reasons, { error: 1 });
});

test('guards: searches made while a store is off or that errored are not chances for a fallback', () => {
  const rows = [
    { action: 'query', session: 's1', _t: T0, empty: true, outcome: 'off' },
    { action: 'query', session: 's1', _t: T0 + 1, empty: false, outcome: 'error' },
    { action: 'query', session: 's1', _t: T0 + 2, empty: true, outcome: 'empty' },
  ];
  assert.equal(codeIndexGuards({ scan: { calls: {} }, rows }).fallback.opportunities, 1);
});

test('weekly line: unjoined calls are shown when there are any, and searches and % answered share one basis', () => {
  const use = { searches: { n: 10, off: 3, error: 1, searched: 6, share_answered: 0.5, chars_returned: 99 }, repeat: { rate: null, events: 0, opportunities: 0 }, rewrites: { rewritten: 4, answered: 2, fell_back: 1, unjoined: 1 }, saving: 'x' };
  const ledger = (u) => ({ window: { since: '2026-12-01', until: '2026-12-08', days: 7 }, totals: { feature_cost_pct: 0, unattributed_pct: 0, sessions: 1 }, features: [{ id: 'code_index', cost: {}, status: 'x', deprecation: {}, outcome_reader: { use: u } }] });
  const t = renderTable(ledger(use));
  assert.match(t, /6 searches, 50% answered/);
  assert.match(t, /1 could not be joined/);
  const t2 = renderTable(ledger({ ...use, rewrites: { ...use.rewrites, unjoined: 0 } }));
  assert.doesNotMatch(t2, /could not be joined/);
});
