// digest: promotions, ignored counts, overlap flags and proposed enforce upgrades (docs/KNOWLEDGE.md section D).
//   knowledge.mjs digest [--since 7d] [--line] [--json]
// `--line` prints the one session-start line (at most LINE_MAX chars, empty when there is nothing to say).
// sessionDigestLine() is what hooks/scout-surface.mjs calls at session start: once per session, and only when the
// text changed since the last time it was shown. Section H: at most 300 chars (about 125 tokens), once per session.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadKnowledge } from '../../../hooks/lib/knowledge-store.mjs';
import { stateDir } from '../../../hooks/lib/context.mjs';
import { readRows, PROMOTIONS_FILE, IGNORED_FILE } from '../knowledge-lifecycle.mjs';
import { lintRecords } from '../knowledge-lint.mjs';

export const LINE_MAX = 300;
export const UPGRADE_MIN_IGNORED = 2;
export const UPGRADE_WINDOW_DAYS = 14;
const DAY = 86_400_000;
const SHOWN_FILE = 'knowledge-digest-shown.json';

export function parseSince(v, fallbackDays = 7) {
  const m = /^(\d+)\s*([dhw]?)$/i.exec(String(v ?? '').trim());
  if (!m) return fallbackDays * DAY;
  return Number(m[1]) * { d: DAY, h: 3_600_000, w: 7 * DAY, '': DAY }[m[2].toLowerCase()];
}

// A guard needs something checkable: a before-tool trigger with an args regex.
const guardable = (r) => (Array.isArray(r.triggers) ? r.triggers : []).some((t) => t.on === 'before-tool' && typeof t.args === 'string' && t.args);
const NEXT = { inform: 'remind', remind: 'guard' };

export function buildDigest({ sinceMs = 7 * DAY, now = Date.now() } = {}) {
  const since = now - sinceMs;
  const records = loadKnowledge().records;
  const rows = readRows(PROMOTIONS_FILE, since);
  const count = (a) => rows.filter((r) => a.includes(r.action)).length;
  const promotions = { promoted: count(['promote', 'auto-promote']), demoted: count(['demote']), activated: count(['activate', 'pending-activate']), retired: count(['pending-retire']) };
  const supersedes = records.filter((r) => r.status === 'superseded').length;
  const ignoredAll = readRows(IGNORED_FILE, now - Math.max(sinceMs, UPGRADE_WINDOW_DAYS * DAY));
  const ignored = {};
  for (const r of readRows(IGNORED_FILE, since)) ignored[r.id] = (ignored[r.id] || 0) + 1;
  const recent = {};
  for (const r of ignoredAll) if (Date.parse(r.ts) >= now - UPGRADE_WINDOW_DAYS * DAY) recent[r.id] = (recent[r.id] || 0) + 1;
  const upgrades = [];
  for (const [id, n] of Object.entries(recent)) {
    if (n < UPGRADE_MIN_IGNORED) continue;
    const rec = records.find((r) => r.id === id);
    if (!rec || rec.status !== 'active' || rec.builtin) continue;
    const from = rec.enforce || 'inform';
    const to = NEXT[from];
    if (!to || (to === 'guard' && !guardable(rec))) continue;
    upgrades.push({ id, from, to, ignored: n });
  }
  const overlaps = lintRecords({ now }).filter((f) => f.kind === 'overlap' || f.kind === 'stale-project-copy').map((f) => ({ kind: f.kind, ids: f.ids }));
  return { sinceDays: Math.round(sinceMs / DAY), promotions, supersedes, ignored, upgrades, overlaps };
}

const total = (d) => Object.values(d.promotions).reduce((a, b) => a + b, 0) + d.overlaps.length + d.upgrades.length + Object.keys(d.ignored).length;

export function digestLine(d) {
  if (!total(d)) return '';
  const bits = [];
  const p = d.promotions;
  if (p.promoted || p.demoted || p.activated || p.retired) bits.push(`${p.promoted} promoted, ${p.demoted} demoted, ${p.activated} activated, ${p.retired} retired`);
  if (d.overlaps.length) bits.push(`${d.overlaps.length} overlap flag${d.overlaps.length === 1 ? '' : 's'}`);
  const ig = Object.values(d.ignored).reduce((a, b) => a + b, 0);
  if (ig) bits.push(`${ig} ignored`);
  for (const u of d.upgrades) bits.push(`upgrade ${u.id} ${u.from}->${u.to}`);
  const head = `Knowledge, last ${d.sinceDays}d: `;
  const tail = ' (knowledge.mjs digest)';
  let line = head + bits.join('; ') + tail;
  while (line.length > LINE_MAX && bits.length > 1) { bits.pop(); line = `${head}${bits.join('; ')}; more${tail}`; }
  return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 1)}…` : line;
}

// Session-start delivery: once per session, and not again while the text is unchanged. Never throws.
export function sessionDigestLine({ sessionId, now = Date.now() } = {}) {
  try {
    const file = join(stateDir(), SHOWN_FILE);
    let shown = { sessions: [], hash: '' };
    if (existsSync(file)) { try { shown = { ...shown, ...JSON.parse(readFileSync(file, 'utf8')) }; } catch { /* start fresh */ } }
    if (sessionId && shown.sessions.includes(sessionId)) return '';
    const line = digestLine(buildDigest({ now }));
    if (!line || line === shown.hash) return '';
    writeFileSync(file, JSON.stringify({ sessions: [...shown.sessions, ...(sessionId ? [sessionId] : [])].slice(-50), hash: line }));
    return line;
  } catch { return ''; }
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
    out(`promotions: ${p.promoted} promoted, ${p.demoted} demoted, ${p.activated} activated, ${p.retired} retired; ${d.supersedes} superseded record${d.supersedes === 1 ? '' : 's'} in the file`);
    out(`ignored: ${Object.keys(d.ignored).length ? Object.entries(d.ignored).map(([k, n]) => `${k} x${n}`).join(', ') : 'none'}`);
    out(`overlap flags: ${d.overlaps.length ? d.overlaps.map((o) => `${o.kind} ${o.ids.join(' / ')}`).join('; ') : 'none'}`);
    out(`proposed upgrades: ${d.upgrades.length ? d.upgrades.map((u) => `${u.id} ${u.from} -> ${u.to} (ignored ${u.ignored}x in ${UPGRADE_WINDOW_DAYS} days)`).join('; ') : 'none'}`);
    return 0;
  },
};
