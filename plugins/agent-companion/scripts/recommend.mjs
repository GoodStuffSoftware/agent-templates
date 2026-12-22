#!/usr/bin/env node
// Recommend a model and effort for a task, from the routing table.
//
// The routing table exists so this decision is made once, as data, rather than
// re-derived by taste at every spawn. This is the front door to it: name the
// task type, or give weight/kind/consequence directly, and get back the model,
// the effort, whether a premium warrant is required, and the reviewer that
// should gate it.
//
// Usage:
//   node recommend.mjs --list
//   node recommend.mjs --type debug-root-cause
//   node recommend.mjs --type bounded-feature --consequence critical
//   node recommend.mjs --weight 4 --kind diagnostic
//   node recommend.mjs --type code-review --writer opus/xhigh
//   node recommend.mjs --type code-review --writer opus/xhigh --writer-type novel-design
//     (--writer-type: the writer's task type, only for a reviewerEffortCap exception)
//   node recommend.mjs --type debug-root-cause --explain
//   add --json for machine-readable output
//
// --explain prints the full resolution stack from resolveRoute(): what each
// layer (profile > shipped trial > shipped grid) would give, which layer won
// and why, which floors fired, and the winner's provenance in one line. With
// --json it adds a `route` block carrying the same facts.

import {
  modelTiers, resolveRoute, classifyModel, classifyEffort, rungFor, explainRoute, taskTypeDef, taskTypeNames, ladderVariants, canonicalTaskType, unknownTypeHint,
} from '../hooks/lib/context.mjs';
import { loadAdvisorSummary, windowHintFor } from './lib/cache-advisor.mjs';
import { selfReviewConfig, readSelfReviewBlock } from '../hooks/lib/self-review.mjs';
import { BRIEF_ROLES } from '../hooks/lib/brief-directives.mjs';
import { legsOf } from '../hooks/lib/legs.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const has = (n) => argv.includes(n);
const val = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

const cfg = modelTiers();

if (has('--list')) {
  console.log('Task types (from config/model-tiers.json, then your routing profile\'s local types):\n');
  for (const name of taskTypeNames()) {
    const { def: t, origin } = taskTypeDef(name);
    console.log(`  ${name.padEnd(22)} w=${String(t.weight).padEnd(7)} ${t.kind.padEnd(13)} ${t.consequence.padEnd(9)} ${origin === 'local' ? '(local) ' : ''}${t.summary || ''}`);
  }
  console.log('\nKinds: ' + Object.keys(cfg.taskKinds || {}).join(', '));
  const aliasList = Object.keys(cfg.taskTypeAliases || {}).map((a) => [a, canonicalTaskType(a)]).filter(([, c]) => c && c.via === 'alias');
  if (aliasList.length) console.log('Aliases: ' + aliasList.map(([a, c]) => `${a} -> ${c.name}`).join(', '));
  console.log('Consequence: ' + Object.keys(cfg.consequence || {}).join(', '));
  process.exit(0);
}

// Shipped types first, then the routing profile's user-local types.
// An alias (taskTypeAliases) is another spelling of a type and routes as it.
const typeNameRaw = val('--type');
const canon = typeNameRaw ? canonicalTaskType(typeNameRaw) : null;
const typeName = canon ? canon.name : typeNameRaw;
const aliasOf = canon && canon.via === 'alias' ? typeNameRaw.toLowerCase() : null;
const t = canon ? (taskTypeDef(canon.name)?.def || null) : null;
if (typeNameRaw && !t) {
  console.error(`unknown task type: ${unknownTypeHint(typeNameRaw)} (--list shows the presets)`);
  process.exit(2);
}

// Explicit flags override the preset; the preset fills what is not given.
const weightExplicit = val('--weight') !== undefined;
const kindExplicit = val('--kind') !== undefined;
const consequenceExplicit = val('--consequence') !== undefined;
const explicitWeight = weightExplicit ? Number(val('--weight')) : undefined;
const explicitKind = kindExplicit ? val('--kind') : undefined;
const explicitConsequence = consequenceExplicit ? val('--consequence') : undefined;
let weight = weightExplicit ? explicitWeight : t?.weight;
let kind = kindExplicit ? explicitKind : (t?.kind || 'bounded');
let consequence = consequenceExplicit ? explicitConsequence : (t?.consequence || 'routine');
if (consequence === 'inherit') consequence = 'routine';

const out = { taskType: typeName || null, ...(aliasOf ? { aliasOf } : {}), weight, kind, consequence };
let route = null;

// Reviewer parity: a review is sized to the writer it gates.
if (weight === 'parity') {
  const w = val('--writer');
  if (!w) {
    console.error(`"${typeName}" is sized by parity — pass --writer <model>/<effort> for the change being reviewed`);
    process.exit(2);
  }
  const [wm, we] = String(w).split('/');
  // Same resolver as every other route: reviewer parity is F3, raised to F1
  // on a critical change and capped by F2 (see resolveRoute()).
  route = resolveRoute({
    type: typeName, weight: explicitWeight, kind: explicitKind, consequence: explicitConsequence,
    weightExplicit, kindExplicit, consequenceExplicit, writer: { model: wm, effort: we || '' },
    writerType: val('--writer-type') || null,
  });
  if (!route.model) {
    // F4: an unknown (or unavailable, unreplaced) writer model is never
    // passed straight through as the reviewer's.
    console.error(`cannot size a reviewer for writer "${w}": ${route.rationale}`);
    process.exit(2);
  }
  out.model = route.model;
  out.effort = route.effort;
  // The resolver's own rationale: the writer, then every floor that moved it.
  out.rationale = route.rationale;
} else {
  if (typeof weight !== 'number' || !(weight >= 1 && weight <= 5)) {
    console.error('need --type <task-type> or --weight 1-5 (see --list)');
    process.exit(2);
  }
  // resolveRoute() is the SHARED resolver (hooks/lib/context.mjs): the layer
  // stack profile > shipped ROUTING TRIAL (taskTypesNote) > grid, with the
  // floors applied after whichever layer won. scripts/evaluate.mjs and
  // hooks/spawn-guard.mjs's fit check go through the identical function, so
  // a trial-conforming spawn is judged consistently wherever the table is
  // consulted. An explicit --weight/--kind/--consequence is a deliberate
  // deviation from the preset and skips straight to the grid.
  route = resolveRoute({
    type: typeName, weight: explicitWeight, kind: explicitKind, consequence: explicitConsequence,
    weightExplicit, kindExplicit, consequenceExplicit,
  });
  out.model = route.model;
  out.effort = route.effort;
  out.rationale = route.rationale;
  if (route.trial) out.trial = route.trial;
}

// Ladder rung: the ordered cheapest-to-dearest view of the same (model,
// effort) pair, mapped to a spawnable generic worker definition — because the
// Agent tool has no per-spawn effort parameter, effort is locked to whichever
// definition's frontmatter is used. null when the result is fable (outside
// the ladder by design) or otherwise unmapped.
const rung = out.model !== 'fable' ? rungFor(out.model, out.effort) : null;
if (rung) {
  out.rung = rung.rung;
  out.spawnAgent = rung.agent;
  out.spawnAgentNamespaced = `agent-companion:${rung.agent}`;
}

// Two legs (0.31.54, no Opus writers; config `legs`, hooks/lib/legs.mjs): a type whose route lands on Opus is split into a
// read-only PLAN leg on that route (writes <task>-plan.md, ROLE: other) and a WRITE leg on the config's write rung (the
// writer: ROLE: writer or fixer). Only for the preset as shipped: an explicit --weight/--kind/--consequence is a deliberate
// deviation, and a route that is not on Opus (a routing profile moved it) has no Opus writer to split.
const legsDef = out.taskType && weight !== 'parity' && !weightExplicit && !kindExplicit && !consequenceExplicit ? legsOf(canon.name) : null;
if (legsDef && out.model === 'opus') {
  const wr = rungFor(legsDef.write.model, legsDef.write.effort);
  if (wr) {
    out.legs = {
      plan: {
        model: out.model, effort: out.effort || null, agent: rung ? rung.agent : null,
        spawnAgentNamespaced: rung ? `agent-companion:${rung.agent}` : null, role: 'other', artifact: legsDef.plan.artifact, label: legsDef.plan.label,
      },
      write: {
        model: wr.model, effort: wr.effort || null, agent: wr.agent, spawnAgentNamespaced: `agent-companion:${wr.agent}`, role: 'writer',
      },
    };
  }
}

// UI and browser work: the numbered rungs drop the browser servers (config
// ladderTools), so --browser points at the browser variant instead
// (config ladderVariants). Routing is unchanged: the route is still the
// table's; the variant is the nearest agent that has the browser, on the
// routed model when one exists. A variant's own effort may differ from the
// route's, and the output says so.
if (has('--browser') && out.model !== 'fable') {
  const variants = ladderVariants().filter((v) => v.browser && v.model);
  const pick = variants.find((v) => v.model === out.model) || null;
  out.browser = pick
    ? {
      agent: pick.agent, spawnAgentNamespaced: `agent-companion:${pick.agent}`, model: pick.model, effort: pick.effort,
      matchesRoute: pick.model === out.model && (pick.effort || null) === (out.effort || null),
    }
    : { agent: null, reason: `no browser variant on ${out.model}` };
  if (pick) {
    out.spawnAgent = pick.agent;
    out.spawnAgentNamespaced = `agent-companion:${pick.agent}`;
    out.rung = null;
  }
}

const cls = classifyModel(out.model);
out.premium = cls.premium;
out.warrantRequired = cls.premium;
// The writer's pair: the write leg when the type has legs, else the route. The review is sized to the writer.
const wModel = out.legs ? out.legs.write.model : out.model;
const wEffort = out.legs ? out.legs.write.effort : out.effort;
out.reviewer = {
  model: wModel,
  effort: wEffort ? `>= ${wEffort}` : '(none)',
  note: 'reviewer parity: at least the writer\'s model and effort (effort may exceed, must not drop), raised to F1 on a critical change and capped by F2 (never fable)',
};
// The operator's reviewerEffortCap / reviewerEffortFloor (config; exceptions to
// effort parity) can size a review of this route below or above the writer's
// effort: say so.
if (weight !== 'parity' && wModel && wEffort && wModel !== 'fable') {
  try {
    const pr = resolveRoute({
      type: 'code-review', consequence: out.consequence, consequenceExplicit: true,
      writer: { model: wModel, effort: wEffort }, writerType: typeName || null,
    });
    if (pr.model === wModel && pr.effort && pr.effort !== wEffort) {
      const fa = (pr.floorsApplied || []).map((f) => f.raised || f.capped || '').join(' ');
      const which = /reviewerEffortFloor/.test(fa) ? 'reviewerEffortFloor' : /reviewerEffortCap/.test(fa) ? 'reviewerEffortCap' : 'reviewer floors';
      out.reviewer = {
        model: pr.model,
        effort: pr.effort,
        note: `${which}${which === 'reviewer floors' ? '' : ' (an exception to effort parity)'}: this ${out.consequence} change's review runs at ${pr.model}/${pr.effort}, ${classifyEffort(pr.effort).rank < classifyEffort(wEffort).rank ? 'below' : 'above'} the writer's ${wEffort}`,
      };
    }
  } catch { /* table unreadable: keep the parity note */ }
}

// The single most useful nudge on a premium result: per the procedural-
// discipline finding, a brief that carries the verification checklist often
// closes the gap on the cheaper tier. Ask that before writing a warrant.
if (cls.premium && cls.alias === 'fable') {
  out.tryFirst = 'Before warranting fable: does an opus brief that states a hypothesis before editing and labels claims VERIFIED / REASONED / ASSUMED do the job? Fable prefers whole-file rewrites and over-infers — poor fit for scoped work even when warranted.';
}
if (cls.premium) {
  out.warrantTemplate = `WARRANT: weight ${typeof weight === 'number' ? weight : '<1-5>'} — <why a cheaper tier cannot do this>`;
}

if (route?.cacheTtl) out.cacheTtl = route.cacheTtl; // advisory hint; only a profile row carries one

// ROLE: line (0.31.3, measurement only): the role this task type usually has,
// for the brief's ROLE: line. A suggestion; the spawner changes it when the
// deliverable is a fix, a landing, docs, a lookup or an operation.
const TYPE_ROLE = { 'code-review': 'reviewer', explore: 'lookup', lookup: 'lookup', verify: 'lookup', operate: 'operate' };
if (out.taskType) out.role = BRIEF_ROLES.includes(TYPE_ROLE[out.taskType]) ? TYPE_ROLE[out.taskType] : 'writer';

// Self-review (config selfReview): a writer of a listed type reviews its own
// work, so the lead does not spawn the reviewer printed above unless the brief
// opts out. `protocol` says where the writer reads it: its rung's own body, or
// appended to its brief by the spawn guard (a ladder rung without the block).
try {
  const sr = selfReviewConfig();
  if (out.taskType && sr.types.includes(out.taskType)) {
    // The writer's rung: the write leg when the type has legs (the plan leg is read-only and carries no protocol).
    const writerAgent = out.legs ? out.legs.write.agent : out.spawnAgent;
    let inBody = false;
    if (writerAgent) {
      try {
        const f = fileURLToPath(new URL(`../agents/${writerAgent}.md`, import.meta.url));
        inBody = !!readSelfReviewBlock(readFileSync(f, 'utf8')).block;
      } catch { inBody = false; }
    }
    out.selfReview = {
      protocol: writerAgent ? (inBody ? 'rung' : 'appended') : 'none',
      ...(out.legs ? { writerAgent: `agent-companion:${writerAgent}` } : {}),
      fixRounds: sr.fixRounds,
      optOut: sr.optOut.line,
    };
  }
} catch { /* no self-review line */ }

// Auto-compact window: quoted from the last cache-advisor run (its saved
// summary), never computed here — a transcript replay is far too slow for this
// command. Shown only when a summary exists. Advice: nothing is changed.
const autoCompact = windowHintFor(loadAdvisorSummary(), out.model, { modelId: modelTiers().tiers?.[out.model]?.resolvesTo?.modelId || null });
if (autoCompact) out.autoCompact = autoCompact;
if (route?.layer === 'profile') out.routeLayer = 'profile';

const explain = has('--explain');
if (explain && route) {
  const { layer, profileRevision, source, state, provenance, floorsApplied, skipped, stale, departures, stack } = route;
  out.route = { layer, profileRevision, source, state, provenance, floorsApplied, skipped, stale, departures, stack };
}

if (has('--json')) {
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

const eff = out.effort ? `/${out.effort}` : ' (no effort — this model takes none)';
console.log(out.legs
  ? `recommendation: ${out.model}${eff} plan leg, then ${out.legs.write.model}/${out.legs.write.effort} write leg`
  : `recommendation: ${out.model}${eff}`);
if (out.taskType) console.log(`task type:      ${out.taskType}`);
if (out.aliasOf) console.log(`type ${out.aliasOf} is an alias of ${out.taskType}`);
if (out.role && !out.legs) console.log(`brief lines:    TYPE: ${out.taskType} + ROLE: ${out.role} (one of ${BRIEF_ROLES.join('/')}: what the main deliverable is; fixer, lander, docs when it is that. Tags the spawn for usage measurement only)`);
console.log(`inputs:         weight=${out.weight} kind=${out.kind} consequence=${out.consequence}`);
console.log(`why:            ${out.rationale}`);
console.log('budget:         a brief may carry BUDGET: N% (an allowance of N% of the weekly plan limit that the agent plans against; it gets a notice at 80% and 100% and is never stopped. BUDGET: <n> is a separate tool-call estimate, not a limit)');
if (out.browser) {
  const b = out.browser;
  if (b.agent) {
    console.log(`spawn as:       subagent_type: "${b.spawnAgentNamespaced}"  (browser variant, ${b.model}/${b.effort}; the numbered rungs have no browser)`);
    if (!b.matchesRoute) console.log(`browser note:   the route is ${out.model}${out.effort ? '/' + out.effort : ''} but ${b.agent} is ${b.model}/${b.effort}: for heavier work put the logic on that rung and the browser check on ${b.agent}, or drive the browser from the lead`);
  } else {
    console.log(`spawn as:       no browser variant for this route (${b.reason}) - drive the browser from the lead, or split the work and give the browser check to a variant`);
  }
} else if (out.legs) {
  const L = out.legs;
  console.log(`plan leg:       ${L.plan.spawnAgentNamespaced} (${L.plan.model}/${L.plan.effort}), read-only, writes ${L.plan.artifact}; brief TYPE: ${out.taskType} + ROLE: ${L.plan.role}; API form: api-worker.mjs run --mode plan --plan-file ${L.plan.artifact} ...`);
  console.log(`write leg:      ${L.write.spawnAgentNamespaced} (${L.write.model}/${L.write.effort}), works from that plan; brief TYPE: ${out.taskType} + ROLE: ${L.write.role} (fixer for a fix); API form: api-worker.mjs run --mode write ...`);
  console.log('                UI or browser work: add --browser (the numbered rungs have no browser tools)');
} else if (out.spawnAgentNamespaced) {
  console.log(`spawn as:       subagent_type: "${out.spawnAgentNamespaced}"  (ladder rung ${out.rung}/10)`);
  console.log('                UI or browser work: add --browser (the numbered rungs have no browser tools)');
} else if (out.model !== 'fable') {
  console.log(`spawn as:       no ladder rung mapped for ${out.model}${out.effort ? '/' + out.effort : ''} — spawn with model="${out.model}"${out.effort ? ` and an agent definition carrying effort: ${out.effort}` : ''}`);
}
console.log(`reviewer:       ${out.reviewer.model} at effort ${out.reviewer.effort}`);
if (out.selfReview) {
  const s = out.selfReview;
  console.log(s.protocol === 'none'
    ? `self-review:    none — no ladder rung for this route carries or can take the protocol; the lead spawns the reviewer above`
    : `self-review:    the writer spawns that reviewer itself (protocol ${s.protocol === 'rung' ? `in ${s.writerAgent || out.spawnAgentNamespaced}'s body` : 'appended to its brief by the spawn guard'}), ` +
      `runs ${s.fixRounds === 1 ? 'one fix round' : `${s.fixRounds} fix round(s)`}, returns the verdict and lands its own work; the lead does not spawn a reviewer unless the brief carries \`${s.optOut}\``);
}
if (route?.layer === 'profile') console.log(`route layer:    your routing profile (rev ${route.profileRevision}) — /ac routing why ${out.taskType} explains it`);
if (route?.cacheTtl) console.log(`cache TTL hint: ${route.cacheTtl} (advisory, from your routing profile; no guard enforces it)`);
if (out.autoCompact) {
  const a = out.autoCompact;
  const K = (x) => `${Math.round(x / 1000)}K`;
  const ageDays = (Date.now() - Date.parse(a.generatedAt)) / 86400000;
  const parts = [];
  if (a.window) parts.push(`${a.model} breaks even at ${K(a.window)}${a.band5 ? ` (within 5%: ${K(a.band5[0])}-${K(a.band5[1])})` : ''}`);
  if (a.global) parts.push(`one setting for your model mix: ${K(a.global)} (/autocompact ${Math.round(a.global / 1000)}k)`);
  parts.push(a.configured ? `yours: ${K(a.configured)}` : `yours: unset${a.configuredIgnored ? ' (a value you set is IGNORED by Claude Code: run scripts/cache-advisor.mjs)' : ''}`);
  const basis = a.truncated
    ? `PARTIAL read, ${a.filesRead ?? '?'} of ${a.filesFound ?? '?'} files`
    : `full ${a.windowDays ?? '?'}d read`;
  console.log(`auto-compact:   ${parts.join('; ')} — advice from cache-advisor on ${String(a.generatedAt).slice(0, 10)} (${basis})`
    + `${ageDays > 14 ? `, ${Math.floor(ageDays)} days old: run scripts/cache-advisor.mjs again` : ''}`);
}
if (out.trial) {
  console.log(`\nROUTING TRIAL — this type's output is a benchmark override, not the plain grid:`);
  console.log(`  trial window:  ${out.trial.trialSince} -> review by ${out.trial.reviewBy}`);
  console.log(`  grid would say: ${out.trial.gridResolution}`);
  if (out.trial.overridesKindDelta) console.log(`  explicitly overrides the kind's effort delta (see rationale above)`);
  if (out.trial.evidence?.source) console.log(`  evidence:      ${out.trial.evidence.source} (${out.trial.evidence.date || 'undated'})`);
}
if (out.warrantRequired) {
  console.log(`\nPREMIUM TIER — a warrant is required on the spawn brief${out.legs ? ' of the plan leg' : ''}:`);
  console.log(`  ${out.warrantTemplate}`);
}
if (out.tryFirst) console.log(`\ntry first:      ${out.tryFirst}`);
if (explain && route) {
  console.log('\nEXPLAIN — how this was resolved:');
  for (const line of explainRoute(route)) console.log(`  ${line}`);
}
