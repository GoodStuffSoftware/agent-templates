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

import { createReadStream, existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { telemetryDir, stateDir } from '../../hooks/lib/context.mjs';
import { transcriptsRoot, discoverTranscripts, percentile } from './transcripts.mjs';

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
export async function scanFile(entry, { sinceMs = -Infinity } = {}) {
  const out = {
    kind: entry.kind, sessionId: entry.sessionId, agentId: entry.agentId || null, project: entry.project || null,
    turns: [], injections: [],
  };
  const seen = new Set();
  let first = true;
  const rl = createInterface({ input: createReadStream(entry.path, { encoding: 'utf8' }), crlfDelay: Infinity });
  try {
    for await (let line of rl) {
      if (first) {
        first = false;
        if (line.charCodeAt(0) === 0xfeff) line = line.slice(1);
        if (entry.kind === 'subagent') {
          try {
            const r = JSON.parse(line);
            const chars = spawnSuffixChars(textOfContent(r?.message?.content));
            const ts = Date.parse(r?.timestamp);
            if (chars > 0 && !(ts < sinceMs)) out.injections.push({ channel: 'spawn', chars, ts: ts || null, turn: 0 });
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
        out.injections.push({ channel, chars: text.length, ts: Number.isFinite(ts) ? ts : null, turn: out.turns.length });
      }
    }
  } catch { /* unreadable mid-stream: what was read stands */ }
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

export function readJsonl(path) {
  try {
    return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

const sessKey = (sessionId, agentId) => `${sessionId}/${agentId || ''}`;

function groupDenies(sinceMs) {
  const g = new Map();
  for (const r of readJsonl(join(telemetryDir(), 'denials.jsonl'))) {
    if (r.outcome !== 'deny') continue;
    const at = Date.parse(r.at);
    if (!(at >= sinceMs)) continue;
    const k = sessKey(r.session_id, r.agent_id);
    if (!g.has(k)) g.set(k, []);
    g.get(k).push({ at });
  }
  return g;
}

async function scanAll({ since, root, maxFiles = Infinity }, cfg) {
  const { sinceMs, days } = parseWindow(since);
  const files = discoverTranscripts(transcriptsRoot(root), { sinceMs, maxFiles, main: true, subagents: true, workflows: false });
  const entries = Array.isArray(files) ? files : files.files || [];
  const scans = [];
  for (const e of entries) {
    const s = await scanFile(e, { sinceMs });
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
];

export async function baseline({ since = '14d', root, cfg = DEFAULTS, write = true, maxFiles } = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const { scans, sinceMs, days, filesRead } = await scanAll({ since, root, maxFiles }, c);
  const denies = groupDenies(sinceMs);
  const rows = scans.map((s) => sessionCost(s, denies.get(sessKey(s.sessionId, s.agentId)) || [], c));
  const known = new Set(scans.map((s) => sessKey(s.sessionId, s.agentId)));
  const orphanDenies = [...denies.entries()].filter(([k]) => !known.has(k)).reduce((a, [, v]) => a + v.length, 0);
  const result = {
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
  };
  if (write) writeAtomic(join(stateDir(), BASELINE_FILE), result);
  return result;
}

function writeAtomic(path, obj) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  renameSync(tmp, path);
}

export function readBaseline() {
  try { return JSON.parse(readFileSync(join(stateDir(), BASELINE_FILE), 'utf8')); } catch { return null; }
}

// Projection of the new design from knowledge-fires.jsonl rows (written by
// shadow mode). Row fields read, with the names the spec lists:
//   ts|at, session|session_id, agent|agent_id, chars, would_deny, trigger.
// A row without chars is counted as zero chars and reported in `rows_without_chars`.
export async function project({ since = '14d', root, cfg = DEFAULTS, file, scans: given } = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const { sinceMs, days } = parseWindow(since);
  const path = file || join(telemetryDir(), 'knowledge-fires.jsonl');
  if (!existsSync(path)) {
    return { kind: 'knowledge-projection', available: false, reason: 'knowledge-fires.jsonl is absent (shadow mode has not written it yet)', window: { since }, assumptions: ASSUMPTIONS };
  }
  const fires = readJsonl(path).map((r) => ({ ...r, _at: Date.parse(r.ts ?? r.at) })).filter((r) => r._at >= sinceMs);
  const scans = given || (await scanAll({ since, root }, c)).scans;
  const scanBy = new Map(scans.map((s) => [sessKey(s.sessionId, s.agentId), s]));
  const groups = new Map();
  for (const f of fires) {
    const sid = f.session ?? f.session_id; const aid = f.agent ?? f.agent_id;
    const k = sessKey(sid, aid);
    if (!groups.has(k)) groups.set(k, { sid, aid, rows: [] });
    groups.get(k).rows.push(f);
  }
  const out = [];
  let noChars = 0;
  let capped = 0;
  for (const [k, g] of groups) {
    const scan = scanBy.get(k);
    const turns = scan?.turns || [];
    const N = turns.length || c.fallbackTurns;
    let denyN = 0;
    let units = 0; let denyU = 0; let chars = 0;
    for (const f of g.rows.sort((a, b) => a._at - b._at)) {
      const ch = Number(f.chars);
      if (!Number.isFinite(ch)) noChars += 1;
      const n = Number.isFinite(ch) ? ch : 0;
      const turnIdx = turns.length ? turns.filter((t) => t.ts != null && t.ts <= f._at).length : 0;
      units += injectionUnits(tokensOf(n, c), N - turnIdx, c);
      chars += n;
      if (f.would_deny) {
        if (denyN < c.denyCap) {
          denyN += 1;
          denyU += denyUnits(contextAt(turns, f._at) ?? (turns.length ? median(turns.map((t) => t.ctx)) : c.fallbackContextTokens), c);
        } else capped += 1;
      }
    }
    out.push({
      kind: scan ? scan.kind : (g.aid ? 'subagent' : 'main'), sessionId: g.sid, agentId: g.aid || null, turns: scan ? turns.length : 0,
      ctx_median: turns.length ? median(turns.map((t) => t.ctx)) : 0, chars, by_channel: {}, rule_units: units,
      denies: denyN, deny_units: denyU, total_units: units + denyU, matched_transcript: !!scan,
    });
  }
  const result = {
    kind: 'knowledge-projection', available: true, measured_at: new Date().toISOString(),
    window: { since, days: Math.round(days * 100) / 100 }, config: c,
    fire_rows: fires.length, rows_without_chars: noChars, denies_over_cap_injected_instead: capped,
    sessions_without_transcript: out.filter((r) => !r.matched_transcript).length,
    ...aggregate(out, days), assumptions: ASSUMPTIONS,
  };
  const base = readBaseline();
  if (base) {
    result.vs_baseline = {
      baseline_measured_at: base.measured_at,
      lead_median: { baseline: base.lead?.median ?? null, projected: result.lead.median },
      worker_median: { baseline: base.worker?.median ?? null, projected: result.worker.median },
      lead_p90: { baseline: base.lead?.p90 ?? null, projected: result.lead.p90 },
      worker_p90: { baseline: base.worker?.p90 ?? null, projected: result.worker.p90 },
      at_or_below: ['lead', 'worker'].every((r) => result[r].median == null || base[r]?.median == null || result[r].median <= base[r].median),
    };
  }
  return result;
}
