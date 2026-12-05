// Always-on text budget (docs/KNOWLEDGE.md section H): with knowledge_actions active, the text a lead carries on every turn
// and the text injected at a session start must not exceed what 0.31.91 carried. 0.31.91 = today's legacy path, which shadow
// mode still delivers unchanged, so "before" is measured live in a shadow-mode process and "after" in an active-mode one.
//   per session start = the session-start standing-rules block + the weekly digest line (at most its cap)
//   per lead turn     = that block, which stays in context, + the descriptions of the skills this release adds (skill listing)
// The numbers are printed (test diagnostics) so a reviewer can read them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makeFixture, childEnv, PLUGIN_ROOT } from './helpers.mjs';
import { releaseStatic } from '../scripts/lib/knowledge-cost.mjs';
import { LINE_MAX } from '../scripts/lib/knowledge-cmds/digest.mjs';

const MODE_ENV = 'CLAUDE_PLUGIN_OPTION_KNOWLEDGE_ACTIONS';

function sessionStartChars(fx, mode, audience) {
  const rules = pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'lib', 'rules.mjs')).href;
  const script = `import { matchRules, renderSessionStart } from ${JSON.stringify(rules)};`
    + ` const m = matchRules({ scope: 'session-start', sessionId: 'sess-budget', subagent: ${audience === 'subagent'}, assumeChild: ${audience === 'lead-child'} });`
    + ' process.stdout.write(JSON.stringify({ chars: renderSessionStart(m).text.length, ids: m.map((r) => r.id) }));';
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: fx.dir, encoding: 'utf8', windowsHide: true, env: childEnv({ [MODE_ENV]: mode }) });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

test('active mode carries no more always-on text than 0.31.91, per session start and per lead turn', (t) => {
  const fx = makeFixture();
  try {
    const add = releaseStatic({ digestChars: LINE_MAX });
    const skills = add.lead_chars - LINE_MAX;
    assert.ok(skills > 0, 'the release skills are found');
    for (const audience of ['lead', 'lead-child']) {
      const before = sessionStartChars(fx, 'shadow', audience);
      const after = sessionStartChars(fx, 'active', audience);
      const startBefore = before.chars;
      const startAfter = after.chars + LINE_MAX;
      const turnBefore = before.chars;
      const turnAfter = after.chars + LINE_MAX + skills;
      const line = `${audience}: session start ${startBefore} -> ${startAfter} chars (rules block ${before.chars} -> ${after.chars}, digest line <= ${LINE_MAX}); per lead turn ${turnBefore} -> ${turnAfter} chars (release skill descriptions ${skills}); suppressed legacy rules: ${before.ids.filter((i) => !after.ids.includes(i)).join(', ')}`;
      t.diagnostic(line);
      console.log(`knowledge-budget ${line}`);
      assert.ok(startAfter <= startBefore, `session start grows: ${line}`);
      assert.ok(turnAfter <= turnBefore, `lead turn grows: ${line}`);
    }
    // A worker's session start has no lead-audience rule to lose, and the release adds nothing to it.
    const wb = sessionStartChars(fx, 'shadow', 'subagent').chars;
    const wa = sessionStartChars(fx, 'active', 'subagent').chars;
    t.diagnostic(`subagent: session start ${wb} -> ${wa} chars`);
    assert.ok(wa <= wb, 'a worker session start does not grow');
  } finally { fx.cleanup(); }
});
