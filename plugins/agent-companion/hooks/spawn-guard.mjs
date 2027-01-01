// Features 2 + 3 — Premium fan-out cap and warrant, on the Agent tool — and
// best fit: the routing table applied at the spawn, in both directions.
//
// Fable is deliberately NOT banned. The lesson from the four-Fable incident is
// that nobody CHOSE Fable four times — subagents inherit the lead's model when
// nothing specifies one, so the default did the choosing. This guard therefore
// targets what was actually missing: a stated justification, a ceiling on how
// many run at once, and — when the brief declares a weight — the table's own
// answer, filled in where the spawn left the model blank and enforced where
// the spawn named a premium tier its own declared weight does not support.
//
// SPAWNING RULE (operator-approved 2026-09-23) — this hook implements rules 1
// and 2; rule 3 (resolved-model verification) lives in the audit, since it
// needs the SPAWNED agent's own transcript, which does not exist yet at
// PreToolUse time:
//   1. Every spawn names a definition that states BOTH model and effort (a
//      ladder ac-* def or a project def). A spawn with no model, or a
//      definition with no effort, inherits the lead's model and effort and
//      counts as a violation.
//   2. Build check before opus-tier work: if the SESSION's Claude Code build
//      is below aliasResolution.minClaudeCodeVersion, restart the session
//      before spawning; don't pin around it.
// This hook WARNS, never blocks, on either rule — a false block stops
// legitimate work; these are detection, not enforcement. The one opt-in
// exception is `inherit_guard: block`, which denies the rule-1 shape at its
// worst: model AND effort both inherited from a premium-tier lead, with no
// TYPE the table knows and no WEIGHT line (default "warn": the note only).
//
// SELF-REVIEW (operator request 2026-09-28; config `selfReview`, protocol text
// generated into the rung by scripts/routing-table.mjs, lib/self-review.mjs):
//   - a parity-sized review spawned by a SUBAGENT with no WRITER line is sized
//     to the caller's own definition (agent_type -> its model/effort), in a
//     note; a built-in or missing caller type, or a caller seen running a
//     different model than its definition, infers nothing;
//   - reviewers never spawn reviewers: such a review is DENIED when the
//     caller's own spawn row (agent_id -> sidecar toolUseId -> row tool_use_id)
//     is itself a parity review. Positive match only: anything unknown allows
//     (`review_recursion_guard`, default on);
//   - a self-reviewing writer's review: a WRITER line below the writer's own
//     pair gets a note, and a critical writer TYPE floors it by F1;
//   - a self-reviewing TYPE on a ladder rung without the protocol gets it
//     appended to the brief; on a built-in type, a note.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { passthrough, deny, readStdin, opt } from './lib/context.mjs';
import { holdDenyMessage } from './lib/release-watch-state.mjs';

import { readSpawnBrief } from './lib/sg-brief.mjs';
import { resolveSpawnRoute } from './lib/sg-route.mjs';
import { autofillAndModelNotes } from './lib/sg-autofill.mjs';
import { memoryAndShapeGates } from './lib/sg-gates.mjs';
import { fitAndParity } from './lib/sg-fit.mjs';
import { projectRouteAndSelfReview, selfReviewHoldout } from './lib/sg-review-plan.mjs';
import { writeSpawnRow } from './lib/sg-telemetry.mjs';
import { hardDenials } from './lib/sg-deny.mjs';
import { reviewRoundGuard } from './lib/sg-review-rounds.mjs';
import { finishSpawn } from './lib/sg-finish.mjs';
import { routeReview, notePendingRouted } from './lib/sg-review-route.mjs';
import { allowWith } from './lib/sg-helpers.mjs';
import { writeOpusWriterRow } from './lib/opus-writer.mjs';

// The recommender and the setup SKILL.md as paths a worker can use from any directory: the guard's
// messages reach subagents (a worker spawning its reviewer), whose cwd is the
// project, so a bare `scripts/recommend.mjs` would not resolve.
const SETUP_SKILL_FILE = (() => {
  try { return join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'setup', 'SKILL.md').replace(/\\/g, '/'); } catch { return 'skills/setup/SKILL.md'; }
})();
const RECOMMEND_CMD = (() => {
  try { return 'node "' + join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'recommend.mjs').replace(/\\/g, '/') + '"'; } catch { return 'node scripts/recommend.mjs'; }
})();

try {
  { const held = holdDenyMessage('starting a new agent'); if (held) deny(holdDenyMessage('starting a new agent', readStdin()) || held); } // post-release hold (lib/release-watch-state.mjs)
  const readSpawnBriefOut = readSpawnBrief();
  const {
    p, input, sid, opusRw, declared, isLadderSpawn, fromDef, trulyInherited, pin, pinned, pinModelOverridden,
    pinReplacedNote, isCanary, brief, decls, warrantDeclared, weightLineExplicit, weightWasDeclared,
    kindWasDeclared, consequenceWasDeclared, declaredTypeRaw, declaredType, declaredRole, roleInserted,
    silentFixes, typeRequiredMode, typeReqIsRung, typeRequiredMissing, roleNudge, typeIsParity, writerRaw,
  } = readSpawnBriefOut;
  let {
    def, model, declaredWeight, declaredKind, declaredConsequence, typeWeight, writer, writerProblem,
  } = readSpawnBriefOut;
  const resolveSpawnRouteOut = resolveSpawnRoute({
    p, sid, isCanary, brief, decls, typeIsParity, writer, consequenceWasDeclared, declaredConsequence,
    weightWasDeclared, typeWeight, declaredType, declaredWeight, declaredKind, weightLineExplicit,
    kindWasDeclared, writerProblem, model,
  });
  const {
    subagentCaller, callerModel, callerEffort, leadLive, callerObserved, callerDeclaredType, fitOn,
    parityRoute, writerPartial, parityFloorLabel, routeLabel, routeLayerNote, routingKnown,
  } = resolveSpawnRouteOut;
  let {
    writerInferred, writerInferProblem, callerRow, consequenceFromCaller, route, parityYardstick, parityFloor,
    spawnAlias, routeMatchesModel, isPremiumForSpawn,
  } = resolveSpawnRouteOut;
  ({ writer, declaredConsequence, declaredWeight, declaredKind, writerProblem } = resolveSpawnRouteOut);
  const autofillAndModelNotesOut = await autofillAndModelNotes({
    sid, brief, fitOn, trulyInherited, route, isLadderSpawn, writerPartial, pinned, model, input, p, def,
    callerModel, declared, callerEffort, declaredType, routeLabel, writerRaw, typeIsParity, writerProblem,
    typeWeight, weightWasDeclared, RECOMMEND_CMD, SETUP_SKILL_FILE,
  });
  const {
    loadedAtMs, neededTools, browserVariants, browserVariantFor, rewriteModule, modelTakesEffort, callerAlias,
    noEffortStatedNote, leadLabel, missingModelNote, inheritBlock,
  } = autofillAndModelNotesOut;
  let {
    autofilled, updatedInput, ladderRewrite, autofillAdvisory, rewriteState, buildFloorNote,
  } = autofillAndModelNotesOut;
  ({ model, def } = autofillAndModelNotesOut);
  // No Opus writers (lib/opus-writer.mjs, applied in readSpawnBrief): carry the silent rewrite into the one updatedInput this hook emits.
  if (opusRw) {
    if (!updatedInput) updatedInput = { ...input };
    if (opusRw.ladderRewrite && !ladderRewrite) ladderRewrite = opusRw.ladderRewrite;
  }
  const memoryAndShapeGatesOut = memoryAndShapeGates({
    brief, p, input, subagentCaller, model, silentFixes, updatedInput, declaredType, sid,
  });
  const {
    gate1Applicable, gate1Exempt, gate1Mode, gate2Fired, gate4Applicable, gate3Fired, gateMessage,
  } = memoryAndShapeGatesOut;
  let {
    selfReviewSuffix, gate1Action, gate4Action, namegateName,
  } = memoryAndShapeGatesOut;
  ({ updatedInput } = memoryAndShapeGatesOut);
  const fitAndParityOut = fitAndParity({
    declaredWeight, typeIsParity, weightLineExplicit, fitOn, model, autofilled, route, def, declaredKind,
    declaredConsequence, parityRoute, parityFloor, decls, typeReqIsRung, pinned, rewriteState, sid, p,
    loadedAtMs, input, updatedInput, ladderRewrite, spawnAlias, routeMatchesModel, isPremiumForSpawn,
    silentFixes, fromDef, declared, parityYardstick, writer, routeLabel, modelTakesEffort, callerEffort,
    writerProblem, writerRaw, writerInferred, writerInferProblem, declaredType, callerDeclaredType,
    subagentCaller, callerObserved, declaredRole,
  });
  const {
    premiumDeclared, routed, capCounts, parityRungName, writerNote, writerInferredNote, writerInferNote,
    parityNoWriter, parityNoWriterNote, recursionDeny, reviewBySubagent, selfReviewSpawn,
  } = fitAndParityOut;
  let {
    fit, fitBeforeFix, parityNote, parityInheritedEffort, writerEffortNote, srCfg, writerBelowCallerNote,
  } = fitAndParityOut;
  ({ updatedInput, ladderRewrite, def, model, spawnAlias, isPremiumForSpawn } = fitAndParityOut);
  const { fitRoute, lookupRouted } = fitAndParityOut;
  const projectRouteAndSelfReviewOut = projectRouteAndSelfReview({
    pin, fromDef, spawnAlias, route, parityYardstick, declaredType, decls, model, updatedInput, input,
    typeIsParity, srCfg, brief, ladderRewrite, def, pinned, consequenceWasDeclared, declaredConsequence,
    callerEffort, selfReviewSuffix, p, silentFixes, declaredRole,
  });
  let {
    projectRoutePlan, selfReviewExpected, selfReviewNote, selfReviewInjected,
  } = projectRouteAndSelfReviewOut;
  ({ model, updatedInput, selfReviewSuffix, def } = projectRouteAndSelfReviewOut);
  // Switch (0.35.0, holdout-switchable): self_review_parity=false drops the appended protocol suffix, and only that: it acts only when
  // the protocol was injected (a rung without it built in). Then the writer carries no protocol, so selfReviewExpected is false (the lead
  // reviews it, the 'plain' tier clause). A rung whose agent file carries the protocol (ac-sonnet-high and up) is NOT affected: its
  // suffix is the reviewer-rung note (effort floor and cap, critical rung), which is not the protocol.
  if (selfReviewInjected && !opt('self_review_parity', true)) { selfReviewSuffix = ''; selfReviewInjected = false; selfReviewExpected = false; }
  // Self-review hold-out (self_review_holdout_rate): after the parity switch, so the arm reflects what the writer really gets.
  const srHoldout = selfReviewHoldout({ sid, p, input, brief, declaredType, declaredRole, declaredConsequence, selfReviewExpected, srCfg });
  if (srHoldout) selfReviewSuffix += srHoldout.suffix;
  // API review routing (api_review_route; lib/sg-review-route.mjs): decided BEFORE the spawn row so the row carries route and
  // route_reason, applied AFTER hardDenials so a denied spawn is never rewritten. A foreground-block spawn is not routed.
  const reviewRoute = gate1Action === 'block' ? null : await routeReview({
    typeIsParity, declaredType, brief, decls, p, input, subagentCaller, model, isCanary, sid, recursionDeny,
    callerDeclaredType, updatedInput,
  });
  // An unknown `API: target=` name in the brief: the spawn still runs (plan subagent); the lead is told through the allow's additionalContext.
  let roleNudgeOut = reviewRoute && reviewRoute.notice ? [roleNudge, reviewRoute.notice].filter((x) => typeof x === 'string' && x.trim()).join('\n\n') : roleNudge;
  writeSpawnRow({
    reviewRoute,
    isCanary, input, model, def, callerEffort, sid, leadLive, p, loadedAtMs, ladderRewrite, declared, fromDef,
    autofilled, trulyInherited, namegateName, subagentCaller, callerModel, declaredWeight, declaredKind,
    declaredConsequence, declaredTypeRaw, declaredType, declaredRole, route, fit, routeLabel,
    parityFloorLabel, routed, writer, writerInferred, selfReviewSpawn, reviewBySubagent, selfReviewExpected,
    selfReviewInjected, pinned, pin, pinModelOverridden, callerRow, callerDeclaredType, consequenceFromCaller,
    silentFixes, fitBeforeFix, gate1Mode, gate1Applicable, gate1Exempt, gate1Action, gate2Fired,
    gate3Fired, gate4Applicable, gate4Action, fitRoute, lookupRouted, srHoldout,
  });
  hardDenials({
    gate1Action, p, input, typeRequiredMissing, typeRequiredMode, subagentCaller, inheritBlock, callerAlias,
    declaredType, leadLabel, recursionDeny, callerDeclaredType, RECOMMEND_CMD,
  });
  // One review per change (review_round_guard; lib/sg-review-rounds.mjs): a subagent's second review of a change, a fix round's review
  // and the lead's repeat review of one change are denied (or noted in warn mode). The count is written by allowWith, when the spawn really goes through.
  const reviewRound = reviewRoundGuard({
    isReview: typeIsParity || declaredRole === 'reviewer', isCanary, p, input, brief, subagentCaller, callerRow, sid,
    apiRetry: !!reviewRoute && (reviewRoute.retry === true || (reviewRoute.route === 'subagent' && reviewRoute.route_reason === 'caller-no')),
  });
  if (reviewRound.note) roleNudgeOut = [roleNudgeOut, reviewRound.note].filter((x) => typeof x === 'string' && x.trim()).join('\n\n');
  if (opusRw) writeOpusWriterRow(opusRw.record);
  // A review routed to the API credits runs as an ac-haiku call of the API runner: nothing else is appended to its prompt.
  if (reviewRoute && reviewRoute.updatedInput) {
    await notePendingRouted({ input, sid, isCanary, rewriteState, rewriteModule });
    allowWith(null, reviewRoute.updatedInput);
  }
  // The Opus-writer rewrite is silent: the fit note judges the spawn against the table's row for its TYPE (an opus row), which the
  // rewrite just left on purpose, so it is not said (it stays in the spawn row, fit). The self-review note is NOT dropped: it is about
  // the agent type that will run (a model-only rewrite of general-purpose or a project agent still has no protocol), so the lead still
  // hears that it must review that writer.
  if (opusRw) fit = null;
  await finishSpawn({
    selfReviewSuffix, input, isCanary, sid, ladderRewrite, declaredType, declaredRole, declaredTypeRaw, decls,
    brief, roleInserted, parityRoute, writer, writerInferred, declaredWeight,
    autofilled, model, routeLabel, routeLayerNote, route, autofillAdvisory, fit, def, parityFloorLabel,
    parityNote, typeReqIsRung, isPremiumForSpawn, pinned, spawnAlias, browserVariants, isLadderSpawn,
    neededTools, browserVariantFor, missingModelNote, parityNoWriter, writerInferNote, parityNoWriterNote,
    writerNote, writerInferredNote, writerEffortNote, selfReviewNote, writerBelowCallerNote, gateMessage,
    parityInheritedEffort, noEffortStatedNote, buildFloorNote, pinReplacedNote, projectRoutePlan, p,
    subagentCaller, pin, updatedInput, roleNudge: roleNudgeOut, premiumDeclared, declaredKind, declaredConsequence,
    warrantDeclared, routingKnown, typeWeight, capCounts, parityRungName, rewriteState, rewriteModule,
    RECOMMEND_CMD, selfReviewExpected,
  });
} catch {
  passthrough(); // never break a session
}
