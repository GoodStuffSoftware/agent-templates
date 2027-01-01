// The scout's routine_model_drift signal (scripts/detect.mjs + scripts/lib/routine-model-drift.mjs).
// Synthetic fixtures only: a temp sessions store, temp scheduled tasks, temp run folders.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runScript, PLUGIN_ROOT } from './helpers.mjs';

const write = (file, text) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text); };
const kind = (res) => (res.json?.signals || []).filter((s) => s.kind === 'routine_model_drift');

function run(dir, sessions, env = {}) {
  const res = runScript('scripts/detect.mjs', [], { cwd: dir, env: { AGENT_COMPANION_SESSIONS_DIR: sessions, ...env }, timeout: 90000 });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.json, 'detect prints JSON');
  return res;
}
// Pins are backdated 2 h so the default run (1 h old) was created after them; a run that predates
// a pin is not judged against it (see release-0-31-17-rest.test.mjs, F4).
const backdate = (file) => { const t = new Date(Date.now() - 2 * 3600 * 1000); utimesSync(file, t, t); };
const task = (dir, name, model) => {
  const f = join(dir, '.claude', 'scheduled-tasks', name, 'SKILL.md');
  write(f, `---\nname: ${name}\ndescription: d\n${model ? `model: ${model}\n` : ''}---\nBody\n`);
  backdate(f);
};
const pinFolder = (dir, name, map) => {
  const f = join(dir, name);
  const s = join(f, '.claude', 'settings.local.json');
  write(s, JSON.stringify({ modelSettings: Object.fromEntries(Object.entries(map).map(([m, l]) => [m, { effortLevel: l }])) }));
  backdate(s);
  return f;
};
let n = 0;
const record = (sessions, over) => {
  const id = `local_${String(++n).padStart(8, '0')}-0000`;
  write(join(sessions, 'acct', 'org', `${id}.json`), JSON.stringify({ sessionId: id, createdAt: Date.now() - 3600 * 1000, ...over }));
};

test('drift: a run on the wrong model and effort is flagged with recorded and expected values', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const sessions = join(dir, 'sessions');
    const cwd = pinFolder(dir, 'low-folder', { 'claude-opus-5-5': 'low' });
    task(dir, 'scout', 'opus');
    record(sessions, { scheduledTaskId: 'scout', cwd, model: 'claude-fable-5-1', effort: 'high' });
    const hit = kind(run(dir, sessions));
    assert.equal(hit.length, 1);
    assert.equal(hit[0].dispatch, 'manual-check');
    assert.match(hit[0].detail, /scout run 00000001/);
    assert.match(hit[0].detail, /claude-fable-5-1 but the task's model: line says opus/);
    assert.match(hit[0].detail, /pin is keyed to claude-opus-5-5, not claude-fable-5-1/);
  } finally { cleanup(); }
});

test('drift: right model, wrong effort against the folder pin', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const sessions = join(dir, 'sessions');
    const cwd = pinFolder(dir, 'low-folder', { 'claude-opus-5-5': 'low' });
    task(dir, 'scout', 'opus');
    record(sessions, { scheduledTaskId: 'scout', cwd, model: 'claude-opus-5-5[1m]', effort: 'high' });
    const hit = kind(run(dir, sessions));
    assert.equal(hit.length, 1);
    assert.match(hit[0].detail, /effort high but the folder pin for this model says low/);
    assert.doesNotMatch(hit[0].detail, /model: line says/);
  } finally { cleanup(); }
});

test('matching run (alias vs full id, effort equals the pin): no drift signal', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const sessions = join(dir, 'sessions');
    const cwd = pinFolder(dir, 'low-folder', { 'claude-opus-5-5': 'low' });
    task(dir, 'scout', 'opus');
    record(sessions, { scheduledTaskId: 'scout', cwd, model: 'claude-opus-5-5[1m]', effort: 'low' });
    record(sessions, { cwd, model: 'claude-fable-5-1', effort: 'high' }); // interactive: ignored
    record(sessions, { scheduledTaskId: 'scout', cwd, model: 'claude-fable-5-1', effort: 'high', createdAt: Date.now() - 5 * 86400 * 1000 }); // older than 48 h
    assert.equal(kind(run(dir, sessions)).length, 0);
  } finally { cleanup(); }
});

test('a top-level effortLevel applies to a model no key names: matching effort is quiet, another effort is flagged', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const sessions = join(dir, 'sessions');
    task(dir, 'scout', 'opus');
    const pin = (name, body) => {
      const f = join(dir, name);
      const s = join(f, '.claude', 'settings.local.json');
      write(s, JSON.stringify(body));
      backdate(s);
      return f;
    };
    const keyed = { 'claude-opus-5-5': { effortLevel: 'high' } };
    record(sessions, { scheduledTaskId: 'scout', cwd: pin('only-top', { effortLevel: 'low' }), model: 'claude-opus-5-6', effort: 'low' });
    record(sessions, { scheduledTaskId: 'scout', cwd: pin('both', { effortLevel: 'low', modelSettings: keyed }), model: 'claude-opus-5-6', effort: 'low' });
    assert.equal(kind(run(dir, sessions)).length, 0);
    record(sessions, { scheduledTaskId: 'scout', cwd: pin('top-differs', { effortLevel: 'low' }), model: 'claude-opus-5-6', effort: 'high' });
    const hit = kind(run(dir, sessions));
    assert.equal(hit.length, 1);
    assert.match(hit[0].detail, /effort high but the folder's effort level says low/);
  } finally { cleanup(); }
});

test('four copies of one session record, one without effort, are one run with its effort', async () => {
  const { scheduledRuns } = await import('../scripts/lib/routine-model-drift.mjs');
  const { dir, cleanup } = makeFixture();
  try {
    const sessions = join(dir, 'sessions');
    const rec = { sessionId: 'local_abcdefgh-1111', scheduledTaskId: 'scout', model: 'claude-opus-5-5', createdAt: Date.now() - 3600 * 1000 };
    const put = (acct, body) => write(join(sessions, acct, 'org', `${rec.sessionId}.json`), JSON.stringify(body));
    put('a1', rec); // the copy read first has no effort
    for (const a of ['a2', 'a3', 'a4']) put(a, { ...rec, effort: 'low' });
    // another session sharing the first 8 characters stays its own run
    write(join(sessions, 'a1', 'org', 'local_abcdefgh-2222.json'), JSON.stringify({ ...rec, sessionId: 'local_abcdefgh-2222', effort: 'low' }));
    const runs = scheduledRuns(sessions, Date.now(), 24 * 3600 * 1000);
    assert.deepEqual(runs.map((r) => r.effort), ['low', 'low']);
  } finally { cleanup(); }
});

test('no model: line: the task is listed once, then quiet until the set changes', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const sessions = join(dir, 'sessions');
    const cwd = pinFolder(dir, 'low-folder', { 'claude-opus-5-5': 'low' });
    task(dir, 'bare-task', null);
    task(dir, 'other', 'opus');
    record(sessions, { scheduledTaskId: 'bare-task', cwd, model: 'claude-opus-5-5', effort: 'low' });
    record(sessions, { scheduledTaskId: 'other', cwd, model: 'claude-opus-5-5', effort: 'low' });
    const first = kind(run(dir, sessions));
    assert.equal(first.length, 1);
    assert.match(first[0].detail, /no model: line/);
    assert.match(first[0].detail, /bare-task/);
    assert.doesNotMatch(first[0].detail, /other/);
    assert.equal(kind(run(dir, sessions)).length, 0, 'known set: no repeat');
    task(dir, 'third', null);
    record(sessions, { scheduledTaskId: 'third', cwd, model: 'claude-opus-5-5', effort: 'low' });
    const again = kind(run(dir, sessions));
    assert.equal(again.length, 1);
    assert.match(again[0].detail, /third/);
  } finally { cleanup(); }
});

test('missing store, unreadable record, missing tasks directory: no signal, no crash', () => {
  const { dir, cleanup } = makeFixture();
  try {
    assert.equal(kind(run(dir, join(dir, 'does-not-exist'))).length, 0);
    const sessions = join(dir, 'sessions');
    write(join(sessions, 'acct', 'org', 'local_bad.json'), '{not json');
    record(sessions, { scheduledTaskId: 'ghost', cwd: join(dir, 'nowhere'), model: 'claude-opus-5-5', effort: 'low' });
    assert.equal(kind(run(dir, sessions)).length, 0);
  } finally { cleanup(); }
});

test('scout_suppress silences the kind', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const sessions = join(dir, 'sessions');
    task(dir, 'scout', 'opus');
    record(sessions, { scheduledTaskId: 'scout', cwd: dir, model: 'claude-fable-5-1', effort: 'high' });
    assert.equal(kind(run(dir, sessions)).length, 1);
    assert.equal(kind(run(dir, sessions, { CLAUDE_PLUGIN_OPTION_SCOUT_SUPPRESS: 'routine_model_drift' })).length, 0);
  } finally { cleanup(); }
});

// Disabled scheduled tasks: the app's task store is <sessions>/acct/org/scheduled-tasks.json.
const store = (sessions, list) => write(join(sessions, 'acct', 'org', 'scheduled-tasks.json'), JSON.stringify({ scheduledTasks: list }));

const disabledScenario = (withStore) => {
  const { dir, cleanup } = makeFixture();
  try {
    const sessions = join(dir, 'sessions');
    task(dir, 'old-pilot', null);
    task(dir, 'live-job', null);
    task(dir, 'off-cron', 'opus');
    record(sessions, { scheduledTaskId: 'old-pilot', cwd: dir, model: 'claude-fable-5-1', effort: 'high' });
    record(sessions, { scheduledTaskId: 'live-job', cwd: dir, model: 'claude-fable-5-1', effort: 'high' });
    record(sessions, { scheduledTaskId: 'off-cron', cwd: dir, model: 'claude-fable-5-1', effort: 'high' });
    if (withStore) {
      store(sessions, [
        { id: 'old-pilot', enabled: false },
        { id: 'off-cron', enabled: false, cronExpression: '0 9 * * *' },
        { id: 'live-job', enabled: true, cronExpression: '0 9 * * *' },
      ]);
    }
    return kind(run(dir, sessions)).map((s) => s.detail).join('\n');
  } finally { cleanup(); }
};

test('a disabled task is not reported as unpinned or drifting; an enabled one still is', () => {
  const before = disabledScenario(false); // no task store: the disabled tasks are raised
  assert.match(before, /old-pilot/);
  assert.match(before, /off-cron/);
  const after = disabledScenario(true);
  assert.doesNotMatch(after, /old-pilot/);
  assert.doesNotMatch(after, /off-cron/);
  assert.match(after, /live-job/, 'an enabled task with no model: line still raises');
});

test('no drift: a run recorded on the alias `sonnet` satisfies a folder pin keyed to the full id claude-sonnet-5-5 (0.31.76)', async () => {
  const { modelMatches } = await import('../scripts/lib/routine-model-drift.mjs');
  assert.equal(modelMatches('claude-sonnet-5-5', 'sonnet'), true);
  assert.equal(modelMatches('claude-opus-5-5', 'sonnet'), false);
  assert.equal(modelMatches('claude-opus-5-5', 'claude-fable-5-1'), false);
  const { dir, cleanup } = makeFixture();
  try {
    const sessions = join(dir, 'sessions');
    const cwd = pinFolder(dir, 'scout-folder', { 'claude-opus-5-5': 'low', 'claude-sonnet-5-5': 'low' });
    task(dir, 'scout', null);
    record(sessions, { scheduledTaskId: 'scout', cwd, model: 'sonnet', effort: '' });
    record(sessions, { scheduledTaskId: 'scout', cwd, model: 'sonnet', effort: 'low' });
    assert.equal(kind(run(dir, sessions)).filter((s) => /keyed to|folder pin/.test(s.detail || '')).length, 0, 'the alias is the keyed model: nothing drifted');
    // an alias that no key names is still drift
    const other = pinFolder(dir, 'opus-only', { 'claude-opus-5-5': 'low' });
    record(sessions, { scheduledTaskId: 'scout', cwd: other, model: 'sonnet', effort: 'high' });
    assert.equal(kind(run(dir, sessions)).length, 1);
  } finally { cleanup(); }
});

test('the kind is documented in the scout routine and skill', () => {
  for (const f of [['routines', 'calibration-scout-daily.md'], ['skills', 'calibration-scout', 'SKILL.md']]) {
    assert.match(readFileSync(join(PLUGIN_ROOT, ...f), 'utf8'), /routine_model_drift/);
  }
});
