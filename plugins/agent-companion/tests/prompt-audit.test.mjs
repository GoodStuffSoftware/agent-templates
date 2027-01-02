// prompt_audit_due: which prompt-text sets are due for an audit, the record, and the one command that writes it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixture, runScript } from './helpers.mjs';
import { stateFile, configFilePath, stateRoot } from '../hooks/lib/context.mjs';
import {
  DEFAULT_SETS, SETS_FILE, RECORD_FILE, RUNS_KEPT, modelFamily, currentFamilies, promptAuditFindings, loadSets, expandPaths, readRecord, recordAudit,
} from '../scripts/lib/prompt-audit.mjs';

const DAY = 86400000;
const T0 = new Date('2026-12-01T00:00:00Z');
const at = (days) => new Date(T0.getTime() + days * DAY);
const SET = { id: 'x', label: 'the x texts', paths: ['/p/x.md'], due: { afterRelease: true, afterDays: 30, newModelFamily: true } };
const here = () => ['/p/x.md'];
const rec = (over = {}) => ({ version: 1, sets: { x: { at: T0.toISOString(), pluginVersion: '0.36.17', families: ['5.5'], ...over } } });
const find = (over = {}, ctx = {}) => promptAuditFindings({ sets: [SET], record: rec(over), now: at(1), version: '0.36.17', families: ['5.5'], expand: here, ...ctx });

test('modelFamily: the version after the name, never a date', () => {
  assert.equal(modelFamily('claude-sonnet-5-5'), '5.5');
  assert.equal(modelFamily('claude-opus-6'), '6');
  assert.equal(modelFamily('claude-sonnet-4-20250514'), '4');
  assert.equal(modelFamily('claude-3-5-sonnet-20241022'), '3.5');
  assert.equal(modelFamily(null), null);
  assert.equal(modelFamily('gpt-5'), null);
});

test('currentFamilies: the families of the available models, sorted; an unavailable model does not count', () => {
  const cfg = { tiers: {
    a: { resolvesTo: { modelId: 'claude-sonnet-5-5' } },
    b: { resolvesTo: { modelId: 'claude-opus-6' } },
    c: { available: false, resolvesTo: { modelId: 'claude-haiku-7' } },
    d: { resolvesTo: { modelId: null } },
  } };
  assert.deepEqual(currentFamilies(cfg), ['5.5', '6']);
});

test('quiet when nothing is due: same plugin version, under 30 days, same model families', () => {
  assert.deepEqual(find(), []);
});

test('a set with no record is "never audited"', () => {
  const out = promptAuditFindings({ sets: [SET], record: { sets: {} }, now: T0, version: '0.36.17', families: [], expand: here });
  assert.equal(out.length, 1);
  assert.equal(out[0].never, true);
  assert.deepEqual(out[0].reasons, ['never audited']);
});

test('a newer plugin version since the audit makes a set with afterRelease due, and only that trigger', () => {
  const out = find({}, { version: '0.36.18' });
  assert.equal(out.length, 1);
  assert.match(out[0].reasons.join(), /0\.36\.17 to 0\.36\.18/);
  assert.equal(find({}, { version: '0.36.18', sets: [{ ...SET, due: { afterDays: 30 } }] }).length, 0, 'a set without afterRelease ignores a release');
  assert.equal(find({ pluginVersion: '0.36.19' }, { version: '0.36.18' }).length, 0, 'an older copy is not a release');
});

test('afterDays: 29 days is quiet, 30 days is due', () => {
  assert.equal(find({}, { now: at(29) }).length, 0);
  const out = find({}, { now: at(30) });
  assert.equal(out.length, 1);
  assert.match(out[0].reasons.join(), /30 days since the last audit \(every 30\)/);
});

test('newModelFamily: a family the audit did not see makes the set due; the same families do not', () => {
  const out = find({}, { families: ['5.5', '6'] });
  assert.equal(out.length, 1);
  assert.match(out[0].reasons.join(), /new model family is in the lineup \(6\)/);
  assert.equal(find({}, { families: ['5.5'] }).length, 0);
  assert.equal(find({ families: ['5.5', '6'] }, { families: ['6'] }).length, 0, 'a family that went away is not new');
  assert.equal(find({}, { families: ['5.5', '6'], sets: [{ ...SET, due: { afterRelease: true } }] }).length, 0, 'a set without the trigger ignores it');
});

test('a set none of whose files exist on this machine is skipped, even never audited', () => {
  assert.deepEqual(promptAuditFindings({ sets: [SET], record: { sets: {} }, now: T0, version: '1.0.0', families: [], expand: () => [] }), []);
});

test('shipped sets: the orchestration texts after a release or 30 days, CLAUDE.md files and plugin skills on a new model family', () => {
  const [orch, md] = DEFAULT_SETS;
  assert.deepEqual(orch.due, { afterRelease: true, afterDays: 30 });
  assert.match(orch.paths.join(), /team-orchestration/);
  assert.match(orch.paths.join(), /\{rules\}/);
  assert.deepEqual(md.due, { newModelFamily: true });
  assert.match(md.paths.join(), /CLAUDE[.]md/);
  assert.ok(md.paths.some((p) => p.includes('skills') && p.endsWith('SKILL.md')), 'plugin skills');
});

test('expandPaths: a file, a missing file, and a * segment over folders (a drive-letter path included)', () => {
  const { dir, cleanup } = makeFixture();
  try {
    mkdirSync(join(dir, 'skills', 'a'), { recursive: true });
    mkdirSync(join(dir, 'skills', 'b'), { recursive: true });
    writeFileSync(join(dir, 'skills', 'a', 'SKILL.md'), 'a');
    writeFileSync(join(dir, 'skills', 'b', 'SKILL.md'), 'b');
    writeFileSync(join(dir, 'CLAUDE.md'), 'x');
    assert.equal(expandPaths(join(dir, 'CLAUDE.md')).length, 1);
    assert.equal(expandPaths(join(dir, 'nope.md')).length, 0);
    assert.equal(expandPaths(`${dir}/skills/*/SKILL.md`).length, 2);
    assert.equal(expandPaths('{claude}/../CLAUDE.md', { claude: join(dir, 'skills') }).length, 1, 'token replaced');
  } finally { cleanup(); }
});

test('loadSets: an operator file adds a set, replaces a shipped one by id, and can switch one off', () => {
  const { cleanup } = makeFixture();
  try {
    assert.deepEqual(loadSets().map((s) => s.id), DEFAULT_SETS.map((s) => s.id));
    const file = configFilePath(SETS_FILE, stateRoot());
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ sets: [
      { id: 'mine', label: 'mine', paths: ['/m.md'], due: { afterDays: 7 } },
      { id: 'claude-md-skills', due: { afterDays: 90 } },
      { id: 'orchestration-rules', enabled: false },
    ] }));
    const sets = loadSets();
    assert.deepEqual(sets.map((s) => s.id).sort(), ['claude-md-skills', 'mine']);
    assert.deepEqual(sets.find((s) => s.id === 'claude-md-skills').due, { afterDays: 90 });
    assert.ok(sets.find((s) => s.id === 'claude-md-skills').paths.length, 'the shipped paths stay');
    writeFileSync(file, '{ not json');
    assert.equal(loadSets().length, DEFAULT_SETS.length, 'an unreadable file means the defaults');
  } finally { cleanup(); }
});

test('recordAudit writes the time, plugin version and families to the state directory', () => {
  const { cleanup } = makeFixture();
  try {
    assert.deepEqual(readRecord().sets, {});
    recordAudit(['x'], { now: T0, version: '9.9.9', families: ['7'] });
    assert.ok(existsSync(stateFile(RECORD_FILE)));
    assert.deepEqual(readRecord().sets.x, { at: T0.toISOString(), pluginVersion: '9.9.9', families: ['7'] });
    recordAudit(['y'], { now: at(1), version: '9.9.9', families: ['7'] });
    assert.deepEqual(Object.keys(readRecord().sets).sort(), ['x', 'y'], 'one set does not erase another');
  } finally { cleanup(); }
});

test('recordAudit keeps one row of counts per run: null when not given or not a whole number, old records read, newest kept', () => {
  const { cleanup } = makeFixture();
  try {
    const file = stateFile(RECORD_FILE);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, sets: { old: { at: T0.toISOString(), pluginVersion: '1', families: [] } } }));
    recordAudit(['x', 'y'], { now: T0, version: '9.9.9', families: [], found: 5, fixed: 0 });
    recordAudit(['x'], { now: at(1), version: '9.9.9', families: [] });
    recordAudit(['x'], { now: at(2), version: '9.9.9', families: [], found: -1, fixed: 1.5 });
    const rec = readRecord();
    assert.ok(rec.sets.old, 'the old record is kept');
    assert.deepEqual(rec.runs, [
      { at: T0.toISOString(), sets: ['x', 'y'], found: 5, fixed: 0 },
      { at: at(1).toISOString(), sets: ['x'], found: null, fixed: null },
      { at: at(2).toISOString(), sets: ['x'], found: null, fixed: null },
    ]);
    writeFileSync(file, JSON.stringify({ version: 1, sets: {}, runs: 'damaged' }));
    recordAudit(['x'], { now: T0, version: '9.9.9', families: [] });
    assert.equal(readRecord().runs.length, 1);
    writeFileSync(file, JSON.stringify({ version: 1, sets: {}, runs: Array.from({ length: RUNS_KEPT }, (_, i) => ({ n: i })) }));
    recordAudit(['x'], { now: T0, version: '9.9.9', families: [], found: 1, fixed: 1 });
    const kept = readRecord().runs;
    assert.equal(kept.length, RUNS_KEPT);
    assert.equal(kept[0].n, 1, 'the oldest run is dropped');
    assert.equal(kept.at(-1).found, 1);
  } finally { cleanup(); }
});

test('scout-ack prompt-audited records --found and --fixed, says so, and refuses a non-number', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const set = DEFAULT_SETS[0].id;
    const ok = runScript('scripts/scout-ack.mjs', ['prompt-audited', set, '--found', '3', '--fixed', '2'], { cwd: dir });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /\(found 3, fixed 2\)/);
    const one = runScript('scripts/scout-ack.mjs', ['prompt-audited', '--found', '0', set], { cwd: dir });
    assert.equal(one.status, 0, one.stderr);
    assert.match(one.stdout, /\(found 0, fixed not given\)/);
    assert.deepEqual(readRecord().runs.map((r) => [r.sets, r.found, r.fixed]), [[[set], 3, 2], [[set], 0, null]]);
    for (const bad of [['--found', 'many'], ['--fixed'], ['--fixed', '-1']]) {
      assert.equal(runScript('scripts/scout-ack.mjs', ['prompt-audited', set, ...bad], { cwd: dir }).status, 2, bad.join(' '));
    }
    assert.equal(readRecord().runs.length, 2, 'a refused run records nothing');
  } finally { cleanup(); }
});

test('the scout: never audited once a week at most, then quiet after the audit is recorded, due again after 30 days', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const textFile = join(dir, 'texts', 'rules.md');
    mkdirSync(dirname(textFile), { recursive: true });
    writeFileSync(textFile, 'a rule');
    const file = configFilePath(SETS_FILE, stateRoot());
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ sets: [
      { id: 'orchestration-rules', enabled: false },
      { id: 'claude-md-skills', enabled: false },
      { id: 'mine', label: 'my test texts', paths: [textFile], due: { afterDays: 30 } },
      { id: 'absent', label: 'texts nobody wrote', paths: [join(dir, 'texts', 'missing.md')], due: { afterDays: 30 } },
    ] }));
    const run = (now) => {
      const res = runScript('scripts/detect.mjs', [], { cwd: dir, env: { AGENT_COMPANION_FAKE_NOW: now }, timeout: 90000 });
      assert.equal(res.status, 0, res.stderr);
      return (res.json.signals || []).filter((s) => s.kind === 'prompt_audit_due');
    };
    const first = run('2026-12-01T00:00:00Z');
    assert.equal(first.length, 1, 'never audited is reported');
    assert.equal(first[0].dispatch, 'manual-check');
    assert.match(first[0].detail, /my test texts: never audited/);
    assert.match(first[0].detail, /\/doctor prompt-audit <path>/);
    assert.match(first[0].detail, /set mine with `\/doctor prompt-audit <path>` \(Claude Code's own command, not part of this plugin; needs Claude Code 2\.1\.283 or later\), then record it with `scout-ack\.mjs prompt-audited mine --found <n> --fixed <n>`/);
    assert.match(first[0].detail, /the 1 file of set/);
    assert.doesNotMatch(first[0].detail, /nobody wrote/, 'a set with no files here is skipped');
    assert.equal(run('2026-12-03T00:00:00Z').length, 0, 'not again within a week');
    assert.equal(run('2026-12-09T00:00:00Z').length, 1, 'a week later, once more');

    const ack = runScript('scripts/scout-ack.mjs', ['prompt-audited', 'mine'], { cwd: dir, env: { AGENT_COMPANION_FAKE_NOW: '2026-12-09T00:00:00Z' } });
    assert.equal(ack.status, 0, ack.stderr);
    assert.match(ack.stdout, /recorded a prompt audit now for mine/);
    const recorded = JSON.parse(readFileSync(stateFile(RECORD_FILE), 'utf8'));
    assert.ok(recorded.sets.mine.at, 'the record holds the time');
    assert.equal(run('2026-12-10T00:00:00Z').length, 0, 'quiet after the audit');
    const later = new Date(Date.parse(recorded.sets.mine.at) + 31 * DAY).toISOString();
    const due = run(later);
    assert.equal(due.length, 1);
    assert.match(due[0].detail, /31 days since the last audit \(every 30\)/);
    assert.doesNotMatch(due[0].detail, /never audited/);

    const bad = runScript('scripts/scout-ack.mjs', ['prompt-audited', 'nope'], { cwd: dir });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /unknown prompt text set: nope/);
    assert.equal(runScript('scripts/scout-ack.mjs', ['prompt-audited'], { cwd: dir }).status, 2);
  } finally { cleanup(); }
});

test('the signal kind is documented where the scout is', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  for (const f of [['routines', 'calibration-scout-daily.md'], ['skills', 'calibration-scout', 'SKILL.md'], ['README.md']]) {
    assert.match(readFileSync(join(root, ...f), 'utf8'), /prompt_audit_due/, f.join('/'));
  }
  assert.match(readFileSync(join(root, 'scripts', 'lib', 'intake-decide.mjs'), 'utf8'), /prompt_audit_due/);
});

test('a set whose only existing files ship with the plugin is not due (a machine with no files of its own)', () => {
  const sets = [{ id: 'p', label: 'p', paths: ['/own/CLAUDE.md', '{plugin}/skills/a/SKILL.md'], due: { afterDays: 30 } }];
  const expand = (p) => (p.startsWith('{plugin}') ? ['/plugin/skills/a/SKILL.md'] : []);
  assert.deepEqual(promptAuditFindings({ sets, record: { sets: {} }, now: T0, version: '1.0.0', families: [], expand }), []);
  const withOwn = (p) => (p.startsWith('{plugin}') ? ['/plugin/skills/a/SKILL.md'] : ['/own/CLAUDE.md']);
  const f = promptAuditFindings({ sets, record: { sets: {} }, now: T0, version: '1.0.0', families: [], expand: withOwn });
  assert.equal(f.length, 1, 'the user has a file: due');
  assert.equal(f[0].paths.length, 2);
});

test('the shipped sets are quiet on a machine with an empty Claude folder', () => {
  const { cleanup } = makeFixture();
  try {
    assert.deepEqual(promptAuditFindings({ sets: DEFAULT_SETS, record: { sets: {} }, now: T0, version: '1.0.0', families: [] }), []);
  } finally { cleanup(); }
});

test('a record holding "sets": [] is damaged: recordAudit still writes the audit', () => {
  const { cleanup } = makeFixture();
  try {
    const file = stateFile(RECORD_FILE);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, sets: [] }));
    recordAudit(['x'], { now: T0, version: '9.9.9', families: [] });
    assert.equal(readRecord().sets.x.at, T0.toISOString());
  } finally { cleanup(); }
});
