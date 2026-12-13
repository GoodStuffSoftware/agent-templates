// A scheduled run's text (a <scheduled-task ...> block) is not the operator's own words: the remember and frustration
// checks, the replay's prompt events and the prompt-channel knowledge records all read it as empty. Typed words beside it count.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeFixture } from './helpers.mjs';
import { detectRemember, scoreFrustration } from '../hooks/lib/knowledge-capture.mjs';
import { knowledgePrompt } from '../hooks/lib/knowledge-hook.mjs';
import { knowledgePath } from '../hooks/lib/knowledge-store.mjs';
import { extractEvents } from '../scripts/lib/knowledge-replay.mjs';

process.env.CLAUDE_PLUGIN_OPTION_KNOWLEDGE_ACTIONS = 'active';

const BLOCK = '<scheduled-task name="nightly-demo" file="demo/SKILL.md">\nremember that the report goes first. This is wrong, you keep getting it wrong. frobnicate the demo.\n</scheduled-task>';

test('a scheduled-task block is not the operator\'s words: no remember or frustration match from its text', () => {
  assert.deepEqual(detectRemember(BLOCK), []);
  assert.equal(scoreFrustration(BLOCK).fired, false);
  assert.ok(detectRemember('remember that the report goes first').length > 0, 'typed, it still fires');
  assert.ok(detectRemember(`${BLOCK}\nremember that the report goes first`).length > 0, 'typed beside the block, it still fires');
});

test('knowledgePrompt: a scheduled-only prompt fires no prompt-channel record; the same words typed do', async () => {
  const fx = makeFixture();
  try {
    const file = knowledgePath();
    mkdirSync(dirname(file), { recursive: true });
    const rec = { kind: 'rule', scope: { level: 'global' }, status: 'active', enforce: 'remind', source: { by: 'operator', at: '2026-12-01T00:00:00.000Z' },
      id: 'on-prompt', text: 'PROMPT-TEXT mind the frobnicate step', triggers: [{ on: 'prompt', match: 'frobnicate' }] };
    writeFileSync(file, JSON.stringify({ version: 1, records: [rec] }));
    const ask = (prompt, n) => knowledgePrompt({ session_id: `sess-sched-${process.pid}-${n}`, prompt });
    assert.equal(await ask(BLOCK, 1), '');
    assert.match(await ask('please frobnicate the demo', 2), /PROMPT-TEXT/);
    assert.match(await ask(`${BLOCK}\nplease frobnicate the demo`, 3), /PROMPT-TEXT/);
  } finally { fx.cleanup(); }
});

test('extractEvents: a scheduled-task prompt is not a prompt event; typed words beside it are', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-sched-'));
  try {
    const line = (content) => JSON.stringify({ type: 'user', timestamp: '2026-11-01T01:00:00.000Z', sessionId: 's9', message: { role: 'user', content } });
    const file = join(dir, 's9.jsonl');
    writeFileSync(file, `${line(BLOCK)}\n${line(`${BLOCK}\nplease check the demo`)}\n`);
    const ev = (await extractEvents({ path: file, kind: 'main', sessionId: 's9' })).filter((e) => e.channel === 'prompt');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].text.trim(), 'please check the demo');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
