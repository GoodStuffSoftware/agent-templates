// Deterministic signal detection for the daily calibration scout.
//
// Everything here is a hash, a count, or a diff — no model judgement. That is
// deliberate: if an LLM decides from keywords whether something changed, the
// triggering becomes nondeterministic, and a scout that silently misses a signal
// is WORSE than a fixed cadence, because you believe you are covered.
//
// The model's job starts where this script ends: read these signals, decide
// which heavy routine is warranted, write the summary.
//
// Emits JSON to stdout: { changed: bool, signals: [...], baseline: {...} }

import { execSyncHidden } from './lib/proc.mjs';
import { readLinesCounted, unreadNote } from './lib/read-lines.mjs';
import { readFileSync, existsSync, writeFileSync, appendFileSync, readdirSync, statSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { recordRun, ackCommandFor, DEFAULT_REPEAT_DAYS } from './lib/scout-handoff.mjs';
import {
  modelTiers, tierEffortProblems, telemetryDir as resolveTelemetryDir, stateFile, claudeDir, opt, parseSemver, semverBelow,
  homeRoot, stateRoot, configFilePath, resolveRoute, isLadderAgentName, routingProfileState,
  readInstalledPlugins, pluginEntries, scopeKey, versionBelow, compareVersions,
  LOAD_SETTLE_MS, TRUSTED_LOAD_SOURCES, scoutSuppressed, isStrayScopeEntry,
} from '../hooks/lib/context.mjs';
import { syncLegacy } from '../hooks/lib/state-sync.mjs';
import { telemetryCoverage } from './lib/coverage.mjs';
import {
  sweepAll, sweepAllCloud, filterNewOrStale, normalizeGitUrl, loadFingerprintKey,
} from './lib/publication-sweep.mjs';
import {
  discoverViaGh, discoverOwners, discoverFromClaudeProjects, discoverLocalCheckouts,
  defaultDevRoots, parseExtraSpec, publicNameTokens, marketplacePublicNames, defaultCheckVisibility, cachedVisibility,
  readClaudeJsonProjectPaths,
} from './lib/repo-discovery.mjs';
import { projectAgentDrift, driftCounts } from './lib/agent-drift.mjs';
import { churnVerdict, churnFreshness } from './lib/session-churn.mjs';
import { countsAsInherited } from './lib/spawn-ran-model.mjs';
import { runReleaseWatch } from './lib/release-watch.mjs';
import { ossWatchDetector } from './lib/oss-watch.mjs';
import { launchCheckup } from './lib/daily-checkup.mjs';
import { launchLedger, candidateSignal, repeatsFailureSignal, ledgerIncompleteSignal } from './lib/ledger-weekly.mjs';
import { longRuns } from './long-runs.mjs';
import { usageSignals } from './lib/usage/signals.mjs';
import { loadRegister, readState as readRegisterState, openFlags, scanChangelogToState, scanSignalsToState, scanDatesToState } from './lib/decision-register.mjs';
import { scanPinnedModels, findingKey } from './lib/pinned-model.mjs';
import { routineModelDrift, sessionRecordRoot } from './lib/routine-model-drift.mjs';
import { deriveTokens } from './lib/leak-scan-core.mjs';
import { makeScrubber } from './lib/scrub.mjs';
import { applyCadence, weeklyKinds, WEEKLY_KINDS_DEFAULT } from './lib/scout-cadence.mjs';
import { checkWindowDrift, settingForms } from './lib/cache-advisor.mjs';
import { stateDir as advisorStateDir } from '../hooks/lib/context.mjs';
import { sessionStartOverflow, overflowLine, readRules, isOperatorRule } from '../hooks/lib/rules.mjs';
import { promptAuditFindings, findingDetail, NEVER_REPEAT_DAYS } from './lib/prompt-audit.mjs';
import { checkRepoCiStatus, githubOwnerRepoFromUrl, repoCacheKey } from './lib/ci-status.mjs';
import { STREAK_FILE, attendedCoverage } from '../hooks/lib/delegation.mjs';
import { collect as collectCopies, staleBeyondGrace, STALE_GRACE_MS, strayCopies, STRAY_RULE } from './version.mjs';
import {
  resolveDesktopBuild, buildMtimeMs, scanMarkers, teamEvidence, versionKey as teammatesKey, decide as decideTeammates,
} from './lib/teammates-watch.mjs';

// The operator's raw OS handle(s), for scrubbing signal text.
function rawOsHandles() {
  const out = [];
  try { out.push(userInfo().username); } catch { /* no passwd entry */ }
  for (const k of ['USERNAME', 'USER']) if (process.env[k]) out.push(process.env[k]);
  out.push(basename(homeRoot()));
  return [...new Set(out.filter(Boolean))];
}

const splitListLocal = (v) => (v ? String(v).split(/[,;]/).map((s) => s.trim()).filter(Boolean) : []);

// publication_leak_token_file: an operator-authored private-token file, fed
// into EVERY sweep scan (universal — applies regardless of strict). Default
// ~/.claude/agent-companion/config/leak-tokens.txt (the old top-level place still works; the state root's config-shaped
// location) IF it exists; the option overrides the path. Never required —
// most operators have none, and a missing file is silently treated as "no
// token file", not an error.
function publicationTokenFile() {
  const configured = opt('publication_leak_token_file', '');
  if (configured) return configured;
  const defaultPath = configFilePath('leak-tokens.txt', stateRoot());
  return existsSync(defaultPath) ? defaultPath : null;
}

const existsSyncSafe = existsSync;

const argv = process.argv.slice(2);
const daysArg = (() => {
  const i = argv.indexOf('--days');
  return i >= 0 ? Number(argv[i + 1]) : 7;
})();

// --print-option <name>: print one plugin option's effective value (env, then settings, then the
// default below) and exit, so the scout routine can gate a step on it without a signal run.
// Only options listed here are answerable; any other name exits 2.
{
  const i = argv.indexOf('--print-option');
  if (i >= 0) {
    const PRINTABLE = { scout_plugin_update: true };
    const name = argv[i + 1];
    if (!name || !Object.hasOwn(PRINTABLE, name)) {
      process.stderr.write(`detect --print-option: unknown option${name ? ` ${name}` : ''}. Known: ${Object.keys(PRINTABLE).join(', ')}\n`);
      process.exit(2);
    }
    process.stdout.write(`${opt(name, PRINTABLE[name])}\n`);
    process.exit(0);
  }
}

// Recover any durable history left in the legacy plugin data directory FIRST.
// Fails open on its own (locked / errored -> {skipped}); the scout still runs
// against whatever is already in the state root.
const syncResult = syncLegacy();

// Durable state now lives under the state root (survives a plugin uninstall),
// not the plugin data directory — see hooks/lib/context.mjs. detect.mjs reads
// ONLY telemetryDir()/state, no more per-marketplace union: the import above
// has already merged every legacy sibling directory into this one place.
const telemetryDir = resolveTelemetryDir();
const jsonlUnread = []; // telemetry logs that exist but could not be read: said once, after the last readJsonl call (denials.jsonl)
function readJsonl(name) {
  const out = [];
  const f = join(telemetryDir, name);
  for (const l of readLinesCounted(f, { unread: jsonlUnread })) {
    if (!l) continue;
    try { out.push(JSON.parse(l)); } catch { /* torn line */ }
  }
  return out;
}

const baselineFile = stateFile('baseline.json');
const baseline = existsSync(baselineFile)
  ? JSON.parse(readFileSync(baselineFile, 'utf8'))
  : {};

const signals = [];
// A fake clock for date-dependent signals (retirement windows, routing-trial
// review dates) — tests inject AGENT_COMPANION_FAKE_NOW rather than waiting
// on the real calendar or reimplementing "days until" against Date.now().
// Unset in production, where this is exactly `new Date()`.
function nowDate() {
  const fake = process.env.AGENT_COMPANION_FAKE_NOW;
  return fake ? new Date(fake) : new Date();
}
const now = nowDate().toISOString();
const next = { checkedAt: now };

// Signal text is SCRUBBED before it leaves this process (see the end of this
// file): a git error message, a configured repo path or a hit sample can
// otherwise carry the operator's own machine layout — profile paths in any
// escaping, dev-root paths naming private projects, path-encoded project
// dirs, the OS handle, private repo URLs, private project names — into a
// push notification or scout-surface line. Scrubbing happens once, at the
// end, because only then is the set of KNOWN-PUBLIC repos (which stay
// readable) complete. Applied to EVERY signal, not just publication-leak
// ones. See lib/scrub.mjs.
let knownPublicForScrub = [];
// Kinds the operator suppressed (option scout_suppress) are dropped here, the one
// place a signal is made: not emitted, not counted.
const suppressedKinds = scoutSuppressed();
function sig(kind, detail, dispatch, severity) {
  if (suppressedKinds.has(kind)) return;
  signals.push({ kind, detail: String(detail ?? ''), dispatch, ...(severity ? { severity } : {}) });
}

// Advisory-only, additive signal: SUGGESTS the model-benchmark skill, never
// runs it (a real benchmark spends model calls and plan usage — this script
// only ever hashes/counts/diffs, per its own file banner). Fired alongside
// three conditions the operator asked this scout to flag: a genuinely new
// model alias in the routing table's own lineup (1c, below), an alias/
// version-floor drift signal (1 and 1b, this section), or a routing trial
// past its reviewBy (5b, below). Kept as its OWN signal kind with its OWN
// dispatch rather than folded into those signals' existing `dispatch`
// strings, because those are asserted exactly by tests/alias-version-floor
// and tests/routing-trial — changing them would be an unrelated behavior
// change to what those signals already mean.
function suggestModelBenchmark(reason) {
  sig('model_benchmark_suggested',
    `${reason} — consider running the model-benchmark skill to refresh the routing table's evidence. Suggestion only: this scout never runs it itself.`,
    'model-benchmark');
}

// The current directory's origin URL, '' outside a checkout or without an origin.
// stdio keeps git's stderr ("fatal: not a git repository") off the scout's own.
const originUrlHere = () => {
  try { return execSyncHidden('git remote get-url origin', { cwd: process.cwd(), encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
};

// --- 1. Harness version ------------------------------------------------
// The highest-value check. A renamed matcher or a new hook event does not
// error — the guards just stop firing, silently.
// Two version sources: the CLI on PATH (`claude --version`) and the Claude Code
// build the desktop app bundles (what desktop sessions run). A change in either
// raises ONE harness_version_changed naming each source. The first sighting of
// the desktop version is silent. A harness build does not change what a model
// alias resolves to, so a version change raises no model_benchmark_suggested.
// AGENT_COMPANION_FAKE_CLI_VERSION replaces the `claude --version` output (tests).
const bareVersion = (s) => String(s || '').replace(/\s*\(Claude Code\)\s*$/, '');
let cliVersionNow = null;
try {
  const v = process.env.AGENT_COMPANION_FAKE_CLI_VERSION
    || execSyncHidden('claude --version', { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  next.version = v;
  cliVersionNow = v;
} catch {
  next.version = baseline.version ?? null;
  sig('harness_version_unreadable', 'could not run `claude --version`', 'manual-check');
}
// The cloud run has no desktop app: skip the read entirely.
const desktopBuild = process.env.CLAUDE_CODE_REMOTE_SESSION_ID ? null : resolveDesktopBuild();
next.desktopVersion = desktopBuild?.version ?? baseline.desktopVersion ?? null;
next.desktopVersionSource = desktopBuild?.source ?? baseline.desktopVersionSource ?? null;
// The two sources (EXECPATH, the newest build folder) can read different versions at the same time, so each one is
// remembered on its own: a change counts only when the SAME source reports a different version than it did last time.
const desktopBySource = { ...(baseline.desktopVersionBySource && typeof baseline.desktopVersionBySource === 'object' ? baseline.desktopVersionBySource : {}) };
// An older baseline has one version and maybe no source: treat it as the current source's last reading.
if (!Object.keys(desktopBySource).length && baseline.desktopVersion) {
  const src = baseline.desktopVersionSource || desktopBuild?.source;
  if (src) desktopBySource[src] = baseline.desktopVersion;
}
const prevSameSource = desktopBuild ? (desktopBySource[desktopBuild.source] ?? null) : null;
if (desktopBuild) desktopBySource[desktopBuild.source] = desktopBuild.version;
next.desktopVersionBySource = desktopBySource;
// The highest version any source reported: stable while the sources alternate (the teammates rescan key uses it).
const desktopKeyVersion = Object.values(desktopBySource).reduce((hi, v) => (!hi || semverBelow(parseSemver(hi) || [0], parseSemver(v) || [0]) ? v : hi), null);
{
  const cliChanged = cliVersionNow !== null && !!baseline.version && baseline.version !== cliVersionNow;
  const deskChanged = !!desktopBuild && !!prevSameSource && prevSameSource !== desktopBuild.version;
  if (cliChanged || deskChanged) {
    const cliText = cliChanged
      ? `CLI on PATH ${bareVersion(baseline.version)} -> ${bareVersion(cliVersionNow)}`
      : `CLI on PATH unchanged (${bareVersion(next.version)})`;
    const deskText = deskChanged
      ? `desktop app bundle ${prevSameSource} -> ${desktopBuild.version} (what desktop sessions run)`
      : `desktop app bundle unchanged (${next.desktopVersion ?? 'not seen'})`;
    sig('harness_version_changed', deskChanged ? `${deskText}; ${cliText}` : `${cliText}; ${deskText}`,
      'harness-surface-diff + guardrail-canary');
  }
}

// --- 1a. Host-version gates ---------------------------------------------
// config/host-version-gates.json (shipped, empty) and the user's own file of the same name list decisions that wait until EVERY host
// (the CLI and the desktop bundle) runs at least `minVersion`. When the lowest
// known version reaches it, raise one info finding per gate, once; the ids
// already raised are kept in baseline.hostVersionGatesRaised. An unknown
// desktop version (no app, or the cloud run) raises nothing.
try {
  const cliV = parseSemver(next.version);
  const deskV = parseSemver(next.desktopVersion);
  if (cliV && deskV) {
    const lowest = semverBelow(cliV, deskV) ? cliV : deskV;
    const lowestHost = lowest === cliV ? 'CLI' : 'desktop app bundle';
    // The shipped list (empty) plus the user's own file under <state root>/config/, merged by id (the user's entry wins).
    const readGates = (f) => { try { const g = JSON.parse(readFileSync(f, 'utf8')); return Array.isArray(g) ? g : []; } catch { return []; } };
    const byId = new Map();
    for (const g of [...readGates(join(import.meta.dirname, '..', 'config', 'host-version-gates.json')), ...readGates(configFilePath('host-version-gates.json'))]) {
      if (g && g.id) byId.set(g.id, g);
    }
    const gates = [...byId.values()];
    const raised = Array.isArray(baseline.hostVersionGatesRaised) ? [...baseline.hostVersionGatesRaised] : [];
    for (const g of gates) {
      const min = parseSemver(g && g.minVersion);
      if (!g || !g.id || !min || raised.includes(g.id) || semverBelow(lowest, min)) continue;
      sig('host_version_gate_reached',
        `gate "${g.id}": every host is at Claude Code ${g.minVersion} or newer (lowest: ${lowest.join('.')}, the ${lowestHost}). ${g.note || ''}`.trim(),
        'manual-check', 'info');
      raised.push(g.id);
    }
    next.hostVersionGatesRaised = raised;
  }
} catch { /* gate config unreadable: not a signal */ }

// --- 1b. Alias-resolution version floor ---------------------------------
// config/model-tiers.json's `aliasResolution.minClaudeCodeVersion` records
// the Claude Code version its per-alias `resolvesTo` facts (price, default
// effort, context, ...) hold from — per that config's own note, `opus`
// resolved to Opus 5 instead of Opus 5.5 on any build below v2.1.280. That
// floor was recorded as DATA but never checked against the running harness
// anywhere, so an operator two patch versions behind it (a real, live-
// verified case, not hypothetical) got routing advice for a model their
// `opus` alias might not actually resolve to, with nothing surfacing the
// gap. Reuses the version string section 1 above already fetched — no
// second `claude --version` call.
// parseSemver/semverBelow now live in hooks/lib/context.mjs — shared with
// hooks/spawn-guard.mjs's own build-floor warning and the audit's
// resolved-model mismatch check, so the "below the floor" definition cannot
// drift into three separate copies.
try {
  const cfg = modelTiers();
  const floor = cfg.aliasResolution?.minClaudeCodeVersion;
  const floorParsed = parseSemver(floor);
  for (const [label, ver] of [['CLI', next.version], ['desktop app bundle', next.desktopVersion]]) {
    const running = parseSemver(ver);
    if (floor && floorParsed && running && semverBelow(running, floorParsed)) {
      sig('alias_resolution_below_version_floor',
        `running Claude Code ${ver} (${label}) is below the ${floor} floor config/model-tiers.json's alias facts assume — ` +
        (cfg.aliasResolution.note || 'aliases (e.g. `opus`) may still resolve to an OLDER model than the routing table claims'),
        'routing-review');
      suggestModelBenchmark(`running Claude Code ${ver} (${label}) is below the alias-resolution floor ${floor}`);
    }
  }
  // floor present but running version unreadable this run: section 1 above
  // already raised harness_version_unreadable — nothing further to add here.
} catch { /* config unreadable: the audit reports that separately */ }

// --- 1d. Teammates watch ------------------------------------------------
// Desktop teammates (agent teams) have not worked since Claude Code 2.1.178,
// and the resume doctrine (continue only while warm and short) does not
// depend on them. When the
// installed Claude Code version changes (the CLI's, or the newest build the
// desktop app bundles), suggest the manual probe once; until a teammate shows
// up in a team config created after the change, keep looking for 21 days, and
// raise teammates_available when one does. The binary's team strings are only
// a change hint (they exist while teammates do not work). All logic and the
// evidence rule are in scripts/lib/teammates-watch.mjs.
try {
  const build = process.env.CLAUDE_CODE_REMOTE_SESSION_ID ? null : resolveDesktopBuild();
  const key = teammatesKey({ cli: next.version, desktop: desktopKeyVersion });
  const prevTm = baseline.teammates;
  const needScan = !prevTm || prevTm.versionKey !== key || !prevTm.markers;
  const markers = needScan ? (build ? scanMarkers(build.binary) : null) : prevTm.markers;
  const r = decideTeammates({
    prev: prevTm, key, markers, nowMs: nowDate().getTime(),
    buildMtimeMs: build ? buildMtimeMs(build.binary) : null,
    evidenceFor: (sinceMs) => teamEvidence({ dir: claudeDir(), sinceMs }),
  });
  next.teammates = r.state;
  for (const s of r.signals) sig(s.kind, s.detail, s.dispatch);
} catch { /* teammates watch unreadable: not a signal */ }

// --- 1e. Claude Code release watch ----------------------------------------
// Section 1 only notices that the INSTALLED version changed; this reads the
// public changelog (at most once per 24 hours, a 3 s budget, silent offline,
// no child process) and keeps the items on what this plugin steers for the
// releases the operator has not yet been told about. The unseen releases stay
// in the signal until the SessionStart hook shows its one line and marks them
// seen. Skipped outright when the option is off or the signal is suppressed.
// Tests: AGENT_COMPANION_RELEASE_WATCH_NO_NET=1 forbids the request (the suite
// sets it), AGENT_COMPANION_RELEASE_WATCH_URL points it at a local server, and
// AGENT_COMPANION_RELEASE_WATCH_INSTALLED stands in for `claude --version`.
if (opt('release_watch', true) && !suppressedKinds.has('cli_release_available')) {
  try {
    const rw = await runReleaseWatch({
      // the newer of the CLI and the desktop bundle: a release already running in the app is not "available"
      installed: process.env.AGENT_COMPANION_RELEASE_WATCH_INSTALLED || (() => {
        // Only a desktop build read in THIS run counts: a remembered version from an app that is gone would hide releases.
        const c = parseSemver(next.version); const d = parseSemver(desktopBuild && desktopBuild.version);
        return c && d && semverBelow(c, d) ? desktopBuild.version : next.version;
      })(),
      stateFilePath: stateFile('release-watch.json'),
      detailsFilePath: stateFile('cli-release-details.md'),
      claudeDirPath: claudeDir(),
      nowMs: nowDate().getTime(),
      noNet: !!process.env.AGENT_COMPANION_RELEASE_WATCH_NO_NET,
      url: process.env.AGENT_COMPANION_RELEASE_WATCH_URL || undefined,
      // The decision register tests every item of the newer releases (same fetch, no extra
      // network). Only when the option is on and the signal is not suppressed.
      onParsed: opt('decision_register', true) && !suppressedKinds.has('decision_review_due')
        ? (parsed) => { try { scanChangelogToState(parsed, { nowT: nowDate().getTime() }); } catch { /* advisory */ } }
        : undefined,
    });
    if (rw.signal) sig('cli_release_available', rw.signal.detail, 'none');
  } catch { /* release watch is advisory: never block the scout */ }
}

// --- 1e2. npm library watch --------------------------------------------------
// New minor or major releases, deprecations and repository moves of the libraries we depend on or evaluated, plus
// packages we have not seen that fit our feature areas (scripts/lib/oss-watch.mjs). GETs to registry.npmjs.org only,
// at most once per 24 hours, silent offline. One signal with at most 5 flag lines and an "N more" line; nothing is
// injected into a session (hooks/scout-surface.mjs hides the kind). Tests: AGENT_COMPANION_OSS_WATCH_NO_NET=1
// forbids the request (the suite sets it).
if (!process.env.AGENT_COMPANION_OSS_WATCH_NO_NET) {
  try {
    const ow = await ossWatchDetector({ enabled: opt('oss_watch', true), suppressed: suppressedKinds, nowMs: nowDate().getTime() });
    if (ow) sig('oss_watch', ow.text, 'none');
  } catch { /* the library watch is advisory: never block the scout */ }
}

// --- 1f. Daily checkup ---------------------------------------------------
// Yesterday's plan usage (08:00Z to 08:00Z), worked out from the local
// transcripts with no model call: scripts/daily-checkup.mjs appends one line per
// day to state/daily-checkup-history.jsonl. It runs as a detached, hidden
// background process, so the scout never waits for it; at most one attempt per
// 3 hours, and only when the latest closed day is not yet covered. No scout
// signal: the next main session start shows one line (hooks/scout-surface.mjs).
// AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH=1 forbids the launch (the suite sets it).
try { launchCheckup({ nowT: nowDate().getTime() }); } catch { /* advisory: never block the scout */ }

// --- 1f1. Weekly feature ledger ----------------------------------------------
// The scout has no weekly cadence, so this is a 7-day freshness check (scripts/lib/ledger-weekly.mjs): when the newest
// state/ledger/ledger-*.json is older than 7 days, scripts/feature-ledger.mjs --html starts as a detached, hidden background process
// through the resource queue (never waited on). The deprecation candidates of the newest ledger go out as a signal; report-only.
try { launchLedger({ nowT: nowDate().getTime() }); } catch { /* advisory: never block the scout */ }
try {
  const cand = opt('feature_ledger', true) ? candidateSignal() : null;
  if (cand) sig('feature_deprecation_candidates', cand, 'none');
} catch { /* advisory: never block the scout */ }
// A weekly run's repeat list that failed leaves a note (the run itself prints nothing); one plain sentence until the next good run.
try {
  const bad = opt('feature_ledger', true) ? repeatsFailureSignal() : null;
  if (bad) sig('repeat_list_failed', bad, 'none');
} catch { /* advisory: never block the scout */ }
try {
  const part = opt('feature_ledger', true) ? ledgerIncompleteSignal() : null;
  if (part) sig('ledger_incomplete', part, 'none');
} catch { /* advisory: never block the scout */ }

// --- 1f2. Long runs ----------------------------------------------------------
// The operator's 2026-11-01 ruling is that a long run is looked at, not cut: the scout lists the workers that passed the long-run mark
// (150 steps, then every 100) in the last 24 hours, with the summary row each left behind (tools, failed commands, brief length) so the
// question "why did it take so long" has data. Informational only (dispatch none); silent when there are none.
try {
  const lr = longRuns({ since: '24h', now: nowDate().getTime() });
  if (lr.runs.length) sig('long_runs', lr.line, 'none');
} catch { /* the listing is advisory: never block the scout */ }

// --- 1g. Decision register ------------------------------------------------
// The operator's register of standing decisions (config/decision-register.json) is
// evaluated elsewhere (the daily checkup, and the changelog fetch above); this only
// reads its result: an invalid register, and which decisions are flagged for review.
// Both go to scout-latest.json; the SessionStart hook filters decision_review_due out
// of its generic line because piece 5 has a dedicated one. An absent register is silent.
if (opt('decision_register', true)) {
  try {
    const loaded = loadRegister();
    if (!loaded.ok && !loaded.absent) {
      sig('decision_register_invalid', `decision register invalid: ${(loaded.errors || []).slice(0, 3).join('; ').slice(0, 300)}. Run node scripts/decision-register.mjs --check`, 'none');
    } else if (loaded.ok) {
      // Same off switch as the signal path below: a suppressed decision_review_due writes no date flags either.
      if (!suppressedKinds.has('decision_review_due')) scanDatesToState({ nowT: nowDate().getTime() });
      const flagged = [...new Set(openFlags(readRegisterState(), loaded.register, nowDate().getTime()).map((f) => f.decision))];
      if (flagged.length) sig('decision_review_due', `decision review due: ${flagged.join(', ')}`, 'none');
    }
  } catch { /* the register is advisory: never block the scout */ }
}

// --- 1c. New model in the routing table's lineup ------------------------
// A model alias can be ADDED to config/model-tiers.json's `tiers` (a new
// release, or an existing one flipped `available: true`) without the
// benchmark ever having run a single cell against it — bench/runner.mjs's
// own CELLS table is a SEPARATE, hand-maintained list, so nothing connects
// "the routing table now names this alias" to "the benchmark evidence
// backing taskTypes.*.override actually covers it." Same freshness pattern
// as section 2's unknown-agent-types check: track the known set, fire only
// on a genuinely NEW arrival, never re-fire once seen.
try {
  const cfg = modelTiers();
  const availableAliases = Object.entries(cfg.tiers || {})
    .filter(([, spec]) => spec.available !== false)
    .map(([alias]) => alias)
    .sort();
  const seenAliases = new Set(baseline.knownModelAliases || []);
  const freshAliases = availableAliases.filter((a) => !seenAliases.has(a));
  next.knownModelAliases = availableAliases;
  // First run ever (no baseline.knownModelAliases at all): every alias is
  // "fresh" by construction, and that is not a real signal — it would fire
  // on every fresh install. Only fire once a baseline actually existed.
  if (baseline.knownModelAliases && freshAliases.length) {
    sig('new_model_in_lineup', `new model alias/tier in config/model-tiers.json: ${freshAliases.join(', ')}`, 'routing-review');
    suggestModelBenchmark(`new model alias/tier in the lineup: ${freshAliases.join(', ')}`);
  }
} catch { /* config unreadable: the audit reports that separately */ }

// --- 1c2. A tier's model id moved in the tier data ----------------------
// config/model-tiers.json names the model each alias resolves to. When a release
// moves one (haiku 4.5 -> 5.5, sonnet 5 -> 5.5) nothing else in the scout notices:
// 1c only sees a new alias, and the decision register's changelog windows start at
// a CLI version, so a model release between two CLI versions slips past both.
// This signal records the ids and fires when one differs from the last run. A
// baseline from before this signal existed (it has knownModelAliases but no
// knownTierModelIds) fires once, naming the current ids, because the earlier ones
// were never recorded. No baseline at all (a fresh install) is silent. The signal
// has no dispatch of its own: its job is to reach the decision register's `signal`
// triggers (scripts/lib/decision-register.mjs) and the operator's own review.
try {
  const cfg = modelTiers();
  const cur = {};
  for (const [alias, spec] of Object.entries(cfg.tiers || {})) {
    const id = spec?.resolvesTo?.modelId;
    if (typeof id === 'string' && id) cur[alias] = id;
  }
  next.knownTierModelIds = cur;
  const prev = baseline.knownTierModelIds;
  if (prev && typeof prev === 'object') {
    const moved = Object.keys(cur).filter((a) => prev[a] && prev[a] !== cur[a]).map((a) => `${a} ${prev[a]} -> ${cur[a]}`);
    if (moved.length) sig('model_tier_data_changed', `tier data moved: ${moved.join('; ')}. The alias now resolves to the newer model; a pinned id would not follow.`, 'none');
  } else if (baseline.knownModelAliases && Object.keys(cur).length) {
    sig('model_tier_data_changed', `tier data now names: ${Object.entries(cur).map(([a, id]) => `${a} ${id}`).join('; ')} (first record; earlier ids were not kept)`, 'none');
  }
} catch { /* config unreadable: the audit reports that separately */ }

// --- 1c3. Pinned full model ids -----------------------------------------
// A full model id pinned where the alias (sonnet, opus, haiku) would do never
// follows a release: the alias moves when Anthropic ships a new model, the id does
// not. A cloud routine pinned to claude-sonnet-5 kept running Sonnet 5 after
// Sonnet 5.5 shipped. Looks at the plugin's tier data, ~/.claude/scheduled-tasks,
// the settings files' model fields and agent definitions' `model:` (user level, and
// each known project's .claude). Cloud routines on claude.ai cannot be listed by a
// script: routines/calibration-scout-daily.md checks those. Advisory; reports only
// pins not seen on an earlier run. Option pinned_model_check (default true) turns it off.
if (opt('pinned_model_check', true) && !suppressedKinds.has('pinned_model_id')) {
  try {
    const claudeJsonPath = process.env.AGENT_COMPANION_DISCOVERY_CLAUDE_JSON || join(homeRoot(), '.claude.json');
    const listed = readClaudeJsonProjectPaths({ claudeJsonPath }) || [];
    const projects = [...new Set([process.cwd(), ...listed])]
      .filter((p) => existsSync(join(p, '.claude')))
      .slice(0, 200);
    const found = scanPinnedModels({ claudeDirPath: claudeDir(), projects, cfg: modelTiers() });
    const keys = found.map(findingKey);
    const known = new Set(baseline.knownPinnedModelIds || []);
    const fresh = found.filter((f) => !known.has(findingKey(f)));
    next.knownPinnedModelIds = keys;
    if (fresh.length) {
      sig('pinned_model_id',
        `${fresh.length} pinned model id(s): ${fresh.slice(0, 6).map((f) => f.text).join('; ')}${fresh.length > 6 ? '; ...' : ''}. An alias would do, and a pinned id never follows the next release.`,
        'manual-check');
    }
  } catch { /* fail open: a pin scan never blocks the scout */ }
}

// --- 1c4. Scheduled-run model and effort drift --------------------------
// The desktop app starts a scheduled run on the task's SKILL.md `model:` line, else on the
// composer's last-selected model; a folder effort pin is keyed to one model id and does
// nothing on another. Compares the last 48 h of scheduled-run session records with each
// task's model: line and the run folder's pin, and lists tasks that ran with no model: line
// (reported when that set changes). Reads only, starts no session, fails open.
if (!suppressedKinds.has('routine_model_drift')) {
  try {
    const res = routineModelDrift({
      sessionsRoot: sessionRecordRoot({ home: homeRoot() }),
      claudeDirPath: claudeDir(),
      nowMs: nowDate().getTime(),
    });
    if (res.drift.length) {
      sig('routine_model_drift',
        `${res.drift.length} scheduled run(s) in 48h differ from their pins: ${res.drift.slice(0, 4).join(' | ')}${res.drift.length > 4 ? ' | ...' : ''}. Fix: set a model: line (an alias) in the task's SKILL.md frontmatter.`,
        'manual-check', 'high');
    }
    const knownU = new Set(baseline.knownUnpinnedRoutines || []);
    next.knownUnpinnedRoutines = res.unpinned;
    if (res.unpinned.some((t) => !knownU.has(t))) {
      sig('routine_model_drift',
        `${res.unpinned.length} scheduled task(s) with no model: line start on the composer's last-selected model, so their effort pin may not apply: ${res.unpinned.slice(0, 8).join(', ')}${res.unpinned.length > 8 ? ', ...' : ''}. Add a model: alias line to each SKILL.md frontmatter (opus for the scout).`,
        'manual-check');
    }
  } catch { /* fail open */ }
}

// --- 1c5. Daily usage analysis ------------------------------------------
// Reads what scripts/usage-analysis.mjs left under the state root (latest summary, status, config
// marker). Zero tokens, writes nothing; emits only on a change, so a quiet day emits nothing.
// TODO(0.31.19): usage_llm_over_budget, with the opt-in LLM rater.
try {
  const u = usageSignals({ root: stateRoot(), nowMs: nowDate().getTime(), baseline });
  for (const s of u.signals) sig(s.kind, s.detail, s.dispatch, s.severity);
  Object.assign(next, u.next);
} catch { /* fail open */ }

// --- 2. Unknown agent types -------------------------------------------
// Enforcement fails open on these by design; detection must not.
// The ladder's own rungs (config/model-tiers.json `ladder[].agent`, bare or
// agent-companion:-namespaced) are this plugin's own types, never drift —
// filtered here too, so rows recorded before the guard learned that stop
// raising the signal.
const unknownRecords = readJsonl('unknown-agent-types.jsonl').filter((r) => !isLadderAgentName(r.agent_type));
if (unknownRecords.length) {
  const types = [...new Set(unknownRecords.map((r) => r.agent_type).filter(Boolean))];
  const seen = new Set(baseline.knownUnknowns || []);
  const fresh = types.filter((t) => !seen.has(t));
  next.knownUnknowns = types;
  if (fresh.length) {
    sig('new_agent_type', `unrecognised agent_type(s): ${fresh.join(', ')}`,
      'harness-surface-diff');
  }
}

// --- 3. Spawn + guardrail activity ------------------------------------
// A review-round denial writes a denied:true row (no model, no tool_use_id: nothing ran). It is not a spawn,
// and every count below (spawn_activity, spawnTotal, haiku leak, churn gate, zero_denials canary, stale copy)
// is of real spawns. telemetryCoverage (scripts/lib/coverage.mjs) counts denied rows on purpose: it asks
// "is the guard recording", and each denied row matches a transcript Agent call.
const spawns = readJsonl('spawns.jsonl').filter((s) => !s.denied);
const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
const recent = spawns.filter((s) => Date.parse(s.at) > dayAgo);
// "Premium" here means premium WITHOUT a routing reason. Under a table whose
// default tier is opus, counting every opus spawn would trip spend-deep-dive
// on ordinary routed traffic. A row carrying the spawn guard's boolean
// `routed` (true = the opus/fable model was a deliberate routing choice)
// counts only when routed === false; a row from before that field existed
// falls back to the model regex.
const isUnroutedPremium = (s) => /fable|opus/i.test(s.model || '')
  && (typeof s.routed === 'boolean' ? s.routed === false : true);
const premium = recent.filter(isUnroutedPremium);
// A built-in type that carries its own model (web-fetch) counts only when the model it RAN was premium: its row says
// '(inherited)', but the harness ran Haiku. See lib/spawn-ran-model.mjs.
const ranCache = new Map(); // one sidecar lookup per row, shared by both detectors
const inherited = recent.filter((s) => s.model === '(inherited)' && countsAsInherited(s, { unread: jsonlUnread, cache: ranCache }));
// A spawn can name its model and still inherit the lead's EFFORT (no effort in
// its definition; every built-in type) — the guard records that as
// spawn_effort_source 'inherited'. inherited_model_spawns cannot see it. 'inherited' means
// "the harness chose the effort", not "the lead's effort": since Claude Code 2.1.317 a
// subagent on a model different from the session's takes that model's saved or default effort.
const inheritedEffort = recent.filter((s) => s.spawn_effort_source === 'inherited' && countsAsInherited(s, { unread: jsonlUnread, cache: ranCache }));

next.spawnTotal = spawns.length;
if (recent.length) {
  // A clean day (no unrouted premium, no spawn without a model) is a count, not a finding:
  // severity 'info' keeps it in the scout output but out of the hand-off's unacknowledged list.
  const cleanDay = premium.length === 0 && inherited.length === 0;
  sig('spawn_activity',
    `${recent.length} spawns/24h; ${premium.length} unrouted premium; ${inherited.length} with no explicit model (a web-fetch spawn counts only when it ran Opus or Fable)`,
    premium.length > (baseline.premiumPerDay ?? 0) * 2 ? 'spend-deep-dive' : 'none',
    cleanDay ? 'info' : undefined);
}
next.premiumPerDay = premium.length;

// Inherited-model spawns are the exact mechanism behind unexamined premium
// fan-out: nothing chose the tier, the lead's model did.
if (inherited.length > 0) {
  sig('inherited_model_spawns',
    `${inherited.length} spawn(s) in 24h specified no model and inherited the lead's tier`,
    'routing-review');
}
if (inheritedEffort.length > 0) {
  sig('inherited_effort_spawns',
    `${inheritedEffort.length} spawn(s) in 24h set no effort (neither the call nor the agent definition), so the harness chose it: the lead session's effort when the spawn runs on the lead's model, that model's own saved or default effort when it names a different model (Claude Code 2.1.317 and later)`,
    'routing-review');
}

// --- 3b. Project-agent drift against the routing table -------------------
// Projects come from the scout's own local enumeration — ~/.claude.json's
// `projects` map (the publication sweep's primary source, same test env var),
// plus this run's cwd. Only projects with a .claude/agents directory are
// read, capped at PROJECT_DRIFT_MAX. Only agents that opt in with
// `routingType:` frontmatter can drift (lib/agent-drift.mjs).
const PROJECT_DRIFT_MAX = 200;
try {
  const claudeJsonPath = process.env.AGENT_COMPANION_DISCOVERY_CLAUDE_JSON || join(homeRoot(), '.claude.json');
  const listed = readClaudeJsonProjectPaths({ claudeJsonPath }) || [];
  // One project is often listed in both slash forms (and again by this run's cwd): fold to one.
  const seenProj = new Set();
  // A worktree copy's repo root is read too, so "the root is clean" is something the scout saw.
  const rootOfTree = (p) => {
    const m = /^(.*?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+[\\/]*$/.exec(String(p));
    return m ? m[1] : null;
  };
  const candidates = [process.cwd(), ...listed].flatMap((p) => [p, ...(rootOfTree(p) ? [rootOfTree(p)] : [])])
    .filter((p) => {
      const key = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
      const k = process.platform === 'win32' ? key.toLowerCase() : key;
      if (seenProj.has(k)) return false;
      seenProj.add(k);
      return true;
    })
    .filter((p) => existsSync(join(p, '.claude', 'agents')))
    .slice(0, PROJECT_DRIFT_MAX);
  const drifted = [];
  // The scout scrubs absolute paths and project names out of a signal, so a repo-root project shows
  // as a bare placeholder. Name a root "repo root" (numbered when several), a worktree by its tree.
  // A repo's .claude/worktrees/* folders are copies of the repo, so a stale agent definition in
  // the repo shows up once per worktree. The unit reported is the repository: a worktree folds
  // into its repo root (the root's own drift wins; otherwise the first drifted worktree's), and
  // the count of drifted worktree copies is appended.
  const treeRoot = (p) => {
    const m = /^(.*?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+[\\/]*$/.exec(String(p));
    return m ? m[1] : null;
  };
  const repoKey = (p) => {
    const key = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? key.toLowerCase() : key;
  };
  const repos = new Map(); // repo key -> { text: root's drift text | null, trees: [drift text of each drifted worktree] }
  for (const p of candidates) {
    const c = driftCounts(projectAgentDrift(p));
    const bad = c.below + c.above + c.inherits + c.unknownType + c.parityGaps + c.parityUnverifiable;
    if (!bad) continue;
    const text = [
      c.below && `${c.below} below`, c.above && `${c.above} above`, c.inherits && `${c.inherits} inherit effort`,
      c.unknownType && `${c.unknownType} unknown routingType`, c.parityGaps && `${c.parityGaps} writer(s) without a parity reviewer`,
      c.parityUnverifiable && `${c.parityUnverifiable} writer(s) with unverifiable parity`,
    ].filter(Boolean).join(', ');
    const root = treeRoot(p);
    const k = repoKey(root ?? p);
    const e = repos.get(k) || { text: null, trees: [] };
    if (root) e.trees.push(text); else e.text = text;
    repos.set(k, e);
  }
  let rootN = 0;
  // A repo whose root is clean and whose drift sits only in worktree copies (other sessions'
  // scratch checkouts) is reported as info: nothing in the repo itself needs fixing.
  const copiesOnly = [];
  for (const e of repos.values()) {
    const label = repos.size > 1 ? `repo root ${(rootN += 1)}` : 'repo root';
    const copies = e.trees.length ? ` (${e.trees.length} worktree cop${e.trees.length === 1 ? 'y' : 'ies'})` : '';
    if (e.text === null) copiesOnly.push(`${label}: clean; ${e.trees.length} worktree cop${e.trees.length === 1 ? 'y' : 'ies'} drift (${e.trees[0]})`);
    else drifted.push(`${label}: ${e.text}${copies}`);
  }
  if (drifted.length) {
    sig('project_agent_drift',
      `${drifted.length} project(s) have agents off the routing table: ${drifted.slice(0, 8).join('; ')}${drifted.length > 8 ? '; ...' : ''} — run /ac audit agent-defs in each`,
      'routing-review');
  }
  if (copiesOnly.length) {
    sig('project_agent_drift',
      `${copiesOnly.length} repo(s) have a clean root and agent drift only in worktree copies of other sessions: ${copiesOnly.slice(0, 8).join('; ')}${copiesOnly.length > 8 ? '; ...' : ''}; informational, the copies go away with their worktrees`,
      'none', 'info');
  }
} catch { /* fail open: a drift read never blocks the scout */ }

// --- 3b2. Haiku fit leak -----------------------------------------------------
// Spawns in the last 7 days whose recorded route (fit_expected, e.g. "haiku/medium") named a
// haiku rung but whose effective model was something else (a lead model change, a pinned project
// agent, an inherited model). spawns.jsonl carries no plan units per row, so the count and the
// top agent types are what is reported. Fail open.
// Fires at haiku_fit_leak_min_count or more leaks (shipped default 3).
function haikuLeakMin() {
  const n = Number(opt('haiku_fit_leak_min_count', 3));
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
}
function haikuFitLeak(rows, nowT, minCount = 3) {
  const since = nowT - 7 * 86400000;
  const leaked = rows.filter((s) => {
    if (!s || typeof s !== 'object') return false;
    const t = Date.parse(s.at);
    if (!(t > since)) return false;
    if (!/^haiku\b/i.test(String(s.fit_expected || ''))) return false;
    // A grid row records a weight the lead declared, not a routing decision: its haiku
    // expectation is not a route the lead then left, so it is not a leak.
    if (s.route_layer === 'grid') return false;
    // The brief stated its rung (`Rung: <why>`) and the guard honoured it: a choice, not a leak.
    if (s.rung_override === true) return false;
    return !/haiku/i.test(String(s.model || ''));
  });
  if (leaked.length < minCount) return null;
  const by = new Map();
  for (const s of leaked) {
    const k = String(s.subagent_type || s.spawned_by_agent_type || '(unknown)').slice(0, 60);
    const e = by.get(k) || { n: 0, models: new Set(), pinned: 0 };
    e.n += 1;
    e.models.add(String(s.model || '(inherited)'));
    if (s.project_pinned) e.pinned += 1;
    by.set(k, e);
  }
  const top = [...by.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 5)
    .map(([k, e]) => `${k} x${e.n} on ${[...e.models].join('/')}${e.pinned ? ` (${e.pinned} project-pinned)` : ''}`);
  return { count: leaked.length, top };
}
try {
  const leak = haikuFitLeak(spawns, nowDate().getTime(), haikuLeakMin());
  if (leak) {
    sig('haiku_fit_leak',
      `${leak.count} spawn(s) in 7 days routed to haiku ran on another model; top agent types: ${leak.top.join('; ')}. Plan units per spawn are not in spawns.jsonl; fix pinned agents (add effort: medium, drop the sonnet pin) or the lead model choice`,
      'routing-review');
  }
} catch { /* fail open */ }

// --- 3b3. Standing rules overflow ------------------------------------------------
// The session-start standing-rules block is cut at standing_rules_max_chars in file order; a rule that does not
// fit is dropped with only a note inside the block, which sessions ignored for a week (0.31.57). Renders the
// current config's block for a lead, a lead started by another session and a worker (hooks/lib/rules.mjs
// sessionStartBudget, the same layout the hook uses) and raises one signal naming the rules that would drop.
// A fresh install with no rules file, and the cloud (no local config), render the shipped rules, which fit.
// Rules the fire log shows as dropped over the last 7 days, in any place (session start, prompts, event turns, spawn
// briefs): which rule, how often, where, and whether it is the operator's own or built in. The log is large (tens of
// thousands of rows), so a line is parsed only when it carries `"dropped":true`; the file is read line by line whatever its size; a missing
// log gives nothing. Rows from before 0.36.21 have no `operator` flag: the rule is looked up in the current rules.
function droppedRuleFires(nowT, unread = null) {
  const file = join(telemetryDir, 'standing-rules-fires.jsonl');
  try {
    if (!existsSync(file)) return [];
    const since = nowT - 7 * 86400000;
    let own = null;
    const by = new Map();
    for (const line of readLinesCounted(file, { unread })) {
      if (!line.includes('"dropped":true')) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (!r || r.dropped !== true || typeof r.id !== 'string') continue;
      const t = Date.parse(r.ts);
      if (!(t > since)) continue;
      let operator = r.operator;
      if (typeof operator !== 'boolean') {
        if (own === null) { own = new Map(); try { for (const x of readRules().rules) own.set(x.id, isOperatorRule(x)); } catch { /* none */ } }
        operator = own.get(r.id) === true;
      }
      const place = String(r.scope || 'unknown');
      const k = `${r.id}\u0000${place}\u0000${operator}`;
      const e = by.get(k) || { id: r.id, place, operator, n: 0 };
      e.n += 1;
      by.set(k, e);
    }
    // Sorted by id, place: the order does not move with the counts, so the text only changes when the set of rules does.
    return [...by.values()].sort((a, b) => a.id.localeCompare(b.id) || a.place.localeCompare(b.place) || Number(a.operator) - Number(b.operator));
  } catch { return []; }
}

try {
  const over = sessionStartOverflow();
  const firesUnread = [];
  const fired = droppedRuleFires(nowDate().getTime(), firesUnread);
  const parts = [];
  if (firesUnread.length) parts.push(`the fire log could not be read, so dropped rules may be missing here (${unreadNote(firesUnread)})`);
  if (over.length) parts.push(`the session-start standing-rules block drops rules before they reach the model: ${over.map(overflowLine).join('; ')}`);
  if (fired.length) {
    const shown = fired.slice(0, 10).map((e) => `${e.id} x${e.n} in ${e.place} (${e.operator ? 'yours' : 'built in'})`).join('; ');
    parts.push(`in the last 7 days the fire log shows dropped rules: ${shown}${fired.length > 10 ? `; and ${fired.length - 10} more` : ''}`);
  }
  if (parts.length) {
    sig('standing_rules_overflow',
      `${parts.join('. ')}. ` +
      (over.length ? 'Session start: run `rules.mjs budget` (plugin scripts folder) for the sizes. ' : '') +
      (fired.length ? 'Spawn briefs and prompts: narrow the rule\'s `when` trigger so it fires less, or shorten the rule. ' : '') +
      'Either way keep a rule\'s long form in a spec or doc file, or raise standing_rules_max_chars',
      'manual-check');
  }
} catch { /* fail open */ }

// --- 3b4. Prompt texts due for an audit ------------------------------------------
// The texts that steer every session (standing rules, the orchestration skill, CLAUDE.md files, plugin skills) get audited on a
// cadence kept as plain data in scripts/lib/prompt-audit.mjs: after each plugin release or 30 days for the rules and the
// orchestration skill, when a new model family ships for CLAUDE.md files and plugin skills. Reports which set is due and why,
// names Claude Code's own `/doctor prompt-audit <path>`, and runs nothing. A set with no file of the user's own is skipped. A set with no
// record of an audit is "never audited", said at most once a week (baseline.promptAuditNeverSaid keeps that clock). The
// operator records an audit with `scout-ack.mjs prompt-audited <set>`.
{
  const said = { ...(baseline.promptAuditNeverSaid && typeof baseline.promptAuditNeverSaid === 'object' ? baseline.promptAuditNeverSaid : {}) };
  try {
    const nowT = nowDate();
    for (const f of promptAuditFindings({ now: nowT })) {
      if (f.never) {
        const last = Date.parse(said[f.id]);
        if (Number.isFinite(last) && nowT.getTime() - last < NEVER_REPEAT_DAYS * 86400000) continue;
        said[f.id] = nowT.toISOString();
      }
      sig('prompt_audit_due', findingDetail(f), 'manual-check');
    }
  } catch { /* advisory: never block the scout */ }
  next.promptAuditNeverSaid = said;
}

// --- 3c. Session churn (offline aggregate) ---------------------------------
// session-churn.jsonl is written by `transcript-harvest.mjs --churn`
// (lib/session-churn.mjs, where the thresholds are defined and explained).
// A missing or stale file is SAID, never read as "no churn": the signal would
// otherwise go quiet exactly when its refresh step stopped running. A missing
// file is only reported once there is spawn activity to churn over.
try {
  const churnPath = join(telemetryDir, 'session-churn.jsonl');
  const churnExists = existsSync(churnPath);
  const churnRows = readJsonl('session-churn.jsonl');
  const fresh = churnFreshness(churnExists ? statSync(churnPath).mtimeMs : null, { now: nowDate() });
  if (fresh.stale && (churnExists || spawns.length > 0)) {
    sig('session_churn', fresh.detail, 'manual-check');
  } else if (!fresh.stale) {
    const verdict = churnVerdict(churnRows, { now: nowDate() });
    if (verdict.fire) sig('session_churn', verdict.detail, 'routing-review');
  }
} catch { /* fail open */ }

// --- 3d. Budget and context notices (24h) -----------------------------------
// session-budget.jsonl: one row per session_budget_units crossing the lead was
// told about (hooks/lib/session-budget.mjs). subagent-context.jsonl: one row per
// subagent told its context passed subagent_context_notice_tokens, or that it
// compacted (hooks/subagent-context.mjs mid-run; hooks/runaway-check.mjs "stop"
// for a worker the mid-run hook did not reach). Counts only: both notices are
// advisory, and a day with none is not a finding.
try {
  const inDay = (r) => Date.parse(r.at) > dayAgo;
  const budget = readJsonl('session-budget.jsonl').filter(inDay);
  const ctx = readJsonl('subagent-context.jsonl').filter(inDay);
  if (budget.length || ctx.length) {
    const n = (k, v) => ctx.filter((r) => r[k] === v).length;
    const top = budget.reduce((m, r) => Math.max(m, Number(r.units) || 0), 0);
    sig('budget_notices',
      `${budget.length} session budget notice(s)${budget.length ? ` (highest ~${Math.round(top)} plan units)` : ''} and ${ctx.length} subagent context notice(s) in 24h`
      + `${ctx.length ? ` (${n('kind', 'compaction')} compaction, ${n('kind', 'size')} size; ${n('phase', 'mid-run')} mid-run, ${n('phase', 'stop')} only at stop)` : ''}`,
      'none');
  }
} catch { /* fail open */ }

// --- 4. Silent-failure canary -----------------------------------------
// A guard that stopped matching looks identical to one never tripped.
// Zero denials across a week of real spawn activity is a signal, not good news.
const denials = readJsonl('denials.jsonl');
// The last readJsonl call: every unread log is named here, once.
if (jsonlUnread.length) sig('telemetry_unread', `${unreadNote(jsonlUnread)}; figures that rest on these logs are missing or too low this run`, 'manual-check');
const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
const recentDenials = denials.filter((d) => Date.parse(d.at) > weekAgo);
const weekSpawns = spawns.filter((s) => Date.parse(s.at) > weekAgo);
if (weekSpawns.length > 20 && recentDenials.length === 0) {
  sig('zero_denials',
    `${weekSpawns.length} spawns in 7d and zero guard denials — guards may have stopped matching`,
    'guardrail-canary');
}

// The delegation guard's default scope ("attended") tells the operator's lead
// from a headless worker by CLAUDE_CODE_SESSION_ATTENDED, a variable Claude
// Code sets in hook env but does not document. Every counted main-thread call
// records what its env said (delegation-streak.json `attended`). A day of
// counted calls in which NO session's hooks saw it means the harness stopped
// setting it: an absent value counts, so headless workers are being counted
// (and under delegation_guard: block, stopped) again.
try {
  const cov = attendedCoverage(JSON.parse(readFileSync(stateFile(STREAK_FILE), 'utf8')), nowDate().getTime() - 24 * 60 * 60 * 1000);
  if (cov.recorded > 0 && cov.seen === 0) {
    sig('attended_env_missing',
      `${cov.recorded} session(s) made delegation-guard-counted main-thread calls in 24h and none saw CLAUDE_CODE_SESSION_ATTENDED — ` +
      'delegation_guard_scope "attended" can no longer exempt headless workers',
      'harness-surface-diff');
  }
} catch { /* no streak file yet: nothing counted, nothing to say */ }

// --- 5. Model retirement ------------------------------------------------
// A tier alias that retires does not error; it resolves to whatever replaces
// it, or to nothing. Either way the routing table is silently wrong from that
// day. But `retiresAfter` is Anthropic's "no sooner than" date, so it drives
// WARNINGS only: the routing table falls back to the staged replacement only
// when the tier says `retired: true`, which the operator sets after
// confirming the alias no longer resolves. Beyond 30 days out, warn only at a
// few fixed milestones — a signal that fires daily for two months trains the
// reader to ignore it. INSIDE the last 30 days, and every day after the date
// until the operator sets `retired: true`, the line fires daily: a staged
// replacement still means the alias itself is about to disappear, and "the
// routing table has a fallback" is not the same fact as "the model is
// retiring soon".
const RETIRE_MILESTONES = new Set([60, 45]);
const RETIRE_DAILY_WINDOW = 30;
try {
  const cfg = modelTiers();
  for (const [alias, spec] of Object.entries(cfg.tiers || {})) {
    if (!spec.retiresAfter) continue;
    // The operator confirmed the alias is gone and the fallback is live:
    // nothing left to warn about.
    if (spec.retired === true) continue;
    // Calendar days, not elapsed hours: "30 days out" must mean the calendar
    // day 30 days before, whatever time of day the scout happens to run.
    const n = nowDate();
    const todayUtc = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate());
    const days = Math.round((Date.parse(spec.retiresAfter) - todayUtc) / 86400000);
    const staged = !!(spec.replacement && spec.replacement.model);
    // "model (effort x)", not "model/x": the signal scrubber (lib/scrub.mjs)
    // treats a bare a/b pair as a possibly-private owner/repo.
    const fallback = staged
      ? `${spec.replacement.model}${spec.replacement.effort ? ` (effort ${spec.replacement.effort})` : ''}`
      : '';
    const plan = staged
      ? `replacement staged: ${fallback} takes over only once tiers.${alias}.retired is true — set retired: true once ${alias} stops resolving`
      : `NO replacement staged — routing rows on this alias resolve to nothing once ${alias} stops resolving`;
    if (days < 0) {
      // Past the date, flag still unset: the date is only "no sooner than",
      // so say what to check rather than claiming the model is gone.
      sig('model_retirement_approaching',
        `${alias} is ${Math.abs(days)} day(s) past its retiresAfter date (${spec.retiresAfter}), which is only a "no sooner than" date; check whether ${alias} still resolves. ${plan}`,
        staged ? 'manual-check' : 'routing-review');
    } else if (days <= RETIRE_DAILY_WINDOW) {
      // Inside 30 days: warn every run. A staged replacement lowers the
      // dispatch (nothing new to decide) but does not silence the signal.
      sig('model_retirement_approaching',
        `${alias} retires in ${days} day(s) (${spec.retiresAfter}); ${plan}`, staged ? 'none' : 'routing-review');
    } else if (days <= 60 && RETIRE_MILESTONES.has(days)) {
      sig('model_retirement_approaching',
        `${alias} retires in ${days} day(s) (${spec.retiresAfter}); ${plan}`, staged ? 'none' : 'routing-review');
    }
  }
} catch { /* config unreadable: the audit reports that separately */ }

// --- 5-min. A tier minEffort the tier does not list -----------------------
// A mistyped `tiers.<alias>.minEffort` fails open (the floor is skipped, routes do not
// change), so nothing else would ever show it. One signal per bad tier, every run.
try {
  for (const t of tierEffortProblems(modelTiers())) sig('tier_min_effort_invalid', t.problem, 'manual-check');
} catch { /* config unreadable: the audit reports that separately */ }

// --- 5a. Recommended auto-compact window drift ---------------------------
// Reads only the cache advisor's saved numbers-only history (never re-scans
// transcripts). Fires when the newest FULL-read recommendation has moved more
// than compact_window_drift_pct (default 20) from the anchor; the anchor then
// resets to the newest entry, so it fires once per material move. Missing,
// short or corrupt history: no signal.
try {
  const drift = checkWindowDrift(advisorStateDir(), { thresholdPct: opt('compact_window_drift_pct', 20) });
  if (drift) {
    const forms = settingForms(drift.to);
    sig('compact_window_drift',
      `recommended auto-compact window moved ${drift.to > drift.from ? 'up' : 'down'} ${drift.pct}% `
      + `(${drift.from} -> ${drift.to} tokens). Re-run the cache advisor (/ac audit, or scripts/cache-advisor.mjs) `
      + `to confirm, then type ${forms.command} (settings value ${forms.settingsValue}).`,
      'manual-check');
  }
} catch { /* fail open */ }

// --- 5b. Routing trial due for review -----------------------------------
// A taskType's `override` (config/model-tiers.json's routing trial: a
// benchmark-backed (model, effort) pair standing in for the plain
// weight/kind/consequence grid — see taskTypesNote) carries a `reviewBy`
// date. Past that date the override is still live and still routing spawns —
// nothing expires it automatically, unlike a tier's retiresAfter — so this is
// the one signal standing between "trial" and "silently permanent." Uses
// nowDate() (fake-clock injectable) rather than the real calendar so a test
// can assert the finding fires without waiting on 2026-09-30. The trial is
// read through resolveRoute()'s layer stack — the only reader of
// taskTypes.<type>.override — so a trial that stops winning (skipped by a
// floor) is still reviewed while it is in the table.
try {
  const cfg = modelTiers();
  const n = nowDate();
  const todayUtc = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate());
  for (const name of Object.keys(cfg.taskTypes || {})) {
    const route = resolveRoute({ type: name, now: n });
    // A profile row that wins routes the type, so the shipped trial is not live; a due profile row
    // is raised by the profile block below.
    if (route.layer === 'profile') continue;
    const entry = route.stack.find((st) => st.layer === 'trial');
    const ov = entry && entry.present ? entry.meta : null;
    if (!ov || !ov.reviewBy) continue;
    const reviewUtc = Date.parse(ov.reviewBy);
    if (Number.isNaN(reviewUtc)) continue;
    if (todayUtc >= reviewUtc) {
      sig('routing_trial_review_due',
        `${name} routing trial due for review: compare spawn telemetry outcomes and escalation rates since ${ov.trialSince || 'trial start'} (reviewBy ${ov.reviewBy} has passed)`,
        'routing-review');
      suggestModelBenchmark(`${name}'s routing trial reviewBy (${ov.reviewBy}) has passed`);
    }
  }
} catch { /* config unreadable: the audit reports that separately */ }

// The operator's own profile rows (/ac routing set) are trials too: a row in
// state "trial" whose reviewBy has passed raises the same signal. A settled
// row (state adopted, no reviewBy) and a retired row never do.
try {
  const ps = routingProfileState();
  const n = nowDate();
  const todayUtc = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate());
  if (ps.status === 'ok') {
    for (const [name, row] of Object.entries(ps.profile.rows || {})) {
      if (!row || row.state !== 'trial' || !row.reviewBy) continue;
      const reviewUtc = Date.parse(row.reviewBy);
      if (Number.isNaN(reviewUtc) || todayUtc < reviewUtc) continue;
      sig('routing_trial_review_due',
        `${name} routing trial due for review: compare spawn telemetry outcomes and escalation rates since ${row.since || 'trial start'} (profile row, reviewBy ${row.reviewBy} has passed)`,
        'routing-review');
      suggestModelBenchmark(`${name}'s routing profile trial reviewBy (${row.reviewBy}) has passed`);
    }
  }
} catch { /* profile unreadable: the profile reader reports that separately */ }

// --- 6. Plugin version behind ------------------------------------------
// The copy that is INSTALLED is not always the copy that is CURRENT. Locally
// the marketplace clone can be ahead of the installed cache; in the cloud, the
// claude.ai plugin directory snapshots a marketplace when it is added and
// serves that version until someone presses Sync. Either way the guards that
// run are older than the guards that shipped, and nothing errors.
//
// "Latest" is the latest AVAILABLE version, never whichever checkout happens
// to be running this script: locally that is the marketplace clone's own
// plugin.json (what `claude plugin update` would install); in the cloud the
// routine runs from a checkout of the marketplace repo itself, so that
// checkout IS the latest available there. The comparison is directional:
// only an install BELOW latest fires. An older checkout running the scout
// (installed 0.29.1, checkout 0.29.0) stays silent, and so does an
// unreleased dev checkout that is ahead of every release.
const OWN_MANIFEST = (() => {
  try { return JSON.parse(readFileSync(join(import.meta.dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8')); } catch { return null; }
})();
const PLUGIN_NAME = (OWN_MANIFEST && OWN_MANIFEST.name) || 'agent-companion';

function readJsonFile(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}
// The version a marketplace's local clone would install for `name`, or null.
function marketplaceVersion(marketplace, name) {
  if (!marketplace) return null;
  const known = readJsonFile(join(claudeDir(), 'plugins', 'known_marketplaces.json')) || {};
  const loc = (known[marketplace] && typeof known[marketplace].installLocation === 'string' && known[marketplace].installLocation)
    || join(claudeDir(), 'plugins', 'marketplaces', marketplace);
  let pluginDir = join(loc, 'plugins', name);
  let listed = null;
  const mj = readJsonFile(join(loc, '.claude-plugin', 'marketplace.json'));
  const ent = Array.isArray(mj?.plugins) ? mj.plugins.find((x) => x && x.name === name) : null;
  if (ent) {
    if (typeof ent.source === 'string' && ent.source.startsWith('./')) pluginDir = join(loc, ent.source);
    if (typeof ent.version === 'string') listed = ent.version;
  }
  const pj = readJsonFile(join(pluginDir, '.claude-plugin', 'plugin.json'));
  return (pj && typeof pj.version === 'string' && pj.version) || listed;
}

try {
  // claudeDir() honours the test home redirect like every other path in this
  // plugin, so a test never reads the real installed_plugins.json.
  // Only the user-scope record is an install: the plugin runs from ONE install
  // per machine. Project- and local-scope records are a separate signal
  // (plugin_project_copy, 6a) and never count as "behind" or "stale".
  const entries = pluginEntries(readInstalledPlugins(claudeDir()), PLUGIN_NAME).filter((e) => !isStrayScopeEntry(e));
  const cloud = !!process.env.CLAUDE_CODE_REMOTE_SESSION_ID;
  for (const e of entries) {
    const latest = cloud ? (OWN_MANIFEST && OWN_MANIFEST.version) : marketplaceVersion(e.key.split('@')[1], PLUGIN_NAME);
    if (!latest || !versionBelow(e.version, latest)) continue;
    sig('plugin_version_behind',
      `${e.key} (${e.scope || 'user'} scope) is installed at ${e.version}; the latest available is ${latest}` +
      (cloud
        ? ' — in the cloud this means the claude.ai plugin directory has not been synced since the marketplace was added (Sync button on the marketplace page)'
        : ' (the marketplace clone) — run claude plugin update --scope user, then restart'),
      'plugin-update');
  }
  if (OWN_MANIFEST && OWN_MANIFEST.version) next.pluginVersion = OWN_MANIFEST.version;
  // scout_copy_stale: the copy of this scout that is RUNNING is older than the
  // marketplace's. A scheduled task pointed at an old checkout never runs the
  // checks added since, and nothing else says so. Directional (a dev checkout
  // ahead of the marketplace stays silent), local-only (the cloud has no
  // marketplace folder, where the checkout is the marketplace), advisory.
  if (!cloud && OWN_MANIFEST && OWN_MANIFEST.version) {
    try {
      let top = null;
      for (const e of entries) {
        const v = marketplaceVersion(e.key.split('@')[1], PLUGIN_NAME);
        if (v && (!top || versionBelow(top, v))) top = v;
      }
      if (top && versionBelow(OWN_MANIFEST.version, top)) {
        sig('scout_copy_stale',
          `this scout ran ${PLUGIN_NAME} ${OWN_MANIFEST.version}; the marketplace has ${top}, so every check added since ${OWN_MANIFEST.version} did not run. ` +
          'Update the checkout it runs from, or point the scheduled task at the marketplace copy.',
          'plugin-update');
      }
    } catch { /* advisory: an unreadable marketplace is not a signal */ }
  }
} catch { /* no install record here (a bare checkout): not a signal */ }

// --- 6a. plugin_copy_stale -----------------------------------------------
// Claude Code keeps more than one copy of this plugin and they drift apart:
// the CLI cache (installed_plugins.json) and, separately, the desktop app's own
// per-account copy (<desktop data>/rpm/<acct>/<org>/plugin_<id>/),
// which Desktop Code-tab sessions run. On 2026-10-02 the desktop copy was 0.29.22
// while the CLI copy was 0.29.24 and nothing said so. plugin_version_behind
// above judges only the install record; this judges every copy version.mjs can
// find, but only after the marketplace has held the newer version for more than
// STALE_GRACE_MS (a release needs a few hours to reach each copy). The CLI half
// repeats plugin_version_behind once the grace has passed and adds the age; the
// desktop half is the only place the desktop copy is ever checked.
// The marketplace clone is the reference (no network); version.mjs --remote
// also reads origin/main when asked by hand. Skipped in the cloud, where the
// copies on this machine are not the ones sessions run.
try {
  if (!process.env.CLAUDE_CODE_REMOTE_SESSION_ID) {
    const report = collectCopies({ now: nowDate().getTime() });
    const latest = report.latest && report.latest.version;
    for (const c of staleBeyondGrace(report, STALE_GRACE_MS)) {
      const hours = Math.round(c.behindMs / 3600000);
      sig('plugin_copy_stale',
        `${c.label} is ${c.version}; the marketplace has had ${latest} for ${hours} h, so ${c.sessions || 'sessions on this copy'} run the older plugin. Fix: ${c.fix}`,
        c.kind === 'desktop-rpm' ? 'desktop-plugin-refresh' : 'plugin-update');
    }
  }
} catch { /* version.mjs could not read the installs: not a signal */ }

// plugin_project_copy: agent-companion runs from ONE install per machine, the
// user-scope record. A project- or local-scope record (made when a project's
// tracked .claude/settings.json enables the plugin; one per repo root and per
// worktree) freezes at the version it got and is never updated with the user
// install. ONE signal lists every such record with its project path and the
// settings file that recreates it, when found. Local only: the cloud has no
// installed_plugins.json of its own to judge.
try {
  if (!process.env.CLAUDE_CODE_REMOTE_SESSION_ID) {
    const stray = strayCopies(claudeDir(), PLUGIN_NAME);
    if (stray.length) {
      // The scout scrubs every absolute path out of a signal (the text leaves the
      // machine), so a record is named by a folder name that survives that scrub.
      // A worktree record (.claude/worktrees/<tree>) is named by its tree, a
      // throwaway name. A repo-root record's folder is the project's own name, which
      // the scrub replaces with a bare placeholder, so a root is shown as "repo root"
      // (numbered when there are several, in list order); the settings file is named
      // by its name inside the project. `version.mjs` prints the full paths locally.
      const leaf = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '(no project path)';
      const isTree = (p) => /[\\/]\.claude[\\/]worktrees[\\/][^\\/]+[\\/]*$/.test(String(p || ''));
      const rootCount = stray.filter((p) => p.projectPath && !isTree(p.projectPath)).length;
      let rootN = 0;
      const nameOf = (p) => {
        if (!p.projectPath) return '(no project path)';
        if (isTree(p.projectPath)) return leaf(p.projectPath);
        rootN += 1;
        return rootCount > 1 ? `repo root ${rootN}` : 'repo root';
      };
      const list = stray.map((p) => `${nameOf(p)} (${p.scope} scope, ${p.version}` +
        `${p.settingsFiles.length ? `; recreated by ${p.settingsFiles.map((f) => `.claude/${leaf(f)}`).join(' and ')}` : '; no enabling settings file found'})`);
      sig('plugin_project_copy',
        `${stray.length} project- or local-scope ${PLUGIN_NAME} record${stray.length === 1 ? '' : 's'} ${STRAY_RULE}: ${list.join('; ')}. ` +
        'Full paths: run /ac version. ' +
        (stray.some((p) => !p.userInstalled)
          ? 'There is NO user-scope install: run claude plugin install agent-companion@agent-templates --scope user first. '
          : '') +
        'Fix, per project: remove the agent-companion line from enabledPlugins in the settings file named (the user settings already enable it), ' +
        'then remove the record from installed_plugins.json (edit the file; not `claude plugin uninstall`, which wipes the plugin options). ' +
        'Do not update a project-scope copy: it keeps the stray record alive.',
        'plugin-project-copy');
    }
  }
} catch { /* no readable install record: not a signal */ }

// --- 6b. Stale copy loaded / session outdated -----------------------------
// The cross-session half of the version check. spawn-guard.mjs stamps its
// own version, copy source (cache / checkout / bundle), install scope key and
// the session's plugin-load time (loaded_at) into every spawns.jsonl row. A
// session is judged by the version it LOADED against what was installed
// WHEN it loaded, never by when it first spawned. Two signals, because they
// have different causes and different remedies:
//
//   stale_copy_loaded (high): the session loaded AFTER a version newer than
//     its guard was installed, yet runs the older guard, so it loaded a copy
//     that was not the install (the 2026-09-24 incident, a desktop bundle).
//     Proven one of two ways, both needing a trusted load time L:
//       - L is at least LOAD_SETTLE_MS after its scope's latest update
//         (lastUpdated), and the guard is below that install; or
//       - the plugin cache shows the guard's own version directory was
//         already replaced (`.orphaned_at`, at least LOAD_SETTLE_MS before
//         L): markers are written when a version stops being installed in
//         ANY scope, so another scope's update can never make this true.
//     Remedy: disable, then re-enable, agent-companion in the desktop plugin manager.
//   session_outdated (low, informational): the session loaded BEFORE the
//     latest install and still runs what was installed then. That is not a
//     stale copy, it is an old session, and the remedy is a restart or a
//     /reload-plugins, never the remove-entry remedy. Quiet unless the
//     session has been loaded SESSION_OUTDATED_MIN_AGE_MS (at its latest
//     spawn) AND has missed SESSION_OUTDATED_MIN_UPDATES updates (updates
//     within LOAD_SETTLE_MS of each other, such as one `claude plugin
//     update` touching two scopes, count once). At the current pace of a
//     patch per track (about 8 updates in 43 h, measured 2026-09-25), a
//     session younger than a day stays quiet.
//   A session whose load time is unknown (no trusted loaded_at stamp or
//     self-update record) is neither: it is reported only as a count.
//
// Only rows from a guard below the install for their scope, written after
// that install's lastUpdated, are judged, per scope and directionally; a
// checkout (a source work tree) is never judged.
//
// A row with no stamp comes from a guard older than 0.29.0 when it also
// lacks route_layer. Its version is bounded above by the keys every guard
// since a release writes on every row (UNSTAMPED_FINGERPRINTS): a row
// lacking effective_effort is from a guard below 0.23.0. It is judged
// against the user-scope install (else the most recently updated one); for
// the cache proof, every cached version below its bound must already have
// been replaced when it loaded.
// Known limit: a 0.29.0 through 0.29.5 guard writes route_layer but no stamp, so
// its version is unknown and its rows are never judged; and a stale copy
// that is one update behind cannot be told from an old session unless the
// cache still shows its version was replaced before it loaded.
const STALE_COPY_REMEDY = 'disable, then re-enable, agent-companion in the desktop plugin manager, then /reload-plugins, ' +
  'then verify with a trivial ladder spawn; fresh session if that still fails';
const SESSION_OUTDATED_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const SESSION_OUTDATED_MIN_UPDATES = 2;
// Keys a guard has written on EVERY spawns.jsonl row since `since`
// (hooks/spawn-guard.mjs; checked against the release commits).
const UNSTAMPED_FINGERPRINTS = [
  { key: 'route_layer', since: '0.29.0' },
  { key: 'effective_effort', since: '0.23.0' },
];
// An unstamped row's guard is below this version, or null when every
// fingerprint key is present (a 0.29.0 through 0.29.5 guard: unknown).
function unstampedBound(row) {
  let bound = null;
  for (const { key, since } of UNSTAMPED_FINGERPRINTS) {
    if (!(key in row) && (!bound || versionBelow(since, bound))) bound = since;
  }
  return bound;
}

function orphanedAtMs(dir) {
  try {
    const raw = readFileSync(join(dir, '.orphaned_at'), 'utf8').trim();
    const n = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
    return Number.isFinite(n) && n <= Date.now() ? n : null;
  } catch {
    return null;
  }
}
// Every cached version directory of the plugin, with when it was replaced
// (null: still installed somewhere, or no readable marker).
function cacheTimeline(entries) {
  const dirs = new Set();
  for (const e of entries) {
    const [name, marketplace] = String(e.key || '').split('@');
    if (typeof e.installPath === 'string' && e.installPath) dirs.add(dirname(e.installPath));
    if (name && marketplace) dirs.add(join(claudeDir(), 'plugins', 'cache', marketplace, name));
  }
  const out = new Map();
  for (const d of dirs) {
    let versions = [];
    try { versions = readdirSync(d, { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => x.name); } catch { continue; }
    for (const v of versions) {
      if (compareVersions(v, v) === null) continue; // not a version directory
      const o = orphanedAtMs(join(d, v));
      const cur = out.get(v);
      if (!out.has(v) || (o !== null && (cur === null || o < cur))) out.set(v, o);
    }
  }
  return [...out.entries()].map(([v, o]) => ({ v, o }));
}

try {
  const entries = pluginEntries(readInstalledPlugins(claudeDir()), PLUGIN_NAME);
  if (entries.length && recent.length) {
    // One entry per scope key; if two marketplaces share a scope, the newer counts.
    const byScope = new Map();
    for (const e of entries) {
      const k = scopeKey(e);
      const cur = byScope.get(k);
      if (!cur || compareVersions(e.version, cur.version) === 1) byScope.set(k, e);
    }
    const newestUpdate = entries.reduce((best, e) => {
      const t = Date.parse(e.lastUpdated || '');
      return Number.isFinite(t) && (!best || t > Date.parse(best.lastUpdated)) ? e : best;
    }, null);
    const unstampedEntry = byScope.get('user') || newestUpdate;
    const timeline = cacheTimeline(entries);
    // A row without a loaded_at stamp may still have a trusted load time in
    // self-update's per-session record (only a source this version writes).
    const loadState = (() => {
      try { return JSON.parse(readFileSync(stateFile('version-notice-state.json'), 'utf8')) || {}; } catch { return {}; }
    })();
    // The version installed at L, for the message: the lowest cached version
    // not yet replaced by then, else the entry's own.
    const installedAt = (L, entry) => {
      let best = null;
      for (const { v, o } of timeline) {
        if (o === null || o <= L - LOAD_SETTLE_MS) continue;
        if (!best || versionBelow(v, best)) best = v;
      }
      return best && !versionBelow(entry.version, best) ? best : entry.version;
    };
    const staleBy = new Map();
    const outdatedBy = new Map();
    const unknownSessions = new Set();
    for (const s of recent) {
      if (s.guard_source === 'checkout') continue;
      const stamped = typeof s.guard_version === 'string' && s.guard_version ? s.guard_version : null;
      let entry = null;
      let bound = null;
      if (stamped) entry = byScope.get(s.guard_scope);
      else if (!('guard_version' in s)) {
        bound = unstampedBound(s);
        if (bound) entry = unstampedEntry;
      }
      if (!entry) continue;
      // Is the guard below version v? For an unstamped guard: when v is at
      // least its bound.
      const guardBelow = (v) => (stamped ? versionBelow(stamped, v) : !versionBelow(v, bound));
      if (!guardBelow(entry.version)) continue;
      const updated = Date.parse(entry.lastUpdated || '');
      const at = Date.parse(s.at);
      if (!Number.isFinite(updated) || !Number.isFinite(at) || !(at > updated)) continue;
      let loaded = Date.parse(typeof s.loaded_at === 'string' ? s.loaded_at : '');
      if (!Number.isFinite(loaded)) {
        const r = loadState[s.session_id];
        if (r && TRUSTED_LOAD_SOURCES.has(r.loadedAtFrom) && typeof r.loadedAt === 'number') loaded = r.loadedAt;
      }
      if (Number.isFinite(loaded) && loaded > at) loaded = NaN; // a later load is not this row's load
      const sidKey = String(s.session_id || 'unknown');
      if (!Number.isFinite(loaded)) { unknownSessions.add(sidKey); continue; }
      const guard = stamped || `a pre-${bound} version`;
      const scope = stamped ? (entry.scope || 'user') : `scope unknown, judged against ${entry.scope || 'user'}`;
      // stale_copy_loaded: a newer version was installed when it loaded.
      let proof = null;
      if (loaded - updated >= LOAD_SETTLE_MS) {
        proof = { ref: entry.version, basis: 'installed when it loaded' };
      } else {
        // An unstamped guard's own directory may be gone from the cache. This
        // ASSUMES a removed one was replaced before every orphaned directory
        // still present: the harness sweeps orphaned directories by the age
        // of their marker and marks ones in use (`.in_use`), seen in the
        // 2.1.280 binary, not tested against it.
        const own = stamped
          ? timeline.filter((c) => c.v === stamped)
          : timeline.filter((c) => versionBelow(c.v, bound));
        if (own.length && own.every((c) => c.o !== null && c.o <= loaded - LOAD_SETTLE_MS)) {
          const ref = installedAt(loaded, entry);
          if (guardBelow(ref)) {
            proof = {
              ref,
              basis: stamped
                ? `installed when it loaded; ${stamped} had already been replaced`
                : `installed when it loaded; every cached version below ${bound} had already been replaced`,
            };
          }
        }
      }
      if (proof) {
        const cur = staleBy.get(sidKey) || { count: 0, guard, ...proof, scope };
        cur.count += 1;
        staleBy.set(sidKey, cur);
        continue;
      }
      const cur = outdatedBy.get(sidKey) || { count: 0, guard, installed: entry.version, scope, loaded, lastAt: at, stamped, entry };
      cur.count += 1;
      if (at > cur.lastAt) { cur.lastAt = at; cur.loaded = loaded; }
      outdatedBy.set(sidKey, cur);
    }
    // A session is reported under one signal only: a proven stale copy wins,
    // and a known load time beats an unknown one.
    for (const k of staleBy.keys()) { outdatedBy.delete(k); unknownSessions.delete(k); }
    for (const k of outdatedBy.keys()) unknownSessions.delete(k);
    // Updates a session missed between its load and its latest spawn.
    const updatesMissed = (v) => {
      const times = [];
      for (const { v: cv, o } of timeline) {
        if (o === null) continue;
        if (v.stamped && versionBelow(cv, v.stamped)) continue; // another scope's older install
        times.push(o);
      }
      for (const e of entries) {
        if (scopeKey(e) !== scopeKey(v.entry)) continue;
        const t = Date.parse(e.lastUpdated || '');
        if (Number.isFinite(t)) times.push(t);
      }
      times.sort((a, b) => a - b);
      let n = 0;
      let lastEvent = -Infinity;
      for (const t of times) {
        if (t - lastEvent <= LOAD_SETTLE_MS) continue;
        lastEvent = t;
        if (t > v.loaded && t <= v.lastAt) n += 1;
      }
      return n;
    };
    const outdated = [...outdatedBy.entries()]
      .map(([k, v]) => [k, { ...v, missed: updatesMissed(v) }])
      .filter(([, v]) => v.lastAt - v.loaded >= SESSION_OUTDATED_MIN_AGE_MS && v.missed >= SESSION_OUTDATED_MIN_UPDATES);
    const installs = [...new Set(entries.map((e) => `${e.scope || 'user'}@${e.version}`))];
    const installsNote = installs.length > 1 ? ` Installs visible: ${installs.join(', ')}.` : '';
    const more = (n) => (n > 5 ? `, +${n - 5} more` : '');
    if (staleBy.size) {
      const total = [...staleBy.values()].reduce((n, v) => n + v.count, 0);
      const list = [...staleBy.entries()].slice(0, 5)
        .map(([k, v]) => `session ${k.slice(0, 8)}: guard ${v.guard} < ${v.ref}, ${v.basis} (${v.scope} scope)`);
      sig('stale_copy_loaded',
        `${total} spawn(s) in 24h from ${staleBy.size} session(s) ran an older agent-companion guard than the one ` +
        `installed when the session loaded, so a stale copy was loaded: ${list.join('; ')}${more(staleBy.size)}.` +
        `${installsNote} Remedy: ${STALE_COPY_REMEDY}.`,
        'plugin-update', 'high');
    }
    if (outdated.length) {
      const total = outdated.reduce((n, [, v]) => n + v.count, 0);
      const list = outdated.slice(0, 5).map(([k, v]) =>
        `session ${k.slice(0, 8)}: guard ${v.guard}, installed ${v.installed}, ${v.missed} updates since it loaded ` +
        `${Math.floor((v.lastAt - v.loaded) / 3600000)} h before its latest spawn (${v.scope} scope); ` +
        `remedy: restart or /reload-plugins this session to pick up ${v.installed}`);
      sig('session_outdated',
        `${total} spawn(s) in 24h from ${outdated.length} long-running session(s) that loaded before the latest ` +
        `update and still run the version installed then (not a stale copy): ${list.join('; ')}${more(outdated.length)}.`,
        'none', 'low');
    }
    if (unknownSessions.size) {
      sig('session_load_unknown',
        `${unknownSessions.size} sessions with unknown load time ran a guard older than the one installed for their scope; not judged.`,
        'none', 'low');
    }
  }
} catch { /* telemetry or install record unreadable: not a signal */ }

// --- 7. Enforcement silent (telemetry coverage vs. transcripts) --------
// spawns.jsonl going quiet looks identical whether nothing was spawned or the
// guard stopped recording. Transcripts are independent ground truth. Bounded
// to 60s here (no file or byte limit, newest files first) — this is the DAILY
// scout, and a slow signal that blocks the quiet-day fast path defeats the point
// of it. When the time limit hits, the days the unread files could still add to
// are "unknown" (not a signal) and the signal text names what was left out.
try {
  const coverage = await telemetryCoverage({
    days: daysArg, maxMs: 60000,
    partialRatio: opt('coverage_partial_ratio', 0.5),
  });
  const bad = coverage.days.filter((d) => d.status === 'silent' || d.status === 'partial');
  // What the check could not see is said whenever there is any of it, not only next to a bad day: files that could not be
  // read ("N files not read", named), files the limits left out, and the days those make unknown.
  const unseen = [];
  if (coverage.scope && coverage.scope.sentence) unseen.push(`transcripts ${coverage.scope.sentence}`);
  if (coverage.notRead && coverage.notRead.files > 0) unseen.push(coverage.notRead.sentence);
  if (coverage.unknownDays > 0) unseen.push(`${coverage.unknownDays} day(s) unknown`);
  const unseenText = unseen.length ? ` (${unseen.join('; ')})` : '';
  if (bad.length) {
    const label = bad.map((d) => `${d.day}(${d.status})`).join(', ');
    sig('enforcement_silent',
      `${bad.length} day(s) in the last ${daysArg} had spawns but no guard telemetry: ${label}${unseenText}`,
      'telemetry-coverage');
  } else if (unseen.length) {
    sig('enforcement_unchecked',
      `no day in the last ${daysArg} showed a silent guard in what was read, but the check did not see everything${unseenText}`,
      'telemetry-coverage');
  }
} catch { /* coverage check unreadable: not a signal, does not block the scout */ }

// --- 8. Publication-leak sweep -----------------------------------------
// OFF BY DEFAULT (publication_leak_sweep) — this feature clones/fetches
// repos and, locally, calls the GitHub API, so it needs an explicit opt-in
// even though the sweep list itself is auto-discovered.
//
// LOCAL: auto-discovers every public repo the operator can push to (gh api,
// owned + org-member, skipping archived/forks) UNIONED with local checkouts
// under the dev root whose origin is a public GitHub repo — see
// repo-discovery.mjs. The gh LIST is cached for 24h (baseline) since it can
// span dozens of repos and gh is rate-limited. A LOCAL CHECKOUT not already
// known public has its visibility rechecked on every run (only a public
// answer is cached — see cachedVisibility()), so a repo newly turned public
// is swept on the next run, never delayed by a cache. publication_leak_repos
// adds repos discovery would miss and excludes ones (via `!entry`) it
// shouldn't cover. Each covered repo's origin default branch is fetched into
// a throwaway clone and scanned by the plugin's own generic checker plus its
// own leak-check.mjs when it has one.
//
// CLOUD never discovers or clones — a cloud routine already runs from a
// checkout of ITS OWN source repo, and cloning a SECOND copy of a repo into
// a temp dir and executing a script from it is exactly the "code from
// external" shape the cloud sandbox's classifier denies, even when the
// source is that repo's own origin. So in the cloud, publication_leak_repos
// is read as a plain list (no discovery, `!excludes` ignored — nothing to
// exclude from) and only the ONE entry that IS this session's own checkout
// gets scanned — in place, after confirming HEAD matches origin's default
// branch, always with --no-derived. Any OTHER entry is reported `skipped`
// rather than fetched or cloned.
const publicationSweepOn = !!opt('publication_leak_sweep', false);
const cloud = !!process.env.CLAUDE_CODE_REMOTE_SESSION_ID;
let publicationRepos = [];
let publicationMarketplaceNames = []; // names from those repos' manifests; never remove a token-file name
let publicationPublicNames = []; // every discovered-public name — exempt from the derived-name class (see repo-discovery.mjs's publicNameTokens)
let publicationAllowedOwners = new Set(); // item 2: the authenticated user + their orgs — gates target-script execution
// Visibility results are cached in the baseline, but ONLY a public answer
// (for 24h): not-public and unknown answers are never cached, so a repo that
// is not known public is rechecked on every run and one that turns public is
// swept on the very next run. A warm run only calls the API for repos not
// (yet) known public.
// A candidate whose visibility could not be determined (offline,
// rate-limited, API error) is NOT swept — never assumed public — so the
// count is surfaced as its own signal below instead of silently dropping.
const visibilityCache = { ...(baseline.publicationVisibilityCache || {}) };
// AGENT_COMPANION_DISCOVERY_MOCK_VISIBILITY: test-only escape hatch — '1'
// treats every candidate as public, 'unknown' as undeterminable; neither
// makes a network call.
const mockVisibilityEnv = process.env.AGENT_COMPANION_DISCOVERY_MOCK_VISIBILITY;
const baseVisibility = mockVisibilityEnv === '1' ? async () => true
  : mockVisibilityEnv === 'unknown' ? async () => null
    : defaultCheckVisibility;
const visibility = cachedVisibility(baseVisibility, visibilityCache);
if (publicationSweepOn && cloud) {
  publicationRepos = parseExtraSpec(opt('publication_leak_repos', '')).include;
  publicationAllowedOwners = new Set(splitListLocal(opt('publication_leak_owners', '')).map((s) => s.toLowerCase()));
  // Default (no include list): sweep the session's own checkout, but ONLY
  // if it is actually public — no discovery needed for that, cwd's own
  // origin is right there. Never defaults to sweeping a private repo.
  if (publicationRepos.length === 0) {
    try {
      const originUrl = originUrlHere();
      const norm = normalizeGitUrl(originUrl); // "github.com/owner/repo"
      const m = /^github\.com\/([^/]+)\/([^/]+)$/.exec(norm);
      if (m) {
        const isPublic = await visibility.check(m[1], m[2]);
        if (isPublic === true) {
          publicationRepos = [originUrl];
          knownPublicForScrub = [originUrl];
        }
      }
    } catch { /* no origin readable here: nothing to default to, stays empty/silent */ }
  }
} else if (publicationSweepOn) {
  try {
    const { include, exclude } = parseExtraSpec(opt('publication_leak_repos', ''));

    // The gh LIST (owned + org-member public repos) is the one part of
    // discovery expensive/rate-limited enough to cache. 24h TTL; a run that
    // fails (gh missing/unauthenticated) is never cached as a success.
    const ghCache = baseline.publicationGhCache;
    const cacheFresh = ghCache?.ok && (Date.now() - Date.parse(ghCache.at || 0)) < 24 * 60 * 60 * 1000;
    let ghRepos;
    let ghNote;
    // AGENT_COMPANION_DISCOVERY_NO_GH: test/offline escape hatch — skip the
    // real `gh` invocation and take the "gh unavailable" degrade path
    // deterministically, instead of depending on whether this machine
    // happens to have gh installed/authenticated.
    if (cacheFresh) {
      ghRepos = ghCache.repos;
      ghNote = null;
      next.publicationGhCache = ghCache; // keep as-is; still fresh
    } else if (process.env.AGENT_COMPANION_DISCOVERY_NO_GH) {
      ghRepos = [];
      ghNote = process.env.AGENT_COMPANION_DISCOVERY_NO_GH === '1' ? 'gh is not installed' : String(process.env.AGENT_COMPANION_DISCOVERY_NO_GH);
      next.publicationGhCache = { at: now, ok: false, repos: [] };
    } else {
      const gh = discoverViaGh({});
      ghRepos = gh.ok ? gh.repos : [];
      ghNote = gh.ok ? null : gh.reason;
      next.publicationGhCache = { at: now, ok: gh.ok, repos: ghRepos };
    }

    // The trusted-owner set (item 2): a locally-discovered repo is kept
    // ONLY if its owner is the authenticated gh user or an org they belong
    // to. gh available: discoverOwners() (accurate). gh unavailable:
    // publication_leak_owners (explicit), unioned with the owners already
    // present in the gh-discovered repo list itself (the "owner set seen
    // across the operator's own repos' remotes" fallback — those repos were
    // already vetted by the gh affiliation query). Empty either way =
    // exclude every local-checkout candidate (safe default: never sweep an
    // unverified third party just because it sits in a local checkout).
    const ghOwnersResult = process.env.AGENT_COMPANION_DISCOVERY_NO_GH || cacheFresh
      ? { ok: false, owners: [] }
      : discoverOwners({});
    const explicitOwners = splitListLocal(opt('publication_leak_owners', ''));
    const ghRepoOwners = ghRepos.map((r) => (r.fullName || '').split('/')[0]).filter(Boolean);
    const allowedOwners = new Set(
      [...ghOwnersResult.owners, ...explicitOwners, ...ghRepoOwners].map((s) => s.toLowerCase()),
    );
    publicationAllowedOwners = allowedOwners;

    // Local visibility goes through `visibility` (public answers cached
    // 24h; not-public and unknown ones rechecked every run — see above).
    //
    // PRIMARY: ~/.claude.json's `projects` map — real paths Claude Code has
    // actually worked in. AGENT_COMPANION_DISCOVERY_CLAUDE_JSON overrides the
    // path (tests point this at a synthetic fixture file; production leaves
    // it unset and gets homeRoot()/.claude.json, honouring a test fixture's
    // isolated home the same as every other resolver in this plugin).
    const claudeJsonPath = process.env.AGENT_COMPANION_DISCOVERY_CLAUDE_JSON || join(homeRoot(), '.claude.json');
    const primary = await discoverFromClaudeProjects({ claudeJsonPath, checkVisibility: visibility.check });
    let localRepos = primary.ok ? primary.repos : [];
    let localSource = 'claude-json';
    if (!primary.ok) {
      // FALLBACK: ~/.claude.json missing/unparseable — walk the dev root
      // instead (see discoverLocalCheckouts()'s header for why this, not a
      // decode of ~/.claude/projects/<encoded> names). Dev root(s) resolve
      // through homeRoot(); AGENT_COMPANION_DISCOVERY_DEV_ROOT overrides them
      // (comma-separated) — the test escape hatch, mirroring leak-check.mjs's
      // own LEAK_CHECK_DEV_ROOT.
      const devRootOverride = process.env.AGENT_COMPANION_DISCOVERY_DEV_ROOT;
      const devRoots = devRootOverride
        ? devRootOverride.split(/[,;]/).map((s) => s.trim()).filter(Boolean)
        : defaultDevRoots({ home: homeRoot() });
      localRepos = await discoverLocalCheckouts({ devRoots, checkVisibility: visibility.check });
      localSource = 'dev-root-fallback';
    }

    // A bare `owner/repo` shorthand (not an existing local path) expands to
    // an https URL so it normalizes/clones like any other entry — applied
    // to BOTH include and exclude, so `!owner/repo` actually matches a
    // discovered `https://github.com/owner/repo` entry rather than silently
    // never excluding anything.
    const expandShorthand = (raw) => (/^[\w.-]+\/[\w.-]+$/.test(raw) && !existsSyncSafe(raw) ? `https://github.com/${raw}.git` : raw);
    const excludeKeys = new Set(exclude.map((e) => normalizeGitUrl(expandShorthand(e))));
    const merged = [];
    const seen = new Set();
    const add = (r, source) => {
      const key = normalizeGitUrl(r.htmlUrl || r);
      if (seen.has(key) || excludeKeys.has(key)) return;
      seen.add(key);
      merged.push({ fullName: r.fullName || r, htmlUrl: r.htmlUrl || r, source });
    };
    for (const r of ghRepos) add(r, 'gh'); // already owner-restricted by the gh API query itself
    for (const r of localRepos) {
      // item 2: exclude a third-party repo merely cloned locally — only
      // keep it if its owner is verified trusted.
      const owner = (r.fullName || '').split('/')[0]?.toLowerCase();
      if (!owner || !allowedOwners.has(owner)) continue;
      add(r, 'local-checkout');
    }
    for (const raw of include) {
      add({ fullName: raw, htmlUrl: expandShorthand(raw) }, 'extra');
    }

    publicationRepos = merged.map((r) => r.htmlUrl);
    // A name that is itself public is not a leak: every discovered repo's
    // name/owner/"owner/repo" is exempt from the derived-name class in
    // both checkers (this plugin's own, and the target's own leak-check.mjs
    // via LEAK_CHECK_OWN_NAMES) — see publicNameTokens()'s own header.
    // 'extra' entries are excluded on purpose: they were never confirmed
    // public by discovery, so they get no free pass.
    const confirmedPublic = merged.filter((r) => r.source !== 'extra');
    publicationPublicNames = publicNameTokens(confirmedPublic);
    // Marketplace and owner names the operator's own repos publish (see marketplacePublicNames()).
    publicationMarketplaceNames = marketplacePublicNames({
      publicUrls: confirmedPublic.map((r) => r.htmlUrl),
      ownOwners: allowedOwners,
      localRepos,
      knownMarketplacesPath: join(claudeDir(), 'plugins', 'known_marketplaces.json'),
    });
    // Known residue F5 (accepted): repos from `extra` entries here, and from
    // an explicit publication_leak_repos list in the cloud branch above, are
    // never marked known-public, so their alerts read
    // "<repo-url> — rel:line [label]" (file/line kept, repo name hidden) —
    // safe but weaker. Unverified: if a cloud session's origin is a
    // proxy-style URL rather than github.com/o/r, the cloud default (no
    // explicit list) sweeps nothing.
    knownPublicForScrub = merged.filter((r) => r.source !== 'extra').flatMap((r) => [r.htmlUrl, r.fullName]);

    // gh missing/unauthenticated: note it ONCE (not daily), same
    // "changed since baseline" treatment as the skip-notes below.
    const prevGhNote = baseline.publicationGhNote || null;
    next.publicationGhNote = ghNote;
    if (ghNote && ghNote !== prevGhNote) {
      sig('publication_leak_sweep_note', `gh discovery unavailable — swept via local-checkout discovery only: ${ghNote}`, 'none');
    }

    // A repo newly seen as PUBLIC is the highest-risk moment (nobody has
    // swept it before) — fire a distinct signal, never deduped by the
    // regular per-hit baseline, and remember it permanently so it doesn't
    // re-fire once acknowledged.
    const knownPublic = new Set(baseline.publicationKnownPublicRepos || []);
    const nowPublicKeys = merged.filter((r) => r.source !== 'extra').map((r) => normalizeGitUrl(r.htmlUrl));
    const newlyPublic = merged.filter((r) => r.source !== 'extra' && !knownPublic.has(normalizeGitUrl(r.htmlUrl)));
    next.publicationKnownPublicRepos = [...new Set([...knownPublic, ...nowPublicKeys])];
    if (newlyPublic.length) {
      sig('publication_repo_newly_public',
        `${newlyPublic.length} repo(s) newly seen as public and now covered by the sweep: ${newlyPublic.map((r) => r.fullName).join(', ')}`,
        'manual-check');
    }
  } catch (err) {
    sig('publication_leak_sweep_error', `discovery crashed: ${err.message || err}`, 'manual-check');
  }
}
if (publicationSweepOn) {
  next.publicationVisibilityCache = visibilityCache;
  const unknown = visibility.stats.unknown;
  if (unknown > 0) {
    // Count only — never names: which repos exist is itself private.
    sig('publication_leak_visibility_unknown',
      `${unknown} candidate repo(s) had unknown visibility this run (offline, rate-limited or API error) and were NOT swept; retried next run`,
      'manual-check');
  }
}
if (publicationRepos.length) {
  try {
    // Per-machine HMAC key for hit fingerprints (see fingerprintHit()).
    const fingerprintKey = loadFingerprintKey(stateRoot());
    const { results } = cloud
      ? await sweepAllCloud(publicationRepos, {
        cwd: process.cwd(), tokenFile: publicationTokenFile(), publicNames: publicationPublicNames, marketplaceNames: publicationMarketplaceNames, fingerprintKey,
      })
      : await sweepAll(publicationRepos, {
        publicNames: publicationPublicNames,
        marketplaceNames: publicationMarketplaceNames,
        strictRepoUrls: splitListLocal(opt('publication_leak_strict_repos', '')),
        allowedOwners: publicationAllowedOwners,
        tokenFile: publicationTokenFile(),
        fingerprintKey,
      });
    // seenByRepo[repo] is { fingerprint: lastSeenISO } (not a flat
    // array/Set) — the timestamp is what makes the weekly re-fire (item 7)
    // possible: a standing accepted finding is re-surfaced once its record
    // turns 7+ days old, so a missed/dismissed notification is never
    // permanently silent. Every fingerprint reported THIS run (new,
    // re-fired, or unchanged) has its timestamp refreshed to now.
    const seenByRepo = baseline.publicationLeakSeen || {};
    const nextSeenByRepo = {};
    const allNewHits = [];
    const errors = [];
    const skipped = [];
    for (const r of results) {
      if (r.skipped) { skipped.push(r); continue; }
      // An error is always reported, but hits found alongside it (e.g. the
      // plugin checker's, when the target's own script crashed) are still
      // real findings and are processed, not dropped with the error.
      if (r.error) errors.push(`${r.repo}: ${r.error}`);
      if (r.error && r.hits.length === 0) continue;
      const prevMap = seenByRepo[r.repo] || {};
      const fresh = filterNewOrStale(r.hits, prevMap, { maxAgeDays: 7, now: Date.now() });
      const freshFps = new Set(fresh.map((h) => h.fingerprint));
      const nextMap = {};
      for (const h of r.hits) nextMap[h.fingerprint] = freshFps.has(h.fingerprint) ? now : (prevMap[h.fingerprint] || now);
      nextSeenByRepo[r.repo] = nextMap;
      for (const h of fresh) allNewHits.push({ repo: r.repo, ...h });
    }
    // Repos that errored OR were skipped this run keep their LAST successful
    // baseline rather than being wiped to empty, so a transient failure (or
    // simply running in cloud, where most configured repos are always
    // "skipped") doesn't make every hit look "new" again on a run that later
    // succeeds.
    for (const r of results) {
      if (!seenByRepo[r.repo]) continue;
      if (r.skipped || (r.error && r.hits.length === 0)) nextSeenByRepo[r.repo] = seenByRepo[r.repo];
      // Errored WITH partial hits: keep the old acceptances too, so a finding
      // the failed checker would have reported is not "new" next run.
      else if (r.error) nextSeenByRepo[r.repo] = { ...seenByRepo[r.repo], ...nextSeenByRepo[r.repo] };
    }
    next.publicationLeakSeen = nextSeenByRepo;

    if (allNewHits.length) {
      // `<repo> — <rel>:<line> [label]`: the repo is separated from the file
      // by whitespace, never glued on with ":" — a repo URL immediately
      // followed by ":README.md:3" reads (to a URL matcher, and to a person)
      // as one URL, and the scrubber would then replace repo, file and line
      // with a single <repo-url>, leaving the alert unactionable.
      const sample = allNewHits.slice(0, 5)
        .map((h) => `${h.repo} — ${h.rel}:${h.line} [${h.label}]`).join('; ');
      const more = allNewHits.length > 5 ? ` +${allNewHits.length - 5} more` : '';
      sig('publication_leak',
        `${allNewHits.length} new leak hit(s) across ${publicationRepos.length} configured repo(s)` +
        (cloud ? ' (cloud, in-place, --no-derived)' : '') +
        `: ${sample}${more}`,
        'manual-check');
    }
    if (errors.length) {
      sig('publication_leak_sweep_error',
        `sweep could not complete for ${errors.length} of ${publicationRepos.length} repo(s): ${errors.join('; ')}`,
        'manual-check');
    }
    // Skips are expected in cloud (every configured repo but the session's
    // own is always skipped there) and would fire every single day if
    // treated as a normal signal, so only report when the SET of skip notes
    // actually changed since the last run — a newly-added or newly-removed
    // skipped repo is worth a line; the steady state is not.
    const skipNotes = {};
    for (const r of skipped) skipNotes[r.repo] = r.note;
    next.publicationLeakSkipped = skipNotes;
    const prevSkipNotes = baseline.publicationLeakSkipped || {};
    const skipKeys = new Set([...Object.keys(skipNotes), ...Object.keys(prevSkipNotes)]);
    const skipChanged = [...skipKeys].some((k) => skipNotes[k] !== prevSkipNotes[k]);
    if (skipChanged && skipped.length) {
      sig('publication_leak_sweep_note',
        `${skipped.length} configured repo(s) not swept this run: ${skipped.map((r) => `${r.repo} (${r.note})`).join('; ')}`,
        'none');
    }
  } catch (err) {
    sig('publication_leak_sweep_error', `sweep crashed: ${err.message || err}`, 'manual-check');
  }
}

// --- 9. Main branch CI red ----------------------------------------------
// Suggestion-only: never re-runs, cancels, or fixes anything — it only reads
// gh's own view of the default branch's latest completed runs. Fails open
// (silent) whenever gh is missing, unauthenticated, or the API call errors
// (offline included) — see ci-status.mjs's checkRepoCiStatus().
//
// SCOPE DECISION (required to pick the safer of "public repos only" or "the
// current project only"): this checks the CURRENT PROJECT's own origin (cwd's
// git toplevel — whatever its visibility), PLUS any repo already confirmed
// PUBLIC by the publication-leak sweep above (`baseline.publicationKnownPublicRepos`,
// populated only when the opt-in `publication_leak_sweep` has actually run).
// No new repo-listing/discovery gh calls are made just for this feature, and
// no repo of UNKNOWN or private visibility is ever added beyond the current
// project itself. This is the current-project-only option, with free reuse of
// an already-vetted public list when that unrelated feature happens to be on.
const ciStatusOn = opt('ci_status_signal', true);
if (ciStatusOn) {
  try {
    const CI_STATUS_CACHE_MS = 10 * 60 * 1000;
    const CI_STATUS_MAX_REPOS = 5; // bound gh calls per run regardless of list size
    const ciCache = { ...(baseline.ciStatusCache || {}) };

    const currentProjectUrls = [];
    try {
      const originUrl = originUrlHere();
      if (originUrl) currentProjectUrls.push(originUrl);
    } catch { /* not a repo / no origin here: nothing to add */ }
    const knownPublicUrls = baseline.publicationKnownPublicRepos || [];

    const seenKeys = new Set();
    const targets = [];
    for (const u of currentProjectUrls) {
      const gh = githubOwnerRepoFromUrl(u, normalizeGitUrl);
      if (!gh || seenKeys.has(repoCacheKey(gh.owner, gh.repo))) continue;
      seenKeys.add(repoCacheKey(gh.owner, gh.repo));
      targets.push(gh);
    }
    for (const u of knownPublicUrls) {
      const gh = githubOwnerRepoFromUrl(u, normalizeGitUrl);
      if (!gh) continue;
      // Known public: safe to name in full in the signal text (scrub() below
      // keeps only repo references that normalize to something in this set).
      // Recorded unconditionally — even when this repo is ALSO the current
      // project (already a target from the loop above) or past the repo cap
      // below, its name must still be treated as public, not silently
      // skipped by the dedupe/cap that only governs which repos get gh calls.
      knownPublicForScrub.push(u, `${gh.owner}/${gh.repo}`);
      const key = repoCacheKey(gh.owner, gh.repo);
      if (seenKeys.has(key) || targets.length >= CI_STATUS_MAX_REPOS) continue;
      seenKeys.add(key);
      targets.push(gh);
    }

    for (const t of targets) {
      const key = repoCacheKey(t.owner, t.repo);
      const cached = ciCache[key];
      const fresh = cached && (Date.now() - Date.parse(cached.checkedAt || 0)) < CI_STATUS_CACHE_MS;
      let result = fresh ? cached : null;
      if (!result) {
        // AGENT_COMPANION_CI_STATUS_NO_GH: test/offline escape hatch, same
        // convention as AGENT_COMPANION_DISCOVERY_NO_GH above — take the "gh
        // unavailable" degrade path deterministically, with no real `gh`
        // call and no dependence on whether this machine has gh installed.
        const noGh = process.env.AGENT_COMPANION_CI_STATUS_NO_GH;
        const res = noGh
          ? { ok: false, reason: noGh === '1' ? 'gh is not installed' : String(noGh) }
          // eslint-disable-next-line no-await-in-loop
          : await checkRepoCiStatus({ owner: t.owner, repo: t.repo });
        result = res.ok
          ? { checkedAt: now, ok: true, red: res.red, workflows: res.workflows }
          : { checkedAt: now, ok: false, reason: res.reason };
        ciCache[key] = result;
      }
      if (result.ok && result.red) {
        const wfList = result.workflows
          .map((w) => `${w.name} red since ${w.redSince} (${w.latestUrl})`)
          .join('; ');
        sig('main_ci_red', `${t.owner}/${t.repo}: ${wfList}`, 'manual-check');
      }
    }
    next.ciStatusCache = ciCache;
  } catch { /* fail open: gh/network trouble here is never a reason to block the scout */ }
}

// Scrub every signal's text now that the known-public set is final.
{
  let scrub;
  try {
    const users = rawOsHandles();
    const home = homeRoot();
    const tokens = deriveTokens({
      devRoots: defaultDevRoots({ home }),
      claudeProjectsDir: join(claudeDir(), 'projects'),
      users,
      publicNames: knownPublicForScrub.flatMap((r) => [r, ...String(r).split('/')]),
    });
    scrub = makeScrubber({ users, names: tokens.names, joined: tokens.joined, publicUrls: knownPublicForScrub });
  } catch {
    // Deriving private names failed: still scrub paths/handles/URLs.
    scrub = makeScrubber({ users: rawOsHandles(), publicUrls: knownPublicForScrub });
  }
  for (const s of signals) s.detail = scrub(s.detail);
}

// Hand this run's (scrubbed) signals to the decision register's `signal` triggers, so a
// model release the scout saw can flag a decision whose changelog window starts later.
// A new flag adds (or refreshes) the decision_review_due signal.
if (opt('decision_register', true) && !suppressedKinds.has('decision_review_due')) {
  try {
    const nowT = nowDate().getTime();
    const hit = scanSignalsToState(signals, { nowT });
    if (hit.newFlags.length) {
      const loaded = loadRegister();
      if (loaded.ok) {
        const flagged = [...new Set(openFlags(readRegisterState(), loaded.register, nowT).map((f) => f.decision))];
        const at = signals.findIndex((s) => s.kind === 'decision_review_due');
        if (at >= 0) signals.splice(at, 1);
        if (flagged.length) signals.push({ kind: 'decision_review_due', detail: `decision review due: ${flagged.join(', ')}`, dispatch: 'none' });
      }
    }
  } catch { /* the register is advisory: never block the scout */ }
}

// Weekly kinds leave the daily report here, after the decision register has seen them.
const cadence = applyCadence({
  signals,
  kinds: weeklyKinds(opt('scout_weekly_kinds', WEEKLY_KINDS_DEFAULT)),
  held: baseline.weeklyHeld,
  weeklyAt: baseline.weeklyAt,
  nowMs: nowDate().getTime(),
});
signals.splice(0, signals.length, ...cadence.signals);
Object.assign(next, cadence.next);

writeFileSync(baselineFile, JSON.stringify({ ...baseline, ...next }, null, 2));

// Persist the latest result too. A locally SCHEDULED scout has no human at the
// keyboard when it runs; writing this lets the SessionStart hook surface any
// unresolved signal in the next interactive session — the zero-token way for a
// scheduled check to reach a person without waking a model to relay it.
const scoutResult = { checkedAt: now, changed: signals.length > 0, signals, held: cadence.heldKinds };
try {
  writeFileSync(stateFile('scout-latest.json'), JSON.stringify(scoutResult, null, 2));
} catch { /* reporting still goes to stdout */ }

// Append-only run history — scout-latest.json is overwritten every run and
// keeps no history of its own; this is the record of every past run.
try {
  appendFileSync(stateFile('scout-history.jsonl'), `${JSON.stringify(scoutResult)}\n`);
} catch { /* reporting still goes to stdout */ }

// Hand-off for the lead: what is new, cleared, changed or repeating, minus what an
// operator already triaged (scout-ack.mjs). Plain file writes, no model call, and a
// failure here never touches the scout's own result above.
try {
  recordRun(dirname(stateFile('scout-latest.json')), scoutResult, {
    threshold: opt('scout_repeat_days', DEFAULT_REPEAT_DAYS),
    ackCommand: ackCommandFor(dirname(dirname(fileURLToPath(import.meta.url)))),
  });
} catch { /* advisory */ }

process.stdout.write(JSON.stringify({
  changed: signals.length > 0,
  checkedAt: now,
  signals,
  baseline: next,
  syncLegacy: syncResult,
}, null, 2));
