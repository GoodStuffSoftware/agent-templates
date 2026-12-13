// The README names the holdout features the plugin lists by default, and it must not drift from the option's own default.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

test('README lists exactly the default holdout_features', () => {
  const manifest = JSON.parse(readFileSync(here('../.claude-plugin/plugin.json'), 'utf8'));
  const ids = manifest.userConfig.holdout_features.default.split(',');
  const readme = readFileSync(here('../README.md'), 'utf8');
  const line = readme.split('\n').find((l) => l.startsWith('- **Holdouts.**'));
  assert.ok(line, 'the Holdouts bullet exists');
  const sentence = line.slice(line.indexOf('`holdout_features` defaults to'), line.indexOf(') run with that feature'));
  const named = [...sentence.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).filter((x) => x !== 'holdout_features');
  assert.deepEqual([...named].sort(), [...ids].sort());
  assert.doesNotMatch(sentence, /\b\d+ feature ids\b/, 'no count to go stale');
});
