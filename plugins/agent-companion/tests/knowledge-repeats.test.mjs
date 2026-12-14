import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync, rmSync, existsSync, appendFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeFixture } from './helpers.mjs';
import { main } from '../scripts/lib/knowledge-cli.mjs';
import { buildRepeats, repeatsFromFiles, recordFix, writeRepeats, renderRepeats, fixesPathFor, UnreadError, UNITS_PER_REPORT, UNITS_PER_PERCENT, WINDOW_DAYS } from '../scripts/lib/knowledge-repeats.mjs';
import { launchLedger } from '../scripts/lib/ledger-weekly.mjs';
import { weeklyRun } from '../scripts/weekly-ledger-run.mjs';
import { appendLessons, logPathFor } from '../hooks/lib/knowledge-lesson-log.mjs';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (d) => new Date(NOW - d * 864e5).toISOString();
const row = (text, session, daysAgo = 3, o = {}) => ({ at: ago(daysAgo), session, agent_type: 'writer', project: 'alpha', text, ...o });
const T1 = 'Running `git -C` with a semicolon in the same call is refused, so give git its own call.';
const WORDINGS = [
  T1,
  'A `git -C` call chained with a semicolon gets refused; give git its own call instead.',
  'The refusal hits `git -C` when chained with a semicolon: use a separate call for git.',
  'Refused: `git -C` chained with semicolon. Give git its own separate call.',
  '`git -C` plus a semicolon in one call is refused; run git in its own call.',
];
// Unrelated reports from one lead, so the words of a problem are rare in the log as they are in a real one.
const OTHER = [
  'Screenshots of the settings page need a fixed window size, or the picture test differs by a few pixels.',
  'The export job writes dates in local time; compare them in UTC.',
  'Seed the sample database before the report tests, because an empty table makes them pass for nothing.',
  'A renamed column stays in the cached schema until the next full build.',
  'Translations fall back to English silently, so look for missing entries in the log.',
  'The mail preview drops images above one megabyte; shrink them first.',
].map((t, i) => ({ text: t, session: 's0', days: 3 + i }));
const others = () => OTHER.map((o) => row(o.text, o.session, o.days));
const build = (rows, o = {}) => buildRepeats(rows, { now: NOW, ...o });
const withTmp = (fn) => () => { const d = mkdtempSync(join(tmpdir(), 'ac-repeats-')); try { fn(d); } finally { rmSync(d, { recursive: true, force: true }); } };
async function cli(...argv) {
  const out = []; const err = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('two lead sessions make an item; two workers of one lead do not', () => {
  const two = build([row(T1, 's1'), row(WORDINGS[1], 's2')]);
  assert.equal(two.items.length, 1);
  assert.equal(two.items[0].leads, 2);
  assert.equal(two.items[0].reports, 2);
  const one = build([row(T1, 's1', 3, { agent_id: 'w1' }), row(WORDINGS[1], 's1', 2, { agent_id: 'w2' })]);
  assert.equal(one.items.length, 0);
  assert.equal(one.rows_in_window, 2);
});

test('five wordings of one problem become one item with the dates, projects and a clearest report', () => {
  const rows = WORDINGS.map((t, i) => row(t, `s${i % 3}`, 10 - i, { project: i === 4 ? 'beta' : 'alpha' }));
  const r = build([...rows, ...others()]);
  assert.equal(r.items.length, 1);
  const it = r.items[0];
  assert.equal(it.reports, 5);
  assert.equal(it.leads, 3);
  assert.deepEqual(it.projects, ['alpha', 'beta']);
  assert.equal(it.first, ago(10).slice(0, 10));
  assert.equal(it.last, ago(6).slice(0, 10));
  assert.ok(WORDINGS.includes(it.text));
  assert.ok(it.examples.length === 3 && it.examples[0] === it.text);
  assert.match(it.key, /semicolon/);
});

const PROBLEMS = [...OTHER.map((o) => o.text),
  'Icons disappear when the theme file is loaded twice.',
  'Deleting a draft leaves its attachments in storage.',
  'Rounding prices before adding the tax gives a wrong total.',
  'Two open tabs overwrite each other when saving a profile.',
  'Zip archives made on the build server keep the wrong owner.',
  'Search ignores accents unless the collation is set.',
];
test('more than ten items: ten stay, ordered by leads and then reports', () => {
  const rows = [];
  for (let i = 0; i < 12; i += 1) {
    const text = PROBLEMS[i];
    const leads = i < 2 ? 4 : 2;
    for (let l = 0; l < leads; l += 1) rows.push(row(text, `s${l}`, 2 + l));
    if (i === 5) rows.push(row(text, 's0', 1));
  }
  const r = build(rows);
  assert.equal(r.items.length, 10);
  assert.equal(r.more, 2);
  assert.deepEqual(r.items.slice(0, 2).map((x) => x.leads), [4, 4]);
  assert.equal(r.items[2].reports, 3, 'the item with an extra report comes first among the equals');
  for (let i = 1; i < r.items.length; i += 1) assert.ok(r.items[i - 1].leads >= r.items[i].leads);
});

test('only the last 28 days count; migrated rows count by their date', () => {
  const r = build([row(T1, 's1', 40), row(WORDINGS[1], 's2', 35), row(WORDINGS[2], 's3', 2)]);
  assert.equal(r.items.length, 0);
  assert.equal(r.rows_in_window, 1);
  const wide = build([row(T1, 's1', 40), row(WORDINGS[1], 's2', 35)], { days: 60 });
  assert.equal(wide.items.length, 1);
  const migrated = build([{ at: ago(5), session: '', text: T1, record: { id: 'x' } }, { at: ago(4), session: '', text: WORDINGS[1], record: { id: 'y' } }]);
  assert.equal(migrated.items.length, 0, 'rows without a lead session are one lead together');
  assert.equal(build([row(T1, 's1'), row(WORDINGS[1], '')]).items.length, 0, 'a row without a session may come from the known lead');
});

test('a guard item is marked operator only and gets the operator-only fix', () => {
  const t1 = 'The push guard refuses `git push` from the worktree, so read the guard message first.';
  const t2 = 'Guard refusal on `git push` from a worktree: the guard message says what to do first.';
  const r = build([row(t1, 's1'), row(t2, 's2')]);
  assert.equal(r.items[0].operator_only, true);
  assert.equal(r.items[0].fix, 'only the operator decides: change the guard, or the brief line that leads into it');
  assert.match(renderRepeats(r), /\[operator only\]/);
  // one report that names a way past a guard is enough, however the others put it
  const b = build([row('Deleting a merged branch on the server is refused; add `# guard-ack` to the delete call.', 's1'), row('Deleting a merged branch on the server is refused at first; send the delete call again.', 's2'), row('A merged branch on the server: deleting it is refused, the delete call needs a second try.', 's3')]);
  assert.equal(b.items.length, 1);
  assert.equal(b.items[0].operator_only, true);
  // the verb "check" is no guard
  const c = build([row('Check the line endings of a file before a scripted replace, or it fails without a word.', 's1'), row('A scripted replace fails without a word on other line endings, so check the file before.', 's2')]);
  assert.equal(c.items[0].operator_only, false);
});

test('two problems that share a few words stay two items', () => {
  const a = ['A heredoc halves the backslashes of a regular expression, so save the script first.', 'Backslashes in a regular expression are halved by a heredoc; save the script first.'];
  const z = ['A heredoc is refused in a separate worktree, so run the saved script instead.', 'In a separate worktree every heredoc is refused: run the saved script instead.'];
  const r = build([row(a[0], 's1'), row(a[1], 's2'), row(z[0], 's1'), row(z[1], 's2'), ...others()]);
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.items.map((x) => x.reports), [2, 2]);
});

test('the suggested fix follows the simple rules', () => {
  const sh = build([row(T1, 's1'), row(WORDINGS[1], 's2')]).items[0];
  assert.equal(sh.fix, 'a hook that corrects the command, or a sentence in the worker brief');
  const a = 'Reading `docs/NOTES.md` in full costs a lot of context, so read the top part and search for names.';
  const b = 'The file `docs/NOTES.md` is large: reading it whole costs context, so search it by name and read parts.';
  const one = build([row(a, 's1'), row(b, 's2')]).items[0];
  assert.equal(one.fix, 'a line or script in that project (alpha)');
  const two = build([row(a, 's1', 3, { project: 'alpha', agent_type: 'writer' }), row(b, 's2', 2, { project: 'beta', agent_type: 'writer' })]).items[0];
  assert.equal(two.fix, 'a sentence in the brief of the writer role');
  const three = build([row(a, 's1', 3, { project: 'alpha', agent_type: 'writer' }), row(b, 's2', 2, { project: 'beta', agent_type: 'reviewer' })]).items[0];
  assert.equal(three.fix, 'a sentence in the worker brief');
});

test('the cost is reports per week times the measured constants, and says rough estimate', () => {
  assert.equal(UNITS_PER_REPORT, 0.13);
  assert.equal(UNITS_PER_PERCENT, 28.6);
  const rows = [];
  for (let i = 0; i < 4; i += 1) rows.push(row(WORDINGS[i], `s${i % 2}`, 1 + i));
  rows.push(...others(), row('An old report that only makes the log two weeks long.', 's0', 14));
  const it = build(rows).items[0];
  assert.equal(it.cost.reports_per_week, 2);
  assert.equal(it.cost.units_per_week, 0.26);
  assert.equal(it.cost.percent_of_weekly_limit, Math.round((2 * 0.13 / 28.6) * 1e4) / 1e4);
  assert.match(it.cost.estimate, /^rough estimate/);
  const young = build([row(T1, 's1', 2), row(WORDINGS[1], 's2', 1)]).items[0];
  assert.equal(young.cost.reports_per_week, 2, 'a log younger than a week counts as one week');
  const old = build([row(T1, 's1', 3), row(WORDINGS[1], 's2', 2), row('An old report outside the window.', 's0', 50)]).items[0];
  assert.equal(old.cost.reports_per_week, 0.5, 'a log older than the window counts as the whole window, also after quiet weeks');
  assert.match(renderRepeats(build(rows)), /rough estimate/);
  assert.equal(WINDOW_DAYS, 28);
});

test('a fixed item leaves the list and comes back marked when two leads report it again', () => {
  const rows = [row(T1, 's1', 10), row(WORDINGS[1], 's2', 9)];
  const fixAt = ago(5);
  const fixes = [{ at: fixAt, key: 'git-c-any', how: 'a hook corrects the call', anchor: 'git -C', text: T1 }];
  const gone = build(rows, { fixes });
  assert.equal(gone.items.length, 0);
  assert.equal(gone.hidden_by_fix, 1);
  assert.equal(gone.fixes_recorded, 1);
  const oneBack = build([...rows, row(WORDINGS[2], 's3', 2)], { fixes });
  assert.equal(oneBack.items.length, 0, 'one lead after the fix is not enough');
  const back = build([...rows, row(WORDINGS[2], 's3', 3), row(WORDINGS[3], 's4', 2)], { fixes });
  assert.equal(back.items.length, 1);
  assert.equal(back.items[0].came_back_after, fixAt.slice(0, 10));
  assert.equal(back.items[0].leads, 2);
  assert.equal(back.items[0].reports, 2, 'only the reports after the fix count');
  assert.match(renderRepeats(back), /came back after the fix of 2026-12-08/);
  assert.match(renderRepeats(back), /1 permanent fix recorded$/);
});

test('files: a broken log line is skipped; --fixed records a fix beside the log; the last line counts fixes', withFx());
function withFx() {
  return withTmp((d) => {
    const store = join(d, 'knowledge.json');
    const log = logPathFor(store);
    appendLessons([row(T1, 's1'), row(WORDINGS[1], 's2')], log);
    appendFileSync(log, '{"at":"torn\n');
    appendLessons([row(WORDINGS[3], 's3')], log);
    const res = repeatsFromFiles({ logFile: log, now: NOW });
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].leads, 3);
    appendFileSync(fixesPathFor(log), '{"at":"torn');
    assert.equal(recordFix({ key: 'nope', how: 'x', logFile: log, now: NOW }).ok, false);
    assert.equal(recordFix({ key: res.items[0].key, how: ' ', logFile: log, now: NOW }).ok, false);
    const r = recordFix({ key: res.items[0].key, how: 'a hook corrects the call', logFile: log, now: NOW });
    assert.equal(r.ok, true);
    const line = JSON.parse(readFileSync(fixesPathFor(log), 'utf8').trim().split('\n').at(-1)); // not glued to the torn line before it
    assert.equal(line.how, 'a hook corrects the call');
    const after = repeatsFromFiles({ logFile: log, now: NOW + 1000 });
    assert.equal(after.items.length, 0);
    assert.equal(after.fixes_recorded, 1);
    assert.match(renderRepeats(after).split('\n').at(-1), /^1 permanent fix recorded$/);
  });
}

test('knowledge.mjs repeats prints the list and --fixed records a fix', async () => {
  const fx = makeFixture();
  try {
    const log = logPathFor();
    const now = Date.now();
    const at = (d) => new Date(now - d * 864e5).toISOString();
    appendLessons([{ at: at(3), session: 's1', agent_type: 'writer', project: 'alpha', text: T1 }, { at: at(2), session: 's2', agent_type: 'writer', project: 'alpha', text: WORDINGS[1] }], log);
    const r = await cli('repeats');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /2 leads, 2 reports/);
    assert.match(r.out, /0 permanent fixes recorded$/);
    const j = JSON.parse((await cli('repeats', '--json')).out);
    assert.equal(j.items.length, 1);
    const key = j.items[0].key;
    assert.equal((await cli('repeats', '--fixed', key)).code, 1);
    assert.equal((await cli('repeats', '--fixed', key, '--how', 'a hook corrects the call')).code, 0);
    assert.match((await cli('repeats')).out, /1 permanent fix recorded$/);
    assert.equal((await cli('repeats', '--days', 'x')).code, 1);
  } finally { fx.cleanup(); }
});

test('the full 3,000 rows stay quick, also when two problems share most of their words', () => {
  const rows = [];
  for (let i = 0; i < 3000; i += 1) {
    const theme = i % 2 ? 'the export job writes dates in local time so compare them in UTC' : 'the export job writes prices in local currency so compare them in EUR';
    rows.push(row(`${theme}, seen in step${i % 40}`, `s${i % 9}`, (i % 27) + 0.5));
  }
  const t = Date.now();
  const r = build(rows);
  assert.ok(Date.now() - t < 20000, `took ${Date.now() - t} ms`); // about 1 s on a desktop machine; comparing report by report took minutes
  assert.ok(r.items.length >= 1 && r.items[0].leads === 9);
});

test('the weekly run writes repeats-<date>.json and a failure there never stops the ledger', withTmp((d) => {
  const log = join(d, 'cfg', 'knowledge-lessons.jsonl');
  appendLessons([row(T1, 's1'), row(WORDINGS[1], 's2')], log);
  const w = writeRepeats({ dir: join(d, 'ledger'), logFile: log, now: NOW });
  assert.equal(w.items, 1);
  const doc = JSON.parse(readFileSync(join(d, 'ledger', 'repeats-2026-12-13.json'), 'utf8'));
  assert.equal(doc.items.length, 1);
  assert.match(doc.note, /rough estimate/);
  // the background run: the list first, then the ledger with the same arguments and its exit code ...
  const calls = [];
  const ledgerFn = (args) => { calls.push(args); return 3; };
  assert.equal(weeklyRun(['--html'], { dir: join(d, 'ledger2'), now: NOW, repeatsFn: (o) => writeRepeats({ ...o, logFile: log }), ledgerFn }), 3);
  assert.ok(readdirSync(join(d, 'ledger2')).includes('repeats-2026-12-13.json'));
  // ... and an error in the list does not stop the ledger
  assert.equal(weeklyRun(['--html'], { dir: join(d, 'ledger3'), now: NOW, repeatsFn: () => { throw new Error('boom'); }, ledgerFn }), 3);
  assert.deepEqual(calls, [['--html'], ['--html']]);
  // the session-start scout only starts that run: it builds nothing itself
  const spawned = []; const spawnFn = (...x) => { spawned.push(x); return { unref() {} }; };
  const saved = { a: process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH, b: process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH };
  delete process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH; delete process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH;
  try {
    const ldir = join(d, 'ledger4');
    assert.equal(launchLedger({ nowT: NOW, spawnFn, dir: ldir, enabled: true }).launched, true);
    assert.deepEqual(readdirSync(ldir), ['weekly-attempt.json']);
    assert.equal(spawned.length, 1);
    const script = spawned[0][1].find((x) => /weekly-ledger-run\.mjs$/.test(x));
    assert.ok(script && existsSync(script), 'the started script exists');
    assert.equal(spawned[0][2].windowsHide, true);
  } finally {
    if (saved.a !== undefined) process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH = saved.a;
    if (saved.b !== undefined) process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH = saved.b;
  }
  assert.equal(existsSync(join(d, 'ledger3', 'repeats-2026-12-13.json')), false);
}));

// ---- a file that exists but cannot be read is named and stops the run; nothing is written ----------------------------
// A folder where a file is expected gives EISDIR on every platform (chmod does nothing on Windows).
const seedPair = (log) => appendLessons([row(T1, 's1'), row(WORDINGS[1], 's2')], log);

test('the log or the fixes file cannot be read: the list names it, exits 1 and writes nothing; a missing one is no data', async () => {
  const fx = makeFixture();
  try {
    const log = logPathFor();
    const now = Date.now();
    const at = (d) => new Date(now - d * 864e5).toISOString();
    appendLessons([{ at: at(3), session: 's1', agent_type: 'writer', project: 'alpha', text: T1 }, { at: at(2), session: 's2', agent_type: 'writer', project: 'alpha', text: WORDINGS[1] }], log);
    // a missing fixes file: as before
    assert.equal((await cli('repeats')).code, 0);
    // the fixes file is a folder
    mkdirSync(fixesPathFor(log));
    const r = await cli('repeats');
    assert.equal(r.code, 1);
    assert.match(r.err, /1 file not read: knowledge-fixes\.jsonl \(E[A-Z]+\)/);
    assert.equal(r.out, '');
    const f = await cli('repeats', '--fixed', 'anything', '--how', 'a hook');
    assert.equal(f.code, 1);
    assert.match(f.err, /knowledge-fixes\.jsonl/);
    assert.match(f.err, /no fix was recorded/);
    assert.deepEqual(readdirSync(fixesPathFor(log)), []);
    rmSync(fixesPathFor(log), { recursive: true });
    // the log is a folder
    rmSync(log);
    mkdirSync(log);
    const l = await cli('repeats');
    assert.equal(l.code, 1);
    assert.match(l.err, /knowledge-lessons\.jsonl \(E[A-Z]+\)/);
  } finally { fx.cleanup?.(); }
});

test('writeRepeats reads everything first: an unreadable file leaves the folder as it was (the weekly run goes on)', withTmp((d) => {
  const log = join(d, 'knowledge-lessons.jsonl');
  seedPair(log);
  mkdirSync(fixesPathFor(log));
  const out = join(d, 'ledger');
  assert.throws(() => writeRepeats({ dir: out, logFile: log, now: NOW }), (e) => e instanceof UnreadError && /knowledge-fixes\.jsonl \(E[A-Z]+\)/.test(e.message));
  assert.equal(existsSync(out), false);
  const stderr = []; const orig = process.stderr.write;
  process.stderr.write = (s) => { stderr.push(String(s)); return true; };
  let code;
  try { code = weeklyRun(['--html'], { dir: out, now: NOW, repeatsFn: (o) => writeRepeats({ ...o, logFile: log }), ledgerFn: () => 0 }); } finally { process.stderr.write = orig; }
  assert.equal(code, 0);
  assert.match(stderr.join(''), /repeat list: 1 file not read: knowledge-fixes\.jsonl/);
  assert.deepEqual(readdirSync(out), ['repeats-failed.json'], 'no list, only the note the scout shows');
}));

test('a normal run still writes the same list file and a fix line (missing fixes file is no fixes)', withTmp((d) => {
  const log = join(d, 'knowledge-lessons.jsonl');
  seedPair(log);
  const r = writeRepeats({ dir: join(d, 'ledger'), logFile: log, now: NOW });
  assert.equal(r.items, 1);
  assert.equal(JSON.parse(readFileSync(r.file, 'utf8')).items.length, 1);
}));
