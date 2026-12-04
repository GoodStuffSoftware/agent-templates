// Release watch significance test and confirmation (0.31.84), and the replay of the logged flag episodes through them.
// The fixture holds the numbers the check log recorded for each flag episode (tests/fixtures/release-watch-episodes.json). The replay runs them
// through the real code (W.significance, W.confirmFlags, S.meetsHoldFloor, S.openFlag, S.maybeHold, S.dismissFlag) and asserts, for every
// past false hold, the mechanism that now stops it.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';

const HOUR = 3600e3;
const T = Date.parse('2026-03-01T10:00:00Z');
process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_HOLD_SCOPE = 'all';

let tmp; let state; let claude;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rws-'));
  state = join(tmp, 'ac'); claude = join(tmp, 'claude');
  mkdirSync(join(state, 'state'), { recursive: true }); mkdirSync(join(claude, 'plugins'), { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claude; process.env.AGENT_COMPANION_STATE_DIR = state; process.env.AGENT_COMPANION_DESKTOP_SESSIONS_DIR = join(tmp, 'desk');
  delete process.env.AGENT_COMPANION_FAKE_NOW; delete process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_ALPHA;
});

const W = await import('../scripts/release-watch.mjs');
const S = await import('../hooks/lib/release-watch-state.mjs');
const FIX = JSON.parse(readFileSync(new URL('./fixtures/release-watch-episodes.json', import.meta.url), 'utf8'));
const episode = (id) => FIX.episodes.find((e) => e.id === id);

// ---------- the exact tests ----------

test('binomUpper and poisUpper: known tails, edges', () => {
  assert.ok(Math.abs(W.binomUpper(1, 2, 0.5) - 0.75) < 1e-12);
  assert.ok(Math.abs(W.binomUpper(2, 2, 0.5) - 0.25) < 1e-12);
  assert.ok(Math.abs(W.binomUpper(3, 10, 0.1) - 0.0701908264) < 1e-9, 'P(X>=3), Binomial(10, 0.1)');
  assert.equal(W.binomUpper(0, 10, 0.1), 1, 'zero events is no evidence');
  assert.equal(W.binomUpper(11, 10, 0.5), 0, 'more events than trials');
  assert.ok(Math.abs(W.poisUpper(1, 1) - (1 - Math.exp(-1))) < 1e-12);
  assert.ok(Math.abs(W.poisUpper(3, 2) - 0.3233235838) < 1e-9, 'P(X>=3), Poisson(2)');
  assert.equal(W.poisUpper(0, 5), 1);
});

test('significance: each unit, and the baseline floors keep a zero baseline from making one event impossible', () => {
  // share: 3 blocked of 39 against a 1.8% base (episode 2)
  assert.equal(W.significance({ unit: '%', n: 39, events: 3, base: 1.8, value: 7.7 }), 0.0329);
  // per 100: 3 of 116 spawns against 0.6 per 100 (episode 10)
  assert.equal(W.significance({ unit: '/100', n: 116, events: 3, base: 0.6, value: 2.6 }), 0.0337);
  // per hour: exposure defaults to events / value
  assert.ok(W.significance({ unit: '/lead-h', n: 3, events: 12, base: 1.47, value: 3 }) > 0.01);
  // a zero baseline is floored: 1 event of 26 spawns is not conclusive, 6 of 38 is
  assert.ok(W.significance({ unit: '/100', n: 26, events: 1, base: 0, value: 3.8 }) > 0.01);
  assert.ok(W.significance({ unit: '/100', n: 38, events: 6, base: 0, value: 15.8 }) < 1e-6);
  assert.ok(W.significance({ unit: 'workers', n: 20, events: 10, base: 0, value: 10 }) < 1e-6);
  // not testable: no events recorded, no value, or a unit the test does not cover
  assert.equal(W.significance({ unit: '%', n: 20, events: NaN, base: 1, value: 5 }), null);
  assert.equal(W.significance({ unit: '%', n: 20, events: 3, base: 1, value: null }), null);
  assert.equal(W.significance({ unit: 'units/worker', n: 20, events: 3, base: 1, value: 5 }), null);
});

test('significance: a zero baseline over baseN workers uses half an event in the baseline (never below 0.1%), so the metric minimum of 5 can flag', () => {
  // the flat 1% floor gave p = 0.014 for 5 of 140, so a new hook signature could never flag at its own minimum
  assert.ok(W.significance({ unit: 'workers', n: 140, events: 5, base: 0, value: 5, baseN: 140 }) < 0.01);
  assert.ok(W.significance({ unit: 'workers', n: 130, events: 5, base: 0, value: 5, baseN: 130 }) < 0.01, 'api-errors shape');
  assert.ok(W.significance({ unit: '%', trials: 140, n: 140, events: 5, base: 0, value: 3.6, baseN: 140 }) < 0.01, 'hook-error-share shape');
  assert.ok(W.significance({ unit: 'workers', n: 140, events: 5, base: 0, value: 5 }) > 0.01, 'without baseN the 1% floor stays');
  assert.ok(W.significance({ unit: 'workers', n: 140, events: 1, base: 0, value: 1, baseN: 140 }) > 0.01, 'one event is still not conclusive');
  assert.ok(W.significance({ unit: 'workers', n: 140, events: 5, base: 2, value: 5, baseN: 140 }) > 0.01, 'a non-zero baseline is unchanged');
  assert.equal(W.significance({ unit: 'workers', n: 5000, events: 10, base: 0, value: 10, baseN: 5000 }), +W.binomUpper(10, 5000, 0.001).toPrecision(3), 'a huge baseline floors the null rate at 0.1%');
  // end to end through evaluate: a new signature with 5 workers of 140 flags
  const w = { n: 140, finished: 140, unitsPerWorker: { mean: 1, p50: 0.8, p90: 2 }, peakCtxP90: 100000, over110kPct: 0, over150kPct: 0, noStatusPct: 0, partialPct: 0, blockedPct: 0, hookErrorWorkersPct: 0, apiErrorWorkers: 0, apiNonUsageWorkers: 0 };
  const m = { spawns: { since: 100, base: 700, perHour: { since: 10, base: 10 } }, span: { since: 10, base: 168 }, telemetry: {}, bash: { since: { n: 300, realFails: 0, realFailPct: 0, refusals: 0, refusalPer100: 0 }, base: { n: 500, realFails: 0, realFailPct: 0, refusals: 0, refusalPer100: 0 } }, bashExit: {}, activeHours: { since: 10, base: 100 },
    queueClears: { since: 0, base: 0, perHour: { since: 0, base: 0 } }, workers: { since: { ...w }, base: { ...w } }, hookSignatures: { since: { 'PreToolUse:Bash invented new boom': 5 }, base: {} } };
  assert.ok(W.evaluate(m).flags.some((f) => f.name === 'hook-signature:PreToolUse:Bash invented new boom'));
  m.workers.since.apiNonUsageWorkers = 5; m.workers.base.apiNonUsageWorkers = 0;
  assert.ok(W.evaluate(m).flags.some((f) => f.name === 'api-errors'));
});

test('release_watch_alpha: default 0.01, the option replaces it, nonsense falls back', () => {
  assert.equal(W.ALPHA_DEFAULT, 0.01);
  assert.equal(W.alphaOf(), 0.01);
  assert.equal(W.alphaOf({ alpha: 0.05 }), 0.05);
  assert.equal(W.alphaOf({ alpha: 0 }), 0.01);
  assert.equal(W.alphaOf({ alpha: 2 }), 0.01);
  process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_ALPHA = '0.001';
  assert.equal(W.alphaOf(), 0.001);
  process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_ALPHA = 'abc';
  assert.equal(W.alphaOf(), 0.01);
});

test('confirmFlags: 2 of the last 3 checks, the since-install window, the exempt flag, the first check unconfirmed', () => {
  const f = [{ name: 'a' }, { name: 'b' }, { name: 'runaway' }];
  // first conclusive check of a release: nothing to confirm with
  assert.deepEqual(W.confirmFlags({ flags: f }).map((x) => [x.name, x.confirmed, x.confirmedBy]), [['a', false, undefined], ['b', false, undefined], ['runaway', true, 'exempt']]);
  // a flagged name in one of the previous 2 conclusive checks confirms it
  const prior = [{ verdict: 'flag', flags: ['a'] }, { verdict: 'clean', flags: [] }];
  const c = W.confirmFlags({ flags: f, prior });
  assert.deepEqual(c.map((x) => [x.name, x.confirmed, x.confirmedBy]), [['a', true, '2-of-3'], ['b', false, undefined], ['runaway', true, 'exempt']]);
  // only the last 2 count, and an inconclusive check does not count as a check
  assert.equal(W.confirmFlags({ flags: [{ name: 'a' }], prior: [{ verdict: 'flag', flags: ['a'] }, { verdict: 'clean', flags: [] }, { verdict: 'clean', flags: [] }] })[0].confirmed, false);
  assert.equal(W.confirmFlags({ flags: [{ name: 'a' }], prior: [{ verdict: 'flag', flags: ['a'] }, { verdict: 'inconclusive', flags: [] }, { verdict: 'clean', flags: [] }] })[0].confirmed, true);
  // the since-install window confirms a name the previous checks do not
  const s = W.confirmFlags({ flags: [{ name: 'b' }], prior, cumulative: ['b'] });
  assert.deepEqual([s[0].confirmed, s[0].confirmedBy], [true, 'since-install']);
  assert.equal(W.confirmFlags({ flags: [{ name: 'b' }], prior, cumulative: [] })[0].confirmed, false);
  // an unconfirmed flag is not holdable; a confirmed one is, and so is one written before 0.31.84 (no field)
  const row = { n: 100, events: 20 };
  assert.equal(S.holdableFlags([{ name: 'partial-share', ...row, confirmed: false }]).length, 0);
  assert.equal(S.holdableFlags([{ name: 'partial-share', ...row, confirmed: true }]).length, 1);
  assert.equal(S.holdableFlags([{ name: 'partial-share', ...row }]).length, 1);
});

// ---------- the replay ----------

// One check of an episode through the new rules, per flag: the stage that stops it ('refusal-split', 'not-significant', 'unconfirmed', 'hold-floor') or 'holds'.
// prior = the verdict entries of the earlier conclusive checks of the same release (what chainChecks stores: the names that flagged).
function replayCheck(c, prior) {
  const alpha = W.alphaOf();
  const rows = c.flags.map((f) => {
    const events = f.fixed ? f.fixed.ev : f.ev;
    const row = { name: f.name, unit: f.unit, n: f.n, events, base: f.base, value: f.value };
    return { ...row, p: events > 0 ? W.significance(row) : null, leg: f.fixed ? f.fixed.by : null };
  });
  const sig = rows.filter((r) => r.p != null && r.p < alpha);
  const conf = W.confirmFlags({ flags: sig, prior: prior.filter((v) => v.version === c.version).slice(-2) });
  const out = rows.map((r) => {
    const k = conf.find((x) => x.name === r.name);
    const stop = r.leg ? 'refusal-split' : !k ? 'not-significant' : !k.confirmed ? 'unconfirmed' : !S.meetsHoldFloor({ name: r.name, n: r.n, events: r.events }) ? 'hold-floor' : 'holds';
    return { name: r.name, p: r.p, stop, flagged: !!k };
  });
  return { out, entry: { verdict: c.verdict, version: c.version, flags: sig.map((r) => r.name) } };
}

// The flags open when the hold started (or at the end of the episode): per name, the row of the latest check inside the episode.
function replay(e) {
  const prior = []; const perCheck = [];
  for (const c of e.checks) { const r = replayCheck(c, prior); prior.push(r.entry); perCheck.push({ at: Date.parse(c.at), ...r }); }
  const from = Date.parse(e.start); const to = e.hold ? Date.parse(e.hold) : Infinity;
  const inside = perCheck.filter((x) => x.at >= from && x.at <= to);
  const open = new Map();
  for (const x of inside) for (const o of x.out) open.set(o.name, o);
  const atHold = [...open.values()];
  // a check inside the episode whose flags would have held under the new rules, whatever the hold-time rows say
  const holdsEarlier = inside.some((x) => x.out.some((o) => o.stop === 'holds'));
  const mechanisms = [...new Set(atHold.map((o) => o.stop))].sort();
  return { atHold, holdsEarlier, mechanisms, holdsAtHold: atHold.some((o) => o.stop === 'holds') };
}
const mechanismOf = (e) => {
  const r = replay(e);
  if ((r.holdsAtHold || r.holdsEarlier) && S.DISMISS_CAUSES.includes(e.cause)) return ['dismissable'];
  if (r.holdsAtHold || r.holdsEarlier) return ['holds'];
  return r.mechanisms;
};

test('fixture: 14 episodes, the five that held and the one real catch', () => {
  assert.equal(FIX.episodes.length, 14);
  assert.deepEqual(FIX.episodes.filter((e) => e.hold).map((e) => e.id), [2, 5, 8, 11, 14]);
  assert.deepEqual(FIX.episodes.filter((e) => e.cause === 'real').map((e) => e.id), [3]);
  for (const e of FIX.episodes) assert.ok(e.checks.length, `episode ${e.id} has checks`);
});

test('replay episode 2 (blocked-share 3 of 39): stopped by the significance test (p = 0.033 against alpha 0.01)', () => {
  const r = replay(episode(2));
  assert.deepEqual(r.mechanisms, ['not-significant']);
  assert.equal(r.holdsEarlier, false);
  assert.equal(episode(2).checks[0].flags[0].ev, 3);
  assert.equal(W.significance({ unit: '%', n: 39, events: 3, base: 1.8, value: 7.7 }), 0.0329);
});

test('replay episode 5 (partial-share counting planned hand-offs): still significant and confirmed, so it is dismissable; its hold-time check is below the hold floor', () => {
  const e = episode(5);
  const r = replay(e);
  assert.equal(r.holdsEarlier, true, 'an earlier check of the episode is significant, confirmed and over the floor: statistics cannot stop it');
  // the flags open when the hold started: partial-share (latest check n 20), blocked-share 5 of 76 (p 0.015), a hook signature first seen in its last check
  assert.deepEqual(r.mechanisms, ['hold-floor', 'not-significant', 'unconfirmed']);
  assert.equal(e.cause, 'designed');
  assert.deepEqual(mechanismOf(e), ['dismissable']);
});

test('replay episode 8 (partial-share, miscount): significant and repeated, so it is dismissable; the hold-time check is below the hold floor', () => {
  const e = episode(8);
  const r = replay(e);
  assert.equal(r.holdsEarlier, true);
  assert.deepEqual(r.mechanisms, ['hold-floor', 'unconfirmed'], 'partial-share (latest check n 24) below the floor; spawn-rewrites 4 of 34 significant but first seen');
  assert.equal(e.cause, 'miscount');
  assert.deepEqual(mechanismOf(e), ['dismissable']);
  // the first flag of the release is unconfirmed: the confirmation needs a second check
  assert.equal(replayCheck(e.checks[0], []).out[0].stop, 'unconfirmed');
});

test('replay episode 11 (polling-waste, first flagged): stopped by confirmation', () => {
  const r = replay(episode(11));
  assert.deepEqual(r.mechanisms, ['unconfirmed']);
  assert.equal(r.holdsEarlier, false);
  const o = r.atHold.find((x) => x.name === 'polling-waste');
  assert.equal(o.stop, 'unconfirmed', 'significant (p < 1e-7) but the previous check of the release (handoff-hard-deny 3 of 116, p 0.034) had not flagged it');
  assert.ok(o.p < 1e-6);
  assert.equal(replayCheck(episode(11).checks[0], []).out[0].stop, 'not-significant');
});

test('replay episode 14 (hook-error-share counting refusals as errors): stopped by the refusal/crash split; the split recorded 0 broken hooks', () => {
  const e = episode(14);
  const r = replay(e);
  assert.deepEqual(r.mechanisms, ['refusal-split']);
  assert.equal(r.holdsEarlier, false);
  const f = e.checks[e.checks.length - 1].flags[0];
  assert.equal(f.name, 'hook-error-share');
  assert.equal(f.ev, 8, 'the logged count');
  assert.equal(f.fixed.ev, 0, 'the count after the split, which stops counting designed refusals as errors');
  // the earlier delegation/deny flag of the same release (12 events, p = 0.0175) was not significant either
  assert.deepEqual(replayCheck(e.checks[0], []).out.map((o) => o.stop), ['not-significant']);
});

test('every episode that held is stopped by a named mechanism, none by "holds"', () => {
  const expected = { 2: ['not-significant'], 5: ['dismissable'], 8: ['dismissable'], 11: ['unconfirmed'], 14: ['refusal-split'] };
  for (const e of FIX.episodes.filter((x) => x.hold)) assert.deepEqual(mechanismOf(e), expected[e.id], `episode ${e.id}`);
});

test('episode 12 never held (answered in time) but its delegation flag is significant and repeated: the new rules would let it hold if unanswered; episode 7 is stopped by confirmation', () => {
  assert.equal(replay(episode(12)).holdsEarlier, true);
  assert.equal(episode(12).cause, 'unrecorded');
  const r7 = replay(episode(7));
  assert.equal(r7.holdsEarlier, false);
  assert.deepEqual(r7.mechanisms, ['unconfirmed']);
});

test('the other flags that never held: the small ones are now stopped before they notify', () => {
  assert.equal(replayCheck(episode(1).checks[0], []).out[0].stop, 'not-significant', 'spawn-rewrites 1 of 26');
  assert.equal(replayCheck(episode(10).checks[0], []).out[0].stop, 'not-significant', 'handoff-hard-deny 3 of 116');
  assert.equal(replayCheck(episode(13).checks[0], []).out[0].stop, 'not-significant', 'delegation deny 12 events');
  assert.equal(replayCheck(episode(6).checks[0], []).out[0].stop, 'not-significant', 'api-errors 2 of 124');
});

// ---------- the real catch ----------

test('the real catch (0.31.65 at +8h) still flags: significant, with the two regression metrics far below alpha', () => {
  const e = episode(3);
  assert.equal(e.cause, 'real');
  assert.equal(e.checks.length, 1, 'the log has the one check of this episode');
  const r = replayCheck(e.checks[0], []);
  const byName = Object.fromEntries(r.out.map((o) => [o.name, o]));
  for (const n of ['handoff-hard-deny', 'handoff-end-block']) assert.equal(byName[n].flagged, true, `${n} still flags`);
  assert.ok(byName['handoff-hard-deny'].p < 1e-9);
  assert.ok(byName['handoff-end-block'].p < 1e-3);
  assert.equal(W.significance({ unit: '/100', n: 38, events: 6, base: 0.2, value: 15.8 }), byName['handoff-hard-deny'].p);
  assert.equal(W.significance({ unit: '/100', n: 38, events: 5, base: 1.5, value: 13.2 }), byName['handoff-end-block'].p);
});

test('the real catch notifies and is not dismissable; being the first check after the install it is unconfirmed and holds nothing (by design)', () => {
  const e = episode(3);
  const r = replayCheck(e.checks[0], []);
  const flags = W.confirmFlags({ flags: e.checks[0].flags.filter((f) => r.out.find((o) => o.name === f.name).flagged).map((f) => ({ name: f.name, value: f.value, level: f.value, limit: f.limit, n: f.n, events: f.ev, base: f.base, detail: `${f.ev} in ${f.n}` })) });
  assert.deepEqual(flags.map((f) => f.name), ['handoff-hard-deny', 'handoff-end-block', 'hook-signature:designed-handoff-limit', 'partial-share']);
  assert.ok(flags.every((f) => f.confirmed === false), 'a first conclusive check after an install has nothing to confirm with');
  // it opens a flag (notifies) ...
  assert.ok(S.openFlag({ version: '0.31.65', T: iso(T), chain: iso(T), check: '+8h', flags, at: T + 8 * HOUR }));
  assert.equal(S.flagIsOpen(S.readFlag()), true);
  const line = S.flagLine({ at: T + 8 * HOUR, sessionId: 's1' });
  assert.match(line, /handoff-hard-deny/);
  assert.match(line, /handoff-end-block/);
  assert.match(line, /unconfirmed/);
  // ... and starts no hold, however long it stays unanswered
  assert.ok(S.noteShown('s1', T + 8 * HOUR));
  assert.equal(S.maybeHold({ holdMinutes: 30, at: T + 20 * HOUR }), null);
  assert.equal(S.isHoldActive(), false);
  // the two regression metrics are also below the hold floor on their own (6 and 5 events, floor 8): confirmation alone would not hold them
  assert.equal(S.meetsHoldFloor({ name: 'handoff-hard-deny', n: 38, events: 6 }), false);
  assert.equal(S.meetsHoldFloor({ name: 'handoff-end-block', n: 38, events: 5 }), false);
  // it is not dismissable: its cause is a regression, and the dismiss command takes only designed or miscount
  assert.equal(S.dismissFlag({ cause: e.cause, reason: 'the handoff denies are a real regression of the release', at: T + 9 * HOUR }).ok, false);
  assert.equal(S.dismissFlag({ cause: 'real', reason: 'the handoff denies are a real regression of the release', at: T + 9 * HOUR }).ok, false);
  assert.equal(S.flagIsOpen(S.readFlag()), true, 'the refused dismissal leaves the flag open');
  assert.ok(!S.DISMISS_CAUSES.includes(e.cause));
});

test('a confirmed flag over the floor does hold, and a designed or miscount cause can then be dismissed (the replayed false holds 5 and 8)', () => {
  const e = episode(8);
  const flags = [{ name: 'partial-share', value: 51.1, level: 51.1, limit: 35, n: 47, events: 24, base: 15, confirmed: true, confirmedBy: '2-of-3', detail: '24 of 47' }];
  assert.ok(S.openFlag({ version: '0.31.74', T: iso(T), chain: iso(T), check: '+2h', flags, at: T + 2 * HOUR }));
  assert.ok(S.noteShown('s1', T + 2 * HOUR));
  assert.ok(S.maybeHold({ holdMinutes: 30, at: T + 3 * HOUR }), 'significant, confirmed and over the floor: this is what the dismiss path is for');
  // dismissing after the hold started is allowed and leaves the hold to the operator; before the timer it prevents the hold
  S.clear({ by: 'operator', at: T + 3 * HOUR });
  assert.ok(S.openFlag({ version: '0.31.74', T: iso(T + 10 * HOUR), chain: iso(T + 10 * HOUR), check: '+2h', flags, at: T + 12 * HOUR }));
  assert.ok(S.noteShown('s2', T + 12 * HOUR));
  assert.equal(S.dismissFlag({ cause: e.cause, reason: 'the share counted planned hand-offs, a designed count fixed later', at: T + 12 * HOUR + 60e3 }).ok, true);
  assert.equal(S.maybeHold({ holdMinutes: 30, at: T + 14 * HOUR }), null, 'dismissed before the timer: no hold');
  assert.equal(S.isHoldActive(), false);
});

const iso = (t) => new Date(t).toISOString();
