// digest: promotions, ignored counts, overlap flags and proposed enforce upgrades (docs/KNOWLEDGE.md section D).
//   knowledge.mjs digest [--since 7d] [--line] [--json]
// `--line` prints the one session-start line (at most LINE_MAX chars, empty when there is nothing to say).
// sessionDigestLine() is what hooks/scout-surface.mjs calls at session start: once per session, and only when the
// text changed since the last time it was shown. Section H: at most 300 chars (about 125 tokens), once per session.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadKnowledge } from '../../../hooks/lib/knowledge-store.mjs';
import { originAllowed } from '../../../hooks/lib/knowledge-hook-mode.mjs';
import { stateDir, telemetryDir, readJson, pluginVersion, versionBelow } from '../../../hooks/lib/context.mjs';
import { readLatest } from '../knowledge-cost.mjs';
import { readRows, PROMOTIONS_FILE, IGNORED_FILE } from '../knowledge-lifecycle.mjs';
import { unreadNote } from '../read-lines.mjs';
import { lintRecords } from '../knowledge-lint.mjs';

export const LINE_MAX = 300;
export const UPGRADE_MIN_IGNORED = 2;
export const UPGRADE_WINDOW_DAYS = 14;
const DAY = 86_400_000;
const SHOWN_FILE = 'knowledge-digest-shown.json';
const HEARTBEAT_FILE = 'knowledge-hook-events.json'; // written by hooks/lib/knowledge-hook.mjs (spec G.3)

export function parseSince(v, fallbackDays = 7) {
  const m = /^(\d+)\s*([dhw]?)$/i.exec(String(v ?? '').trim());
  if (!m) return fallbackDays * DAY;
  return Number(m[1]) * { d: DAY, h: 3_600_000, w: 7 * DAY, '': DAY }[m[2].toLowerCase()];
}

// A guard needs something checkable: a before-tool trigger with an args regex.
const guardable = (r) => (Array.isArray(r.triggers) ? r.triggers : []).some((t) => t.on === 'before-tool' && typeof t.args === 'string' && t.args);
const NEXT = { inform: 'remind', remind: 'guard' };

export function buildDigest({ sinceMs = 7 * DAY, now = Date.now(), deadline } = {}) {
  const since = now - sinceMs;
  // Only the operator's and the built-in records: an agent's record is never a rule, so nothing is proposed or flagged for one.
  const records = loadKnowledge().records.filter(originAllowed);
  const known = new Map(records.map((r) => [r.id, r]));
  const unread = [];
  const rows = readRows(PROMOTIONS_FILE, since, unread);
  const count = (a) => rows.filter((r) => a.includes(r.action)).length;
  const promotions = { promoted: count(['promote']), demoted: count(['demote']) };
  const supersedes = records.filter((r) => r.status === 'superseded').length;
  const ignoredAll = readRows(IGNORED_FILE, now - Math.max(sinceMs, UPGRADE_WINDOW_DAYS * DAY), unread);
  const ignored = {};
  for (const r of readRows(IGNORED_FILE, since, unread)) ignored[r.id] = (ignored[r.id] || 0) + 1;
  const recent = {};
  for (const r of ignoredAll) if (Date.parse(r.ts) >= now - UPGRADE_WINDOW_DAYS * DAY) recent[r.id] = (recent[r.id] || 0) + 1;
  const upgrades = [];
  for (const [id, n] of Object.entries(recent)) {
    if (n < UPGRADE_MIN_IGNORED) continue;
    const rec = known.get(id);
    if (!rec || rec.status !== 'active' || rec.builtin) continue;
    const from = rec.enforce || 'inform';
    const to = NEXT[from];
    if (!to || (to === 'guard' && !guardable(rec))) continue;
    upgrades.push({ id, from, to, ignored: n });
  }
  const overlaps = lintRecords({ now, deadline }).filter((f) => (f.kind === 'overlap' || f.kind === 'stale-project-copy') && f.ids.every((id) => known.has(id))).map((f) => ({ kind: f.kind, ids: f.ids }));
  const cost = costReport();
  if (cost) cost.proposals = cost.proposals.filter((p) => known.has(p.id));
  return { sinceDays: Math.round(sinceMs / DAY), promotions, supersedes, ignored, upgrades, overlaps, heartbeat: heartbeatReport({ sinceMs, now }), cost, ...(unread.length ? { notRead: unreadNote(unread) } : {}) };
}

// Spec G.3: event types with zero invocations in a window where sessions ran, and hook copies older than this plugin.
// A window with no heartbeat at all says so (recorded:false) and flags nothing: it cannot be told apart from no sessions.
export const EXPECTED_EVENTS = ['session-start', 'prompt', 'before-tool', 'after-tool', 'spawn'];
export function heartbeatReport({ sinceMs, now = Date.now(), current = pluginVersion() } = {}) {
  const raw = readJson(join(telemetryDir(), HEARTBEAT_FILE), null);
  const days = raw && raw.days && typeof raw.days === 'object' ? raw.days : null;
  if (!days) return { recorded: false, counts: {}, missing: [], stale: [] };
  const first = new Date(now - sinceMs).toISOString().slice(0, 10);
  const counts = {};
  const vers = new Set();
  for (const [day, evs] of Object.entries(days)) {
    if (day < first) continue;
    for (const [ev, e] of Object.entries(evs || {})) {
      counts[ev] = (counts[ev] || 0) + (Number(e?.n) || 0);
      for (const v of Object.keys(e?.vers || {})) vers.add(v);
    }
  }
  const ran = Object.values(counts).some((n) => n > 0);
  return {
    recorded: true, counts, missing: ran ? EXPECTED_EVENTS.filter((ev) => !(counts[ev] > 0)) : [],
    stale: current ? [...vers].filter((v) => versionBelow(v, current)).sort() : [],
  };
}

// Spec H.5: the last `knowledge.mjs cost` projection, cheap to read at session start. A worse week names the dearest records
// with a proposed change.
export function costReport() {
  const l = readLatest();
  if (!l) return null;
  const vb = l.vs_baseline || null;
  const inject = new Set((l.inject_instead || []).map((x) => x.id));
  const worse = !!vb && vb.at_or_below === false;
  return {
    measured_at: l.measured_at, sessions: l.sessions_compared, at_or_below: vb ? vb.at_or_below : null,
    lead_median: vb?.lead_median || null, worker_median: vb?.worker_median || null,
    deny_turns_per_session: { lead: l.lead?.deny_turns_per_session ?? null, worker: l.worker?.deny_turns_per_session ?? null },
    weekly_total_units: l.weekly_total_units, top: l.top_records || [],
    proposals: worse ? (l.top_records || []).map((t) => ({ id: t.id, change: inject.has(t.id) || t.deny_units > t.carry_units ? 'inject instead of deny' : 'narrow the trigger or retire' })) : [],
  };
}

const total = (d) => Object.values(d.promotions).reduce((a, b) => a + b, 0) + d.overlaps.length + d.upgrades.length + Object.keys(d.ignored).length
  + d.heartbeat.missing.length + d.heartbeat.stale.length + (d.cost?.proposals?.length ? 1 : 0);

export function digestLine(d) {
  if (!total(d)) return '';
  const bits = [];
  const p = d.promotions;
  if (p.promoted || p.demoted) bits.push(`${p.promoted} promoted, ${p.demoted} demoted`);
  if (d.overlaps.length) bits.push(`${d.overlaps.length} overlap flag${d.overlaps.length === 1 ? '' : 's'}`);
  const ig = Object.values(d.ignored).reduce((a, b) => a + b, 0);
  if (ig) bits.push(`${ig} ignored`);
  for (const u of d.upgrades) bits.push(`upgrade ${u.id} ${u.from}->${u.to}`);
  if (d.heartbeat.missing.length) bits.push(`no hook events: ${d.heartbeat.missing.join(', ')}`);
  if (d.heartbeat.stale.length) bits.push(`stale hook copy ${d.heartbeat.stale.join(', ')}`);
  if (d.cost?.proposals?.length) bits.push(`cost above baseline: ${d.cost.proposals.slice(0, 2).map((x) => `${x.id} (${x.change})`).join(', ')}`);
  const head = `Knowledge, last ${d.sinceDays}d: `;
  const tail = ' (knowledge.mjs digest)';
  let line = head + bits.join('; ') + tail;
  while (line.length > LINE_MAX && bits.length > 1) { bits.pop(); line = `${head}${bits.join('; ')}; more${tail}`; }
  return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 1)}…` : line;
}

// Session-start delivery: once per session, and not again while the text is unchanged. Never throws.
// A hook has a time limit and loses everything it printed when it hits it, so the work here has its own smaller budget:
// when the store is too big for it, the digest steps aside for BACKOFF_MS (recorded in the shown file) instead of
// being rebuilt, and failing, on every start.
export const BUDGET_MS = 2000;
export const BACKOFF_MS = 3_600_000;

// Returns { line, commit }. `commit()` records the line as shown; the caller runs it once the output is certain,
// so a hook that is cut off after this has not marked a line nobody saw. Never throws.
export function sessionDigestPiece({ sessionId, now = Date.now(), budgetMs = BUDGET_MS } = {}) {
  const none = { line: '', commit() {} };
  try {
    const file = join(stateDir(), SHOWN_FILE);
    let shown = { sessions: [], hash: '' };
    if (existsSync(file)) { try { shown = { ...shown, ...JSON.parse(readFileSync(file, 'utf8')) }; } catch { /* start fresh */ } }
    if (!Array.isArray(shown.sessions)) shown.sessions = [];
    if (sessionId && shown.sessions.includes(sessionId)) return none;
    if (Number(shown.backoffUntil) > Date.now()) return none;
    // Reads the file again at the time it is used: another session starting at the same moment may have written it since.
    const fresh = () => { try { const d = JSON.parse(readFileSync(file, 'utf8')); return { ...d, sessions: Array.isArray(d.sessions) ? d.sessions : [] }; } catch { return shown; } };
    const save = (extra, base = shown) => { try { writeFileSync(file, JSON.stringify({ sessions: base.sessions.slice(-50), hash: base.hash, ...extra })); } catch { /* advisory */ } };
    let line;
    try {
      line = digestLine(buildDigest({ now, deadline: Date.now() + budgetMs }));
    } catch {
      save({ backoffUntil: Date.now() + BACKOFF_MS });
      return none;
    }
    if (!line || line === shown.hash) return none;
    return {
      line,
      // True when another session has shown this same line since this one was built: the caller then leaves it out.
      stale() { const now2 = fresh(); return now2.hash === line || (!!sessionId && now2.sessions.includes(sessionId)); },
      commit() { const cur = fresh(); save({ sessions: [...cur.sessions, ...(sessionId ? [sessionId] : [])].slice(-50), hash: line }, cur); },
    };
  } catch { return none; }
}

export function sessionDigestLine(opts = {}) {
  const piece = sessionDigestPiece(opts);
  piece.commit();
  return piece.line;
}

export const command = {
  name: 'digest',
  summary: 'promotions, ignored counts, overlap flags and proposed enforce upgrades',
  usage: 'digest [--since 7d] [--line] [--json]',
  booleans: ['line'],
  run({ flags, json, out }) {
    const d = buildDigest({ sinceMs: parseSince(flags.since) });
    if (flags.line === true) { const l = digestLine(d); if (l) out(l); return 0; }
    if (json) { out(JSON.stringify(d, null, 2)); return 0; }
    const p = d.promotions;
    out(`Knowledge digest, last ${d.sinceDays} days`);
    out(`promotions: ${p.promoted} promoted, ${p.demoted} demoted; ${d.supersedes} superseded record${d.supersedes === 1 ? '' : 's'} in the file`);
    out(`ignored: ${Object.keys(d.ignored).length ? Object.entries(d.ignored).map(([k, n]) => `${k} x${n}`).join(', ') : 'none'}`);
    out(`overlap flags: ${d.overlaps.length ? d.overlaps.map((o) => `${o.kind} ${o.ids.join(' / ')}`).join('; ') : 'none'}`);
    out(`proposed upgrades: ${d.upgrades.length ? d.upgrades.map((u) => `${u.id} ${u.from} -> ${u.to} (ignored ${u.ignored}x in ${UPGRADE_WINDOW_DAYS} days)`).join('; ') : 'none'}`);
    const h = d.heartbeat;
    out(`hook heartbeat: ${h.recorded ? Object.entries(h.counts).map(([k, n]) => `${k} ${n}`).join(', ') || 'no events' : 'none recorded yet'}${h.missing.length ? `; ZERO invocations: ${h.missing.join(', ')}` : ''}${h.stale.length ? `; stale copy versions: ${h.stale.join(', ')}` : ''}`);
    if (d.notRead) out(`not read: ${d.notRead}`);
    const c = d.cost;
    if (!c) out('weekly cost: no projection yet (run `knowledge.mjs cost`)');
    else {
      const m = (x) => (x ? `${x.projected} vs ${x.baseline}` : 'n/a');
      out(`weekly cost (projection of ${String(c.measured_at).slice(0, 10)}, ${c.sessions} sessions): lead median ${m(c.lead_median)}, worker median ${m(c.worker_median)}, deny turns per session lead ${c.deny_turns_per_session.lead ?? 'n/a'} worker ${c.deny_turns_per_session.worker ?? 'n/a'}; ${c.at_or_below === false ? 'ABOVE the baseline' : c.at_or_below ? 'at or below the baseline' : 'no baseline compared'}`);
      out(`top-cost records: ${c.top.length ? c.top.map((t) => `${t.id} (${t.total_units} units)`).join(', ') : 'none'}${c.proposals.length ? `; proposed: ${c.proposals.map((x) => `${x.id} -> ${x.change}`).join(', ')}` : ''}`);
    }
    return 0;
  },
};
