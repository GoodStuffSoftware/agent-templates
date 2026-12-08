// npm library watch: version bumps, deprecations, repository moves, discovery precision and caps, tolerant requests (429), acks, cadence,
// the scout detector, the scout-surface hiding and the ledger benefit. fetch is stubbed; no test reaches the network.
import { makeFixture, childEnv, runHook, PLUGIN_ROOT } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  runOssWatch, ack, readState, bumpKind, passesThreshold, matchScore, queryTokens, normaliseRepo, validPackageName, flagReport, flagLine,
  pendingEvents, loadConfig, packageUrl, searchUrl, ossWatchDetector, CHECK_INTERVAL_MS, RATE_LIMIT_RETRY_MS,
} from '../scripts/lib/oss-watch.mjs';
import { BENEFIT_FILTERS } from '../scripts/lib/feature-ledger-estimators-telemetry.mjs';
import { collectTelemetry, buildLedger } from '../scripts/lib/feature-ledger-lib.mjs';
import { applyRun, emptyState, paths } from '../scripts/lib/scout-handoff.mjs';
import { stateDir } from '../hooks/lib/context.mjs';

const DAY = 86400000;
const NOW = Date.parse('2026-12-07T12:00:00Z');
const FIX = join(PLUGIN_ROOT, 'tests', 'fixtures', 'oss-watch');
const fixture = (n) => JSON.parse(readFileSync(join(FIX, n), 'utf8'));
const noSleep = async () => {};
const cfg = (extra = {}) => ({ watchlist: ['lib-a'], queries: ['keywords:code-index'], thresholds: {}, ...extra });
const isoAgo = (d) => new Date(NOW - d * DAY).toISOString();
const hit = (name, o = {}) => ({
  downloads: { weekly: o.weekly ?? 500 }, flags: o.flags || {},
  package: { name, version: '1.0.0', description: o.description ?? 'a code index for the agent', keywords: o.keywords ?? ['code-index'], date: o.date ?? isoAgo(10), links: o.links ?? { repository: `https://example.invalid/${name}` } },
});

// A registry stub: docs[name] is the /latest document (undefined = 404), search[query text] the objects ('*' = any query); calls are recorded.
function registry({ docs = {}, search = {}, fail = false } = {}) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    if (fail) throw new TypeError('fetch failed');
    const u = new URL(url);
    assert.equal(u.host, 'registry.npmjs.org');
    let body;
    if (u.pathname === '/-/v1/search') body = { objects: search[u.searchParams.get('text')] || search['*'] || [] };
    else body = docs[decodeURIComponent(u.pathname.slice(1)).replace(/\/latest$/, '')];
    return body === undefined ? { ok: false, status: 404, json: async () => ({}) } : { ok: true, status: 200, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}
const tooMany = (retryAfter) => ({ ok: false, status: 429, headers: { get: (h) => (h === 'retry-after' ? retryAfter : null) }, json: async () => ({}) });

function setup() {
  const fx = makeFixture();
  return { fx, state: join(fx.stateDir, 'oss-state.json') };
}
const run = (s, reg, o = {}) => runOssWatch({ fetchFn: reg, nowMs: NOW, config: cfg(o.config), stateFilePath: s.state, force: true, sleepFn: noSleep, ...o.run });
const shipped = () => loadConfig({ user: join(PLUGIN_ROOT, 'no-such-user-file.json') });

test('helpers: bumpKind reports minor and major only; urls encode scoped names and refuse bad names', () => {
  assert.equal(bumpKind('1.2.3', '1.2.9'), null);
  assert.equal(bumpKind('1.2.3', '1.3.0'), 'minor');
  assert.equal(bumpKind('1.2.3', '2.0.0'), 'major');
  assert.equal(bumpKind('2.0.0', '1.9.0'), null);
  assert.equal(bumpKind('x', '1.0.0'), null);
  assert.equal(packageUrl('@scope/name'), 'https://registry.npmjs.org/@scope%2Fname/latest');
  assert.equal(searchUrl('a b', 5), 'https://registry.npmjs.org/-/v1/search?text=a%20b&size=5');
  for (const bad of ['../x', 'a b', 'A', '', '@scope', 'x/y', 'a?b=1']) { assert.equal(validPackageName(bad), false, bad); assert.throws(() => packageUrl(bad), bad); }
  assert.equal(validPackageName('@zilliz/claude-context-core'), true);
});

test('normaliseRepo: one form for the shapes npm stores', () => {
  const want = 'https://github.com/owner/repo';
  for (const u of ['git+https://github.com/Owner/Repo.git', 'git@github.com:owner/repo.git', 'github:owner/repo', 'owner/repo', 'https://www.github.com/owner/repo/', 'git://github.com/owner/repo.git#main', 'ssh://git@github.com/owner/repo.git']) {
    assert.equal(normaliseRepo(u), want, u);
  }
  assert.equal(normaliseRepo(undefined), '');
});

test('a minor bump is reported once; baseline and patch bumps are silent; a repository written two ways is no move', async () => {
  const s = setup();
  try {
    const doc = (version, url = 'git+https://example.invalid/a.git') => ({ docs: { 'lib-a': { version, repository: { url } } } });
    const r1 = await run(s, registry(doc('1.0.0')));
    assert.equal(r1.status, 'ok'); assert.deepEqual(r1.events, []); // first sight = baseline
    assert.deepEqual((await run(s, registry(doc('1.0.4', 'https://example.invalid/a')))).events, []); // patch; same repository, other spelling
    const r3 = await run(s, registry(doc('1.1.0')));
    assert.equal(r3.events.length, 1);
    assert.deepEqual([r3.events[0].kind, r3.events[0].pkg, r3.events[0].from, r3.events[0].to], ['version', 'lib-a', '1.0.4', '1.1.0']);
    assert.deepEqual((await run(s, registry(doc('1.1.0')))).events, []); // once
  } finally { s.fx.cleanup(); }
});

test('a deprecation and a repository move are each reported once; a 404 reports "unpublished" once', async () => {
  const s = setup();
  try {
    await run(s, registry({ docs: { 'lib-a': { version: '1.0.0', repository: 'https://example.invalid/a' } } }));
    const reg = registry({ docs: { 'lib-a': { version: '1.0.0', deprecated: 'use lib-b', repository: 'https://example.invalid/moved' } } });
    const r = await run(s, reg);
    assert.deepEqual(r.events.map((e) => e.kind).sort(), ['deprecated', 'repo']);
    assert.deepEqual((await run(s, reg)).events, []);
    const gone = registry({ docs: {}, search: {} });
    const g = await run(s, gone);
    assert.equal(g.status, 'ok');
    assert.deepEqual(g.events.map((e) => [e.kind, e.pkg]), [['unpublished', 'lib-a']]);
    assert.match(flagLine(g.events[0]), /lib-a is unpublished or renamed/);
    assert.deepEqual((await run(s, gone)).events, []);
  } finally { s.fx.cleanup(); }
});

test('a new package is reported once and remembered; below-threshold and off-topic hits are ignored', async () => {
  const s = setup();
  try {
    const search = { 'keywords:code-index': [
      hit('good-one', { weekly: 900 }),
      hit('too-few', { weekly: 20 }), hit('too-big', { weekly: 5e6 }), hit('stale', { date: isoAgo(400) }), hit('no-repo', { links: {} }),
      hit('insecure', { flags: { insecure: 1 } }), hit('off-topic', { description: 'a date picker', keywords: ['date-picker'] }),
      hit('desc-only', { keywords: [], description: 'a code index for agents' }),
      hit('@types/some', { weekly: 900 }),
    ] };
    const th = { excludeScopes: ['@types'] };
    const r1 = await run(s, registry({ docs: {}, search }), { config: { thresholds: th, watchlist: [] } });
    assert.deepEqual(r1.events.map((e) => e.pkg), ['good-one']);
    assert.equal(r1.events[0].kind, 'new');
    assert.deepEqual((await run(s, registry({ docs: {}, search }), { config: { thresholds: th, watchlist: [] } })).events, []);
    assert.ok(readState(s.state).seen['good-one']);
    assert.ok(!readState(s.state).seen['too-few']); // not remembered: it may pass later
  } finally { s.fx.cleanup(); }
});

test('precision on recorded answers: the noise is dropped, the small on-topic packages are kept', async () => {
  const s = setup();
  try {
    const th = shipped().thresholds;
    assert.equal(th.minWeeklyDownloads, 50);
    const noise = fixture('search-noise.json');
    const r = await run(s, registry({ search: { '*': noise.objects } }), { config: { queries: shipped().queries, thresholds: th, watchlist: [] }, run: { nowMs: Date.parse('2026-12-07T12:00:00Z') } });
    const names = r.events.map((e) => e.pkg).sort();
    assert.deepEqual(names, ['codeindex-sync', 'codesift-mcp', 'grepmax']);
    for (const dropped of ['@codemirror/search', 'fuse.js', '@modelcontextprotocol/sdk', 'agent-cli-detector', 'am-i-vibing']) assert.ok(!names.includes(dropped), dropped);
  } finally { s.fx.cleanup(); }
});

test('precision on a recorded registry answer: the first run reports at most 5, ranked by match then downloads', async () => {
  const s = setup();
  try {
    const live = fixture('search-mcp-code-search.json');
    const q = 'keywords:mcp keywords:code-search';
    const r = await run(s, registry({ search: { [q]: live.objects } }), { config: { queries: [q], thresholds: shipped().thresholds, watchlist: [] } });
    assert.equal(r.events.length, 5);
    assert.equal(r.events[0].pkg, 'graph-indexer'); // best match, most downloads
    assert.ok(!r.events.some((e) => e.pkg === 'github-repos-manager-mcp' || e.pkg === 'qorvyn')); // no repository link
    const r2 = await run(s, registry({ search: { [q]: live.objects } }), { config: { queries: [q], thresholds: shipped().thresholds, watchlist: [] } });
    assert.equal(r2.events.length, 3); // maxNewPerRun after the first run
    assert.ok(!r2.events.some((e) => r.events.some((p) => p.pkg === e.pkg)));
  } finally { s.fx.cleanup(); }
});

test('caps: firstRunMaxNew on the first run, maxNewPerRun after; search requests are serial and spaced', async () => {
  const s = setup();
  try {
    const search = { '*': Array.from({ length: 9 }, (_, i) => hit(`idx-${i}`, { weekly: 100 + i })) };
    const r1 = await run(s, registry({ search }), { config: { watchlist: [] } });
    assert.deepEqual(r1.events.map((e) => e.pkg), ['idx-8', 'idx-7', 'idx-6', 'idx-5', 'idx-4']);
    const r2 = await run(s, registry({ search }), { config: { watchlist: [] } });
    assert.deepEqual(r2.events.map((e) => e.pkg), ['idx-3', 'idx-2', 'idx-1']);
    // serial and spaced
    let inFlight = 0; let peak = 0;
    const slow = async (url) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 5)); inFlight--; return { ok: true, status: 200, json: async () => ({ objects: [] }) }; };
    const gaps = [];
    await run(setup(), slow, { config: { watchlist: [], queries: ['keywords:a', 'keywords:b', 'keywords:c'] }, run: { sleepFn: async (ms) => { gaps.push(ms); }, searchGapMs: 300 } });
    assert.equal(peak, 1);
    assert.deepEqual(gaps, [300, 300]);
  } finally { s.fx.cleanup(); }
});

test('matchScore: whole tokens in the name or keywords; the description only breaks ties; qualifiers other than keywords are not topics', () => {
  const th = { minQueryMatch: 0.75 };
  assert.deepEqual(queryTokens('keywords:mcp keywords:code-search not:deprecated'), ['mcp', 'code', 'search']);
  assert.equal(matchScore({ name: 'x', keywords: [], description: 'a code index tool' }, 'keywords:code-index', th), null);
  assert.ok(matchScore({ name: 'x', keywords: ['code-index'] }, 'keywords:code-index', th) >= 1);
  assert.equal(matchScore({ name: 'webhooks-lib', keywords: [] }, 'keywords:claude-code keywords:hooks', th), null); // 'webhooks' is not 'hooks'
  assert.ok(matchScore({ name: 'my-hooks', keywords: ['claude-code'] }, 'keywords:claude-code keywords:hooks', th) >= 1);
  assert.equal(matchScore({ name: 'x', keywords: ['agent'] }, 'keywords:agent-memory', th), null); // 'agent' alone is a stoplist word, 'memory' is missing
  assert.equal(passesThreshold(hit('x', { keywords: [] }), 'keywords:code-index', NOW, { minWeeklyDownloads: 50, maxAgeDays: 180, minQueryMatch: 0.75 }), false);
});

test('ack: records a row for adopt, evaluate and ignore, refuses an unknown package, counts a package once, keeps adopt and evaluate watched', async () => {
  const s = setup();
  try {
    const search = { 'keywords:code-index': [hit('good-one')] };
    await run(s, registry({ search }), { config: { watchlist: [] } });
    assert.equal(pendingEvents(readState(s.state)).length, 1);
    const rows = [];
    const opts = { nowMs: NOW, stateFilePath: s.state, config: cfg({ watchlist: [] }), append: (f, r) => rows.push([f, r]) };
    ack('good-one', 'adopt', opts);
    assert.deepEqual(rows, [['oss-watch.jsonl', { at: new Date(NOW).toISOString(), kind: 'ack', pkg: 'good-one', decision: 'adopt' }]]);
    const st = readState(s.state);
    assert.equal(st.acks['good-one'], 'adopt'); assert.deepEqual(st.extra, ['good-one']); assert.equal(pendingEvents(st).length, 0);
    ack('good-one', 'evaluate', opts); // already counted: no second metric row
    assert.equal(rows.length, 1);
    ack('good-one', 'ignore', opts); // an ignore is always recorded
    assert.equal(rows.length, 2);
    assert.throws(() => ack('good-one', 'maybe', opts));
    assert.throws(() => ack('never-heard-of', 'adopt', opts), /never flagged/);
    assert.throws(() => ack('../bad', 'adopt', opts), /not a valid npm package name/);
    assert.equal(rows.length, 2);
    // the adopted package is now watched: its baseline is taken, then a minor bump is reported
    const reg1 = registry({ docs: { 'good-one': { version: '1.0.0' } } });
    await run(s, reg1);
    assert.ok(reg1.calls.some((u) => u.includes('/good-one/latest')));
    const r = await run(s, registry({ docs: { 'good-one': { version: '1.2.0' } } }));
    assert.equal(r.events[0].kind, 'version');
    assert.equal(BENEFIT_FILTERS.oss_watch_adopted({ kind: 'ack', decision: 'adopt' }), true);
    assert.equal(BENEFIT_FILTERS.oss_watch_adopted({ kind: 'ack', decision: 'evaluate' }), true);
    assert.equal(BENEFIT_FILTERS.oss_watch_adopted({ kind: 'ack', decision: 'ignore' }), false);
    assert.equal(BENEFIT_FILTERS.oss_watch_adopted({ kind: 'new', decision: 'adopt' }), false);
  } finally { s.fx.cleanup(); }
});

test('the daily cadence holds, failed attempts included', async () => {
  const s = setup();
  try {
    const reg = registry({ docs: { 'lib-a': { version: '1.0.0' } } });
    const opts = { fetchFn: reg, config: cfg(), stateFilePath: s.state, sleepFn: noSleep };
    assert.equal((await runOssWatch({ ...opts, nowMs: NOW })).status, 'ok');
    const n = reg.calls.length;
    assert.equal((await runOssWatch({ ...opts, nowMs: NOW + 3600e3 })).status, 'skipped');
    assert.equal(reg.calls.length, n);
    assert.equal((await runOssWatch({ ...opts, nowMs: NOW + CHECK_INTERVAL_MS + 1 })).status, 'ok');
    const failing = registry({ fail: true });
    const t2 = NOW + 3 * CHECK_INTERVAL_MS;
    assert.equal((await runOssWatch({ ...opts, fetchFn: failing, nowMs: t2 })).status, 'unreachable');
    assert.equal((await runOssWatch({ ...opts, fetchFn: failing, nowMs: t2 + 1000 })).status, 'skipped');
  } finally { s.fx.cleanup(); }
});

test('unreachable: no throw, no events, state keeps what it had', async () => {
  const s = setup();
  try {
    await run(s, registry({ docs: { 'lib-a': { version: '1.0.0' } } }));
    const r = await run(s, registry({ fail: true }));
    assert.equal(r.status, 'unreachable'); assert.deepEqual(r.events, []);
    assert.equal(readState(s.state).watch['lib-a'].version, '1.0.0');
    const http = async () => ({ ok: false, status: 503, json: async () => ({}) });
    assert.equal((await run(s, http)).status, 'unreachable');
  } finally { s.fx.cleanup(); }
});

test('429: a short Retry-After is honoured once; a long one gives up on that request; all-429 retries in an hour', async () => {
  const s = setup();
  try {
    const slept = [];
    let n = 0;
    const flaky = async (url) => {
      if (n++ === 0) return tooMany('1');
      return { ok: true, status: 200, json: async () => ({ version: '1.0.0' }) };
    };
    const r = await run(s, flaky, { config: { queries: [] }, run: { sleepFn: async (ms) => { slept.push(ms); } } });
    assert.equal(r.status, 'ok'); assert.deepEqual(slept, [1000]);
    assert.equal(readState(s.state).watch['lib-a'].version, '1.0.0');
    // a Retry-After beyond the cap is not waited for
    const s2 = setup();
    const slept2 = [];
    const r2 = await run(s2, async () => tooMany('3600'), { run: { sleepFn: async (ms) => { slept2.push(ms); } } });
    assert.equal(r2.status, 'unreachable'); assert.equal(r2.rateLimited, true); assert.equal(r2.reason, 'HTTP 429');
    assert.deepEqual(slept2, []);
    // all 429: the next attempt is due in about an hour, not a day
    const opts = { config: cfg(), stateFilePath: s2.state, sleepFn: noSleep };
    const ok = registry({ docs: { 'lib-a': { version: '1.0.0' } } });
    const t0 = NOW + 10 * DAY;
    await runOssWatch({ ...opts, fetchFn: async () => tooMany(null), nowMs: t0 });
    assert.equal((await runOssWatch({ ...opts, fetchFn: ok, nowMs: t0 + RATE_LIMIT_RETRY_MS / 2 })).status, 'skipped');
    assert.equal((await runOssWatch({ ...opts, fetchFn: ok, nowMs: t0 + RATE_LIMIT_RETRY_MS + 1000 })).status, 'ok');
    s2.fx.cleanup();
  } finally { s.fx.cleanup(); }
});

test('report scout vs manual: a manual run leaves its events for the scout, and the scout reports each once', async () => {
  const s = setup();
  try {
    const search = { 'keywords:code-index': [hit('good-one')] };
    const m = await run(s, registry({ search }), { config: { watchlist: [] }, run: { report: 'manual' } });
    assert.deepEqual(m.events.map((e) => e.pkg), ['good-one']);
    const base = { fetchFn: registry({ search }), config: cfg({ watchlist: [] }), stateFilePath: s.state, sleepFn: noSleep, nowMs: NOW + 3600e3, report: 'scout' };
    const a = await runOssWatch(base); // within 24 hours: skipped, but the scout still gets what the manual run found
    assert.equal(a.status, 'skipped'); assert.deepEqual(a.events.map((e) => e.pkg), ['good-one']);
    assert.deepEqual((await runOssWatch(base)).events, []);
    assert.equal(pendingEvents(readState(s.state)).length, 1, 'still unacked for the list command');
  } finally { s.fx.cleanup(); }
});

test('detector: option off and scout_suppress=oss_watch make no request; the signal text is the flag lines; a 429 is quiet', async () => {
  const s = setup();
  try {
    const reg = registry({ search: { 'keywords:code-index': [hit('good-one', { weekly: 900 })] }, docs: { 'lib-a': { version: '1.0.0' } } });
    const base = { fetchFn: reg, config: cfg(), stateFilePath: s.state, sleepFn: noSleep, nowMs: NOW, force: true };
    const rows = [];
    const append = (f, r) => rows.push([f, r]);
    assert.equal(await ossWatchDetector({ ...base, enabled: false, append }), null);
    assert.equal(await ossWatchDetector({ ...base, suppressed: new Set(['oss_watch']), append }), null);
    assert.equal(reg.calls.length, 0);
    assert.deepEqual(rows, []);
    const d = await ossWatchDetector({ ...base, append });
    assert.match(d.text, /^\[oss-watch\] new package good-one 1\.0\.0 \(900 downloads\/week\)$/);
    assert.equal(d.shown, 1);
    assert.deepEqual(rows.map(([f, r]) => [f, r.kind, r.pkg, r.shown]), [['oss-watch.jsonl', 'new', 'good-one', true]]);
    assert.equal(await ossWatchDetector({ ...base, force: false, append }), null); // nothing new within the day
    const s2 = setup();
    const quiet = await ossWatchDetector({ ...base, stateFilePath: s2.state, fetchFn: async () => tooMany(null), append });
    assert.equal(quiet, null);
    assert.equal(rows.length, 1);
    s2.fx.cleanup();
  } finally { s.fx.cleanup(); }
});

test('flag report: five lines then "N more" naming the CLI', () => {
  const evs = Array.from({ length: 8 }, (_, i) => ({ at: 'x', kind: 'version', pkg: `p${i}`, from: '1.0.0', to: '1.1.0', bump: 'minor' }));
  const rep = flagReport(evs);
  const lines = rep.text.split('\n');
  assert.equal(lines.length, 6); assert.equal(rep.shown, 5);
  assert.match(lines[5], /^\[oss-watch\] 3 more: node scripts\/oss-watch\.mjs list$/);
  assert.match(flagLine(evs[0]), /^\[oss-watch\] p0 1\.0\.0 -> 1\.1\.0 \(minor\)$/);
});

test('config: the shipped defaults carry the qualifier queries, the thresholds and the extra watchlist entries', () => {
  const fx = makeFixture();
  try {
    const c = shipped();
    assert.ok(c.watchlist.includes('web-tree-sitter') && c.watchlist.includes('@zilliz/claude-context-core') && c.watchlist.includes('ccusage'));
    assert.ok(c.queries.length > 0 && c.queries.every((q) => /^keywords:/.test(q)));
    assert.ok(!c.queries.some((q) => q.includes('not:deprecated')), 'the registry does not list not:deprecated');
    assert.deepEqual([c.thresholds.minWeeklyDownloads, c.thresholds.maxWeeklyDownloads, c.thresholds.maxNewPerRun, c.thresholds.firstRunMaxNew], [50, 1000000, 3, 5]);
    assert.ok(c.thresholds.excludeScopes.includes('@modelcontextprotocol') && c.thresholds.excludeScopes.includes('@codemirror'));
  } finally { fx.cleanup(); }
});

test('CLI: ack of a watched package writes the metric row; an unknown package and a bad decision exit 2; run writes no telemetry', () => {
  const fx = makeFixture();
  try {
    const env = childEnv({ AGENT_COMPANION_OSS_WATCH_NO_NET: '1' });
    const cli = join(PLUGIN_ROOT, 'scripts', 'oss-watch.mjs');
    const go = (...a) => spawnSync(process.execPath, [cli, ...a], { env, encoding: 'utf8', windowsHide: true });
    const tel = join(fx.stateDir, 'telemetry', 'oss-watch.jsonl');
    const r = go('ack', 'ccusage', 'evaluate');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(tel));
    const row = JSON.parse(readFileSync(tel, 'utf8').trim().split('\n').pop());
    assert.equal(row.kind, 'ack'); assert.equal(row.pkg, 'ccusage'); assert.equal(row.decision, 'evaluate');
    assert.match(go('list').stdout, /no open flags/);
    assert.equal(go('ack', 'x', 'nope').status, 2);
    const unknown = go('ack', 'never-heard-of', 'adopt');
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /never flagged/);
    assert.equal(go('ack', '../bad', 'adopt').status, 2);
    const before = readFileSync(tel, 'utf8');
    const j = go('run', '--json', '--force');
    assert.equal(j.status, 0, j.stderr);
    assert.equal(JSON.parse(j.stdout).status, 'unreachable');
    assert.equal(readFileSync(tel, 'utf8'), before, 'a manual run writes no telemetry');
  } finally { fx.cleanup(); }
});

// ---- scout-surface hides the kind in both blocks ------------------------------------------------------------------
test('scout-surface: the passive line and the triage line never list oss_watch', () => {
  const fx = makeFixture();
  try {
    const dir = stateDir();
    mkdirSync(dir, { recursive: true });
    const checkedAt = new Date().toISOString();
    const signals = [{ kind: 'oss_watch', detail: '[oss-watch] new package good-one' }, { kind: 'spawn_activity', detail: 'd' }];
    writeFileSync(join(dir, 'scout-latest.json'), JSON.stringify({ checkedAt, signals }));
    const ctxOf = (env) => {
      const res = runHook('hooks/scout-surface.mjs', { session_id: 's-oss', cwd: fx.dir }, { cwd: fx.dir, env });
      assert.equal(res.status, 0, res.stderr);
      return res.json?.hookSpecificOutput?.additionalContext || '';
    };
    const passive = ctxOf({});
    assert.match(passive, /1 drift signal\(s\)/); assert.match(passive, /spawn_activity/);
    assert.doesNotMatch(passive, /oss_watch|oss-watch/);
    // only the hidden kind: nothing to say at all
    writeFileSync(join(dir, 'scout-latest.json'), JSON.stringify({ checkedAt, signals: [signals[0]] }));
    assert.equal(ctxOf({}), '');
    // the triage block (hand-off state)
    const state = applyRun(emptyState(), { checkedAt, signals }).state;
    mkdirSync(dirname(paths(dir).state), { recursive: true });
    writeFileSync(paths(dir).state, JSON.stringify(state));
    const triage = ctxOf({ CLAUDE_PLUGIN_OPTION_SCOUT_TRIAGE_CWDS: fx.dir.replace(/\\/g, '/') });
    assert.match(triage, /Scout triage: 1 unacknowledged signal\(s\): spawn_activity/);
    assert.doesNotMatch(triage, /oss_watch|oss-watch/);
  } finally { fx.cleanup(); }
});

// ---- the ledger reads the metric file -----------------------------------------------------------------------------
test('ledger: telemetry/oss-watch.jsonl feeds the oss_watch benefit (adopt and evaluate, once per package)', async () => {
  const s = setup();
  try {
    const conf = cfg({ watchlist: ['lib-a', 'lib-b', 'lib-c'] });
    const o = { nowMs: NOW, stateFilePath: s.state, config: conf };
    ack('lib-a', 'adopt', o); ack('lib-b', 'evaluate', o); ack('lib-a', 'evaluate', o); ack('lib-c', 'ignore', o);
    const tel = join(s.fx.stateDir, 'telemetry');
    assert.ok(existsSync(join(tel, 'oss-watch.jsonl')));
    const telemetry = await collectTelemetry(tel, NOW - 7 * DAY, NOW + DAY);
    assert.equal(telemetry.ossWatch.length, 3);
    const scan = { sessions: new Map(), injections: [], totalUnits: 100, files: 0, denyRows: [] };
    const ledger = buildLedger({ scan, telemetry, since: NOW - 7 * DAY, until: NOW + DAY });
    const f = ledger.features.find((x) => x.id === 'oss_watch');
    assert.equal(f.benefit.count, 2);
    assert.equal(f.benefit.source_rows, 2); // the ignore row is not a benefit row
  } finally { s.fx.cleanup(); }
});
