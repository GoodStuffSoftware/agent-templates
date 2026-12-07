// Every option in the registry (userConfig in .claude-plugin/plugin.json) must be
// mentioned in README.md or a docs/*.md file. The registry has no internal or
// deprecated marker, so nothing is excluded.

import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('every registry option is mentioned in README.md or docs/*.md', () => {
  const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  const options = Object.entries(plugin.userConfig)
    .filter(([, o]) => !o.internal && !o.deprecated)
    .map(([k]) => k);
  assert.ok(options.length > 100, 'registry looks empty');
  const files = [join(root, 'README.md')];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name.endsWith('.md')) files.push(join(dir, e.name));
    }
  };
  walk(join(root, 'docs'));
  const text = files.map((f) => readFileSync(f, 'utf8')).join('\n');
  const missing = options.filter((k) => !text.includes(k));
  assert.deepEqual(missing, [], `options not documented in README.md or docs/*.md: ${missing.join(', ')}`);
});
