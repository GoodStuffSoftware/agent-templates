import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { yieldStep, initialYieldState } from '../scripts/lib/gpu-yield.mjs';

const S = 1000;
const MIN = 60 * S;
const CFG = { minGapMs: 5 * S, quietMs: 2 * MIN };
const game = { pid: 7, name: 'game.exe', memMb: 9000, usePct: 80 };

// A tiny driver with an injected clock.
function rig(cfg = CFG) {
  let state = initialYieldState();
  let now = 100 * S;
  const r = {
    get state() { return state; },
    get now() { return now; },
    step(outside, o = {}, dt = 5 * S) {
      now += dt;
      const res = yieldStep(state, { now, outside, fits: true, ramFreeMb: 30000, jobMemMb: 8000, jobEnded: false, ...o }, cfg);
      state = JSON.parse(JSON.stringify(res.state)); // the state must survive a file
      return res;
    },
  };
  return r;
}
const actions = (rs) => rs.map((r) => r.action);

test('one reading with an outside program never acts; the second does (pause)', () => {
  const r = rig();
  assert.equal(r.step(game).action, 'none');
  const second = r.step(game);
  assert.equal(second.action, 'pause');
  assert.match(second.text, /game is using the graphics card/);
  assert.match(second.text, /paused/);
  assert.match(second.text, /2 minutes/);
});

test('readings closer than minGapMs count as one', () => {
  const r = rig();
  assert.equal(r.step(game).action, 'none');
  assert.equal(r.step(game, {}, 1 * S).action, 'none');
  assert.equal(r.step(game, {}, 1 * S).action, 'none');
  assert.equal(r.step(game, {}, 4 * S).action, 'pause'); // 6 s after the first
});

test('a quiet reading between two outside readings starts the count again', () => {
  const r = rig();
  r.step(game);
  r.step(null);
  assert.equal(r.step(game).action, 'none');
  assert.equal(r.step(game).action, 'pause');
});

test('unknown neither counts nor resets', () => {
  const r = rig();
  r.step(game);
  assert.equal(r.step('unknown').action, 'none');
  assert.equal(r.step('unknown').action, 'none');
  assert.equal(r.step(game).action, 'pause'); // the first reading still counts
});

test('after 2 minutes of only unknown the count starts over', () => {
  const r = rig();
  r.step(game);
  r.step('unknown');
  r.step('unknown', {}, 2 * MIN);
  assert.equal(r.step(game).action, 'none');
  assert.equal(r.step(game).action, 'pause');
});

test('unknown for under 2 minutes keeps the count', () => {
  const r = rig();
  r.step(game);
  r.step('unknown');
  r.step('unknown', {}, 100 * S);
  assert.equal(r.step(game).action, 'pause');
});

function paused() {
  const r = rig();
  r.step(game);
  r.step(game);
  assert.equal(r.state.phase, 'paused');
  return r;
}

test('paused: resumes only after quietMs without an outside program and fits', () => {
  const r = paused();
  assert.equal(r.step(null).action, 'none'); // quiet starts
  assert.equal(r.step(null, {}, 60 * S).action, 'none');
  assert.equal(r.step(null, {}, 59 * S).action, 'none'); // 119 s
  const res = r.step(null, {}, 2 * S); // 121 s
  assert.equal(res.action, 'resume');
  assert.match(res.text, /goes on/);
});

test('paused: the outside program coming back restarts the quiet time', () => {
  const r = paused();
  r.step(null);
  r.step(null, {}, 100 * S);
  r.step(game, {}, 5 * S);
  r.step(null, {}, 5 * S);
  assert.equal(r.step(null, {}, 100 * S).action, 'none');
  assert.equal(r.step(null, {}, 25 * S).action, 'resume');
});

test('paused: quiet but the memory does not fit: stays paused, however long', () => {
  const r = paused();
  const rs = [];
  for (let i = 0; i < 20; i++) rs.push(r.step(null, { fits: false }, 60 * S));
  assert.deepEqual(new Set(actions(rs)), new Set(['none']));
  assert.match(rs[5].text, /not enough free graphics memory/);
  assert.equal(r.step(null, { fits: true }, 5 * S).action, 'resume'); // quiet long enough, now it fits
});

test('paused: unknown does not resume and does not reset the quiet time', () => {
  const r = paused();
  r.step(null);
  assert.equal(r.step('unknown', {}, 3 * MIN).action, 'none');
  assert.equal(r.step(null, {}, 5 * S).action, 'resume'); // quiet since the first null
});

test('paused: fits null does not resume', () => {
  const r = paused();
  r.step(null);
  assert.equal(r.step(null, { fits: null }, 5 * MIN).action, 'none');
});

test('paused: 30 minutes of only unknown resumes, and says why', () => {
  const r = paused();
  r.step('unknown'); // the 30 minutes count from the first unreadable reading
  assert.equal(r.step('unknown', {}, 29 * MIN).action, 'none');
  const res = r.step('unknown', {}, 2 * MIN);
  assert.equal(res.action, 'resume');
  assert.match(res.text, /can no longer be read/);
});

test('paused: 30 minutes of fits null with a quiet card also resumes', () => {
  const r = paused();
  r.step(null, { fits: null });
  assert.equal(r.step(null, { fits: null }, 29 * MIN).action, 'none');
  assert.equal(r.step(null, { fits: null }, 2 * MIN).action, 'resume');
});

test('paused: a readable reading in between restarts the 30 minutes', () => {
  const r = paused();
  r.step('unknown');
  r.step('unknown', {}, 20 * MIN);
  r.step(game, {}, 5 * S);
  r.step('unknown');
  assert.equal(r.step('unknown', {}, 20 * MIN).action, 'none');
  assert.equal(r.step('unknown', {}, 11 * MIN).action, 'resume');
});

test('after a resume the same rules start afresh', () => {
  const r = paused();
  r.step(null);
  assert.equal(r.step(null, {}, 3 * MIN).action, 'resume');
  assert.equal(r.step(game).action, 'none'); // one reading is not enough again
  assert.equal(r.step(game).action, 'pause');
});

test('pausedMs is kept, also while paused, and adds up over pauses', () => {
  const r = rig();
  r.step(game);
  r.step(game); // paused at t0
  assert.equal(r.state.pausedMs, 0);
  r.step(game, {}, 30 * S);
  assert.equal(r.state.pausedMs, 30 * S);
  r.step(null, {}, 30 * S);
  assert.equal(r.state.pausedMs, 60 * S);
  const res = r.step(null, {}, 2 * MIN);
  assert.equal(res.action, 'resume');
  assert.equal(r.state.pausedMs, 60 * S + 2 * MIN);
  r.step(null, {}, 10 * MIN); // running: no change
  assert.equal(r.state.pausedMs, 60 * S + 2 * MIN);
  r.step(game);
  r.step(game);
  r.step(game, {}, 10 * S);
  assert.equal(r.state.pausedMs, 60 * S + 2 * MIN + 10 * S);
});

test('pausedMs is final when the job ends while paused', () => {
  const r = paused();
  r.step(game, {}, 40 * S);
  r.step(game, { jobEnded: true }, 20 * S);
  assert.equal(r.state.pausedMs, 60 * S);
  assert.equal(r.step(null, {}, 60 * S).action, 'none');
  assert.equal(r.state.pausedMs, 60 * S);
});

test('text: every pause, resume and each step while paused has a plain sentence', () => {
  const r = rig();
  r.step(game);
  const p = r.step(game);
  assert.ok(p.text.length > 20);
  assert.ok(r.step(game).text);
  assert.ok(r.step(null).text);
  assert.ok(r.step('unknown').text);
  assert.ok(r.step(null, { fits: false }).text);
  assert.ok(r.step(null, {}, 3 * MIN).text);
  for (const word of ['yield', 'outside', 'mode', 'fits', 'null', 'undefined', 'pid', '[object']) {
    assert.ok(!p.text.toLowerCase().includes(word), word);
  }
});

test('text: a program name without .exe, and a program as a plain string', () => {
  const r = rig();
  r.step('shooter.exe');
  assert.match(r.step('shooter.exe').text, /^shooter is using/);
});

test('text: low memory is mentioned only while paused and only below jobMemMb + 2048', () => {
  const r = rig();
  assert.ok(!r.step(game, { ramFreeMb: 1000 }).text.includes('memory')); // not paused yet
  const p = r.step(game, { ramFreeMb: 1000 });
  assert.match(p.text, /short of memory/);
  assert.match(p.text, /cancelled on the page/);
  assert.ok(!r.step(game, { ramFreeMb: 8000 + 2048 }).text.includes('short of memory'));
  assert.match(r.step(game, { ramFreeMb: 8000 + 2047 }).text, /short of memory/);
  assert.ok(!r.step(game, { ramFreeMb: undefined }).text.includes('short of memory'));
});

test('state is a plain JSON object and a rebuilt state gives the same answers', () => {
  const a = rig();
  a.step(game);
  const copy = JSON.parse(JSON.stringify(a.state));
  const inp = { now: a.now + 5 * S, outside: game, fits: true, ramFreeMb: 30000, jobMemMb: 8000, jobEnded: false };
  assert.deepEqual(yieldStep(a.state, inp, CFG), yieldStep(copy, inp, CFG));
  assert.equal(yieldStep(undefined, inp, CFG).action, 'none');
});

test('a full day: game starts, job pauses, menu, game ends, job goes on, game starts again', () => {
  const r = rig();
  const log = [];
  const go = (label, outside, o, dt) => {
    const res = r.step(outside, o, dt);
    if (res.action !== 'none') log.push(`${label}:${res.action}`);
    return res;
  };
  // the job runs quietly for a while
  go('idle', null, {}, 5 * S);
  go('idle', null, {}, 60 * S);
  // the game starts: loading screen
  go('load', game, {}, 30 * S);
  go('load', game, {}, 5 * S); // pause
  assert.equal(r.state.phase, 'paused');
  // playing for an hour
  for (let i = 0; i < 60; i++) go('play', game, {}, 60 * S);
  // game at the menu: low use, so no outside program counts, but memory is still held (does not fit)
  for (let i = 0; i < 20; i++) go('menu', null, { fits: false }, 60 * S);
  assert.equal(r.state.phase, 'paused');
  assert.equal(r.step(null, { fits: false }, 60 * S).text.includes('not enough free graphics memory'), true);
  // the game ends: the memory comes back and the job goes on (the quiet time has long passed)
  go('ended', null, { fits: true }, 60 * S);
  assert.equal(r.state.phase, 'running');
  const pausedAfterFirst = r.state.pausedMs;
  assert.ok(pausedAfterFirst > 80 * MIN);
  // the job runs again, then the game starts again
  go('job', null, {}, 10 * MIN);
  assert.equal(r.state.pausedMs, pausedAfterFirst);
  go('again', game, {}, 5 * S);
  go('again', game, {}, 5 * S);
  assert.deepEqual(log, ['load:pause', 'ended:resume', 'again:pause']);
  assert.equal(r.state.phase, 'paused');
});

test('a job holding under 1024 MB of card memory is never paused; 1024 is enough', () => {
  const r = rig();
  for (let i = 0; i < 5; i++) assert.equal(r.step(game, { jobMemMb: 1023 }).action, 'none');
  assert.equal(r.state.phase, 'running');
  assert.equal(r.step(game, { jobMemMb: 1024 }).action, 'pause'); // the count was kept
  assert.equal(r.state.phase, 'paused');
});

test('a job whose card memory is not known is paused as before', () => {
  const r = rig();
  r.step(game, { jobMemMb: undefined });
  assert.equal(r.step(game, { jobMemMb: undefined }).action, 'pause');
});

test('an already paused job is not affected by the 1024 MB rule: it stays paused and resumes after the quiet time', () => {
  const r = paused();
  assert.equal(r.step(game, { jobMemMb: 0 }).action, 'none'); // Windows moved its memory away
  assert.equal(r.state.phase, 'paused');
  assert.equal(r.step(null, { jobMemMb: 0 }).action, 'none');
  assert.equal(r.step(null, { jobMemMb: 0 }, 2 * MIN).action, 'resume');
});

test('there is no stop mode: an old mode input is ignored and the way is pausing', () => {
  const r = rig();
  r.step(game, { mode: 'stop' });
  const res = r.step(game, { mode: 'stop' });
  assert.equal(res.action, 'pause');
  assert.ok(!('askedAt' in r.state));
  assert.ok(!['stopping'].includes(r.state.phase));
});
