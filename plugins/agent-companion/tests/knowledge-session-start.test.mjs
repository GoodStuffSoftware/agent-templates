import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { knowledgePath, loadKnowledge, isLive, findOverlaps, buildOverlapFinder, similarity, OVERLAP_THRESHOLD } from '../hooks/lib/knowledge-store.mjs';
import { stateDir } from '../hooks/lib/context.mjs';
import { lintRecords } from '../scripts/lib/knowledge-lint.mjs';
import { sessionDigestPiece, sessionDigestLine } from '../scripts/lib/knowledge-cmds/digest.mjs';

function seedRaw(text) {
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
const seed = (records) => seedRaw(JSON.stringify({ version: 1, records }));
const withFx = (fn) => async () => { const fx = makeFixture(); try { await fn(fx); } finally { fx.cleanup(); } };
const shownPath = () => join(stateDir(), 'knowledge-digest-shown.json');

// A deterministic store shaped like the real one: many short agent proposals built from a small vocabulary, some
// near-copies of each other, mixed status, scope and trigger families.
function synthetic(n) {
  let seedN = 12345;
  const rnd = () => { seedN = (seedN * 1103515245 + 12345) & 0x7fffffff; return seedN / 0x7fffffff; };
  const vocab = Array.from({ length: 90 }, (_, i) => `word${i.toString(36)}x${i % 7}`);
  const pick = () => vocab[Math.floor(rnd() * rnd() * vocab.length)]; // skewed: a few common words
  const text = () => Array.from({ length: 6 + Math.floor(rnd() * 20) }, pick).join(' ');
  const statuses = ['pending', 'pending', 'pending', 'active', 'shadow', 'retired', 'superseded'];
  const scopes = [{ level: 'global' }, { level: 'global' }, { level: 'project', projects: ['demo*'] }];
  const trig = [[], [], [{ on: 'before-tool', tool: 'Bash', args: 'git' }], [{ on: 'prompt' }], [{ on: 'before-tool', tool: 'Edit' }]];
  const out = [];
  for (let i = 0; i < n; i += 1) {
    let t = text();
    if (i > 5 && rnd() < 0.3) { // a near-copy of an earlier record: swap a word or two
      const w = out[Math.floor(rnd() * out.length)].text.split(' ');
      w[Math.floor(rnd() * w.length)] = pick();
      t = w.join(' ');
    }
    out.push({ id: `rec-${i}`, text: t, kind: 'rule', enforce: 'inform', status: statuses[Math.floor(rnd() * statuses.length)], scope: scopes[Math.floor(rnd() * scopes.length)], triggers: trig[Math.floor(rnd() * trig.length)] });
  }
  return out;
}

// The overlap section of lintRecords as it was before: every live record against every live record.
function referenceOverlapFindings(all, scope) {
  const findings = [];
  const live = all.filter((r) => isLive(r) && (!scope || r.scope?.level === scope));
  const seen = new Set();
  for (const r of live) {
    for (const o of findOverlaps(all, r)) {
      const key = [r.id, o.id].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const gl = (x) => (x.scope?.level || 'global') === 'global';
      if (gl(o.record) !== gl(r) && similarity(r.text, o.record.text) >= OVERLAP_THRESHOLD) {
        const stale = gl(r) ? o.record : r;
        findings.push({ kind: 'stale-project-copy', severity: 'warn', ids: [stale.id, (gl(r) ? r : o.record).id], detail: `"${stale.id}" is covered by a live global record (similarity ${o.score.toFixed(2)})` });
      } else findings.push({ kind: 'overlap', severity: 'warn', ids: [r.id, o.id], detail: `similarity ${o.score.toFixed(2)}, same trigger family` });
    }
  }
  return findings;
}
const overlapOnly = (fs) => fs.filter((f) => f.kind === 'overlap' || f.kind === 'stale-project-copy');

test('the indexed overlap finder answers exactly as findOverlaps, for every record', () => {
  const recs = synthetic(500);
  const find = buildOverlapFinder(recs);
  let pairs = 0;
  for (const r of recs.filter(isLive)) {
    const a = findOverlaps(recs, r).map((o) => [o.id, o.score]);
    const b = find(r).map((o) => [o.id, o.score]);
    assert.deepEqual(b, a, `record ${r.id}`);
    pairs += a.length;
  }
  assert.ok(pairs > 100, `the synthetic store must have overlaps to compare (got ${pairs})`);
});

test('lintRecords gives the same overlap findings, in the same order, as the all-pairs version', withFx(async () => {
  const recs = synthetic(600);
  seed(recs);
  const all = loadKnowledge().records;
  for (const scope of [undefined, 'project']) {
    const want = referenceOverlapFindings(all, scope);
    const got = overlapOnly(lintRecords({ scope }));
    assert.ok(want.length > (scope ? 5 : 50), `there must be findings to compare (got ${want.length})`);
    assert.deepEqual(got, want);
  }
}));

test('lintRecords stays fast with a store the size of the real one and several times larger', withFx(async () => {
  seed(synthetic(1300));
  let t = Date.now();
  lintRecords();
  const at1300 = Date.now() - t;
  assert.ok(at1300 < 1500, `1300 records took ${at1300} ms (the all-pairs version took about 9000)`);
  seed(synthetic(4000));
  t = Date.now();
  lintRecords();
  const at4000 = Date.now() - t;
  assert.ok(at4000 < 5000, `4000 records took ${at4000} ms`);
}));

test('lintRecords past its deadline throws, and with plenty of time does not', withFx(async () => {
  seed(synthetic(200));
  assert.throws(() => lintRecords({ deadline: Date.now() - 1 }), /ran out of time/);
  assert.doesNotThrow(() => lintRecords({ deadline: Date.now() + 60_000 }));
}));

const twins = () => [
  { id: 'a', text: 'Always run the formatter on every changed file before committing the work to the shared branch.', kind: 'rule', enforce: 'inform', source: { by: 'operator' }, status: 'pending', scope: { level: 'global' }, triggers: [] },
  { id: 'b', text: 'Always run the formatter on every changed file before committing the work to the shared repository.', kind: 'rule', enforce: 'inform', source: { by: 'operator' }, status: 'pending', scope: { level: 'global' }, triggers: [] },
];

test('the digest piece is not recorded as shown until commit() runs', withFx(async () => {
  seed(twins());
  const piece = sessionDigestPiece({ sessionId: 's1' });
  assert.match(piece.line, /1 overlap flag/);
  assert.equal(existsSync(shownPath()), false, 'building the line must not mark it shown');
  // A start that was cut off before it printed: the next start still has the line.
  assert.equal(sessionDigestPiece({ sessionId: 's1' }).line, piece.line);
  piece.commit();
  assert.equal(sessionDigestPiece({ sessionId: 's1' }).line, '');
  assert.equal(sessionDigestPiece({ sessionId: 's2' }).line, ''); // same text, other session
}));

test('two sessions starting together: the second finds the line already shown, and no session id is lost', withFx(async () => {
  seed(twins());
  const a = sessionDigestPiece({ sessionId: 'sa' });
  const b = sessionDigestPiece({ sessionId: 'sb' });
  assert.ok(a.line && b.line, 'both built the line before either was committed');
  assert.equal(a.stale(), false);
  a.commit();
  assert.equal(b.stale(), true, 'the second one leaves the line out');
  b.commit();
  assert.deepEqual(JSON.parse(readFileSync(shownPath(), 'utf8')).sessions, ['sa', 'sb']);
}));

test('sessionDigestLine still marks the line shown at once', withFx(async () => {
  seed(twins());
  assert.match(sessionDigestLine({ sessionId: 's1' }), /overlap flag/);
  assert.equal(sessionDigestLine({ sessionId: 's1' }), '');
}));

test('a digest over its budget steps aside for a while instead of being rebuilt at every start', withFx(async () => {
  seed(synthetic(200));
  const slow = sessionDigestPiece({ sessionId: 's1', budgetMs: -1 });
  assert.equal(slow.line, '');
  const rec = JSON.parse(readFileSync(shownPath(), 'utf8'));
  assert.ok(rec.backoffUntil > Date.now(), 'a back-off is recorded');
  assert.ok(!rec.sessions.includes('s1'), 'the session is not marked shown');
  // While backed off nothing is computed: records that would give a line give none.
  seed(twins());
  assert.equal(sessionDigestPiece({ sessionId: 's2' }).line, '');
  // Once the back-off has passed the digest is built again.
  writeFileSync(shownPath(), JSON.stringify({ sessions: [], hash: '', backoffUntil: Date.now() - 1 }));
  assert.match(sessionDigestPiece({ sessionId: 's3' }).line, /overlap flag/);
}));

test('a missing, empty or damaged store gives no digest and no error', withFx(async () => {
  assert.equal(sessionDigestPiece({ sessionId: 's1' }).line, '');       // no file
  seedRaw('');
  assert.equal(sessionDigestPiece({ sessionId: 's1' }).line, '');       // empty file
  seed([]);
  assert.equal(sessionDigestPiece({ sessionId: 's1' }).line, '');       // no records
  seedRaw('{"version":1,"records":[ {"id":"a"');
  assert.equal(sessionDigestPiece({ sessionId: 's1' }).line, '');       // cut off in the middle
  seed([null, 7, 'x', { id: 'z' }, { id: 'y', text: 5, status: 'pending' }]);
  assert.doesNotThrow(() => sessionDigestPiece({ sessionId: 's1' }));   // wrong shapes
  assert.doesNotThrow(() => lintRecords());
}));
