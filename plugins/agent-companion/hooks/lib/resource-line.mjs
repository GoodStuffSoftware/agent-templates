// "Shared resources:" session line: what the machine-wide resource queue holds
// right now, for every agent on the box (hooks/advisory-b.mjs adds it beside
// "Other live sessions", at SessionStart and, when it changed, per prompt).
//
// Reads resourceStatus() (scripts/ci-budget.mjs) in-process: no spawn, no cpu
// sample, fail soft. The line appears only when something is held, queued,
// reserved or was cleared in the last 15 minutes (or, from 2 active leads, to show the lead count), and stays near 300 characters.
// Spec: docs/resource-queue.md (status schema v1; `reservations` is read when the
// status carries it).

import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, readdirSync, statSync, openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { stateDir } from './context.mjs';

export const LINE_MAX_CHARS = 300;
export const CLEARED_WINDOW_MS = 15 * 60_000;
// An orchestration session ("lead") is one with a helper spawn in the last hour; the line shows the
// count from two leads up and warns above LEAD_WARN_ABOVE (each extra lead adds cold re-reads).
export const LEAD_WINDOW_MS = 3600_000;
export const LEAD_WARN_ABOVE = 4;
export const LEAD_SHOW_FROM = 2;
const LEDGER_TAIL_BYTES = 256 * 1024;

export const ALERT_PART_MAX = 90;
export const ALERT_EVENT_TTL_MS = 15 * 60_000; // a reap event closes by itself after this
export const ALERT_STALE_MS = 2 * 3600_000; // a condition alert nobody re-checked for this long is not shown
export const ALERT_FUTURE_SLACK_MS = 60_000; // a recorded time further ahead of the clock than this is a clock step or a corrupt value (same slack as queue-alerts.mjs)
const ALERT_RANK = { freeze: 0, 'outside-load': 1, 'long-wait': 2, 'lease-over-declared': 3 };

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');

const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, Math.max(1, n - 1))}~` : t; };

export function ageText(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m}m` : `${Math.round(m / 60)}h`;
}

// Open, unexpired alerts from <ledger>/alerts-state.json (written by the queue; schema v1:
// {v, checkedAt, streak, open: {<key>: {kind, firstAt, lastAt, count, summary}}}), most severe first
// (freeze, outside-load, long-wait, reap events), then oldest first. One small file read; a missing,
// empty or corrupt file gives []. Never throws.
export function readOpenAlerts(dir, now = Date.now()) {
  try {
    const st = JSON.parse(readFileSync(join(dir, 'alerts-state.json'), 'utf8'));
    return normalizeAlerts(Object.entries(st?.open && typeof st.open === 'object' ? st.open : {})
      .filter(([, a]) => a && typeof a === 'object' && typeof a.kind === 'string' && a.kind)
      .map(([key, a]) => ({ ...a, key })), now);
  } catch { return []; }
}

function normalizeAlerts(list, now) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    const key = String(a.key ?? a.kind ?? '');
    const kind = String(a.kind ?? key.split(':')[0]);
    if (!kind) continue;
    const since = Number(a.since ?? a.firstAt);
    const lastAt = Number(a.lastAt);
    if (Number.isFinite(Number(a.expiresAt)) && Number(a.expiresAt) > 0 && Number(a.expiresAt) <= now) continue;
    if (kind === 'reap' && Number.isFinite(since) && now - since >= ALERT_EVENT_TTL_MS) continue;
    // A row without readable timestamps cannot be aged, so it counts as expired (a stale file must not show a permanent alert).
    if (!Number.isFinite(since) || !Number.isFinite(lastAt) || now - lastAt >= ALERT_STALE_MS) continue;
    // A time ahead of the clock never ages (now - lastAt stays negative), so it would pin the alert on screen. This read-only path
    // cannot write a clamped value back as readAlertsState does, so such a row counts as expired too.
    if (since > now + ALERT_FUTURE_SLACK_MS || lastAt > now + ALERT_FUTURE_SLACK_MS) continue;
    out.push({ key: key || kind, kind, since: Number.isFinite(since) ? since : null, lastAt, summary: String(a.summary ?? ''), ...(a.quiet === true ? { quiet: true } : {}) });
  }
  const rank = (a) => ALERT_RANK[a.kind] ?? 9;
  return out.sort((x, y) => rank(x) - rank(y) || (x.since ?? Infinity) - (y.since ?? Infinity));
}

// What a session sees: a quiet alert (an over-declared run with a known class on a machine that is not overloaded) is for
// `status` only, so it is left out here. An entry without `quiet` (an older state file) shows as before.
const openAlertsOf = (status, now) => normalizeAlerts(status?.alerts, now).filter((a) => a.quiet !== true);

// "freeze 14m", "outside-load ~17", "long-wait 9m", "reap": the kind plus one figure.
function alertItem(a, now) {
  const m = /outside ~(\d+(?:\.\d+)?)/.exec(a.summary);
  if (a.kind === 'outside-load' && m) return `${a.kind} ~${Math.round(Number(m[1]))}`;
  if (a.kind !== 'reap' && a.since) return `${a.kind} ${ageText(now - a.since)}`;
  return clip(a.kind, 16);
}

function alertPart(status, now) {
  const al = openAlertsOf(status, now);
  if (!al.length) return '';
  const tailText = ' (resource-queue.mjs status)';
  const items = al.slice(0, 2).map((a) => alertItem(a, now));
  const more = al.length > 2 ? ` +${al.length - 2}` : '';
  const part = `ALERT: ${items.join(', ')}${more}${tailText}`;
  return part.length > ALERT_PART_MAX ? `${part.slice(0, ALERT_PART_MAX - 2)}~)` : part;
}

function who(h, long) {
  const name = clip(h.label || (h.session ? String(h.session).slice(0, 8) : h.id), 16);
  if (!long) return name;
  const proj = clip(h.project || h.repo || '', 12);
  return `${name}${proj ? `@${proj}` : ''} ${ageText(h.ageMs)}${h.alive === false ? ' DEAD' : h.stale ? ' STALE' : ''}${h.stuck ? ` STUCK ${ageText(h.stuck.quietMs)}` : ''}${isQuiet(h) && !h.stuck && !recentProgress(h) ? ' IDLE?' : ''}${h.overTime && !h.stuck ? ` OVER${h.overTime.limitSource ? ` (limit ${ageText(h.overTime.maxHoldMs)} from ${h.overTime.limitRuns} runs)` : ''}` : ''}${h.hbStale ? ' HB?' : ''}`;
}

// A holder over time AND measured quiet shows both flags (the sweep sets idleFlag beside overTime; a
// status that carries only overTime.activity "idle" is read the same way).
const isQuiet = (h) => Boolean(h.idleFlag) || h.overTime?.activity === 'idle';
// A holder whose progress sampler saw work (io, spawn, output) inside the idle window is not idle, only quiet on cpu.
const recentProgress = (h) => Boolean(h.progress && h.progress.fresh && !h.progress.stuck && Number(h.progress.quietMs) < Number(h.idleFlag?.idleLimitMs ?? Infinity));
const isFlagged = (h) => Boolean(h.stuck) || isQuiet(h) || Boolean(h.overTime) || Boolean(h.hbStale);
// The way out for a hung flagged holder: the stable launcher (installed at SessionStart) plus its lease id.
export const releaseHint = (h) => `release a flagged one by hand: node ~/.claude/agent-companion/bin/resource-queue.mjs release ${h.id}`;

function reservationText(r, now) {
  const res = clip(r.resource ?? r.name ?? '', 14);
  const forWho = clip(r.forGroup ?? r.for ?? r.group ?? '', 14);
  const left = Number.isFinite(Number(r.expiresAt)) && Number(r.expiresAt) > 0 ? ` ${ageText(Number(r.expiresAt) - now)} left` : '';
  return `${res} for ${forWho}${left}`.trim();
}

// What a queue entry waits on: 'queue' reads "behind <n>)" (the ticket ahead), 'cpu' reads "cpu (F free)", anything else its name.
function blockText(e) {
  const b = e.blockedBy ?? [];
  if (!b.length) return '';
  const item = (r) => (r === 'queue' ? `behind ${e.behind ?? '?'})` : r === 'cpu' && Number.isFinite(Number(e.cpuFree)) ? `cpu (${e.cpuFree} free)` : r);
  const ordered = [...b.filter((r) => r === 'queue'), ...b.filter((r) => r !== 'queue')];
  return `${ordered[0] === 'queue' ? ' ' : ' for '}${ordered.map(item).join('+')}`;
}

/** Recent clears inside the window, newest first. */
export function recentClearsIn(status, now) {
  return (status.recentClears ?? []).filter((c) => Number(c.at) >= now - CLEARED_WINDOW_MS && Number(c.at) <= now + 60_000);
}

/**
 * How many orchestration sessions on this machine spawned a helper in the last hour, from the plugin's
 * per-session worker ledger (state/worker-ledger/<session>.jsonl, one row per SubagentStart and Stop).
 * One stat per file; only a file touched inside the window is read, and only its last 256 KB. Never throws.
 */
export function activeLeads({ now = Date.now(), windowMs = LEAD_WINDOW_MS, dir = join(stateDir(), 'worker-ledger') } = {}) {
  let names;
  try { names = readdirSync(dir); } catch { return 0; }
  const cutoff = now - windowMs;
  let n = 0;
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    try {
      const f = join(dir, name);
      if (statSync(f).mtimeMs < cutoff) continue;
      if (lastStartMs(f) >= cutoff) n += 1;
    } catch { /* one bad file never hides the rest */ }
  }
  return n;
}

// Newest 'start' row time in a ledger file (ms), or 0. Reads at most the tail of the file.
function lastStartMs(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, LEDGER_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    let best = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"start"')) continue;
      let r; try { r = JSON.parse(lines[i]); } catch { continue; }
      if (r && r.ev === 'start') { const t = Date.parse(r.at); if (Number.isFinite(t) && t > best) best = t; }
    }
    return best;
  } catch { return 0; } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } } }
}

const leadsShown = (leads) => Number(leads) >= LEAD_SHOW_FROM;
const leadsPart = (leads) => `leads active (helper spawn in the last hour): ${leads}`;
const LEADS_WARNING = ` More than ${LEAD_WARN_ABOVE} leads active: each extra lead adds cold re-reads of its whole conversation.`;

/** Is there anything worth a line? */
export function hasActivity(status, now = Date.now()) {
  if (!status || status.ok === false) return false;
  if ((status.resources ?? []).some((r) => (r.holders ?? []).length || r.held > 0)) return true;
  if ((status.queue ?? []).length) return true;
  if ((status.reservations ?? []).length) return true;
  if (recentClearsIn(status, now).length) return true;
  if (openAlertsOf(status, now).length) return true;
  return false;
}

/**
 * The line, or null when nothing is held, queued, reserved or recently cleared.
 * Each holder is spelled out once (first resource that lists it); later resources
 * name it by label only, so the 300-character budget goes to the information.
 */
export function renderSharedResources(status, { now = Date.now(), max = LINE_MAX_CHARS, leads = 0 } = {}) {
  const queueBusy = hasActivity(status, now);
  if (!queueBusy && !leadsShown(leads)) return null;
  const seen = new Set();
  const parts = [];
  for (const r of status.resources ?? []) {
    const holders = r.holders ?? [];
    if (!holders.length && !(r.held > 0)) continue;
    const list = holders.map((h) => {
      const first = !seen.has(h.id);
      seen.add(h.id);
      return who(h, first);
    });
    parts.push(`${r.name} ${r.held}/${r.capacity}${list.length ? `: ${list.join(', ')}` : ''}`);
  }
  const q = status.queue ?? [];
  const m = status.machine;
  if (q.some((e) => (e.blockedBy ?? []).includes('cpu')) && m && Number.isFinite(Number(m.busyCores)) && Number.isFinite(Number(m.cores))) {
    parts.push(`cpu ${m.busyCores}/${m.cores} busy${Number.isFinite(Number(m.externalCores)) ? ` (${m.externalCores} outside)` : ''}`);
  }
  if (q.length) {
    parts.push(`queue: ${q.slice(0, 4).map((e, i) => `${i + 1}) ${clip(e.label || e.session || e.id, 14)}${e.project ? `@${clip(e.project, 10)}` : ''} ${ageText(e.waitedMs)}${e.alive === false ? ' DEAD' : ''}${blockText(e)}`).join(', ')}${q.length > 4 ? ` +${q.length - 4}` : ''}`);
  }
  const rs = status.reservations ?? [];
  if (rs.length) parts.push(`reserved: ${rs.slice(0, 2).map((r) => reservationText(r, now)).join(', ')}${rs.length > 2 ? ` +${rs.length - 2}` : ''}`);
  const cl = recentClearsIn(status, now);
  if (cl.length) {
    const c = cl[0];
    parts.push(`cleared ${ageText(now - c.at)} ago: ${clip(c.rule, 14)} ${clip(c.label || c.id, 16)}${cl.length > 1 ? ` +${cl.length - 1}` : ''}`);
  }
  const ap = alertPart(status, now);
  // A flagged live holder is kept until it exits or the 4 h ceiling; the line names the manual way out
  // (first flagged holder), and the body is clipped to leave room for it.
  if (leadsShown(leads)) parts.push(leadsPart(leads));
  const warn = Number(leads) > LEAD_WARN_ABOVE ? LEADS_WARNING : '';
  const flagged = (status.resources ?? []).flatMap((r) => r.holders ?? []).find((h) => h.alive !== false && isFlagged(h));
  const hint = flagged ? ` ${releaseHint(flagged)}.` : '';
  // The lead warning and the release hint are reserved first; the body is clipped to what is left.
  const tail = `${warn}${hint}${ap ? ` ${ap}.` : ''}`;
  // An alert with nothing else to show reads "Shared resources: ALERT: ...", not "Shared resources: . ALERT: ...".
  let line = parts.length ? `Shared resources: ${parts.join('; ')}.` : 'Shared resources:';
  if (parts.length && line.length > max - tail.length) line = `${line.slice(0, Math.max(1, max - tail.length - 2))}~.`;
  return `${line}${tail}`;
}

/** Changes only when who holds, who waits, what is reserved or what was cleared changes (not with the clock). */
export function resourceSignature(status, now = Date.now(), leads = 0) {
  // The lead count joins the signature as a bucket (none, a few, over the warning level), so a change
  // of count inside a bucket does not re-show the line on every prompt.
  const lb = Number(leads) > LEAD_WARN_ABOVE ? 'warn' : leadsShown(leads) ? 'few' : '';
  if (!hasActivity(status, now)) return lb ? JSON.stringify(['leads', lb]) : '';
  const hs = [];
  for (const r of status.resources ?? []) for (const h of r.holders ?? []) hs.push(`${r.name}:${h.id}:${h.alive === false ? 'd' : h.stale ? 's' : 'a'}${isQuiet(h) ? 'i' : ''}${h.overTime ? 'o' : ''}${h.hbStale ? 'h' : ''}${h.stuck ? 'k' : ''}`);
  return JSON.stringify([
    hs, (status.queue ?? []).map((e) => e.id), (status.reservations ?? []).map((r) => r.id ?? r.resource),
    recentClearsIn(status, now).map((c) => `${c.at}:${c.id}`), lb, openAlertsOf(status, now).map((a) => a.key),
  ]);
}

async function readStatus(opts = {}) {
  const mod = await import(pathToFileURL(join(SCRIPTS, 'ci-budget.mjs')).href);
  return mod.resourceStatus(opts);
}

async function defaultLedgerDir() {
  const mod = await import(pathToFileURL(join(SCRIPTS, 'ci-budget.mjs')).href);
  return mod.budgetDir();
}

const safe = (s) => String(s || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');

/**
 * The note for a hook event. mode 'start': the line whenever there is one.
 * mode 'change': only when the signature differs from the last one this session saw.
 * Never throws; returns null on any failure.
 */
export async function sharedResourcesNote(p, { mode = 'start', now = Date.now(), status = null, sigFile = null, leads = null, alerts = null, ledgerDir = null } = {}) {
  try {
    const st0 = status ?? await readStatus();
    // The queue's open alerts: one small file read from the ledger directory, never a spawn.
    const al = alerts ?? (st0?.ok === false ? [] : readOpenAlerts(ledgerDir ?? await defaultLedgerDir(), now));
    const st = al.length ? { ...st0, alerts: al } : st0;
    const nLeads = leads ?? activeLeads({ now });
    const line = renderSharedResources(st, { now, leads: nLeads });
    const sig = resourceSignature(st, now, nLeads);
    const f = sigFile ?? join(stateDir(), `resource-line-${safe(p?.session_id)}.sig`);
    let prev = null;
    try { prev = readFileSync(f, 'utf8'); } catch { /* none */ }
    if (prev !== sig) { try { writeFileSync(f, sig); } catch { /* ignore */ } }
    if (!line) return null;
    if (mode === 'change' && prev === sig) return null;
    return line;
  } catch { return null; }
}

/** SessionStart: make sure the stable launcher exists (idempotent, one small file read). */
export async function ensureLauncher() {
  try {
    const mod = await import(pathToFileURL(join(SCRIPTS, 'resource-queue.mjs')).href);
    return mod.installLauncher();
  } catch { return 'failed'; }
}

/**
 * SessionStart, lead only: the one-line machine capacity estimate (free memory and cpu count -> how many
 * concurrent sessions fit). It lives here since 0.36.1: it used to be its own hook, option `capacity_probe`
 * (now a deprecated no-op). Read-only, no process spawn; null on any failure.
 */
export async function capacityNote() {
  try {
    const m = await import(pathToFileURL(join(SCRIPTS, 'capacity.mjs')).href);
    return m.formatHookLine(m.buildReport({ includeProcessCount: false }));
  } catch { return null; }
}
