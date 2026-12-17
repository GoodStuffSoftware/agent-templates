#!/usr/bin/env node
// long-runs.mjs - lists the subagent runs that crossed the step threshold (150, then every +100) in the last 24 h.
//
//   node long-runs.mjs [--since 24h|90m|2d|<ISO time>] [--now <ISO time>]
//
// Reads <state>/long-runs.jsonl (one JSON line per threshold crossing, written by the long-run hook:
// {ts, sessionId, agentId, agentType, steps, startedAt, durationMin, description, transcriptPath}), keeps the highest
// crossing per agent, and enriches each run from its transcript when that is readable: model, total tokens,
// compactions, final steps and whether it finished. A worker that passed the first mark and then ended also left one
// {kind:"summary"} row (name, type, rung, steps, minutes, toolCounts, failedCommands, briefChars; hooks/lib/long-run.mjs): the listing
// adds it to that run, so the question "why was it long" has data. Prints JSON { line, runs: [...] }. A missing file means none.
// A long run is a signal to evaluate, not a failure (subagents auto-compact). No network.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isMain } from './lib/is-main.mjs';
import { readLinesCounted, unreadNote } from './lib/read-lines.mjs';
import { stateRootPath } from '../hooks/lib/context.mjs';

export const LONG_RUNS_FILE = 'long-runs.jsonl';
const UNITS = { m: 60e3, h: 3600e3, d: 24 * 3600e3 };

export function parseSince(s, now) {
  const m = /^(\d+(?:\.\d+)?)\s*([mhd])$/i.exec(String(s ?? '24h').trim());
  if (m) return now - Number(m[1]) * UNITS[m[2].toLowerCase()];
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

// The three readers below read line by line, whatever the size. A missing file is none; a file that cannot be read to its end adds
// { file, why } to `unread` (when given) and the lines read before the error stand.

// Highest crossing per agent (agentId, else sessionId) at or after `since`.
export function readCrossings(path, since, unread = null) {
  const best = new Map();
  for (const ln of readLinesCounted(path, { unread })) {
    if (!ln.trim()) continue;
    let r;
    try { r = JSON.parse(ln); } catch { continue; }
    const t = Date.parse(r?.ts);
    if (!r || typeof r !== 'object' || r.kind === 'summary' || !Number.isFinite(t) || t < since || !Number.isFinite(r.steps)) continue;
    const key = r.agentId || `session:${r.sessionId}`;
    const cur = best.get(key);
    if (!cur || r.steps > cur.steps || (r.steps === cur.steps && t > Date.parse(cur.ts))) best.set(key, r);
  }
  return [...best.values()].sort((a, b) => b.steps - a.steps);
}

// The summary row per agent (the latest), from the same log. Empty map when there is none.
export function readSummaries(path, unread = null) {
  const out = new Map();
  for (const ln of readLinesCounted(path, { unread })) {
    if (!ln.includes('"summary"')) continue;
    let r;
    try { r = JSON.parse(ln); } catch { continue; }
    if (r && r.kind === 'summary' && r.agentId) out.set(r.agentId, r);
  }
  return out;
}

const toolsText = (tc) => Object.entries(tc || {}).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} ${v}`).join(', ');

// Facts from a transcript jsonl: model, tokens, compactions, steps, finished. null when unreadable.
export function enrich(path, unread = null) {
  if (!path || !existsSync(path)) return null;
  const mine = [];
  const info = {};
  const byId = new Map();
  const models = new Map();
  let compactions = 0;
  let last = null;
  for (const ln of readLinesCounted(path, { unread: mine, info })) {
    if (!ln.trim()) continue;
    let o;
    try { o = JSON.parse(ln); } catch { continue; }
    if (o?.type === 'system' && o.subtype === 'compact_boundary') { compactions++; continue; }
    if (o?.type === 'assistant' && o.message) {
      const m = o.message;
      const id = m.id || o.requestId || o.uuid;
      const u = m.usage || {};
      const tot = (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      byId.set(id, Math.max(byId.get(id) || 0, tot)); // streamed copies share an id: the max, never a sum
      if (m.model && m.model !== '<synthetic>') models.set(m.model, (models.get(m.model) || 0) + 1);
      last = m;
    } else if (o?.type === 'user') last = null;
  }
  if (mine.length && Array.isArray(unread)) unread.push(...mine);
  if (mine.length && !info.bytes) return null; // nothing could be read: unknown, as before
  const model = [...models.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const finished = !!last && last.stop_reason === 'end_turn';
  return { model, tokens: [...byId.values()].reduce((a, b) => a + b, 0), compactions, finalSteps: byId.size, finished };
}

const short = (s, n) => (s && s.length > n ? `${s.slice(0, n - 3)}...` : s || '');

const isReviewRow = (r) => r.type === 'api-review';

// Why an api-review row was logged: past the slow-review time limit, past the soft spend note, or both. From what the row records:
// reason, durationMin and slowMin (the time limit in force), costUsd and softUsd (the spend and the note in force). An old row
// lacks some of these: the spend note's text in the description says it passed the spend note, and a duration of 8 minutes
// (the default limit) says slow. A row where neither can be told keeps the old label, slow.
const SPEND_NOTE = /passed the \$[\d.]+ soft spend limit/;
const DEFAULT_SLOW_MIN = 8;
export function reviewKinds(r) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const dur = num(r.minutes ?? r.durationMin);
  const slowMin = num(r.slowMin) ?? DEFAULT_SLOW_MIN;
  const cost = num(r.costUsd);
  const soft = num(r.softUsd);
  const spend = r.reason === 'spend' || (cost != null && soft != null && cost >= soft) || SPEND_NOTE.test(String(r.description || ''));
  const slow = r.reason === 'slow' || (dur != null && dur >= slowMin);
  if (!slow && !spend) return { slow: true, spend: false };
  return { slow, spend };
}
export const reviewLabel = ({ slow, spend }) => (slow && spend ? 'slow review and soft spend' : spend ? 'soft spend' : 'slow review');

export function longRuns({ since = '24h', now = Date.now(), file } = {}) {
  const unread = [];
  const withNote = (r) => { const note = unreadNote([...new Map(unread.map((u) => [u.file, u])).values()]); return note ? { ...r, unread: note } : r; };
  const from = parseSince(since, now);
  const path = file || join(stateRootPath(), 'state', LONG_RUNS_FILE);
  const sums = from == null ? new Map() : readSummaries(path, unread);
  const runs = from == null ? [] : readCrossings(path, from, unread).map((r) => {
    const e = enrich(r.transcriptPath, unread);
    const sm = sums.get(r.agentId) || null;
    return {
      summary: sm ? {
        name: sm.name ?? null, type: sm.type ?? null, rung: sm.rung ?? null, steps: sm.steps ?? null, minutes: sm.minutes ?? null,
        toolCounts: sm.toolCounts ?? {}, failedCommands: sm.failedCommands ?? null, briefChars: sm.briefChars ?? null,
      } : null,
      agentId: r.agentId ?? null, sessionId: r.sessionId ?? null, type: r.agentType ?? null,
      steps: r.steps, minutes: r.durationMin ?? null, description: r.description ?? null, ts: r.ts,
      model: e?.model ?? null, tokens: e?.tokens ?? null, compactions: e?.compactions ?? null,
      finalSteps: e?.finalSteps ?? null, finished: e ? e.finished : null,
      reason: r.reason ?? null, slowMin: r.slowMin ?? null, costUsd: r.costUsd ?? null, softUsd: r.softUsd ?? null,
    };
  });
  if (!runs.length) return withNote({ line: 'Long runs (24h): none', runs });
  const items = runs.map((r) => {
    const f = r.finalSteps != null ? ` (final ${r.finalSteps}${r.finished ? ', finished' : ', not finished'})` : '';
    const mins = r.minutes != null ? `${Math.max(0, Math.round(r.minutes))} min` : '? min';
    const sm = r.summary ? `\n    why: ${r.summary.name || 'unnamed'}, TYPE ${r.summary.type || '?'}, rung ${r.summary.rung ?? '?'}, ${r.summary.steps} steps in ${r.summary.minutes != null ? Math.max(0, Math.round(r.summary.minutes)) : '?'} min; tools: ${toolsText(r.summary.toolCounts) || 'none'}; ${r.summary.failedCommands ?? '?'} failed commands; brief ${r.summary.briefChars ?? '?'} chars` : '';
    // An api-review row is a review (turns) past a soft limit, time or spend, not a step-mark crossing: label it as its own source.
    const count = isReviewRow(r) ? `${r.steps} turns (${reviewLabel(reviewKinds(r))})` : `${r.steps} steps`;
    return `- ${r.type || 'agent'}, ${r.model || 'model ?'}, ${count}${f}, ${mins}, ${r.compactions ?? '?'} compactions: ${short(r.description, 80) || '(no description)'}${sm}`;
  });
  const reviews = runs.filter(isReviewRow).map(reviewKinds);
  const nReviews = reviews.length;
  const marks = runs.length - nReviews;
  const markText = 'past the long-run mark (150 steps, then every further 100; a marker, not a limit)';
  const nSlow = reviews.filter((k) => k.slow).length;
  const nSpend = reviews.filter((k) => k.spend).length;
  const nBoth = reviews.filter((k) => k.slow && k.spend).length;
  const kinds = `${nSlow} slow review, ${nSpend} soft spend${nBoth ? ` (${nBoth} both, counted in each)` : ''}`;
  const slowText = `api-review past a soft limit, time or spend (turns, not steps; not stopped): ${kinds}`;
  const head = !nReviews ? `${runs.length} ${markText}` : !marks ? `${runs.length} ${slowText}` : `${runs.length}: ${marks} ${markText}; ${nReviews} ${slowText}`;
  return withNote({ line: `Long runs (24h): ${head}\n${items.join('\n')}`, runs });
}

export function main(argv, { out = (s) => process.stdout.write(`${s}\n`), ...inject } = {}) {
  let since = '24h';
  let now = Date.now();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--since') since = argv[++i];
    else if (argv[i] === '--now') { now = Date.parse(argv[++i]); if (!Number.isFinite(now)) { out('bad --now'); return 2; } }
    else { out('usage: long-runs.mjs [--since 24h] [--now <ISO>]'); return 2; }
  }
  if (parseSince(since, now) == null) { out('bad --since'); return 2; }
  out(JSON.stringify(longRuns({ since, now, ...inject })));
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));