// The queue page's two steadiness decisions (page/app.js, the `Steady` block at the top): when the "machine is full" line
// shows, and when a new reading waits instead of being drawn. The file is loaded without a browser: with no `document`
// it only exports the pure parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'lib', 'queue-app', 'page', 'app.js');
const sandbox = { module: { exports: {} } };
runInNewContext(readFileSync(file, 'utf8'), sandbox, { filename: 'app.js' });
const { stepFull, readingWaits, FULL_SHOW_AFTER, FULL_HIDE_AFTER, HOLD_MAX_MS } = sandbox.module.exports;

function run(readings, from) {
  let s = from || { shown: false, run: 0 };
  return readings.map((r) => { s = stepFull(s, r); return s.shown; });
}

test('the page loads without a browser and only exports the pure parts', () => {
  assert.equal(typeof stepFull, 'function');
  assert.equal(typeof readingWaits, 'function');
  assert.ok(FULL_SHOW_AFTER >= 2 && FULL_HIDE_AFTER >= 2, 'a line that shows or goes on one reading would flicker');
  assert.equal(HOLD_MAX_MS, 10000);
});

test('the full line shows only after a few readings in a row that say full', () => {
  assert.deepEqual(run([true, true, true, true]), [false, false, true, true]);
});

test('one reading that says full, or two apart, never shows the line', () => {
  assert.deepEqual(run([true, false, true, false, true, true, false]), [false, false, false, false, false, false, false]);
});

test('the full line goes only after a few readings in a row that say not full', () => {
  const on = { shown: true, run: 0 };
  assert.deepEqual(run([false, false, false, false], on), [true, true, false, false]);
});

test('a reading that says full again restarts the count to hide', () => {
  const on = { shown: true, run: 0 };
  assert.deepEqual(run([false, false, true, false, false, false], on), [true, true, true, true, true, false]);
});

test('a missing state counts as not shown', () => {
  const a = stepFull(undefined, false); // fields, not deepEqual: the object comes from another realm
  assert.equal(a.shown, false);
  assert.equal(a.run, 0);
  assert.equal(stepFull(null, true).shown, false);
});

const idle = { drag: false, pressed: false, hover: false, focus: false, since: null, now: 100000 };

test('a reading is drawn at once when nothing holds the list', () => {
  assert.equal(readingWaits(idle), false);
});

test('a drag or a press always holds the reading', () => {
  assert.equal(readingWaits({ ...idle, drag: true, since: 0 }), true);
  assert.equal(readingWaits({ ...idle, pressed: true, since: 0 }), true);
});

test('the mouse over the buttons, or focus on one, holds a reading', () => {
  assert.equal(readingWaits({ ...idle, hover: true }), true);
  assert.equal(readingWaits({ ...idle, focus: true }), true);
  assert.equal(readingWaits({ ...idle, hover: true, since: 95000 }), true);
});

test('a hover or focus hold ends 10 s after the first reading that had to wait', () => {
  assert.equal(readingWaits({ ...idle, focus: true, since: 90001 }), true);
  assert.equal(readingWaits({ ...idle, focus: true, since: 90000 }), false);
  assert.equal(readingWaits({ ...idle, hover: true, focus: true, since: 50000 }), false);
});

test('the longest wait can be given', () => {
  assert.equal(readingWaits({ ...idle, hover: true, since: 98000 }, 1000), false);
  assert.equal(readingWaits({ ...idle, hover: true, since: 99500 }, 1000), true);
});
