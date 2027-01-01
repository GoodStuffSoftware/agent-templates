// Scheduled-run model/effort drift (the scout's `routine_model_drift` signal).
//
// The desktop app starts a scheduled run on the task's SKILL.md `model:` line, and
// when there is none, on the composer's last-selected model. A folder effort pin is
// keyed to one model id, so a run on another model silently loses it. On 2026-10-13
// the scout ran on Fable at high instead of Opus at low; nothing alerted.
//
// This module READS the app's session records (local_*.json with a scheduledTaskId),
// the tasks' SKILL.md files and each run folder's .claude/settings.local.json. It
// writes nothing, starts no session and fails open: any missing directory or
// unreadable file yields nothing.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

const DAY = 24 * 60 * 60 * 1000;
const MAX_FILES = 4000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_TASKS = 400;

const readText = (f, max = MAX_BYTES) => {
  try { if (statSync(f).size > max) return null; return readFileSync(f, 'utf8').replace(/^﻿/, ''); } catch { return null; }
};
const readJson = (f) => { const t = readText(f); if (t === null) return null; try { return JSON.parse(t); } catch { return null; } };

// Where the app keeps its Code-session records. AGENT_COMPANION_SESSIONS_DIR replaces it (tests).
export function sessionRecordRoot({ env = process.env, platform = process.platform, home } = {}) {
  if (env.AGENT_COMPANION_SESSIONS_DIR) return env.AGENT_COMPANION_SESSIONS_DIR;
  const h = home || homedir();
  const redirected = resolve(h) !== resolve(homedir());
  if (platform === 'win32') return join((!redirected && env.APPDATA) || join(h, 'AppData', 'Roaming'), 'Claude', 'claude-code-sessions');
  if (platform === 'darwin') return join(h, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
  return join((!redirected && env.XDG_CONFIG_HOME) || join(h, '.config'), 'Claude', 'claude-code-sessions');
}

// <root>/<account>/<org>/local_*.json, bounded.
function listRecordFiles(root) {
  const out = [];
  try {
    for (const a of readdirSync(root)) {
      let bs = [];
      try { bs = readdirSync(join(root, a)); } catch { continue; }
      for (const b of bs) {
        let fs = [];
        try { fs = readdirSync(join(root, a, b)); } catch { continue; }
        for (const f of fs) {
          if (/^local_.*\.json$/.test(f)) out.push(join(root, a, b, f));
          if (out.length >= MAX_FILES) return out;
        }
      }
    }
  } catch { /* missing store */ }
  return out;
}

// Scheduled runs created within `windowMs` before `nowMs`, oldest first. One run per full sessionId: the app keeps a copy of a
// session record under several account folders, and the copy that recorded an effort is the one kept.
// `mtimeSlackMs` is how far past the window a file may have gone untouched and still be read (default a day). A record is written when
// the run is created and only touched after, so a record created within the window has an mtime inside it; a short slack skips reading
// the thousands of old records (0.36.6: the per-prompt unattended check read about 1 s of them).
// `knownOld` (a Set of file paths) and `report` (an object) let a caller skip the stat of files it already found old: a record's mtime
// only moves forward, so a file that was untouched for longer than the window stays out of it. This function still writes nothing: it
// fills `report.files` (every record path listed) and `report.newlyOld` (paths found old on this call) for the caller to persist.
export function scheduledRuns(root, nowMs, windowMs, { mtimeSlackMs = DAY, knownOld = null, report = null } = {}) {
  const runs = new Map(); // full sessionId (the file path when a record has none) -> run
  const files = listRecordFiles(root);
  if (report) { report.files = files; report.newlyOld = []; }
  for (const f of files) {
    if (knownOld && knownOld.has(f)) continue;
    try {
      if (nowMs - statSync(f).mtimeMs > windowMs + mtimeSlackMs) { // untouched for longer than the window
        if (report) report.newlyOld.push(f);
        continue;
      }
    } catch { continue; }
    const j = readJson(f);
    if (!j || typeof j !== 'object' || typeof j.scheduledTaskId !== 'string' || !j.scheduledTaskId) continue;
    const created = Number(j.createdAt);
    if (!Number.isFinite(created) || nowMs - created > windowMs || created > nowMs + DAY) continue;
    const key = typeof j.sessionId === 'string' && j.sessionId ? j.sessionId : f;
    const seen = runs.get(key);
    if (seen && (seen.effort || !j.effort)) continue;
    runs.set(key, {
      task: j.scheduledTaskId,
      session: String(j.sessionId || '').replace(/^local_/, '').slice(0, 8),
      cwd: typeof j.cwd === 'string' ? j.cwd : '',
      model: typeof j.model === 'string' ? j.model : '',
      effort: typeof j.effort === 'string' ? j.effort : '',
      createdAt: created,
    });
  }
  return [...runs.values()].sort((a, b) => a.createdAt - b.createdAt);
}

// The `model:` value in a SKILL.md frontmatter block; null when absent, `default` or `inherit`
// (the app treats those as unset).
export function frontmatterModel(text) {
  if (typeof text !== 'string') return null;
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return null;
  const line = /^model:[ \t]*(.+?)[ \t]*$/m.exec(m[1]);
  if (!line) return null;
  const v = line[1].replace(/\s+#.*$/, '').replace(/^["'`]|["'`]$/g, '').trim();
  return !v || /^(default|inherit)$/i.test(v) ? null : v;
}

const NOT_COMPARABLE = new Set(['best', 'opusplan', 'sonnetplan']);
const norm = (s) => String(s || '').toLowerCase().replace(/\[[^\]]*\]$/, '').trim();

// Does the recorded model id satisfy the expected value (an alias such as `opus`, or a full id)?
export function modelMatches(expected, recorded) {
  const e = norm(expected); const r = norm(recorded);
  if (!e || !r) return false;
  if (r === e) return true;
  // Aliases that resolve per mode or to "the most capable model": no single recorded id satisfies or
  // contradicts them, so they are not comparable and never count as drift.
  if (NOT_COMPARABLE.has(e)) return true;
  const aliasIn = (alias, id) => new RegExp(`(^|[-.:/])${alias.replace(/[^a-z0-9]/g, '')}([-.:/]|$)`).test(id);
  if (/^claude-/.test(e)) {
    if (r.startsWith(e) || e.startsWith(r)) return true;
    // The app records the ALIAS a run was started on (`sonnet`) while a folder pin is keyed to a full id (`claude-sonnet-5-5`):
    // an alias that is a segment of the full id is that model (0.31.76; the scout's routine_model_drift false positive of 2026-11-27).
    return !/^claude-/.test(r) && /^[a-z0-9]+$/.test(r) && aliasIn(r, e);
  }
  return aliasIn(e, r);
}

// The folder's effort pin for one recorded model: { level, keys, folderWide? }, or null when the folder has no effort pin. A
// modelSettings key that matches the model wins; else the folder's top-level effortLevel applies (folderWide); else level is null.
export function folderEffortFor(cwd, recordedModel) {
  const j = cwd ? readJson(join(cwd, '.claude', 'settings.local.json')) : null;
  const ms = j && j.modelSettings;
  const entries = ms && typeof ms === 'object' && !Array.isArray(ms)
    ? Object.entries(ms).filter(([, v]) => v && typeof v === 'object' && typeof v.effortLevel === 'string' && v.effortLevel) : [];
  const keys = entries.map(([k]) => k);
  const hit = entries.find(([k]) => modelMatches(k, recordedModel));
  if (hit) return { level: hit[1].effortLevel, keys };
  if (j && typeof j.effortLevel === 'string' && j.effortLevel) return { level: j.effortLevel, keys, folderWide: true };
  return entries.length ? { level: null, keys } : null;
}

// task name -> frontmatter model (null when none).
export function readTaskModels(claudeDirPath) {
  const root = join(claudeDirPath, 'scheduled-tasks');
  const out = new Map();
  let names = [];
  try { names = readdirSync(root).slice(0, MAX_TASKS); } catch { return out; }
  for (const n of names) {
    const t = readText(join(root, n, 'SKILL.md'), 512 * 1024);
    if (t === null) continue;
    out.set(n, frontmatterModel(t));
  }
  return out;
}

// Ids of disabled tasks (one-time or recurring). The app's task store (<root>/<account>/<org>/scheduled-tasks.json)
// holds the enabled flag, a cron expression for recurring tasks and a fireAt time for one-time ones.
// A task that is disabled (enabled: false) will not run, cron or not, so a missing
// model: line on it is not worth a signal. Fails open (unreadable store = empty set).
export function disabledTasks(root) {
  const out = new Set();
  try {
    for (const a of readdirSync(root)) {
      let bs = [];
      try { bs = readdirSync(join(root, a)); } catch { continue; }
      for (const b of bs) {
        const j = readJson(join(root, a, b, 'scheduled-tasks.json'));
        const list = j && Array.isArray(j.scheduledTasks) ? j.scheduledTasks : [];
        for (const t of list) {
          if (!t || typeof t !== 'object' || typeof t.id !== 'string') continue;
          if (t.enabled !== false) continue; // disabled: it will not run, whatever its schedule says
          out.add(t.id);
        }
      }
    }
  } catch { /* missing store */ }
  return out;
}

const fileMtime = (f) => { try { return f ? statSync(f).mtimeMs : 0; } catch { return 0; } };
const taskMtime = (claudeDirPath, task) => fileMtime(join(claudeDirPath, 'scheduled-tasks', task, 'SKILL.md'));

// -> { drift: [text], unpinned: [task name] }
// drift: runs created in the last `windowMs` whose recorded model or effort differs from what the
// task's SKILL.md and the run folder's pin say. unpinned: tasks with a SKILL.md and no model: line that
// ran in the last `activeMs` (an enabled flag is not read here, so a run is the evidence that a task is enabled;
// disabled tasks are dropped separately, from the app's task store, which fails quiet when it is missing).
export function routineModelDrift({ sessionsRoot, claudeDirPath, nowMs, windowMs = 2 * DAY, activeMs = 14 * DAY }) {
  const drift = [];
  const tasks = readTaskModels(claudeDirPath);
  const done = disabledTasks(sessionsRoot);
  const recent = scheduledRuns(sessionsRoot, nowMs, activeMs).filter((x) => !done.has(x.task));
  for (const r of recent.filter((x) => nowMs - x.createdAt <= windowMs)) {
    // A run cannot be judged against a pin that did not exist yet: skip a run created before the
    // task's SKILL.md (model half) or the run folder's settings.local.json (effort half) was last modified.
    const skillAt = taskMtime(claudeDirPath, r.task);
    const settingsAt = fileMtime(r.cwd ? join(r.cwd, '.claude', 'settings.local.json') : '');
    const expectModel = tasks.has(r.task) && !(skillAt && r.createdAt < skillAt) ? tasks.get(r.task) : null;
    const bits = [];
    if (expectModel && !modelMatches(expectModel, r.model)) bits.push(`model ${r.model || 'unrecorded'} but the task's model: line says ${expectModel}`);
    const pin = settingsAt && r.createdAt < settingsAt ? null : folderEffortFor(r.cwd, r.model);
    if (pin) {
      if (pin.level && r.effort && pin.level !== r.effort) bits.push(`effort ${r.effort} but ${pin.folderWide ? "the folder's effort level" : 'the folder pin for this model'} says ${pin.level}`);
      if (!pin.level) bits.push(`the folder effort pin is keyed to ${pin.keys.join(', ')}, not ${r.model || 'this model'}, so it did not apply (effort ${r.effort || 'unrecorded'})`);
    }
    if (bits.length) drift.push(`${r.task} run ${r.session} (${new Date(r.createdAt).toISOString().slice(0, 16)}Z, ${r.model || '?'} / ${r.effort || '?'}): ${bits.join('; ')}`);
  }
  const unpinned = [...new Set(recent.map((x) => x.task))].filter((t) => tasks.has(t) && tasks.get(t) === null).sort();
  return { drift, unpinned };
}
