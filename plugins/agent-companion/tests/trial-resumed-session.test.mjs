// A resumed session must not look fresh because the ledger window cuts its start: the freshness test uses the session's first call
// ever and its first holdout row ever, not the first of each inside the window.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { holdoutEstimates, scanTranscripts, trialView, collectTelemetry } from '../scripts/lib/feature-ledger-lib.mjs';
import { HOLDOUT_ROW_REV } from '../hooks/lib/settings-journal.mjs';

const MIN = 6e4; const HOUR = 36e5; const DAY = 864e5;
const T0 = Date.parse('2026-12-01T10:00:00Z'); // the session really started here
const AT0 = Date.parse('2026-12-03T09:00:00Z'); // the plugin first assigned it, two days into the run
const AT = Date.parse('2026-12-10T12:00:00Z'); // it was resumed here: a second row
const SINCE = Date.parse('2026-12-05T00:00:00Z'); // the ledger window starts after the true start and after the first assignment
const UNTIL = Date.parse('2026-12-13T00:00:00Z');
const iso = (t) => new Date(t).toISOString();
const call = (id, t, out = 1000) => `{"type":"assistant","timestamp":"${iso(t)}","message":{"model":"claude-opus-4-5","id":"${id}","usage":{"input_tokens":1,"output_tokens":${out},"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}\n`;
const hrow = (sid, t, extra = {}) => JSON.stringify({ v: 2, rev: HOLDOUT_ROW_REV, at: iso(t), session_id: sid, feature: 'standing_rules', arm: 'holdout', base: 'true', mode: 'false', ...extra }) + '\n';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'trial-resumed-'));
  const root = join(dir, 'projects'); mkdirSync(join(root, 'projA'), { recursive: true });
  // one call at the start, one hour later, then nothing until the resume: no call inside the window before AT
  writeFileSync(join(root, 'projA', 'sess-1.jsonl'), call('m1', T0) + call('m2', T0 + HOUR) + call('m3', AT + 30e3) + call('m4', AT + 10 * MIN));
  return { dir, root };
}

test('a session that started before the window is not fresh at a later assignment', async () => {
  const { dir, root } = setup();
  try {
    const scan = await scanTranscripts({ root, since: SINCE, until: UNTIL });
    const s = scan.sessions.get('sess-1');
    assert.ok(s.start > AT - 2 * MIN, 'the window cut the start: its first call inside the window follows the assignment');
    assert.equal(s.first, T0, 'the first call ever is kept');
    assert.equal(trialView(s, AT).reason, 'running-at-assignment'); // old code: a view counted from AT, as if fresh
    // a window that holds the true start gives the same answer
    const whole = await scanTranscripts({ root, since: T0 - DAY, until: UNTIL });
    assert.equal(trialView(whole.sessions.get('sess-1'), AT).reason, 'running-at-assignment');
    // a session that began after the assignment is still fresh
    assert.ok(trialView(whole.sessions.get('sess-1'), T0 - HOUR).view);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the assignment is the first holdout row ever, not the first inside the window', async () => {
  const { dir, root } = setup();
  try {
    const tel = join(dir, 'telemetry'); mkdirSync(tel);
    // first row two days after the real start (running at assignment); a resume row inside the window
    writeFileSync(join(tel, 'holdout.jsonl'), hrow('sess-1', AT0) + hrow('sess-1', AT) + hrow('other', AT - HOUR, { arm: 'control', mode: 'true' }) + hrow('gone', AT0));
    const t = await collectTelemetry(tel, SINCE, UNTIL);
    const mine = t.holdout.filter((r) => r.session_id === 'sess-1');
    assert.equal(mine[0]._t, AT0, 'the first row ever is kept although it is outside the window');
    assert.ok(!t.holdout.some((r) => r.session_id === 'gone'), 'a session with no row inside the window is not read');
    const scan = await scanTranscripts({ root, since: SINCE, until: UNTIL });
    const [e] = holdoutEstimates({ scan, rows: t.holdout, total: 1000 });
    assert.equal(e.treated_n, 0, 'sess-1 was running when first assigned: left out'); // old code: counted from the resume row as if fresh
    assert.equal(e.left_out.reasons['running-at-assignment'].treated, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
