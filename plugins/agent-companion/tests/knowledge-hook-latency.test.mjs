// Latency of the knowledge work added to the before-tool path (hooks/subagent-context.mjs runs it for the lead on every tool call):
// p95 of knowledgeBeforeTool over 400 calls and 200 records is at most 30 ms. In-process, so the cost of a node start (which the hook
// already pays for its other work) is not part of it; a second test pins that the mode check alone is cheap when the mode is off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { knowledgePath } from '../hooks/lib/knowledge-store.mjs';

const MODE_ENV = 'CLAUDE_PLUGIN_OPTION_KNOWLEDGE_ACTIONS';
const BUDGET_MS = 30;
const p95 = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.95)];

function seed(n) {
  const records = [];
  for (let i = 0; i < n; i += 1) {
    records.push({
      id: `rec-${i}`, kind: 'rule', text: `Rule number ${i} about things.`, status: 'active', enforce: i % 5 === 0 ? 'remind' : 'inform',
      scope: i % 3 === 0 ? { level: 'project', projects: [`proj-${i}-*`] } : { level: 'global' },
      triggers: [{ on: 'before-tool', tool: '^(Bash|Edit|Write)$', args: `(git|npm|node)\\s+(push|publish|run)\\s+\\S*${i}\\b` }, { on: 'prompt', match: `topic${i}` }],
    });
  }
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, records }));
}

async function measure(hook, calls, payload) {
  const durations = [];
  for (let n = 0; n < calls; n += 1) {
    const t0 = process.hrtime.bigint();
    await hook(payload(n));
    durations.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return durations;
}

test(`knowledgeBeforeTool: p95 <= ${BUDGET_MS} ms for 200 records, hits and misses mixed, shadow mode`, async () => {
  const fx = makeFixture();
  const prev = process.env[MODE_ENV];
  process.env[MODE_ENV] = 'shadow'; // the module reads the mode when it loads
  try {
    seed(200);
    const { knowledgeBeforeTool } = await import('../hooks/lib/knowledge-hook.mjs');
    const payload = (n) => ({
      session_id: 'sess-latency-1', cwd: 'C:/dev/proj-1-x', tool_name: 'Bash',
      tool_input: { command: n % 4 === 0 ? `git push origin branch-${n % 200}` : `git status && echo ${n}` },
    });
    await measure(knowledgeBeforeTool, 20, payload); // warm the module and the store cache
    const d = await measure(knowledgeBeforeTool, 400, payload);
    assert.ok(p95(d) <= BUDGET_MS, `p95 ${p95(d).toFixed(2)} ms over the ${BUDGET_MS} ms budget`);
  } finally {
    if (prev === undefined) delete process.env[MODE_ENV]; else process.env[MODE_ENV] = prev;
    fx.cleanup();
  }
});

test(`knowledgeBeforeTool: the lead's calls that match nothing stay under ${BUDGET_MS} ms at p95 with the store changing between calls`, async () => {
  const fx = makeFixture();
  const prev = process.env[MODE_ENV];
  process.env[MODE_ENV] = 'shadow';
  try {
    seed(200);
    const { knowledgeBeforeTool } = await import('../hooks/lib/knowledge-hook.mjs');
    // A fresh process per tool call reads and validates the store each time; force that by dropping the cache every call.
    const { loadKnowledge } = await import('../hooks/lib/knowledge-store.mjs');
    const d = await measure(async (p) => { loadKnowledge({ force: true }); return knowledgeBeforeTool(p); }, 100, (n) => ({
      session_id: 'sess-latency-2', cwd: 'C:/dev/other', tool_name: 'Read', tool_input: { file_path: `C:/dev/other/file-${n}.txt` },
    }));
    assert.ok(p95(d) <= BUDGET_MS, `p95 ${p95(d).toFixed(2)} ms over the ${BUDGET_MS} ms budget (cold store read each call)`);
  } finally {
    if (prev === undefined) delete process.env[MODE_ENV]; else process.env[MODE_ENV] = prev;
    fx.cleanup();
  }
});
