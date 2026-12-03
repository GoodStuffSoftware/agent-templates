// The prompt-cache bridge (item 28): the hooks module hooks/prompt-cache-probe.mjs against a fake engine, and
// the reader hooks/lib/prompt-cache.mjs. Synthetic fixtures only.

import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { register, bridgeRecord, isNewMiss, MISSES_MAX_LINES } from '../hooks/prompt-cache-probe.mjs';
import { readCacheState, armDelaySeconds, pingTiming, EARLY_MS } from '../hooks/lib/prompt-cache.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = join(HERE, '..', 'hooks', 'prompt-cache-probe.mjs');
const ROOT = '/state/ac';
const PC = { isWarm: true, expiresAt: 1_700_003_600_000, ttl: '1h', recacheTokens: 80000 };

function fakeEngine({ sid = 'sess-1', infoThrows = false, writeThrows = false, clockThrows = false, idMissing = false, usagePc } = {}) {
  const files = new Map();
  const $ = {
    env: { get: async (n) => (n === 'AGENT_COMPANION_STATE_DIR' ? ROOT : undefined) },
    clock: { now: async () => { if (clockThrows) throw new Error('clock'); return 1_700_000_000_000; } },
    session: {
      id: async () => { if (infoThrows) throw new Error('id'); if (idMissing) throw new Error('no session.id'); return sid ?? ''; },
      info: async () => { if (infoThrows) throw new Error('info'); return sid ? { transcriptPath: `/t/proj/${sid}.jsonl` } : {}; },
      usage: async () => ({ promptCache: usagePc }),
    },
    fs: {
      exists: async (p) => files.has(p),
      read: async (p) => files.get(p),
      write: async (p, t) => { if (writeThrows) throw new Error('disk'); files.set(p, t); },
    },
  };
  const hooks = {};
  register((event, hook) => { hooks[event] = hook; });
  let nexted = 0;
  const next = async (e) => { nexted += 1; return { ok: e }; };
  const fire = async (e, event = 'session.measure') => {
    const r = await hooks[event]($, e, next);
    await new Promise((res) => setTimeout(res, 5)); // the write is not awaited by the hook
    return r;
  };
  return { fire, files, nexted: () => nexted };
}

test('measure with a full promptCache writes the bridge with the ms expiry', async () => {
  const t = fakeEngine();
  await t.fire({ promptCache: PC });
  const rec = JSON.parse(t.files.get(`${ROOT}/prompt-cache-sess-1.json`));
  assert.equal(rec.v, 1);
  assert.equal(rec.sid, 'sess-1');
  assert.equal(rec.ttl, '1h');
  assert.equal(rec.expiresAt, PC.expiresAt);
  assert.equal(rec.recacheTokens, 80000);
});

test('no promptCache (older host) writes nothing and returns next\'s result', async () => {
  const t = fakeEngine();
  const r = await t.fire({});
  assert.deepEqual(r, { ok: {} });
  assert.equal(t.files.size, 0);
});

test('the usage fallback is read when the event carries none; a subagent event writes nothing', async () => {
  const t = fakeEngine({ usagePc: PC });
  await t.fire({}, 'turn.complete');
  assert.equal(t.files.size, 1);
  const s = fakeEngine();
  await s.fire({ agentId: 'x', promptCache: PC });
  assert.equal(s.files.size, 0);
});

test('next is called exactly once even when write, info or clock throws', async () => {
  for (const opts of [{ writeThrows: true }, { infoThrows: true }, { clockThrows: true }]) {
    const t = fakeEngine(opts);
    const r = await t.fire({ promptCache: PC });
    assert.deepEqual(r, { ok: { promptCache: PC } });
    assert.equal(t.nexted(), 1, JSON.stringify(opts));
  }
});

test('the id falls back to the transcript file name when session.id is unavailable', async () => {
  const t = fakeEngine({ idMissing: true });
  await t.fire({ promptCache: PC });
  assert.ok(t.files.has(`${ROOT}/prompt-cache-sess-1.json`));
});

test('no session id gives no file', async () => {
  const t = fakeEngine({ sid: null });
  await t.fire({ promptCache: PC });
  assert.equal(t.files.size, 0);
});

test('the same miss causes twice give one misses line, a new set a second', async () => {
  const t = fakeEngine();
  const miss = { ...PC, lastMissCauses: ['tools_changed'] };
  await t.fire({ promptCache: miss });
  await t.fire({ promptCache: miss });
  const lines = () => t.files.get(`${ROOT}/prompt-cache-misses.jsonl`).split('\n').filter(Boolean);
  assert.equal(lines().length, 1);
  await t.fire({ promptCache: { ...PC, lastMissCauses: ['ttl_expired_5m'] } });
  assert.equal(lines().length, 2);
  assert.deepEqual(JSON.parse(lines()[1]).causes, ['ttl_expired_5m']);
});

test('misses.jsonl stays bounded', async () => {
  const t = fakeEngine();
  for (let i = 0; i < MISSES_MAX_LINES + 20; i++) await t.fire({ promptCache: { ...PC, lastMissCauses: [`c${i}`] } });
  assert.ok(t.files.get(`${ROOT}/prompt-cache-misses.jsonl`).split('\n').filter(Boolean).length <= MISSES_MAX_LINES);
});

test('pure helpers: bridgeRecord and isNewMiss', () => {
  assert.equal(bridgeRecord(undefined, 's', 1), null);
  assert.equal(bridgeRecord(PC, '', 1), null);
  assert.equal(bridgeRecord({ ttl: '5m' }, 's', 1).expiresAt, null);
  assert.equal(isNewMiss('', { lastMissCauses: ['a'] }), true);
  assert.equal(isNewMiss('a', { lastMissCauses: ['a'] }), false);
  assert.equal(isNewMiss('', {}), false);
});

test('static scan: every on() gets a string literal, every env.get a literal, hooks.json lists both modules', () => {
  const src = readFileSync(MODULE_PATH, 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n').replace(/register = \(on\)/, '');
  const onCalls = src.match(/\bon\(/g) || [];
  const literalOn = src.match(/\bon\('[a-z]+(?:\.[a-z]+)*',/g) || [];
  assert.ok(onCalls.length >= 1);
  assert.equal(literalOn.length, onCalls.length, 'an on() call with a non-literal event name makes the module fail to load');
  assert.doesNotMatch(src, /for\s*\(.*\bon\b/, 'no loop around on()');
  const envCalls = src.match(/\$\.env\.get\(/g) || [];
  const literalEnv = src.match(/\$\.env\.get\('[A-Z_]+'\)/g) || [];
  assert.equal(literalEnv.length, envCalls.length);
  const mods = JSON.parse(readFileSync(join(HERE, '..', 'hooks', 'hooks.json'), 'utf8')).modules;
  assert.deepEqual(mods, ['./compact-floor.mjs', './prompt-cache-probe.mjs']);
});

// ---- reader ----------------------------------------------------------------

function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'pcache-'));
  try { return fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
const NOW = 1_700_000_000_000;
const put = (root, over = {}, sid = 's1') => writeFileSync(join(root, `prompt-cache-${sid}.json`), JSON.stringify({ v: 1, sid, at: NOW - 1000, ttl: '1h', expiresAt: NOW + 3_600_000, isWarm: true, ...over }));

test('readCacheState: null for missing, bad JSON, wrong v, sid mismatch, stale at, bad ttl', () => withRoot((root) => {
  assert.equal(readCacheState('s1', { now: NOW, root }), null);
  writeFileSync(join(root, 'prompt-cache-s1.json'), '{nope');
  assert.equal(readCacheState('s1', { now: NOW, root }), null);
  for (const over of [{ v: 2 }, { sid: 'other' }, { at: NOW - 3 * 3600_000 }, { ttl: '2h' }]) {
    put(root, over);
    assert.equal(readCacheState('s1', { now: NOW, root }), null, JSON.stringify(over));
  }
  put(root);
  const s = readCacheState('s1', { now: NOW, root });
  assert.equal(s.ttl, '1h');
  assert.equal(s.msLeft, 3_600_000);
  assert.equal(s.warm, true);
}));

test('armDelaySeconds', () => {
  const st = (ttl, msLeft) => ({ ttl, expiresAt: msLeft === null ? null : NOW + msLeft });
  assert.equal(armDelaySeconds(st('5m', 100_000), NOW), null);
  assert.equal(armDelaySeconds(st('1h', 3_600_000), NOW), 3300);
  assert.equal(armDelaySeconds(st('1h', 30 * 60_000), NOW), 1500);
  assert.equal(armDelaySeconds(st('1h', 3 * 60_000), NOW), 600);
  assert.equal(armDelaySeconds(st('1h', null), NOW), 3300);
  assert.equal(armDelaySeconds(st('1h', -5000), NOW), 3300, 'already expired: the next request renews it');
  assert.equal(armDelaySeconds(null, NOW), 3300);
});

test('pingTiming boundaries', () => {
  const at = (ms) => ({ expiresAt: NOW + ms });
  assert.equal(pingTiming(null, NOW), null);
  assert.equal(pingTiming({ expiresAt: null }, NOW), null);
  assert.equal(pingTiming(at(0), NOW), 'late');
  assert.equal(pingTiming(at(-1), NOW), 'late');
  assert.equal(pingTiming(at(1), NOW), 'on-time');
  assert.equal(pingTiming(at(EARLY_MS), NOW), 'on-time');
  assert.equal(pingTiming(at(EARLY_MS + 1), NOW), 'early');
});
