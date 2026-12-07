// Feature ledger core (0.34.0): what each feature costs, what it saves, whether it earns its place.
// Pure functions (stats, status, deprecation) plus a transcript scan and telemetry readers. Cost method: a text a hook
// puts in a context is paid once at the cache-write price and again at the read price on every later call of the same
// compaction segment; a block costs the turns spent re-sending after it. All figures are Sonnet-priced units and are
// reported as shares of total usage in the window (never bare units). Operator rule 2026-12-07 / ADR 0010.

import { createReadStream, readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { REGISTRY, featureOfHook, featureOfGuard } from './feature-registry.mjs';

export const LEDGER_VERSION = 1;
export const CPT = 2.4; // chars per token for prose
export const W_RATE = 2.5; // cache write, per MTok, Sonnet-priced
export const R_RATE = 0.2; // cache read
export const RESIDENCY = 12; // later calls a kept-out chunk would have been re-read on (half the median worker call count)
export const MIN_EVENTS = 10; // fewer events than this: too little data
const MULT = { opus: 1.5, sonnet: 1, haiku: 0.5, fable: 5 };
const family = (m) => { const s = String(m || '').toLowerCase(); return s.includes('haiku') ? 'haiku' : s.includes('sonnet') ? 'sonnet' : s.includes('fable') ? 'fable' : 'opus'; };

// ---- statistics ------------------------------------------------------------------------------------------------

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[i];
}

export const median = (a) => { const s = a.filter((x) => x != null && Number.isFinite(x)).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

// Session-cluster bootstrap: rows = [{ saving, cost }] one per session cluster. Returns 5th/95th percentile of saving, cost-free
// and of net (saving - cost), plus the point values. Seeded, so the same data gives the same interval.
export function bootstrap(rows, { seed = 1, reps = 400 } = {}) {
  const sum = (k) => rows.reduce((s, r) => s + (r[k] || 0), 0);
  const point = { saving: sum('saving'), cost: sum('cost') };
  point.net = point.saving - point.cost;
  if (rows.length < 2) return { point, saving: null, net: null, n: rows.length };
  const rnd = mulberry32(seed);
  const S = []; const N = [];
  for (let b = 0; b < reps; b++) {
    let s = 0; let c = 0;
    for (let i = 0; i < rows.length; i++) { const r = rows[Math.floor(rnd() * rows.length)]; s += r.saving || 0; c += r.cost || 0; }
    S.push(s); N.push(s - c);
  }
  S.sort((x, y) => x - y); N.sort((x, y) => x - y);
  return { point, saving: { lo: quantile(S, 0.05), hi: quantile(S, 0.95) }, net: { lo: quantile(N, 0.05), hi: quantile(N, 0.95) }, n: rows.length };
}

const poissonCdf = (k, lam) => { let term = Math.exp(-lam); let s = term; for (let i = 1; i <= k; i++) { term *= lam / i; s += term; } return Math.min(1, s); };

// Exact (Garwood) one-sided 95% lower bound for a Poisson count: the rate where P(X >= n) = 0.05. Positive iff n >= 1.
export function poissonLower(n, alpha = 0.05) {
  if (!(n >= 1)) return 0;
  let lo = 0; let hi = n + 10 * Math.sqrt(n) + 10;
  for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2; if (1 - poissonCdf(n - 1, mid) > alpha) hi = mid; else lo = mid; }
  return (lo + hi) / 2;
}

// ---- status and deprecation ------------------------------------------------------------------------------------

// input: { saving: {method}|null, benefit: {lower, count}|null, net: {lo,hi}|null, events }
export function classifyStatus({ saving, benefit, net, events }) {
  const benefitProven = !!(benefit && benefit.lower > 0);
  const hasMetric = (saving && saving.method !== 'none') || benefit;
  if (!hasMetric) return { status: 'no-metric', reason: 'no savings or benefit metric is defined' };
  if (benefitProven) return { status: 'proven', reason: 'observed benefit: 90% lower bound above 0' };
  if (saving && saving.method !== 'none' && net && events >= MIN_EVENTS) {
    if (net.lo > 0) return { status: 'proven', reason: 'net saving: 90% lower bound above 0' };
    if (net.hi < 0) return { status: 'negative', reason: 'net saving: 90% upper bound below 0' };
    return { status: 'unproven', reason: 'net saving interval spans 0' };
  }
  return { status: 'unproven', reason: events < MIN_EVENTS ? 'too little data' : 'no estimate in this window' };
}

// statuses: oldest to newest, one per 28-day period. Token or safety alike; only infrastructure that injects nothing is exempt.
export function deprecationVerdict(statuses, { infrastructure = false } = {}) {
  if (infrastructure) return { candidate: false, reason: 'infrastructure (no prompt text)' };
  const tail = (n) => statuses.slice(-n);
  if (statuses.length >= 2 && tail(2).every((s) => s === 'negative')) return { candidate: true, reason: 'negative in 2 consecutive periods' };
  if (statuses.length >= 3 && tail(3).every((s) => s === 'unproven' || s === 'no-metric')) return { candidate: true, reason: 'unproven or no-metric in 3 consecutive periods' };
  return { candidate: false, reason: statuses.length ? `${statuses.length} period(s) of history` : 'no history' };
}

// ---- readers ---------------------------------------------------------------------------------------------------

export function readJsonl(file, timeKey, since, until) {
  const out = [];
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return out; }
  for (const l of text.split('\n')) {
    if (!l) continue;
    let r; try { r = JSON.parse(l); } catch { continue; }
    const t = Date.parse(r[timeKey] || r.at || r.ts || '');
    if (Number.isFinite(t) && t >= since && t <= until) out.push({ ...r, _t: t });
  }
  return out;
}

export const projectOfDir = (name) => name.replace(/--claude-worktrees-.*$/, '');

function* walk(d) {
  let es; try { es = readdirSync(d, { withFileTypes: true }); } catch { return; }
  for (const e of es) {
    const p = join(d, e.name);
    if (e.isDirectory()) { if (e.name !== 'tool-results') yield* walk(p); } else if (e.name.endsWith('.jsonl')) yield p;
  }
}

function usageOf(line) {
  const i = line.indexOf('"usage":{');
  const o = { u: 0, ts: 0 };
  if (i < 0) return o;
  const seg = line.slice(i, i + 900);
  const g = (k) => { const m = seg.match(new RegExp('"' + k + '":(\\d+)')); return m ? +m[1] : 0; };
  const inp = g('input_tokens'); const out = g('output_tokens'); const cr = g('cache_read_input_tokens'); const w1 = g('ephemeral_1h_input_tokens');
  let w5 = g('ephemeral_5m_input_tokens'); const cct = g('cache_creation_input_tokens');
  if (!w5 && !w1) w5 = cct;
  const m = line.match(/"timestamp":"([^"]+)"/);
  o.ts = m ? Date.parse(m[1]) : 0;
  o.u = (inp * 2 + out * 10 + w5 * 2.5 + w1 * 4 + cr * 0.2) / 1e6;
  return o;
}

// text -> feature id when no hook record names the script (patterns from the measured inventory)
const TEXT_FEATURE = [
  [/\[agent-companion: standing rules\]/, 'standing_rules'], [/\[agent-companion: reporting contract\]/, 'brevity'], [/\[agent-companion: memory/, 'memory_brief'],
  [/self-review protocol/, 'self_review_parity'], [/^\s*Git: /, 'git_brief'], [/\[agent-companion\] capacity:/, 'capacity_probe'], [/Context at \d+K/, 'subagent_handoff_limits'],
  [/added since this session/, 'session_signals'], [/read budget|distinct lines/, 'read_budget'], [/environment variable VALUES/, 'env_dump_guard'],
  [/\[agent-companion\] Scout |calibration scout/, 'scout_surface'], [/subagent context/, 'runaway'],
];
const SUFFIX_MARKS = [
  ['self_review_parity', /\(agent-companion: your definition does not carry the self-review protocol/], ['brevity', /\[agent-companion: reporting contract\]/],
  ['standing_rules', /\[agent-companion: standing rules\]/], ['memory_brief', /\[agent-companion: memory/],
];
const featureOfText = (t) => { for (const [re, f] of TEXT_FEATURE) if (re.test(t)) return f; return null; };
const scriptOf = (cmd) => (String(cmd || '').match(/([\w.-]+\.mjs)/) || [])[1] || null;

export function splitSuffix(suffix) {
  const hits = [];
  for (const [f, re] of SUFFIX_MARKS) { const m = suffix.match(re); if (m) hits.push([m.index, f]); }
  hits.sort((a, b) => a[0] - b[0]);
  return hits.map(([at, f], i) => [f, suffix.slice(at, i + 1 < hits.length ? hits[i + 1][0] : undefined)]);
}

// Cost of `chars` put in a context before call index `from` of `calls` (each { seg, mult }), inside segment `seg`.
export function injectionUnits(calls, from, seg, chars) {
  const T = chars / CPT;
  let first = null; let rm = 0;
  for (let i = from; i < calls.length && calls[i].seg === seg; i++) { if (first == null) first = calls[i].mult; rm += calls[i].mult; }
  return first == null ? 0 : (T * W_RATE * first + T * R_RATE * rm) / 1e6;
}

const firstAfter = (calls, seq) => { let lo = 0; let hi = calls.length; while (lo < hi) { const m = (lo + hi) >> 1; if (calls[m].seq > seq) hi = m; else lo = m + 1; } return lo; };

async function scanFile(f, root, since, until, ctx) {
  const nf = f.split(sep).join('/');
  const rel = nf.slice(root.split(sep).join('/').length + 1).split('/');
  const proj = projectOfDir(rel[0]);
  const sub = nf.includes('/subagents/');
  const sid = sub ? rel[1] : (rel[1] || '').replace('.jsonl', '');
  let meta = {};
  if (sub) { try { meta = JSON.parse(readFileSync(f.replace(/\.jsonl$/, '.meta.json'), 'utf8')); } catch { /* none */ } }
  const calls = []; const seen = new Map(); const injs = []; const hookAll = []; const agentInputs = new Map(); const suffixes = [];
  let seq = 0; let seg = 0;
  const rl = createInterface({ input: createReadStream(f), crlfDelay: Infinity });
  for await (const line of rl) {
    seq++;
    if (!line.startsWith('{"')) continue;
    if (line.includes('"type":"assistant"')) {
      let model; let id;
      const mm = line.match(/"message":\{"model":"([^"]+)","id":"([^"]+)"/);
      if (mm) { model = mm[1]; id = mm[2]; } else { try { const j = JSON.parse(line); model = j.message?.model; id = j.message?.id || j.requestId || j.uuid; } catch { continue; } }
      if (model && model !== '<synthetic>' && id) {
        const us = usageOf(line); const mult = MULT[family(model)];
        if (!seen.has(id)) { const cc = { seq, seg, mult, u: mult * us.u, ts: us.ts }; seen.set(id, cc); calls.push(cc); } else { const cc = seen.get(id); if (us.u * mult >= cc.u) cc.u = mult * us.u; }
      }
      if (line.includes('"name":"Agent"')) {
        try { for (const c of JSON.parse(line).message?.content || []) if (c.type === 'tool_use' && c.name === 'Agent') agentInputs.set(c.id, c.input || {}); } catch { /* skip */ }
      }
      continue;
    }
    if (line.includes('"subtype":"compact_boundary"') && line.includes('"type":"system"')) { seg++; continue; }
    if (line.includes('"attachment":{"type"')) {
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (j.type !== 'attachment') continue;
      const ts = Date.parse(j.timestamp);
      if (!(ts >= since && ts <= until)) continue;
      if (j.uuid) { if (ctx.seenUuid.has(j.uuid)) continue; ctx.seenUuid.add(j.uuid); }
      const a = j.attachment; const rtxt = (j.rendered || []).map((x) => x.content || '').join('');
      if (a.type === 'hook_success') {
        let o = null; try { o = JSON.parse(a.stdout); } catch { /* plain text */ }
        const text = o?.hookSpecificOutput?.additionalContext || (o ? '' : a.stdout || '');
        hookAll.push({ ev: a.hookEvent, cmd: a.command, ctx: text });
        const upd = o?.hookSpecificOutput?.updatedInput;
        if (upd && a.hookName === 'PreToolUse:Agent') {
          const orig = agentInputs.get(a.toolUseID);
          if (orig?.prompt && typeof upd.prompt === 'string' && upd.prompt.startsWith(orig.prompt) && upd.prompt.length > orig.prompt.length) suffixes.push({ tu: a.toolUseID, ts, suffix: upd.prompt.slice(orig.prompt.length) });
        }
        if (rtxt) injs.push({ seq, seg, ts, cmd: a.command, text: rtxt, chars: rtxt.length });
      } else if (a.type === 'hook_additional_context') {
        const entries = Array.isArray(a.content) ? a.content : [String(a.content || '')];
        const wrap = Math.max(0, rtxt.length - entries.reduce((s, x) => s + x.length, 0)) / Math.max(1, entries.length);
        for (const en of entries) injs.push({ seq, seg, ts, ctxMatch: en, text: en, chars: en.length + wrap });
      }
      continue;
    }
    if (line.includes('hook error') && line.includes('"is_error":true')) {
      let j; try { j = JSON.parse(line); } catch { continue; }
      const ts = Date.parse(j.timestamp);
      if (!(ts >= since && ts <= until)) continue;
      for (const p of Array.isArray(j.message?.content) ? j.message.content : []) {
        if (p.type !== 'tool_result' || !p.is_error) continue;
        const t = typeof p.content === 'string' ? p.content : (p.content || []).map((x) => x.text || '').join('');
        if (/hook (error|blocking|feedback)/i.test(t)) ctx.denyRows.push({ sid, ts, nextIdx: firstAfter(calls, seq), file: f, calls });
      }
    }
  }
  // attribute and cost this file's injections
  const mine = calls.filter((c) => c.ts >= since && c.ts <= until);
  const sess = ctx.sessions.get(sid) || { proj, mainUnits: 0, subUnits: 0, mainCalls: 0, subCalls: 0, subFiles: 0 };
  ctx.sessions.set(sid, sess);
  for (const c of mine) { if (sub) { sess.subUnits += c.u; sess.subCalls++; } else { sess.mainUnits += c.u; sess.mainCalls++; } }
  if (sub) { sess.subFiles++; ctx.subFileUnits.push(mine.reduce((s, c) => s + c.u, 0)); }
  for (const e of injs) {
    let feature = null;
    if (e.cmd) feature = featureOfHook(scriptOf(e.cmd) || '') || featureOfText(e.text);
    else {
      const probe = e.ctxMatch.trim().slice(0, 50);
      const h = probe ? hookAll.find((x) => x.ctx && (x.ctx.includes(probe) || e.ctxMatch.includes(x.ctx.trim().slice(0, 50)))) : null;
      feature = (h && featureOfHook(scriptOf(h.cmd) || '')) || featureOfText(e.text);
    }
    ctx.injections.push({ sid, proj, feature: feature || '(unattributed)', units: injectionUnits(calls, firstAfter(calls, e.seq - 1), e.seg, e.chars), chars: e.chars });
  }
  if (sub && meta?.toolUseId) ctx.byTu.set(meta.toolUseId, { sid, proj, calls });
  ctx.pendingSuffixes.push(...suffixes.map((s) => ({ ...s, sid, proj })));
}

// Scan ~/.claude/projects-style transcripts. Returns sessions, injections, deny rows and the unit means the estimators use.
export async function scanTranscripts({ root, since, until, projectPrefix = '' }) {
  const ctx = { seenUuid: new Set(), sessions: new Map(), injections: [], denyRows: [], byTu: new Map(), pendingSuffixes: [], subFileUnits: [] };
  const files = [];
  for (const f of walk(root)) {
    const proj = projectOfDir(f.split(sep).join('/').slice(root.split(sep).join('/').length + 1).split('/')[0]);
    if (projectPrefix && !proj.startsWith(projectPrefix)) continue;
    let st; try { st = statSync(f); } catch { continue; }
    if (st.mtimeMs >= since) files.push(f);
  }
  for (const f of files) await scanFile(f, root, since, until, ctx);
  // PreToolUse:Agent prompt suffixes land in the spawned worker's first context
  for (const s of ctx.pendingSuffixes) {
    const w = ctx.byTu.get(s.tu); if (!w) continue;
    for (const [feature, txt] of splitSuffix(s.suffix)) ctx.injections.push({ sid: w.sid, proj: w.proj, feature, units: injectionUnits(w.calls, 0, 0, txt.length), chars: txt.length });
  }
  let mainU = 0; let mainN = 0; let subU = 0; let subN = 0; let total = 0;
  for (const s of ctx.sessions.values()) { mainU += s.mainUnits; mainN += s.mainCalls; subU += s.subUnits; subN += s.subCalls; total += s.mainUnits + s.subUnits; }
  const nextU = (d) => (d.nextIdx < d.calls.length ? d.calls[d.nextIdx].u : null);
  return {
    sessions: ctx.sessions, injections: ctx.injections, totalUnits: total, files: files.length,
    meanMainCall: mainN ? mainU / mainN : 0, meanSubCall: subN ? subU / subN : 0, meanSubFile: ctx.subFileUnits.length ? ctx.subFileUnits.reduce((a, b) => a + b, 0) / ctx.subFileUnits.length : 0,
    denyRows: ctx.denyRows.map((d) => ({ sid: d.sid, ts: d.ts, nextU: nextU(d) })),
  };
}

// ---- estimators ------------------------------------------------------------------------------------------------

export const keptOutUnits = (chars) => (chars / CPT) * (W_RATE + RESIDENCY * R_RATE) / 1e6;

// events: [{ sid, project, feature, kind:'deny'|'rewrite'|..., guard, units?: saving units }] -> per-feature saving rows
function savingEvents({ scan, denials, bashTail, readDedupe }) {
  const out = [];
  const ev = (feature, sid, project, units) => out.push({ feature, sid, project, saving: units });
  for (const r of denials) {
    const f = featureOfGuard(r.guard); if (!f) continue;
    const p = r.project;
    if (r.outcome === 'deny' && r.guard === 'delegation') ev('delegation_guard', r.session_id, p, Math.max(0, scan.meanMainCall - scan.meanSubCall));
    else if (r.guard === 'worker-wait' && (r.outcome === 'deny' || r.outcome === 'rewrite')) ev('worker_wait', r.session_id, p, scan.meanSubCall);
    else if (['fit', 'inherit', 'warrant'].includes(r.guard) && r.outcome === 'deny') ev('fit_guard', r.session_id, p, 0.26 * scan.meanSubFile);
  }
  for (const r of bashTail) if (r.event === 'result') ev('bash_tail', r.session_id || `day:${String(r.at).slice(0, 10)}`, r.project, keptOutUnits(Math.max(0, (r.bytes || 0) - (r.shown_chars || 0))));
  // read_budget has no stream of its own: the hooks append its denials to read-dedupe.jsonl as outcome 'deny', reason 'budget',
  // range 'a-b' (the lines refused), est_chars_avoided 0.
  const rangeLines = (r) => { const m = /^(\d+)-(\d+)$/.exec(r.range || ''); return m ? Math.max(0, Number(m[2]) - Number(m[1]) + 1) : 0; };
  for (const r of readDedupe) {
    if (r.outcome !== 'deny') continue;
    if (r.reason === 'budget') ev('read_budget', r.session_id, r.project, keptOutUnits(rangeLines(r) * 54.2));
    else ev('read_dedupe', r.session_id, r.project, keptOutUnits(r.est_chars_avoided || 0));
  }
  return out;
}

// ---- the ledger ------------------------------------------------------------------------------------------------

const pct = (u, total) => (total > 0 ? (100 * u) / total : 0);

export function buildLedger({ scan, telemetry, since, until, registry = REGISTRY, history = {} }) {
  const total = scan.totalUnits;
  const projOf = (sid) => scan.sessions.get(sid)?.proj || '(unmapped)';
  const tag = (rows) => rows.map((r) => ({ ...r, project: r.project || projOf(r.session_id) }));
  const denials = tag(telemetry.denials);
  // deny cost: a transcript deny row joined to a telemetry deny (same session, within 15 s) gives the median next-call units
  const byGuard = new Map(); const allNext = [];
  const bySid = new Map();
  for (const r of denials) if (r.outcome === 'deny') { if (!bySid.has(r.session_id)) bySid.set(r.session_id, []); bySid.get(r.session_id).push(r); }
  for (const d of scan.denyRows) {
    if (d.nextU == null) continue;
    const c = (bySid.get(d.sid) || []).filter((r) => Math.abs(r._t - d.ts) < 15000).sort((a, b) => Math.abs(a._t - d.ts) - Math.abs(b._t - d.ts))[0];
    if (!c) continue;
    if (!byGuard.has(c.guard)) byGuard.set(c.guard, []);
    byGuard.get(c.guard).push(d.nextU); allNext.push(d.nextU);
  }
  const medAll = median(allNext) ?? 0;
  const cells = new Map(); // feature -> sid -> { cost, saving, project, injCost, denyCost, events }
  const cell = (f, sid, project) => { if (!cells.has(f)) cells.set(f, new Map()); const m = cells.get(f); if (!m.has(sid)) m.set(sid, { cost: 0, saving: 0, injCost: 0, denyCost: 0, project }); return m.get(sid); };
  const unattributed = { units: 0, n: 0 };
  for (const i of scan.injections) {
    if (i.feature === '(unattributed)') { unattributed.units += i.units; unattributed.n++; continue; }
    const c = cell(i.feature, i.sid, i.proj); c.cost += i.units; c.injCost += i.units;
  }
  const counts = new Map(); // feature -> { events, denies, benefitCount }
  const bump = (f, k, n = 1) => { const c = counts.get(f) || { events: 0, denies: 0, benefit: 0 }; c[k] += n; counts.set(f, c); };
  for (const r of denials) {
    const f = featureOfGuard(r.guard, registry); if (!f) continue;
    if (r.outcome === 'deny') {
      const u = median(byGuard.get(r.guard) || []) ?? medAll;
      const c = cell(f, r.session_id, r.project); c.cost += u; c.denyCost += u; bump(f, 'denies'); bump(f, 'benefit');
    }
  }
  const saves = savingEvents({ scan, denials, bashTail: tag(telemetry.bashTail), readDedupe: tag(telemetry.readDedupe) });
  for (const s of saves) { const c = cell(s.feature, s.sid || '(none)', s.project); c.saving += s.saving; bump(s.feature, 'events'); }

  const features = registry.map((e) => {
    const m = cells.get(e.id) || new Map();
    const rows = [...m.values()];
    const cnt = counts.get(e.id) || { events: 0, denies: 0, benefit: 0 };
    const costU = rows.reduce((s, r) => s + r.cost, 0);
    const hasEst = e.saving && e.saving.method === 'estimator';
    const bs = hasEst ? bootstrap(rows.map((r) => ({ saving: r.saving, cost: r.cost })), { seed: 7 }) : null;
    const benefit = e.benefit ? { metric: e.benefit.metric, count: cnt.benefit, lower: poissonLower(cnt.benefit) } : null;
    const net = bs?.net || null;
    const verdict = classifyStatus({ saving: e.saving, benefit, net, events: cnt.events });
    const prior = history[e.id] || [];
    const dep = deprecationVerdict([...prior, verdict.status], { infrastructure: !!e.infrastructure });
    const entry = {
      id: e.id, class: e.class, infrastructure: !!e.infrastructure, cost_kind: e.cost,
      cost: { share_pct: pct(costU, total), inject_pct: pct(rows.reduce((s, r) => s + r.injCost, 0), total), deny_pct: pct(rows.reduce((s, r) => s + r.denyCost, 0), total), denies: cnt.denies },
      saving: e.saving ? { metric: e.saving.metric, method: e.saving.method, events: cnt.events, share_pct: hasEst ? pct(bs.point.saving, total) : null,
        lo_pct: bs?.saving ? pct(bs.saving.lo, total) : null, hi_pct: bs?.saving ? pct(bs.saving.hi, total) : null } : null,
      benefit: benefit ? { ...benefit } : null,
      net: hasEst ? { share_pct: pct(bs.point.net, total), lo_pct: net ? pct(net.lo, total) : null, hi_pct: net ? pct(net.hi, total) : null } : null,
      status: verdict.status, status_reason: verdict.reason, history: [...prior, verdict.status], deprecation: dep,
    };
    return { entry, rows };
  });
  const projects = new Map();
  for (const { entry, rows } of features) for (const r of rows) {
    const p = projects.get(r.project) || { project: r.project, usage_units: 0, features: {} };
    projects.set(r.project, p);
    p.features[entry.id] = (p.features[entry.id] || 0) + r.cost;
  }
  for (const s of scan.sessions.values()) { const p = projects.get(s.proj) || { project: s.proj, usage_units: 0, features: {} }; projects.set(s.proj, p); p.usage_units += s.mainUnits + s.subUnits; }
  const projectRows = [...projects.values()].map((p) => ({
    project: p.project, usage_share_pct: pct(p.usage_units, total),
    feature_cost_pct_of_project: pct(Object.values(p.features).reduce((a, b) => a + b, 0), p.usage_units),
    features: Object.fromEntries(Object.entries(p.features).map(([k, v]) => [k, pct(v, p.usage_units)])),
  })).sort((a, b) => b.usage_share_pct - a.usage_share_pct);
  const totalCost = features.reduce((s, { rows }) => s + rows.reduce((a, r) => a + r.cost, 0), 0);
  return {
    v: LEDGER_VERSION, generated_at: new Date().toISOString(),
    window: { since: new Date(since).toISOString(), until: new Date(until).toISOString(), days: Math.round((until - since) / 864e5) },
    totals: { feature_cost_pct: pct(totalCost, total), unattributed_pct: pct(unattributed.units, total), unattributed_injections: unattributed.n, sessions: scan.sessions.size, transcript_files: scan.files },
    holdout: { rows: telemetry.holdout.length },
    features: features.map((f) => f.entry).sort((a, b) => b.cost.share_pct - a.cost.share_pct), projects: projectRows,
  };
}

export async function collectTelemetry(dir, since, until) {
  const rd = (f, k) => readJsonl(join(dir, f), k, since, until);
  return {
    denials: rd('denials.jsonl', 'at'), bashTail: rd('bash-tail.jsonl', 'at'), readDedupe: rd('read-dedupe.jsonl', 'at'),
    holdout: rd('holdout.jsonl', 'at').filter((r) => r.v === 1),
  };
}

// Prior ledger files in `dir` whose window ends at or before `since`: feature id -> statuses oldest to newest (adjacent periods).
export function priorHistory(dir, since) {
  const out = {};
  let files = [];
  try { files = readdirSync(dir).filter((f) => /^ledger-.*\.json$/.test(f)); } catch { return out; }
  const docs = [];
  for (const f of files) { try { const d = JSON.parse(readFileSync(join(dir, f), 'utf8')); if (d.v === LEDGER_VERSION && Date.parse(d.window?.until) <= since + 864e5) docs.push(d); } catch { /* skip */ } }
  docs.sort((a, b) => Date.parse(a.window.until) - Date.parse(b.window.until));
  for (const d of docs) for (const f of d.features || []) (out[f.id] ||= []).push(f.status);
  return out;
}

export function writeLedger(dir, ledger) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `ledger-${ledger.window.until.slice(0, 10)}.json`);
  writeFileSync(file, JSON.stringify(ledger, null, 2));
  return file;
}

