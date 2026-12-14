// cache-ttl — would a 1-hour subagent prompt-cache TTL save or cost usage?
//
// This is a READ-ONLY analysis over the operator's own transcripts. It never
// writes a setting, never touches an agent definition, and never mutates
// anything under ~/.claude — the whole feature is a report.
//
// --- Why this exists -------------------------------------------------------
//
// By default, every subagent request writes its prompt cache with a 5-minute
// TTL (`subagentPromptCacheTtl` unset). A cache write costs 1.25x the base
// input price; a cache write under a 1-hour TTL costs 2x instead — MORE per
// write — but a 1h TTL keeps the cache warm through gaps that a 5m TTL would
// have let expire, turning what would have been a re-write into a cheap read
// (a read costs a small fraction of input price: `rm`, the read multiplier).
// So the question is empirical, not obvious: does a 1h TTL's extra write cost
// get paid back by the reads it converts, for THIS operator's actual gap
// distribution?
//
// --- The mechanics being modelled ------------------------------------------
//
// A gap between two requests in the SAME transcript file falls in one of
// three bands:
//   - under 5 minutes: the 5m cache is still warm either way. A 1h TTL
//     changes nothing here — this band is the sanity check that proves it.
//   - 5 to 60 minutes: the 5m cache has expired, so the request pays a fresh
//     write TODAY. Under a 1h TTL the cache would STILL be warm, so that
//     write becomes a read instead — this is the band where 1h can pay off.
//   - over 60 minutes: cold under EITHER TTL. A 1h TTL changes nothing here
//     either.
//
// So only the 5-60 minute band can move tokens from write to read, and the
// "converted tokens" calculation (convertedTokens, below) is the amount that
// moves for one such request: it can never exceed what the cache actually
// held from the previous request (prevPrefix) or what this request actually
// wrote (its own cache_write) — hence the clamp.
//
// --- Where this reads from --------------------------------------------------
//
// Main-session transcripts:   <projects-root>/<project>/<session>.jsonl
// Subagent transcripts:       <projects-root>/<project>/<session>/subagents/agent-<id>.jsonl
// Subagent sidecar metadata:  <projects-root>/<project>/<session>/subagents/agent-<id>.meta.json
//                              -> { agentType, model, requestShape }
//
// The financial analysis (per-model, per-agentType×model, policy comparison,
// verdict) is scoped to SUBAGENT requests only, because `subagentPromptCacheTtl`
// — the setting this check exists to inform — has no effect on the main
// conversation (which already gets a 1h TTL on a subscription plan within
// plan usage, 5m otherwise; see docs/en/prompt-caching). Main-session data is
// read separately, only for the confirmatory 5m/1h write split.
//
// --- What this analysis CANNOT see, and why the verdict is conservative ----
//
// `subagentPromptCacheTtl` also governs compaction, session-title generation,
// and workflow requests — none of which are ordinary subagent transcripts, so
// none of them are counted anywhere above. Those are overwhelmingly ONE-SHOT
// writes (a compaction summary or a title is generated once and never read
// back through the cache), which under a 1h TTL pay the full 2x write cost
// with essentially no compensating read to earn it back. This is a real cost
// the totals above do not include, in the direction that makes a 1h TTL look
// BETTER than it will actually be — so the verdict thresholds below are
// deliberately asymmetric (harder to recommend "set it" than to recommend
// "don't"), not symmetric around zero.

import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { KNOWN_AGENT_TYPES, agentDefinition } from '../../hooks/lib/context.mjs';
import {
  transcriptsRoot as sharedTranscriptsRoot, discoverTranscripts, readTranscript, resolveCrossFile, bandFor,
  readScope, percentile, SYNTHETIC_MODEL as SHARED_SYNTHETIC_MODEL, NO_META_AGENT_TYPE as SHARED_NO_META,
  gapsOf, isResumeAfterIdle,
} from './transcripts.mjs';
import { isBenchProject } from './cache-advisor.mjs';
import { pricingTable, classifyPricing, _resetPricingCacheForTests } from './pricing.mjs';

// Pricing moved to lib/pricing.mjs (shared with lib/transcripts.mjs's report);
// re-exported so this module's public API is unchanged.
export { pricingTable, classifyPricing, _resetPricingCacheForTests };

export const SYNTHETIC_MODEL = SHARED_SYNTHETIC_MODEL;
export const NO_META_AGENT_TYPE = SHARED_NO_META;

// --- Verdict thresholds (named constants, not magic numbers) ---------------
//
// SET_GLOBALLY_DELTA_PCT / DONT_SET_DELTA_PCT are deliberately NOT mirror
// images of each other in spirit even though they are the same magnitude:
// -1% is the bar to recommend the change, +1% is the bar to rule it out
// outright — the wide middle between them (and any tier disagreement) falls
// through to the per-agent-definition recommendation instead of a global
// call, because the helper-request cost above is real but unmeasured here.
export const SET_GLOBALLY_DELTA_PCT = -1.0;
export const DONT_SET_DELTA_PCT = 1.0;
export const MIN_TIER_SPEND_SHARE_PCT = 5; // a tier must carry this much of total $ spend to veto/confirm the global call
export const MIN_REQUESTS_FOR_AGENT_ROW = 500; // per-agent-definition recommendation floor
export const MIN_AGENT_SAVING_PCT = 1.0; // a candidate needs at least this much saving — a -0.24% "saving" is noise, not a reason to edit a definition

// --- Per-rung split: sample-size floor ---------------------------------------
//
// A per-rung verdict (see perRungOf) is only called PAYS / COSTS / NEUTRAL
// when the rung clears ALL of these in the window; below any of them it reads
// TOO LITTLE DATA, so a thin rung is never called PAYS. Only the `all` view
// gets a verdict (the other views are contributions to it, see perRungOf).
// The same floor gates the per-agent recommendation in computeVerdict, so the
// two never disagree.
export const MIN_RUNG_FILES = 10;
export const MIN_RUNG_REQUESTS = MIN_REQUESTS_FOR_AGENT_ROW;
export const MIN_RUNG_VIEW_GAPS = 30;
export const TOO_LITTLE_DATA = 'TOO LITTLE DATA';
// The 5-60 min gaps split by what connected them (lib/transcripts.mjs viaOf):
// `message` = a worker you came back to with SendMessage, `toolResult` = a
// slow tool call, `meta` = a harness record (e.g. a task notification),
// `other` = anything else (a typed prompt, no connecting record). `all` is
// every non-compaction gap; the other four partition it.
export const RUNG_VIEWS = ['all', 'message', 'toolResult', 'meta', 'other'];
const splitViewOf = (via) => (via === 'message' || via === 'toolResult' || via === 'meta' ? via : 'other');

// --- Experiment projects: excluded by default --------------------------------
//
// One rule: the cache advisor's isBenchProject() (the benchmark harness's
// temp-dir prefixes), widened to ANY project whose working directory sat
// inside this machine's system temp dir (os.tmpdir(), sanitised the way the
// transcript folder names are), which is where the TTL / variant experiments
// ran. A real repo that merely has "temp" or "tmp" in its name (e.g.
// dev/temp-tools) is kept. Pass includeExperiments to count them.
const sanitiseDir = (p) => String(p).replace(/[^A-Za-z0-9]/g, '-');
export function isExperimentProject(name, { tmp = tmpdir() } = {}) {
  const n = String(name || '');
  if (isBenchProject(n, { tmp })) return true;
  const t = sanitiseDir(tmp);
  return Boolean(t) && n.toLowerCase().startsWith(`${t}-`.toLowerCase());
}

// --- Transcripts root: one resolver, in lib/transcripts.mjs ----------------
export function transcriptsRoot(explicit) {
  return sharedTranscriptsRoot(explicit);
}

// --- Reading a delta: one convention for every line ---------------------------
//
// deltaPct = (cost with 1h - cost today) / cost today * 100, so a NEGATIVE
// delta means 1h is CHEAPER and a POSITIVE one means 1h COSTS MORE. A bare
// signed number invites the opposite reading next to a "don't set" verdict
// (-0.85% looks like "costs 0.85% more"), so every line that shows a delta
// shows it through fmtDelta, which spells the direction out.
export function fmtDelta(deltaPct) {
  const rounded = Number(deltaPct.toFixed(2));
  if (rounded === 0) return '0.00% (no change)';
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(2)}% (${rounded < 0 ? 'saves with 1h' : 'COSTS more with 1h'})`;
}

// The "already writing 1h" line. The transcripts say a subagent request wrote
// 1h cache; they do not say whether a setting or agent definition produces
// that NOW or one that has since been removed, so the line says it cannot tell.
export function alreadyWriting1hNote(mtok) {
  return `subagent requests in this window wrote ${mtok.toFixed(3)} MTok of 1h cache. This report cannot tell `
    + 'past writes from a setting still in effect: they may come from an agent definition or setting that has '
    + 'since been removed. Check settings and agent definitions for cacheTtl to know the current state.';
}

export function breakEvenSharePct(rm) {
  // 0.75 / (2 - rm), expressed as a percentage of write tokens.
  return (0.75 / (2 - rm)) * 100;
}

export function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

export function percentiles(values, ps = [10, 50, 90]) {
  const sorted = [...values].sort((a, b) => a - b);
  const out = {};
  for (const p of ps) out[`p${p}`] = percentile(sorted, p);
  return out;
}

// --- File discovery ----------------------------------------------------------
//
// Main-session files and ordinary subagent transcripts, in the shared
// reader's walk order. Workflow agents (subagents/workflows/<wf>/) are left
// out, as they always were here.
export function discoverFiles(root, { sinceMs = -Infinity, maxFiles = Infinity, maxBytes = Infinity } = {}) {
  const disc = discoverTranscripts(root, { sinceMs, maxFiles, maxBytes, newest: true });
  const { files, truncated } = disc;
  const main = [];
  const subagent = [];
  for (const f of files) {
    if (f.kind === 'main') main.push({ path: f.path, project: f.project, mtimeMs: f.mtimeMs, size: f.size });
    else if (f.kind === 'subagent') {
      subagent.push({ path: f.path, project: f.project, agentType: f.agentType, declaredModel: f.declaredModel, mtimeMs: f.mtimeMs, size: f.size });
    }
  }
  return { main, subagent, truncated, disc };
}

// --- Per-file request extraction --------------------------------------------
//
// Requests come from lib/transcripts.mjs (its header states the dedup rules:
// usage is the field-wise max over a request's lines, grouping is file-wide,
// re-logged lines and cross-file copies are not new requests). This adds the
// cache-TTL view: gap/band/cause/convertedTokens against the PREVIOUS request
// in the same file (never across files — a gap only means something within
// one continuous transcript). `ts` is the request's start (the user record
// that led to it).
//
// `seen` (optional) is a Set shared across files; a request another file
// already claimed comes back with duplicate: true and must be left out of
// every total. It is still returned, and still counts as the previous request
// for the gap of the one after it. computeCacheTtl() does not use `seen`: it
// reads every file first and resolves copies with resolveCrossFile(), which
// picks the original file and takes the max over copies.
export async function parseFile(path, { kind, agentType = null, seen = null } = {}) {
  let result;
  try {
    result = await readTranscript(path, { kind, agentType, seen });
  } catch {
    return [];
  }
  return ttlRowsOf(result, { kind, agentType });
}

// The cache-TTL rows for one readTranscript() result.
export function ttlRowsOf(result, { kind, agentType = null } = {}) {
  const out = [];
  let prev = null;
  for (const r of result.requests) {
    const ts = r.startTs;
    let gapMs = null;
    let band = null;
    let cause = null;
    let convertedTokens = 0;
    if (prev != null && Number.isFinite(ts) && Number.isFinite(prev.startTs)) {
      gapMs = ts - prev.startTs;
      band = bandFor(gapMs);
      const connUser = r.connectingUser;
      if (connUser?.isCompaction) {
        // Compaction forces a fresh write no matter what the TTL is set to —
        // the OLD cache is discarded along with the summarised context, not
        // merely expired, so there is nothing a longer TTL could have kept
        // warm. Checked FIRST (compaction outranks every other cause), and
        // convertedTokens stays 0 in EVERY band, including 5-60, where the
        // ordinary clamp formula would otherwise credit the 1h TTL with
        // "saving" a write that was never avoidable in the first place.
        cause = { type: 'compaction' };
      } else if (band === '5to60') {
        if (connUser?.hasToolResult) {
          cause = { type: 'long-tool-call', toolNames: [...prev.toolUseNames], waitMs: gapMs };
        } else if (prev.lastBlockType === 'text' && connUser?.isMeta) {
          cause = { type: 'resume-by-lead' };
        } else {
          cause = { type: 'unknown' };
        }
        const prevPrefix = prev.usage.input + prev.usage.cacheWrite + prev.usage.cacheRead;
        convertedTokens = clamp(prevPrefix - r.usage.cacheRead, 0, r.usage.cacheWrite);
      }
    }
    out.push({
      ts, gapMs, band, cause, convertedTokens,
      model: r.model, kind, agentType,
      duplicate: r.duplicate,
      usage: {
        input: r.usage.input,
        write: r.usage.cacheWrite,
        write5m: r.usage.cacheWrite5m,
        write1h: r.usage.cacheWrite1h,
        read: r.usage.cacheRead,
        output: r.usage.output,
      },
    });
    prev = r;
  }
  return out;
}

// --- Cost math ---------------------------------------------------------------
//
// Cost today   = I·in + W·1.25·in + R·rm·in + O·out
// Cost with 1h = I·in + (W-conv)·2·in + (R+conv)·rm·in + O·out
// All in $ per token, in/out are $/MTok divided by 1e6 by the caller.
export function costToday({ input, write, read, output }, price) {
  const inUsd = price.in / 1e6;
  const outUsd = price.out / 1e6;
  return input * inUsd + write * 1.25 * inUsd + read * price.readMultiplier * inUsd + output * outUsd;
}

export function costWith1h({ input, write, read, output, conv }, price) {
  const inUsd = price.in / 1e6;
  const outUsd = price.out / 1e6;
  return input * inUsd + (write - conv) * 2 * inUsd + (read + conv) * price.readMultiplier * inUsd + output * outUsd;
}

// --- Aggregation --------------------------------------------------------------

function emptyAgg() {
  return {
    requests: 0, band560: 0, input: 0, write: 0, write5m: 0, write1h: 0, read: 0, output: 0, conv: 0,
  };
}

function addRequestToAgg(agg, r) {
  agg.requests += 1;
  if (r.band === '5to60') agg.band560 += 1;
  agg.input += r.usage.input;
  agg.write += r.usage.write;
  agg.write5m += r.usage.write5m;
  agg.write1h += r.usage.write1h;
  agg.read += r.usage.read;
  agg.output += r.usage.output;
  agg.conv += r.convertedTokens;
}

function rowFromAgg(label, agg, price) {
  const today = costToday(agg, price);
  const with1h = costWith1h({ ...agg, conv: agg.conv }, price);
  const deltaPct = today > 0 ? ((with1h - today) / today) * 100 : 0;
  const breakEven = breakEvenSharePct(price.readMultiplier);
  const observedPct = agg.write > 0 ? (agg.conv / agg.write) * 100 : 0;
  return {
    label,
    requests: agg.requests,
    band560Requests: agg.band560,
    writeMTok: agg.write / 1e6,
    convMTok: agg.conv / 1e6,
    convOverWritePct: observedPct,
    breakEvenPct: breakEven,
    costToday: today,
    cost1h: with1h,
    deltaPct,
  };
}

// --- Verdict -----------------------------------------------------------
//
// A pure function over already-aggregated rows (not transcripts), so it is
// directly testable with hand-built inputs instead of needing a synthetic
// transcript for every branch.
//
// Decision order (see the module header for why this is asymmetric, not a
// symmetric ±X% band):
//   1. global delta <= SET_GLOBALLY_DELTA_PCT AND no tier carrying >=
//      MIN_TIER_SPEND_SHARE_PCT of spend has a POSITIVE delta -> set it
//      globally. The spend-share guard exists because a global average can
//      be dragged negative by a small, cheap tier while the tier that
//      actually carries the operator's spend goes the other way.
//   2. global delta >= DONT_SET_DELTA_PCT AND the opus/fable-only policy is
//      also non-negative -> don't set it, full stop. Checking the
//      opus/fable-only policy too means a global "don't" is not reversed by
//      a premium-tier-only pocket of savings that a per-agent override
//      could still capture.
//   3. otherwise (tiers disagree, or |global| is inside the dead zone) ->
//      recommend `experimental: { cacheTtl: "1h" }` on specific NAMED agent
//      definitions: delta at or past -MIN_AGENT_SAVING_PCT (a -0.24% "saving"
//      is noise, not a reason to edit a definition), at least
//      MIN_REQUESTS_FOR_AGENT_ROW requests (a small sample is not worth a
//      standing config change), and an agentType that actually HAS an
//      editable frontmatter file — a harness built-in (general-purpose,
//      Explore, ...) or a subagent with no sidecar metadata at all
//      (NO_META_AGENT_TYPE) cannot be pointed at a definition to edit, so
//      both are excluded regardless of their delta.
//   The per-agent candidates must also clear the per-rung floor
//   (MIN_RUNG_FILES files and MIN_RUNG_VIEW_GAPS 5-60 min gaps) when
//   rungSamples (agentType -> perRung sample) is given; one below it is
//   named as "too little data" instead of recommended.
//
// Whether an agentType's OWN live agent definition already carries
// `experimental.cacheTtl: "1h"` — read directly off disk via
// agentDefinition() (hooks/lib/context.mjs), which resolves a bare ladder
// name ("ac-opus-medium") and a namespaced one ("agent-companion:ac-opus-medium")
// to the same file, so a definition already on 1h is never re-recommended
// by computeVerdict() below (config/model-tiers.json's `ladder[].cacheTtl`
// put four rungs there 2026-09-26 — see routing-table.mjs's generator).
// Config-driven, not a hardcoded name list: whatever the live definition
// says right now is what counts, so a future config change is picked up
// here for free. Duplicated (not imported) from scripts/checks.mjs's
// cacheTtlFrontmatter() / hooks/lib/resume-guard.mjs's
// cacheTtlFromDefinition(): three call sites, three different questions,
// each reader kept small rather than sharing one import. Never throws; an
// unreadable or missing definition (a harness built-in, a deleted file)
// reads as "not set".
export function alreadyOneHourFrom(agentType) {
  try {
    const def = agentDefinition(agentType);
    if (!def || !def.file) return false;
    const text = readFileSync(def.file, 'utf8');
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return false;
    const ttl = m[1].match(/cacheTtl:\s*["']?(5m|1h)["']?/);
    return ttl ? ttl[1] === '1h' : false;
  } catch {
    return false;
  }
}

export function computeVerdict({
  perModel, perAgentModel, totals, policy, excludedAgentTypes = KNOWN_AGENT_TYPES, rungSamples = null,
}) {
  const fmtPct = fmtDelta;

  if (!perModel.length) {
    return { text: 'no priced subagent requests in the window — nothing to recommend', breakEvenByTier: [] };
  }

  const totalSpend = totals.costToday;
  const breakEvenByTier = perModel.map((r) => ({
    alias: r.label,
    observedPct: r.convOverWritePct,
    breakEvenPct: r.breakEvenPct,
    spendSharePct: totalSpend > 0 ? (r.costToday / totalSpend) * 100 : 0,
    deltaPct: r.deltaPct,
  }));

  const bigTiersPositive = breakEvenByTier.filter(
    (r) => r.spendSharePct >= MIN_TIER_SPEND_SHARE_PCT && r.deltaPct > 0,
  );

  let text;
  if (totals.deltaPct <= SET_GLOBALLY_DELTA_PCT && bigTiersPositive.length === 0) {
    text = `set subagentPromptCacheTtl to "1h" globally — observed delta ${fmtPct(totals.deltaPct)}, `
      + `no tier at >=${MIN_TIER_SPEND_SHARE_PCT}% of spend costs more with 1h`;
  } else if (totals.deltaPct >= DONT_SET_DELTA_PCT && policy.opusFableOnlyDeltaPct >= 0) {
    text = `don't set subagentPromptCacheTtl — observed delta ${fmtPct(totals.deltaPct)}, `
      + `and the opus/fable-only policy is also non-negative (${fmtPct(policy.opusFableOnlyDeltaPct)})`;
  } else {
    // Negative-delta, high-volume rows worth a standing config edit. The
    // per-rung floor applies first (thin data is named, not recommended);
    // the survivors are then split into already-on-1h vs fresh candidates.
    const thin = [];
    const eligible = perAgentModel.filter((r) => {
      if (r.deltaPct > -MIN_AGENT_SAVING_PCT) return false; // e.g. -0.24% is noise, not a saving worth a standing config edit
      if (r.requests < MIN_REQUESTS_FOR_AGENT_ROW) return false;
      const agentType = r.label.split(' → ')[0];
      if (agentType === NO_META_AGENT_TYPE || excludedAgentTypes.has(agentType)) return false;
      if (rungSamples) {
        const s = rungSamples.get(agentType);
        if (!s || s.files < MIN_RUNG_FILES || s.gaps5to60 < MIN_RUNG_VIEW_GAPS) { thin.push(r.label); return false; }
      }
      return true;
    });
    const thinNote = thin.length ? ` (${TOO_LITTLE_DATA.toLowerCase()} for: ${thin.join('; ')})` : '';
    // Why a global change is ruled out, in the same direction words as the
    // delta itself: 1h can be cheaper overall and still not warrant a global
    // setting (inside the bar, or vetoed by a big tier that costs more).
    let globalWhy;
    if (totals.deltaPct <= SET_GLOBALLY_DELTA_PCT) {
      globalWhy = `1h is cheaper overall, but ${bigTiersPositive.map((r) => r.alias).join(', ')} (>=${MIN_TIER_SPEND_SHARE_PCT}% of spend) costs more with 1h`;
    } else if (Number(totals.deltaPct.toFixed(2)) < 0) { // the rounded value fmtDelta prints, so the reason never contradicts it
      globalWhy = `1h is cheaper overall, but by less than the ${Math.abs(SET_GLOBALLY_DELTA_PCT).toFixed(2)}% needed for a global change`;
    } else if (totals.deltaPct < DONT_SET_DELTA_PCT) {
      globalWhy = '1h is not cheaper overall';
    } else {
      globalWhy = `1h costs more overall; only the opus/fable-only policy saves (${fmtPct(policy.opusFableOnlyDeltaPct)})`;
    }
    const already = eligible.filter((r) => alreadyOneHourFrom(r.label.split(' → ')[0]));
    const candidates = eligible.filter((r) => !already.includes(r));
    if (!candidates.length && !already.length) {
      text = `don't set subagentPromptCacheTtl globally (delta ${fmtPct(totals.deltaPct)}; ${globalWhy}) — no named agent definition `
        + `clears ${MIN_REQUESTS_FOR_AGENT_ROW} requests with a negative delta to warrant a per-agent override${thinNote}`;
    } else {
      const parts = [];
      if (candidates.length) {
        parts.push('set experimental: { cacheTtl: "1h" } on: '
          + candidates.map((r) => `${r.label} (${fmtPct(r.deltaPct)}, today ${r.costToday.toFixed(2)} -> 1h ${r.cost1h.toFixed(2)})`).join('; '));
      }
      if (already.length) {
        parts.push('already on experimental.cacheTtl: "1h" (no action needed): '
          + already.map((r) => `${r.label} (${fmtPct(r.deltaPct)})`).join('; '));
      }
      text = `don't set subagentPromptCacheTtl globally (delta ${fmtPct(totals.deltaPct)}; ${globalWhy}) — ${parts.join('; ')}${thinNote}`;
    }
  }
  return { text, breakEvenByTier };
}

// --- Per-rung split -------------------------------------------------------------
//
// perRungOf(files, ...) takes the loaded subagent transcripts (readTranscript
// results with their agentType) and returns one row per agentType ("rung"),
// sorted by name, with:
//   sample        files / requests / gaps (all) / gaps5to60 (all non-compaction)
//   gaps5to60ByVia  the 5-60 min gaps counted by what connected them
//   resumeRewrites  resume-after-idle gaps (lib/transcripts.mjs
//                   isResumeAfterIdle) that cost a rewrite (cause idle-expiry)
//   baseline      the no-saving 1h cost: every write pays the 2x 1h rate and
//                 no gap is credited (cost1h, and netSavingUsd = today -
//                 cost1h, always <= 0: the fixed premium)
//   views.all     today's cost, the real 1h cost (every 5-60 gap converted),
//                 net saving (today - 1h, positive = saves), delta %, and the
//                 rung's one verdict: PAYS / NEUTRAL / COSTS, or TOO LITTLE
//                 DATA below the MIN_RUNG_* floor.
//   views[split]  message / toolResult / meta / other: that gap kind's
//                 CONTRIBUTION to the saving (baseline cost1h - cost1h with
//                 only those gaps converted) and its share of the total
//                 contribution. No verdict: a view is not a standalone policy
//                 (a real 1h TTL converts every gap). The four contributions
//                 sum to views.all.netSavingUsd - baseline.netSavingUsd.
// Requests outside [windowStartMs, nowMs], cross-file duplicates and
// unpriced models are left out, as in the totals.
export function rungVerdict({ files, requests, viewGaps, deltaPct }) {
  if (files < MIN_RUNG_FILES || requests < MIN_RUNG_REQUESTS || viewGaps < MIN_RUNG_VIEW_GAPS) return TOO_LITTLE_DATA;
  if (deltaPct <= -MIN_AGENT_SAVING_PCT) return 'PAYS';
  if (deltaPct >= DONT_SET_DELTA_PCT) return 'COSTS';
  return 'NEUTRAL';
}

export function perRungOf(files, { windowStartMs = -Infinity, nowMs = Infinity, price = pricingTable() } = {}) {
  const rungs = new Map();
  const rungOf = (k) => {
    if (!rungs.has(k)) {
      rungs.set(k, {
        files: 0, requests: 0, gaps: 0, gaps5to60: 0, resumeRewrites: 0,
        byVia: {}, byAlias: new Map(), viewGaps: Object.fromEntries(RUNG_VIEWS.map((v) => [v, 0])),
      });
    }
    return rungs.get(k);
  };
  for (const { result, agentType } of files) {
    const R = rungOf(agentType || NO_META_AGENT_TYPE);
    const rows = ttlRowsOf(result, { kind: 'subagent', agentType });
    const gapByIndex = new Map(gapsOf(result.requests).map((g) => [g.index, g]));
    let counted = false;
    result.requests.forEach((req, i) => {
      const r = rows[i];
      if (!Number.isFinite(r.ts) || r.ts < windowStartMs || r.ts > nowMs || r.duplicate) return;
      const cls = classifyPricing(r.model, price);
      if (!cls.known) return;
      counted = true;
      R.requests += 1;
      if (!R.byAlias.has(cls.alias)) R.byAlias.set(cls.alias, { agg: emptyAgg(), conv: Object.fromEntries(RUNG_VIEWS.map((v) => [v, 0])) });
      const A = R.byAlias.get(cls.alias);
      addRequestToAgg(A.agg, r);
      const g = gapByIndex.get(req.index);
      if (!g) return;
      R.gaps += 1;
      if (g.cause === 'idle-expiry' && isResumeAfterIdle(g)) R.resumeRewrites += 1;
      if (g.band !== '5to60' || g.afterCompaction || g.via === 'compaction') return;
      R.gaps5to60 += 1;
      R.byVia[g.via] = (R.byVia[g.via] || 0) + 1;
      for (const v of ['all', splitViewOf(g.via)]) {
        R.viewGaps[v] += 1;
        A.conv[v] += r.convertedTokens;
      }
    });
    if (counted) R.files += 1;
  }
  const round = (n, d = 4) => Number(n.toFixed(d));
  const out = [];
  for (const key of [...rungs.keys()].sort()) {
    const R = rungs.get(key);
    // cost with 1h converting `conv(alias)` tokens, summed over the rung's models
    const costsFor = (convOf) => {
      let today = 0; let with1h = 0; let conv = 0;
      for (const [alias, A] of R.byAlias) {
        const spec = price.models[alias] || {};
        const p = { in: spec.in ?? 0, out: spec.out ?? 0, readMultiplier: spec.readMultiplier ?? price.defaultReadMultiplier };
        today += costToday(A.agg, p);
        with1h += costWith1h({ ...A.agg, conv: convOf(A) }, p);
        conv += convOf(A);
      }
      return { today, with1h, conv };
    };
    const base = costsFor(() => 0);
    const all = costsFor((A) => A.conv.all);
    const allDeltaPct = all.today > 0 ? ((all.with1h - all.today) / all.today) * 100 : 0;
    const allContribution = base.with1h - all.with1h;
    const baseline = { cost1h: round(base.with1h), netSavingUsd: round(base.today - base.with1h) };
    const views = {
      all: {
        gaps5to60: R.viewGaps.all,
        convMTok: round(all.conv / 1e6, 6),
        costToday: round(all.today),
        cost1h: round(all.with1h),
        netSavingUsd: round(all.today - all.with1h),
        deltaPct: round(allDeltaPct),
        verdict: rungVerdict({ files: R.files, requests: R.requests, viewGaps: R.viewGaps.all, deltaPct: allDeltaPct }),
      },
    };
    for (const v of RUNG_VIEWS.slice(1)) {
      const c = costsFor((A) => A.conv[v]);
      const contribution = base.with1h - c.with1h;
      views[v] = {
        gaps5to60: R.viewGaps[v],
        convMTok: round(c.conv / 1e6, 6),
        contributionUsd: round(contribution),
        sharePct: allContribution > 0 ? round((contribution / allContribution) * 100, 2) : 0,
      };
    }
    const byVia = {};
    for (const k of Object.keys(R.byVia).sort()) byVia[k] = R.byVia[k];
    out.push({
      rung: key,
      models: [...R.byAlias.keys()].sort(),
      sample: { files: R.files, requests: R.requests, gaps: R.gaps, gaps5to60: R.gaps5to60 },
      gaps5to60ByVia: byVia,
      resumeRewrites: R.resumeRewrites,
      baseline,
      views,
    });
  }
  return out;
}

// A readTranscript() result cut down to what resolveCrossFile() and ttlRowsOf() read: the request id, model, start time,
// usage, duplicate flag, the previous-request facts (tool names, last block type) and the flags of the user record
// that led to it. perRungOf() and gapsOf() read the same fields. Repeated strings (model, tool names, block type) are shared, not copied per request.
function slimResult(result, pool) {
  // `pool` hands back one shared copy per distinct value: models, tool-name lists and user-record flag sets repeat across
  // hundreds of thousands of requests and are only ever read.
  const share = (key, make) => { let v = pool.get(key); if (v === undefined) { v = make(); pool.set(key, v); } return v; };
  const requests = (result.requests || []).map((r) => {
    const c = r.connectingUser;
    const names = r.toolUseNames;
    return {
      id: r.id, model: r.model == null ? null : share(`m:${r.model}`, () => r.model), kind: r.kind, index: r.index,
      startTs: r.startTs, usage: r.usage, duplicate: r.duplicate,
      toolUseNames: share(`t:${names.join('\u0000')}`, () => Object.freeze([...names])), lastBlockType: r.lastBlockType,
      connectingUser: c
        ? share(`c:${c.isCompaction}|${c.hasToolResult}|${c.isMeta}|${c.isMessage}|${c.origin}`,
          () => Object.freeze({ isCompaction: c.isCompaction, hasToolResult: c.hasToolResult, isMeta: c.isMeta, isMessage: c.isMessage, origin: c.origin }))
        : null,
      compactionsBefore: r.compactionsBefore, contextTokens: r.contextTokens,
    };
  });
  const compactions = (result.compactions || []).map((c) => ({ key: c.key, duplicate: !!c.duplicate }));
  const f = result.file || {};
  return { file: { path: f.path, firstTs: f.firstTs }, requests, compactions, stats: { crossFileDuplicates: 0 } };
}

export async function computeCacheTtl({
  days = 30,
  now = new Date(),
  transcriptsRoot: root,
  maxFiles = Infinity, // the whole period is read; a caller may cap, and the result then says what the cap left out
  maxBytes = Infinity,
  crossFileDedup = true,
  includeExperiments = false,
  tmp = tmpdir(),
  reader = readTranscript, // injected by tests only: a stand-in that fails on chosen files
} = {}) {
  const nowMs = now.getTime();
  const windowStartMs = nowMs - days * 86400000;
  const rootDir = root || transcriptsRoot();
  const price = pricingTable();

  const discovered = existsSync(rootDir)
    ? discoverFiles(rootDir, { sinceMs: windowStartMs, maxFiles, maxBytes })
    : { main: [], subagent: [], truncated: false, disc: null };
  const { truncated } = discovered;
  // The verdict is not withheld when files were left out: it says which days
  // and how much of the data it rests on. The files are the newest, so the data
  // runs from the oldest file read (its modification day) to now.
  const readMtimes = [...discovered.main, ...discovered.subagent].map((f) => f.mtimeMs);
  const oldestReadMs = readMtimes.length ? Math.min(...readMtimes) : null;
  const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
  const excludedProjects = new Set();
  const keep = (f) => {
    if (includeExperiments || !isExperimentProject(f.project, { tmp })) return true;
    excludedProjects.add(f.project);
    return false;
  };
  const main = discovered.main.filter(keep);
  const subagent = discovered.subagent.filter(keep);

  // --- Subagent requests: the financial analysis --------------------------
  const perModel = new Map(); // alias -> agg
  const perAgentModel = new Map(); // "agentType→alias" -> agg
  const unknownModels = new Map(); // raw model string -> count
  const bandCounts = { lt5: 0, '5to60': 0, gt60: 0, none: 0 };
  const sanity = {
    lt5: { readSum: 0, prefixSum: 0 },
    '5to60': { readSum: 0, prefixSum: 0 },
  };
  const causeCounts = { 'long-tool-call': 0, 'resume-by-lead': 0, unknown: 0, compaction: 0 };
  const toolWaits = [];
  const toolNameCounts = new Map();
  let subagentWrite1hTotal = 0;
  let subagentRequestsScanned = 0;
  // A resumed or forked transcript carries copies of requests another file
  // already holds (lib/transcripts.mjs, rule D4). Summing per file counted
  // each copy again. Every file is read first, then the copies are resolved
  // across all of them: one request per id, owned by the original file, with
  // the max usage over its copies.
  let crossFileDuplicatesSkipped = 0;
  const loaded = [];
  const pool = new Map();
  // A file that could not be read is NOT counted as read: it is listed in notRead and named in the output. The shared line
  // reader (read via readTranscript) reports a file it cannot open by throwing or by setting stats.failed; both count here.
  // A file of blank lines reads fine and is not reported.
  const notRead = [];
  // The largest files are read first, while little else is held, so the peak is not a big file on top of everything kept
  // so far. Results go back in the walk order, so the totals are summed in the same order as ever.
  const jobs = [
    ...subagent.map((f) => ({ f, kind: 'subagent', agentType: f.agentType })),
    ...main.map((f) => ({ f, kind: 'main', agentType: null })),
  ];
  jobs.forEach((j, i) => { j.order = i; });
  const slots = new Array(jobs.length).fill(null);
  const failedJobs = [];
  for (const j of [...jobs].sort((a, b) => (b.f.size || 0) - (a.f.size || 0) || a.order - b.order)) {
    try {
      const result = await reader(j.f.path, { kind: j.kind, agentType: j.agentType });
      if (result && result.stats && result.stats.failed) { failedJobs.push(j); continue; }
      // Only the fields the calculation uses stay in memory (a full read keeps one small row per request).
      slots[j.order] = { result: slimResult(result, pool), mtimeMs: j.f.mtimeMs, kind: j.kind, agentType: j.agentType };
    } catch { failedJobs.push(j); }
  }
  for (const s of slots) if (s) loaded.push(s);
  for (const j of failedJobs.sort((a, b) => a.order - b.order)) notRead.push(j.f);
  const crossFile = crossFileDedup ? resolveCrossFile(loaded) : null;
  const notReadBytes = notRead.reduce((n, f) => n + (f.size || 0), 0);
  // The scope sentence is about what the file and byte caps left out; a file that failed was attempted but is not counted as read.
  const scope = readScope(discovered.disc);
  scope.readFiles -= notRead.length;
  scope.readBytes -= notReadBytes;
  const notReadSentence = notRead.length
    ? `${notRead.length.toLocaleString('en-US')} file${notRead.length === 1 ? '' : 's'} not read: ${notRead.slice(0, 5).map((f) => f.path).join(', ')}${notRead.length > 5 ? `, and ${notRead.length - 5} more` : ''}`
    : '';
  const basis = scope.leftOut && oldestReadMs !== null
    ? `Based on files modified ${dayOf(oldestReadMs)} to ${dayOf(nowMs)} of the last ${days} days (${scope.sentence}${notReadSentence ? `; ${notReadSentence}` : ''}).`
    : (notReadSentence ? `${notReadSentence}.` : '');
  // One file's rows at a time: the rows of every file are never held together.
  function* rowsOf(kind) { for (const l of loaded) if (l.kind === kind) yield ttlRowsOf(l.result, { kind, agentType: l.agentType }); }

  for (const reqs of rowsOf('subagent')) {
    for (const r of reqs) {
      if (!Number.isFinite(r.ts) || r.ts < windowStartMs || r.ts > nowMs) continue;
      if (r.duplicate) { crossFileDuplicatesSkipped += 1; continue; }
      subagentRequestsScanned += 1;

      const cls = classifyPricing(r.model, price);
      if (!cls.known) {
        unknownModels.set(r.model || '(no model)', (unknownModels.get(r.model || '(no model)') || 0) + 1);
        continue; // excluded from every cost total, per spec
      }

      if (r.band) bandCounts[r.band] += 1; else bandCounts.none += 1;
      subagentWrite1hTotal += r.usage.write1h;

      if (r.band === 'lt5' || r.band === '5to60') {
        // The cliff this proves: under a live 5m cache (lt5) a request should
        // come back almost entirely as a READ against the existing cache
        // (read / (read+write) ~= 100%); once the 5m cache has expired
        // (5to60) it should come back almost entirely as a fresh WRITE
        // (~0%). read+write together stand in for "the prefix this request
        // needed", which is exactly what the ratio is checking.
        sanity[r.band].readSum += r.usage.read;
        sanity[r.band].prefixSum += r.usage.read + r.usage.write;
      }

      // Compaction is counted regardless of band — it can land in any of the
      // three, and forces a fresh write in all of them (convertedTokens is
      // already forced to 0 in parseFile). The other causes are meaningful
      // only inside the 5-60min band, where a rewrite is genuinely a TTL
      // question rather than a cold-start or a compaction-forced one.
      if (r.cause?.type === 'compaction') {
        causeCounts.compaction += 1;
      } else if (r.band === '5to60' && r.cause) {
        causeCounts[r.cause.type] = (causeCounts[r.cause.type] || 0) + 1;
        if (r.cause.type === 'long-tool-call') {
          toolWaits.push(r.cause.waitMs);
          for (const t of r.cause.toolNames) toolNameCounts.set(t, (toolNameCounts.get(t) || 0) + 1);
        }
      }

      if (!perModel.has(cls.alias)) perModel.set(cls.alias, emptyAgg());
      addRequestToAgg(perModel.get(cls.alias), r);

      const amKey = `${r.agentType || NO_META_AGENT_TYPE} → ${cls.alias}`;
      if (!perAgentModel.has(amKey)) perAgentModel.set(amKey, emptyAgg());
      addRequestToAgg(perAgentModel.get(amKey), r);
    }
  }

  // --- Main-session requests: confirmatory write-split only ---------------
  let mainWrite5m = 0;
  let mainWrite1h = 0;
  let mainRequestsScanned = 0;
  for (const reqs of rowsOf('main')) {
    for (const r of reqs) {
      if (!Number.isFinite(r.ts) || r.ts < windowStartMs || r.ts > nowMs) continue;
      if (r.duplicate) { crossFileDuplicatesSkipped += 1; continue; }
      mainRequestsScanned += 1;
      mainWrite5m += r.usage.write5m;
      mainWrite1h += r.usage.write1h;
    }
  }

  // --- Roll up model rows ---------------------------------------------------
  const perModelRows = [...perModel.entries()].map(([alias, agg]) => {
    const spec = price.models[alias] || {};
    const p = { in: spec.in ?? 0, out: spec.out ?? 0, readMultiplier: spec.readMultiplier ?? price.defaultReadMultiplier };
    return rowFromAgg(alias, agg, p);
  });
  const perAgentModelRows = [...perAgentModel.entries()].map(([key, agg]) => {
    const alias = key.split(' → ')[1];
    const spec = price.models[alias] || {};
    return rowFromAgg(key, agg, { in: spec.in ?? 0, out: spec.out ?? 0, readMultiplier: spec.readMultiplier ?? price.defaultReadMultiplier });
  });

  // --- Totals -----------------------------------------------------------
  const grand = emptyAgg();
  for (const agg of perModel.values()) {
    grand.requests += agg.requests; grand.band560 += agg.band560;
    grand.input += agg.input; grand.write += agg.write; grand.read += agg.read; grand.output += agg.output; grand.conv += agg.conv;
  }
  let costTodayTotal = 0;
  let cost1hTotal = 0;
  let costOpusFableOnly = 0;
  for (const [alias, agg] of perModel.entries()) {
    const spec = price.models[alias] || {};
    const p = { in: spec.in ?? 0, out: spec.out ?? 0, readMultiplier: spec.readMultiplier ?? price.defaultReadMultiplier };
    const t = costToday(agg, p);
    const w = costWith1h(agg, p);
    costTodayTotal += t;
    cost1hTotal += w;
    const isPremiumTier = /^(opus|fable)/.test(alias);
    costOpusFableOnly += isPremiumTier ? w : t;
  }
  const globalDeltaPct = costTodayTotal > 0 ? ((cost1hTotal - costTodayTotal) / costTodayTotal) * 100 : 0;
  const opusFableDeltaPct = costTodayTotal > 0 ? ((costOpusFableOnly - costTodayTotal) / costTodayTotal) * 100 : 0;

  // --- Sanity check: observed read/prefix ratio per band ------------------
  const sanityOut = {};
  for (const band of ['lt5', '5to60']) {
    const s = sanity[band];
    sanityOut[band] = s.prefixSum > 0 ? (s.readSum / s.prefixSum) * 100 : null;
  }

  // --- Tool-wait percentiles ------------------------------------------------
  const toolWaitPct = percentiles(toolWaits, [10, 50, 90]);
  const topTools = [...toolNameCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);

  // --- Per-rung split (its sample floor also gates the verdict) ------------
  const perRung = perRungOf(loaded.filter((l) => l.kind === 'subagent'), { windowStartMs, nowMs, price });

  // --- Verdict ----------------------------------------------------------
  const { text: verdict, breakEvenByTier } = computeVerdict({
    perModel: perModelRows,
    perAgentModel: perAgentModelRows,
    totals: { costToday: costTodayTotal, deltaPct: globalDeltaPct },
    policy: { opusFableOnlyDeltaPct: opusFableDeltaPct },
    rungSamples: new Map(perRung.map((r) => [r.rung, r.sample])),
  });

  return {
    windowDays: days,
    generatedAt: new Date(nowMs).toISOString(),
    filesScanned: { main: main.length, subagent: subagent.length },
    truncated,
    scope,
    notRead: { files: notRead.length, paths: notRead.map((f) => f.path), sentence: notReadSentence },
    verdictBasis: basis,
    subagentRequestsScanned,
    mainRequestsScanned,
    crossFileDuplicatesSkipped,
    // ids in more than one file, and how many of them the max-over-copies
    // rule changed against keeping the first copy in path order (all-time
    // counts over the files read, not limited to the window).
    crossFile,
    totals: {
      requests: grand.requests,
      band560Requests: grand.band560,
      writeMTok: grand.write / 1e6,
      convMTok: grand.conv / 1e6,
      convOverWritePct: grand.write > 0 ? (grand.conv / grand.write) * 100 : 0,
      costToday: costTodayTotal,
      cost1h: cost1hTotal,
      deltaPct: globalDeltaPct,
    },
    bands: {
      lt5: { count: bandCounts.lt5 },
      '5to60': { count: bandCounts['5to60'] },
      gt60: { count: bandCounts.gt60 },
      firstInFile: bandCounts.none,
    },
    sanity: sanityOut,
    causes: {
      counts: causeCounts,
      toolWaitMsP10: toolWaitPct.p10,
      toolWaitMsP50: toolWaitPct.p50,
      toolWaitMsP90: toolWaitPct.p90,
      topTools,
    },
    perModel: perModelRows,
    perAgentModel: perAgentModelRows,
    unknownModels: [...unknownModels.entries()].map(([model, count]) => ({ model, count })),
    mainSession: {
      requestsScanned: mainRequestsScanned,
      write5mMTok: mainWrite5m / 1e6,
      write1hMTok: mainWrite1h / 1e6,
      write1hSharePct: (mainWrite5m + mainWrite1h) > 0 ? (mainWrite1h / (mainWrite5m + mainWrite1h)) * 100 : null,
    },
    subagentsAlreadyWriting1h: subagentWrite1hTotal > 0,
    subagentWrite1hMTok: subagentWrite1hTotal / 1e6,
    experimentProjects: { included: includeExperiments, excludedProjects: excludedProjects.size },
    rungFloor: { files: MIN_RUNG_FILES, requests: MIN_RUNG_REQUESTS, viewGaps5to60: MIN_RUNG_VIEW_GAPS },
    perRung,
    policy: {
      allFiveMin: costTodayTotal,
      allOneHour: cost1hTotal,
      oneHourOpusFableOnly: costOpusFableOnly,
      allOneHourDeltaPct: globalDeltaPct,
      opusFableOnlyDeltaPct: opusFableDeltaPct,
    },
    breakEvenByTier,
    verdict,
  };
}
