// API SDK engine (0.31.46): scripts/lib/api-sdk-run.mjs driven with an injected fake SDK module
// (no live calls, no install), and its wiring in scripts/api-review.mjs (engine choice, fallback).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { DEFAULT_SHARES } from '../scripts/lib/api-credits.mjs';
import { priceUsage } from '../scripts/lib/pricing.mjs';
import { spawnSyncHidden } from '../scripts/lib/proc.mjs';
import {
  runApiSdk, loadSdk, sdkEnv, SDK_TOOLS, SDK_DISALLOWED, SDK_BASH_DENY, SDK_READ_DENY, DEFAULT_SDK_VERSION,
  sdkToolsFor, sdkSystem, sdkOptions, initProof, initMismatch, pluginIdentity, isBuiltinPlugin, PLUGIN_ROOT, DEFAULT_COMPACT_WINDOW, compactWindowOption,
} from '../scripts/lib/api-sdk-run.mjs';
import { SLOW_REVIEW_MS, HUNG_MS, SOFT_USD, DEFAULT_HARD_USD } from '../scripts/lib/api-run.mjs';
import { main as reviewMain, DEFAULT_RUNNER, chooseRunner, buildPrompt } from '../scripts/api-review.mjs';
import { REVIEW_INSTRUCTION } from '../hooks/lib/self-review.mjs';

const CFG = { budget: 200, cycleDay: 1, shares: { ...DEFAULT_SHARES }, keySource: 'env:AC_API_KEY', reviewRatio: 0.5, itemEstimate: 2 };
const KEY = 'sk-ant-api03-SENTINEL-sdk-do-not-leak-0123456789';
const ENV = { AC_API_KEY: KEY, AC_API_WORKSPACE_ID: 'wrkspc_test1', PATH: '/bin', SystemRoot: 'C:\\Windows' };
const NOW = Date.parse('2026-11-16T00:00:00Z');
const NL = '\n';

const sonnetUsd = (u) => priceUsage(u, 'claude-sonnet-5-6').usd;
const init = (apiKeySource = 'ANTHROPIC_API_KEY') => ({ type: 'system', subtype: 'init', apiKeySource, tools: SDK_TOOLS });
const assistant = (id, content, usage, extra = {}) => ({ type: 'assistant', message: { id, role: 'assistant', content, usage, stop_reason: extra.stop || null }, ...(extra.error ? { error: extra.error } : {}) });
const txt = (t) => [{ type: 'text', text: t }];
const result = (o = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: `VERDICT: PASS${NL}fine`, stop_reason: 'end_turn', total_cost_usd: 0, num_turns: 1, errors: [], ...o });

// A fake SDK module. `script` is an array of messages, or fn({prompt, options}) returning an async generator.
function fakeSdk(script) {
  const calls = [];
  return {
    calls,
    query(args) {
      calls.push(args);
      const gen = typeof script === 'function' ? script(args) : (async function* () { for (const m of script) yield m; })();
      const it = gen[Symbol.asyncIterator]();
      return { [Symbol.asyncIterator]() { return this; }, next: () => it.next(), return: async () => { if (it.return) await it.return(); return { done: true, value: undefined }; } };
    },
  };
}

function ledgerOf(fx) {
  const p = join(fx.stateDir, 'state', 'api-credits.json');
  return existsSync(p) ? Object.values(JSON.parse(readFileSync(p, 'utf8')).cycles)[0] : null;
}

const run = (sdk, over = {}) => runApiSdk({ prompt: 'review this', model: 'sonnet', cwd: process.cwd(), cfg: CFG, env: ENV, now: NOW, requireVerdict: true, sdk, ...over });

test('sdkEnv: a minimal copy of the system variables; every other Anthropic, Claude or cloud credential is stripped', () => {
  const base = {
    Path: 'C:\\bin', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\x', TEMP: 'C:\\tmp', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bash.exe',
    ANTHROPIC_API_KEY: 'old', ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_BASE_URL: 'https://gw', ANTHROPIC_CUSTOM_HEADERS: 'x: y',
    CLAUDE_CODE_OAUTH_TOKEN: 'oat', CLAUDE_CODE_USE_BEDROCK: '1', AWS_SECRET_ACCESS_KEY: 's', GITHUB_TOKEN: 'g', AC_API_KEY: KEY, BWS_ACCESS_TOKEN: 'b',
  };
  const e = sdkEnv({ key: KEY, workspace: 'wrkspc_a', base });
  assert.equal(e.ANTHROPIC_API_KEY, KEY);
  assert.equal(e.ANTHROPIC_CUSTOM_HEADERS, 'anthropic-workspace-id: wrkspc_a');
  assert.equal(e.Path, 'C:\\bin');
  assert.equal(e.CLAUDE_CODE_GIT_BASH_PATH, 'C:\\Git\\bash.exe');
  for (const k of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'AC_API_KEY', 'BWS_ACCESS_TOKEN']) assert.ok(!(k in e), `${k} leaked`);
  assert.equal(e.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
  assert.ok(!('BASH_DEFAULT_TIMEOUT_MS' in e) && !('BASH_MAX_TIMEOUT_MS' in e), 'no custom shell-timeout ceiling: Claude Code\'s own tool defaults apply');
  assert.ok(!('CLAUDE_CODE_USE_POWERSHELL_TOOL' in e), 'no PowerShell tool, so nothing switches it on');
  const d = sdkEnv({ key: KEY, base });
  assert.equal('ANTHROPIC_CUSTOM_HEADERS' in sdkEnv({ key: KEY, base }), false, 'no workspace, no header');
});

test('runApiSdk: the trimmed options reach query(); the ledger gets each call once; the result is reconciled with total_cost_usd', async () => {
  const fx = makeFixture();
  try {
    const u1 = { input_tokens: 2000, output_tokens: 300, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0 };
    const u2 = { input_tokens: 100, output_tokens: 400, cache_creation_input_tokens: 0, cache_read_input_tokens: 7000 };
    const sdk = fakeSdk([
      init(),
      // one API call arrives as two messages with the same id and the same usage: counted once
      assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'node --test' } }], u1),
      assistant('m1', txt('running'), u1),
      assistant('m2', txt(`VERDICT: PASS${NL}fine`), u2, { stop: 'end_turn' }),
      result({ total_cost_usd: 0.0123 }),
    ]);
    const r = await run(sdk, { platform: 'linux' });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.path, 'sdk');
    assert.equal(r.turns, 2);
    assert.deepEqual(r.tokens, { input: 2100, output: 700, cacheRead: 7000, cacheWrite: 5000 });
    const priced = sonnetUsd({ input: 2100, output: 700, cacheRead: 7000, cacheWrite: 5000 });
    assert.ok(Math.abs(r.usd - Math.max(priced, 0.0123)) < 1e-9);
    assert.match(r.text, /^VERDICT: PASS/);
    // options
    const o = sdk.calls[0].options;
    assert.deepEqual(o.settingSources, ['project']);
    assert.deepEqual(o.skills, []);
    assert.deepEqual(o.mcpServers, {});
    assert.equal(o.strictMcpConfig, true);
    assert.equal(o.plugins.length, 1);
    assert.equal(o.plugins[0].type, 'local');
    assert.equal(o.env.AC_REVIEWER_SESSION, '1', 'the child is marked a reviewer session');
    assert.deepEqual(o.tools, ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch'], 'a review is a read: no Bash, no PowerShell');
    assert.deepEqual(o.allowedTools, o.tools);
    for (const t of ['Edit', 'Write', 'Task', 'Agent', 'NotebookEdit']) assert.ok(o.disallowedTools.includes(t), t);
    for (const t of ['WebFetch', 'WebSearch']) assert.ok(!o.disallowedTools.includes(t), `${t} is allowed`);
    assert.ok(!o.tools.includes('Bash') && !o.tools.includes('PowerShell') && !o.allowedTools.includes('Bash') && !o.allowedTools.includes('PowerShell'));
    for (const t of SDK_BASH_DENY) assert.ok(o.disallowedTools.includes(t));
    for (const t of SDK_READ_DENY) assert.ok(o.disallowedTools.includes(t), `credential deny ${t}`);
    assert.ok(!o.disallowedTools.some((t) => t.startsWith('PowerShell')), 'no PowerShell tool off Windows, so no PowerShell rules');
    assert.ok(!('CLAUDE_CODE_USE_POWERSHELL_TOOL' in o.env));
    assert.ok(!('BASH_MAX_TIMEOUT_MS' in o.env) && !('BASH_DEFAULT_TIMEOUT_MS' in o.env));
    assert.equal('effort' in o, false, 'no effort asked, none passed');
    assert.deepEqual(SDK_DISALLOWED.filter((t) => SDK_TOOLS.includes(t)), []);
    assert.equal(o.permissionMode, 'dontAsk'); // requested; the binary reports default under the env scrub, so the lists below are what hold
    assert.ok(o.allowedTools.length > 0 && o.disallowedTools.length > 0, 'explicit allow and deny lists carry the safety');
    assert.equal(typeof o.systemPrompt, 'string');
    assert.match(o.systemPrompt, /VERDICT: PASS/);
    assert.equal(o.cwd, process.cwd());
    assert.equal(o.model, 'claude-sonnet-5-6');
    assert.equal(o.maxBudgetUsd, undefined, 'the backstop is the runner\'s own check, never the SDK\'s maxBudgetUsd (it discards a final reply that crosses it)');
    assert.equal(o.settings.env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com', 'the API host is pinned against a project settings env block');
    assert.equal(o.plugins[0].path, PLUGIN_ROOT, 'only the running copy of this plugin is loaded');
    assert.equal(o.env.ANTHROPIC_API_KEY, KEY);
    assert.equal(o.env.ANTHROPIC_CUSTOM_HEADERS, 'anthropic-workspace-id: wrkspc_test1');
    assert.ok(!('AC_API_KEY' in o.env) && !('AC_API_WORKSPACE_ID' in o.env));
    assert.ok(o.abortController instanceof AbortController);
    // ledger: per-turn booking + the run entry; spent == the reconciled figure, once
    const cy = ledgerOf(fx);
    assert.ok(Math.abs(cy.spent.review - r.usd) < 1e-9);
    assert.equal(cy.n.review, 1);
    const e = cy.entries[cy.entries.length - 1];
    assert.equal(e.path, 'sdk');
    assert.equal(e.turns, 2);
    assert.ok(!JSON.stringify(cy).includes(KEY));
  } finally { fx.cleanup(); }
});

test('toolset: Read, Grep, Glob, WebSearch, WebFetch everywhere; no shell, edit, write, agent, notebook or MCP tool', () => {
  assert.deepEqual(sdkToolsFor('linux'), ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch']);
  assert.deepEqual(sdkToolsFor('darwin'), sdkToolsFor('linux'));
  assert.deepEqual(sdkToolsFor('win32'), sdkToolsFor('linux'), 'no PowerShell on Windows either');
  for (const shell of ['Bash', 'PowerShell']) assert.ok(!sdkToolsFor('win32').includes(shell) && !sdkToolsFor('linux').includes(shell), shell);
  for (const t of sdkToolsFor('win32')) assert.ok(!SDK_DISALLOWED.includes(t), t);
  for (const t of ['Edit', 'Write', 'NotebookEdit', 'Agent', 'Task']) { assert.ok(!sdkToolsFor('win32').includes(t), t); assert.ok(SDK_DISALLOWED.includes(t), t); }
  assert.ok(!sdkToolsFor('win32').some((t) => t.startsWith('mcp__')));
  assert.equal(SLOW_REVIEW_MS, 8 * 60 * 1000);
  assert.equal(HUNG_MS, 10 * 60 * 1000);
  assert.equal(SOFT_USD, 1);
  assert.equal(DEFAULT_HARD_USD, 2);
  assert.doesNotMatch(sdkSystem(30), /600000|timeout/i, 'no shell-timeout instruction: the tool defaults apply');
  assert.match(sdkSystem(30), /adversarial code reviewer, and a review is a READ of the code: assume the change is wrong and hunt for what the writer missed/);
  assert.match(sdkSystem(30), /There is no shell: you do not build, run tests or CI, launch anything or rerun the writer's checks/);
  assert.match(sdkSystem(30), /cannot scope a test command safely, so you run none and name the targeted tests you would have run/);
  assert.match(sdkSystem(30), /callers and consumers \(grep, trace the call path\)/);
  assert.match(sdkSystem(30), /report to the main agent that asked for the review of what it missed: defects, gaps against the acceptance criteria, callers and consumers left unhandled/);
  for (const part of ['recorded decisions and standards with Glob and Read (ADR files such as docs/adr/, docs/decisions/ or ADR-*.md', 'the project CLAUDE.md is loaded', 'a deviation is a finding unless the change also updates or adds the ADR that justifies it; if the repo has no ADRs, say so']) assert.ok(sdkSystem(30).includes(part), part);
  assert.doesNotMatch(sdkSystem(30), /AFFECTED by the diff|affected-test selector|Use the shell/);
});

test('runApiSdk on Windows: still no shell tool, and no PowerShell rules or env switch', async () => {
  const fx = makeFixture();
  try {
    const sdk = fakeSdk([init(), assistant('m1', txt(`VERDICT: PASS${NL}ok`), { input_tokens: 10, output_tokens: 10 }, { stop: 'end_turn' }), result()]);
    const r = await run(sdk, { platform: 'win32' });
    assert.equal(r.ok, true, r.reason);
    const o = sdk.calls[0].options;
    assert.ok(!o.tools.includes('PowerShell') && !o.allowedTools.includes('PowerShell') && !o.tools.includes('Bash'));
    assert.ok(!('CLAUDE_CODE_USE_POWERSHELL_TOOL' in o.env));
    assert.ok(!o.disallowedTools.some((t) => t.startsWith('PowerShell')));
    for (const t of SDK_BASH_DENY) assert.ok(o.disallowedTools.includes(t), t);
  } finally { fx.cleanup(); }
});

test('runApiSdk: a total_cost_usd above the priced sum is what gets booked (the ledger never undercounts)', async () => {
  const fx = makeFixture();
  try {
    const u = { input_tokens: 1000, output_tokens: 100 };
    const r = await run(fakeSdk([init(), assistant('m1', txt(`VERDICT: FIX${NL}x`), u, { stop: 'end_turn' }), result({ result: `VERDICT: FIX${NL}x`, total_cost_usd: 0.5 })]));
    assert.equal(r.ok, true);
    assert.equal(r.usd, 0.5);
    assert.ok(Math.abs(ledgerOf(fx).spent.review - 0.5) < 1e-9);
  } finally { fx.cleanup(); }
});

test('runApiSdk: an init that is not on ANTHROPIC_API_KEY aborts the run before any work, as a configuration failure', async () => {
  const fx = makeFixture();
  try {
    let aborted = false;
    const sdk = fakeSdk(async function* (args) {
      args.options.abortController.signal.addEventListener('abort', () => { aborted = true; });
      yield init('claude.ai');
      yield assistant('m1', txt('should never be read'), { input_tokens: 5, output_tokens: 5 });
    });
    const r = await run(sdk);
    assert.equal(r.ok, false);
    assert.equal(r.unavailable, true);
    assert.match(r.reason, /claude\.ai.*ANTHROPIC_API_KEY/);
    assert.equal(aborted, true);
    assert.equal(r.usd, 0);
    assert.equal(ledgerOf(fx).fails, 1, 'counts toward the two-strikes breaker');
  } finally { fx.cleanup(); }
});

test('runApiSdk: the spend backstop aborts a runaway loop and falls back (no verdict)', async () => {
  const fx = makeFixture();
  try {
    let aborted = false;
    const sdk = fakeSdk(async function* (args) {
      args.options.abortController.signal.addEventListener('abort', () => { aborted = true; });
      yield init();
      yield assistant('m1', [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], { input_tokens: 400000, output_tokens: 10 }); // ~$0.80
      yield assistant('m2', [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], { input_tokens: 400000, output_tokens: 10 }); // over $1
      yield assistant('m3', txt(`VERDICT: PASS${NL}too late`), { input_tokens: 1, output_tokens: 1 });
    });
    const r = await run(sdk, { maxUsd: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.unavailable, false);
    assert.match(r.reason, /spend backstop of \$1\.00 after 2 turn/);
    assert.equal(aborted, true);
    assert.ok(r.usd > 1);
    const cy = ledgerOf(fx);
    assert.ok(Math.abs(cy.spent.review - r.usd) < 1e-9, 'the spent turns are in the ledger');
  } finally { fx.cleanup(); }
});

test('runApiSdk: a run with no message for hungMs is stopped as hung', async () => {
  const fx = makeFixture();
  try {
    const sdk = fakeSdk(async function* (args) {
      yield init();
      await new Promise((resolve, reject) => {
        const s = args.options.abortController.signal;
        if (s.aborted) return reject(new Error('aborted'));
        s.addEventListener('abort', () => reject(new Error('Claude Code process aborted by user')));
      });
    });
    const r = await run(sdk, { hungMs: 40 });
    assert.equal(r.ok, false);
    assert.equal(r.unavailable, false);
    assert.match(r.reason, /no new message or tool result for/);
    assert.match(r.reason, /^timed out: /, 'it says it timed out (0.36.18)');
    assert.match(ledgerOf(fx).entries[0].error, /^timed out: /, 'the saved record carries the same reason');
  } finally { fx.cleanup(); }
});

test('runApiSdk: soft limits: a slow run is logged and goes on; $1 is a note; messages keep a long run from being hung', async () => {
  const fx = makeFixture();
  try {
    const rows = [];
    const sdk = fakeSdk(async function* () {
      yield init();
      for (let i = 0; i < 4; i += 1) { // 4 x 40 ms: longer than slowMs 100 in total, but never 400 ms (hungMs) of silence
        await new Promise((r) => setTimeout(r, 40));
        yield assistant(`m${i}`, [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: {} }], { input_tokens: 300000, output_tokens: 10 }); // about $0.60 a turn
      }
      yield assistant('mz', txt(`VERDICT: PASS${NL}ok`), { input_tokens: 10, output_tokens: 10 }, { stop: 'end_turn' });
      yield result();
    });
    const r = await run(sdk, { hungMs: 400, slowMs: 100, maxUsd: 0, logRow: (row) => rows.push(row) });
    assert.equal(r.ok, true, r.reason);
    await new Promise((res) => setTimeout(res, 20)); // the slow row is written by a fire-and-forget async call
    assert.equal(rows.length, 2, 'one long-runs row at the slow mark, one at the soft spend limit');
    assert.ok(rows.every((x) => x.agentType === 'api-review'));
    assert.ok(rows.some((x) => /soft spend limit/.test(x.description || '')), 'the spend row says why');
    assert.ok(r.notes.some((n) => /ran past .* minutes/.test(n) && /not stopped/.test(n)));
    assert.ok(r.usd > SOFT_USD);
    assert.equal(r.notes.filter((n) => /soft spend limit/.test(n)).length, 1);
    const e = ledgerOf(fx).entries.at(-1);
    assert.ok(e.notes.some((n) => /soft spend limit/.test(n)) && e.notes.some((n) => /ran past/.test(n)), 'both notes are in the ledger entry');
    assert.equal(sdk.calls[0].options.maxBudgetUsd, undefined, 'the SDK never gets a budget');
  } finally { fx.cleanup(); }
});

test('runApiSdk: the backstop does not abort a reply that ends the turn; the routed effort reaches query()', async () => {
  const fx = makeFixture();
  try {
    const sdk = fakeSdk([init(), assistant('m1', txt(`VERDICT: PASS${NL}over the backstop, but it is the review`), { input_tokens: 800000, output_tokens: 10 }, { stop: 'end_turn' }), result()]);
    const r = await run(sdk, { maxUsd: 1, effort: 'xhigh' });
    assert.equal(r.ok, true, r.reason);
    assert.ok(r.usd > 1);
    assert.equal(sdk.calls[0].options.effort, 'xhigh');
    assert.equal(sdk.calls[0].options.maxBudgetUsd, undefined);
    const none = fakeSdk([init(), assistant('m1', txt(`VERDICT: PASS${NL}x`), { input_tokens: 1, output_tokens: 1 }, { stop: 'end_turn' }), result()]);
    await run(none, {});
    assert.equal('effort' in none.calls[0].options, false);
  } finally { fx.cleanup(); }
});

test('runApiSdk: requireVerdict turns a review without a VERDICT line into a failure', async () => {
  const fx = makeFixture();
  try {
    const u = { input_tokens: 10, output_tokens: 10 };
    const none = await run(fakeSdk([init(), assistant('m1', txt('looks fine'), u), result({ result: 'looks fine' })]));
    assert.equal(none.ok, false);
    assert.match(none.reason, /no VERDICT line/);
    const cut = await run(fakeSdk([init(), assistant('m1', txt('VERDICT: PASS'), u), result({ result: 'VERDICT: PASS', stop_reason: 'max_tokens' })]));
    assert.equal(cut.ok, false);
    assert.match(cut.reason, /cut off/);
    const lax = await run(fakeSdk([init(), assistant('m1', txt('looks fine'), u), result({ result: 'looks fine' })]), { requireVerdict: false });
    assert.equal(lax.ok, true);
  } finally { fx.cleanup(); }
});

// 0.36.18: a refusal is a failure that names the refusal (before it said "cut off" with a verdict required, and passed as a review without one).
test('runApiSdk: a refusal stop is a failure that names the refusal, with or without text, verdict required or not', async () => {
  const u = { input_tokens: 10, output_tokens: 10 };
  const refused = (id, text, stop = {}) => {
    const m = assistant(id, text ? txt(text) : [], u, { stop: 'refusal' });
    m.message.stop_details = { type: 'refusal', category: 'cyber', explanation: null };
    return [init(), m, result({ result: text, stop_reason: 'refusal', ...stop })];
  };
  for (const requireVerdict of [true, false]) {
    for (const text of ['', 'I will not review this.', `VERDICT: PASS${NL}fine`]) {
      const fx = makeFixture();
      try {
        const r = await run(fakeSdk(refused('m1', text)), { requireVerdict });
        const tag = `requireVerdict ${requireVerdict}, text ${JSON.stringify(text)}`;
        assert.equal(r.ok, false, tag);
        assert.equal(r.unavailable, false, tag);
        assert.match(r.reason, /the model refused to review \(stop_reason refusal, cyber\)/, tag);
        assert.doesNotMatch(r.reason, /cut off|no VERDICT/, tag);
        const cy = ledgerOf(fx);
        assert.match(cy.entries[0].error, /the model refused to review/, tag);
      } finally { fx.cleanup(); }
    }
  }
  // the stop reason on the last assistant message alone (no result message) is still a refusal; the details are optional
  const fx = makeFixture();
  try {
    const r = await run(fakeSdk([init(), assistant('m1', txt('no'), u, { stop: 'refusal' })]));
    assert.equal(r.ok, false);
    assert.match(r.reason, /the model refused to review \(stop_reason refusal\)/);
  } finally { fx.cleanup(); }
});

test('runApiSdk: a reply without the verdict is kept beside the ledger, redacted, size-limited, and the failure names the file', async () => {
  const fx = makeFixture();
  try {
    const u = { input_tokens: 10, output_tokens: 10 };
    const big = `looks fine, key ${KEY} and sk-ant-api03-OTHERSHAPE12345 ${'x'.repeat(40000)}`;
    const r = await run(fakeSdk([init(), assistant('m1', txt(big), u), result({ result: big })]), { reviewId: 'rev-sdk-1' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /no VERDICT line/);
    const m = /reply kept in (\S+\.txt)/.exec(r.reason);
    assert.ok(m, r.reason);
    assert.ok(m[1].startsWith(join(fx.stateDir, 'state', 'api-failed-replies').replace(/\\/g, '/')), m[1]);
    assert.ok(existsSync(m[1]));
    const body = readFileSync(m[1], 'utf8');
    assert.ok(!body.includes(KEY) && !body.includes('OTHERSHAPE'), 'key and key-shaped text are redacted');
    assert.match(body, /looks fine, key \[key removed\]/);
    assert.match(body, /\[reply cut at 32768 characters\]/);
    assert.ok(body.length < 32768 + 600, `size-limited: ${body.length}`);
    assert.match(ledgerOf(fx).entries[0].error, /reply file rev-sdk-1-\d+\.txt/);
    const cut = await run(fakeSdk([init(), assistant('m1', txt('VERDICT: PASS'), u), result({ result: 'VERDICT: PASS', stop_reason: 'max_tokens' })]), { reviewId: 'rev-sdk-2' });
    assert.match(cut.reason, /cut off.*reply kept in \S+rev-sdk-2-\d+\.txt/);
  } finally { fx.cleanup(); }
});

test('runApiSdk: an auth or billing error from the SDK is "unavailable"; other errors are plain failures; the key is scrubbed', async () => {
  const fx = makeFixture();
  try {
    const bill = await run(fakeSdk([init(), result({ subtype: 'success', is_error: true, result: `Your credit balance is too low (${KEY})`, errors: [] })]));
    assert.equal(bill.unavailable, true);
    assert.ok(!bill.reason.includes(KEY));
    const turns = await run(fakeSdk([init(), result({ subtype: 'error_max_turns', is_error: true, errors: [] })]));
    assert.equal(turns.ok, false);
    assert.equal(turns.unavailable, false);
    const ws = await run(fakeSdk([init(), result({ is_error: true, result: 'HTTP 400: the request must include the anthropic-workspace-id header' })]));
    assert.equal(ws.unavailable, true);
    const cy = ledgerOf(fx);
    assert.ok(!JSON.stringify(cy).includes(KEY));
  } finally { fx.cleanup(); }
});

test('runApiSdk: an SDK that cannot be loaded spends nothing and reports sdkUnavailable (the caller falls back); a bad key stops first', async () => {
  const fx = makeFixture();
  try {
    const r = await runApiSdk({ prompt: 'x', model: 'sonnet', cfg: CFG, env: ENV, now: NOW, load: async () => { throw new Error('npm install failed (exit 1)'); } });
    assert.equal(r.ok, false);
    assert.equal(r.sdkUnavailable, true);
    assert.match(r.reason, /Agent SDK is not available: npm install failed/);
    assert.equal(r.usd, 0);
    assert.equal(ledgerOf(fx), null, 'nothing booked, no failure counted');
    const bad = await runApiSdk({ prompt: 'x', model: 'sonnet', cfg: CFG, env: { AC_API_KEY: 'sk-ant-admin01-nope' }, now: NOW, sdk: fakeSdk([]) });
    assert.equal(bad.unavailable, true);
    assert.match(bad.reason, /not a Console API key/);
  } finally { fx.cleanup(); }
});

test('loadSdk: installs the pinned version once into the given dir, validates the version string, imports by file URL', async () => {
  const fx = makeFixture();
  try {
    const dir = join(fx.dir, 'sdk', '9.9.9');
    const installs = [];
    const install = (d, v) => {
      installs.push(v);
      const pkg = join(d, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: v }));
    };
    const seen = [];
    const importer = async (url) => { seen.push(url); return { query() {} }; };
    const a = await loadSdk({ version: '9.9.9', dir, install, importer });
    const b = await loadSdk({ version: '9.9.9', dir, install, importer });
    assert.equal(typeof a.query, 'function');
    assert.deepEqual(installs, ['9.9.9'], 'second call finds it installed');
    assert.match(seen[0], /^file:\/\/\/.*claude-agent-sdk\/sdk\.mjs$/);
    await assert.rejects(loadSdk({ version: '1.0.0 && calc', dir, install, importer }), /not a plain version number/);
    await assert.rejects(loadSdk({ version: '9.9.8', dir: join(fx.dir, 'sdk', '9.9.8'), install: () => {}, importer }), /is not 9\.9\.8/);
    assert.equal(DEFAULT_SDK_VERSION, '0.3.358');
  } finally { fx.cleanup(); }
});

// --- wiring in api-review.mjs -------------------------------------------------------------

test('chooseRunner: an explicit choice wins, else the default engine; the brief text never decides (both engines are read-only)', () => {
  assert.equal(chooseRunner({ flag: 'sdk', option: 'fetch' }), 'sdk');
  assert.equal(chooseRunner({ option: 'sdk' }), 'sdk');
  assert.equal(chooseRunner({ flag: 'fetch', option: 'sdk' }), 'fetch');
  assert.equal(chooseRunner({ option: 'fetch' }), 'fetch');
  assert.equal(chooseRunner({ fallback: 'fetch' }), 'fetch', 'a fetch default stays fetch');
  assert.equal(chooseRunner({ fallback: 'sdk' }), 'sdk');
  assert.equal(DEFAULT_RUNNER, 'sdk', 'default chosen by measurement: the fixed overhead is under $0.02');
  assert.equal(chooseRunner({}), 'sdk');
  // a brief that mentions running tests (the protocol's own review instruction does) no longer switches the engine
  assert.equal(chooseRunner({ fallback: 'fetch', brief: 'Run the tests and report; node --test tests/x.test.mjs' }), 'fetch');
  assert.equal(chooseRunner({ fallback: 'fetch', brief: REVIEW_INSTRUCTION }), 'fetch');
  assert.match(buildPrompt({ brief: 'b', diffRef: 'a..b', shell: true }), /Your Read, Grep and Glob tools [(]and WebSearch and WebFetch[)] read it; you have no shell and run nothing, not even targeted tests/);
  assert.doesNotMatch(buildPrompt({ brief: 'b', diffRef: 'a..b', shell: true }), /Bash|PowerShell|run the affected tests/);
  assert.match(buildPrompt({ brief: 'b', diffRef: 'a..b' }), /you have no shell and run nothing/);
});

function rig() {
  const fx = makeFixture();
  const repo = join(fx.dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (...a) => {
    const r = spawnSyncHidden('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git('add', '-A'); git('commit', '-q', '--no-verify', '-m', 'first');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n');
  git('add', '-A'); git('commit', '-q', '--no-verify', '-m', 'second');
  const brief = join(fx.dir, 'brief.txt');
  writeFileSync(brief, 'TYPE: bounded-feature\nthe lead brief, verbatim. Run the tests.\n');
  const go = async (extra, hooks) => {
    const lines = []; const errs = [];
    const code = await reviewMain(
      ['run', '--brief-file', brief, '--diff-ref', 'HEAD~1..HEAD', '--model', 'sonnet', '--cwd', repo, '--writer', 'sonnet/high', ...extra],
      { out: (s) => lines.push(s), err: (s) => errs.push(s), env: { AC_API_KEY: KEY }, cfg: CFG, sleep: async () => {}, ...hooks },
    );
    return { code, out: lines.join('\n'), err: errs.join('\n') };
  };
  return { fx, go };
}

test('api-review: a stubbed run writes exactly one review-verdicts row, route "api" with a route_reason (0.31.63)', async () => {
  const t = rig();
  try {
    const sdk = fakeSdk([init(), assistant('m1', txt(`VERDICT: PASS${NL}ok`), { input_tokens: 10, output_tokens: 5 }, { stop: 'end_turn' }), result()]);
    const r = await t.go(['--runner', 'sdk'], { sdk, fetchImpl: async () => { throw new Error('fetch must not run'); } });
    assert.equal(r.code, 0, r.out);
    const f = join(t.fx.stateDir, 'telemetry', 'review-verdicts.jsonl');
    assert.ok(existsSync(f), 'the exit row file exists');
    const rows = readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(rows.length, 1, 'exactly one row for the run');
    assert.equal(rows[0].route, 'api');
    assert.equal(rows[0].route_reason, 'api');
    assert.equal(rows[0].source, 'api-review');
    assert.equal(rows[0].ok, true);
    assert.equal(rows[0].exit, 0);
    assert.equal(rows[0].diff_ref, 'HEAD~1..HEAD');
  } finally { t.fx.cleanup(); }
});

test('api-review: --runner sdk runs the SDK engine, inlines the brief and the diff, and labels the path sdk', async () => {
  const t = rig();
  try {
    const sdk = fakeSdk([init(), assistant('m1', txt(`VERDICT: PASS${NL}ok`), { input_tokens: 100, output_tokens: 20 }, { stop: 'end_turn' }), result({ total_cost_usd: 0.001 })]);
    const r = await t.go(['--runner', 'sdk'], { sdk, fetchImpl: async () => { throw new Error('fetch must not run'); } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^VERDICT: PASS/);
    assert.match(r.out, /\(review path: API credits, sdk, claude-sonnet-5-6, 1 turn, \$0\.00, target primary\)$/);
    const p = sdk.calls[0].prompt;
    assert.match(p, /^TYPE: code-review\nWRITER: sonnet\/high\nROLE: reviewer/);
    assert.match(p, /the lead brief, verbatim/);
    assert.match(p, /\+two/);
    assert.match(p, /you have no shell and run nothing, not even targeted tests/);
    assert.match(p, /assume the change is wrong and hunt for what the writer missed/);
    assert.match(p, /only when they run with no compile or build step/);
    assert.match(p, /not even targeted tests \(name the ones you would have run\)/);
    assert.doesNotMatch(p, /Run the tests affected by the diff/);
    assert.equal(sdk.calls[0].options.maxBudgetUsd, undefined);
    assert.equal('effort' in sdk.calls[0].options, false);
    const capped = fakeSdk([init(), assistant('m1', txt(`VERDICT: PASS${NL}ok`), { input_tokens: 1, output_tokens: 1 }), result()]);
    await t.go(['--runner', 'sdk', '--max-usd', '0.25'], { sdk: capped });
    assert.equal(capped.calls[0].options.maxBudgetUsd, undefined);
    // The routed --model/--effort of the self-review clause reach the SDK options (effort changes the request).
    const eff = fakeSdk([init(), assistant('m1', txt(`VERDICT: PASS${NL}ok`), { input_tokens: 1, output_tokens: 1 }), result()]);
    await t.go(['--runner', 'sdk', '--effort', 'xhigh'], { sdk: eff });
    assert.equal(eff.calls[0].options.effort, 'xhigh');
    assert.equal(eff.calls[0].options.model, 'claude-sonnet-5-6');
  } finally { t.fx.cleanup(); }
});

test('api-review: an SDK that cannot be loaded falls back to the fetch engine; a brief that asks for commands picks sdk by default; --runner fetch beats it', async () => {
  const t = rig();
  try {
    const fetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: `VERDICT: PASS${NL}via fetch` }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }) });
    let loads = 0;
    const loadSdkStub = async () => { loads += 1; throw new Error('import failed'); };
    const fb = await t.go([], { loadSdk: loadSdkStub, fetchImpl }); // brief says "Run the tests." -> sdk -> falls back
    assert.equal(fb.code, 0, fb.out);
    assert.equal(loads, 1);
    assert.match(fb.err, /Agent SDK is not available: import failed; using the fetch engine/);
    assert.match(fb.out, /via fetch/);
    assert.match(fb.out, /\(review path: API credits, fetch,/);
    const forced = await t.go(['--runner', 'fetch'], { loadSdk: loadSdkStub, fetchImpl });
    assert.equal(loads, 1, '--runner fetch never touches the SDK');
    assert.match(forced.out, /\(review path: API credits, fetch,/);
    const bad = await t.go(['--runner', 'both'], {});
    assert.equal(bad.code, 2);
  } finally { t.fx.cleanup(); }
});

test('runApiSdk: a hung SDK that ignores the abort signal still ends as hung; tokens and cost follow modelUsage', async () => {
  const fx = makeFixture();
  try {
    const hung = fakeSdk(async function* () {
      yield init();
      yield assistant('m1', txt('thinking'), { input_tokens: 1000, output_tokens: 1 });
      await new Promise(() => {}); // never settles, ignores abortController
    });
    const r = await run(hung, { hungMs: 60 });
    assert.equal(r.ok, false);
    assert.match(r.reason, /no new message or tool result/);
    assert.ok(r.usd > 0, 'the one paid turn is still in the result');
    assert.ok(Math.abs(ledgerOf(fx).spent.review - r.usd) < 1e-9);

    // Streamed usage carries a placeholder output count; the result's modelUsage is the truth.
    const mu = { 'claude-sonnet-5-6': { inputTokens: 1000, outputTokens: 5000, cacheReadInputTokens: 2000, cacheCreationInputTokens: 3000, cacheCreationEphemeral1hInputTokens: 0, costUSD: 0 } };
    const ok = await run(fakeSdk([init(), assistant('m1', txt(`VERDICT: PASS${NL}x`), { input_tokens: 1000, output_tokens: 1, cache_read_input_tokens: 2000, cache_creation_input_tokens: 3000 }, { stop: 'end_turn' }), result({ modelUsage: mu, total_cost_usd: 0 })]));
    assert.equal(ok.ok, true);
    assert.equal(ok.tokens.output, 5000);
    assert.ok(Math.abs(ok.usd - sonnetUsd({ input: 1000, output: 5000, cacheRead: 2000, cacheWrite: 3000 })) < 1e-9);
  } finally { fx.cleanup(); }
});

test('runApiSdk: the child gets a private CLAUDE_CONFIG_DIR and the credential directories are denied to Read', async () => {
  const fx = makeFixture();
  try {
    const sdk = fakeSdk([init(), assistant('m1', txt(`VERDICT: PASS${NL}x`), { input_tokens: 1, output_tokens: 1 }, { stop: 'end_turn' }), result()]);
    await run(sdk, { env: { ...ENV, CLAUDE_CONFIG_DIR: 'C:/Users/x/.claude' } });
    const o = sdk.calls[0].options;
    assert.match(o.env.CLAUDE_CONFIG_DIR, /sdk[\\/]config-/);
    assert.ok(o.env.CLAUDE_CONFIG_DIR.startsWith(fx.stateDir), 'under the (sandboxed) state dir, not the operator config');
    assert.ok(o.disallowedTools.includes('Read(~/.claude/**)') && o.disallowedTools.includes('Read(~/.ssh/**)'));
  } finally { fx.cleanup(); }
});

test('sdkOptions: project settings and only this plugin; no skills, no MCP; our tool lists still carry the safety', () => {
  const o = sdkOptions({ cwd: '/r', modelId: 'claude-haiku-5-5', key: KEY, workspace: '', base: ENV, configDir: '/cfg', platform: 'linux', maxTurns: 5, maxUsd: 0.5 });
  assert.deepEqual(o.settingSources, ['project'], 'no user settings');
  assert.deepEqual(o.plugins, [{ type: 'local', path: PLUGIN_ROOT }]);
  assert.deepEqual(o.skills, []);
  assert.deepEqual(o.mcpServers, {});
  assert.equal(o.strictMcpConfig, true, 'a project .mcp.json is not read');
  assert.equal(o.env.AC_REVIEWER_SESSION, '1');
  assert.equal(o.env.CLAUDE_CONFIG_DIR, '/cfg');
  assert.ok(o.disallowedTools.includes('Edit') && o.disallowedTools.includes('Write'), 'a project allow rule cannot widen the deny list');
  assert.deepEqual(o.allowedTools, o.tools);
  assert.equal(o.maxBudgetUsd, undefined);
  assert.deepEqual(sdkOptions({ cwd: '/r', modelId: 'm', key: KEY, platform: 'linux', pluginRoot: '/no/such/plugin' }).plugins, [], 'a layout that is not a plugin loads none');
});

test('pluginIdentity reads the running copy; initMismatch passes the expected init and flags another plugin or an MCP server', () => {
  const id = pluginIdentity();
  assert.equal(id.name, 'agent-companion');
  assert.equal(id.root, PLUGIN_ROOT);
  const ok = initProof({ apiKeySource: 'ANTHROPIC_API_KEY', plugins: [{ name: 'agent-companion', version: '1' }, { name: 'cc-plugin-agents-md', source: 'cc-plugin-agents-md@builtin' }], mcp_servers: [], tools: ['Read'], skills: [] });
  assert.equal(initMismatch(ok, id), null, 'built-in cc-plugin-* entries are the binary, not a loaded plugin');
  assert.equal(isBuiltinPlugin({ name: 'cc-plugin-agents-md', version: null, source: 'cc-plugin-agents-md@builtin' }), true);
  assert.equal(isBuiltinPlugin({ name: 'cc-plugin-agents-md', version: null }), true, 'no source but a known built-in name');
  assert.equal(isBuiltinPlugin({ name: 'cc-plugin-agents-md', version: '1.0.0' }), false, 'a version is never a built-in');
  assert.equal(isBuiltinPlugin({ name: 'cc-plugin-x', version: '1.0.0', source: 'cc-plugin-x@builtin' }), false, 'a built-in has no version');
  assert.equal(isBuiltinPlugin({ name: 'cc-plugin-fake', version: null }), false, 'no source, not marked built-in');
  assert.equal(isBuiltinPlugin({ name: 'cc-plugin-verbs', version: null, source: 'cc-plugin-sec-default@builtin' }), false, 'the mark names another plugin');
  assert.equal(isBuiltinPlugin({ name: 'sec-default', version: null, source: 'sec-default@builtin' }), true, 'any name, not a fixed list or prefix');
  assert.equal(isBuiltinPlugin({ name: 'cc-plugin-agents-md', version: null, source: 'cc-plugin-agents-md@builtin' }), true);
  assert.equal(isBuiltinPlugin({ name: 'cc-plugin-agents-md', version: null, source: 'cc-plugin-agents-md@market' }), false, 'a built-in name from another source');
  const own = { name: 'agent-companion', version: '1', source: 'agent-companion@inline' };
  assert.equal(initMismatch(initProof({ plugins: [own, { name: 'cc-plugin-agents-md', source: 'cc-plugin-agents-md@builtin' }, { name: 'cc-plugin-plugin-authoring', source: 'cc-plugin-plugin-authoring@builtin' }, { name: 'cc-plugin-privacy', source: 'cc-plugin-privacy@builtin' }] }), id), null, 'the three built-ins of the 0.3.319 binary');
  const many = ['cc-plugin-verbs', 'cc-plugin-diff', 'cc-plugin-mermaid', 'cc-plugin-tips', 'cc-plugin-telemetry'].map((name) => ({ name, source: name + '@builtin' }));
  assert.equal(initMismatch(initProof({ plugins: [own, ...many] }), id), null, 'built-ins a future binary adds are accepted without a list');
  assert.equal(isBuiltinPlugin({ name: 'cc-plugin-privacy', version: null, source: 'cc-plugin-privacy@market' }), false, 'privacy from another source is not the built-in');
  assert.match(initMismatch(initProof({ plugins: [own, ...many, { name: 'cc-plugin-fake' }] }), id), /cc-plugin-fake/, 'a plugin not marked @builtin is not tolerated');
  assert.match(initMismatch(initProof({ plugins: [own, ...many, { name: 'other-plugin', version: '2', source: 'other-plugin@market' }] }), id), /other-plugin/, 'a non-built-in aborts beside built-ins');
  assert.match(initMismatch(initProof({ plugins: [{ name: 'agent-companion', version: '1', source: 'agent-companion@market' }] }), id), /agent-companion \(agent-companion@market\)/, 'the own name from another source is another plugin');
  assert.match(initMismatch(initProof({ plugins: [{ name: 'agent-companion' }, { name: 'other-plugin', version: '2' }] }), id), /other-plugin/);
  assert.match(initMismatch(initProof({ plugins: [{ name: 'agent-companion' }], mcp_servers: [{ name: 'fixture', status: 'connected' }] }), id), /MCP servers.*fixture/);
});

test('runApiSdk: an init that loaded another plugin aborts the run before any work, as a configuration failure', async () => {
  const fx = makeFixture();
  try {
    const sdk = fakeSdk(async function* () {
      yield { ...init(), plugins: [{ name: 'agent-companion', version: '1' }, { name: 'other-plugin', version: '2' }] };
      yield assistant('m1', txt('never read'), { input_tokens: 5, output_tokens: 5 });
    });
    const r = await run(sdk);
    assert.equal(r.ok, false);
    assert.match(r.reason, /other-plugin/);
    assert.equal(r.usd, 0);
  } finally { fx.cleanup(); }
});

test('runApiSdk: the init proof comes back with the result', async () => {
  const fx = makeFixture();
  try {
    const sdk = fakeSdk([{ ...init(), plugins: [{ name: 'agent-companion', version: '1' }], mcp_servers: [] }, assistant('m1', txt(`VERDICT: PASS${NL}ok`), { input_tokens: 5, output_tokens: 5 }, { stop: 'end_turn' }), result()]);
    const r = await run(sdk);
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(r.init.plugins, [{ name: 'agent-companion', version: '1', source: null }]);
    assert.equal(r.init.apiKeySource, 'ANTHROPIC_API_KEY');
  } finally { fx.cleanup(); }
});

test('api-review: the sdk engine takes the soft note from api_review_soft_usd, and a clamped value is the one it uses', async () => {
  const t = rig();
  const KEYNAME = 'CLAUDE_PLUGIN_OPTION_API_REVIEW_SOFT_USD';
  const saved = process.env[KEYNAME];
  try {
    const script = () => fakeSdk([init(), assistant('m1', txt(`VERDICT: PASS${NL}ok`), { input_tokens: 300000, output_tokens: 10 }, { stop: 'end_turn' }), result()]); // about $0.60
    const dflt = await t.go(['--runner', 'sdk'], { sdk: script() });
    assert.equal(dflt.code, 0, dflt.out);
    assert.doesNotMatch(dflt.err, /soft spend limit/, 'under the default $1.00: no note');
    process.env[KEYNAME] = '0.5';
    const low = await t.go(['--runner', 'sdk'], { sdk: script() });
    assert.equal(low.code, 0, low.out);
    assert.match(low.err, /API review note: passed the \$0\.50 soft spend limit; not stopped/);
    process.env[KEYNAME] = '9';
    const clamp = await t.go(['--runner', 'sdk', '--max-usd', '0.8'], { sdk: script() });
    assert.match(clamp.err, /api_review_soft_usd \$9\.00 is not below the hard stop \$0\.80; using \$0\.40/);
    assert.match(clamp.err, /passed the \$0\.40 soft spend limit/, 'the clamped value is the one the engine uses');
  } finally {
    if (saved === undefined) delete process.env[KEYNAME]; else process.env[KEYNAME] = saved;
    t.fx.cleanup();
  }
});

test('SDK_READ_DENY covers the credential files the Bash patterns cover', () => {
  for (const t of ['Read(~/.netrc)', 'Read(~/.git-credentials)', 'Read(~/.npmrc)', 'Read(~/.pypirc)', 'Read(~/.aws/**)', 'Read(~/.ssh/**)']) assert.ok(SDK_READ_DENY.includes(t), t);
});

test('compaction window: sdkOptions carries autoCompactWindow 250000 by default, a given value, and omits it at 0', () => {
  const base = { cwd: '.', modelId: 'm', key: 'sk-ant-api03-x' };
  assert.equal(DEFAULT_COMPACT_WINDOW, 250000);
  const d = sdkOptions(base);
  assert.equal(d.settings.autoCompactWindow, 250000);
  assert.equal(d.settings.env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com', 'the host pin stays');
  assert.equal(sdkOptions({ ...base, compactWindow: 400000 }).settings.autoCompactWindow, 400000);
  assert.ok(!('autoCompactWindow' in sdkOptions({ ...base, compactWindow: 0 }).settings), '0 leaves the binary default');
});

test('compactWindowOption: 0 or a window of at least 100000; anything else is the default', () => {
  assert.equal(compactWindowOption(0), 0);
  assert.equal(compactWindowOption(-5), 0);
  assert.equal(compactWindowOption('300000'), 300000);
  assert.equal(compactWindowOption(100000), 100000);
  assert.equal(compactWindowOption(50000), 250000, 'below the settings minimum');
  assert.equal(compactWindowOption('abc'), 250000);
  assert.equal(compactWindowOption(undefined), 250000);
});

test('api-review: a stubbed run writes one api-reviews row (0.35.0)', async () => {
  const t = rig();
  try {
    const sdk = fakeSdk([init(), assistant('m1', txt(`VERDICT: PASS${NL}ok`), { input_tokens: 10, output_tokens: 5 }, { stop: 'end_turn' }), result()]);
    const r = await t.go(['--runner', 'sdk', '--session-id', 'sess-ar', '--risk', 'mid'], { sdk, fetchImpl: async () => { throw new Error('fetch must not run'); } });
    assert.equal(r.code, 0, r.out);
    const rows = readFileSync(join(t.fx.stateDir, 'telemetry', 'api-reviews.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].session_id, 'sess-ar');
    assert.equal(rows[0].route, 'api');
    assert.equal(rows[0].target_tried, 'primary');
    assert.equal(rows[0].target_used, 'primary');
    assert.equal(rows[0].risk, 'mid');
    assert.equal(typeof rows[0].model, 'string');
    assert.equal(typeof rows[0].usd, 'number');
    assert.equal(rows[0].in_tok, 10);
    assert.equal(rows[0].out_tok, 5);
    assert.equal(rows[0].plan_equiv_units, null);
  } finally { t.fx.cleanup(); }
});

test('api-review: a failed run writes no api-reviews row (0.35.0)', async () => {
  const t = rig();
  try {
    const sdk = fakeSdk([init(), assistant('m1', txt('no verdict here'), { input_tokens: 10, output_tokens: 5 }, { stop: 'end_turn' }), result({ result: 'no verdict here' })]);
    await t.go(['--runner', 'sdk'], { sdk, fetchImpl: async () => { throw new Error('boom'); } });
    assert.equal(existsSync(join(t.fx.stateDir, 'telemetry', 'api-reviews.jsonl')), false);
  } finally { t.fx.cleanup(); }
});

test('runApiSdk: a spend-backstop stop keeps the reply that already arrived', async () => {
  const fx = makeFixture();
  try {
    const sdk = fakeSdk(async function* () {
      yield init();
      yield assistant('m1', [...txt('half a review before the stop'), { type: 'tool_use', id: 't', name: 'Bash', input: {} }], { input_tokens: 400000, output_tokens: 10 });
      yield assistant('m2', [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], { input_tokens: 400000, output_tokens: 10 });
      yield assistant('m3', txt('too late'), { input_tokens: 1, output_tokens: 1 });
    });
    const r = await run(sdk, { maxUsd: 1 });
    assert.equal(r.ok, false);
    assert.match(r.reason, /spend backstop/);
    assert.ok(r.replyFile, 'the partial reply is saved');
    assert.match(readFileSync(r.replyFile, 'utf8'), /half a review before the stop/);
  } finally { fx.cleanup(); }
});

test('runApiSdk: a hung stop keeps the reply that already arrived', async () => {
  const fx = makeFixture();
  try {
    const sdk = fakeSdk(async function* (args) {
      yield init();
      yield assistant('m1', txt('partial words before the silence'), { input_tokens: 10, output_tokens: 10 });
      await new Promise((resolve, reject) => {
        const s = args.options.abortController.signal;
        s.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const r = await run(sdk, { hungMs: 40 });
    assert.match(r.reason, /^timed out: /);
    assert.ok(r.replyFile, 'the partial reply is saved');
    assert.match(readFileSync(r.replyFile, 'utf8'), /partial words before the silence/);
  } finally { fx.cleanup(); }
});

test('runApiSdk: error_max_turns keeps the partial reply in a file and names it; a run with no text keeps nothing', async () => {
  const fx = makeFixture();
  try {
    const u = { input_tokens: 10, output_tokens: 10 };
    const partial = `Findings so far: the loop in the parser never ends when the list is empty.${NL}Second: the error is swallowed.`;
    const r = await run(fakeSdk([init(), assistant('m1', txt(partial), u), result({ subtype: 'error_max_turns', is_error: true, result: undefined, errors: ['Reached maximum number of turns (30)'] })]), { reviewId: 'rev-turns-1' });
    assert.equal(r.ok, false);
    assert.equal(r.unavailable, false);
    assert.equal(r.maxTurns, true);
    const m = /reply kept in (\S+\.txt)/.exec(r.reason);
    assert.ok(m, r.reason);
    assert.match(readFileSync(m[1], 'utf8'), /the loop in the parser never ends/);
    assert.equal(r.replyFile, m[1]);
    const none = await run(fakeSdk([init(), result({ subtype: 'error_max_turns', is_error: true, result: undefined, errors: ['Reached maximum number of turns (30)'] })]), { reviewId: 'rev-turns-2' });
    assert.equal(none.ok, false);
    assert.doesNotMatch(none.reason, /reply kept/);
  } finally { fx.cleanup(); }
});
