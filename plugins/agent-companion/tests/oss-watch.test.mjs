// npm library watch: version bumps, deprecations, repository moves, discovery thresholds, acks, cadence and the
// unreachable path. fetch is stubbed; no test reaches the network.
import { makeFixture, childEnv, PLUGIN_ROOT } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  runOssWatch, ack, readState, bumpKind, passesThreshold, flagReport, flagLine, pendingEvents, loadConfig, packageUrl, searchUrl, CHECK_INTERVAL_MS,
} from '../scripts/lib/oss-watch.mjs';
import { BENEFIT_FILTERS } from '../scripts/lib/feature-ledger-estimators-telemetry.mjs';

const DAY = 86400000;
const NOW = Date.parse('2026-12-07T12:00:00Z');
const cfg = (extra = {}) => ({ watchlist: ['lib-a'], queries: ['code index agent'], thresholds: {}, ...extra });
const isoAgo = (d) => new Date(NOW - d * DAY).toISOString();
const hit = (name, o = {}) => ({
  downloads: { weekly: o.weekly ?? 500 }, flags: o.flags || {},
  package: { name, version: '1.0.0', description: o.description ?? 'a code index for the agent', keywords: o.keywords || [], date: o.date ?? isoAgo(10), links: o.links ?? { repository: `https://example.invalid/${name}` } },
});

// A registry stub: docs[name] is the /latest document (undefined = 404), search[query text] the objects; calls are recorded.
function registry({ docs = {}, search = {}, fail = false } = {}) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    if (fail) throw new TypeError('fetch failed');
    const u = new URL(url);
    assert.equal(u.host, 'registry.npmjs.org');
    let body;
    if (u.pathname === '/-/v1/search') body = { objects: search[u.searchParams.get('text')] || [] };
    else body = docs[decodeURIComponent(u.pathname.slice(1)).replace(/\/latest$/, '')];
    return body === undefined ? { ok: false, status: 404, json: async () => ({}) } : { ok: true, status: 200, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}

function setup() {
  const fx = makeFixture();
  return { fx, state: join(fx.stateDir, 'oss-state.json') };
}
const run = (s, reg, o = {}) => runOssWatch({ fetchFn: reg, nowMs: NOW, config: cfg(o.config), stateFilePath: s.state, force: true, ...o.run });

test('helpers: bumpKind reports minor and major only; urls encode scoped names', () => {
  assert.equal(bumpKind('1.2.3', '1.2.9'), null);
  assert.equal(bumpKind('1.2.3', '1.3.0'), 'minor');
  assert.equal(bumpKind('1.2.3', '2.0.0'), 'major');
  assert.equal(bumpKind('2.0.0', '1.9.0'), null);
  assert.equal(bumpKind('x', '1.0.0'), null);
  assert.equal(packageUrl('@scope/name'), 'https://registry.npmjs.org/@scope%2Fname/latest');
  assert.equal(searchUrl('a b', 5), 'https://registry.npmjs.org/-/v1/search?text=a%20b&size=5');
});

test('a minor bump is reported once; baseline and patch bumps are silent', async () => {
  const s = setup();
  const r1 = await run(s, registry({ docs: { 'lib-a': { version: '1.0.0', repository: { url: 'git+https://example.invalid/a.git' } } } }));
  assert.equal(r1.status, 'ok'); assert.deepEqual(r1.events, []); // first sight = baseline
  const r2 = await run(s, registry({ docs: { 'lib-a': { version: '1.0.4', repository: { url: 'git+https://example.invalid/a.git' } } } }));
  assert.deepEqual(r2.events, []); // patch
  const r3 = await run(s, registry({ docs: { 'lib-a': { version: '1.1.0', repository: { url: 'git+https://example.invalid/a.git' } } } }));
  assert.equal(r3.events.length, 1);
  assert.deepEqual([r3.events[0].kind, r3.events[0].pkg, r3.events[0].from, r3.events[0].to], ['version', 'lib-a', '1.0.4', '1.1.0']);
  const r4 = await run(s, registry({ docs: { 'lib-a': { version: '1.1.0', repository: { url: 'git+https://example.invalid/a.git' } } } }));
  assert.deepEqual(r4.events, []); // once
});

test('a deprecation and a repository move are each reported once', async () => {
  const s = setup();
  await run(s, registry({ docs: { 'lib-a': { version: '1.0.0', repository: 'https://example.invalid/a' } } }));
  const reg = registry({ docs: { 'lib-a': { version: '1.0.0', deprecated: 'use lib-b', repository: 'https://example.invalid/moved' } } });
  const r = await run(s, reg);
  assert.deepEqual(r.events.map((e) => e.kind).sort(), ['deprecated', 'repo']);
  assert.deepEqual((await run(s, reg)).events, []);
});

test('a new package is reported once and remembered; a below-threshold package is ignored', async () => {
  const s = setup();
  const search = { 'code index agent': [
    hit('good-one', { weekly: 900 }),
    hit('too-few', { weekly: 20 }), hit('stale', { date: isoAgo(400) }), hit('no-repo', { links: {} }),
    hit('insecure', { flags: { insecure: 1 } }), hit('off-topic', { description: 'a date picker' }),
  ] };
  const r1 = await run(s, registry({ docs: {}, search }));
  assert.deepEqual(r1.events.map((e) => e.pkg), ['good-one']);
  assert.equal(r1.events[0].kind, 'new');
  const r2 = await run(s, registry({ docs: {}, search }));
  assert.deepEqual(r2.events, []);
  assert.ok(readState(s.state).seen['good-one']);
  assert.ok(!readState(s.state).seen['too-few']); // not remembered: it may pass later
});

test('passesThreshold: word match is a share of the query words', () => {
  const th = { minWeeklyDownloads: 150, maxAgeDays: 180, minQueryMatch: 0.6 };
  assert.equal(passesThreshold(hit('x', { description: 'code' }), 'code index agent', NOW, th), false);
  assert.equal(passesThreshold(hit('x', { description: 'code index agent tool' }), 'code index agent', NOW, th), true);
});

test('ack records a row, marks flags handled, and keeps adopt and evaluate on the watchlist', async () => {
  const s = setup();
  const search = { 'code index agent': [hit('good-one')] };
  await run(s, registry({ search }));
  assert.equal(pendingEvents(readState(s.state)).length, 1);
  const rows = [];
  ack('good-one', 'adopt', { nowMs: NOW, stateFilePath: s.state, append: (f, r) => rows.push([f, r]) });
  assert.deepEqual(rows, [['oss-watch.jsonl', { at: new Date(NOW).toISOString(), kind: 'ack', pkg: 'good-one', decision: 'adopt' }]]);
  const st = readState(s.state);
  assert.equal(st.acks['good-one'], 'adopt'); assert.deepEqual(st.extra, ['good-one']); assert.equal(pendingEvents(st).length, 0);
  assert.throws(() => ack('good-one', 'maybe', { stateFilePath: s.state, append() {} }));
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
});

test('the daily cadence holds, failed attempts included', async () => {
  const s = setup();
  const reg = registry({ docs: { 'lib-a': { version: '1.0.0' } } });
  const opts = { fetchFn: reg, config: cfg(), stateFilePath: s.state };
  assert.equal((await runOssWatch({ ...opts, nowMs: NOW })).status, 'ok');
  const n = reg.calls.length;
  assert.equal((await runOssWatch({ ...opts, nowMs: NOW + 3600e3 })).status, 'skipped');
  assert.equal(reg.calls.length, n);
  assert.equal((await runOssWatch({ ...opts, nowMs: NOW + CHECK_INTERVAL_MS + 1 })).status, 'ok');
  const failing = registry({ fail: true });
  const t2 = NOW + 3 * CHECK_INTERVAL_MS;
  assert.equal((await runOssWatch({ ...opts, fetchFn: failing, nowMs: t2 })).status, 'unreachable');
  assert.equal((await runOssWatch({ ...opts, fetchFn: failing, nowMs: t2 + 1000 })).status, 'skipped');
});

test('unreachable: no throw, no events, state keeps what it had', async () => {
  const s = setup();
  await run(s, registry({ docs: { 'lib-a': { version: '1.0.0' } } }));
  const r = await run(s, registry({ fail: true }));
  assert.equal(r.status, 'unreachable'); assert.deepEqual(r.events, []);
  assert.equal(readState(s.state).watch['lib-a'].version, '1.0.0');
  const http = async () => ({ ok: false, status: 503, json: async () => ({}) });
  assert.equal((await run(s, http)).status, 'unreachable');
});

test('flag report: five lines then "N more" naming the CLI', () => {
  const evs = Array.from({ length: 8 }, (_, i) => ({ at: 'x', kind: 'version', pkg: `p${i}`, from: '1.0.0', to: '1.1.0', bump: 'minor' }));
  const rep = flagReport(evs);
  const lines = rep.text.split('\n');
  assert.equal(lines.length, 6); assert.equal(rep.shown, 5);
  assert.match(lines[5], /^\[oss-watch\] 3 more: node scripts\/oss-watch\.mjs list$/);
  assert.match(flagLine(evs[0]), /^\[oss-watch\] p0 1\.0\.0 -> 1\.1\.0 \(minor\)$/);
});

test('config: the user file merges over the shipped defaults', () => {
  const fx = makeFixture();
  const user = join(process.env.AGENT_COMPANION_STATE_DIR, 'user-oss.json');
  assert.ok(fx);
  const shipped = loadConfig({ user });
  assert.ok(shipped.watchlist.includes('web-tree-sitter') && shipped.queries.length > 0 && shipped.thresholds.minWeeklyDownloads === 150);
});

test('CLI: ack writes the metric row; list shows nothing once acked', () => {
  const fx = makeFixture();
  const env = childEnv({});
  const cli = join(PLUGIN_ROOT, 'scripts', 'oss-watch.mjs');
  const r = spawnSync(process.execPath, [cli, 'ack', 'some-pkg', 'evaluate'], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  const tel = join(process.env.AGENT_COMPANION_STATE_DIR, 'telemetry', 'oss-watch.jsonl');
  assert.ok(existsSync(tel));
  const row = JSON.parse(readFileSync(tel, 'utf8').trim().split('\n').pop());
  assert.equal(row.kind, 'ack'); assert.equal(row.pkg, 'some-pkg'); assert.equal(row.decision, 'evaluate');
  assert.match(spawnSync(process.execPath, [cli, 'list'], { env, encoding: 'utf8', windowsHide: true }).stdout, /no open flags/);
  assert.equal(spawnSync(process.execPath, [cli, 'ack', 'x', 'nope'], { env, encoding: 'utf8', windowsHide: true }).status, 2);
  assert.ok(fx);
});
