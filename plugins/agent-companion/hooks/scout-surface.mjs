// SessionStart — surface what the locally scheduled scout found.
//
// The stateful signals (harness version delta, zero denials, spawn activity,
// unknown agent types) only exist where the plugin data directory persists,
// which means a scheduled `detect.mjs` on this machine. But a scheduled script
// has no one to tell. This hook reads its last result and puts unresolved
// signals in front of the next person to start a session here.
//
// Zero recurring tokens: the scheduled run is plain node, and this injects a
// few lines of context ONLY when there is a signal. A quiet scout adds nothing.
//
// Two INDEPENDENT sources feed one combined output, each gated by its own
// option, neither allowed to early-exit the whole hook (a single early
// `passthrough()` would silence the other):
//   1. the triage line for sessions in scout_triage_cwds (the passive signal list is now a catch-up item).
//   2. ci_status_signal — a one-line "main CI red since ..." note, read ONLY
//      from the cache detect.mjs's main_ci_red check already wrote to
//      baseline.json (state/baseline.json's `ciStatusCache`). This NEVER
//      calls gh or the network: it resolves the CURRENT cwd's repo with a
//      local `git remote get-url origin` (no network — reads local git
//      metadata only) and looks up that repo's cached status. A cache miss,
//      a green cache, or a repo the cache does not cover is silent.

import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readStdin, opt, stateDir, stateFile, passthrough, sessionIsSubagent, scoutSuppressed, stateRootPath,
} from './lib/context.mjs';
import { syncLegacy } from './lib/state-sync.mjs';
import { normalizeGitUrl } from '../scripts/lib/publication-sweep.mjs';
import { githubOwnerRepoFromUrl, repoCacheKey } from '../scripts/lib/ci-status.mjs';
import { readPending, markSeen } from '../scripts/lib/release-watch.mjs';
import { pendingSurface, markSurfaced, launchCheckup } from '../scripts/lib/daily-checkup.mjs';
import { pendingLine, markFlagsSurfaced } from '../scripts/lib/decision-register.mjs';
import {
  readState as readHandoffState, readAcks, evaluate as evaluateHandoff, triageLine, parseTriagePatterns, isTriageCwd, ackCommandFor, paths as handoffPaths, DEFAULT_REPEAT_DAYS,
} from '../scripts/lib/scout-handoff.mjs';
import { flagLine as releaseWatchLine, withdrawalLine, standingLine, outageLine, noteShown, noteHeld } from './lib/release-watch-state.mjs';
import { pendingUsageSummary, markUsageSurfaced, unattendedReason } from '../scripts/lib/usage/surface.mjs';

const MAX_AGE_DAYS = 7;
const RELEASE_KIND = 'cli_release_available';
const REGISTER_KIND = 'decision_review_due';
const OSS_KIND = 'oss_watch'; // library flags live in the scout report only: nothing is injected into a session

// --- Piece 1: the actionable line for a triage session -----------------------
// Sessions whose cwd matches the scout_triage_cwds option get the top unacknowledged
// signals (with days repeating) and the pointers to scout-delta.md and the ack
// command, instead of the passive kinds list. Every other session is unchanged.
// Reads only the hand-off state and ledger the scout wrote (scripts/lib/scout-handoff.mjs):
// no scan, no network, no model. Returns undefined when there is no hand-off state
// yet (the caller falls back to the passive line); null when everything is acknowledged.
function buildTriageBlock() {
  const dir = stateDir();
  const state = readHandoffState(dir);
  if (!state || !state.checkedAt) return undefined;
  const ageDays = (Date.now() - Date.parse(state.checkedAt)) / 86400000;
  if (!(ageDays <= MAX_AGE_DAYS)) return null; // stale results are not news
  const view = evaluateHandoff(state, readAcks(dir), { nowMs: Date.now(), threshold: opt('scout_repeat_days', DEFAULT_REPEAT_DAYS) });
  const hidden = scoutSuppressed();
  hidden.add(RELEASE_KIND);
  hidden.add(REGISTER_KIND);
  hidden.add(OSS_KIND);
  const here = dirname(dirname(fileURLToPath(import.meta.url)));
  const ctx = triageLine(view, {
    mdPath: handoffPaths(dir).md.split(String.fromCharCode(92)).join('/'),
    ackHint: `${ackCommandFor(here)} add <kind> --note "<why>"`,
    skipKinds: [...hidden],
  });
  if (!ctx) return null;
  return { summary: ctx.split(/\r?\n/)[0].replace('[agent-companion] ', 'agent-companion '), context: ctx };
}

function buildScoutBlock(payload) {
  // Triage sessions only. The passive signal list moved to the catch-up note (hooks/lib/session-delta.mjs): once per new flag, on a prompt.
  if (!isTriageCwd((payload && payload.cwd) || process.cwd(), parseTriagePatterns(opt('scout_triage_cwds', '')))) return null;
  // The triage line is shown once per session start; a compact start of the same
  // session does not repeat it.
  if (payload && payload.source === 'compact') return null;
  try { return buildTriageBlock() || null; } catch { return null; } // a damaged hand-off file shows nothing
}

// --- Piece 2: the cheap, cache-only "main CI red" note --------------------
// Never touches the network. `ciStatusCache` is written by
// scripts/detect.mjs's main_ci_red check into state/baseline.json; this only
// reads that file and a local (no-network) git remote lookup for the CURRENT
// project, so a stale or missing cache is silent, never a reason to call gh
// from a SessionStart hook.
function currentRepoKey() {
  try {
    // Inline windowsHide spawn (same minimal pattern as
    // hooks/lib/memory-index.mjs's own runGit()) rather than importing
    // scripts/lib/proc.mjs — hooks/ keeps its own tiny git wrapper so it
    // never depends on that module (see proc.mjs's own header).
    const r = spawnSync('git', ['remote', 'get-url', 'origin'], {
      cwd: process.cwd(), timeout: 5000, encoding: 'utf8', windowsHide: true,
    });
    if (r.error || r.status !== 0) return null;
    const originUrl = String(r.stdout || '').trim();
    if (!originUrl) return null;
    const gh = githubOwnerRepoFromUrl(originUrl, normalizeGitUrl);
    return gh ? repoCacheKey(gh.owner, gh.repo) : null;
  } catch {
    return null; // not a git repo, no origin, or git unavailable here: nothing to check
  }
}

function buildCiRedLine() {
  if (!opt('ci_status_signal', true)) return null;
  const key = currentRepoKey();
  if (!key) return null;

  let baseline = null;
  try { baseline = JSON.parse(readFileSync(stateFile('baseline.json'), 'utf8')); } catch { return null; }
  const entry = baseline?.ciStatusCache?.[key];
  if (!entry || !entry.ok || !entry.red || !Array.isArray(entry.workflows) || entry.workflows.length === 0) return null;

  // One line, one workflow (the first) — additional red workflows are named
  // in the count only, so this stays the "at most one line" this hook budgets.
  const first = entry.workflows[0];
  const more = entry.workflows.length > 1 ? ` (+${entry.workflows.length - 1} more workflow(s) also red)` : '';
  return `[agent-companion] main CI red since ${first.redSince}, ${first.name} — ${first.latestUrl}${more}`;
}

// --- Piece 3: a newer Claude Code release the operator has not been told about --
// The scout (scripts/lib/release-watch.mjs) did the reading; this only looks at
// its small state file, so there is no network and no child process here. One
// line, shown once per release: the versions are marked seen as it is built.
function buildReleaseLine(unattended) {
  if (!opt('release_watch', true)) return null;
  if (scoutSuppressed().has(RELEASE_KIND)) return null;
  const stateFilePath = stateFile('release-watch.json');
  let running = null;
  try { running = JSON.parse(readFileSync(stateFile('baseline.json'), 'utf8')).version; } catch { /* scout has not run */ }
  const pending = readPending(stateFilePath, running);
  if (!pending) return null;
  if (unattended()) return null; // unattended: not shown and not marked seen
  markSeen(stateFilePath, pending.versions);
  const oldest = pending.versions[pending.versions.length - 1];
  const range = pending.versions.length > 1 ? `${oldest} to ${pending.versions[0]}` : pending.versions[0];
  return `[agent-companion] Claude Code ${pending.latest} is out (installed ${pending.installed}): ${pending.releases} new release(s) (${range}), `
    + `${pending.items} relevant item(s). A change it needs for us shows in the morning brief.`;
}

// --- Piece 4: yesterday's plan usage, once per day -------------------------
// The scout started scripts/daily-checkup.mjs in the background (no model call);
// this only reads the last line of its history file, so there is no scan and no
// network here. One line, shown once per day: the day's share of the weekly
// limit against the target, the week so far, and any change switched on that day.
// The day is marked shown as the line is built (the caller prints it last).
// Unattended sessions (the 04:10 scout, a routine) are never shown it and never mark it shown.
// The same guard covers the release line (Piece 3) and the decision-register flag line (Piece 5).
// `unattended()` is asked only once something is pending, because its last check reads the
// desktop app's session records.
function buildCheckupLine(unattended) {
  if (!opt('daily_checkup', true)) return null;
  const pending = pendingSurface();
  if (!pending) return null;
  if (unattended()) return null;
  markSurfaced(pending.rec.day);
  return pending.line;
}

// --- Piece 6: the daily usage analysis summary (3 lines) --------------------
// Written by scripts/usage-analysis.mjs and the checkup pipeline into
// state/usage-analysis-latest.json; this only reads it. Shown once, and again only when the SET of
// regression ids changes. Unattended sessions never see it and never mark it. The caller marks the
// key shown, last, once the output is certain.
function buildUsagePiece(unattended) {
  if (!opt('usage_analysis', true)) return null;
  const pending = pendingUsageSummary({ root: stateRootPath() });
  if (!pending) return null;
  if (unattended()) return null;
  return pending;
}

// --- Piece 5: a standing decision is due for review -----------------------
// Reads only the register and its state file (scripts/lib/decision-register.mjs):
// no scan, no network, no child process, no model. One line per session start,
// for the first unsurfaced flag younger than 72 hours; the others show on later
// starts. Subagent sessions never reach here (the passthrough below). The caller
// marks the shown flag surfaced, last, once the output is certain.
function buildRegisterPiece(unattended) {
  if (!opt('decision_register', true)) return null;
  if (scoutSuppressed().has(REGISTER_KIND)) return null;
  const pending = pendingLine();
  if (!pending || !pending.line) return null;
  if (unattended()) return null; // unattended: not shown and not marked surfaced
  return pending;
}

try {
  const p = readStdin();

  // Drift signals and the main-CI note are for whoever steers the session. A
  // subagent that compacted runs the same SessionStart hooks, and has no use
  // for either (it cannot act on routing drift, and "main is red" is not its
  // brief), so it gets neither.
  if (sessionIsSubagent(p)) passthrough();

  // Recover any durable history left behind under the (pre-0.17.0) plugin
  // data directory before reading anything. Fully fail-open on its own; a
  // SessionStart hook must never block or throw because import had a bad day.
  try { syncLegacy(); } catch { /* fail open */ }

  let ciLine = null;
  try { ciLine = buildCiRedLine(); } catch { ciLine = null; }

  let scoutBlock = null;
  try { scoutBlock = buildScoutBlock(p); } catch { scoutBlock = null; }

  let unattendedWhy;
  const unattended = () => {
    if (unattendedWhy === undefined) unattendedWhy = unattendedReason({ payload: p, root: stateRootPath() });
    return unattendedWhy !== null;
  };

  // Knowledge digest (docs/KNOWLEDGE.md section D): one line of at most 300 chars, once per session, folded into the standing part.
  // Built before the release and checkup lines are marked shown: it is the one step whose time grows with the store, and a
  // hook cut off by its time limit loses all its output. The digest records itself as shown with the other marks, last.
  let digestPiece = null;
  try {
    if (!unattended()) {
      const { sessionDigestPiece } = await import('../scripts/lib/knowledge-cmds/digest.mjs');
      digestPiece = sessionDigestPiece({ sessionId: p.session_id });
    }
  } catch { digestPiece = null; }

  // Last, so a hook that dies before printing has not marked anything seen.
  let releaseLine = null;
  try { releaseLine = buildReleaseLine(unattended); } catch { releaseLine = null; }

  let checkupLine = null;
  try { checkupLine = buildCheckupLine(unattended); } catch { checkupLine = null; }

  let usagePiece = null;
  try { usagePiece = buildUsagePiece(unattended); } catch { usagePiece = null; }
  const usageLine = usagePiece ? usagePiece.lines.join('\n') : null;

  // Main sessions also start the background checkup when the scout has not (it is
  // idempotent: one attempt per 3 hours, one run at a time). Returns at once.
  try { launchCheckup(); } catch { /* advisory */ }

  let registerPiece = null;
  try { registerPiece = buildRegisterPiece(unattended); } catch { registerPiece = null; }
  const registerLine = registerPiece ? registerPiece.line : null;

  // Release watch: an open unanswered flag or a hold shows at every session start until answered or cleared (never marked seen).
  let watchLine = null;
  try { watchLine = unattended() ? null : releaseWatchLine({ sessionId: p.session_id, cwd: p.cwd }); } catch { watchLine = null; }
  // A flag or hold this session was shown has since been resolved: one line, once (it drops the pending ask).
  let withdrawPart = null;
  try { withdrawPart = unattended() ? null : withdrawalLine({ sessionId: p.session_id, transcriptPath: p.transcript_path }); } catch { withdrawPart = null; }
  // Standing health: one attended line per day when the daily look has findings (reports only, never a hold).
  let standingPart = null;
  try { standingPart = unattended() ? null : standingLine(); } catch { standingPart = null; }
  // Two sessions starting together build the same line: the one that finds it already shown leaves it out.
  try { if (digestPiece?.line && digestPiece.stale?.()) digestPiece = null; } catch { /* keep it */ }
  if (digestPiece?.line) standingPart = [standingPart, digestPiece.line].filter(Boolean).join('\n');
  // Hook outage: one attended notice per outage (guards did not run in that span); a notice only, never a flag or a hold.
  let outagePart = null;
  try { outagePart = unattended() ? null : outageLine(); } catch { outagePart = null; }

  if (!ciLine && !scoutBlock && !releaseLine && !checkupLine && !registerLine && !usageLine && !watchLine && !withdrawPart && !standingPart && !outagePart) passthrough();

  const contextParts = [withdrawPart, watchLine, outagePart, standingPart, ciLine, scoutBlock?.context, releaseLine, checkupLine, usageLine, registerLine].filter(Boolean);
  const summary = withdrawPart || watchLine || outagePart || standingPart || scoutBlock?.summary || ciLine || releaseLine || checkupLine || usagePiece?.lines[0] || registerLine;

  // Last, so a hook that dies before printing has not marked anything surfaced.
  if (registerPiece) { try { markFlagsSurfaced(registerPiece.keys); } catch { /* advisory */ } }
  if (usagePiece) { try { markUsageSurfaced(stateRootPath(), usagePiece); } catch { /* advisory */ } }
  if (digestPiece?.line) { try { digestPiece.commit(); } catch { /* advisory */ } }

  // The flag line is in this session's context: the first reply typed here counts as the operator's answer.
  if (watchLine) { try { noteShown(p.session_id); noteHeld(p); } catch { /* advisory */ } }

  process.stdout.write(JSON.stringify({
    systemMessage: summary,
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: contextParts.join('\n'),
    },
  }));
  process.exit(0);
} catch {
  passthrough(); // never break a session
}
