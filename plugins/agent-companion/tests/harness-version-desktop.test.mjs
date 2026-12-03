// detect.mjs section 1 reads two Claude Code versions: the CLI on PATH and the
// build the desktop app bundles (CLAUDE_CODE_EXECPATH, else the newest verified
// build folder). One combined harness_version_changed, a silent first sighting,
// no benchmark suggestion; plus the host-version gates (section 1a).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeFixture, runScript } from './helpers.mjs';
import { stateFile, configDir } from '../hooks/lib/context.mjs';
import { newestDesktopBuild, resolveDesktopBuild } from '../scripts/lib/teammates-watch.mjs';

const CLI = (v) => `${v} (Claude Code)`;

function writeBaseline(extra) {
  writeFileSync(stateFile('baseline.json'), JSON.stringify({ checkedAt: '2026-01-01T00:00:00.000Z', ...extra }));
}
// The shipped gate list is empty; the gates under test live in the user's own file under <state root>/config/.
function writeGates() {
  writeFileSync(join(configDir(), 'host-version-gates.json'), JSON.stringify([
    { id: 'interrupt-hook', minVersion: '2.1.335', note: 'The Interrupt hook can replace the transcript scan in interrupted-workers.mjs.' },
    { id: 'reload-workaround', minVersion: '2.1.336', note: 'The reload workaround can be dropped.' },
  ]));
}
function build(root, version, { verified = true } = {}) {
  const d = join(root, version, 'abc123');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'claude.exe'), 'x');
  if (verified) writeFileSync(join(d, '.verified'), 'abc123' + '0'.repeat(58));
  return join(d, 'claude.exe');
}
function withRoot(fn) {
  const top = mkdtempSync(join(tmpdir(), 'ac-desk-'));
  const root = join(top, 'claude-code');
  mkdirSync(root);
  try { return fn(root); } finally { rmSync(top, { recursive: true, force: true }); }
}
function run(dir, env) {
  const res = runScript('scripts/detect.mjs', [], { cwd: dir, env });
  assert.equal(res.status, 0, res.stderr);
  return res.json.signals;
}
const kind = (sigs, k) => sigs.filter((s) => s.kind === k);
const baselineNow = () => JSON.parse(readFileSync(stateFile('baseline.json'), 'utf8'));

test('first sighting of the desktop version is silent and is recorded', () => withRoot((root) => {
  build(root, '2.1.334');
  const { dir, cleanup } = makeFixture();
  try {
    writeBaseline({ version: CLI('2.1.332') });
    const sigs = run(dir, { AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.332'), AGENT_COMPANION_CLAUDE_CODE_DIRS: root });
    assert.equal(kind(sigs, 'harness_version_changed').length, 0);
    const b = baselineNow();
    assert.equal(b.desktopVersion, '2.1.334');
    assert.equal(b.desktopVersionSource, 'folder');
  } finally { cleanup(); }
}));

test('desktop bundle change with the CLI unchanged: one combined finding, no benchmark suggestion', () => withRoot((root) => {
  build(root, '2.1.330'); build(root, '2.1.334');
  const { dir, cleanup } = makeFixture();
  try {
    writeBaseline({ version: CLI('2.1.332'), desktopVersion: '2.1.330' });
    const sigs = run(dir, { AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.332'), AGENT_COMPANION_CLAUDE_CODE_DIRS: root });
    const v = kind(sigs, 'harness_version_changed');
    assert.equal(v.length, 1);
    assert.match(v[0].detail, /desktop app bundle 2\.1\.330 -> 2\.1\.334/);
    assert.match(v[0].detail, /CLI on PATH unchanged/);
    assert.equal(kind(sigs, 'model_benchmark_suggested').length, 0);
  } finally { cleanup(); }
}));

test('CLI-only change: names the CLI, no benchmark suggestion', () => withRoot((root) => {
  build(root, '2.1.334');
  const { dir, cleanup } = makeFixture();
  try {
    writeBaseline({ version: CLI('2.1.332'), desktopVersion: '2.1.334' });
    const sigs = run(dir, { AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.336'), AGENT_COMPANION_CLAUDE_CODE_DIRS: root });
    const v = kind(sigs, 'harness_version_changed');
    assert.equal(v.length, 1);
    assert.match(v[0].detail, /CLI on PATH 2\.1\.332 -> 2\.1\.336/);
    assert.match(v[0].detail, /desktop app bundle unchanged/);
    assert.equal(kind(sigs, 'model_benchmark_suggested').length, 0);
  } finally { cleanup(); }
}));

test('the exec path beats a newer folder; the source is recorded', () => withRoot((root) => {
  const exe = build(root, '2.1.334'); build(root, '2.1.336');
  const { dir, cleanup } = makeFixture();
  try {
    writeBaseline({ version: CLI('2.1.332') });
    run(dir, {
      AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.332'), AGENT_COMPANION_CLAUDE_CODE_DIRS: root,
      CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_EXECPATH: join(root, '2.1.334', 'abc123', 'claude.exe'),
    });
    const b = baselineNow();
    assert.equal(b.desktopVersion, '2.1.334');
    assert.equal(b.desktopVersionSource, 'execpath');
    void exe;
  } finally { cleanup(); }
}));

test('no desktop at all: silent, the previous desktop version is kept', () => {
  const { dir, cleanup } = makeFixture();
  try {
    writeBaseline({ version: CLI('2.1.332'), desktopVersion: '2.1.330', desktopVersionSource: 'folder' });
    const sigs = run(dir, { AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.332') });
    assert.equal(kind(sigs, 'harness_version_changed').length, 0);
    assert.equal(baselineNow().desktopVersion, '2.1.330');
  } finally { cleanup(); }
});

test('alias floor: the desktop bundle below the floor fires and names it', () => withRoot((root) => {
  build(root, '2.1.100');
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'model-tiers.json'), JSON.stringify({ aliasResolution: { minClaudeCodeVersion: '2.1.280', note: 'n' }, tiers: {} }));
    const sigs = run(dir, { AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.336'), AGENT_COMPANION_CLAUDE_CODE_DIRS: root });
    const f = kind(sigs, 'alias_resolution_below_version_floor');
    assert.equal(f.length, 1, JSON.stringify(sigs));
    assert.match(f[0].detail, /\(desktop app bundle\)/);
  } finally { cleanup(); }
}));

test('host gate: raised once per gate when every host has reached it', () => withRoot((root) => {
  build(root, '2.1.335');
  const { dir, cleanup } = makeFixture();
  writeGates();
  try {
    writeBaseline({ version: CLI('2.1.336'), desktopVersion: '2.1.335' });
    const env = { AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.336'), AGENT_COMPANION_CLAUDE_CODE_DIRS: root };
    const first = kind(run(dir, env), 'host_version_gate_reached');
    assert.equal(first.length, 1);
    assert.match(first[0].detail, /interrupt-hook/);
    assert.match(first[0].detail, /transcript scan in interrupted-workers\.mjs/);
    assert.equal(first[0].severity, 'info');
    assert.deepEqual(baselineNow().hostVersionGatesRaised, ['interrupt-hook']);
    assert.equal(kind(run(dir, env), 'host_version_gate_reached').length, 0, 'once per gate');
  } finally { cleanup(); }
}));

test('host gate: the lower host decides; both gates once the desktop catches up', () => withRoot((root) => {
  build(root, '2.1.334');
  const { dir, cleanup } = makeFixture();
  writeGates();
  try {
    writeBaseline({ version: CLI('2.1.336'), desktopVersion: '2.1.334' });
    const env = { AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.336'), AGENT_COMPANION_CLAUDE_CODE_DIRS: root };
    assert.equal(kind(run(dir, env), 'host_version_gate_reached').length, 0, 'desktop 2.1.334 is below both gates');
    build(root, '2.1.336');
    const g = kind(run(dir, env), 'host_version_gate_reached');
    assert.deepEqual(g.map((s) => /gate "([^"]+)"/.exec(s.detail)[1]).sort(), ['interrupt-hook', 'reload-workaround']);
  } finally { cleanup(); }
}));

test('host gate: the shipped list is empty, so no user file raises nothing', () => withRoot((root) => {
  build(root, '2.1.340');
  const { dir, cleanup } = makeFixture();
  try {
    writeBaseline({ version: CLI('2.1.340'), desktopVersion: '2.1.340' });
    assert.equal(kind(run(dir, { AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.340'), AGENT_COMPANION_CLAUDE_CODE_DIRS: root }), 'host_version_gate_reached').length, 0);
  } finally { cleanup(); }
}));

test('host gate: unknown desktop version raises nothing', () => {
  const { dir, cleanup } = makeFixture();
  try {
    writeBaseline({ version: CLI('2.1.336') });
    assert.equal(kind(run(dir, { AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.400') }), 'host_version_gate_reached').length, 0);
  } finally { cleanup(); }
});

test('newestDesktopBuild requireVerified skips an unmarked folder; resolveDesktopBuild falls back sanely', () => withRoot((root) => {
  build(root, '2.1.330'); build(root, '2.1.334', { verified: false });
  assert.equal(newestDesktopBuild([root]).version, '2.1.334');
  assert.equal(newestDesktopBuild([root], { requireVerified: true }).version, '2.1.330');
  assert.equal(resolveDesktopBuild({ env: {}, roots: [root] }).version, '2.1.330');
  withRoot((root2) => {
    build(root2, '2.1.334', { verified: false });
    assert.equal(resolveDesktopBuild({ env: {}, roots: [root2] }).version, '2.1.334', 'no verified build anywhere: unverified newest');
  });
  assert.equal(resolveDesktopBuild({ env: {}, roots: [join(root, 'none')] }), null);
  const r = resolveDesktopBuild({ env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_EXECPATH: join(root, 'claude-code', '2.1.340', 'h', 'claude.exe') }, roots: [root] });
  assert.deepEqual([r.version, r.source], ['2.1.340', 'execpath']);
  const cli = resolveDesktopBuild({ env: { CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_EXECPATH: join(root, 'claude-code', '2.1.340', 'h', 'claude.exe') }, roots: [root] });
  assert.equal(cli.source, 'folder');
}));

test('item 37: a change of reading source alone raises nothing and keeps the teammates key stable', () => withRoot((root) => {
  build(root, '2.1.336'); build(root, '2.1.337');
  const { dir, cleanup } = makeFixture();
  try {
    writeBaseline({ version: CLI('2.1.336') });
    const folderEnv = { AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.336'), AGENT_COMPANION_CLAUDE_CODE_DIRS: root };
    const execEnv = { ...folderEnv, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_EXECPATH: join(root, '2.1.336', 'abc123', 'claude.exe') };
    run(dir, folderEnv);
    run(dir, execEnv);
    const key1 = baselineNow().teammates.versionKey;
    for (const env of [folderEnv, execEnv, folderEnv]) {
      assert.equal(kind(run(dir, env), 'harness_version_changed').length, 0);
    }
    assert.equal(baselineNow().teammates.versionKey, key1);
  } finally { cleanup(); }
}));

test('item 37: the same source reporting a new version still raises', () => withRoot((root) => {
  build(root, '2.1.336'); build(root, '2.1.337');
  const { dir, cleanup } = makeFixture();
  try {
    writeBaseline({ version: CLI('2.1.336'), desktopVersion: '2.1.336', desktopVersionSource: 'folder', desktopVersionBySource: { folder: '2.1.336' } });
    const sigs = run(dir, { AGENT_COMPANION_FAKE_CLI_VERSION: CLI('2.1.336'), AGENT_COMPANION_CLAUDE_CODE_DIRS: root });
    assert.equal(kind(sigs, 'harness_version_changed').length, 1);
  } finally { cleanup(); }
}));
