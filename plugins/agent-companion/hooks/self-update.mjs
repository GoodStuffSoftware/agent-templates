// SessionStart + UserPromptSubmit — say when THIS SESSION is running plugins
// older than what is actually installed, for EVERY installed plugin, not just
// this one.
//
// Keeping a plugin current is the harness's job: Claude Code's own plugin
// autoupdater runs at startup whenever its auto-updater switch is on, and the
// built-in commands (`claude plugin marketplace update`, `claude plugin
// update`) cover the case where it is off — the daily local scout runs them.
// This hook does not update anything. It answers one question:
//
//   Was any plugin updated after this session last loaded its plugins?
//
// "Loaded" happens at SessionStart (source startup, or resume in a FRESH
// process; /resume inside a running process keeps that process's load time,
// told apart by CLAUDE_PID, see noteProcessLoad in lib/context.mjs) and again
// on `/reload-plugins` — which does NOT fire SessionStart, but does write an
// unambiguous `Reloaded: N plugins · ...` record into the session transcript.
// So `loadedAt` for a session is the LATER of: the last real SessionStart, and
// the newest such marker seen in the transcript. Once observed, both are
// persisted per session_id, because the marker scrolls out of a transcript
// that keeps growing, and a persisted fact does not need to stay visible to
// stay true.
//
// A plugin is stale in this session iff its applicable installed_plugins.json
// entry's `lastUpdated` is after `loadedAt`. "Applicable" is the user-scope
// entry, or a project-scope entry whose projectPath covers this session's cwd
// when one exists (project shadows user, same as the harness's own load
// order). Nothing else — no snapshots, no version diffing.
//
// One thing timestamps alone cannot catch: on desktop, a session can load
// from an app-extracted per-session bundle rather than the installed cache
// copy, and that bundle can already be behind AT STARTUP — loadedAt is "now"
// at that point, so no installed_plugins.json entry will ever look newer than
// it. The running-vs-installed VERSION check (self-check, via import.meta.url
// so it can't be fooled by cache-path assumptions) is the only thing that
// catches that case, so it stays, merged into the same stale set so the two
// mechanisms never produce two notices.
//
// Shown once per session per distinct (plugin, lastUpdated) pair, so an
// operator who does not act on the first notice is not nagged on every
// prompt, but a second update landing while they are still stale notifies
// again.
//
// Channel: systemMessage only, no hookSpecificOutput.additionalContext — shown
// to the user, never added to the model's context, zero tokens. Matches the
// official hooks documentation: "For UserPromptSubmit hooks, use
// hookSpecificOutput.additionalContext instead [of systemMessage] to inject
// text into Claude's context" (Claude Code hooks guide) — systemMessage alone
// surfaces to the user only, on every hook event, including both events this
// file is registered for.
//
// Zero side effects, zero tokens on a quiet day. Fails open on every error.

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import {
  readStdin, opt, passthrough, sessionIsSubagent, stateFile, readJson, writeJson, tailRecords, noteProcessLoad, appendLog, telemetryDir, pathKey,
} from './lib/context.mjs';

// Overridable only for tests (the plugin's verification suite needs to point
// at fixture files without touching the operator's real ~/.claude). Never
// read from anywhere but these env vars + os.homedir().
function homeRoot() {
  return process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir();
}
function installedPluginsPath() {
  return process.env.AGENT_COMPANION_INSTALLED_PLUGINS_OVERRIDE
    || join(homeRoot(), '.claude', 'plugins', 'installed_plugins.json');
}
// Same AGENT_COMPANION_HOME_OVERRIDE covers these two — a test fixture is one
// directory standing in for ~, not three separate knobs to keep in sync.
function settingsJsonPath() {
  return join(homeRoot(), '.claude', 'settings.json');
}
function globalHookPath() {
  return join(homeRoot(), '.claude', 'hooks', 'agent-companion-staleness.mjs');
}

// GLOBAL HOOK HANDOFF — see shims/global-hooks/agent-companion-staleness.mjs
// for the full mechanism. Short version: a plugin-registered hook's own path
// is bound to one installed-plugin-cache folder for the life of a session, so
// THIS script — whose job is noticing staleness — is itself subject to the
// staleness it reports. The global shim lives at a fixed path instead and
// re-resolves the installed copy fresh on every run, so it can never go
// stale. Once that shim is registered as a user-level hook, both it AND this
// plugin-registered copy fire on the same events, and they must not produce
// two notices. Only the plugin-registered copy can see what THIS session
// actually loaded (via import.meta.url in runningPlugin(), below) — that is
// the self-check, and it is the one thing timestamps alone cannot catch (an
// app-extracted bundle that was already stale at startup). So the split is:
// the plugin-registered copy detects the global hook, records what it loaded
// for this session_id, and says nothing; the global invocation (marker env
// set by the shim) does the full check — timestamps across all plugins, plus
// the self-check using the recorded loaded version — and emits the one
// merged notice. Cheap, read-only parse; called on every invocation, so kept
// to a single small file read.
function globalHookRegistered() {
  try {
    const settings = JSON.parse(readFileSync(settingsJsonPath(), 'utf8'));
    const target = normalizePath(globalHookPath());
    for (const event of ['SessionStart', 'UserPromptSubmit']) {
      const groups = settings?.hooks?.[event];
      if (!Array.isArray(groups)) continue;
      for (const g of groups) {
        const hks = Array.isArray(g?.hooks) ? g.hooks : [];
        for (const h of hks) {
          const args = Array.isArray(h?.args) ? h.args : [];
          if (args.some((a) => normalizePath(a) === target)) return true;
        }
      }
    }
    return false;
  } catch {
    return false; // no settings.json, malformed, whatever: act as not-installed
  }
}

// True when the user settings enable the agent-companion plugin, i.e. a plugin-registered copy runs at this load.
function pluginCopyEnabled() {
  try {
    const ep = JSON.parse(readFileSync(settingsJsonPath(), 'utf8'))?.enabledPlugins;
    return !!ep && Object.keys(ep).some((k) => k.startsWith('agent-companion@') && ep[k] === true);
  } catch { return false; }
}

// The running copy, read from ITS OWN plugin.json — not from CLAUDE_PLUGIN_ROOT
// alone and not from parsing the cache path, both of which assume a specific
// load shape (marketplace cache) that an app-extracted per-session bundle does
// not follow. import.meta.url is the one thing that cannot lie about which
// file is actually executing.
function runningPlugin() {
  try {
    const here = fileURLToPath(import.meta.url); // .../hooks/self-update.mjs
    const root = join(dirname(here), '..');
    const pj = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
    if (pj && pj.version && pj.name) return { name: pj.name, version: pj.version };
  } catch { /* fall through to the env fallback */ }
  try {
    const root = process.env.CLAUDE_PLUGIN_ROOT;
    if (!root) return null;
    const pj = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
    if (pj && pj.version && pj.name) return { name: pj.name, version: pj.version };
  } catch { /* give up: no running-version answer, stay silent */ }
  return null;
}

function loadInstalledPlugins() {
  try {
    const j = JSON.parse(readFileSync(installedPluginsPath(), 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null; // missing or malformed: no answer, stay silent
  }
}

// Windows paths arrive with backslashes and inconsistent case; normalise both
// sides the same way before comparing.
function normalizePath(p) {
  let s = String(p || '').replace(/\\/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return process.platform === 'win32' ? s.toLowerCase() : s;
}
function cwdUnder(cwd, projectPath) {
  const a = normalizePath(cwd);
  const b = normalizePath(projectPath);
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`);
}

// One effective installed_plugins.json entry per plugin, for THIS session:
// the project-scope entry whose projectPath covers cwd if one exists
// (project shadows user, same as the harness's own load order), else the
// user-scope entry. Entries for other projects are ignored entirely.
function effectiveEntries(installedJson, cwd) {
  const out = new Map();
  const table = installedJson && (installedJson.plugins || installedJson);
  if (!table || typeof table !== 'object') return out;
  for (const key of Object.keys(table)) {
    const baseName = key.split('@')[0];
    const raw = table[key];
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    let userEntry = null;
    let projectEntry = null;
    for (const e of list) {
      if (!e || typeof e !== 'object') continue;
      if (e.scope === 'user') {
        if (!userEntry) userEntry = e;
      } else if (e.projectPath && cwdUnder(cwd, e.projectPath)) {
        // Prefer the most specific (longest) projectPath match.
        if (!projectEntry || String(e.projectPath).length > String(projectEntry.projectPath).length) {
          projectEntry = e;
        }
      }
    }
    const chosen = projectEntry || userEntry;
    if (chosen && chosen.lastUpdated && chosen.version) out.set(baseName, chosen);
  }
  return out;
}

// Numeric per-component semver compare (major.minor.patch only — none of
// these plugins ship prerelease/build suffixes). Returns null when either
// string does not parse, so callers can treat "can't tell" the same as "no
// news": stay silent rather than guess with a string comparison that would
// call "0.9.0" newer than "0.13.2".
function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

// One telemetry row per notice shown, on either event and from either copy (`copy`), beside the session-load rows above.
// `running` and `installed` are this plugin's versions; `notified` is what the notice named. Never changes the hook output.
function noteNotice(sessionId, cwd, running, entries, rec, staleList) {
  try {
    const global = Boolean(process.env.AGENT_COMPANION_GLOBAL_HOOK);
    const selfName = running ? running.name : 'agent-companion';
    const entry = entries.get(selfName);
    appendLog('self-update.jsonl', {
      at: new Date().toISOString(), session_id: sessionId, project: pathKey(cwd), kind: 'notice', copy: global ? 'global' : 'plugin',
      running: (global ? rec.loadedVersion : (running && running.version)) || null,
      installed: (entry && entry.version) || null,
      self: staleList.some((s) => s.name === selfName),
      notified: staleList.map((s) => ({ plugin: s.name, installed: s.version })),
      shown: true,
    });
  } catch { /* telemetry never changes the hook */ }
}

// Tail-read the transcript for the newest `Reloaded: ` marker written by
// `/reload-plugins`. Only the last TAIL_BYTES are ever read — a positioned
// read, never the whole file — because a transcript can run into the tens of
// MB and this hook has a 5s budget on UserPromptSubmit.
const TAIL_BYTES = 128 * 1024;

function newestReloadTimestamp(transcriptPath) {
  if (!transcriptPath) return null;
  // Mechanism (open/fstat/seek-to-tail/readSync/drop-first-fragment/close) now
  // lives in the shared tailRecords() helper in lib/context.mjs; this keeps
  // only the pre-filter and the record-shape check that are specific to the
  // `Reloaded: ` marker. Behaviour is unchanged.
  const records = tailRecords(transcriptPath, {
    bytes: TAIL_BYTES,
    filter: (line) => line.includes('"subtype":"local_command"') && line.includes('Reloaded: '),
  });
  let best = null;
  for (const rec of records) {
    if (rec && rec.type === 'system' && rec.subtype === 'local_command'
      && typeof rec.content === 'string' && rec.content.includes('Reloaded: ') && rec.timestamp) {
      const ms = Date.parse(rec.timestamp);
      if (!Number.isNaN(ms) && (best === null || ms > best)) best = ms;
    }
  }
  return best;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const STATE_FILE = 'version-notice-state.json';

// { "<session_id>": { loadedAt: <ms|null>, shown: ["name@lastUpdated", ...], at: <ms> } }
// `loadedAt` is this session's best-known "plugins loaded" instant (see the
// header comment). `shown` is every (plugin, lastUpdated) pair already
// notified this session, so a repeat check of an unchanged stale set stays
// silent. `at` is the last time this record was touched at all, and is what
// pruning keys off — a session that stops existing (ended, or the operator
// moved on) has its record dropped a week later so the file cannot grow
// without bound across the life of a machine.
function loadState() {
  const file = stateFile(STATE_FILE);
  const st = readJson(file, {});
  const now = Date.now();
  const pruned = {};
  for (const [sid, r] of Object.entries(st)) {
    if (r && typeof r.at === 'number' && now - r.at <= WEEK_MS) pruned[sid] = r;
  }
  return { file, state: pruned };
}

function buildMessage(prefix, staleList) {
  const shown = staleList.slice(0, 4).map((s) => `${s.name} ${s.version}`).join(', ');
  const extra = staleList.length > 4 ? `, +${staleList.length - 4} more` : '';
  const verb = staleList.length > 1 ? 'were' : 'was';
  return `${prefix}: ${shown}${extra} ${verb} updated after this session loaded its plugins`
    + ' — type /reload-plugins to load them (its sub-agents pick them up too).';
}

// One telemetry row per real session load (startup or fresh resume): the running copy, the installed one, whether the stale
// notice was shown. `recovered` = this load runs the installed version and the previous row for the same project had shown
// the notice while running != installed (ledger: stale-copy sessions that then recovered). Never changes the hook output.
function noteSelfUpdate(p, sessionId, cwd, running, entries, rec, shown) {
  try {
    if (p.hook_event_name !== 'SessionStart' || (p.source !== 'startup' && p.source !== 'resume')) return;
    const selfName = running ? running.name : 'agent-companion';
    // An unknown input is written as null, never dropped: under the global hook SessionStart runs alongside the plugin copy,
    // so the loaded version is usually not recorded yet; an absent installed entry is likewise null.
    // One row per session start: when a plugin copy runs, it writes the row (it knows its own version, no state-file race);
    // the global copy writes only when there is no plugin copy, and then `running` is unknown (null).
    if (process.env.AGENT_COMPANION_GLOBAL_HOOK && pluginCopyEnabled()) return;
    const runningVersion = (process.env.AGENT_COMPANION_GLOBAL_HOOK ? rec.loadedVersion : (running && running.version)) || null;
    const entry = entries.get(selfName);
    const installed = (entry && entry.version) || null;
    // The row carries a short hash of the folder (path:<12 hex>), never the path itself.
    const project = pathKey(cwd);
    const same = runningVersion !== null && runningVersion === installed;
    let recovered = false;
    if (same && project) {
      const prev = tailRecords(join(telemetryDir(), 'self-update.jsonl'), { bytes: 262144, filter: (l) => l.includes('"project"') });
      // Look back through this project's rows, newest first, to the last row that ran the installed version: a stale
      // row where the notice was shown, anywhere in that stretch (a resume shows no notice and must not hide it), counts.
      // A notice row counts only when it was about this plugin running an older version; one about another plugin would end the
      // stretch early.
      const mine = prev.filter((r) => r && r.project === project && (r.kind !== 'notice' || (r.self === true && r.running !== r.installed)));
      for (let i = mine.length - 1; i >= 0; i--) {
        const r = mine[i];
        if (r.running === r.installed) break;
        if (r.shown === true) { recovered = true; break; }
      }
    }
    appendLog('self-update.jsonl', {
      at: new Date().toISOString(), session_id: sessionId, project, running: runningVersion, installed, shown: Boolean(shown), recovered,
    });
  } catch { /* telemetry never changes the hook */ }
}

try {
  const p = readStdin();
  // SessionStart also fires inside a subagent that compacts (the payload carries agent_id).
  // This is the lead's own text; a worker neither needs it nor should pay for it again.
  if (sessionIsSubagent(p)) passthrough();
  if (!opt('version_notice', true)) passthrough();

  const sessionId = String(p.session_id || 'unknown');
  const cwd = p.cwd || process.cwd();
  const { file, state } = loadState();
  const rec = state[sessionId] || { loadedAt: null, shown: [], loadedVersion: null };

  if (p.hook_event_name === 'SessionStart') {
    // Only a real load moves loadedAt. `clear`/`compact` are not plugin
    // reloads and must not reset the baseline. A `resume` is a load only in
    // a fresh process: /resume inside a running process keeps the copy that
    // process loaded, so its loadedAt is that process's load time
    // (noteProcessLoad, keyed on CLAUDE_PID). `loadedAtFrom` records which,
    // so readers that must not over-trust "now" (the spawn guard's stamp,
    // via sessionLoadedAt) can tell.
    if (p.source === 'startup' || p.source === 'resume') {
      const pl = noteProcessLoad(p.source, sessionId);
      if (p.source === 'startup') {
        rec.loadedAt = pl.loadedAt ?? Date.now();
        rec.loadedAtFrom = 'startup';
      } else if (pl.fresh === true) {
        rec.loadedAt = pl.loadedAt ?? Date.now();
        rec.loadedAtFrom = 'resume';
      } else if (pl.fresh === false && pl.loadedAt != null) {
        rec.loadedAt = pl.loadedAt;
        rec.loadedAtFrom = 'resume-in-process';
      } else {
        rec.loadedAt = Date.now();
        rec.loadedAtFrom = 'resume-unverified';
      }
    }
  } else if (p.hook_event_name === 'UserPromptSubmit') {
    const marker = newestReloadTimestamp(p.transcript_path);
    if (marker !== null && (rec.loadedAt == null || marker > rec.loadedAt)) {
      rec.loadedAt = marker;
      rec.loadedAtFrom = 'reload';
    }
  }

  if (rec.loadedAt == null) {
    // No baseline for "what this session loaded" — from either event — and
    // none stored from before. Record now and say nothing: guessing stale
    // without a baseline is exactly the false positive this hook must avoid.
    rec.loadedAt = Date.now();
    rec.loadedAtFrom = 'first-seen';
    rec.at = Date.now();
    state[sessionId] = rec;
    writeJson(file, state);
    passthrough();
  }

  const running = runningPlugin();
  const isGlobalInvocation = !!process.env.AGENT_COMPANION_GLOBAL_HOOK;

  // Handoff: a plugin-registered invocation, once the global hook exists,
  // only ever records what it loaded and stays silent — see the
  // globalHookRegistered() comment above for why. Skipped entirely when we
  // ARE the global invocation (no point checking our own registration).
  if (!isGlobalInvocation && globalHookRegistered()) {
    if (running) rec.loadedVersion = running.version;
    // The global copy emits the notice; this row says whether it will (running older than installed).
    const selfEntry = effectiveEntries(loadInstalledPlugins(), cwd).get(running ? running.name : 'agent-companion');
    const cmpSelf = running && selfEntry ? compareSemver(running.version, selfEntry.version) : null;
    noteSelfUpdate(p, sessionId, cwd, running, effectiveEntries(loadInstalledPlugins(), cwd), rec, cmpSelf !== null && cmpSelf < 0);
    rec.at = Date.now();
    state[sessionId] = rec;
    writeJson(file, state);
    passthrough();
  }

  const entries = effectiveEntries(loadInstalledPlugins(), cwd);

  const staleMap = new Map(); // baseName -> entry
  for (const [name, entry] of entries) {
    if (Date.parse(entry.lastUpdated) > rec.loadedAt) staleMap.set(name, entry);
  }
  // Self-check: merges into the SAME map, so a stale self-bundle plus a stale
  // other plugin still produce exactly one notice.
  if (isGlobalInvocation) {
    // Under the shim, `running` always resolves to the INSTALLED copy (the
    // shim always imports that one), so running-vs-entry here would compare
    // a version to itself. The only honest signal is what THIS session's own
    // plugin-registered hook actually loaded, recorded above by that
    // invocation before it handed off. It can be missing on the very first
    // SessionStart if the global hook happens to fire before the
    // plugin-registered one — harness ordering between a plugin hook and a
    // user-level hook on the same event is not guaranteed. Left unchecked
    // that one time is fine: both fire again on the next UserPromptSubmit,
    // by which point the recording has certainly happened, so the self-check
    // is delayed at most one turn, never lost.
    const selfName = running ? running.name : 'agent-companion';
    if (rec.loadedVersion) {
      const entry = entries.get(selfName);
      if (entry) {
        const cmp = compareSemver(rec.loadedVersion, entry.version);
        if (cmp !== null && cmp < 0) staleMap.set(selfName, entry);
      }
    }
  } else if (running) {
    // No global hook installed: exactly today's 0.15.0 behaviour.
    const entry = entries.get(running.name);
    if (entry) {
      const cmp = compareSemver(running.version, entry.version);
      if (cmp !== null && cmp < 0) staleMap.set(running.name, entry);
    }
  }

  const shownSet = new Set(rec.shown || []);
  const staleList = [...staleMap.entries()]
    .map(([name, entry]) => ({ name, version: entry.version, key: `${name}@${entry.lastUpdated}` }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const hasNew = staleList.some((s) => !shownSet.has(s.key));

  if (staleList.length === 0 || !hasNew) {
    noteSelfUpdate(p, sessionId, cwd, running, entries, rec, false);
    rec.at = Date.now();
    state[sessionId] = rec;
    writeJson(file, state); // still persist the prune / loadedAt even on a no-op
    passthrough();
  }

  noteSelfUpdate(p, sessionId, cwd, running, entries, rec, staleMap.has(running ? running.name : 'agent-companion'));
  for (const s of staleList) shownSet.add(s.key);
  rec.shown = [...shownSet];
  rec.at = Date.now();
  state[sessionId] = rec;
  writeJson(file, state);
  noteNotice(sessionId, cwd, running, entries, rec, staleList);

  process.stdout.write(JSON.stringify({
    systemMessage: buildMessage(running ? running.name : 'agent-companion', staleList),
  }));
  process.exit(0);
} catch {
  passthrough(); // never break a session
}
