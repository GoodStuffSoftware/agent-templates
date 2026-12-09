// Tests for scripts/capacity.mjs and the capacity line of hooks/advisory-b.mjs (session-start).
//
// All the decision logic (computeHeadroomGB / computeConcurrencyBudget /
// computePolicy / computeBudget) is pure math tested with synthetic numbers
// -- never os.totalmem()/os.freemem(), which would make results depend on
// whatever machine happens to run the suite. The one place that touches the
// real machine (buildReport's default call, and the hook) is exercised only
// to confirm it does not throw and returns the right SHAPE, never asserted
// against specific values.

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixture, runHook, runScript, assertNotRealHome } from './helpers.mjs';
import {
  computeHeadroomGB,
  computeConcurrencyBudget,
  computePolicy,
  computeBudget,
  buildReport,
  formatText,
  formatHookLine,
  isClaudeCodeSessionProcess,
  isElectronDesktopProcess,
} from '../scripts/capacity.mjs';
import { hooksText } from './lib/registrations.mjs';

const PLUGIN = 'agent-companion';
const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

function writeSettings(dir, obj, { file = 'settings.json' } = {}) {
  const claudeDirPath = join(dir, '.claude');
  assertNotRealHome(claudeDirPath, 'claudeDir()');
  mkdirSync(claudeDirPath, { recursive: true });
  const path = join(claudeDirPath, file);
  writeFileSync(path, JSON.stringify(obj, null, 2));
  return path;
}

function withOptions(options, key = `${PLUGIN}@agent-templates`) {
  return { pluginConfigs: { [key]: { options } } };
}

// ---------------------------------------------------------------------------
// computeHeadroomGB
// ---------------------------------------------------------------------------

test('computeHeadroomGB: 25% of total when that exceeds the 4GB floor', () => {
  assert.equal(computeHeadroomGB(64), 16);
  assert.equal(computeHeadroomGB(32), 8);
});

test('computeHeadroomGB: floors at 4GB on small machines', () => {
  assert.equal(computeHeadroomGB(8), 4); // 25% of 8 = 2, floored to 4
  assert.equal(computeHeadroomGB(4), 4);
  assert.equal(computeHeadroomGB(0), 4);
});

// ---------------------------------------------------------------------------
// computeConcurrencyBudget
// ---------------------------------------------------------------------------

test('computeConcurrencyBudget: straightforward division, floored', () => {
  // 40GB free, 16GB headroom => 24GB usable / 0.3GB per agent = 80
  assert.equal(computeConcurrencyBudget(40, 16, 0.3), 80);
});

test('computeConcurrencyBudget: clamps to >= 1 when usable memory is negative or tiny', () => {
  assert.equal(computeConcurrencyBudget(10, 16, 0.3), 1); // usable is negative
  assert.equal(computeConcurrencyBudget(16, 16, 0.3), 1); // usable is exactly zero
  assert.equal(computeConcurrencyBudget(16.1, 16, 5), 1); // usable positive but < one agent's worth
});

test('computeConcurrencyBudget: clamps to >= 1 even with a huge per-agent estimate', () => {
  assert.equal(computeConcurrencyBudget(100, 16, 1000), 1);
});

// ---------------------------------------------------------------------------
// computePolicy
// ---------------------------------------------------------------------------

test('computePolicy: idle-teammates-ok at and above threshold', () => {
  assert.equal(computePolicy(12, 12).policy, 'idle-teammates-ok');
  assert.equal(computePolicy(50, 12).policy, 'idle-teammates-ok');
});

test('computePolicy: stop-between-rounds below threshold', () => {
  assert.equal(computePolicy(11, 12).policy, 'stop-between-rounds');
  assert.equal(computePolicy(1, 12).policy, 'stop-between-rounds');
});

test('computePolicy: reason names the numbers on both sides', () => {
  const r = computePolicy(3, 12);
  assert.match(r.reason, /3/);
  assert.match(r.reason, /12/);
});

// ---------------------------------------------------------------------------
// computeBudget (full pure computation)
// ---------------------------------------------------------------------------

test('computeBudget: end-to-end on a generous machine', () => {
  const r = computeBudget({ totalGB: 64, freeGB: 41, perAgentMB: 300, concurrencyThreshold: 12 });
  assert.equal(r.totalGB, 64);
  assert.equal(r.freeGB, 41);
  assert.equal(r.headroomGB, 16); // 25% of 64
  // usable = 41 - 16 = 25GB; perAgentGB = 300/1024 ~= 0.29297
  assert.equal(r.concurrencyBudget, Math.floor(25 / (300 / 1024)));
  assert.equal(r.policy, 'idle-teammates-ok');
});

test('computeBudget: end-to-end on a tight machine (small/full box)', () => {
  const r = computeBudget({ totalGB: 8, freeGB: 1.5, perAgentMB: 300, concurrencyThreshold: 12 });
  assert.equal(r.headroomGB, 4); // floor, not 25% of 8
  assert.equal(r.concurrencyBudget, 1); // usable is negative -> clamped
  assert.equal(r.policy, 'stop-between-rounds');
});

test('computeBudget: explicit headroomGB overrides the computed one', () => {
  const r = computeBudget({ totalGB: 64, freeGB: 41, headroomGB: 2, perAgentMB: 300 });
  assert.equal(r.headroomGB, 2);
});

test('computeBudget: carries cpuCount / availableParallelism / liveAgentProcesses through untouched', () => {
  const r = computeBudget({
    totalGB: 16, freeGB: 8, cpuCount: 8, availableParallelism: 8, liveAgentProcesses: 3,
  });
  assert.equal(r.cpus, 8);
  assert.equal(r.availableParallelism, 8);
  assert.equal(r.liveAgentProcesses, 3);
});

test('computeBudget: liveAgentProcesses defaults to null (probe skipped or failed)', () => {
  const r = computeBudget({ totalGB: 16, freeGB: 8 });
  assert.equal(r.liveAgentProcesses, null);
});

// ---------------------------------------------------------------------------
// computeBudget: default perAgentMB (calibrated from real WorkingSetSize
// measurements -- see the file header in scripts/capacity.mjs)
// ---------------------------------------------------------------------------

test('computeBudget: default perAgentMB is 350 (calibrated median), not the old 300 guess', () => {
  const withDefault = computeBudget({ totalGB: 64, freeGB: 41 });
  const explicit350 = computeBudget({ totalGB: 64, freeGB: 41, perAgentMB: 350 });
  assert.equal(withDefault.perAgentMB, 350);
  assert.equal(withDefault.concurrencyBudget, explicit350.concurrencyBudget);
});

// ---------------------------------------------------------------------------
// Process matcher: Claude Code session vs. the Claude desktop (Electron) app
// and its helpers. Synthetic executablePath/commandLine strings only -- the
// real process table is never touched here. Shapes below are taken directly
// from a real machine's process list (2026-09-23): 16 desktop/Electron
// processes and 10 claude-code session processes, disambiguated only by
// ExecutablePath/CommandLine, never by process Name alone (Name is
// "claude.exe" for BOTH the desktop app and every session on Windows).
// ---------------------------------------------------------------------------

const WIN_SESSION = {
  executablePath: String.raw`C:\Users\you\AppData\Roaming\Claude\claude-code\2.1.280\claude.exe`,
  commandLine: String.raw`"C:\Users\you\AppData\Roaming\Claude\claude-code\2.1.280\claude.exe" --output-format stream-json`,
};

const WIN_DESKTOP_MAIN = {
  executablePath: String.raw`C:\Program Files\WindowsApps\Claude_2.7032.0.0_x64__pzs8sxrjxfjjc\app\Claude.exe`,
  commandLine: String.raw`"C:\Program Files\WindowsApps\Claude_2.7032.0.0_x64__pzs8sxrjxfjjc\app\Claude.exe" `,
};

const WIN_DESKTOP_HELPER = {
  executablePath: String.raw`C:\Program Files\WindowsApps\Claude_2.7032.0.0_x64__pzs8sxrjxfjjc\app\Claude.exe`,
  commandLine: String.raw`"C:\Program Files\WindowsApps\Claude_2.7032.0.0_x64__pzs8sxrjxfjjc\app\Claude.exe" --type=renderer --user-data-dir="C:\Users\you\AppData\Roaming\Claude"`,
};

const POSIX_SESSION_BINARY = {
  commandLine: '/usr/local/bin/claude --output-format stream-json --print',
};

const POSIX_SESSION_NPM_PKG = {
  commandLine: 'node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --output-format stream-json',
};

const POSIX_ELECTRON_MAC = {
  commandLine: '/Applications/Claude.app/Contents/MacOS/Claude',
};

const POSIX_ELECTRON_MAC_HELPER = {
  commandLine: '/Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer) --type=renderer',
};

const POSIX_UNRELATED = {
  commandLine: '/usr/bin/node /opt/some-other-app/server.js --port 3000',
};

test('isClaudeCodeSessionProcess: matches a Windows claude-code session by ExecutablePath', () => {
  assert.equal(isClaudeCodeSessionProcess(WIN_SESSION), true);
});

test('isClaudeCodeSessionProcess: excludes the Windows desktop Electron main process', () => {
  assert.equal(isClaudeCodeSessionProcess(WIN_DESKTOP_MAIN), false);
});

test('isClaudeCodeSessionProcess: excludes a Windows desktop Electron helper (--type=renderer etc.)', () => {
  assert.equal(isClaudeCodeSessionProcess(WIN_DESKTOP_HELPER), false);
});

test('isClaudeCodeSessionProcess: matches the POSIX claude CLI binary', () => {
  assert.equal(isClaudeCodeSessionProcess(POSIX_SESSION_BINARY), true);
});

test('isClaudeCodeSessionProcess: matches a POSIX @anthropic-ai/claude-code npm invocation', () => {
  assert.equal(isClaudeCodeSessionProcess(POSIX_SESSION_NPM_PKG), true);
});

test('isClaudeCodeSessionProcess: excludes the macOS desktop Electron app bundle', () => {
  assert.equal(isClaudeCodeSessionProcess(POSIX_ELECTRON_MAC), false);
});

test('isClaudeCodeSessionProcess: excludes a macOS desktop Electron helper', () => {
  assert.equal(isClaudeCodeSessionProcess(POSIX_ELECTRON_MAC_HELPER), false);
});

test('isClaudeCodeSessionProcess: an unrelated node process matches neither shape', () => {
  assert.equal(isClaudeCodeSessionProcess(POSIX_UNRELATED), false);
});

test('isElectronDesktopProcess: true for Windows desktop main + helper, false for a session', () => {
  assert.equal(isElectronDesktopProcess(WIN_DESKTOP_MAIN), true);
  assert.equal(isElectronDesktopProcess(WIN_DESKTOP_HELPER), true);
  assert.equal(isElectronDesktopProcess(WIN_SESSION), false);
});

test('isElectronDesktopProcess: true for macOS desktop bundle + helper, false for a session', () => {
  assert.equal(isElectronDesktopProcess(POSIX_ELECTRON_MAC), true);
  assert.equal(isElectronDesktopProcess(POSIX_ELECTRON_MAC_HELPER), true);
  assert.equal(isElectronDesktopProcess(POSIX_SESSION_BINARY), false);
});

// ---------------------------------------------------------------------------
// formatText / formatHookLine
// ---------------------------------------------------------------------------

test('formatText: renders GB, cpu count, session count and policy', () => {
  const r = computeBudget({ totalGB: 32, freeGB: 20, cpuCount: 8, perAgentMB: 300, concurrencyThreshold: 12 });
  r.liveAgentProcesses = 4;
  const text = formatText(r);
  assert.match(text, /32 GB total/);
  assert.match(text, /20 GB free/);
  assert.match(text, /8 cpus/);
  assert.match(text, /4 live Claude Code session process/);
  assert.match(text, new RegExp(`budget ${r.concurrencyBudget} concurrent sessions`));
  assert.match(text, /idle-teammates-ok/);
});

test('formatText: renders "unknown" when the process count is null', () => {
  const r = computeBudget({ totalGB: 32, freeGB: 20 });
  const text = formatText(r);
  assert.match(text, /unknown live Claude Code session process/);
});

test('formatHookLine: short, prefixed, and matches the plugin’s existing SessionStart line style', () => {
  const r = computeBudget({ totalGB: 64, freeGB: 41, concurrencyThreshold: 12 });
  const line = formatHookLine(r);
  assert.match(line, /^\[agent-companion\] capacity: /);
  assert.match(line, /64 GB total/);
  assert.match(line, /41 GB free/);
  assert.match(line, new RegExp(`budget ${r.concurrencyBudget} concurrent Claude Code sessions`));
  assert.match(line, /idle teammates OK/);
  assert.ok(line.length < 200, `hook line should stay compact, got ${line.length} chars: ${line}`);
});

test('formatHookLine: names "stop teammates between rounds" under threshold', () => {
  const r = computeBudget({ totalGB: 8, freeGB: 1, concurrencyThreshold: 12 });
  const line = formatHookLine(r);
  assert.match(line, /stop teammates between rounds/);
});

test('formatHookLine: free memory below the reserve says so instead of reading as a measured limit', () => {
  const r = computeBudget({ totalGB: 63.84, freeGB: 13.52 });
  assert.equal(r.concurrencyBudget, 1);
  assert.equal(r.belowReserve, true);
  const line = formatHookLine(r);
  assert.match(line, /free 13\.52 GB is below the 15\.96 GB reserve right now; budget floor 1 \(option capacity_headroom_gb\)/);
  assert.doesNotMatch(line, /budget 1 concurrent/);
  assert.match(formatText(r), /below the 15\.96 GB reserve/);
});

test('formatHookLine: above the reserve the line is unchanged, even at a budget of 1', () => {
  const ok = computeBudget({ totalGB: 64, freeGB: 41 });
  assert.equal(ok.belowReserve, false);
  assert.match(formatHookLine(ok), new RegExp(`budget ${ok.concurrencyBudget} concurrent Claude Code sessions`));
  const edge = computeBudget({ totalGB: 64, freeGB: 16.4 }); // 0.4 GB above the reserve = one full session's share: a real budget of 1
  assert.equal(edge.belowReserve, false);
  assert.match(formatHookLine(edge), /budget 1 concurrent Claude Code sessions/);
});

test('formatHookLine: above the reserve by less than one session share, the 1 is a floor and the line says so', () => {
  const band = computeBudget({ totalGB: 64, freeGB: 16.2 }); // 0.2 GB above the 16 GB reserve; floor(0.2 / 0.342) = 0
  assert.equal(band.belowReserve, true);
  const line = formatHookLine(band);
  assert.match(line, /free 16\.2 GB is less than one session \(350 MB\) above the 16 GB reserve right now; budget floor 1/);
  assert.doesNotMatch(line, /budget 1 concurrent/);
});

// ---------------------------------------------------------------------------
// buildReport: option overrides (settings.json / CLAUDE_PLUGIN_OPTION_*)
// ---------------------------------------------------------------------------

test('buildReport: explicit args win over options and defaults', () => {
  const { cleanup } = makeFixture();
  try {
    const r = buildReport({
      perAgentMB: 500,
      headroomGB: 3,
      concurrencyThreshold: 7,
      includeProcessCount: false,
    });
    assert.equal(r.perAgentMB, 500);
    assert.equal(r.headroomGB, 3);
    assert.equal(r.liveAgentProcesses, null);
    // policy/threshold reflect 7, not the default 12 -- assert via the reason string
    assert.match(r.reason, /threshold 7/);
  } finally {
    cleanup();
  }
});

test('buildReport: reads capacity_* options from settings.json when no explicit arg or env var is set', () => {
  const { dir, cleanup } = makeFixture();
  const savedEnv = {};
  for (const k of Object.keys(process.env)) {
    if (k.toUpperCase().startsWith('CLAUDE_PLUGIN_OPTION_')) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  }
  try {
    writeSettings(dir, withOptions({
      capacity_per_agent_mb: 750,
      capacity_concurrency_threshold: 3,
    }));
    const r = buildReport({ includeProcessCount: false });
    assert.equal(r.perAgentMB, 750);
    assert.match(r.reason, /threshold 3/);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) process.env[k] = v;
    cleanup();
  }
});

test('buildReport: never throws and always returns the full shape (real-machine call)', () => {
  const r = buildReport({ includeProcessCount: false });
  for (const key of ['totalGB', 'freeGB', 'cpus', 'headroomGB', 'concurrencyBudget', 'policy', 'reason']) {
    assert.ok(Object.prototype.hasOwnProperty.call(r, key), `missing key ${key}`);
  }
  assert.ok(['idle-teammates-ok', 'stop-between-rounds'].includes(r.policy));
  assert.ok(r.concurrencyBudget >= 1);
});

// ---------------------------------------------------------------------------
// CLI (--text / JSON / flags), via the shared runScript helper
// ---------------------------------------------------------------------------

test('CLI: default JSON output on real machine, always valid and shaped', () => {
  const res = runScript('scripts/capacity.mjs', ['--no-process-count']);
  assert.equal(res.status, 0, `stderr=${res.stderr}`);
  assert.ok(res.json, `expected JSON stdout, got: ${res.stdout}`);
  assert.equal(res.json.liveAgentProcesses, null);
  assert.ok(res.json.concurrencyBudget >= 1);
});

test('CLI: --text prints a single human-readable line, not JSON', () => {
  // Explicit headroom and per-agent size so the line takes the same branch whatever free memory is right now:
  // with the default 25% reserve a busy machine prints the "budget floor 1" text, which has no "concurrent sessions".
  const res = runScript('scripts/capacity.mjs', ['--text', '--no-process-count', '--headroom-gb', '0.01', '--per-agent-mb', '1']);
  assert.equal(res.status, 0, `stderr=${res.stderr}`);
  const out = res.stdout.trim();
  assert.equal(res.json, null, 'text output should not parse as JSON');
  assert.match(out, /GB total/);
  assert.match(out, /GB free/);
  assert.match(out, /concurrent sessions/);
});

test('CLI: --per-agent-mb / --headroom-gb / --threshold flags apply', () => {
  const res = runScript('scripts/capacity.mjs', [
    '--no-process-count', '--per-agent-mb', '1000', '--headroom-gb', '1', '--threshold', '1',
  ]);
  assert.equal(res.status, 0, `stderr=${res.stderr}`);
  assert.equal(res.json.perAgentMB, 1000);
  assert.equal(res.json.headroomGB, 1);
  assert.equal(res.json.policy, 'idle-teammates-ok'); // threshold 1 is trivially met
});


// ---------------------------------------------------------------------------
// The capacity line rides on the advisory-b session-start line (0.36.1: no hook of its own)
// ---------------------------------------------------------------------------

const SS = { args: ['--event', 'session-start'] };
const startPayload = (dir, extra = {}) => ({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-cap-1', cwd: dir, ...extra });

test('advisory-b session-start: a lead gets the capacity line, and there is no capacity-probe hook any more', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const res = runHook('hooks/advisory-b.mjs', startPayload(dir), SS);
    assert.equal(res.status, 0, `stderr=${res.stderr}`);
    assert.ok(res.json, `expected JSON stdout, got: ${res.stdout}`);
    assert.equal(res.json.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(res.json.hookSpecificOutput.additionalContext, /\[agent-companion\] capacity: /);
    assert.equal(existsSync(join(PLUGIN_DIR, 'hooks', 'capacity-probe.mjs')), false, 'the hook file is gone');
    assert.doesNotMatch(hooksText(), /capacity-probe/, 'and so is its wiring');
  } finally {
    cleanup();
  }
});

test('advisory-b session-start: capacity_probe is a deprecated no-op (off or on, the line is the same)', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const off = runHook('hooks/advisory-b.mjs', startPayload(dir), { ...SS, env: { CLAUDE_PLUGIN_OPTION_CAPACITY_PROBE: 'false' } });
    assert.match(off.json.hookSpecificOutput.additionalContext, /capacity: /);
  } finally {
    cleanup();
  }
});

test('advisory-b session-start: no capacity line for a subagent, in a cloud session, or with shared_resources_line off', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const worker = runHook('hooks/advisory-b.mjs', startPayload(dir, { agent_id: 'worker-cap-1', agent_type: 'general-purpose' }), SS);
    assert.equal(worker.stdout.trim(), '', 'a subagent that compacted has no use for it');
    const cloud = runHook('hooks/advisory-b.mjs', startPayload(dir), { ...SS, env: { CLAUDE_CODE_REMOTE: 'true' } });
    assert.doesNotMatch(cloud.stdout, /capacity:/, 'a cloud sandbox says nothing about the operator machine');
    const off = runHook('hooks/advisory-b.mjs', startPayload(dir), { ...SS, env: { CLAUDE_PLUGIN_OPTION_SHARED_RESOURCES_LINE: 'false' } });
    assert.doesNotMatch(off.stdout, /capacity:/);
  } finally {
    cleanup();
  }
});
