// Knowledge cost model (0.31.92): what rule delivery costs per session, today
// (baseline) and under the knowledge-record design (project).
//
// READ-ONLY over local data: the plugin's telemetry directory and the Claude
// Code transcripts. Nothing here leaves the machine and no text is kept: a
// transcript's injected text is measured (chars) and thrown away.
//
// Cost model (docs of the spec, section H). Units are "base-input token
// equivalents": one uncached input token = 1, a cache read = readWeight
// (0.1), a cache write = writeWeight (1.25, five-minute cache). Prose tokens
// = chars / charsPerToken (2.4).
//   - An injection of T tokens at turn i of a session with N turns is written
//     once and read on every later turn: T * (write + (N - i) * read).
//     Session start is i = 0, so it is carried all session; a spawn suffix is
//     i = 0 of the worker, so it costs one write then a read per worker turn.
//   - A deny costs one extra model turn that re-reads the context as it stood
//     at that point: ctx * read.
//
// Not measurable here (see the CLI's `assumptions` output): the prompt vs
// event-turn split (one UserPromptSubmit block either way), cache expiry
// between turns, the retried call's output tokens, and compaction (the carry
// is counted to the end of the transcript, so a compaction that drops the
// text makes the carry an overstatement; a re-injection at SessionStart:compact
// is counted as its own injection).

import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { telemetryDir, stateDir } from '../../hooks/lib/context.mjs';
import { transcriptsRoot, discoverTranscripts, percentile } from './transcripts.mjs';
import { readLinesCounted, unreadNote } from './read-lines.mjs';

export const DEFAULTS = Object.freeze({
  charsPerToken: 2.4,
  readWeight: 0.1,
  writeWeight: 1.25,
  denyCap: 3, // deny_first denies per (session, agent); beyond it the design injects instead
  fallbackContextTokens: 60000,
  fallbackTurns: 20,
});

export const CHANNELS = ['session-start', 'prompt', 'spawn', 'delta'];
export const RULE_MARK = '[agent-companion';
export const BASELINE_FILE = 'knowledge-baseline.json';

export function parseWindow(s, now = Date.now()) {
  const m = /^(\d+(?:\.\d+)?)\s*([hdw])$/i.exec(String(s ?? '14d').trim());
  if (!m) throw new Error(`bad window "${s}" (use 48h, 14d or 2w)`);
  const unit = { h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }[m[2].toLowerCase()];
  const ms = Number(m[1]) * unit;
  return { sinceMs: now - ms, days: ms / 86_400_000 };
}

export const tokensOf = (chars, cfg = DEFAULTS) => chars / (cfg.charsPerToken || DEFAULTS.charsPerToken);

// One injection's cost in base-input token equivalents.
export function injectionUnits(tokens, remainingTurns, cfg = DEFAULTS) {
  return tokens * (cfg.writeWeight + Math.max(0, remainingTurns) * cfg.readWeight);
}

// One deny's cost: a whole extra turn re-reading the context.
export function denyUnits(contextTokens, cfg = DEFAULTS) {
  return contextTokens * cfg.readWeight;
}

// Which channel does a hook attachment belong to? null = not rule delivery.
export function channelOf(hookName, text) {
  const t = String(text || '');
  if (!t.includes(RULE_MARK)) return null;
  const h = String(hookName || '');
  if (h.startsWith('SessionStart')) return t.includes('standing rules') ? 'session-start' : null;
  if (h.startsWith('UserPromptSubmit')) return t.includes('standing rules') ? 'prompt' : 'delta';
  return null;
}

// The spawn suffix: everything from the first line-leading agent-companion
// marker to the end of the brief.
export function spawnSuffixChars(briefText) {
  const s = String(briefText || '');
  const m = /(^|\n)\[agent-companion:/.exec(s);
  if (!m) return 0;
  return s.length - (m.index + m[1].length);
}

const textOfContent = (c) => (typeof c === 'string' ? c
  : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text ?? '')).join('') : '');

const reTs = /"timestamp":"([^"]+)"/;
const reMsg = /"id":"(msg_[A-Za-z0-9_]+)"/;
const reUsage = /"usage":\{/;
const num = (s, key) => { const m = new RegExp(`"${key}":(\\d+)`).exec(s); return m ? Number(m[1]) : 0; };

// Stream one transcript. Only attachment and assistant lines are looked at,
// by cheap string tests; a line is parsed only when it is a rule attachment
// or the first record of a subagent file.
// suppressTexts: the text of standing rules an active knowledge record replaces. An injection that contains one
// carries its length in `suppressed` (chars), so the projection can take it back out.
// unread: an array that collects { file, why } for a transcript that could not be read to its end (the turns read before the error stand).
export async function scanFile(entry, { sinceMs = -Infinity, suppressTexts = [], unread, chunkBytes } = {}) {
  const dropped = (text) => suppressTexts.reduce((a, t) => a + (t && text.includes(t) ? t.length : 0), 0);
  const out = {
    kind: entry.kind, sessionId: entry.sessionId, agentId: entry.agentId || null, project: entry.project || null,
    turns: [], injections: [],
  };
  const seen = new Set();
  let first = true;
  {
    for (let line of readLinesCounted(entry.path, { unread, chunkBytes })) {
      if (first) {
        first = false;
        if (line.charCodeAt(0) === 0xfeff) line = line.slice(1);
        if (entry.kind === 'subagent') {
          try {
            const r = JSON.parse(line);
            const brief = textOfContent(r?.message?.content);
            const chars = spawnSuffixChars(brief);
            const ts = Date.parse(r?.timestamp);
            if (chars > 0 && !(ts < sinceMs)) out.injections.push({ channel: 'spawn', chars, suppressed: dropped(brief.slice(brief.length - chars)), ts: ts || null, turn: 0 });
          } catch { /* unparseable first line: no suffix measured */ }
          continue;
        }
      }
      if (line.includes('"type":"assistant"')) {
        const usageAt = line.search(reUsage);
        if (usageAt < 0) continue;
        const u = line.slice(usageAt, usageAt + 700);
        const ctx = num(u, 'input_tokens') + num(u, 'cache_creation_input_tokens') + num(u, 'cache_read_input_tokens');
        if (!ctx) continue; // synthetic or empty
        const id = reMsg.exec(line)?.[1];
        const ts = Date.parse(reTs.exec(line)?.[1]);
        if (id) { if (seen.has(id)) continue; seen.add(id); }
        if (ts < sinceMs) continue; // a turn before the window is not part of the baseline (the injections are filtered the same way)
        out.turns.push({ ts: Number.isFinite(ts) ? ts : null, ctx });
      } else if (line.includes('"hook_additional_context"')) {
        let r;
        try { r = JSON.parse(line); } catch { continue; }
        const a = r?.attachment;
        if (!a || a.type !== 'hook_additional_context') continue;
        const text = textOfContent(a.content);
        const channel = channelOf(a.hookName, text);
        if (!channel) continue;
        const ts = Date.parse(r.timestamp);
        if (ts < sinceMs) continue;
        out.injections.push({ channel, chars: text.length, suppressed: dropped(text), ts: Number.isFinite(ts) ? ts : null, turn: out.turns.length });
      }
    }
  }
  return out;
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return percentile(s, 50); };

// Cost of one scanned session. denies: [{at (ms)}] already filtered to this session and agent.
export function sessionCost(scan, denies = [], cfg = DEFAULTS) {
  const N = scan.turns.length;
  const byChannel = {};
  let units = 0;
  let chars = 0;
  for (const inj of scan.injections) {
    const tokens = tokensOf(inj.chars, cfg);
    const u = injectionUnits(tokens, N - inj.turn, cfg);
    const c = (byChannel[inj.channel] ||= { n: 0, chars: 0, tokens: 0, units: 0 });
    c.n += 1; c.chars += inj.chars; c.tokens += tokens; c.units += u;
    units += u; chars += inj.chars;
  }
  const ctxs = scan.turns.map((t) => t.ctx);
  let denyTotal = 0;
  let denyMatched = 0;
  for (const d of denies) {
    const ctx = contextAt(scan.turns, d.at);
    if (ctx != null) denyMatched += 1;
    denyTotal += denyUnits(ctx ?? medianOr(ctxs, cfg.fallbackContextTokens), cfg);
  }
  return {
    kind: scan.kind, sessionId: scan.sessionId, agentId: scan.agentId, project: scan.project,
    turns: N, ctx_median: ctxs.length ? median(ctxs) : 0, ctx_max: ctxs.length ? Math.max(...ctxs) : 0,
    chars, by_channel: byChannel, rule_units: units,
    denies: denies.length, denies_matched: denyMatched, deny_units: denyTotal, total_units: units + denyTotal,
  };
}

const medianOr = (xs, fb) => (xs.length ? median(xs) : fb);

// Context of the latest turn at or before `at`; null when no turn has a timestamp that early.
export function contextAt(turns, at) {
  let best = null;
  for (const t of turns) { if (t.ts != null && t.ts <= at) best = t.ctx; else if (t.ts != null && t.ts > at) break; }
  return best;
}

export function summarize(rows, key = 'total_units') {
  const xs = rows.map((r) => r[key]).sort((a, b) => a - b);
  return {
    sessions: xs.length,
    median: xs.length ? Math.round(percentile(xs, 50)) : null,
    p90: xs.length ? Math.round(percentile(xs, 90)) : null,
    total: Math.round(xs.reduce((a, b) => a + b, 0)),
  };
}

// A missing file is no rows; a file that cannot be read to its end is added to `unread` and the rows read before the error stand.
export function readJsonl(path, unread) {
  const out = [];
  for (const l of readLinesCounted(path, { unread })) {
    if (!l) continue;
    try { const r = JSON.parse(l); if (r) out.push(r); } catch { /* not a record */ }
  }
  return out;
}

// What the figures leave out: a line for the output, '' when every file was read.
const withUnread = (r, unread) => (unread.length ? { ...r, files_unread: unread.map((u) => ({ file: u.file, why: u.why })), unread_note: unreadNote(unread) } : r);

const sessKey = (sessionId, agentId) => `${sessionId}/${agentId || ''}`;

function groupDenies(sinceMs, unread) {
  const g = new Map();
  for (const r of readJsonl(join(telemetryDir(), 'denials.jsonl'), unread)) {
    if (r.outcome !== 'deny') continue;
    const at = Date.parse(r.at);
    if (!(at >= sinceMs)) continue;
    const k = sessKey(r.session_id, r.agent_id);
    if (!g.has(k)) g.set(k, []);
    g.get(k).push({ at });
  }
  return g;
}

async function scanAll({ since, root, maxFiles = Infinity, suppressTexts = [], unread }, cfg) {
  const { sinceMs, days } = parseWindow(since);
  const files = discoverTranscripts(transcriptsRoot(root), { sinceMs, maxFiles, main: true, subagents: true, workflows: false });
  const entries = Array.isArray(files) ? files : files.files || [];
  const scans = [];
  for (const e of entries) {
    const s = await scanFile(e, { sinceMs, suppressTexts, unread });
    if (s.turns.length || s.injections.length) scans.push(s);
  }
  return { scans, sinceMs, days, filesRead: entries.length };
}

function aggregate(rows, days) {
  const leads = rows.filter((r) => r.kind === 'main');
  const workers = rows.filter((r) => r.kind === 'subagent');
  const total = rows.reduce((a, r) => a + r.total_units, 0);
  const denyTurns = rows.reduce((a, r) => a + r.denies, 0);
  const channels = {};
  for (const r of rows) for (const [ch, c] of Object.entries(r.by_channel)) {
    const t = (channels[ch] ||= { n: 0, chars: 0, units: 0 });
    t.n += c.n; t.chars += c.chars; t.units += Math.round(c.units);
  }
  return {
    lead: { ...summarize(leads), turns_median: leads.length ? median(leads.map((r) => r.turns)) : null,
      ctx_median: leads.length ? Math.round(median(leads.map((r) => r.ctx_median))) : null,
      deny_turns_per_session: leads.length ? leads.reduce((a, r) => a + r.denies, 0) / leads.length : null },
    worker: { ...summarize(workers), turns_median: workers.length ? median(workers.map((r) => r.turns)) : null,
      ctx_median: workers.length ? Math.round(median(workers.map((r) => r.ctx_median))) : null,
      deny_turns_per_session: workers.length ? workers.reduce((a, r) => a + r.denies, 0) / workers.length : null },
    channels,
    deny_turns: denyTurns,
    deny_units: Math.round(rows.reduce((a, r) => a + r.deny_units, 0)),
    window_total_units: Math.round(total),
    weekly_total_units: Math.round(total * 7 / Math.max(days, 1e-9)),
  };
}

export const ASSUMPTIONS = [
  'Units are base-input token equivalents: input 1, cache read 0.1, cache write 1.25 (five-minute cache); prose tokens = chars / 2.4. Weights are options.',
  'Rule text is measured from transcript hook attachments whose text carries the plugin marker and from the first user message of a subagent transcript (spawn suffix: from the first line-leading plugin marker to the end of the brief).',
  'The prompt channel includes event turns: one UserPromptSubmit block either way, so the split is not measurable.',
  'An injection is carried to the end of the transcript; compaction can drop it earlier, so carry is an upper bound (a SessionStart:compact re-injection is counted as its own injection).',
  'The cache is assumed warm: a deny turn re-reads its context at the read weight, with no cache rewrite after an idle gap, and the retried call output is not counted.',
  'Every outcome:deny row in denials.jsonl counts as one extra turn, whatever the guard; a deny with no matching transcript turn uses the median context of its session, else a fallback.',
  'Only sessions with a transcript file modified in the window are read; injections and denies are counted by their own timestamp.',
  'The projection and its baseline cover the same sessions: projected = legacy delivery - the text of rules an active record replaces + knowledge fires from the shadow log + the static text the release adds. Legacy guard denies stay in both; a knowledge deny is added on top (an upper bound where a record replaces a guard).',
];

export async function baseline({ since = '14d', root, cfg = DEFAULTS, write = true, maxFiles } = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const unread = [];
  const { scans, sinceMs, days, filesRead } = await scanAll({ since, root, maxFiles, unread }, c);
  const denies = groupDenies(sinceMs, unread);
  const rows = scans.map((s) => sessionCost(s, denies.get(sessKey(s.sessionId, s.agentId)) || [], c));
  const known = new Set(scans.map((s) => sessKey(s.sessionId, s.agentId)));
  const orphanDenies = [...denies.entries()].filter(([k]) => !known.has(k)).reduce((a, [, v]) => a + v.length, 0);
  const result = withUnread({
    kind: 'knowledge-baseline',
    measured_at: new Date().toISOString(),
    window: { since, days: Math.round(days * 100) / 100 },
    config: c,
    files_read: filesRead,
    ...aggregate(rows, days),
    denies_without_transcript: orphanDenies,
    top_sessions: [...rows].sort((a, b) => b.total_units - a.total_units).slice(0, 10)
      .map((r) => ({ kind: r.kind, turns: r.turns, ctx_median: Math.round(r.ctx_median), chars: r.chars, denies: r.denies, total_units: Math.round(r.total_units) })),
    assumptions: ASSUMPTIONS,
  }, unread);
  if (write) writeAtomic(join(stateDir(), BASELINE_FILE), result);
  return result;
}

function writeAtomic(path, obj) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  renameSync(tmp, path);
}

// The last projection, small, for the weekly digest (spec H.5): the digest runs at session start and must not scan transcripts.
export const LATEST_FILE = 'knowledge-cost-latest.json';
export function saveLatest(r) {
  if (!r || r.available === false) return;
  writeAtomic(join(stateDir(), LATEST_FILE), {
    measured_at: r.measured_at, window: r.window, sessions_compared: r.sessions_compared, vs_baseline: r.vs_baseline || null,
    lead: { median: r.lead?.median ?? null, deny_turns_per_session: r.lead?.deny_turns_per_session ?? null },
    worker: { median: r.worker?.median ?? null, deny_turns_per_session: r.worker?.deny_turns_per_session ?? null },
    deny_turns: r.deny_turns, weekly_total_units: r.weekly_total_units, top_records: r.top_records || [], inject_instead: r.inject_instead || [],
  });
}
export function readLatest() {
  try { return JSON.parse(readFileSync(join(stateDir(), LATEST_FILE), 'utf8')); } catch { return null; }
}

export function readBaseline() {
  try { return JSON.parse(readFileSync(join(stateDir(), BASELINE_FILE), 'utf8')); } catch { return null; }
}

// ---- projection (section H, like for like) -------------------------------------------------------------------

const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RELEASE_SKILLS = ['remember', 'refine', 'orchestration-doctrine'];

// The text of every legacy standing rule an ACTIVE knowledge record replaces (what active mode stops delivering).
// Empty when the store or the rules cannot be read.
export async function suppressedLegacyTexts() {
  try {
    const store = await import('../../hooks/lib/knowledge-store.mjs');
    const rules = await import('../../hooks/lib/rules.mjs');
    const ids = store.supersededLegacyIds(store.loadKnowledge({ force: true }).records);
    return rules.defaultRules().concat(rules.readRules().rules).filter((r, i, a) => ids.has(r.id) && a.findIndex((x) => x.id === r.id && x.then === r.then) === i)
      .map((r) => String(r.then || '').trim()).filter(Boolean);
  } catch { return []; }
}

// Static text the release adds, in chars: the skill-listing descriptions carried every lead turn, the weekly digest
// line (at most LINE_MAX) once at session start, and what the worker contract gains.
export function releaseStatic({ pluginDir = PLUGIN_DIR, contractChars = 0, digestChars = 300 } = {}) {
  let skills = 0;
  for (const name of RELEASE_SKILLS) {
    try {
      const m = /^description:\s*(.+)$/m.exec(readFileSync(join(pluginDir, 'skills', name, 'SKILL.md'), 'utf8'));
      if (m) skills += name.length + m[1].trim().length;
    } catch { /* a missing skill adds nothing */ }
  }
  return { lead_chars: skills + digestChars, worker_chars: contractChars };
}

// Per-record cost (spec H.3 and H.5). deny_units = the extra model turns the record's denies cost (one deny shared by several
// records is split between them); carry_units = what injecting its text once per session would cost instead. A deny_first record
// whose denies cost more than carrying it is listed in inject_instead (`cost` writes those ids to the deny-overrides file, which
// the hook honours). Guards are never listed: they deny every match. top_records = the dearest records by deny + carry.
const TOP_RECORDS = 5;
function recordCosts(perRecord) {
  const rows = [...perRecord.values()].map((r) => ({ ...r, deny_units: Math.round(r.deny_units), carry_units: Math.round(r.carry_units), total_units: Math.round(r.deny_units + r.carry_units) }));
  const top_records = [...rows].sort((a, b) => b.total_units - a.total_units).slice(0, TOP_RECORDS)
    .map((r) => ({ id: r.id, fires: r.fires, denies: r.denies, deny_units: r.deny_units, carry_units: r.carry_units, total_units: r.total_units }));
  const inject_instead = rows.filter((r) => r.deny_first && !r.guard && r.denies > 0 && r.deny_units > r.carry_units)
    .map((r) => ({ id: r.id, denies: r.denies, deny_units: r.deny_units, carry_units: r.carry_units })).sort((a, b) => a.id.localeCompare(b.id));
  return { top_records, inject_instead };
}

// Projection of the new design from knowledge-fires.jsonl rows (written by shadow mode), compared with the legacy
// delivery over the SAME sessions. Per scanned session:
//   baseline  = what the legacy path delivers (injections + guard denies), as measured in the transcript
//   projected = baseline - the legacy rules an active record replaces (their text, from `suppressed`)
//               + the knowledge fires of that session (inject cost, and capped deny turns)
//               + the static text the release adds (lead sessions: skills + digest; workers: contract lines)
// A session with no fire rows still counts, at its legacy cost less what is suppressed. Median and p90 of both
// sides are taken over that one session set; fire rows of sessions with no transcript are reported and left out.
// Row fields read, with the names the spec lists: ts|at, session|session_id, agent|agent_id, chars, would_deny.
export async function project({ since = '14d', root, cfg = DEFAULTS, file, scans: given, suppressTexts, staticAdds, unread = [] } = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const { sinceMs, days } = parseWindow(since);
  const path = file || join(telemetryDir(), 'knowledge-fires.jsonl');
  if (!existsSync(path)) {
    return { kind: 'knowledge-projection', available: false, reason: 'knowledge-fires.jsonl is absent (shadow mode has not written it yet)', window: { since }, assumptions: ASSUMPTIONS };
  }
  const fires = readJsonl(path, unread).map((r) => ({ ...r, _at: Date.parse(r.ts ?? r.at) })).filter((r) => r._at >= sinceMs);
  const sup = suppressTexts ?? (await suppressedLegacyTexts());
  const add = staticAdds ?? releaseStatic();
  const scans = given || (await scanAll({ since, root, suppressTexts: sup, unread }, c)).scans;
  const denies = groupDenies(sinceMs, unread);
  const byKey = new Map();
  for (const f of fires) {
    const k = sessKey(f.session ?? f.session_id, f.agent ?? f.agent_id);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(f);
  }
  const known = new Set(scans.map((s) => sessKey(s.sessionId, s.agentId)));
  const legacyRows = [];
  const perRecord = new Map();
  const out = [];
  let noChars = 0;
  let capped = 0;
  for (const scan of scans) {
    const k = sessKey(scan.sessionId, scan.agentId);
    const base = sessionCost(scan, denies.get(k) || [], c);
    const turns = scan.turns;
    const N = turns.length;
    let suppUnits = 0; let suppChars = 0;
    for (const inj of scan.injections) {
      const sc = inj.suppressed || 0;
      suppChars += sc;
      suppUnits += injectionUnits(tokensOf(sc, c), N - inj.turn, c);
    }
    const staticChars = (scan.kind === 'main' ? add.lead_chars : add.worker_chars) || 0;
    const staticUnits = injectionUnits(tokensOf(staticChars, c), N, c);
    let fireUnits = 0; let fireDenyUnits = 0; let fireChars = 0; let denyN = 0;
    const ctxFallback = turns.length ? median(turns.map((t) => t.ctx)) : c.fallbackContextTokens;
    const rec = (id) => (perRecord.get(id) || perRecord.set(id, { id, fires: 0, denies: 0, deny_units: 0, carry_units: 0, guard: false, deny_first: false }).get(id));
    const carried = new Set();
    const denyEvents = new Map(); // the rows of one deny share a timestamp (one decision, one extra model turn)
    for (const f of (byKey.get(k) || []).sort((a, b) => a._at - b._at)) {
      const ch = Number(f.chars);
      if (!Number.isFinite(ch)) noChars += 1;
      const n = Number.isFinite(ch) ? ch : 0;
      const turnIdx = turns.filter((t) => t.ts != null && t.ts <= f._at).length;
      const u = injectionUnits(tokensOf(n, c), N - turnIdx, c);
      fireUnits += u;
      fireChars += n;
      const r = rec(String(f.id));
      r.fires += 1;
      if (!carried.has(r.id)) { carried.add(r.id); r.carry_units += u; } // what injecting it once instead of denying would cost
      if (f.would_deny) {
        const key = String(f.ts ?? f.at);
        if (!denyEvents.has(key)) denyEvents.set(key, { at: f._at, rows: [] });
        denyEvents.get(key).rows.push(f);
      }
    }
    for (const ev of denyEvents.values()) {
      const guard = ev.rows.some((f) => f.enforce === 'guard');
      if (!guard && denyN >= c.denyCap) { capped += 1; continue; } // a guard is uncapped; deny_first stops at the cap
      denyN += 1;
      const d = denyUnits(contextAt(turns, ev.at) ?? ctxFallback, c);
      fireDenyUnits += d;
      for (const f of ev.rows) { const r = rec(String(f.id)); r.denies += 1; r.deny_units += d / ev.rows.length; if (f.enforce === 'guard') r.guard = true; else r.deny_first = true; }
    }
    legacyRows.push(base);
    out.push({
      ...base,
      chars: base.chars - suppChars + staticChars + fireChars,
      by_channel: { ...(fireChars ? { knowledge: { n: (byKey.get(k) || []).length, chars: fireChars, units: fireUnits } } : {}) },
      rule_units: base.rule_units - suppUnits + staticUnits + fireUnits,
      denies: base.denies + denyN, deny_units: base.deny_units + fireDenyUnits,
      total_units: base.total_units - suppUnits + staticUnits + fireUnits + fireDenyUnits,
    });
  }
  const result = withUnread({
    kind: 'knowledge-projection', available: true, measured_at: new Date().toISOString(),
    window: { since, days: Math.round(days * 100) / 100 }, config: c,
    fire_rows: fires.length, rows_without_chars: noChars, denies_over_cap_injected_instead: capped,
    sessions_without_transcript: [...byKey.keys()].filter((k) => !known.has(k)).length,
    sessions_compared: out.length,
    suppressed_legacy_rules: sup.length, static_added_chars: add,
    ...aggregate(out, days), ...recordCosts(perRecord), assumptions: ASSUMPTIONS,
  }, unread);
  if (out.length) {
    const base = aggregate(legacyRows, days);
    result.vs_baseline = {
      basis: 'legacy delivery over the same sessions',
      lead_median: { baseline: base.lead.median, projected: result.lead.median },
      worker_median: { baseline: base.worker.median, projected: result.worker.median },
      lead_p90: { baseline: base.lead.p90, projected: result.lead.p90 },
      worker_p90: { baseline: base.worker.p90, projected: result.worker.p90 },
      at_or_below: ['lead', 'worker'].every((r) => ['median', 'p90'].every((m) => result[r][m] == null || base[r][m] == null || result[r][m] <= base[r][m])),
    };
  }
  return result;
}

