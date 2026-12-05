import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { main } from '../scripts/lib/knowledge-cli.mjs';
import { knowledgePath, loadKnowledge, supersededLegacyIds } from '../hooks/lib/knowledge-store.mjs';
import { rulesPath } from '../hooks/lib/rules.mjs';

const withFx = (fn) => async () => {
  const fx = makeFixture();
  const savedMem = process.env.AGENT_COMPANION_MEMORY_ROOT;
  process.env.AGENT_COMPANION_MEMORY_ROOT = join(fx.dir, 'mem-root');
  try { await fn(fx); } finally {
    if (savedMem === undefined) delete process.env.AGENT_COMPANION_MEMORY_ROOT; else process.env.AGENT_COMPANION_MEMORY_ROOT = savedMem;
    fx.cleanup();
  }
};
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const run = async (argv) => { const o = []; const e = []; const code = await main(argv, { out: (l) => o.push(l), err: (l) => e.push(l) }); return { code, out: o.join('\n'), err: e.join('\n') }; };

function seed(fx) {
  put(rulesPath(), JSON.stringify({ version: 1, rules: [
    { id: 'check-docs', scope: 'user-prompt', when: 'how do i', then: 'Read the docs first.', audience: 'lead' },
    { id: 'spawn-note', scope: 'spawn', then: 'Keep it short.', gate: 'pr_wait' },
    { id: 'off-rule', scope: 'session-start', enabled: false, then: 'Disabled.' },
    { id: 'too-long', scope: 'session-start', then: 'x'.repeat(700) },
    { id: 'resume-doctrine', enabled: false }, // a built-in id: not imported
  ] }));
  put(join(process.env.AGENT_COMPANION_MEMORY_ROOT, 'proj-a', 'memory', 'MEMORY.md'), '# index\n- [x](x.md)\n');
  put(join(process.env.AGENT_COMPANION_MEMORY_ROOT, 'proj-a', 'memory', 'No_Bare Numbers.md'), '---\nname: nb\ndescription: Name things by what they are.\ntype: feedback\n---\nbody');
  put(join(process.env.AGENT_COMPANION_MEMORY_ROOT, 'proj-a', 'memory', 'other.md'), '---\nname: o\ndescription: A project fact.\ntype: project\n---\nbody');
}

test('dry run is the default: prints the plan and writes nothing', withFx(async (fx) => {
  seed(fx);
  const r = await run(['import-legacy']);
  assert.equal(r.code, 0);
  assert.match(r.out, /DRY RUN/);
  assert.match(r.out, /would add standing-rule check-docs/);
  assert.match(r.out, /would add memory mem-no-bare-numbers/);
  assert.match(r.out, /skip.*off-rule.*disabled/);
  assert.match(r.out, /skip.*too-long.*over 600/);
  assert.doesNotMatch(r.out, /resume-doctrine/);
  assert.doesNotMatch(r.out, /other/);
  assert.throws(() => readFileSync(knowledgePath()), /ENOENT/);
}));

test('--apply imports with legacy links; a second run changes nothing; legacy ids are superseded', withFx(async (fx) => {
  seed(fx);
  const a = await run(['import-legacy', '--apply']);
  assert.equal(a.code, 0, a.err);
  const bytes = readFileSync(knowledgePath(), 'utf8');
  const recs = JSON.parse(bytes).records;
  const rule = recs.find((x) => x.id === 'check-docs');
  assert.equal(rule.legacy, 'check-docs');
  assert.deepEqual(rule.triggers, [{ on: 'prompt', match: 'how do i' }]);
  assert.deepEqual(rule.scope, { level: 'role', roles: ['lead'] });
  assert.equal(rule.source.by, 'import');
  assert.equal(recs.find((x) => x.id === 'spawn-note').gate, 'pr_wait');
  const mem = recs.find((x) => x.id === 'mem-no-bare-numbers');
  assert.deepEqual(mem.triggers, []);
  assert.equal(recs.length, 3);
  assert.deepEqual([...supersededLegacyIds(loadKnowledge({ force: true }).records)].sort(), ['check-docs', 'child-coordinator-messages', 'cloud-test-lead', 'delegate-first', 'poll-guard-doctrine', 'pr-wait-hint', 'resume-doctrine', 'spawn-note']); // the built-in links come from built-in records (doctrines and the standing rules converted in the fix round)

  const b = await run(['import-legacy', '--apply']);
  assert.equal(b.code, 0);
  assert.match(b.out, /0 added/);
  assert.equal(readFileSync(knowledgePath(), 'utf8'), bytes, 'second run must not touch the file');
}));

test('--map overrides triggers and enforce; a retired record still blocks a re-import; bad map exits 2', withFx(async (fx) => {
  seed(fx);
  const map = join(fx.dir, 'map.json');
  put(map, JSON.stringify({ 'check-docs': { triggers: [{ on: 'before-tool', tool: '^WebFetch$' }], enforce: 'remind' } }));
  assert.equal((await run(['import-legacy', '--apply', '--map', map, '--no-memory'])).code, 0);
  const recs = JSON.parse(readFileSync(knowledgePath(), 'utf8')).records;
  assert.equal(recs.find((x) => x.id === 'check-docs').enforce, 'remind');
  assert.equal(recs.find((x) => x.id === 'check-docs').triggers[0].tool, '^WebFetch$');
  assert.ok(!recs.some((x) => x.id.startsWith('mem-')));
  assert.equal((await run(['retire', 'check-docs'])).code, 0);
  const again = await run(['import-legacy', '--apply']);
  assert.match(again.out, /skip.*check-docs.*already imported/);
  assert.equal((await run(['import-legacy', '--map', join(fx.dir, 'missing.json')])).code, 2);
}));

test('a corrupt knowledge.json is never overwritten', withFx(async (fx) => {
  seed(fx);
  put(knowledgePath(), '{not json');
  const r = await run(['import-legacy', '--apply']);
  assert.equal(r.code, 1);
  assert.equal(readFileSync(knowledgePath(), 'utf8'), '{not json');
}));
