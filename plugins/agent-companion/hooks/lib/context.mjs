// Shared helpers for agent-companion hooks.
//
// Design rule that outranks every feature here: A HOOK MUST NEVER BREAK A SESSION.
// Every guard fails OPEN. If we cannot parse the payload, cannot read state, or
// cannot positively confirm we are on the main thread, we allow the call. The
// cost of under-enforcing is a missed nudge; the cost of over-enforcing is a
// wedged agent. The daily calibration routine is what catches under-enforcement.

import {
  readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync,
  openSync, fstatSync, readSync, closeSync, unlinkSync, renameSync, appendFileSync, writeSync,
} from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  readProfile, rowShapeErrors, typeShapeErrors, ACTIVE_STATES,
  PROFILE_FILE, INVALID_MARKER_FILE,
} from './routing-profile.mjs';
import { eligibleFeatures, isHeldOut, clampRate, holdoutChange, listOption } from './holdout.mjs';
import { readStdinRaw, dispatchInfo, inDispatchWorker } from './hook-io.mjs';
// The stdin/worker seam lives in hook-io.mjs (node built-ins only, so a hook can read its input without loading this file);
// re-exported so a hook that already loads context.mjs has one import.
export { readStdinRaw, dispatchInfo, inDispatchWorker };

// The feature registry, loaded fail-open: a missing or broken scripts/lib/feature-registry.mjs must not take any
// hook down (safety guards included); holdouts are simply off without it.
// It loads on first use (the holdout path), synchronously through require(esm), so a hook that never asks for a
// holdout does not parse its 30 KB.
let _featureRegistry; // undefined = not tried, null = unavailable
function getFeatureRegistry() {
  if (_featureRegistry === undefined) {
    try { _featureRegistry = createRequire(import.meta.url)('../../scripts/lib/feature-registry.mjs'); } catch { _featureRegistry = null; }
  }
  return _featureRegistry;
}
const entriesForOption = (key) => { try { const r = getFeatureRegistry(); return r ? r.entriesForOption(key) : []; } catch { return []; } };


// --- installed_plugins.json readers ----------------------------------------
// Shared by the spawn guard (which stamps its own install scope into every
// spawns.jsonl row), agentDefinition() (another plugin's agents/ folder), the
// SessionStart ladder check and the daily scout (which compares the guard
// version a spawn ran under against what is installed for that same scope).
// Kept in this file rather than a module of their own because every hook
// loads context.mjs, and each extra module file costs every hook load
// (tests/routing-profile-timing.test.mjs budgets that path). Every function
// takes the paths it needs as arguments; nothing here throws, and an
// unreadable or malformed file reads as "no installs known", which every
// caller treats as "stay silent".
export function installedPluginsFile(claudeDirPath) {
  return join(claudeDirPath, 'plugins', 'installed_plugins.json');
}

export function readInstalledPlugins(claudeDirPath) {
  try {
    const j = JSON.parse(readFileSync(installedPluginsFile(claudeDirPath), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}

// Windows paths arrive with backslashes and inconsistent case; both sides of
// every comparison are normalised the same way.
export function normalizePath(p) {
  let s = String(p || '').replace(/\\/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

// True when `child` is `parent` or sits somewhere below it.
export function pathUnder(child, parent) {
  const a = normalizePath(child);
  const b = normalizePath(parent);
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`);
}

// Every entry for one plugin base name (the part of the key before "@"),
// across every scope and marketplace. Each entry carries its own `key`.
export function pluginEntries(installedJson, baseName) {
  const out = [];
  const table = installedJson && (installedJson.plugins || installedJson);
  if (!table || typeof table !== 'object' || Array.isArray(table)) return out;
  for (const key of Object.keys(table)) {
    if (key.split('@')[0] !== baseName) continue;
    const raw = table[key];
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const e of list) {
      if (e && typeof e === 'object' && typeof e.version === 'string' && e.version) out.push({ ...e, key });
    }
  }
  return out;
}

// agent-companion is meant to run from ONE install per machine: the user-scope
// record. A record with a project or local scope (or any projectPath) is a
// stray copy: it freezes at the version it got and is never updated with the
// user-scope one. The version checks read the user-scope records only.
export function isUserScopeEntry(e) {
  return !!e && (e.scope === 'user' || (!e.scope && !e.projectPath));
}
export function isStrayScopeEntry(e) {
  return !!e && !isUserScopeEntry(e) && (e.scope === 'project' || e.scope === 'local' || !!e.projectPath);
}

// The entry that applies to a session in `cwd`: the most specific project
// (or local) scope entry whose projectPath covers cwd, else the user entry.
// Same load order self-update.mjs documents (project shadows user).
export function effectiveEntry(entries, cwd) {
  let userEntry = null;
  let projectEntry = null;
  for (const e of entries) {
    if (e.scope === 'user' || (!e.scope && !e.projectPath)) {
      if (!userEntry) userEntry = e;
    } else if (e.projectPath && cwd && pathUnder(cwd, e.projectPath)) {
      if (!projectEntry || String(e.projectPath).length > String(projectEntry.projectPath).length) projectEntry = e;
    }
  }
  return projectEntry || userEntry || null;
}

// A stable, privacy-safe label for one install scope. The user scope is just
// "user"; a project or local scope is its scope name plus a short hash of the
// normalised projectPath, so a telemetry row can name its scope without ever
// carrying the path itself.
export function scopeKey(entry) {
  if (!entry) return null;
  const scope = entry.scope || 'user';
  if (scope === 'user' || !entry.projectPath) return scope;
  const h = createHash('sha256').update(normalizePath(entry.projectPath)).digest('hex').slice(0, 12);
  return `${scope}:${h}`;
}

// A folder as a telemetry row may carry it: "path:" plus a short hash of the
// normalised path, never the path itself (rows are path-free by design, and the
// opt-in upload sends them as written). Equal keys mean the same folder, which
// is all the spawn row's cwd / project_root / project_dir_env comparison needs.
export function pathKey(p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  return `path:${createHash('sha256').update(normalizePath(resolve(p))).digest('hex').slice(0, 12)}`;
}

export function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(typeof v === 'string' ? v.trim() : '');
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// -1 / 0 / 1, or null when either side is not a version. Directional on
// purpose: callers ask "is A OLDER than B", never "do they differ".
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}
export function versionBelow(a, b) {
  return compareVersions(a, b) === -1;
}

// Where a running copy of the plugin lives:
//   "cache"    under the harness's plugin cache (an installed copy, current
//              or orphaned);
//   "checkout" inside a git work tree (a `.git` entry at the copy's root or
//              any ancestor): the operator's own source tree, whatever its
//              version, never judged stale;
//   "bundle"   anywhere else, e.g. an app-extracted per-session desktop
//              bundle, which can be behind the install at startup. Judged
//              like a cache copy.
// Known limit: a --plugin-dir copy that is not a git work tree cannot be told
// apart from a bundle here, so it counts as "bundle".
const GIT_WALK_MAX = 12;
export function copySource(root, claudeDirPath) {
  if (pathUnder(root, join(claudeDirPath, 'plugins', 'cache'))) return 'cache';
  try {
    let dir = resolve(String(root || '.'));
    for (let i = 0; i < GIT_WALK_MAX; i += 1) {
      if (existsSync(join(dir, '.git'))) return 'checkout';
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch { /* unreadable: not provably a checkout */ }
  return 'bundle';
}

// A plugin load that lands within this long after an install entry changed
// may have started just before the update wrote the entry (the harness's own
// autoupdater runs at startup), so it is not judged against that entry.
export const LOAD_SETTLE_MS = 5 * 60 * 1000;

// --- Process loads -----------------------------------------------------------
// A plugin copy is loaded when a Claude Code PROCESS starts, and again on
// /reload-plugins. SessionStart `source: "resume"` fires both for a fresh
// `claude --resume` process (a new load) and for /resume inside a running
// process (no load: the old copy keeps running). The payload cannot tell them
// apart, but the hook environment carries CLAUDE_PID, the Claude Code
// process id, and an in-process /resume first raises SessionEnd with reason
// "resume" for the session the process was running, awaited before the new
// SessionStart (checked in the 2.1.280 binary). One small file per pid,
// state/process-loads/<pid>.json { at, sid, start, endResume }: `at` is when
// that process loaded its plugins, `sid` the session it is running now,
// `start` the verdict of its latest SessionStart, `endResume` the
// SessionEnd "resume" it just raised (noteProcessEnd):
//   - startup: always a new process; written (unless this same event already
//     wrote it, see SAME_EVENT_MS: two SessionStart hooks share one event);
//   - resume: in-process ONLY when this pid's record shows a SessionEnd
//     "resume" for the very session the record says it was running, raised
//     within RESUME_LINK_MS; its load time is then the record's. Anything
//     else is ambiguous and is treated as a fresh process (written, load
//     time now): a pid record left by an earlier process that happened to
//     have this pid carries no such fresh marker, so a reused pid can never
//     lend a fresh process an older load time;
//   - clear / compact: never a load; the record's time, if any, and the
//     record follows the process to its new session id.
// Returns { fresh: true | false | null, loadedAt: ms | null }; `fresh` is
// null when CLAUDE_PID is absent and the source is resume, because then it
// cannot be known.
const SAME_EVENT_MS = 60 * 1000;
const RESUME_LINK_MS = 2 * 60 * 1000;
const PROCESS_LOAD_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
function processLoadFile(pid) {
  return join(stateDir(), 'process-loads', `${pid}.json`);
}
function validPid(pid) {
  return /^\d{1,10}$/.test(String(pid ?? '')) ? String(pid) : null;
}
export function readProcessLoad(pid = process.env.CLAUDE_PID) {
  const id = validPid(pid);
  if (!id) return null;
  const rec = readJson(processLoadFile(id), null);
  return rec && typeof rec.at === 'number' ? rec : null;
}
export function noteProcessLoad(source, sid, { pid = process.env.CLAUDE_PID, now = Date.now() } = {}) {
  const id = validPid(pid);
  const src = String(source || '');
  if (!id) {
    return src === 'startup' ? { fresh: true, loadedAt: now } : { fresh: src === 'resume' ? null : false, loadedAt: null };
  }
  const s = String(sid);
  const rec = readProcessLoad(id);
  const write = (r) => {
    try {
      mkdirSync(join(stateDir(), 'process-loads'), { recursive: true });
      writeJsonAtomic(processLoadFile(id), r);
    } catch { /* fail open */ }
  };
  // The latest SessionStart this record saw (a record from before `start`
  // existed was written by a load).
  const last = rec && (rec.start && typeof rec.start.at === 'number' ? rec.start : { sid: rec.sid, at: rec.at, fresh: true });
  const sameEvent = !!last && last.sid === s && now - last.at >= 0 && now - last.at < SAME_EVENT_MS;
  const end = rec && rec.endResume;
  const endResume = !!end && typeof end.at === 'number' && end.sid === rec.sid && now - end.at >= 0 &&
    now - end.at <= RESUME_LINK_MS && (!last || end.at >= last.at);
  const freshLoad = () => {
    write({ at: now, sid: s, start: { sid: s, source: src, at: now, fresh: true }, endResume: null });
    return { fresh: true, loadedAt: now };
  };
  if (src === 'resume' && endResume) {
    write({ at: rec.at, sid: s, start: { sid: s, source: src, at: now, fresh: false }, endResume: null });
    return { fresh: false, loadedAt: rec.at };
  }
  if ((src === 'startup' || src === 'resume') && sameEvent) {
    return { fresh: last.fresh !== false, loadedAt: rec.at };
  }
  if (src === 'startup') {
    const out = freshLoad();
    pruneProcessLoads(now);
    return out;
  }
  if (src === 'resume') return freshLoad();
  if (rec && rec.sid !== s) write({ ...rec, sid: s });
  return { fresh: false, loadedAt: rec ? rec.at : null };
}
// SessionEnd: a "resume" reason is an in-process /resume about to happen in
// this process; recorded for the session the record says it is running, so
// the SessionStart that follows can be tied to it (noteProcessLoad). Other
// reasons change nothing: an ended process's record is harmless, because a
// later process with the same pid never inherits its load time.
export function noteProcessEnd(reason, sid, { pid = process.env.CLAUDE_PID, now = Date.now() } = {}) {
  const id = validPid(pid);
  if (!id || String(reason || '') !== 'resume') return false;
  const rec = readProcessLoad(id);
  if (!rec || rec.sid !== String(sid)) return false;
  try {
    writeJsonAtomic(processLoadFile(id), { ...rec, endResume: { sid: String(sid), at: now } });
    return true;
  } catch {
    return false;
  }
}
function pruneProcessLoads(now) {
  try {
    const dir = join(stateDir(), 'process-loads');
    for (const f of readdirSync(dir)) {
      try {
        if (now - statSync(join(dir, f)).mtimeMs > PROCESS_LOAD_KEEP_MS) unlinkSync(join(dir, f));
      } catch { /* raced or gone */ }
    }
  } catch { /* no dir */ }
}

// The self-update hook's per-session record (state/version-notice-state.json)
// names how its `loadedAt` was learned. Only these sources are a real plugin
// load; "first-seen" (no baseline, stamped "now") and "resume-unverified"
// (a resume with no CLAUDE_PID) can be later than the real load, and a record
// from a copy older than this one carries no source at all.
export const TRUSTED_LOAD_SOURCES = new Set(['startup', 'resume', 'resume-in-process', 'reload']);

// How long an "ignored" ladder-rewrite mark suppresses rewriting (see hooks/lib/ladder-rewrite.mjs).
export const IGNORED_TTL_MS = 6 * 60 * 60 * 1000;
// Is an "ignored" mark ({ at, ... }) still in force? Not after the TTL, and not when it predates this session's plugin load.
// One predicate for both readers (ladder-rewrite.mjs and opus-writer.mjs); pure, so a plain spawn may load it.
export function ignoredActive(mark, now = Date.now(), loadedAtMs = null) {
  if (!mark || typeof mark !== 'object') return false;
  const at = typeof mark.at === 'number' ? mark.at : null;
  if (at !== null && now - at > IGNORED_TTL_MS) return false;
  if (Number.isFinite(loadedAtMs) && loadedAtMs > 0 && !(at !== null && at >= loadedAtMs)) return false;
  return true;
}

// When THIS session last loaded its plugins, as ms, or null when unknown:
// the self-update record if its source is trusted, else this process's own
// load record (CLAUDE_PID), only while that record says it is running this
// very session (a record another process left under a reused pid, or one
// from before this session, is not this load). Used to stamp spawns.jsonl rows (the scout judges
// a session against what was installed when it LOADED) and to bound the
// spawn guard's same-session ladder evidence to the current load.
export function sessionLoadedAt(sid) {
  try {
    const st = readJson(stateFile('version-notice-state.json'), {});
    const rec = st && st[String(sid)];
    if (rec && TRUSTED_LOAD_SOURCES.has(rec.loadedAtFrom) && typeof rec.loadedAt === 'number') return rec.loadedAt;
  } catch { /* fall through */ }
  const pl = readProcessLoad();
  return pl && pl.sid === String(sid) ? pl.at : null;
}

// Agent types observed in the shipped binary (2.1.220). Used only to keep
// known types out of the drift record (noteAgentType): whether a call comes
// from the main thread is NOT read from agent_type (see callerIsSubagent).
export const KNOWN_AGENT_TYPES = new Set([
  'main', 'main-session', 'subagent', 'teammate', 'worker',
  'workflow-subagent', 'general-purpose', 'claude', 'statusline-setup',
  'Explore', 'Plan', 'claude-code-guide',
]);

// Premium tiers. Fable is deliberately NOT banned — it is capped and audited.
// Model tiers are DATA, loaded from config/model-tiers.json and overridable at
// $CLAUDE_PLUGIN_DATA/model-tiers.json. A tier table baked into code goes stale
// the moment a lineup changes, and it goes stale SILENTLY - the guards keep
// running and simply stop classifying correctly. This work began by fixing a
// routing table that had been wrong for a whole model generation; hardcoding
// the same knowledge here would rebuild that trap one layer down.
let _tiers = null;
// Semver comparison shared by every alias-resolution-floor check: the daily
// scout's harness-version signal (scripts/detect.mjs), the spawn-time warning
// (hooks/spawn-guard.mjs), and the audit's resolved-model mismatch check
// (scripts/lib/model-mismatch.mjs). Kept in ONE place rather than three
// copies that could drift on what counts as "below".
export function parseSemver(s) {
  const m = String(s || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
export function semverBelow(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] < b[i]) return true;
    if (a[i] > b[i]) return false;
  }
  return false;
}

export function modelTiers() {
  if (_tiers) return _tiers;
  const shipped = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'model-tiers.json');
  let cfg = { tiers: {}, unknownIsPremium: true };
  try { cfg = JSON.parse(readFileSync(shipped, 'utf8')); } catch { /* use defaults */ }
  // The override merges BY ALIAS, so adding one model does not require
  // restating the table - a table you must retype is one you will not update.
  // The operator override lives under the durable state root (stateRoot()) so
  // it survives a plugin uninstall same as everything else there; the legacy
  // location under dataDir() is still honoured as a fallback so an override
  // written before this version keeps working until it is migrated.
  let over = null;
  try { over = JSON.parse(readFileSync(configFilePath('model-tiers.json', stateRoot()), 'utf8')); } catch { /* try legacy */ }
  if (!over) {
    try { over = JSON.parse(readFileSync(join(dataDir(), 'model-tiers.json'), 'utf8')); } catch { /* no override: expected */ }
  }
  if (over) {
    // Per tier, one level deep: a state file naming only `retired: true` (or
    // one price) keeps the rest of that tier's shipped spec instead of
    // replacing the whole tier with one key.
    const tiers = { ...(cfg.tiers || {}) };
    const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
    for (const [alias, spec] of Object.entries(over.tiers || {})) {
      tiers[alias] = plain(spec) && plain(tiers[alias]) ? { ...tiers[alias], ...spec } : spec;
    }
    cfg = { ...cfg, ...over, tiers };
  }
  _tiers = cfg;
  return _tiers;
}

// Returns { alias, rank, premium, known }. An unrecognised model reports
// known:false so callers can flag it instead of quietly bucketing it.
export function classifyModel(model) {
  const cfg = modelTiers();
  const m = String(model || '');
  for (const [alias, spec] of Object.entries(cfg.tiers || {})) {
    if (m && new RegExp(spec.match || alias, 'i').test(m)) {
      return { alias, rank: spec.rank ?? 0, premium: !!spec.premium, known: true };
    }
  }
  // Fail toward the EXPENSIVE assumption. Treating an unknown model as cheap
  // would let a newly released top tier bypass the warrant and the cap during
  // exactly the window in which nobody has updated the table yet.
  return { alias: '', rank: 0, premium: cfg.unknownIsPremium !== false, known: false };
}

// Reference entries for OLDER, non-routable pinned model ids (config's
// `referenceModels`) — kept SEPARATE from `tiers` so they never affect
// classifyModel()'s alias matching (an "opus" tier match is deliberately
// broad and already classifies a dated opus id as premium correctly). Their
// only job is precise EFFORT validation for a definition pinned to a full id:
// e.g. Opus 4.6 and Sonnet 4.6 have no `xhigh`, which the current `opus`/
// `sonnet` tier's (wider) effort list would not catch.
export function classifyReferenceModel(model) {
  const cfg = modelTiers();
  const m = String(model || '');
  if (!m) return null;
  for (const [key, spec] of Object.entries(cfg.referenceModels || {})) {
    try {
      if (new RegExp(spec.match || key, 'i').test(m)) return { key, ...spec };
    } catch { /* bad regex in an override: skip it, fail open */ }
  }
  return null;
}

// Same shape as effortSupported(), but checked against a reference entry's
// OWN effort list when the model matches one, instead of the current alias
// tier's list. Returns null (not a result) when the model matches no
// reference entry, so a caller can fall back to effortSupported() unchanged.
export function referenceEffortSupported(model, effort) {
  const ref = classifyReferenceModel(model);
  if (!ref) return null;
  const e = String(effort || '').toLowerCase();
  const list = Array.isArray(ref.efforts) ? ref.efforts : [];
  if (!e) return { ok: true, supported: list, reason: 'no effort set' };
  if (list.length === 0) return { ok: false, supported: [], reason: `${ref.displayName || ref.key} takes no effort parameter` };
  return list.includes(e)
    ? { ok: true, supported: list, reason: '' }
    : { ok: false, supported: list, reason: `${ref.displayName || ref.key} supports ${list.join(', ')} (no ${e})` };
}

// Effort is a separate axis from model and scales ALL output - thinking,
// answer, and tool calls alike. Ranking it lets the audit compare two agents'
// effort the way it compares their tiers, which is what the reviewer-parity
// rule needs: effort may exceed the writer's, and must never fall below it.
export function classifyEffort(effort) {
  const cfg = modelTiers();
  const e = String(effort || '').toLowerCase();
  const spec = (cfg.efforts || {})[e];
  return spec ? { level: e, rank: spec.rank ?? 0, known: true }
              : { level: e, rank: 0, known: false };
}

// Weight (1-5) -> the model and effort that weight routes to. Data, so the
// routing table can be corrected without shipping code.
// A retired tier does not error — the alias resolves to whatever replaces it,
// or to nothing. The table carries that decision in advance:
// `replacement: { model, effort }` on the tier. It is applied only when the
// tier says `retired: true`. `retiresAfter` is a WARNING date and nothing
// more: Anthropic publishes "no sooner than" dates, so the model may keep
// resolving long after it, and falling back on the date alone would route
// away from a model that still works. The operator flips `retired` to true
// after confirming the alias no longer resolves (a one-key edit in
// <stateRoot>/model-tiers.json: {"tiers":{"sonnet":{"retired":true}}} once sonnet stops resolving;
// any other single tier field, e.g. `match`, merges the same way).
// Returns null for tiers with no retirement date.
//
// `now` (optional) pins the calendar for a caller that needs a deterministic
// answer for `daysLeft` / `pastDate` (the scout's warnings). It no longer
// changes `retired`.
export function retirement(alias, now) {
  const spec = (modelTiers().tiers || {})[alias];
  // `retired: true` counts on its own: a tier flagged retired with no (or an
  // unparseable) retiresAfter must still fall back, not be silently ignored.
  const flagged = !!spec && spec.retired === true;
  if (!spec || (!spec.retiresAfter && !flagged)) return null;
  const at = spec.retiresAfter ? Date.parse(spec.retiresAfter) : NaN;
  if (Number.isNaN(at) && !flagged) return null;
  // Calendar days: past the date from the day AFTER it, whatever the hour.
  const n = clockDate(now);
  const todayUtc = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate());
  const daysLeft = Number.isNaN(at) ? null : Math.round((at - todayUtc) / 86400000);
  const replacement = spec.replacement && spec.replacement.model ? spec.replacement : null;
  return {
    alias, retiresAfter: spec.retiresAfter ?? null, daysLeft,
    pastDate: daysLeft !== null && daysLeft < 0,
    retired: flagged,
    replacement,
  };
}

// A Date for `now` (Date, ISO string or epoch ms); the real clock when absent
// or unparseable, so a bad value degrades to today's behaviour, never a throw.
function clockDate(now) {
  if (now === undefined || now === null) return new Date();
  const d = now instanceof Date ? now : new Date(now);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

export function routeForWeight(weight, now) {
  const cfg = modelTiers();
  const route = (cfg.routing || {})[String(weight)] || null;
  if (!route) return null;
  const r = retirement(route.model, now);
  if (r && r.retired && r.replacement) {
    // The row still names the retired alias; resolve it to the staged
    // replacement and say so, so a rationale never claims a model that is gone.
    const { effortNote, ...rest } = route;
    return { ...rest, model: r.replacement.model, effort: r.replacement.effort ?? '', retiredFrom: route.model };
  }
  return route;
}

// An entry may be classified but not reachable on this account — flagged
// `available: false`, or past its retirement date. Pinning an agent to one
// fails at spawn time with nothing having warned beforehand.
export function isModelAvailable(model, now) {
  const cfg = modelTiers();
  const m = String(model || '');
  for (const [alias, spec] of Object.entries(cfg.tiers || {})) {
    if (m && new RegExp(spec.match || alias, 'i').test(m)) {
      if (spec.available === false) return false;
      const r = retirement(alias, now);
      return !(r && r.retired);
    }
  }
  return true; // unknown models are flagged elsewhere, not blocked here
}
// Effort availability is PER MODEL, not global. xhigh only exists from the
// 4.7 generation onward, and haiku takes no effort parameter at all - so a
// haiku agent carrying `effort: low` is not asking for less thinking, it is
// setting a parameter the model does not accept. Returns:
//   { ok, supported[], reason }
export function effortSupported(model, effort) {
  const cfg = modelTiers();
  const m = String(model || '');
  const e = String(effort || '').toLowerCase();
  if (!e) return { ok: true, supported: [], reason: 'no effort set' };
  for (const [alias, spec] of Object.entries(cfg.tiers || {})) {
    if (m && new RegExp(spec.match || alias, 'i').test(m)) {
      const list = Array.isArray(spec.efforts) ? spec.efforts : null;
      if (!list) return { ok: true, supported: [], reason: 'tier declares no effort set' };
      if (list.length === 0) {
        return { ok: false, supported: [], reason: `${alias} takes no effort parameter` };
      }
      return list.includes(e)
        ? { ok: true, supported: list, reason: '' }
        : { ok: false, supported: list, reason: `${alias} supports ${list.join(', ')}` };
    }
  }
  return { ok: true, supported: [], reason: 'unknown model' };
}
// Decide the effort, rather than leaving it to taste.
//
// Weight picks the MODEL - how much capability the task needs. Kind adjusts
// the EFFORT - how much the answer benefits from search. They are genuinely
// orthogonal: a routing table and a message bus can touch the same number of
// files and deserve completely different amounts of thinking, because one has
// a single right shape and the other has an answer space to explore.
//
// Returns { model, effort, rationale } and clamps to what the model accepts,
// so a haiku route comes back with no effort at all rather than a parameter
// that model does not take. Pass `floors: []` to have each consequence floor
// that raised the answer pushed onto it ({ floor, raised, within: 'grid' }) —
// resolveRoute() reports them, so explain never says "none fired" about an
// answer a floor lifted inside the grid.
function tierRank(alias) {
  const cfg = modelTiers();
  return (cfg.tiers || {})[alias]?.rank ?? 0;
}

// Tier config problems that fail open at route time but should be seen by the operator.
// A `minEffort` that the tier's `efforts` does not list (a typo such as "medim", a
// number, or a level the tier lacks) makes the grid skip the floor silently, so routes
// stay as they were. Returns [{ alias, minEffort, problem }]; the router never throws on
// it. Surfaced by the scout (detect.mjs) and `routing-table.mjs --check-agent-descriptions`.
export function tierEffortProblems(cfg = modelTiers()) {
  const out = [];
  for (const [alias, t] of Object.entries((cfg && cfg.tiers) || {})) {
    if (!t || t.minEffort === undefined || t.minEffort === null || t.minEffort === '') continue;
    const efforts = Array.isArray(t.efforts) ? t.efforts : [];
    if (typeof t.minEffort === 'string' && efforts.includes(t.minEffort)) continue;
    out.push({
      alias, minEffort: t.minEffort,
      problem: `tiers.${alias}.minEffort is ${JSON.stringify(t.minEffort)}, which is not one of its efforts (${efforts.length ? efforts.join(', ') : 'none'}); the floor is ignored and routes are unchanged`,
    });
  }
  return out;
}

export function effortFor(weight, kind = 'bounded', consequence = 'routine', { now, floors = null } = {}) {
  const cfg = modelTiers();
  // routeForWeight, not the raw row: it applies a staged retirement replacement
  // once the tier is flagged `retired: true`, so a weight that routes to a
  // retired alias resolves to its successor without editing the routing rows.
  const route = routeForWeight(weight, now);
  if (!route) return { model: '', effort: '', rationale: `no routing row for weight ${weight}` };

  // Resolve the consequence MODEL floor before anything else. It used to be
  // applied last, after the effort computation — and a tier with no effort
  // parameter (haiku) returned early from that computation, skipping the floor
  // entirely. So a one-line production migration at weight 2 came back as
  // haiku. That is the exact case the consequence axis exists for.
  const cons = (cfg.consequence || {})[consequence] || {};
  const modelFloored = !!(cons.modelFloor && tierRank(cons.modelFloor) > tierRank(route.model));
  const model = modelFloored ? cons.modelFloor : route.model;
  const lifted = modelFloored ? `; ${consequence} consequence raises the model to ${model}` : '';
  const floorLabel = FLOOR_FOR_CONSEQUENCE[consequence] || `consequence:${consequence}`;
  if (modelFloored && floors) floors.push({ floor: floorLabel, raised: `model ${route.model} -> ${model}`, within: 'grid' });
  const routeLabel = `${route.model}${route.effort ? '/' + route.effort : ''}` +
    (route.retiredFrom ? ` (standing in for retired ${route.retiredFrom})` : '');

  const tier = (cfg.tiers || {})[model] || {};
  const supported = Array.isArray(tier.efforts) ? tier.efforts : [];
  if (supported.length === 0) {
    return {
      model,
      effort: '',
      rationale: `weight ${weight} routes to ${routeLabel}${lifted}; ${model} takes no effort parameter`,
    };
  }

  const delta = (cfg.taskKinds || {})[kind]?.effortDelta ?? 0;
  const ranked = Object.entries(cfg.efforts || {})
    .sort((a, b) => (a[1].rank ?? 0) - (b[1].rank ?? 0))
    .map(([name]) => name)
    .filter((name) => supported.includes(name));

  // A floored model has no base effort from the route — the route's effort was
  // for a different tier — so start from the bottom and let the floors lift it.
  const baseIdx = modelFloored ? 0 : Math.max(0, ranked.indexOf(route.effort));
  // Clamp rather than error: a kind that pushes past the top means 'as much as
  // this model has', which is a real answer, not a failed lookup.
  const idx = Math.min(ranked.length - 1, Math.max(0, baseIdx + delta));

  // Consequence EFFORT floor, applied after the kind delta so it cannot be
  // undercut. Difficulty and consequence are close to orthogonal: without this
  // the -1 for mechanical work would reduce thinking on exactly the change
  // least able to absorb a mistake.
  let finalIdx = idx;
  if (cons.effortFloor) {
    const floorIdx = ranked.indexOf(cons.effortFloor);
    if (floorIdx > finalIdx) finalIdx = floorIdx;
  }
  // Tier effort floor (`tiers.<alias>.minEffort`, haiku: medium). Applied last so the
  // kind delta cannot undercut it: Anthropic advises against low on Haiku 5.5 for agent
  // work. Grid only; an explicit trial or profile row names its own effort.
  let tierFloorRaised = false;
  if (tier.minEffort) {
    const tierFloorIdx = ranked.indexOf(tier.minEffort);
    if (tierFloorIdx > finalIdx) { finalIdx = tierFloorIdx; tierFloorRaised = true; }
  }
  const effortFinal = ranked[finalIdx];
  if (finalIdx > idx && floors) floors.push({ floor: tierFloorRaised ? `${model}-min-effort` : floorLabel, raised: `effort ${ranked[idx]} -> ${effortFinal}`, within: 'grid' });

  const moved = idx - baseIdx;
  const why = moved === 0
    ? `${kind} work needs no adjustment`
    : `${kind} work shifts effort ${moved > 0 ? 'up' : 'down'} ${Math.abs(moved)}`;
  const floored = finalIdx > idx ? (tierFloorRaised ? `; ${model} never runs below ${effortFinal}` : `; ${consequence} consequence raises the floor to ${effortFinal}`) : '';
  return {
    model,
    effort: effortFinal,
    rationale: `weight ${weight} routes to ${routeLabel}${lifted}; ${why}${floored} -> ${model}/${effortFinal}`,
  };
}
// ---------------------------------------------------------------------------
// resolveRoute() — THE routing resolver (docs/adr/0003-per-user-routing-
// profiles.md §1-§2). Every reader of "what does this task route to" goes
// through it: scripts/recommend.mjs, scripts/evaluate.mjs,
// hooks/spawn-guard.mjs, scripts/routing-table.mjs and scripts/detect.mjs.
// NOTHING ELSE reads `taskTypes.<type>.override` (tests/route-readers.test.mjs
// greps the plugin source and fails on any other reader), so a trial is
// honoured, floored and explained identically wherever the table is consulted.
//
// Layer stack, highest first, for a TYPE resolved as-is:
//   1. profile — a per-user routing-profile row (<stateRoot>/config/
//      routing-profile.json; format in hooks/lib/routing-profile.mjs). It
//      applies when its state is trial or adopted, it is not hard-stale, it
//      breaks none of F1-F4, and the routing_profile option is on (the kill
//      switch: off means the file is not even read). A file that fails to
//      parse or validate, or carries a higher major schemaVersion, is
//      ignored AS A WHOLE and the shipped table answers (fail open); the
//      failure is returned as profileStatus/profileError and recorded in
//      state/routing-profile-invalid.json for the scout.
//   2. trial   — the shipped ROUTING TRIAL (`taskTypes.<type>.override`).
//   3. grid    — effortFor(weight, kind, consequence), or reviewer parity for
//      a parity-sized type when a writer is supplied.
// An explicit weight/kind/consequence that DEPARTS from the named type's
// preset answers a different question, so it skips layers 1-2 and goes
// straight to the grid (taskTypesNote). One that EQUALS the preset is not a
// departure: it restates the type and keeps layers 1-2 (listed in
// matchesPreset).
//
// Floors, applied AFTER whichever layer won (ADR §1 table). Before this, a
// trial override returned before effortFor() ran, so no consequence floor
// ever applied to it:
//   F1  critical consequence: model >= the consequence's modelFloor (opus),
//       effort >= its effortFloor (xhigh). Inviolable.
//   F2  fable — and any premium tier ranked at or above fable — is never a
//       destination: a layer-1/2 candidate naming one is skipped. Inviolable.
//   F3  reviewer parity: the reviewer starts at the writer's model and
//       effort; effort may exceed the writer's but not drop below it. F1
//       then raises and F2 caps it (see "Reviewer parity" below). Inviolable.
//   F4  availability: a layer-1/2 candidate's alias must be available (not
//       retired) and must accept the named effort, or it is skipped. The
//       build half of F4 (aliasResolution.minClaudeCodeVersion) needs the
//       CALLING session's build, which only the spawn guard can read, so it
//       stays there (SPAWNING RULE 2).
//   F5  elevated consequence effort floor (config/model-tiers.json's
//       consequence.elevated.effortFloor — high). Soft: a PROFILE ROW *or a
//       shipped TRIAL override* may waive it with waivesFloor: "elevated",
//       honoured ONLY when the row's/override's source is operator-observed
//       (result.waiver; explain always prints it). The waiver is per-row: it
//       applies only to the type carrying it, never to the floor generally —
//       a grid-path elevated route, any other declared CONSEQUENCE: elevated,
//       and every other trial row still floor to high. As of the 0.29.2
//       "effort" architecture decision (reviewed 2026-09-30), only
//       integration's trial override carries this waiver (opus/medium,
//       operator first-hand evidence) — see tests/architecture-floor-diff.
//       test.mjs for the differential proof that no other route moved. The
//       waiver never touches F1.
//   F6  architecture-class effort floor: a task type flagged
//       `architectureClass: true` (integration, large-refactor, novel-design,
//       critical-change, or any local type carrying the flag) never resolves
//       to opus/low, regardless of layer. Inviolable and NOT waivable by F5's
//       waivesFloor — architecture work needs sustained reasoning even when
//       an elevated-consequence waiver is in play (integration's own F5
//       waiver only reaches medium, never low). Currently unreachable via the
//       shipped trial/grid (F1/F5 already keep every shipped architecture-
//       class type at or above medium), so it fires today only as a backstop
//       against a future config mistake (e.g. a new consequence with a model
//       floor but no matching effort floor) — see
//       tests/architecture-floor.test.mjs. A profile row is refused outright
//       at profileRowRefusal() rather than silently floored (operator
//       decision 2026-09-24: refuse at validation, not waive-and-raise), so
//       this floor's raise path only ever fires for the trial/grid layers.
// A profile row that breaks F1-F4 or F6 is refused by the writer
// (scripts/lib/routing-profile-store.mjs) and ignored here, for a file
// edited by hand; both go through profileRowRefusal().
// Every raise is recorded in floorsApplied — including the ones effortFor()
// makes inside the grid when the grid wins (marked `within: 'grid'`); every
// candidate that could not run as written is recorded in skipped.
//
// Reviewer parity (code-review with a writer; operator-decided 2026-09-24,
// replacing slice 1's F3-only path): the reviewer's model is the writer's
// model raised to F1's model floor when the consequence is critical, and its
// effort the writer's raised to F1's effort floor — so a critical review is
// never sized below opus/xhigh because its writer was. F2 then caps the
// result: fable is never a destination, so a fable writer's reviewer is the
// highest tier that is one (opus), which still demands a WARRANT. F4: a
// writer model that is not in the tier table gets no route (never a silent
// pass-through), a retired one its staged replacement, and an unavailable
// one with no replacement no route. F5 (elevated) is not applied to parity:
// the rule names F1 only.
//
// `now` pins the calendar (Date, ISO string or epoch ms) for the tier
// retirement date; omitted, it is the real clock. `profile: false` skips
// layer 1 outright — for renderers of the SHIPPED table (routing-table.mjs,
// whose output is committed as docs/ROUTING.md and must not pick up one
// machine's profile).
//
// Returns (ADR §2 shape, plus what the callers need):
//   { model, effort, cacheTtl, layer, profileRevision, profileStatus,
//     profileError, source, state, provenance, floorsApplied, skipped, stale,
//     waiver, rationale, type, typeKnown, typeOrigin, weight, kind,
//     consequence, departures, matchesPreset, stack, trial }
// profileStatus: absent | ok | invalid | off | unused. profileRevision is the
// loaded profile's revision when it is ok, else null.
// `model` is '' (and layer null) when no route could be resolved: weight
// missing, non-numeric, outside 1-5 or naming no routing row (2.5), or a
// parity type with no writer.
// `trial` is the old resolveExpected() trial metadata — non-null exactly when
// the trial layer won.

// --- Rollout schedule -----------------------------------------------------
// A change in the operator's own config (a routing-profile row, a standing
// rule, the reviewer effort cap) can carry `activeFrom`: the moment it takes
// effect, read at DECISION time, so nothing has to flip it by hand or on a
// schedule. The value is either an ISO-8601 UTC timestamp ("2026-10-11T08:00:00Z")
// or a CHANGE ID looked up in <stateRoot>/rollout.json, one shared schedule
// whose format is {"<change-id>": "<ISO-8601 UTC timestamp>"}. Several changes
// then roll out on a staggered schedule that lives in one file the operator
// (and the scout's daily checkup) can read. A timestamp is UTC: "Z", an offset,
// or no zone at all (read as UTC, the same as the context-ceiling hook's reader
// of this same file in lib/context-ceiling.mjs); an impossible date such as
// 2026-02-31 does not parse. A change id the file does not name, a file that is
// missing or unreadable, or a timestamp that does not parse reads as NOT YET
// ACTIVE, so a typo or a deleted schedule leaves today's behaviour in place
// rather than switching a change on early. No `activeFrom` at all means
// active, so existing config is unchanged. AGENT_COMPANION_FAKE_NOW moves the
// clock when no `now` is passed (tests and sandbox before/after runs).
export function rolloutPath() {
  // config/ when it holds the file, else the old top-level place (also when neither exists: a reader finds nothing
  // either way, and the path stays what it always was).
  const inConfig = configFilePath('rollout.json');
  return existsSync(inConfig) ? inConfig : join(stateRootPath(), 'rollout.json');
}
const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i;
// ms since epoch for a rollout timestamp, or null when it is not one.
function parseRolloutTime(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  const m = ISO_UTC.exec(s);
  if (!m) return null;
  const [, Y, Mo, D, h, mi, sec, zone] = m;
  const day = new Date(Date.UTC(+Y, +Mo - 1, +D));
  if (day.getUTCFullYear() !== +Y || day.getUTCMonth() !== +Mo - 1 || day.getUTCDate() !== +D) return null;
  if (+h > 23 || +mi > 59 || (sec !== undefined && +sec > 59)) return null;
  const ms = Date.parse(zone ? s : `${s}Z`);
  return Number.isNaN(ms) ? null : ms;
}
let _rollout = { key: '', table: {} };
// The schedule as {id: ms}, only entries whose value is a valid timestamp.
// Never throws; cached per (mtime, size).
export function rolloutTable() {
  const file = rolloutPath();
  try {
    const st = statSync(file);
    const key = `${file}|${st.mtimeMs}|${st.size}`;
    if (_rollout.key === key) return _rollout.table;
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    const table = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [id, v] of Object.entries(raw)) {
        const ms = parseRolloutTime(v);
        if (ms !== null) table[id] = ms;
      }
    }
    _rollout = { key, table };
    return table;
  } catch {
    return {};
  }
}
// The moment `spec` (a timestamp or a change id) takes effect, as ms, or null
// when it cannot be resolved.
export function rolloutStartMs(spec) {
  if (typeof spec !== 'string' || !spec.trim()) return null;
  const s = spec.trim();
  const direct = parseRolloutTime(s);
  if (direct !== null) return direct;
  if (Object.prototype.hasOwnProperty.call(rolloutTable(), s)) return rolloutTable()[s];
  return null;
}
// True when `spec` has been reached at `now` (Date, ISO string or epoch ms;
// the real clock, or AGENT_COMPANION_FAKE_NOW, when omitted). An absent spec
// (undefined, null, '') is active; a present one that cannot be resolved is not.
export function rolloutActive(spec, now) {
  if (spec === undefined || spec === null || spec === '') return true;
  const ms = rolloutStartMs(spec);
  if (ms === null) return false;
  let at = now;
  if ((at === undefined || at === null) && process.env.AGENT_COMPANION_FAKE_NOW) at = process.env.AGENT_COMPANION_FAKE_NOW;
  return clockDate(at).getTime() >= ms;
}

// --- Layer 1: the per-user routing profile --------------------------------
// Paths computed WITHOUT creating directories: this runs on every Agent
// spawn, and with no profile present the whole cost must stay one stat().
const hasOwn = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const isPlainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// stateRootPath() (the side-effect-free state root) is the exported one
// defined beside stateRoot() below; hoisted, so usable here.
export function routingProfilePath() {
  return join(stateRootPath(), 'config', PROFILE_FILE);
}
export function routingProfileInvalidMarkerPath() {
  return join(stateRootPath(), 'state', INVALID_MARKER_FILE);
}

// The marker the scout's routing_profile_invalid signal (slice 4) reads:
// present exactly while the last read of the profile failed. It names the
// failure class and the fields at fault, never a value from the file. Written
// once per distinct (reason, mtime, size), removed when the file is valid or
// gone or the routing_profile switch is off; memoised per process so a caller resolving many types pays it once.
let _markerSynced = '';
function syncInvalidMarker(res) {
  const key = `${res.status}|${res.reason || ''}|${res.mtimeMs ?? ''}|${res.size ?? ''}`;
  if (key === _markerSynced) return;
  _markerSynced = key;
  const marker = routingProfileInvalidMarkerPath();
  try {
    if (res.status === 'invalid') {
      let cur = null;
      try { cur = JSON.parse(readFileSync(marker, 'utf8')); } catch { /* absent */ }
      if (cur && cur.reason === res.reason && cur.mtimeMs === (res.mtimeMs ?? null) && cur.size === (res.size ?? null)) return;
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, JSON.stringify({
        signal: 'routing_profile_invalid',
        at: new Date().toISOString(),
        reason: res.reason,
        errors: (res.errors || []).slice(0, 5),
        mtimeMs: res.mtimeMs ?? null,
        size: res.size ?? null,
      }) + '\n');
    } else if (existsSync(marker)) {
      unlinkSync(marker);
    }
  } catch { /* fail open: the marker is a signal, never a precondition */ }
}

// The profile as the resolver sees it. NEVER throws. status:
//   unused  — the caller asked for the shipped table only (profile: false)
//   off     — the routing_profile option (kill switch) is off; the file is
//             not read, so nothing in it can matter
//   absent  — no file
//   invalid — unparseable, fails the schema, or a higher major schemaVersion
//   ok      — { profile, revision }
export function routingProfileState({ use = true } = {}) {
  if (!use) return { status: 'unused', profile: null, revision: null };
  let on = true;
  try { on = opt('routing_profile', true); } catch { on = true; }
  if (!on) {
    // Off: nothing in the file can matter, so a marker left by an earlier
    // failed read would be a stale signal to the scout (S2 review P6).
    syncInvalidMarker({ status: 'off' });
    return { status: 'off', profile: null, revision: null };
  }
  try {
    const res = readProfile(routingProfilePath());
    syncInvalidMarker(res);
    if (res.status === 'ok') return { status: 'ok', profile: res.profile, revision: res.profile.revision };
    if (res.status === 'invalid') {
      return { status: 'invalid', profile: null, revision: null, reason: res.reason, errors: res.errors || [] };
    }
    return { status: 'absent', profile: null, revision: null };
  } catch {
    return { status: 'invalid', profile: null, revision: null, reason: 'error', errors: ['the profile reader failed'] };
  }
}

// A user-local task type (ADR §5): the shipped preset shape, checked against
// the table's own kinds and consequences. A parity-sized local type is not
// supported in this slice.
function localTypeErrors(def, cfg) {
  const e = typeShapeErrors(def);
  if (!e.length) {
    if (!hasOwn(cfg.taskKinds, def.kind)) e.push(`kind '${def.kind}' is not a task kind in the routing table`);
    if (!hasOwn(cfg.consequence, def.consequence)) e.push(`consequence '${def.consequence}' is not a consequence level in the routing table`);
  }
  return e;
}

// `TYPE: <name>` resolution: SHIPPED types first, then the profile's local
// `types` (only while the profile is on and valid). Returns
// { def, origin: 'shipped' | 'local' } or null. A local definition is
// returned as its preset fields (plus `architectureClass`, F6's trigger)
// only — a local type can never carry a shipped trial.
export function taskTypeDef(name, { profile = true, state } = {}) {
  if (!name) return null;
  const cfg = modelTiers();
  if (hasOwn(cfg.taskTypes, name) && isPlainObj(cfg.taskTypes[name])) return { def: cfg.taskTypes[name], origin: 'shipped' };
  const st = state || routingProfileState({ use: profile });
  const local = st.profile && hasOwn(st.profile.types, name) ? st.profile.types[name] : null;
  if (local && !localTypeErrors(local, cfg).length) {
    return {
      def: {
        weight: local.weight, kind: local.kind, consequence: local.consequence, summary: typeof local.summary === 'string' ? local.summary : '',
        // F6's trigger rides through, so a local type the operator classes as
        // architecture is held to the same opus/low refusal as a shipped one.
        ...(local.architectureClass === true ? { architectureClass: true } : {}),
      },
      origin: 'local',
    };
  }
  return null;
}

// Every resolvable type name: shipped, then valid local ones not shadowed by
// a shipped type of the same name.
export function taskTypeNames({ profile = true, state } = {}) {
  const cfg = modelTiers();
  const names = Object.keys(cfg.taskTypes || {});
  const st = state || routingProfileState({ use: profile });
  for (const [n, def] of Object.entries((st.profile && st.profile.types) || {})) {
    if (!hasOwn(cfg.taskTypes, n) && !localTypeErrors(def, cfg).length) names.push(n);
  }
  return names;
}

// The alias table (config taskTypeAliases): alias -> type, valid entries only.
// An alias whose target is not a known type, or whose name is itself a shipped
// or local type, is ignored: an alias is another spelling, never a new route.
function validAliases({ profile = true, state } = {}) {
  const cfg = modelTiers();
  const raw = cfg.taskTypeAliases;
  if (!isPlainObj(raw)) return {};
  const known = new Set(taskTypeNames({ profile, state }));
  const out = {};
  for (const [a, target] of Object.entries(raw)) {
    if (typeof target === 'string' && known.has(target) && !known.has(a)) out[a] = target;
  }
  return out;
}

// `TYPE: <name>` canonical form, shared by recommend.mjs and the spawn
// guard. Returns { name, via } with via 'shipped' | 'local' | 'alias', or null
// when the name is no type and no alias. Order: a shipped type wins, then a
// valid local type, then an alias.
export function canonicalTaskType(name, { profile = true, state } = {}) {
  if (!name || typeof name !== 'string') return null;
  const n = name.toLowerCase();
  const def = taskTypeDef(n, { profile, state });
  if (def) return { name: n, via: def.origin };
  const al = validAliases({ profile, state });
  if (hasOwn(al, n)) return { name: al[n], via: 'alias' };
  return null;
}

// The one sentence every unknown-TYPE message uses.
export function unknownTypeHint(name, { profile = true, state } = {}) {
  const al = Object.entries(validAliases({ profile, state })).map(([a, t]) => `${a} -> ${t}`);
  return `"${name}" is not a task type. Valid types: ${taskTypeNames({ profile, state }).join(', ')}.` +
    (al.length ? ` Aliases: ${al.join(', ')}.` : '') +
    ' TYPE is the task kind, ROLE is the deliverable.';
}

// THE row check, shared by the writer (mode 'write': refuse) and the
// resolver (mode 'read': ignore). Returns '' when the row can run as
// written, else the reason. `typeDef` is the resolved preset (shipped or
// local) or null; `consequence` the resolved consequence (defaults to the
// preset's). Order: shape, type existence, F3 (parity rows), alias, F2, F4
// (availability, effort), F1, then — write only — F5 and waiver rules.
export function profileRowRefusal(type, row, { typeDef = null, consequence, now, mode = 'read' } = {}) {
  const cfg = modelTiers();
  const shape = rowShapeErrors(row);
  if (shape.length) return `invalid row: ${shape.join('; ')}`;
  if (!typeDef) return `hard-stale: task type '${type}' exists in neither the shipped table nor the profile's types`;
  const model = row.model ?? null;
  const effort = row.effort ?? '';
  if (typeDef.weight === 'parity') {
    if (model) return `F3: a ${type} row may set only a minimum effort, never a model (reviewer parity: the model is sized to the writer)`;
    if (!effort || !classifyEffort(effort).known) return `F3: a ${type} row must name a known minimum effort`;
    if (row.waivesFloor) return `F5: waivesFloor does not apply to a parity-sized type`;
    return '';
  }
  if (!model) return `invalid row: a ${type} row must name a model`;
  // F2 and F4, the same checks the trial layer gets; an F4 failure means the
  // row cannot run as written, i.e. it is hard-stale (ADR §2).
  const cand = candidateRefusal(model, effort, now);
  if (cand) return cand.startsWith('F4:') ? `hard-stale (F4):${cand.slice(3)}` : cand;
  let c = consequence ?? typeDef.consequence ?? 'routine';
  if (c === 'inherit') c = 'routine';
  if (c === 'critical') {
    const cons = (cfg.consequence || {}).critical || {};
    if (cons.modelFloor && tierRank(cons.modelFloor) > tierRank(model)) {
      return `F1: critical consequence needs at least ${cons.modelFloor}; the row names ${model}`;
    }
    if (cons.effortFloor && raiseEffort(model, effort, cons.effortFloor) !== effort) {
      return `F1: critical consequence needs effort at least ${cons.effortFloor}; the row names ${effort || '(none)'}`;
    }
  }
  // F6: architecture-class task types (integration, large-refactor,
  // novel-design, critical-change, or any local type carrying
  // `architectureClass: true`) never route to opus/low, in EITHER mode —
  // unlike F5 this is refused outright, never waivable, so a profile row
  // cannot use waivesFloor to reach opus/low on architecture work (operator
  // decision 2026-09-24: refuse at profile validation, don't silently raise).
  if (isArchitectureClass(typeDef) && classifyModel(model).alias === 'opus' && classifyEffort(effort).level === 'low') {
    return `F6: architecture-class task type '${type}' may never route to opus/low; name at least opus/medium (or leave the row unset to use the shipped trial/grid)`;
  }
  // F5 on a model that takes no effort parameter (haiku): no effort can be
  // raised to the elevated floor, so the row counts as BELOW it (S2 review
  // P2), not as meeting it. The writer requires the waiver; the reader skips
  // the row unless it carries an honoured one (operator-observed).
  const elevatedFloor = ((cfg.consequence || {}).elevated || {}).effortFloor;
  const noEffortBelowFloor = c === 'elevated' && !!elevatedFloor && !rankedEffortsFor(model).length;
  const waiverHonoured = row.waivesFloor === 'elevated' && row.source === 'operator-observed';
  if (mode === 'write') {
    if (row.waivesFloor === 'elevated' && row.source !== 'operator-observed') {
      return `F5: waivesFloor "elevated" is honoured only on an operator-observed row (this row's source is ${row.source})`;
    }
    if (row.waivesFloor === 'elevated' && c !== 'elevated') return `F5: nothing to waive — ${type} is not elevated consequence`;
    const waiveHint = row.source === 'operator-observed' ? 'pass --waive-floor elevated to waive it on this row' : 'only an operator-observed row may waive it';
    if (noEffortBelowFloor && !row.waivesFloor) {
      return `F5: ${model} takes no effort parameter, so it cannot meet the elevated floor (${elevatedFloor}); ${waiveHint}`;
    }
    if (c === 'elevated' && !row.waivesFloor && elevatedFloor && raiseEffort(model, effort, elevatedFloor) !== effort) {
      return `F5: effort '${effort || '(none)'}' is below the elevated floor (${elevatedFloor}); ${waiveHint}`;
    }
  } else if (noEffortBelowFloor && !waiverHonoured) {
    return `F5: ${model} takes no effort parameter, so it cannot meet the elevated floor (${elevatedFloor}); ` +
      'the row applies only with an honoured waiver (waivesFloor "elevated" on an operator-observed row)';
  }
  return '';
}

// F5 waiver status for a winning row: null when the row requests none.
function waiverFor(row, consequence) {
  if (!row || row.waivesFloor !== 'elevated') return null;
  const honored = row.source === 'operator-observed';
  return {
    floor: 'elevated',
    honored,
    applies: consequence === 'elevated',
    reason: honored
      ? 'operator-observed row waives the elevated effort floor (F5)'
      : `waiver ignored: source ${row.source} is not operator-observed, so F5 applies`,
  };
}

// Soft-stale reasons (ADR §2) — a SEAM for slice 4 (maxAgeDays, reviewBy
// passed, alias generation change, aliasFloor, typeDefSha, basedOn). A
// soft-stale row still applies; this only flags it.
function profileRowStale(/* row, { typeDef, profile, now } */) {
  return [];
}

function profileLayer({ type, state, typeDef, consequence, now }) {
  const base = { row: null, revision: state.status === 'ok' ? state.revision : null, refusal: '' };
  if (state.status === 'unused') return { ...base, status: 'unused', note: 'not consulted (shipped table requested)' };
  if (state.status === 'off') return { ...base, status: 'off', note: 'routing_profile is off: shipped table only' };
  if (state.status === 'invalid') {
    return { ...base, status: 'invalid', note: `profile ignored as a whole (${state.reason}: ${(state.errors || [])[0] || 'invalid'}); shipped table used` };
  }
  if (state.status !== 'ok') return { ...base, status: 'absent', note: 'no routing profile' };
  const rows = state.profile.rows || {};
  if (!type || !hasOwn(rows, type)) return { ...base, status: 'absent', note: `profile rev ${state.revision} has no row for ${type || 'this task'}` };
  // A hand-edited effort is matched case-insensitively everywhere, so it is
  // also USED lower-cased ("HIGH" runs as high), never verbatim (S2 review P4).
  const stored = rows[type];
  // A scheduled row (`activeFrom` + `after`): the row as stored is the
  // behaviour until `activeFrom` is reached (see "Rollout schedule"), and
  // `after` is laid over it from then on. An older reader ignores both keys,
  // so it never switches early.
  const scheduled = isPlainObj(stored) && stored.activeFrom !== undefined;
  const reached = scheduled ? rolloutActive(stored.activeFrom, now) : true;
  // A scheduled row with no `after` is a row that does not exist yet.
  if (scheduled && !isPlainObj(stored.after) && !reached) {
    return { ...base, status: 'absent', note: `profile rev ${state.revision} row for ${type} starts at ${stored.activeFrom}; not yet active` };
  }
  const lower = (r) => (isPlainObj(r) && typeof r.effort === 'string' && r.effort !== r.effort.toLowerCase()
    ? { ...r, effort: r.effort.toLowerCase() }
    : r);
  const judge = (r) => {
    if (isPlainObj(r) && r.state === 'retired') return { row: r, status: 'retired', refusal: '', note: `row retired (profile rev ${state.revision})` };
    const refusal = profileRowRefusal(type, r, { typeDef, consequence, now, mode: 'read' });
    return { row: r, status: refusal ? 'refused' : 'eligible', refusal, note: '' };
  };
  if (scheduled && reached && isPlainObj(stored.after)) {
    // `activeFrom` and `after` themselves are never overlaid. An overlay that
    // makes the row unusable (a model the table refuses, a bad effort, a
    // retired state) is not allowed to swap the route: the stored row stays
    // and the note says why.
    const merged = judge(lower({ ...stored, ...stored.after, activeFrom: stored.activeFrom, after: stored.after }));
    // (A scheduled `state: "retired"` is a deliberate retirement and applies.)
    if (merged.status !== 'refused') return { ...base, ...merged };
    const kept = judge(lower(stored));
    return { ...base, ...kept, note: `scheduled overlay (after) not applied: ${merged.refusal}; the stored row was used` };
  }
  return { ...base, ...judge(lower(stored)) };
}

function routeLabelOf(model, effort) {
  return `${model}${effort ? '/' + effort : ''}`;
}

function floorText(f) {
  return `${f.floor} ${f.raised || f.capped || `waived: ${f.waived}`}`;
}

// F6's trigger: a type definition (shipped or local) flagged
// `architectureClass: true` — integration, large-refactor, novel-design and
// critical-change ship with it; a local profile type may carry it too, which
// is how "any other type the plugin classes as architecture" is expressed as
// data rather than a hardcoded name list.
function isArchitectureClass(typeDef) {
  return !!(typeDef && typeDef.architectureClass);
}

// F2's set: fable, plus any premium tier ranked at or above it.
function neverDestination(model) {
  const cfg = modelTiers();
  const c = classifyModel(model);
  if (!c.known) return false;
  if (c.alias === 'fable') return true;
  const fableRank = (cfg.tiers || {}).fable?.rank;
  return typeof fableRank === 'number' && c.premium && c.rank >= fableRank;
}

// F2 + F4 for a layer-1/2 candidate: the reason it cannot run as written,
// or '' when it can.
// Shared by the trial layer and profile rows (profileRowRefusal). A layer-1/2
// candidate must name a tier ALIAS the table knows: isModelAvailable() and
// effortSupported() both answer "fine" for a model they cannot classify
// (they flag unknowns elsewhere rather than block), so without this check a
// row naming "gpt-x/high" would win. A model that takes an effort must be
// given one — an empty effort would run at whatever the session has.
function candidateRefusal(model, effort, now) {
  const cfg = modelTiers();
  if (!model) return 'names no model';
  if (!hasOwn(cfg.tiers, model)) return `F4: '${model}' is not a tier alias in the routing table (name the alias, never a dated model id)`;
  if (neverDestination(model)) return `F2: ${model} is never a routing destination (it needs a warrant)`;
  if (!isModelAvailable(model, now)) return `F4: ${model} is unavailable or retired`;
  const list = Array.isArray(cfg.tiers[model].efforts) ? cfg.tiers[model].efforts : null;
  if (list && list.length && !effort) return `F4: ${model} takes an effort parameter; none is named`;
  const sup = effortSupported(model, effort);
  if (!sup.ok) return `F4: effort '${effort}' unsupported by ${model} (${sup.reason})`;
  return '';
}

function rankedEffortsFor(model) {
  const cfg = modelTiers();
  const alias = classifyModel(model).alias || model;
  const supported = Array.isArray((cfg.tiers || {})[alias]?.efforts) ? cfg.tiers[alias].efforts : [];
  return Object.entries(cfg.efforts || {})
    .sort((a, b) => (a[1].rank ?? 0) - (b[1].rank ?? 0))
    .map(([name]) => name)
    .filter((name) => supported.includes(name));
}

// Raise `effort` to at least `floor`, within what `model` accepts. A model
// that takes no effort parameter (haiku) is left at '' — asking it for more
// thinking sets a parameter it does not take (the same clamp effortFor()
// applies), so no floor can be expressed there.
function raiseEffort(model, effort, floor) {
  const ranked = rankedEffortsFor(model);
  if (!ranked.length || !floor) return effort;
  const floorIdx = ranked.indexOf(floor);
  if (floorIdx < 0) return effort;
  const cur = effort ? ranked.indexOf(effort) : -1;
  return cur >= floorIdx ? effort : ranked[floorIdx];
}

const FLOOR_FOR_CONSEQUENCE = { critical: 'F1', elevated: 'F5' };

// The highest-ranked available tier that is not an F2 never-destination.
function bestDestination() {
  const cfg = modelTiers();
  return Object.entries(cfg.tiers || {})
    .filter(([alias, spec]) => spec.available !== false && !neverDestination(alias))
    .sort((a, b) => (b[1].rank ?? 0) - (a[1].rank ?? 0))[0]?.[0] || null;
}

// Move to `model`, keeping the effort if the new model takes it, else its
// lowest (or none, for a model that takes no effort parameter).
function effortOn(model, effort) {
  const ranked = rankedEffortsFor(model);
  if (!ranked.length) return '';
  return ranked.includes(effort) ? effort : ranked[0];
}

// The operator's exception to "a reviewer's effort may exceed its writer's,
// never drop" (config `reviewerEffortCap`, empty as shipped; a user layer
// file sets it): { "<model alias>": { effort, activeFrom?, exceptWriterTypes? } }.
// A NON-critical review on that model runs at most at `effort` even when its
// writer ran higher (a cap only lowers; it never raises a lower writer's
// effort). `activeFrom` schedules it (see "Rollout schedule");
// `exceptWriterTypes` names writer task types whose reviews keep full parity
// (novel-design, say), matched against `writerType`, which the caller passes
// only when it knows the writer's declared type. Returns { effort } or null.
function reviewerEffortCapFor(model, effort, { writerType = null, now } = {}) {
  const caps = modelTiers().reviewerEffortCap;
  if (!isPlainObj(caps) || !effort) return null;
  const alias = classifyModel(model).alias;
  const cap = alias && isPlainObj(caps[alias]) ? caps[alias] : null;
  if (!cap || !rolloutActive(cap.activeFrom, now)) return null;
  const to = classifyEffort(cap.effort);
  const cur = classifyEffort(effort);
  if (!to.known || !cur.known || cur.rank <= to.rank || !rankedEffortsFor(model).includes(to.level)) return null;
  if (writerType && Array.isArray(cap.exceptWriterTypes) && cap.exceptWriterTypes.includes(writerType)) return null;
  return { effort: to.level };
}

// The operator's other exception to effort parity, the mirror of the cap
// (config `reviewerEffortFloor`, empty as shipped; a user layer file sets it):
// { "<model alias>": { effort, activeFrom?, exceptWriterTypes? } }. A review
// on that model, other than a critical one (F1 sizes those), runs at LEAST at
// `effort` even when its writer ran lower (a floor only raises; it never
// lowers a higher writer's effort). Same
// scheduling and writer-type exceptions as the cap. Returns { effort } or null.
function reviewerEffortFloorFor(model, effort, { writerType = null, now } = {}) {
  const floors = modelTiers().reviewerEffortFloor;
  if (!isPlainObj(floors)) return null;
  const alias = classifyModel(model).alias;
  const fl = alias && isPlainObj(floors[alias]) ? floors[alias] : null;
  if (!fl || !rolloutActive(fl.activeFrom, now)) return null;
  const to = classifyEffort(fl.effort);
  // A writer whose effort is not stated counts as below the floor (the model
  // must take the floor's effort, which rules out one that takes none).
  const cur = effort ? classifyEffort(effort) : { known: true, rank: -1 };
  if (!to.known || !cur.known || cur.rank >= to.rank || !rankedEffortsFor(model).includes(to.level)) return null;
  if (writerType && Array.isArray(fl.exceptWriterTypes) && fl.exceptWriterTypes.includes(writerType)) return null;
  return { effort: to.level };
}

// Reviewer parity (see the banner): F3, then F4, F2 and F1, in that order.
// Returns { model, effort, floorsApplied } or { refusal } when no reviewer
// can be sized.
function parityFloors(r, { consequence, writer, now, writerType = null }) {
  const cfg = modelTiers();
  const floorsApplied = [];
  const wm = String(writer.model || '');
  const we = writer.effort || '';
  // F3: the candidate is the writer; effort may exceed it, never drop.
  let { model, effort } = r;
  if (model !== wm) {
    floorsApplied.push({ floor: 'F3', raised: `model ${model} -> ${wm} (starts at the writer)` });
    model = wm;
  }
  if (we && classifyEffort(we).known) {
    const cur = classifyEffort(effort);
    if (!effort || (cur.known && cur.rank < classifyEffort(we).rank)) {
      floorsApplied.push({ floor: 'F3', raised: `effort ${effort || '(none)'} -> ${we} (may not drop below the writer)` });
      effort = we;
    }
  }

  // F4: the writer's model must be a known tier the reviewer can run on.
  const cls = classifyModel(wm);
  if (!wm || !cls.known) {
    return { refusal: `F4: writer model "${wm}" is not in the tier table, so a reviewer cannot be sized to it — pass the writer as a known model (see recommend.mjs --list)` };
  }
  if (!isModelAvailable(wm, now)) {
    const ret = retirement(cls.alias, now);
    if (!(ret && ret.retired && ret.replacement)) {
      return { refusal: `F4: writer model ${wm} is unavailable and has no staged replacement to review on` };
    }
    const to = ret.replacement.model;
    floorsApplied.push({ floor: 'F4', raised: `model ${model} -> ${to} (${cls.alias} retired${ret.retiresAfter ? ` after ${ret.retiresAfter}` : ''}; its staged replacement stands in)` });
    model = to;
    effort = effortOn(model, effort || ret.replacement.effort || '');
  }

  // F4 (effort): the reviewer's effort must be one its model accepts. An
  // effort that is no effort level at all is refused, never passed through;
  // on a model that takes no effort parameter (haiku) it is dropped; one the
  // model does not accept is raised to the next level it does (a reviewer
  // may exceed, never drop).
  if (effort) {
    const ce = classifyEffort(effort);
    if (!ce.known) {
      return { refusal: `F4: writer effort "${effort}" is not an effort level (${Object.keys(cfg.efforts || {}).join(', ')}), so a reviewer cannot be sized to it` };
    }
    effort = ce.level; // "HIGH" is high
    const ranked = rankedEffortsFor(model);
    if (!ranked.length) {
      floorsApplied.push({ floor: 'F4', capped: `effort ${effort} -> (none) (${classifyModel(model).alias || model} takes no effort parameter)` });
      effort = '';
    } else if (!ranked.includes(effort)) {
      const up = ranked.find((e) => classifyEffort(e).rank >= ce.rank);
      if (!up) return { refusal: `F4: ${model} accepts no effort at or above the writer's ${effort}` };
      floorsApplied.push({ floor: 'F4', raised: `effort ${effort} -> ${up} (${model} does not accept ${effort})` });
      effort = up;
    }
  }

  // F2: never a destination. Cap to the best tier that is one; the answer is
  // still a premium tier, so a warrant is still demanded.
  if (neverDestination(model)) {
    const best = bestDestination();
    if (best) {
      floorsApplied.push({ floor: 'F2', capped: `model ${model} -> ${best} (${classifyModel(model).alias || model} is never a routing destination; reviewing on it needs its own WARRANT)` });
      model = best;
      effort = effort ? effortOn(model, effort) : '';
    }
  }

  // The operator's exception to effort parity (config `reviewerEffortCap`,
  // see reviewerEffortCapFor): a NON-critical review on a capped model runs at
  // the cap even when its writer ran higher. Placed before F1, which then
  // raises a critical review as usual (the cap never applies to one anyway).
  if (consequence !== 'critical') {
    let cap = reviewerEffortCapFor(model, effort, { writerType, now });
    // An elevated change keeps its own effort floor: the cap stops there.
    const elevFloor = consequence === 'elevated' ? (cfg.consequence || {}).elevated?.effortFloor : null;
    if (cap && elevFloor && classifyEffort(elevFloor).known && classifyEffort(cap.effort).rank < classifyEffort(elevFloor).rank) {
      cap = classifyEffort(elevFloor).rank >= classifyEffort(effort).rank ? null : { effort: classifyEffort(elevFloor).level };
    }
    if (cap) {
      floorsApplied.push({ floor: 'F3', capped: `effort ${effort} -> ${cap.effort} (reviewerEffortCap: a non-critical ${classifyModel(model).alias} review runs at most at ${cap.effort}, an exception to effort parity)` });
      effort = cap.effort;
    }
  }

  // The operator's reviewer effort floor (config `reviewerEffortFloor`, see
  // reviewerEffortFloorFor): a review on a floored model runs at least at the
  // floor even when its writer ran lower. NON-critical only, like the cap: a
  // critical review is sized by F1 below (opus at its effort floor), which a
  // floor on a lower model would only restate. Placed after the cap, so a
  // model named in both ends at the floor. Only a model that has an effort.
  if (consequence !== 'critical') {
    const fl = reviewerEffortFloorFor(model, effort, { writerType, now });
    if (fl) {
      floorsApplied.push({ floor: 'F3', raised: `effort ${effort || '(none)'} -> ${fl.effort} (reviewerEffortFloor: a ${classifyModel(model).alias} review runs at least at ${fl.effort}, an exception to effort parity)` });
      effort = fl.effort;
    }
  }

  // Tier effort floor (`tiers.<alias>.minEffort`, haiku: medium), the same floor the
  // plain grid applies: a haiku reviewer never runs below it, even when its writer
  // ran lower. Raises only. After the cap and the reviewer floor, before F1.
  {
    const tierMin = (classifyModel(model).alias && (cfg.tiers || {})[classifyModel(model).alias] || {}).minEffort;
    const rk = rankedEffortsFor(model);
    // A legacy id (claude-haiku-4-5) classifies as the haiku tier but takes no effort.
    const refEntry = classifyReferenceModel(model);
    const takesEffort = !refEntry || (Array.isArray(refEntry.efforts) && refEntry.efforts.length > 0);
    if (tierMin && takesEffort && rk.includes(tierMin) && rk.indexOf(tierMin) > (effort ? rk.indexOf(effort) : -1)) {
      floorsApplied.push({ floor: `${model}-min-effort`, raised: `effort ${effort || '(none)'} -> ${tierMin}; ${model} never runs below ${tierMin}` });
      effort = tierMin;
    }
  }

  // F1: a critical review is at least the critical floor, whatever the writer.
  if (consequence === 'critical') {
    const cons = (cfg.consequence || {}).critical || {};
    if (cons.modelFloor && tierRank(cons.modelFloor) > tierRank(classifyModel(model).alias || model)) {
      floorsApplied.push({ floor: 'F1', raised: `model ${model} -> ${cons.modelFloor}` });
      model = cons.modelFloor;
      const before = effort;
      effort = effortOn(model, effort);
      if (!before) effort = '';
    }
    if (cons.effortFloor) {
      const ranked = rankedEffortsFor(model);
      const fi = ranked.indexOf(cons.effortFloor);
      const ci = effort ? ranked.indexOf(effort) : -1;
      if (fi >= 0 && ci < fi) {
        floorsApplied.push({ floor: 'F1', raised: `effort ${effort || '(none)'} -> ${cons.effortFloor}` });
        effort = cons.effortFloor;
      }
    }
  }
  return { model, effort, floorsApplied };
}

function applyFloors(r, { consequence, parity, writer, waive = null, now, architectureClass = false, writerType = null }) {
  const cfg = modelTiers();
  const floorsApplied = [];
  let { model, effort } = r;

  if (parity) return parityFloors(r, { consequence, writer, now, writerType });

  // F2 on the final answer. Layers 1-2 were already filtered; this only fires
  // if a grid row itself named a never-destination tier, which the shipped
  // table never does ("nothing routes to fable"). Cap to the highest-ranked
  // available tier that is not one.
  if (neverDestination(model)) {
    const best = Object.entries(cfg.tiers || {})
      .filter(([alias, spec]) => spec.available !== false && !neverDestination(alias))
      .sort((a, b) => (b[1].rank ?? 0) - (a[1].rank ?? 0))[0];
    if (best) {
      floorsApplied.push({ floor: 'F2', capped: `model ${model} -> ${best[0]} (never a routing destination)` });
      model = best[0];
      const ranked = rankedEffortsFor(model);
      if (!ranked.length) effort = '';
      else if (!ranked.includes(effort)) effort = ranked[0];
    }
  }

  // F1 / F5: the resolved consequence's model and effort floors.
  const cons = (cfg.consequence || {})[consequence] || {};
  const label = FLOOR_FOR_CONSEQUENCE[consequence] || `consequence:${consequence}`;
  if (cons.modelFloor && tierRank(cons.modelFloor) > tierRank(classifyModel(model).alias || model)) {
    floorsApplied.push({ floor: label, raised: `model ${model} -> ${cons.modelFloor}` });
    model = cons.modelFloor;
    const ranked = rankedEffortsFor(model);
    if (!ranked.length) effort = '';
    else if (!ranked.includes(effort)) effort = ranked[0];
  }
  if (cons.effortFloor) {
    const raised = raiseEffort(model, effort, cons.effortFloor);
    if (raised !== effort) {
      // F5 only — a waiver can never reach F1 (critical is not waivable).
      if (waive === 'elevated' && consequence === 'elevated') {
        floorsApplied.push({ floor: label, waived: `effort ${effort || '(none)'} kept below ${cons.effortFloor} (operator-observed row waives F5)` });
      } else {
        floorsApplied.push({ floor: label, raised: `effort ${effort || '(none)'} -> ${raised}` });
        effort = raised;
      }
    } else if (waive === 'elevated' && consequence === 'elevated' && !rankedEffortsFor(model).length) {
      // A no-effort model is below the floor (P2); an honoured waiver is
      // what lets it run, so it is recorded like any other waived floor.
      floorsApplied.push({ floor: label, waived: `${classifyModel(model).alias || model} takes no effort, kept below ${cons.effortFloor} (operator-observed row waives F5)` });
    }
  }

  // F6: architecture-class task types never resolve to opus/low, whatever
  // consequence produced the answer — inviolable, never waivable (unlike
  // F5). Unreachable via the shipped trial/grid today (F1/F5 already keep
  // every shipped architecture-class type at or above medium); this is a
  // backstop against a future config mistake, e.g. a new consequence naming
  // a model floor with no matching effort floor. A profile row this low is
  // refused outright at profileRowRefusal() before it can ever win, so it
  // never reaches here with model/effort still at opus/low.
  if (architectureClass && classifyModel(model).alias === 'opus' && classifyEffort(effort).level === 'low') {
    const raised = raiseEffort(model, effort, 'medium');
    if (raised !== effort) {
      floorsApplied.push({ floor: 'F6', raised: `effort ${effort} -> ${raised} (architecture-class task type never routes to opus/low)` });
      effort = raised;
    }
  }
  return { model, effort, floorsApplied };
}

export function resolveRoute({
  type = null, weight, kind, consequence,
  weightExplicit = false, kindExplicit = false, consequenceExplicit = false,
  writer = null, now, profile = true, writerType = null,
} = {}) {
  const cfg = modelTiers();
  // Read once per resolution; taskTypeDef() and the profile layer share it.
  const profState = routingProfileState({ use: profile });
  // Shipped types first, then the profile's local `types` (ADR §5).
  const td = type ? taskTypeDef(type, { state: profState }) : null;
  const t = td ? td.def : null;
  const shippedT = td && td.origin === 'shipped' ? td.def : null;
  const typeKnown = !!t;
  const w = weightExplicit ? weight : (t ? t.weight : weight);
  const k = kindExplicit ? (kind || 'bounded') : (kind || t?.kind || 'bounded');
  let c = consequenceExplicit ? (consequence || 'routine') : (consequence || t?.consequence || 'routine');
  if (c === 'inherit') c = 'routine';

  // A DEPARTURE is an explicit value that differs from the named type's own
  // preset (ADR 0003 §1). An explicit value EQUAL to the preset restates the
  // type rather than asking a different question, so it keeps layers 1-2 —
  // "TYPE: integration" + "WEIGHT: 4" is still the integration type. With no
  // known type there is no preset to depart from and no layer 1-2 to keep.
  const normCons = (v) => (v === 'inherit' ? 'routine' : v);
  const departures = [];
  const matchesPreset = [];
  const note = (field, explicit, equal) => { if (explicit) (equal ? matchesPreset : departures).push(field); };
  note('weight', weightExplicit, typeKnown && weight === t.weight);
  note('kind', kindExplicit, typeKnown && (kind || 'bounded') === (t.kind || 'bounded'));
  note('consequence', consequenceExplicit, typeKnown && normCons(consequence || 'routine') === normCons(t.consequence || 'routine'));
  const asIs = departures.length === 0;
  const departNote = `explicit ${departures.join('/')} departs from the ${type} preset`;

  const prof = profileLayer({ type, state: profState, typeDef: t, consequence: c, now });
  const ov = shippedT?.override || null; // a local type never carries a shipped trial
  const parity = w === 'parity';
  const profRow = isPlainObj(prof.row) ? prof.row : null;
  // A row that exists and is not retired — eligible, or refused by a floor.
  const profContends = prof.status === 'eligible' || prof.status === 'refused';

  // The grid's own answer — computed whenever there is a numeric weight, so
  // explain can show what the grid would have said even when a higher layer
  // won.
  const validWeight = typeof w === 'number' && w >= 1 && w <= 5;
  const gridFloors = [];
  const grid = validWeight ? effortFor(w, k, c, { now, floors: gridFloors }) : null;
  const gridLabel = grid ? routeLabelOf(grid.model, grid.effort) : '';

  const skipped = [];
  const stack = [
    {
      layer: 'profile',
      present: !!prof.row,
      candidate: profRow ? { model: profRow.model ?? null, effort: profRow.effort || '' } : null,
      meta: profRow ? {
        revision: prof.revision,
        state: profRow.state ?? null,
        source: profRow.source ?? null,
        since: profRow.since ?? null,
        reviewBy: profRow.reviewBy ?? null,
        waivesFloor: profRow.waivesFloor ?? null,
      } : null,
      status: profContends ? 'not-reached' : prof.status,
      note: prof.note,
    },
    {
      layer: 'trial',
      present: !!ov,
      candidate: ov ? { model: ov.model, effort: ov.effort || '' } : null,
      meta: ov ? {
        trialSince: ov.trialSince ?? null,
        reviewBy: ov.reviewBy ?? null,
        trialVersion: ov.trialVersion ?? null,
        overridesKindDelta: !!ov.overridesKindDelta,
        evidence: ov.evidence || null,
        reason: ov.reason || '',
      } : null,
      status: ov ? 'not-reached' : 'absent',
    },
    {
      layer: 'grid',
      present: !!grid || (parity && !!writer),
      candidate: grid ? { model: grid.model, effort: grid.effort } : (parity && writer ? { model: writer.model, effort: writer.effort || '' } : null),
      status: 'not-reached',
    },
  ];
  const [profEntry, trialEntry, gridEntry] = stack;
  if (prof.status === 'invalid') skipped.push({ layer: 'profile', reason: prof.note });

  // Layer 1's verdict for this task, shared by the parity and grid paths:
  // true when the row may apply; otherwise the reason is in `skipped`.
  // `tolerated`: departures that do not skip layer 1 for this caller (the
  // parity path tolerates a consequence departure, see there).
  const profileMayWin = (tolerated = []) => {
    if (!profContends) return false;
    // A row that cannot run as written is reported as such first — that is
    // the finding the operator must act on, departure or not.
    if (prof.refusal) {
      profEntry.status = 'skipped';
      skipped.push({ layer: 'profile', reason: prof.refusal });
      return false;
    }
    const dep = departures.filter((d) => !tolerated.includes(d));
    if (dep.length) {
      profEntry.status = 'skipped';
      skipped.push({ layer: 'profile', reason: `explicit ${dep.join('/')} departs from the ${type} preset` });
      return false;
    }
    return true;
  };

  const base = {
    cacheTtl: null,
    profileRevision: prof.revision,
    profileStatus: profState.status,
    profileError: profState.status === 'invalid' ? (profState.reason || 'invalid') : null,
    stale: [],
    waiver: null,
    type: type || null,
    typeKnown,
    typeOrigin: td ? td.origin : null,
    weight: w,
    kind: k,
    consequence: c,
    departures,
    matchesPreset,
    stack,
  };

  // --- Parity-sized types (code-review): sized to the writer ---------------
  if (parity) {
    // A parity type's profile row carries a MINIMUM effort only (F3; the
    // writer checked it names no model), applied on top of writer parity
    // AFTER F3/F4/F2/F1 have already floored it (parityFloors()) — it can
    // only raise that floored effort further, never lower it or move it off
    // the floored model.
    // A parity row's minimum effort can only RAISE the reviewer's effort, so
    // it still applies when the consequence departs from the preset: a
    // critical review never gets less effort than a routine one (S2 review
    // P5, lead decision). Any other departure still skips it.
    let profWins = profileMayWin(['consequence']);
    if (ov && !asIs) {
      trialEntry.status = 'skipped';
      skipped.push({ layer: 'trial', reason: departNote });
    } else if (ov) {
      // A parity type's layer-1/2 row may only set a minimum effort (F3); no
      // shipped trial does. Kept visible rather than silently ignored.
      trialEntry.status = 'skipped';
      skipped.push({ layer: 'trial', reason: 'F3: a parity-sized type is sized to its writer; a trial cannot name its model' });
    }
    if (!writer) {
      gridEntry.status = 'unresolved';
      if (profWins) profEntry.status = 'unresolved';
      return {
        ...base, model: '', effort: '', layer: null, source: null, state: null, provenance: null,
        floorsApplied: [], skipped,
        rationale: `no routing row for weight ${JSON.stringify(w)}`,
        trial: null,
      };
    }
    const floored = applyFloors({ model: writer.model, effort: writer.effort || '' }, { consequence: c, parity: true, writer, now, writerType });
    if (floored.refusal) {
      // F4: no reviewer can be sized to this writer at all — a profile row's
      // minimum effort has nothing to raise, so the profile layer never gets
      // a say (ADR §1: floors are applied after whichever layer wins, and
      // here no layer can win).
      gridEntry.status = 'unresolved';
      if (profWins) profEntry.status = 'unresolved';
      skipped.push({ layer: 'grid', reason: floored.refusal });
      return {
        ...base, model: '', effort: '', layer: null, source: null, state: null, provenance: null,
        floorsApplied: [], skipped,
        rationale: floored.refusal,
        trial: null,
      };
    }
    // The writer's model and effort, then the floors: the answer may differ
    // from the writer (F1 raises, F2 caps, F4 fits the effort), so the
    // rationale never claims the model simply matches it.
    const parityOpening = `reviewer parity: sized to the writer (${routeLabelOf(writer.model, writer.effort || '')})` +
      (writer.effort ? ', effort may exceed it' : '');
    const parityFloorNote = floored.floorsApplied.length
      ? `; floors: ${floored.floorsApplied.map((f) => `${f.floor} ${f.raised || f.capped}`).join(', ')} -> ${routeLabelOf(floored.model, floored.effort)}`
      : '';
    if (profWins) {
      // A parity type's profile row carries a MINIMUM effort only (F3/F4/F2/F1
      // already resolved `floored` above); it can only RAISE that floor, and
      // it can never name a model, so `floored.model` never changes here.
      const minEffort = profRow.effort;
      if (!rankedEffortsFor(floored.model).includes(minEffort)) {
        profEntry.status = 'skipped';
        skipped.push({ layer: 'profile', reason: `F4: minimum effort '${minEffort}' unsupported by the writer's model ${floored.model}` });
        profWins = false;
      } else {
        const raised = raiseEffort(floored.model, floored.effort, minEffort);
        profEntry.status = 'won';
        gridEntry.status = 'shadowed';
        return {
          ...base,
          stale: profileRowStale(profRow, { typeDef: t, now }),
          model: floored.model, effort: raised,
          layer: 'profile', source: profRow.source, state: profRow.state,
          provenance: profRow.provenance ?? null,
          floorsApplied: floored.floorsApplied, skipped,
          rationale: parityOpening + parityFloorNote +
            `; ROUTING PROFILE (rev ${prof.revision}, ${profRow.source}, ${profRow.state}) sets a minimum effort ${minEffort}` +
            (raised !== floored.effort ? ` -> ${routeLabelOf(floored.model, raised)}` : ' (already met)'),
          trial: null,
        };
      }
    }
    gridEntry.status = 'won';
    return {
      ...base,
      model: floored.model, effort: floored.effort,
      layer: 'grid', source: 'reviewer-parity', state: null,
      provenance: { rule: 'reviewerParity', writer: routeLabelOf(writer.model, writer.effort || '') },
      floorsApplied: floored.floorsApplied, skipped,
      rationale: parityOpening + parityFloorNote,
      trial: null,
    };
  }

  if (!validWeight) {
    if (profileMayWin()) { profEntry.status = 'unresolved'; }
    if (ov) { trialEntry.status = 'unresolved'; }
    gridEntry.status = 'unresolved';
    return {
      ...base, model: '', effort: '', layer: null, source: null, state: null, provenance: null,
      floorsApplied: [], skipped,
      rationale: `no routing row for weight ${JSON.stringify(w ?? null)}`,
      trial: null,
    };
  }

  // --- Pick the winning layer ---------------------------------------------
  let won = null;
  // Layer 1 is decided first (so its skip reasons lead), but applied after
  // the trial block below, which keeps that block exactly as slice 1 wrote
  // it: the trial is still evaluated and explained, and is shadowed when a
  // profile row wins.
  let profWon = null;
  if (profileMayWin()) {
    profEntry.status = 'won';
    const e = profRow.effort || '';
    profWon = {
      layer: 'profile',
      model: profRow.model,
      effort: e,
      cacheTtl: profRow.cacheTtl ?? null,
      source: profRow.source,
      state: profRow.state,
      provenance: profRow.provenance ?? null,
      waiver: waiverFor(profRow, c),
      stale: profileRowStale(profRow, { typeDef: t, now }),
      // The row's note is local free text: it never enters the rationale,
      // which callers may surface in hook messages.
      rationale: `ROUTING PROFILE (rev ${prof.revision}, ${profRow.source}, ${profRow.state}` +
        `${profRow.reviewBy ? `, review by ${profRow.reviewBy}` : ''}): ${routeLabelOf(profRow.model, e)}.` +
        (ov ? ` Shipped trial would give ${routeLabelOf(ov.model, ov.effort || '')}.` : '') +
        ` Grid would otherwise resolve to ${gridLabel}.`,
      trial: null,
    };
  }
  if (ov) {
    if (!asIs) {
      trialEntry.status = 'skipped';
      skipped.push({ layer: 'trial', reason: departNote });
    } else {
      const refusal = candidateRefusal(ov.model, ov.effort || '', now);
      if (refusal) {
        trialEntry.status = 'skipped';
        skipped.push({ layer: 'trial', reason: refusal });
      } else {
        trialEntry.status = 'won';
        won = {
          layer: 'trial',
          model: ov.model,
          effort: ov.effort || '',
          source: 'shipped-trial',
          state: 'trial',
          provenance: trialEntry.meta,
          // A shipped trial override may carry its own F5 waiver, the SAME
          // shape a per-user profile row uses (waivesFloor/source) — reused,
          // not reinvented, so waiverFor() and applyFloors()'s `waive` param
          // treat a waiving trial row exactly like a waiving profile row.
          // waiverFor() returns null when the override carries no
          // waivesFloor, so every other trial type is unaffected.
          waiver: waiverFor(ov, c),
          rationale: `ROUTING TRIAL (since ${ov.trialSince}, review by ${ov.reviewBy}): ${ov.reason} Grid would otherwise resolve to ${gridLabel}.`,
          trial: {
            trialSince: ov.trialSince,
            reviewBy: ov.reviewBy,
            evidence: ov.evidence || null,
            overridesKindDelta: !!ov.overridesKindDelta,
            gridResolution: gridLabel,
          },
        };
      }
    }
  }
  if (profWon) {
    if (won) trialEntry.status = 'shadowed';
    won = profWon;
  }
  if (!won && !grid.model) {
    // A weight inside 1-5 that names no routing row (a fractional weight, or
    // a row missing from an edited table): the grid has no answer, so there
    // is no route — layer null, never a grid "winner" with an empty model.
    gridEntry.status = 'unresolved';
    gridEntry.candidate = null;
    return {
      ...base, model: '', effort: '', layer: null, source: null, state: null, provenance: null,
      floorsApplied: [], skipped,
      rationale: grid.rationale,
      trial: null,
    };
  }
  if (!won) {
    gridEntry.status = 'won';
    won = {
      layer: 'grid',
      model: grid.model,
      effort: grid.effort,
      source: 'shipped-grid',
      state: null,
      provenance: { rule: 'effortFor', weight: w, kind: k, consequence: c, tableVersion: cfg.version ?? null, tableUpdated: cfg.updated ?? null },
      rationale: grid.rationale,
      trial: null,
    };
  } else {
    gridEntry.status = 'shadowed';
  }

  // --- Floors, after whichever layer won -----------------------------------
  const waive = won.waiver && won.waiver.honored && won.waiver.applies ? 'elevated' : null;
  const floored = won.model
    ? applyFloors({ model: won.model, effort: won.effort }, { consequence: c, parity: false, waive, architectureClass: typeKnown && isArchitectureClass(t) })
    : { model: won.model, effort: won.effort, floorsApplied: [] };
  const floorNote = floored.floorsApplied.length
    ? `; floors: ${floored.floorsApplied.map(floorText).join(', ')} -> ${routeLabelOf(floored.model, floored.effort)}`
    : '';

  return {
    ...base,
    cacheTtl: won.cacheTtl ?? null,
    waiver: won.waiver ?? null,
    stale: won.stale || [],
    model: floored.model,
    effort: floored.effort,
    layer: won.layer,
    source: won.source,
    state: won.state,
    provenance: won.provenance,
    // The grid's own raises come first: they are part of the grid's answer
    // (and already in its rationale), then any lift of the winning layer.
    floorsApplied: [...(won.layer === 'grid' ? gridFloors : []), ...floored.floorsApplied],
    skipped,
    rationale: won.rationale + floorNote,
    trial: won.trial,
  };
}

// The pre-ADR-0003 shape, kept EXACTLY — { model, effort, rationale, weight,
// kind, consequence, trial } — for any caller (or external script) still on
// resolveExpected(). A thin wrapper: all resolution happens in resolveRoute().
export function expectedFromRoute(r) {
  return {
    model: r.model,
    effort: r.effort,
    rationale: r.rationale,
    weight: r.weight,
    kind: r.kind,
    consequence: r.consequence,
    trial: r.trial,
  };
}

// Resolve a task's expected (model, effort). Kept for compatibility; see
// resolveRoute() for the rules. Does NOT handle weight:"parity" (reviewer
// sizing) — pass a writer to resolveRoute() for that.
export function resolveExpected({
  type = null, weight, kind, consequence,
  weightExplicit = false, kindExplicit = false, consequenceExplicit = false,
  now,
} = {}) {
  return expectedFromRoute(resolveRoute({
    type, weight, kind, consequence, weightExplicit, kindExplicit, consequenceExplicit, now,
  }));
}

// One line naming where the winning answer came from, for explain output.
export function routeProvenanceLine(r) {
  if (!r || !r.layer) return 'no route resolved';
  const p = r.provenance || {};
  if (r.layer === 'trial') {
    const ev = p.evidence ? `; evidence: ${p.evidence.source || 'unstated'}${p.evidence.date ? ' (' + p.evidence.date + ')' : ''}` : '';
    return `shipped trial${p.trialVersion ? ' v' + p.trialVersion : ''}, since ${p.trialSince || '?'}, review by ${p.reviewBy || '?'}` +
      `${p.overridesKindDelta ? ', overrides the kind delta' : ''}${ev}`;
  }
  if (r.layer === 'profile') {
    // One line, numbers only when the row carries them (an operator-observed
    // row has no n or CI, and this says so rather than inventing any).
    const m = (r.stack || []).find((s) => s.layer === 'profile')?.meta || {};
    const parts = [`profile rev ${r.profileRevision ?? '?'}`, r.source || 'unknown source'];
    const pass = p.pass;
    if (pass && Number.isFinite(pass.n) && pass.n > 0) {
      const ci = Array.isArray(pass.ci95) && pass.ci95.length === 2
        ? `, CI ${Math.round(pass.ci95[0] * 100)}-${Math.round(pass.ci95[1] * 100)}%` : '';
      parts.push(`${pass.k}/${pass.n} pass${ci}`);
    } else {
      parts.push('no n or CI recorded');
    }
    if (Number.isFinite(p.packs)) parts.push(`${p.packs} packs`);
    if (typeof p.costIndex === 'number') parts.push(`cost ${p.costIndex.toFixed(2)}x`);
    if (p.measuredAt) parts.push(`measured ${p.measuredAt}`);
    parts.push(`${r.state || '?'}${m.since ? ' since ' + m.since : ''}${m.reviewBy ? ', review by ' + m.reviewBy : ''}`);
    return parts.join(', ');
  }
  if (r.source === 'reviewer-parity') return `reviewer parity with writer ${p.writer}`;
  return `shipped grid: weight ${p.weight} x ${p.kind} x ${p.consequence} (config v${p.tableVersion ?? '?'}, updated ${p.tableUpdated ?? '?'})`;
}

// The full layer stack as printable lines (recommend --explain).
export function explainRoute(r) {
  const L = [];
  L.push('layer stack (highest first):');
  for (const s of r.stack || []) {
    const cand = !s.candidate ? '-'
      : (s.candidate.model ? routeLabelOf(s.candidate.model, s.candidate.effort) : `min effort ${s.candidate.effort || '?'}`);
    const reasons = (r.skipped || []).filter((x) => x.layer === s.layer).map((x) => x.reason);
    const why = s.layer === 'profile'
      ? [s.note, ...reasons.filter((x) => x !== s.note)].filter(Boolean).join('; ')
      : reasons.join('; ');
    L.push(`  ${s.layer.padEnd(8)} ${s.status.padEnd(12)} ${cand}${why ? '  (' + why + ')' : ''}`);
  }
  const asIsNote = (r.matchesPreset || []).length ? ` (explicit ${r.matchesPreset.join('/')} equals the preset)` : '';
  if (r.layer) {
    const why = r.layer === 'profile'
      ? `the type was resolved as-is${asIsNote} and its routing-profile row (${r.state}, ${r.source}) passed F1-F4`
      : r.layer === 'trial'
      ? `the type was resolved as-is${asIsNote} and its shipped trial passed F2/F4`
      : r.source === 'reviewer-parity'
        ? 'a parity-sized type is sized to its writer'
        : ((r.departures || []).length
          ? `explicit ${r.departures.join('/')} skips layers 1-2`
          : (r.skipped || []).length ? 'every higher layer was skipped' : 'no higher layer has an entry for this task');
    L.push(`winner:   ${r.layer} -> ${routeLabelOf(r.model, r.effort)} (${why})`);
  } else {
    L.push(`winner:   none — no route (${r.rationale})`);
  }
  L.push(`floors:   ${(r.floorsApplied || []).length ? r.floorsApplied.map((f) => `${floorText(f)}${f.within ? ` (within the ${f.within})` : ''}`).join('; ') : 'none fired'}`);
  // A waiver is ALWAYS printed (ADR §1, F5), honoured or not, needed or not.
  if (r.waiver) {
    const state = !r.waiver.honored ? 'IGNORED' : (r.waiver.applies ? 'HONOURED' : 'honoured, but this task is not elevated consequence');
    L.push(`waiver:   F5 ${r.waiver.floor} effort floor — ${state}: ${r.waiver.reason}`);
  }
  L.push(`profile:  revision ${r.profileRevision ?? 'none'} (${r.profileStatus || 'absent'}${r.profileError ? ': ' + r.profileError : ''})`);
  if ((r.stale || []).length) L.push(`stale:    ${r.stale.map((x) => x.reason || x).join('; ')}`);
  L.push(`provenance: ${routeProvenanceLine(r)}`);
  return L;
}

// Find the ladder rung matching a resolved (model, effort) pair — the
// ordered, cheapest-to-dearest view of the same routing grid, each mapped to
// a spawnable generic worker definition (see config/model-tiers.json's
// `ladder`/`ladderNote`). Effort '' / null both mean "this model takes none"
// and match a rung whose own effort is null (haiku). Returns null when
// nothing in the ladder matches — fable, an unknown model, or a model/effort
// combination the ladder does not carry a rung for.
export function rungFor(model, effort) {
  const cfg = modelTiers();
  const ladder = Array.isArray(cfg.ladder) ? cfg.ladder : [];
  const alias = classifyModel(model).alias || String(model || '');
  const e = effort ? String(effort).toLowerCase() : null;
  return ladder.find((r) => r.model === alias && (r.effort || null) === e) || null;
}

// The ladder rung a task type routes to, plugin-namespaced (the form that
// spawns from any project), through the same resolver the spawn guard uses
// (routing profile included), or null when the route names no rung. Read at
// deny time by the delegation guard, so its advice follows the table.
export function routedRung(type) {
  try {
    const r = resolveRoute({ type });
    // haiku routes with no effort: its rung is the one with no effort, so a
    // route without an effort still names a rung (rungFor wants null, not '').
    const rung = r.model ? rungFor(r.model, r.effort || null) : null;
    return rung ? { type: `${pluginName()}:${rung.agent}`, model: r.model, effort: r.effort, layer: r.layer || null } : null;
  } catch { return null; }
}

// Where a route came from, as a suffix for the guard and nudge texts that name
// a rung. The agent descriptions list the SHIPPED table's routes; the guards
// resolve through the operator's routing profile as well, so without this the
// two read as contradictory ("ac-opus-medium: bounded-feature" in the agent
// list, "ac-sonnet-high for bounded-feature" in the guard). '' for the shipped
// grid and for the shipped trial, which the agent descriptions already include.
export function routeLayerTag(layer) {
  return layer === 'profile' ? ' (your routing profile)' : '';
}

// True when `type` names one of the ladder's own generic worker defs
// (config/model-tiers.json's `ladder[].agent`, e.g. `ac-opus-low`), either
// bare or under THIS plugin's own namespace (`agent-companion:ac-opus-low`,
// the form a spawn from outside this plugin's repo carries). Another
// plugin's `other:ac-opus-low` is NOT a ladder agent: it is that plugin's
// own definition, resolved (and judged) through agentDefinition(). Used to
// tell "a ladder rung was spawned by name, model+effort locked together in
// its file" from "some other agent type was spawned with an explicit model",
// the shape where effort silently falls back to session inheritance
// (spawn-guard.mjs's SPAWNING RULE 1 advisory).
export function isLadderAgentName(type) {
  if (!type) return false;
  const t = String(type);
  const colon = t.indexOf(':');
  let bare = t;
  if (colon >= 0) {
    if (t.slice(0, colon) !== pluginName()) return false;
    bare = t.slice(colon + 1);
  }
  try {
    return ladderAgentNames().has(bare);
  } catch {
    return false; // table unreadable: fail toward "not a ladder agent" (the safer, louder side)
  }
}

// Every ladder agent name from config/model-tiers.json's `ladder`, bare, plus
// the `ladderVariants` (not rungs, but this plugin's own spawnable workers).
export function ladderAgentNames() {
  const cfg = modelTiers();
  const rungs = (Array.isArray(cfg.ladder) ? cfg.ladder : []).map((r) => r && r.agent).filter(Boolean);
  return new Set([...rungs, ...ladderVariants().map((v) => v.agent)]);
}

// config `ladderVariants`: a rung's model and effort with a different tool
// set (ac-browser: sonnet/medium plus the browser server). Each entry comes
// back as { agent, base, model, effort, browser, role, rung: null,
// variant: true } with model and effort read from the base rung; an entry
// whose base is no rung carries model/effort null (a check reports it).
export function ladderVariants() {
  const cfg = modelTiers();
  const ladder = Array.isArray(cfg.ladder) ? cfg.ladder : [];
  return (Array.isArray(cfg.ladderVariants) ? cfg.ladderVariants : [])
    .filter((v) => v && v.agent)
    .map((v) => {
      const base = ladder.find((r) => r && r.agent === v.base) || null;
      return {
        agent: v.agent, base: v.base || null, browser: v.browser === true, role: v.role,
        model: base ? base.model : null, effort: base ? (base.effort || null) : null,
        rung: null, variant: true,
      };
    });
}

// config `ladderTools`: what every ladder worker's frontmatter drops.
//   everywhere  dropped from every ladder agent (Artifact, desktop-only servers)
//   browserOnly dropped from every agent except a browser variant
//   keepOn      { server: [agent...] }: dropped everywhere except those agents
// Defaults when the config lacks the block (a per-machine file that
// replaces the whole key is honoured as given).
export function ladderToolPolicy() {
  const t = modelTiers().ladderTools || {};
  const list = (v, d) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : d);
  const keepOn = {};
  const rawKeep = t.keepOn && typeof t.keepOn === 'object' && !Array.isArray(t.keepOn) ? t.keepOn : {};
  for (const [server, agents] of Object.entries(rawKeep)) keepOn[server] = list(agents, []);
  return {
    everywhere: list(t.everywhere, ['Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck', 'mcp__visualize', 'mcp__terminal', 'mcp__ccd_session']),
    browserOnly: list(t.browserOnly, ['mcp__Claude_Browser']),
    keepOn,
    // denyOn { tool: [agent...] }: dropped only on the listed agents.
    denyOn: Object.fromEntries(Object.entries(t.denyOn && typeof t.denyOn === 'object' && !Array.isArray(t.denyOn) ? t.denyOn : {}).map(([tool, agents]) => [tool, list(agents, [])])),
  };
}

// The `disallowedTools` list (in file order) a ladder agent's frontmatter
// must carry, or null when `agent` is no ladder agent. A browser variant
// keeps the browserOnly servers; a keepOn server stays on its listed agents.
export function expectedDisallowedTools(agent) {
  const pol = ladderToolPolicy();
  const v = ladderVariants().find((x) => x.agent === agent);
  const cfg = modelTiers();
  const isRung = (Array.isArray(cfg.ladder) ? cfg.ladder : []).some((r) => r && r.agent === agent);
  if (!v && !isRung) return null;
  const out = [...pol.everywhere];
  if (!(v && v.browser)) out.push(...pol.browserOnly);
  for (const [server, agents] of Object.entries(pol.keepOn)) if (!agents.includes(agent)) out.push(server);
  for (const [tool, agents] of Object.entries(pol.denyOn)) if (agents.includes(agent)) out.push(tool);
  return out;
}

// What a brief names that the ladder workers no longer carry: the browser
// server, or Artifact / a desktop-only server. A general-purpose spawn whose
// brief names one is NOT swapped for a ladder rung (it would lose the tool),
// and a ladder spawn whose brief names one gets a note. Narrow on purpose:
// tool names and unmistakable phrases only, never a bare "UI".
// Browser and desktop-UI work: the browser servers (Claude_Browser,
// claude-in-chrome, computer-use) by name, and the phrases that mean driving a
// page or a screen. Verb-anchored on purpose ("check the UI in the browser"),
// never a bare "browser", "UI" or "browse the code".
const BROWSER_BRIEF = new RegExp([
  String.raw`mcp__(?:Claude_Browser|claude-in-chrome|computer-use)`,
  String.raw`\bclaude[- ]in[- ]chrome\b`,
  String.raw`\bcomputer-use\b|\bcomputer use (?:tool|tools|mcp|server)\b`,
  String.raw`\bpreview_start\b`,
  String.raw`\bchrome extension\b`,
  String.raw`\bbrowser (?:pane|tool|tools|automation)\b`,
  String.raw`\b(?:drive|use|open|launch|screenshot) the (?:browser|app in the browser)\b`,
  String.raw`\bbrowser[- ]?(?:based )?(?:check|verification|test)s?\b`,
  String.raw`\b(?:check|verify|inspect|test|view|see|look at|confirm|open|screenshot) [^\n]{0,60}\b(?:in|on|with|via|through) (?:the |a )?(?:real |live |headed )?browser\b`,
  String.raw`\bscreenshots? (?:(?:of|from) )?(?:the )?(?:localhost|local(?:host)? (?:app|page|site|server)|dev server|running app|page|app|UI|desktop|screen|window)\b`,
  String.raw`\bscreenshots?\b[^\n]{0,40}\blocalhost\b`,
  String.raw`\bdesktop (?:ui|automation)\b`,
].join('|'), 'i');
const DROPPED_BRIEF = /mcp__(?:visualize|terminal|ccd_session)(?:__|\b)|\b(?:publish|update|create) (?:an |the )?Artifact\b|\bArtifact tool\b|\bshow_widget\b/i;
// A brief that asks the worker to load a skill: the ladder workers have no Skill
// tool (config ladderTools.keepOn.Skill), so the brief must name the SKILL.md
// path instead. Narrow on purpose: an instruction to use the tool, or "invoke/load/use <name> skill"
// (name optionally in backticks or quotes); prose that says a worker has no Skill tool does not match.
const SKILL_BRIEF = /\b(?:use|call|invoke) the Skill tool\b|\bSkill\(|\b(?:invoke|load|use) (?:the )?[`"']?(?!(?:the|a|an|this|that|any|your|each|one|no|its)\b)[\w:.-]+[`"']? skill\b/i;
export function briefNeedsDroppedTools(brief) {
  const b = String(brief || '');
  return { browser: BROWSER_BRIEF.test(b), other: DROPPED_BRIEF.test(b), skill: SKILL_BRIEF.test(b) };
}

// This plugin's own agents/ directory — the copy of the plugin this code is
// running from, which is the copy the harness loaded for this session.
export function ownAgentsDir() {
  return join(pluginRootDir(), 'agents');
}

// The running copy's own identity, stamped into every spawns.jsonl row so the
// daily scout can tell, across sessions, which guard version a spawn really
// ran under (hooks/spawn-guard.mjs; scripts/detect.mjs's stale_copy_loaded and session_outdated).
//   guard_version: this copy's plugin.json version
//   guard_source:  copySource(): "cache", "checkout" (a git work tree) or
//                  "bundle" (anywhere else, e.g. a desktop bundle)
//   guard_scope:   scopeKey() of the installed_plugins.json entry that
//                  applies to `cwd` ("user", or "project:<hash>" — never a
//                  path), or null when nothing is installed
//   loaded_at:     sessionLoadedAt(sid) as ISO: when this session last
//                  loaded its plugins, from a trusted source only, else null
// Never throws; unknown parts are null.
let _pluginVersion;
export function pluginVersion() {
  if (_pluginVersion !== undefined) return _pluginVersion;
  _pluginVersion = null;
  try {
    const m = JSON.parse(readFileSync(join(pluginRootDir(), '.claude-plugin', 'plugin.json'), 'utf8'));
    if (typeof m?.version === 'string' && m.version) _pluginVersion = m.version;
  } catch { /* unknown */ }
  return _pluginVersion;
}
export function runningCopyStamp(cwd, sid, loadedAtMs) {
  const out = { guard_version: null, guard_source: null, guard_scope: null, loaded_at: null };
  try {
    out.guard_version = pluginVersion();
    out.guard_source = copySource(pluginRootDir(), claudeDir());
    const entries = pluginEntries(readInstalledPlugins(claudeDir()), pluginName());
    out.guard_scope = scopeKey(effectiveEntry(entries, cwd || process.cwd()));
    const l = loadedAtMs !== undefined ? loadedAtMs : sessionLoadedAt(sid);
    out.loaded_at = typeof l === 'number' && Number.isFinite(l) ? new Date(l).toISOString() : null;
  } catch { /* partial stamp: whatever was learned before the failure */ }
  return out;
}

// Set once a hook process has read its payload: a hook lives well under a second, so inside it a settings file is stat-ed
// once (readSettings) instead of on every opt() call. Code that never calls readStdin (tests, scripts) keeps the per-call stat.
let _hookProcess = false;
export function readStdin() {
  _hookProcess = true;
  try {
    let raw = readStdinRaw() || '';
    // PowerShell prepends a UTF-8 BOM to piped stdin on Windows. Without this
    // strip, JSON.parse throws, the caller's fail-open catch swallows it, and
    // the hook silently does nothing — indistinguishable from "no issues
    // found". Documented in the library as powershell-pipe-bom-breaks-json.
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    raw = raw.trim();
    const parsed = raw ? JSON.parse(raw) : {};
    hookTimingSeen(parsed);
    return parsed;
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Durable-state resolvers. THIS is the only place in the plugin that computes
// any of these paths — every hook and script goes through these functions.
// Everything here is computed AT CALL TIME (nothing cached at module load), so
// a test can set the override env vars per-test and get an isolated tree.
//
// A plugin uninstall deletes the ENTIRE plugin data directory
// (~/.claude/plugins/data/agent-companion-<marketplace>/) — that is where
// CLAUDE_PLUGIN_DATA points, and it is not this plugin's to keep safe. Durable
// telemetry and state therefore live under a SEPARATE root
// (~/.claude/agent-companion/, "state root") that no uninstall path touches.
// dataDir()/dataDirs() below keep their old meaning — the plugin data
// directory — and are used only for disposable, regenerable caches now.
export function homeRoot() {
  return process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir();
}
export function claudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homeRoot(), '.claude');
}
export function pluginDataRoot() {
  return join(claudeDir(), 'plugins', 'data');
}

const STATE_ROOT_README = [
  'agent-companion durable state.',
  '',
  'This holds the plugin\'s durable telemetry (telemetry/) and small mutable',
  'state (state/) — plus USER-AUTHORED configuration (config/) — kept',
  'OUTSIDE the plugin data directory so a plugin uninstall never deletes it.',
  '',
  'telemetry/ and state/ are derived: safe to delete to reset all history,',
  'and the plugin recreates them on next use. config/ is NOT derived — it',
  'holds choices you made (brevity toggles, standing rules), so deleting it',
  'reverts them to defaults.',
].join('\n') + '\n';

// The state root's PATH, with no side effect. stateRoot() below creates the
// directory (and its README) on every call; a caller that must be able to
// refuse BEFORE writing anything (memory-vault.mjs's ensureInit) resolves the
// path through here instead.
export function stateRootPath() {
  return process.env.AGENT_COMPANION_STATE_DIR || join(claudeDir(), 'agent-companion');
}

// mkdir only when the directory is missing: a hook asks for the same three directories on every call, and a stat is cheaper than mkdir.
function ensureDir(d) {
  try { if (!existsSync(d)) mkdirSync(d, { recursive: true }); } catch { /* fail open */ }
}

export function stateRoot() {
  const d = stateRootPath();
  try {
    ensureDir(d);
    const readme = join(d, 'README.txt');
    if (!existsSync(readme)) {
      try { writeFileSync(readme, STATE_ROOT_README, { flag: 'wx' }); } catch { /* race or unwritable: fine */ }
    }
  } catch { /* fail open: the caller's own read/write also fails open */ }
  return d;
}

export function telemetryDir() {
  const d = join(stateRoot(), 'telemetry');
  ensureDir(d);
  return d;
}

export function stateDir() {
  const d = join(stateRoot(), 'state');
  ensureDir(d);
  return d;
}

// The notice queue file of one lead session, or of one agent inside it (lib/runaway.mjs queueNotice / drainNotices). A path only: it
// creates nothing, so a hook can ask "is anything queued?" with one existsSync before it loads anything heavy.
export const queueSafe = (s) => String(s || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
export function noticeQueueFile(sessionId, agentId = '') {
  const base = queueSafe(sessionId);
  return join(stateRootPath(), 'state', 'runaway-queue', agentId ? `${base}.agent-${queueSafe(agentId)}.jsonl` : `${base}.jsonl`);
}

// USER-AUTHORED configuration — the one directory under the state root whose
// contents a person chose rather than the plugin derived. Kept separate from
// state/ precisely so the "safe to delete to reset history" advice that
// applies to telemetry/ and state/ does not quietly also throw away the
// operator's brevity toggles and standing rules.
export function configDir() {
  const d = join(stateRoot(), 'config');
  ensureDir(d);
  return d;
}

// ONE folder for the user's own config files: <state root>/config/. Six files used to sit at the state-root top
// level instead; they keep working from there when there is no config/ copy.
export const LEGACY_TOPLEVEL_CONFIG_FILES = Object.freeze([
  'model-tiers.json', 'plan-weights.json', 'compaction.json', 'model-pricing.json', 'rollout.json', 'leak-tokens.txt',
]);

// The path of one user config file, for a reader AND for a writer (the rule is the same): <root>/config/<name> when
// that exists; else, for one of the six legacy names, the old top-level file when THAT exists; else <root>/config/<name>
// (where a new file is created). So config/ wins when both exist, a writer updates the copy that is already there and
// never makes a second one. Pure: it creates nothing. `root` defaults to the state-root path without creating it; a
// caller that always created the state root before reading passes stateRoot() to keep that.
export function configFilePath(name, root = stateRootPath()) {
  const inConfig = join(root, 'config', name);
  try {
    if (existsSync(inConfig)) return inConfig;
    if (LEGACY_TOPLEVEL_CONFIG_FILES.includes(name)) {
      const old = join(root, name);
      if (existsSync(old)) return old;
    }
  } catch { /* fail open: the caller's own read or write fails open too */ }
  return inConfig;
}

// Every user-authored config file the plugin reads, for the reporting helper below (name, what reads it). Files that
// are not read from config/<name> under the state root (the engine's shipped counterparts, the repo-local usage
// layer, the token file an option points at) are not listed.
export const KNOWN_CONFIG_FILES = Object.freeze([
  { name: 'settings.json', note: 'plugin options (the settings home)' },
  { name: 'model-tiers.json', note: 'user routing table, merged by alias' },
  { name: 'plan-weights.json', note: 'user plan weights; model weights written by scripts/calibrate-weights.mjs --apply, limits by its --accept' },
  { name: 'compaction.json', note: 'user compaction figures' },
  { name: 'model-pricing.json', note: 'user price table' },
  { name: 'rollout.json', note: '{change-id: activeFrom UTC} schedule' },
  { name: 'leak-tokens.txt', note: 'private tokens fed into every publication sweep' },
  { name: 'routing-profile.json', note: 'routing profile rows' },
  { name: 'standing-rules.json', note: 'standing rules, merged by id' },
  { name: 'host-version-gates.json', note: 'host-version gates, merged by id with the shipped (empty) list' },
  { name: 'cloud-test-runners.json', note: 'cloud test runner triggers per repo, suite and account; written by scripts/cloud-test.mjs register' },
  { name: 'brevity.json', note: 'brevity toggles' },
  { name: 'decision-register.json', note: 'decision register' },
  { name: 'routine-pins.json', note: 'routine placement pins' },
  { name: 'usage-analysis.json', note: 'usage-analysis user layer' },
  { name: 'struggle-patterns.json', note: 'struggle detector patterns' },
  { name: 'project-tiers.json', note: 'per-project tier pins' },
  { name: 'resource-rules.json', note: 'resource queue rules (the AC_RESOURCE_RULES variable names another path)' },
  { name: 'oss-watch.json', note: 'npm library watch: watchlist and queries added to the shipped lists, thresholds overridden key by key' },
  { name: 'evidence-families.json', note: 'benchmark evidence families (bench only)' },
]);

// For each known config file: the path in effect, whether it exists, whether that path is the OLD top-level location,
// and (old === true or false) whether a second copy sits at the old place that config/ shadows. Pure: creates nothing.
export function configFileStatus(root = stateRootPath()) {
  return KNOWN_CONFIG_FILES.map(({ name, note }) => {
    const path = name === 'resource-rules.json' && process.env.AC_RESOURCE_RULES
      ? process.env.AC_RESOURCE_RULES : configFilePath(name, root);
    let exists = false;
    try { exists = existsSync(path); } catch { exists = false; }
    const legacy = LEGACY_TOPLEVEL_CONFIG_FILES.includes(name);
    const oldPath = join(root, name);
    const oldLocation = legacy && path === oldPath;
    let shadowedOld = false;
    if (legacy && !oldLocation) { try { shadowedOld = existsSync(oldPath); } catch { shadowedOld = false; } }
    return { name, path, exists, oldLocation, shadowedOld, note };
  });
}

// Inside a hook the harness sets CLAUDE_PLUGIN_DATA and this is exact. The
// fallback matters for READERS — the audit, the doctor, the scout — which run
// outside a hook. It previously guessed `data/agent-companion`, but the real
// convention is `data/<plugin>-<marketplace>`, so every reader was scanning a
// directory that did not exist and reporting a clean bill of health against
// nothing at all. A silent wrong answer, which is the failure this plugin is
// supposed to catch, not commit.
//
// USED ONLY FOR DISPOSABLE CACHES NOW (memory-index*.json, refactor-prompt.md,
// transcript-harvest/, the legacy model-tiers.json override location). Durable
// telemetry and state live under stateRoot() instead — see above.
export function dataDir() {
  const d = process.env.CLAUDE_PLUGIN_DATA || preferredDataDir()
    || join(pluginDataRoot(), 'agent-companion-agent-templates');
  ensureDir(d);
  return d;
}

// Outside a hook there is no CLAUDE_PLUGIN_DATA, and "first directory
// alphabetically" is the wrong guess: a stray bare `agent-companion/` sorts
// ahead of the `agent-companion-<marketplace>/` the hooks actually write to,
// and a script that lands there reports zero spawns with a straight face.
// Prefer the directory the hooks have most recently written telemetry into.
function preferredDataDir() {
  const dirs = dataDirs();
  if (dirs.length === 0) return null;
  let best = null;
  let bestAt = -1;
  for (const d of dirs) {
    try {
      const at = statSync(join(d, 'spawns.jsonl')).mtimeMs;
      if (at > bestAt) { best = d; bestAt = at; }
    } catch { /* no telemetry here */ }
  }
  if (best) return best;
  // No telemetry anywhere yet: prefer a marketplace-shaped dir over bare/inline.
  return dirs.find((d) => /agent-companion-(?!inline$)/.test(d)) || dirs[0];
}

// The same plugin can accumulate SEVERAL data directories — one per marketplace
// it was loaded from, plus `-inline` for a dev/--plugin-dir load. This is now
// also the source list the one-time/incremental import (state-sync.mjs) reads
// from to recover durable history that predates this version. Readers of
// disposable caches should still aggregate across all of them.
export function dataDirs() {
  const root = pluginDataRoot();
  try {
    return readdirSync(root)
      .filter((d) => d === 'agent-companion' || d.startsWith('agent-companion-'))
      .map((d) => join(root, d))
      .filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } });
  } catch {
    return [];
  }
}

// OPTIONS. Two sources, and the gap between them is the whole reason this is
// more than one line.
//
// Inside a HOOK, userConfig keys surface as CLAUDE_PLUGIN_OPTION_<KEY> env
// vars, and Claude Code uppercases <KEY> (e.g. `webhook_url` ->
// CLAUDE_PLUGIN_OPTION_WEBHOOK_URL). process.env property lookup is
// case-insensitive on Windows but case-sensitive on Linux/macOS, so a
// lowercase-only lookup here would work on Windows and silently fall back to
// the default everywhere else. Try the uppercased name first, then the
// verbatim key, so this is correct regardless of which case the harness used.
//
// OUTSIDE a hook the harness exports none of them. Every CLI entry point —
// the audit, the doctor, memory-search, memory-vault, the scheduled sync —
// therefore resolved EVERY option to its shipped default, including options
// the operator had explicitly switched on in settings.json. Nothing threw and
// nothing logged: a default-OFF feature simply never ran, which is exactly the
// silent wrong answer this plugin exists to catch. The memory-vault-drift
// check was blinded by its own copy of the bug — it re-read
// opt('memory_vault', false), skipped, and so could not report the drift it
// was written to find. So the environment is the FIRST source, not the only
// one, and the operator's settings.json is the fallback behind it.
//
// Resolution order, highest first:
//   0. the settings home, <state root>/config/settings.json (see "The settings home" below)
//   1. CLAUDE_PLUGIN_OPTION_<KEY> (uppercased), then ..._<key> (verbatim)
//   2. pluginConfigs["<plugin>@<marketplace>"].options[<key>] in
//      settings.local.json, then settings.json, under claudeDir()
//   3. the caller's `fallback`
// The env var deliberately still wins: it is the authoritative hook-context
// signal, and callers set it to steer a single invocation.
//
// NOTHING BELOW MAY THROW. A missing file, an unreadable one, malformed JSON,
// a missing key and a permission error all resolve to the caller's fallback,
// because a hook that throws breaks the operator's tool call.
const SETTINGS_FILES = ['settings.local.json', 'settings.json'];

// The plugin root is derived from the copy of this file that is actually
// executing, so it is right for an installed plugin, a --plugin-dir load and
// a source checkout alike. It never changes within a process.
let _pluginRoot = null;
function pluginRootDir() {
  if (!_pluginRoot) _pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  return _pluginRoot;
}

// Read the plugin's own name from the manifest beside this code rather than
// hardcoding it, so a rename cannot desynchronise the settings lookup from the
// key Claude Code writes.
let _pluginName = null;
export function pluginName() {
  if (_pluginName) return _pluginName;
  let name = 'agent-companion';
  try {
    const m = JSON.parse(readFileSync(join(pluginRootDir(), '.claude-plugin', 'plugin.json'), 'utf8'));
    if (typeof m?.name === 'string' && m.name.trim()) name = m.name.trim();
  } catch { /* this file lives inside the plugin: the shipped name is right */ }
  _pluginName = name;
  return name;
}

// Which marketplace THIS copy was loaded from. A TIE-BREAKER only — it is used
// to order candidate pluginConfigs keys, never to require a match, so a wrong
// guess costs nothing when only one config exists. A source checkout carries
// the marketplace manifest somewhere above the plugin; an installed plugin
// sits at <cache>/<marketplace>/<plugin>/<version>/ with no manifest above it.
let _marketplace = null;
function currentMarketplace() {
  if (_marketplace !== null) return _marketplace;
  _marketplace = '';
  const root = pluginRootDir();
  try {
    let d = root;
    for (let i = 0; i < 6; i += 1) {
      const mf = join(d, '.claude-plugin', 'marketplace.json');
      if (existsSync(mf)) {
        const n = JSON.parse(readFileSync(mf, 'utf8'))?.name;
        if (typeof n === 'string' && n.trim()) { _marketplace = n.trim(); return _marketplace; }
      }
      const up = dirname(d);
      if (up === d) break;
      d = up;
    }
  } catch { /* fall through to the path-shape guess */ }
  try { _marketplace = basename(dirname(dirname(root))) || ''; } catch { _marketplace = ''; }
  return _marketplace;
}

// Parsed settings, cached per file and invalidated by the file's own stat.
// spawn-guard.mjs calls opt() ~20 times on every Agent tool call, so reading
// and parsing settings.json once per call is not an option on that hot path.
// Keying the cache on (mtimeMs, size) rather than on "have we read this once"
// means it cannot serve a value that disagrees with what is on disk — any
// edit re-parses on the next call — and it keeps the per-test isolation the
// rest of this file relies on, where every resolver recomputes at call time.
const _settingsCache = new Map(); // path -> { mtimeMs, size, parsed }
function readSettings(file) {
  if (_hookProcess) { const memo = _settingsCache.get(file); if (memo?.seen) return memo.parsed; }
  let st = null;
  try { st = statSync(file); } catch { if (_hookProcess) _settingsCache.set(file, { seen: true, parsed: null }); return null; } // absent: the common case
  const hit = _settingsCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) { if (_hookProcess) hit.seen = true; return hit.parsed; }
  let parsed = null;
  try {
    const obj = JSON.parse(readFileSync(file, 'utf8'));
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj;
  } catch { /* unreadable or malformed: indistinguishable from absent, on purpose */ }
  _settingsCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, parsed, seen: _hookProcess });
  return parsed;
}

// pluginConfigs keys are marketplace-qualified ("<plugin>@<marketplace>") and
// the qualifier is NOT fixed — the same plugin loaded from another marketplace
// gets another key, and an unqualified "<plugin>" is possible too. So match on
// the plugin part and order the candidates deterministically: the marketplace
// this copy came from first, then the rest by name. Only a config that
// actually DEFINES the key counts, so a second, emptier config for the same
// plugin can never shadow the one the operator filled in.
function optionFromSettings(key) {
  return optionFromSettingsSource(key)?.value;
}

// Every plugin-options object Claude Code holds for this plugin, in the order opt() reads them: settings.local.json
// before settings.json, and within a file the marketplace this copy came from first. Lazy, so opt() stops reading
// at the first hit. Yields { file, configKey, options }. The settings CLI (scripts/settings.mjs) lists and migrates
// from the same walk, so what it reports is what opt() reads.
export function* pluginOptionEntries() {
  const name = pluginName();
  const preferred = `${name}@${currentMarketplace()}`;
  for (const file of SETTINGS_FILES) {
    const configs = readSettings(join(claudeDir(), file))?.pluginConfigs;
    if (!configs || typeof configs !== 'object') continue;
    const matches = Object.keys(configs)
      .filter((k) => k === name || k.startsWith(`${name}@`))
      .sort((a, b) => {
        if (a === b) return 0;
        if (a === preferred) return -1;
        if (b === preferred) return 1;
        return a < b ? -1 : 1;
      });
    for (const k of matches) {
      const options = configs[k]?.options;
      if (options && typeof options === 'object' && !Array.isArray(options)) yield { file: join(claudeDir(), file), configKey: k, options };
    }
  }
}

// Same lookup, also saying which settings file and pluginConfigs key supplied the value.
function optionFromSettingsSource(key) {
  for (const e of pluginOptionEntries()) {
    if (Object.prototype.hasOwnProperty.call(e.options, key)) return { value: e.options[key], file: e.file, configKey: e.configKey };
  }
  return undefined;
}

// settings.json holds real JSON types; the environment holds strings only.
// Rendering the JSON value as its string form puts BOTH through the identical
// coercion in opt(), so a JSON `true` and the string "true" resolve the same
// way and there is no second, divergent set of rules to keep in step. A null,
// object or array value counts as not set at all.
function scalarOrUndefined(v) {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

// True in a Claude Code cloud (remote) session, which sets CLAUDE_CODE_REMOTE=true. A cloud session is one
// disposable sandbox: nothing in it is shared with the operator's own machine, so the hooks that guard that
// machine (resource gate, shared-resources line, capacity line, keep-warm) stay out of it.
export function isCloudSession(env = process.env) {
  return env?.CLAUDE_CODE_REMOTE === 'true';
}

// ---- The settings home ------------------------------------------------------------------------------------------
// <state root>/config/settings.json: a flat JSON object keyed by the option names plugin.json `userConfig` declares.
// It is the FIRST source in opt(); a key it does not hold resolves through the old chain unchanged. Claude Code's
// docs (plugins-reference, "User configuration", read 2026-11-11): non-sensitive values live under pluginConfigs in
// the user's settings.json, sensitive ones in the platform credential store, and every option is exported to hook
// processes as CLAUDE_PLUGIN_OPTION_<KEY>. So a `sensitive` option never comes from this plain-text file.
//
// Nothing here may throw into a hook. A malformed file, a non-object, an unknown key, a sensitive key and a value
// of the wrong type are each ignored (that entry falls through to the old chain) and recorded in a problems list
// that settingsHomeProblems() returns. A problem never carries the value.
const SETTINGS_HOME_FILE = 'settings.json';

export function settingsHomePath(root = stateRootPath()) {
  return join(root, 'config', SETTINGS_HOME_FILE);
}

let _manifestPathForTests = null; // a fixture plugin.json (to test `sensitive`), never set in production
function manifestFile() {
  return _manifestPathForTests || join(pluginRootDir(), '.claude-plugin', 'plugin.json');
}

// plugin.json userConfig -> Map(key -> { key, type, default, sensitive, title }), read once per manifest path.
const _declaredCache = new Map();
function declaredMap() {
  const file = manifestFile();
  if (_declaredCache.has(file)) return _declaredCache.get(file);
  const map = new Map();
  try {
    const uc = JSON.parse(readFileSync(file, 'utf8'))?.userConfig;
    if (uc && typeof uc === 'object' && !Array.isArray(uc)) {
      for (const [k, v] of Object.entries(uc)) {
        if (!v || typeof v !== 'object') continue;
        map.set(k, {
          key: k,
          type: typeof v.type === 'string' ? v.type : 'string',
          default: Object.prototype.hasOwnProperty.call(v, 'default') ? v.default : undefined,
          sensitive: v.sensitive === true,
          title: typeof v.title === 'string' ? v.title : '',
        });
      }
    }
  } catch { /* an unreadable manifest declares nothing, so the home file is ignored: the safe direction */ }
  _declaredCache.set(file, map);
  return map;
}

// Every declared option: { key, type, default, sensitive, title }, in manifest order.
export function declaredOptions() {
  return [...declaredMap().values()].map((s) => ({ ...s }));
}

// Options that earlier versions declared and this one no longer does (their features were removed in 0.36.18; the code graph in 0.36.21; the worker step limit and lesson recall in 0.36.27). A
// settings home file or a pluginConfigs entry that still holds one is accepted without a problem and without effect;
// the settings tool says the option was removed when someone sets it, and can unset it.
export const RETIRED_OPTIONS = Object.freeze([
  'memory_budget',
  'lesson_recall',
  'mcp_failure_hint',
  'mcp_failure_cooldown_min',
  'mcp_failure_ignore_servers',
  'mcp_failure_extra_hints',
  'main_compact_floor_tokens',
  'publish_check',
  'chip_check',
  'code_graph',
  'code_graph_projects',
  'code_graph_excludes',
  'code_graph_bin',
  'code_graph_nudge_cap',
  'redo_alert',
  'writer_split',
  'writer_split_max_deliverables',
  'writer_split_window_tokens',
  'writer_split_max_share',
  'writer_split_map_budget_tokens',
  'memory_search',
  'memory_brief',
  'memory_brief_mode',
  'memory_brief_max_hits',
  'memory_brief_min_score',
  'catchup_note',
  'read_budget',
  'read_budget_lines',
  'step_budget',
  'step_budget_warn',
  'step_budget_stop',
  'step_budget_lookup_warn',
  'step_budget_lookup_stop',
  'step_budget_deny',
  'step_budget_compaction_stop',
]);
export function isRetiredOption(key) { return RETIRED_OPTIONS.includes(key); }

// Does a JSON value have the type an option declares? (the rule for the home file; the settings CLI uses it too)
export function optionValueFits(type, v) { return homeValueFits(type, v); }

function homeValueFits(type, v) {
  if (type === 'boolean') return typeof v === 'boolean';
  if (type === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (type === 'string' || type === 'directory' || type === 'file') return typeof v === 'string';
  return false;
}

// path + manifest -> { path, exists, values: Map, problems: [] }. Parsed at most once per process and key; a missing
// file is ONE failed read, remembered. resetSettingsHomeCache() forgets it (a writer that just changed the file).
const _homeCache = new Map();
function loadSettingsHome(path = settingsHomePath()) {
  const ck = `${path}\u0000${manifestFile()}`;
  const hit = _homeCache.get(ck);
  if (hit) return hit;
  const out = { path, exists: false, values: new Map(), problems: [] };
  _homeCache.set(ck, out);
  let text = null;
  try {
    text = readFileSync(path, 'utf8');
    out.exists = true;
  } catch (e) {
    if (e && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') {
      out.problems.push({ key: null, kind: 'unreadable', message: `cannot read ${path} (${e.code || 'error'})` });
    }
    return out;
  }
  let obj;
  try {
    obj = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    out.problems.push({ key: null, kind: 'malformed', message: `${path} is not valid JSON; the whole file is ignored` });
    return out;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    out.problems.push({ key: null, kind: 'not-object', message: `${path} must hold one JSON object of option names and values; the whole file is ignored` });
    return out;
  }
  const declared = declaredMap();
  for (const key of Object.keys(obj)) {
    const spec = declared.get(key);
    if (!spec && isRetiredOption(key)) continue; // removed feature: still accepted, never read
    if (!spec) { out.problems.push({ key, kind: 'unknown-key', message: `"${key}" is not an option this plugin declares; ignored` }); continue; }
    if (spec.sensitive) { out.problems.push({ key, kind: 'sensitive-key', message: `"${key}" is a sensitive option and is never read from this file; ignored` }); continue; }
    if (!homeValueFits(spec.type, obj[key])) {
      out.problems.push({ key, kind: 'wrong-type', message: `"${key}" must be a ${spec.type}; ignored` });
      continue;
    }
    out.values.set(key, obj[key]);
  }
  return out;
}

// The home value for an option, or undefined when the file or the key is absent or the entry was ignored.
export function settingsHomeValue(key) {
  try {
    const v = loadSettingsHome().values;
    return v.has(key) ? v.get(key) : undefined;
  } catch { return undefined; }
}

// What was wrong with the home file, as [{ key, kind, message }] ([] when it is absent or clean).
export function settingsHomeProblems() {
  try { return loadSettingsHome().problems.map((p) => ({ ...p })); } catch { return []; }
}

// { path, exists, keys } for the file in effect; `keys` are the entries that were accepted.
export function settingsHomeStatus() {
  const h = loadSettingsHome();
  return { path: h.path, exists: h.exists, keys: [...h.values.keys()] };
}

// Forget what was read (tests; a writer that changed the file and keeps running).
export function resetSettingsHomeCache() {
  _homeCache.clear();
  _declaredCache.clear();
  _holdoutAssign = null;
}

// Test seam: read userConfig from this manifest instead of the plugin's own. Pass null to undo.
export function setManifestPathForTests(p) {
  _manifestPathForTests = p || null;
  resetSettingsHomeCache();
}

// The old chain plus the home, one path for opt() and for explainOption(), so they cannot disagree.
// { raw: string|undefined, source: 'home'|'env'|'settings.local.json'|'settings.json'|'holdout'|'default', detail }.
function resolveOptionRaw(key) {
  const r = resolveOptionBase(key);
  if (key.startsWith('holdout_')) return r;
  const h = holdoutOverride(key);
  if (!h) return r;
  // A holdout replaces a default; an explicit human setting wins unless the operator listed the feature in
  // holdout_override_explicit (that listing is the consent). An empty string reads as unset, so it is a default.
  if (r.source !== 'default' && r.raw !== '' && !h.consented) return r;
  return { raw: h.raw, source: 'holdout', detail: `holdout:${h.feature}` };
}

// ---- Feature holdout (ADR 0010) ----------------------------------------------------------------------------------
// A holdout steps the feature down from its effective value, so the held-out session really differs from the base
// (delegation_guard: block -> warn, warn -> off; mode-off features: on -> off). A session is ELIGIBLE for a listed
// feature when that step differs from the base and the base comes from the default (or an empty setting) or the
// feature is listed in holdout_override_explicit. Eligible sessions are in arm 'holdout' (hash below holdout_rate,
// the override applies) or arm 'control' (nothing changes); ineligible sessions are neither.
// The session id comes from the hook input readStdin() saw; subagents carry their parent's session_id, so a whole
// session sits in one arm. The assignment is computed once per process and session (a handful of sha256 calls over
// the few listed features), and only when the asked-for option is owned by an eligible feature, so every other
// option lookup pays one Map hit.
let _holdoutSid = null; // test seam: overrides the hook payload's session id
let _holdoutAssign = null; // { sid, features: Map(feature -> { arm, base, mode }), override: Set }
const _holdoutOwner = new Map(); // option key -> eligible entry | null
export function setHoldoutSessionForTests(sid) { _holdoutSid = sid || null; _holdoutAssign = null; }

function holdoutSessionId() {
  if (_holdoutSid) return _holdoutSid;
  const s = hookTimingPayload?.session_id;
  return typeof s === 'string' && s ? s : '';
}

function holdoutOwner(key) {
  if (_holdoutOwner.has(key)) return _holdoutOwner.get(key);
  const e = entriesForOption(key).find((x) => x.holdout) || null;
  _holdoutOwner.set(key, e);
  return e;
}

// This session's eligible features: Map(feature -> { arm: 'holdout'|'control', base, mode }), plus the consent set.
// The holdout_features list used when the option is not set. It must equal the manifest default (.claude-plugin/plugin.json); tests/holdout.test.mjs holds the two together.
export const HOLDOUT_FEATURES_FALLBACK = 'checkpoint,git_brief,knowledge_capture,knowledge_check,poll_guard,question_dialog,struggle_detector,delegation_guard,standing_rules,brevity,code_index';
// The hold-out settings in force, { rate, features }, as the assignment reads them.
const holdoutSettingsFrom = (raw) => ({ rate: clampRate(coerceOption(raw('holdout_rate'), 0.1)), features: listOption(raw('holdout_features') ?? HOLDOUT_FEATURES_FALLBACK) });
export function holdoutSettings() {
  return holdoutSettingsFrom((key) => resolveOptionBase(key).raw);
}
// The same from the saved configuration alone (the settings home, then the settings files), never from this process's environment:
// the ledger compares hold-out rows with it (scripts/lib/holdout-changes.mjs).
export function persistedHoldoutSettings() {
  return holdoutSettingsFrom((key) => scalarOrUndefined(settingsHomeValue(key)) ?? scalarOrUndefined(optionFromSettingsSource(key)?.value));
}
// What a holdout row records: the settings in force, the listed names the registry knows (no other text from the option), and
// whether the saved configuration alone gives the same (false: an environment or per-project setting differs).
export function holdoutSettingsRecord() {
  const { rate, features } = holdoutSettings();
  const saved = persistedHoldoutSettings();
  const norm = (list) => [...new Set(list)].sort();
  const known = new Set((getFeatureRegistry()?.REGISTRY || []).map((e) => e.id));
  return { rate, features: norm(features).filter((f) => known.has(f)), persisted: saved.rate === rate && norm(saved.features).join() === norm(features).join() };
}
function holdoutAssignment(sid) {
  if (_holdoutAssign && _holdoutAssign.sid === sid) return _holdoutAssign;
  const features = new Map();
  const override = new Set(listOption(resolveOptionBase('holdout_override_explicit').raw));
  const { rate, features: list } = holdoutSettings();
  const featureRegistry = rate > 0 ? getFeatureRegistry() : null;
  if (rate > 0 && featureRegistry) {
    const listed = new Set(list);
    for (const e of eligibleFeatures(featureRegistry.REGISTRY)) {
      if (!listed.has(e.id)) continue;
      const baseRes = resolveOptionBase(e.id);
      const change = holdoutChange(e, e.id, declaredMap().get(e.id), baseRes.raw);
      if (!change) continue; // the step-down equals the base (or the option is unknown): nothing to measure
      const explicit = baseRes.source !== 'default' && baseRes.raw !== '';
      if (explicit && !override.has(e.id)) continue; // the operator's own setting, no consent
      const held = isHeldOut(sid, e.id, rate);
      features.set(e.id, { arm: held ? 'holdout' : 'control', base: change.base, mode: held ? change.mode : change.base });
    }
  }
  _holdoutAssign = { sid, features, override };
  return _holdoutAssign;
}

// { feature, raw, consented } when this session's holdout sets `key`, else null. Never throws.
function holdoutOverride(key) {
  try {
    const entry = holdoutOwner(key);
    if (!entry) return null;
    const sid = holdoutSessionId();
    if (!sid) return null;
    const a = holdoutAssignment(sid);
    if (a.features.get(entry.id)?.arm !== 'holdout') return null;
    const change = holdoutChange(entry, key, declaredMap().get(key), resolveOptionBase(key).raw);
    if (!change) return null;
    return { feature: entry.id, raw: change.mode, consented: a.override.has(entry.id) };
  } catch { return null; }
}

// The eligible features of session `sid`, as [{ feature, arm, base, mode }] (the SessionStart recorder).
export function sessionHoldouts(sid) {
  try {
    if (!sid) return [];
    const a = holdoutAssignment(sid);
    return [...a.features].map(([feature, v]) => ({ feature, ...v }));
  } catch { return []; }
}

function resolveOptionBase(key) {
  const home = scalarOrUndefined(settingsHomeValue(key));
  if (home !== undefined) return { raw: home, source: 'home', detail: settingsHomePath() };
  for (const name of [`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`, `CLAUDE_PLUGIN_OPTION_${key}`]) {
    if (process.env[name] !== undefined) return { raw: process.env[name], source: 'env', detail: name };
  }
  const s = optionFromSettingsSource(key);
  if (s) {
    const raw = scalarOrUndefined(s.value);
    if (raw !== undefined) return { raw, source: basename(s.file) === 'settings.local.json' ? 'settings.local.json' : 'settings.json', detail: s.file };
  }
  return { raw: undefined, source: 'default', detail: null };
}

function coerceOption(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  if (typeof fallback === 'boolean') return !/^(false|0|no|off)$/i.test(raw);
  if (typeof fallback === 'number') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  }
  return raw;
}

export function opt(key, fallback) {
  let raw;
  try {
    raw = resolveOptionRaw(key).raw;
  } catch { raw = undefined; } // fail toward the default, never into the hook
  return coerceOption(raw, fallback);
}

// opt() without the feature holdout (ADR 0010): the operator's own setting or the default, never the held-out step-down.
// For a guard that DENIES a call (a safety brake): a held-out session must keep it, because the holdout measures advice,
// not whether a runaway loop is stopped. 0.36.6: the wait-loop deny read `poll_guard` through opt(), so the 10% of sessions
// held out for poll_guard (and every subagent of such a session) ran loops with no brake at all.
export function optNoHoldout(key, fallback) {
  let raw;
  try {
    raw = resolveOptionBase(key).raw;
  } catch { raw = undefined; }
  return coerceOption(raw, fallback);
}

// For one option key: its effective value and where that came from, plus the declared default. `value` is
// computed against the DECLARED default (a call site may pass another fallback; that is not reported here).
// source: 'home' | 'env' | 'settings.local.json' | 'settings.json' | 'holdout' | 'default'; `detail` names the file or variable;
// `empty` is true when the source holds an empty string (read as unset, so value is the default). A sensitive
// option's value is never returned.
export function explainOption(key) {
  const spec = declaredMap().get(key) || null;
  let r;
  try { r = resolveOptionRaw(key); } catch { r = { raw: undefined, source: 'default', detail: null }; }
  const base = { key, declared: !!spec, type: spec ? spec.type : null, default: spec ? spec.default : undefined, sensitive: !!spec?.sensitive };
  if (spec?.sensitive) return { ...base, value: r.raw === undefined || r.raw === '' ? spec.default : '(set, hidden)', source: r.source, detail: r.detail, empty: r.raw === '' };
  const typed = spec && spec.default !== undefined ? spec.default
    : spec?.type === 'boolean' ? false : spec?.type === 'number' ? 0 : '';
  const value = !spec ? r.raw
    : r.raw === undefined || r.raw === '' ? spec.default
      : coerceOption(r.raw, typed);
  return { ...base, value, source: r.source, detail: r.detail, empty: r.raw === '' };
}

// Scout signal kinds the operator chose not to hear about (option
// scout_suppress: kinds separated by commas, semicolons or spaces; same layering
// as every option: environment, then settings.local.json, then settings.json).
// A suppressed kind is neither emitted by the scout nor counted, and the
// SessionStart line drops it from results written before the option was set.
// scout_suppress_reason is free text recording why; nothing reads it.
export function scoutSuppressed() {
  try {
    return new Set(String(opt('scout_suppress', '')).split(/[,;\s]+/).map((k) => k.trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

// Main thread or subagent: THE one test, for every hook that acts on the lead
// only (the spawn guard's gates, the runaway notice, the delegation guard).
//
// agent_id, never agent_type. The harness's own hook-input schema (Claude
// Code 2.1.281) documents agent_id as "Present only when the hook fires from
// within a subagent ... Absent for the main thread, even in --agent
// sessions. Use this field (not agent_type) to distinguish subagent calls
// from main-thread calls", and agent_type as present inside a subagent OR on
// the main thread of an --agent session. Real main-thread payloads carry
// neither field: on this plugin's own telemetry, every main-session spawn row
// has no agent_type and every subagent-originated row has agent_id
// (spawns.jsonl caller_is_subagent === !!agent_id). The delegation guard used
// to require agent_type === 'main', which no real payload carries, so it
// never ran outside its own tests.
export function callerIsSubagent(p) {
  return !!(p && typeof p === 'object' && p.agent_id);
}

// The same test for SessionStart, which fires inside a subagent too (a worker
// that compacts starts a session of its own, source "compact"). agent_id is the
// documented marker; a payload without it but whose transcript is a subagent's
// own file (<project>/<session>/subagents/agent-<id>.jsonl) is the same case.
// A lead's transcript sits directly in the project directory, so the path
// segment cannot appear there.
export function sessionIsSubagent(p) {
  if (callerIsSubagent(p)) return true;
  const t = p && typeof p === 'object' ? String(p.transcript_path || '') : '';
  return /[\\/]subagents[\\/]/.test(t);
}

// Still positive confirmation: a payload that did not parse (readStdin()
// returns {}) or carries no session_id is NOT the main thread, so a garbled
// call is never counted or blocked. Everything else without agent_id is.
export function isMainThread(p) {
  return !!p && typeof p === 'object' && typeof p.session_id === 'string' && p.session_id !== ''
    && !callerIsSubagent(p);
}

// Look up a named agent's own definition. This is what distinguishes a
// PROJECT-DEFINED agent from genuine harness drift, and a configured model from
// an unexamined default — the two things the raw payload cannot tell apart.
//
// A plugin-namespaced type (`<plugin>:<agent>`, the form every plugin agent
// is spawned under from outside that plugin's repo) resolves to THAT plugin's
// own agents/ folder: this plugin's from the running copy, any other plugin's
// from the installed_plugins.json entry that applies to `cwd`. Before this,
// `agent-companion:ac-opus-low` resolved to nothing, so every ladder spawn
// drew a false "states no model/effort" note and, with no model on the call,
// had the route's model autofilled over the rung's own frontmatter. A bare
// ladder name (`ac-opus-low`) that no project or user definition shadows
// resolves to this plugin's own copy too.
function readAgentDefFile(file) {
  try {
    if (!existsSync(file)) return null;
    const m = readFileSync(file, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return { file, model: '', effort: '' };
    const fm = {};
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^(\w[\w-]*):\s*(.*)$/);
      if (kv) fm[kv[1]] = kv[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    }
    return { file, model: fm.model || '', effort: fm.effort || '' };
  } catch {
    return null;
  }
}
function pluginAgentsDirFor(plugin, cwd) {
  if (plugin === pluginName()) return ownAgentsDir();
  try {
    const e = effectiveEntry(pluginEntries(readInstalledPlugins(claudeDir()), plugin), cwd || process.cwd());
    return e && e.installPath ? join(e.installPath, 'agents') : null;
  } catch {
    return null;
  }
}
const UNSAFE_AGENT_NAME = /[\\/]|\.\./;

// CLAUDE_PROJECT_DIR as the harness gave it to this hook (the session's own
// project folder), else null. Searched by projectAgentRoots below.
export function claudeProjectDir(env = process.env) {
  const v = env && typeof env.CLAUDE_PROJECT_DIR === 'string' ? env.CLAUDE_PROJECT_DIR.trim() : '';
  return v || null;
}
// The project root a spawn row records: the nearest folder at or above `cwd`
// (at most 8 levels) holding a `.git`, else the session's project folder, else null.
export function resolvedProjectRoot(cwd) {
  try {
    if (cwd) {
      let d = resolve(String(cwd));
      for (let i = 0; i < 8; i++) {
        if (existsSync(join(d, '.git'))) return d;
        const up = dirname(d);
        if (up === d) break;
        d = up;
      }
    }
  } catch { /* fall through */ }
  const pd = claudeProjectDir();
  return pd ? resolve(pd) : null;
}

// The agent folders a BARE agent name is looked up in, in order: the working
// directory's own `.claude/agents`, then each parent's up to and including the
// first directory that holds a `.git` (file or folder), at most 8 levels, then
// the user's. A lead whose cwd is a subfolder of a project still finds the
// project's agents, as the harness does (E: the harness resolves project agents
// from the project root). With no `.git` within 8 levels only the cwd's own
// folder is used, exactly as before, so an unrelated parent is never searched.
// A parent whose agents folder IS the user's (cwd under the home folder) is
// skipped here: it comes last, as the user scope.
//
// The session's own project folder (CLAUDE_PROJECT_DIR, set by the harness for
// hooks) is searched after the cwd chain and before the user's folder, so it
// only fills a miss: when the cwd chain finds the name, the cwd's project wins
// even if CLAUDE_PROJECT_DIR names another project (E: the harness's own order
// is not verified). It exists for a lead whose cwd drifted to a folder with no
// `.git` (the config folder, 2026-10-15), which otherwise missed every project
// agent and recorded its spawns as unpinned.
export function projectAgentRoots(cwd) {
  const userAgents = join(claudeDir(), 'agents');
  const same = (a, b) => {
    const x = resolve(a), y = resolve(b);
    return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
  };
  const out = [];
  if (cwd) {
    out.push(join(cwd, '.claude', 'agents'));
    let chain = null;
    try {
      let d = resolve(String(cwd));
      const walked = [];
      for (let i = 0; i < 8; i++) {
        walked.push(d);
        if (existsSync(join(d, '.git'))) { chain = walked; break; }
        const up = dirname(d);
        if (up === d) break;
        d = up;
      }
    } catch { chain = null; }
    for (const d of (chain || []).slice(1)) {
      const a = join(d, '.claude', 'agents');
      if (!same(a, userAgents) && !out.some((o) => same(o, a))) out.push(a);
    }
  }
  const pd = claudeProjectDir();
  if (pd) {
    const a = join(resolve(pd), '.claude', 'agents');
    if (!same(a, userAgents) && !out.some((o) => same(o, a))) out.push(a);
  }
  if (!out.some((o) => same(o, userAgents))) out.push(userAgents);
  return out;
}
export function agentDefinition(type, cwd) {
  if (!type) return null;
  const t = String(type);
  const colon = t.indexOf(':');
  if (colon > 0) {
    const plugin = t.slice(0, colon);
    const name = t.slice(colon + 1);
    if (!name || UNSAFE_AGENT_NAME.test(plugin) || UNSAFE_AGENT_NAME.test(name) || name.includes(':')) return null;
    const dir = pluginAgentsDirFor(plugin, cwd);
    return dir ? readAgentDefFile(join(dir, `${name}.md`)) : null;
  }
  if (UNSAFE_AGENT_NAME.test(t)) return null;
  const roots = projectAgentRoots(cwd);
  for (const root of roots) {
    const d = readAgentDefFile(join(root, `${t}.md`));
    if (d) return d;
  }
  if (isLadderAgentName(t)) return readAgentDefFile(join(ownAgentsDir(), `${t}.md`));
  return null;
}

// The writer a review brief names on its `WRITER:` line (hooks/spawn-guard.mjs,
// lib/brief-directives.mjs), resolved to the (model, effort) resolveRoute()
// needs to size a parity-sized review (reviewer parity: F3, then F4/F2/F1).
// `value` is the rest of the line; markdown emphasis and backticks are
// dropped, and it is read as tokens split on whitespace, "/" and "@".
// Two forms, tried in this order:
//   - a model, then an optional effort: `opus/xhigh`, `opus xhigh`,
//     `opus at xhigh`, `Opus 5.5 xhigh`, `claude-opus-5-5/xhigh`, `opus`.
//     The model token must BE a tier alias (any case), optionally with a
//     "claude-" prefix and numeric version parts (`opus-5.5`,
//     `claude-opus-5-5`) — never a word that merely contains one
//     (`my-opus-helper` is an agent name, not opus). A leading "Claude",
//     version numbers ("5.5") and the fillers "at", "on", "with" and
//     "effort" are skipped; the next token must then be an exact effort
//     level. Any other word there is reported (effortIssue 'not-understood',
//     effortToken) and the writer is used on its model alone.
//   - an agent name (`ac-opus-xhigh`, `agent-companion:ac-opus-xhigh`, a
//     project or user agent), when the first token is not a model: resolved
//     through agentDefinition() to its frontmatter model and effort, where
//     the harness itself reads them. An effort level after the name counts
//     only when the definition states none (`my-agent/high`).
// A token that is both (an agent file named `opus.md`) reads as the model.
// Returns { ok: true, model (tier alias), effort ('' when none is known),
// label, via: 'tier' | 'agent', agent, effortIssue, effortToken } or
// { ok: false, reason }. effortIssue is null, 'not-understood' (a word where
// the effort goes is not an effort level), 'none' (no effort named, on a
// model that takes one) or 'agent-none' (the agent's definition states none).
// Never throws.
const WRITER_FILLERS = new Set(['at', 'on', 'with', 'effort']);
export function writerFromDeclaration(value, cwd) {
  try {
    const tokens = String(value || '')
      .replace(/[`*]/g, ' ').replace(/__/g, ' ')
      .split(/[\s/@]+/)
      .map((t) => t.replace(/^[("'[]+/, '').replace(/[)"'\].,;:!?]+$/, ''))
      .filter(Boolean);
    if (!tokens.length) return { ok: false, reason: 'the WRITER line names nothing' };
    const cfg = modelTiers();
    const aliases = Object.keys(cfg.tiers || {});
    const takesEffort = (alias) => ((cfg.tiers || {})[alias]?.efforts || []).length > 0;
    // A tier alias, alone or with a "claude-" prefix and numeric version parts.
    const modelToken = (tok) => {
      const parts = tok.toLowerCase().split('-');
      if (parts[0] === 'claude') parts.shift();
      const words = parts.filter((x) => !/^\d+(?:\.\d+)*$/.test(x));
      return words.length === 1 && aliases.includes(words[0]) ? words[0] : null;
    };
    const ok = (model, effort, via, agent, effortIssue = null, effortToken = null) => ({
      ok: true, model, effort, label: routeLabelOf(model, effort), via, agent, effortIssue, effortToken,
    });

    const start = tokens[0].toLowerCase() === 'claude' && tokens.length > 1 ? 1 : 0;
    const model = modelToken(tokens[start]);
    if (model) {
      let j = start + 1;
      while (j < tokens.length && (/^v?\d+(?:\.\d+)*$/i.test(tokens[j]) || WRITER_FILLERS.has(tokens[j].toLowerCase()))) j += 1;
      if (j >= tokens.length) return ok(model, '', 'tier', null, takesEffort(model) ? 'none' : null);
      const ce = classifyEffort(tokens[j]);
      if (ce.known) return ok(model, ce.level, 'tier', null);
      return ok(model, '', 'tier', null, 'not-understood', tokens[j].slice(0, 40));
    }

    const name = tokens[0];
    const d = agentDefinition(name, cwd);
    if (d) {
      if (!d.model) return { ok: false, reason: `agent "${name}" states no model in its definition, so its tier follows its lead and cannot be read` };
      const cls = classifyModel(d.model);
      if (!cls.known) return { ok: false, reason: `agent "${name}" pins model "${d.model}", which is not in the tier table` };
      const own = d.effort ? classifyEffort(d.effort) : null;
      if (own && own.known) return ok(cls.alias, own.level, 'agent', name);
      const given = tokens[1] ? classifyEffort(tokens[1]) : null;
      if (given && given.known) return ok(cls.alias, given.level, 'agent', name);
      return ok(cls.alias, '', 'agent', name, takesEffort(cls.alias) ? 'agent-none' : null);
    }
    return {
      ok: false,
      reason: `"${name.slice(0, 60)}" is neither a model in the tier table (${aliases.join(', ')}) nor an agent definition found from this project`,
    };
  } catch {
    return { ok: false, reason: 'the tier table could not be read' };
  }
}

// Session ids that must never be treated as real activity: the guard-canary
// probe (checks.mjs, session_id starting `canary`) and this plugin's own test
// fixtures (`verify-`, `test-`, `fixture-`). Canary rows are dropped entirely,
// same as before this change — a probe must not inflate the metric it is
// checked against. The other three prefixes are NOT dropped: they are
// recorded, but routed to telemetry/fixtures.jsonl instead of the production
// stream, so a verification run can never again pollute real history the way
// `verify-opt-case-test-1` and `verify-nudge-session` once did.
function isCanarySession(sid) {
  return /^canary/i.test(String(sid || ''));
}
export function isFixtureSession(sid) {
  return /^(canary|verify-|test-|fixture-)/i.test(String(sid || ''));
}

function agentTypeMarkerName(t) {
  const safe = String(t).replace(/[^A-Za-z0-9._-]/g, '_');
  return `${safe}-${createHash('sha1').update(String(t)).digest('hex').slice(0, 8)}.seen`;
}

// Enforcement fails open on unknown types, but detection must not. Record them
// so the daily scout can dispatch a harness-surface review.
//
// Two refinements learned from real data: a type with its own definition file
// is a PROJECT-DEFINED agent, not drift — recording those buried the real signal
// under a project's own roster. And the same type was appended dozens of times
// in an afternoon; drift is a set, not a stream, so each type is recorded once.
//
// Dedup used to be read-check-append with no lock: two hook processes racing
// on the same brand-new type could both pass the check before either had
// appended, producing two rows for one type. It is now a `wx` (create,
// exclusive) marker file per type under state/agent-types/ — atomic on both
// Windows and POSIX — so only the ONE process whose create wins ever appends.
export function noteAgentType(p) {
  const t = p.agent_type;
  if (!t || KNOWN_AGENT_TYPES.has(t)) return;
  // The ladder's own rungs (bare or agent-companion:-namespaced), derived
  // from config/model-tiers.json: this plugin's own types, never drift.
  if (isLadderAgentName(t)) return;
  if (agentDefinition(t, p.cwd)) return; // defined somewhere: known, not drift
  const sid = p.session_id;
  try {
    if (isCanarySession(sid)) return; // probes must not create markers or rows
    const row = { at: new Date().toISOString(), agent_type: t };
    if (isFixtureSession(sid)) {
      // A fixture/verification session's sighting must never touch production
      // dedup state — a marker created here would silently suppress a REAL
      // sighting of the same type later. Record it for visibility only.
      try {
        writeFileSync(join(telemetryDir(), 'fixtures.jsonl'),
          JSON.stringify({ v: TELEMETRY_SCHEMA, ...row, session_id: String(sid), stream: 'unknown-agent-types.jsonl' }) + '\n',
          { flag: 'a' });
      } catch { /* fail open */ }
      return;
    }
    const dir = join(stateDir(), 'agent-types');
    try { mkdirSync(dir, { recursive: true }); } catch { /* fail open */ }
    try {
      writeFileSync(join(dir, agentTypeMarkerName(t)), '', { flag: 'wx' });
    } catch {
      return; // EEXIST (already seen) or any other error: fail open, no append
    }
    appendLog('unknown-agent-types.jsonl', row);
  } catch { /* fail open */ }
}

export function isPremium(model) {
  if (!model) return false; // nothing named: the inheritance path handles it
  return classifyModel(model).premium;
}

// Small mutable state (streak counters, cursors, snapshots) — under the
// durable state root, not the plugin data directory, so it survives an
// uninstall same as telemetry does.
export function stateFile(name) {
  return join(stateDir(), name);
}

export function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  try { writeFileSync(file, JSON.stringify(value)); } catch { /* fail open */ }
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait: retry at once */ }
}

// Write text through a temp file renamed over the target, so a reader never
// sees a half-written file. On Windows a reader holding the target open for
// the instant of its read makes the replace fail with EPERM/EBUSY, so the
// rename is retried briefly, then falls back to a direct write. Never throws;
// returns whether the file now holds `text`.
export function writeTextAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  try {
    writeFileSync(tmp, text);
    for (let i = 0; ; i += 1) {
      try { renameSync(tmp, file); return true; } catch (e) {
        if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) break;
        sleepSync(10);
      }
    }
  } catch { /* temp write failed: fall through to the direct write */ }
  try { unlinkSync(tmp); } catch { /* already renamed or never written */ }
  try { writeFileSync(file, text); return true; } catch { return false; }
}

// writeJson through writeTextAtomic. Never throws.
export function writeJsonAtomic(file, value) {
  writeTextAtomic(file, JSON.stringify(value));
}

// Emitted telemetry is a PUBLIC CONTRACT, not an internal detail — other tools
// read these files. Every record carries the schema version that produced it, so
// a consumer can skip records from a major version it does not understand
// instead of silently misreading them. Consumers must tolerate unknown fields.
// See docs/TELEMETRY.md.
// Fit of an ACTUAL model/effort against what the table says the task needs.
// recommend answers "what should this run on?" before the spawn; this answers
// "is what is running right?" — the same table, read in the other direction.
// Model dominates: a wrong tier is the finding, effort refines it. Pass
// `expected` directly for reviewer parity, else it resolves from the task.
export function evaluateFit({ model, effort = '', weight, kind = 'bounded', consequence = 'routine', expected = null, parity = false, effortOverAt = 1 }) {
  const exp = expected || effortFor(weight, kind, consequence);
  const a = classifyModel(model);
  const e = classifyModel(exp.model);
  const modelDelta = a.known ? a.rank - e.rank : null;
  const eff = String(effort || '').toLowerCase();
  const sup = effortSupported(model, eff);
  let effortDelta = null;
  let effortNote = '';
  if (!eff) effortNote = 'no effort given';
  else if (!sup.ok) effortNote = sup.reason;
  else if (exp.effort) effortDelta = classifyEffort(eff).rank - classifyEffort(exp.effort).rank;
  else if (effortSupported(exp.model, 'high').ok) effortNote = `${exp.model} is expected with no effort named (e.g. a writer given without one); effort is not compared`;
  else effortNote = `${exp.model} takes no effort parameter; effort is not comparable`;

  const expLabel = `${exp.model}${exp.effort ? '/' + exp.effort : ''}`;
  let verdict;
  let reason;
  if (modelDelta === null) {
    verdict = 'unknown'; reason = `"${model}" is not in the tier table (the guards treat it as premium)`;
  } else if (modelDelta > 0) {
    verdict = 'over'; reason = `${a.alias} is ${modelDelta} tier(s) above ${expLabel}`;
  } else if (modelDelta < 0) {
    verdict = 'under'; reason = `${a.alias} is ${-modelDelta} tier(s) below ${expLabel}; the task exceeds the tier`;
  } else if (effortDelta !== null && effortDelta < 0) {
    verdict = 'under';
    reason = parity
      ? `reviewer effort ${eff} is below the parity route's ${exp.effort}; a reviewer may exceed the route's effort but must not drop below it`
      : `right model, effort too low: ${eff} where the table says ${exp.effort}`;
  } else if (effortDelta !== null && effortDelta >= effortOverAt && !parity) {
    verdict = 'over'; reason = `right tier; effort ${eff} is ${effortDelta} steps above ${exp.effort}`;
  } else {
    verdict = 'fit'; reason = `${a.alias || model}${eff ? '/' + eff : ''} matches the table (${expLabel})`;
  }

  // Over is a cost problem: hand the rest down, or warrant it if that is
  // honestly true. Under is a correctness problem: escalate, and treat what
  // was produced so far as suspect where it needed the missing capability.
  const w = typeof weight === 'number' ? weight : '<1-5>';
  const action = {
    fit: 'continue',
    over: a.premium
      ? `hand the remainder to ${expLabel}, or state "WARRANT: weight ${w} — <why the cheaper tier cannot do this>" if that is honestly true`
      : `finish the current step, then hand the remainder to ${expLabel}`,
    under: `escalate to ${expLabel}${e.premium ? ' with a WARRANT line' : ''}; re-check anything already produced that needed the missing capability`,
    unknown: 'add the model to config/model-tiers.json so it can be classified',
  }[verdict];

  return {
    verdict, reason, action, modelDelta, effortDelta, effortNote: effortNote || null,
    effortOnly: verdict === 'over' && modelDelta === 0,
    expected: exp,
    actual: { model, alias: a.alias, effort: eff || null, premium: a.premium },
  };
}

export const TELEMETRY_SCHEMA = 2;

// Append-only telemetry — durable, under telemetry/. A canary probe's row is
// dropped (as always). A fixture/verification session's row is redirected to
// telemetry/fixtures.jsonl (with the destination stream name stamped onto it)
// instead of ever touching the production stream — see isFixtureSession above.
export function appendLog(name, record) {
  try {
    const stamped = { v: TELEMETRY_SCHEMA, ...record };
    const sid = record?.session_id;
    if (isCanarySession(sid)) return;
    if (isFixtureSession(sid)) {
      writeFileSync(join(telemetryDir(), 'fixtures.jsonl'), JSON.stringify({ ...stamped, stream: name }) + '\n', { flag: 'a' });
      return;
    }
    writeFileSync(join(telemetryDir(), name), JSON.stringify(stamped) + '\n', { flag: 'a' });
  } catch { /* fail open */ }
}

// Record a guard firing. Without this the denial count is always zero, and a
// guard that has silently stopped matching is indistinguishable from one with
// nothing to deny — which is exactly the signal the calibration canary exists
// to raise. Call this BEFORE deny(), which exits the process. `outcome` is
// 'deny' unless a guard in warn mode records that it matched and let the
// call run ('warn': delegation_guard: warn) — still proof the guard fires.
// `rule` names which rule of the guard matched (the guard name when it has one rule) and `tool_use_id` ties the row to the call, so
// a catch can be judged from the transcript; a build whose hook input has no tool_use_id writes null. `extra` adds guard fields.
export function recordDenial(guard, payload, detail, outcome = 'deny', { rule = guard, ...extra } = {}) {
  appendLog('denials.jsonl', {
    at: new Date().toISOString(),
    session_id: String(payload?.session_id ?? ''),
    agent_type: payload?.agent_type,
    // Set only for a subagent's own call (the harness stamps agent_id on those), so a test probe's rows
    // can be told apart from a lead's; a lead's row carries no agent_id field at all.
    ...(callerIsSubagent(payload) ? { agent_id: String(payload.agent_id) } : {}),
    tool_name: payload?.tool_name,
    tool_use_id: typeof payload?.tool_use_id === 'string' && payload.tool_use_id ? payload.tool_use_id : null,
    guard,
    rule: String(rule),
    outcome,
    detail: String(detail ?? '').slice(0, 300),
    ...extra,
  });
}

// Bounded, positioned tail-read of a JSONL transcript: opens the file, seeks
// to `size - bytes`, reads only that tail, and parses lines that pass a cheap
// substring pre-filter before paying for JSON.parse. Never reads the whole
// file, never throws, returns [] on any error. Records come back oldest-first
// (newest last), matching file order. Generalised from the mechanism
// self-update.mjs used for its own narrower purpose (the newest `Reloaded: `
// marker) so a second caller does not have to reimplement seek-to-tail.
export function tailRecords(path, { bytes = 131072, filter = () => true, max = Infinity } = {}) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const { size } = fstatSync(fd);
    if (size === 0) return [];
    const start = Math.max(0, size - bytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    const lines = buf.toString('utf8').split('\n');
    // A tail read that doesn't start at byte 0 may begin mid-line; drop that
    // fragment rather than risk a false JSON.parse on a truncated record.
    if (start > 0) lines.shift();
    const out = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t || t[0] !== '{' || !filter(t)) continue;
      let rec;
      try { rec = JSON.parse(t); } catch { continue; }
      out.push(rec);
      if (out.length >= max) break;
    }
    return out;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

// The last `type:"assistant"` record's model and effort, read via the bounded
// tail-read above. `model` comes from `message.model`; `effort` is the
// record's own TOP-LEVEL `effort` field (distinct from `message.model`, which
// lives one level down). Returns null when the transcript is missing, empty,
// or has no assistant record in the tail window. With `deep: true` (the spawn
// guard's lead lookup only) a miss in that window is retried with the larger
// windows below; every other caller keeps the single 128 KB pass.
// `tail` is injectable so a test can count which windows were read.
export const DEEP_TAIL_WINDOWS = [1024 * 1024, 4 * 1024 * 1024];
export function lastAssistantMeta(path, { deep = false, tail = tailRecords } = {}) {
  if (!path) return null;
  const pick = (records) => {
    if (!records.length) return null;
    const last = records[records.length - 1];
    const model = last && last.message && typeof last.message.model === 'string' ? last.message.model : null;
    const effort = last && typeof last.effort === 'string' ? last.effort : null;
    return { model, effort };
  };
  const filter = (line) => line.includes('"type":"assistant"');
  const first = pick(tail(path, { filter }));
  if (!deep || (first && first.model)) return first;
  // The 128 KB window held no model (no assistant record, or the last one names none), which a large
  // attachment or blob at the end of the transcript causes. Read further back (1 MB, then the 4 MB cap),
  // only after the cheap pass found nothing, so a normal transcript never pays for the larger reads. A
  // re-read that would be no larger than the file is skipped: a small file is read once.
  let size;
  try { size = statSync(path).size; } catch { return first; }
  let prev = 131072;
  for (const bytes of DEEP_TAIL_WINDOWS) {
    if (size <= prev) break;
    const records = tail(path, { bytes, filter }).filter((r) => r && r.message && typeof r.message.model === 'string');
    const found = pick(records);
    if (found) return found;
    prev = bytes;
  }
  return first;
}

// The Claude Code BUILD a transcript was written under. Every non-queue
// record the harness writes carries a top-level `version` string (verified
// directly against real transcripts, both top-level sessions and nested
// `subagents/agent-<id>.jsonl` files) — SPAWNING RULE 2 (operator-approved
// 2026-09-23) needs this to decide whether the CALLING session predates
// config/model-tiers.json's aliasResolution.minClaudeCodeVersion floor,
// because a session keeps the build it started with and the desktop app
// bundles its own build separate from the `claude` CLI on PATH: shelling out
// to `claude --version` (what scripts/detect.mjs does for the daily scout)
// answers a different question than "what build is THIS session on". Read
// via the same bounded tail as lastAssistantMeta() — the build does not
// change mid-session, so any record in the tail window carries the answer.
// Returns null when the path is missing, unreadable, or carries no version.
export function sessionBuildVersion(path) {
  if (!path) return null;
  const records = tailRecords(path, { filter: (line) => line.includes('"version":') });
  if (!records.length) return null;
  const last = records[records.length - 1];
  return typeof last.version === 'string' ? last.version : null;
}

// Which transcript belongs to the SPAWN'S CALLER (not the new subagent, which
// does not exist yet at PreToolUse time). Preference order, per the PreToolUse
// payload shape:
//   1. p.agent_transcript_path, when the payload carries one.
//   2. When the caller is itself a sub-agent (p.agent_id set), the nested
//      per-agent transcript the harness writes alongside the parent's —
//      <dirname(transcript_path)>/<basename(transcript_path,'.jsonl')>/subagents/agent-<agent_id>.jsonl
//      — but only if that file actually exists; a constructed path is a guess,
//      not a fact.
//   3. p.transcript_path (the plain top-level case: caller is the main thread).
export function callerTranscriptPath(p) {
  if (p && p.agent_transcript_path) return p.agent_transcript_path;
  if (p && p.agent_id && p.transcript_path) {
    const dir = dirname(p.transcript_path);
    const base = basename(p.transcript_path, '.jsonl');
    const candidate = join(dir, base, 'subagents', `agent-${p.agent_id}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return (p && p.transcript_path) || null;
}

// Write a hook's reply to stdout in full, then exit 0 (never returns). Use this, not
// process.stdout.write() followed by process.exit(), for any reply that can grow with the
// caller's input (an updatedInput that echoes a prompt or a command).
//
// Why: Node writes to a pipe asynchronously on Linux and macOS, and process.exit()
// discards what has not gone out yet. Claude Code reads a hook's stdout through a pipe, so
// a reply larger than the pipe buffer (64 KB on a plain Linux pipe; CI saw the cut at about 143 KB)
// arrived cut off, as invalid JSON, and the hook's additions were lost. (Node docs, "A note on process I/O": files synchronous on
// Windows and POSIX, TTYs asynchronous on Windows and synchronous on POSIX, pipes synchronous
// on Windows and asynchronous on POSIX.)
//
// Here the bytes go out with fs.writeSync on fd 1 (blocking on a pipe; if the fd is
// non-blocking, a full pipe throws EAGAIN and the loop waits and retries). A reader that
// makes no progress for STDOUT_STALL_MS (only reachable on a non-blocking fd; on a blocking
// one the write simply waits for the reader, as it always did), a closed pipe or any other write
// error ends the attempt: the hook then exits 0 with what it could send, which Claude Code
// treats as no opinion. It never throws, so a hook's catch-all (passthrough) cannot run after it.
// scripts/pr-wait.mjs uses the same writeSync(1) idea for its final line.
//
// In a hook-dispatcher worker thread (inDispatchWorker()) fd 1 is the dispatcher's own stdout, not this handler's: the text goes
// through process.stdout (piped to the dispatcher, which merges the handlers' replies), then process.exit(0) ends this worker only.
// Measured on Node 26: a 3 MB write followed by exit arrives whole at the parent.
const STDOUT_STALL_MS = 5000;
export function writeAndExit(text) {
  if (inDispatchWorker()) {
    try { process.stdout.write(String(text ?? '')); } catch { /* fail open: exit 0 below */ }
    process.exit(0);
  }
  try {
    const buf = Buffer.from(String(text ?? ''), 'utf8');
    let off = 0;
    let lastProgress = Date.now();
    let nap = null;
    while (off < buf.length) {
      try {
        off += writeSync(1, buf, off, buf.length - off);
        lastProgress = Date.now();
      } catch (e) {
        if (!e || (e.code !== 'EAGAIN' && e.code !== 'EWOULDBLOCK')) break;
        if (Date.now() - lastProgress > STDOUT_STALL_MS) break;
        if (!nap) nap = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(nap, 0, 0, 2); // 2 ms
      }
    }
  } catch { /* fail open: exit 0 below */ }
  process.exit(0);
}

// No allow() helper, on purpose: permissionDecision "allow" also skips the
// permission prompt, and no hook here is entitled to decide that. A hook that
// lets a call through says so with passthrough() (or, to add a note or an
// updatedInput, with JSON that carries no permissionDecision).
// tests/no-allow-decision.test.mjs holds every hook to it.

export function deny(reason) {
  // Some reasons carry caller text (a worker-wait deny can name the Monitor description), and a cut-off deny would
  // read as no decision, so it goes out whole like every reply that can grow.
  writeAndExit(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }));
}

// Exit silently without a decision — the call proceeds normally.
export function passthrough() { process.exit(0); }

// ---------------------------------------------------------------------------
// Hook-process timing (option hook_timing_telemetry, default on). Passive: one
// row per hook PROCESS, appended to telemetry/hook-timing.jsonl as the process
// exits, so the cost of "one Node process per registered hook" can be read off
// real use before anyone decides on a dispatcher. Read with
// `node scripts/hook-timing.mjs`; fields in docs/TELEMETRY.md.
//
// Lives in this file, not a module of its own, because every hook loads
// context.mjs and each extra module file costs every hook load. It arms itself
// only when the running script is a file directly under a `hooks/` directory
// (a hook process); a test, a CLI or an importer of this module is untouched.
//
// Never changes a hook: the exit listener reads two clocks, writes one line and
// returns; it sets no exit code, prints nothing, and every failure is swallowed.
// CPU is process.cpuUsage() (user+system since the process began, so Node's own
// startup is in it). Wall is performance.now() since performance.timeOrigin,
// which Node takes at the start of its own bootstrap: the OS creating the
// process and loading node.exe come before it and are not counted.
// The listener's own work (the write) is not part of the measurement.
export const HOOK_TIMING_FILE = 'hook-timing.jsonl';
export const HOOK_TIMING_ROTATED = 'hook-timing.1.jsonl';
// Growth bound and history length. When the live file reaches HOOK_TIMING_MAX_BYTES the rotated files shift up one place
// (hook-timing.1.jsonl -> .2 ... the oldest, .5, is dropped) and the live file becomes .1. So up to 5 x 8 MiB of history
// survives a rotation, plus the live file (at most about 48 MiB on disk).
// Default's source: at peak the plugin wrote 350 rows a minute (measured 2026-12-10) at about 373 bytes a row, so 5 hours
// (the 4-hour watch window plus margin) is about 39 MB; 5 files of 8 MiB (41.9 MB) cover it right after a rotation, the
// worst case. Before 0.36.15 one 8 MiB file was kept: about 63 minutes at peak.
export const HOOK_TIMING_MAX_BYTES = 8 * 1024 * 1024;
export const HOOK_TIMING_GENERATIONS = 5;
const hookTimingGen = (n) => (n === 0 ? HOOK_TIMING_FILE : `hook-timing.${n}.jsonl`);
// Every hook-timing file in `dir`, oldest first, the live file last. Readers use this so they see all kept history.
export function hookTimingFiles(dir) {
  const out = [];
  for (let n = HOOK_TIMING_GENERATIONS; n >= 0; n--) out.push(join(dir, hookTimingGen(n)));
  return out;
}
// The daily summary (telemetry/hook-slow-daily.json, hooks/lib/hook-slow-daily.mjs) counts each rotated file once, in the release
// watch tick or `node scripts/hook-timing.mjs`, never here: reading and counting one full file takes about 50 ms. What a rotation
// does is one small read: if the oldest file (about to be overwritten) is not counted yet, rename it to hook-timing.parked.<n>.jsonl
// (at most 3 at a time) so the next count still finds it. A file is told apart by its first line (the same key as fileKey() in
// hook-slow-daily.mjs; a test keeps the two equal). Every failure is swallowed and the shift below goes on.
function parkOldestUncounted(dir) {
  try {
    const oldest = join(dir, hookTimingGen(HOOK_TIMING_GENERATIONS));
    let fd = null; let key = null;
    try {
      fd = openSync(oldest, 'r');
      const buf = Buffer.alloc(1024);
      const n = readSync(fd, buf, 0, 1024, 0);
      if (n > 0) key = buf.toString('utf8', 0, n).split('\n')[0].slice(0, 200) || null;
    } finally { if (fd !== null) closeSync(fd); }
    if (key === null) return;
    // The summary's first line lists the files counted; one 16 KiB read, the rows after it are never parsed here.
    let counted = false;
    let sfd = null;
    try {
      sfd = openSync(join(dir, 'hook-slow-daily.json'), 'r');
      const sb = Buffer.alloc(16384);
      const sn = readSync(sfd, sb, 0, 16384, 0);
      const st = sb.toString('utf8', 0, sn);
      const cut = st.indexOf('\n');
      if (cut > 0) counted = JSON.parse(st.slice(0, cut)).folded.includes(key);
    } catch { /* no summary yet, or unreadable: not counted */ } finally { if (sfd !== null) { try { closeSync(sfd); } catch { /* closed */ } } }
    if (counted) return;
    for (let n = 1; n <= 3; n++) {
      const p = join(dir, `hook-timing.parked.${n}.jsonl`);
      if (!existsSync(p)) { renameSync(oldest, p); return; }
    }
  } catch { /* no oldest file, or a racing process: the shift decides */ }
}
// Rotate when the live file is full. Same rename semantics as before (renameSync over the target); a failure, a missing file or
// a racing process that already rotated is swallowed. The size is read right before the shift.
function rotateHookTiming(dir) {
  const file = join(dir, HOOK_TIMING_FILE);
  try {
    if (statSync(file).size < HOOK_TIMING_MAX_BYTES) return;
    parkOldestUncounted(dir);
    for (let n = HOOK_TIMING_GENERATIONS - 1; n >= 1; n--) {
      try { renameSync(join(dir, hookTimingGen(n)), join(dir, hookTimingGen(n + 1))); } catch { /* generation not there yet */ }
    }
    renameSync(file, join(dir, HOOK_TIMING_ROTATED));
  } catch { /* no file yet, or a racing process already rotated it */ }
}

let hookTimingPayload = null;
// readStdin() reports each non-empty hook input here; the first one wins.
function hookTimingSeen(p) {
  if (hookTimingPayload === null && p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).length) hookTimingPayload = p;
}

// The dispatcher (hooks/dispatch.mjs) loads this file only to write its own timing rows through appendHookTimingRows(); it is not a
// handler, so it arms none of the per-hook machinery below (a second, empty row for it, the reviewer skip).
function isHookProcess() {
  const script = process.argv[1];
  return !!script && /\.mjs$/i.test(script) && basename(dirname(resolve(script))) === 'hooks' && basename(script) !== 'dispatch.mjs';
}

// In a dispatcher worker the handler's output is counted as it is written (process.stdout.write is wrapped below), so its row can
// say whether it printed anything and how much; standalone rows carry none of the dispatch fields.
let dispatchOutChars = 0;
if (inDispatchWorker() && isHookProcess()) {
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    try { dispatchOutChars += typeof chunk === 'string' ? chunk.length : (chunk && chunk.length) || 0; } catch { /* counting only */ }
    return realWrite(chunk, ...rest);
  };
}

// The payload of a worker whose code never called readStdin(): the stdin text the dispatcher handed over.
function dispatchPayload(d) {
  try {
    let raw = typeof d.stdin === 'string' ? d.stdin : '';
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const p = raw.trim() ? JSON.parse(raw) : null;
    return p && typeof p === 'object' && !Array.isArray(p) ? p : null;
  } catch { return null; }
}

function writeHookTiming(cpuMicros, startMs, wallMs, exitCode) {
  if (!opt('hook_timing_telemetry', true)) return;
  const d = dispatchInfo();
  const p = hookTimingPayload || (d && dispatchPayload(d)) || {};
  const sid = String(p.session_id ?? '');
  if (isFixtureSession(sid)) return; // verification and canary runs never reach the production stream
  const dir = telemetryDir();
  const file = join(dir, HOOK_TIMING_FILE);
  rotateHookTiming(dir);
  const t0 = Math.round(startMs);
  const row = {
    v: TELEMETRY_SCHEMA,
    hook_version: pluginVersion(),
    at: new Date(t0 + Math.round(wallMs)).toISOString(),
    hook: basename(process.argv[1]).replace(/\.mjs$/i, ''),
    event: typeof p.hook_event_name === 'string' ? p.hook_event_name : (d && typeof d.event === 'string' ? d.event : null),
    tool: typeof p.tool_name === 'string' ? p.tool_name : null,
    call: typeof p.tool_use_id === 'string' && p.tool_use_id ? p.tool_use_id : null,
    session_id: sid,
    cpu_ms: Math.round(cpuMicros / 100) / 10,
    wall_ms: Math.round(wallMs * 10) / 10,
    t0,
    t1: t0 + Math.round(wallMs),
  };
  if (d) {
    // A handler run by the dispatcher (cpu_ms above is this thread's CPU, not the process's). The dispatcher writes the row itself
    // for a handler that times out or crashes before it gets here.
    if (typeof d.handlerId === 'string' && d.handlerId) row.handler = d.handlerId;
    row.via = 'dispatch';
    row.out = dispatchOutChars > 0;
    row.outcome = !exitCode ? 'ok' : `exit:${exitCode}`;
    row.chars = dispatchOutChars;
  }
  appendFileSync(file, JSON.stringify(row) + '\n');
}

// The dispatcher's own rows (hook: "dispatch", and the rows of handlers it ended before they could write theirs): plain objects from
// hooks/lib/dispatch-run.mjs timingRows(), written under the same switch, fixture filter and rotation as writeHookTiming().
export function appendHookTimingRows(rows) {
  if (!opt('hook_timing_telemetry', true)) return;
  const live = (rows || []).filter((r) => r && !isFixtureSession(r.session_id));
  if (!live.length) return;
  const dir = telemetryDir();
  const file = join(dir, HOOK_TIMING_FILE);
  rotateHookTiming(dir);
  appendFileSync(file, live.map((r) => JSON.stringify({ v: TELEMETRY_SCHEMA, hook_version: pluginVersion(), ...r })).join('\n') + '\n');
}

// ---------------------------------------------------------------------------
// Reviewer sessions (API reviews on the Agent SDK, scripts/lib/api-sdk-run.mjs).
//
// The SDK reviewer is the TOP-LEVEL session of its own Claude Code process and loads this
// plugin, so every lead-only hook would misfire on it (the delegation guard blocks the 4th
// execution call in a row, which would cripple a reviewer). api-sdk-run sets
// AC_REVIEWER_SESSION=1 in the child environment only. A hook process whose script is in
// REVIEWER_OFF_HOOKS exits here, at once and silently (= passthrough), before it reads its
// input or does any work. Everything not listed keeps running: the safety guards (bash-tail's
// resource gate; poll-guard's kill-by-name, plugin-uninstall, env-dump, push-delete and
// python-stdin guards, which skip only their poll and worker-wait advisories in a reviewer
// session) and the neutral record or efficiency hooks. The full table, hook by hook, is in
// the README ("Reviewer sessions"). Without the variable nothing here does anything.
export const REVIEWER_SESSION_ENV = 'AC_REVIEWER_SESSION';
export const isReviewerSession = (env = process.env) => String((env && env[REVIEWER_SESSION_ENV]) || '') === '1';
export const REVIEWER_OFF_HOOKS = Object.freeze([
  // lead and orchestration behaviour
  'delegation-guard', 'standing-rules', 'advisory-b', 'struggle-detector', 'settings-journal',
  'self-update', 'scout-surface', 'ladder-check', 'git-brief', 'telemetry-send',
  // spawn, worker and routine hooks (their tools are not in a reviewer's toolset)
  'spawn-guard', 'spawn-log', 'resume-guard', 'coordinator-gate', 'subagent-brevity', 'review-verdict', 'runaway-check', 'runaway-notice',
  'question-dialog', 'cloud-routine-pin', 'routine-placement', 'routine-pin-check',
]);
if (isHookProcess() && isReviewerSession() && REVIEWER_OFF_HOOKS.includes(basename(process.argv[1]).replace(/.mjs$/i, ''))) process.exit(0);

if (isHookProcess()) {
  process.on('exit', (code) => {
    try {
      // Both clocks first: nothing below is counted in the row. In a dispatcher worker the CPU is the thread's own
      // (process.cpuUsage() there is the whole dispatcher process, every handler's thread included) and the clock origin is the
      // worker's start; a Node without threadCpuUsage falls back to the process figure.
      // performance.now() and timeOrigin in a worker are the PROCESS's (measured on Node 26: a worker started 1.5 s into the
      // dispatcher reads 1.5 s at its first line); nodeTiming.environment is when this worker's own environment was created, so
      // the worker's span is measured from there.
      const origin = inDispatchWorker() ? Number(performance.nodeTiming && performance.nodeTiming.environment) : 0;
      const since = Number.isFinite(origin) && origin > 0 ? origin : 0;
      const wallMs = performance.now() - since;
      const cpu = (inDispatchWorker() && typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : null) || process.cpuUsage();
      writeHookTiming(cpu.user + cpu.system, performance.timeOrigin + since, wallMs, code);
    } catch { /* fail open: a timing row is never worth a hook's exit */ }
  });
}
