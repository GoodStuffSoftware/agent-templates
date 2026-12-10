import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { timerDenyReason } from '../hooks/lib/loop-alternatives.mjs';

const src = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

// Every mention of `gh run watch` in these texts must be a prohibition, never advice.
function adviceMentions(text) {
  return text.split(/(?<=[.;\n])/).filter((s) => /gh run watch/.test(s) && !/never\s+(?:a\s+)?`?gh run watch/i.test(s));
}

test('wait wording never advises gh run watch', () => {
  const texts = [
    timerDenyReason('/p'),
    src('../hooks/lib/rules.mjs'),
    src('../hooks/lib/knowledge-builtins.mjs'),
  ];
  for (const t of texts) {
    // Command-pattern examples (fire lists) are not advice; strip them.
    const stripped = t.replace(/tool\('Bash', \{ command: '[^']*gh run watch[^']*' \}\)/g, '');
    assert.deepEqual(adviceMentions(stripped), []);
  }
});
