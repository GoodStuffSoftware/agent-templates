// The orchestration-doctrine skill ships in the plugin: frontmatter parses, the
// body stays under its size cap, and every reference it names exists.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT } from './helpers.mjs';

const DIR = join(PLUGIN_ROOT, 'skills', 'orchestration-doctrine');
const CAP = 6 * 1024;

test('orchestration-doctrine: frontmatter parses with name and description', () => {
  const src = readFileSync(join(DIR, 'SKILL.md'), 'utf8');
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(src);
  assert.ok(m, 'frontmatter block');
  assert.match(m[1], /^name: orchestration-doctrine$/m);
  const d = /^description: (.*)$/m.exec(m[1]);
  assert.ok(d && d[1].length >= 40, 'description present');
  assert.match(d[1], /\bUse\b/, 'description says when to use it');
});

test('orchestration-doctrine: SKILL.md is under the size cap', () => {
  const size = Buffer.byteLength(readFileSync(join(DIR, 'SKILL.md'), 'utf8'));
  assert.ok(size < CAP, `SKILL.md is ${size} bytes (cap ${CAP})`);
});

test('orchestration-doctrine: every referenced file exists', () => {
  const src = readFileSync(join(DIR, 'SKILL.md'), 'utf8');
  const refs = [...src.matchAll(/references\/([a-z-]+\.md)/g)].map((x) => x[1]);
  assert.ok(refs.length >= 4);
  for (const r of refs) assert.ok(existsSync(join(DIR, 'references', r)), r);
});
