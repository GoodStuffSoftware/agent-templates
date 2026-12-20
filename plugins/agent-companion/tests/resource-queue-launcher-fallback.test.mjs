// The generated launcher falls back to an older copy of the plugin when the newest cannot be loaded, and says so in one line.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { LAUNCHER_SOURCE } from '../scripts/resource-queue.mjs';

/** A fake config dir with one plugin copy per version: a text of null leaves a copy that cannot be loaded. */
function setup(copies) {
  const dir = mkdtempSync(join(tmpdir(), 'launcher-'));
  const launcher = join(dir, 'launcher.mjs');
  writeFileSync(launcher, LAUNCHER_SOURCE);
  for (const [v, good] of Object.entries(copies)) {
    const f = join(dir, 'plugins', 'cache', 'mk', 'agent-companion', v, 'scripts', 'resource-queue.mjs');
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, good ? `export async function cli(argv) { console.log('ran ${v} ' + argv.join(' ')); return 0; }\n` : 'export async function cli( {\n');
  }
  const run = (args) => spawnSync(process.execPath, [launcher, ...args], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8', windowsHide: true });
  return { run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the newest copy cannot be loaded: the older one runs and one line names both versions', () => {
  const s = setup({ '9.9.9': false, '1.0.0': true });
  try {
    const r = s.run(['status']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ran 1\.0\.0 status/);
    const lines = r.stderr.split(/\r?\n/).filter((l) => /could not be loaded/.test(l));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /agent-companion 9\.9\.9 could not be loaded; using 1\.0\.0 instead/);
  } finally { s.done(); }
});

test('the newest copy loads: no fallback line', () => {
  const s = setup({ '9.9.9': true, '1.0.0': true });
  try {
    const r = s.run(['status']);
    assert.match(r.stdout, /ran 9\.9\.9 status/);
    assert.doesNotMatch(r.stderr, /could not be loaded/);
  } finally { s.done(); }
});
