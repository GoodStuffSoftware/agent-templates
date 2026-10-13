// Settings journal (daily usage analysis, batch 11).
//
// SessionStart compares the effective model, effort, plugin version and a digest
// of this plugin's options with the LAST row of telemetry/settings-changes.jsonl
// and appends one row only when one of them differs (plus one baseline row when
// the journal is empty). Cost on the hot path: one bounded tail read of the
// journal and the two small settings files; at most one small append.
//
// The last journal row is the state, so there is no second state file to keep in
// step. A value the payload or settings do not show (null) is "not observed": it
// never counts as a change and the prior value is carried into the new row.
//
// Privacy: a row holds the four values, the session id and the cwd. Never a
// prompt, never a transcript path, never an option value (a digest only).
//
// The resolver half (settingEvents / settingInstant) turns the journal into the
// `setting:<key>=<value>` window events the usage-analysis resolver consumes.
import { createHash } from 'node:crypto';
import { readFileSync, openSync, readSync, closeSync, fstatSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { stateRootPath, claudeDir, pluginName, pluginVersion, TELEMETRY_SCHEMA, isFixtureSession } from './context.mjs';

export const JOURNAL_FILE = 'settings-changes.jsonl';
export const SETTING_KEYS = ['model', 'effort', 'plugin_version', 'options'];
const TAIL_BYTES = 4096;

function readJsonSafe(file) {
  try {
    const o = JSON.parse(readFileSync(file, 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch { return null; }
}

// The values this process can observe now. Pure given (payload, env, files).
export function observeSettings(p, { env = process.env, dir = claudeDir() } = {}) {
  const local = readJsonSafe(join(dir, 'settings.local.json'));
  const user = readJsonSafe(join(dir, 'settings.json'));
  const str = (v) => (typeof v === 'string' && v ? v : null);
  const model = str(p?.model) || str(env.ANTHROPIC_MODEL) || str(local?.model) || str(user?.model);
  const effort = str(p?.effort?.level) || str(p?.effort) || str(env.CLAUDE_CODE_EFFORT_LEVEL)
    || str(local?.effortLevel) || str(user?.effortLevel);
  // Option digest: plugin options from the environment and settings, values hashed.
  const name = pluginName();
  const pairs = [];
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('CLAUDE_PLUGIN_OPTION_') && v !== undefined) pairs.push(`env:${k.slice(21).toLowerCase()}=${v}`);
  }
  for (const [tag, s] of [['local', local], ['user', user]]) {
    const configs = s?.pluginConfigs;
    if (!configs || typeof configs !== 'object') continue;
    for (const ck of Object.keys(configs)) {
      if (ck !== name && !ck.startsWith(`${name}@`)) continue;
      const o = configs[ck]?.options;
      if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) pairs.push(`${tag}:${k}=${JSON.stringify(v)}`);
    }
  }
  pairs.sort();
  const options = pairs.length ? createHash('sha1').update(pairs.join('\n')).digest('hex').slice(0, 12) : 'none';
  return { model, effort, plugin_version: pluginVersion(), options };
}

// Last parseable row of the journal, from a bounded tail. null when absent.
export function lastRow(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const { size } = fstatSync(fd);
    if (!size) return null;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = lines[i].trim();
      if (t[0] !== '{') continue;
      try { return JSON.parse(t); } catch { /* torn line: try the one before */ }
    }
    return null;
  } catch { return null; } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

// Pure: the row to append, or null. `prior` is the last journal row or null.
export function nextRow(prior, seen, { at, session_id, cwd }) {
  const base = {};
  const changed = [];
  for (const k of SETTING_KEYS) {
    const now = seen[k] ?? null;
    const was = prior ? (prior[k] ?? null) : null;
    base[k] = now ?? was;
    if (now !== null && now !== was) changed.push(k);
  }
  if (prior && changed.length === 0) return null;
  if (!prior && SETTING_KEYS.every((k) => base[k] === null)) return null;
  return {
    at, session_id, cwd: cwd || null, ...base,
    changed: prior ? changed : ['baseline'],
  };
}

// Never throws. Returns the appended row, or null.
export function journalSettings(p, opts = {}) {
  try {
    const sid = p?.session_id;
    if (typeof sid !== 'string' || !sid || isFixtureSession(sid)) return null;
    const dir = join(stateRootPath(), 'telemetry');
    const file = join(dir, JOURNAL_FILE);
    const row = nextRow(lastRow(file), observeSettings(p, opts), {
      at: new Date(opts.now ?? Date.now()).toISOString(),
      session_id: sid,
      cwd: typeof p.cwd === 'string' ? p.cwd : null,
    });
    if (!row) return null;
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ v: TELEMETRY_SCHEMA, ...row }) + '\n', { flag: 'a' });
    return row;
  } catch { return null; }
}

// --- resolver half ---------------------------------------------------------
// Events from journal rows (oldest first): one per switch of a key's value. A
// value that reverts later (A, B, A) yields an event at each switch.
export function settingEvents(rows) {
  const out = [];
  const last = {};
  for (const r of rows || []) {
    const ms = Date.parse(r?.at);
    if (!Number.isFinite(ms)) continue;
    for (const k of SETTING_KEYS) {
      const v = r[k];
      if (v === null || v === undefined) continue;
      if (last[k] !== v) { out.push({ key: k, value: String(v), ms, session_id: r.session_id }); last[k] = v; }
    }
  }
  return out;
}

// `setting:<key>=<value>` -> the FIRST instant (ms) that value was in force, or
// null. Pass `after` (ms) to find the first switch to it at or after that time.
export function settingInstant(rows, spec, { after = -Infinity } = {}) {
  const m = /^(?:setting:)?([a-z_]+)=(.+)$/.exec(String(spec));
  if (!m) return null;
  const hit = settingEvents(rows).find((e) => e.key === m[1] && e.value === m[2] && e.ms >= after);
  return hit ? hit.ms : null;
}

export function readJournal(file = join(stateRootPath(), 'telemetry', JOURNAL_FILE)) {
  try {
    return readFileSync(file, 'utf8').split('\n').filter((l) => l[0] === '{').flatMap((l) => {
      try { return [JSON.parse(l)]; } catch { return []; }
    });
  } catch { return []; }
}
