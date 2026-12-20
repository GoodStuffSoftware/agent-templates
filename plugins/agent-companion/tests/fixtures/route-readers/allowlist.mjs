// Every line of plugin code, outside resolveRoute()'s own body, allowed to
// contain the token "override" (any case) — each one looked at and found NOT
// to read taskTypes.<type>.override: prose in comments, the operator
// override FILE, *_OVERRIDE environment variables, brevity/rules overrides,
// the trial's `overridesKindDelta` flag read from resolveRoute()'s stack
// metadata, and benchmark task text. See scan.mjs.
//
// Keyed by file and the line's normalised text (trimmed, whitespace
// collapsed), matched as a multiset — never by line number, so an unrelated
// edit elsewhere in a file never trips it. Adding, rewording or removing a
// listed line means editing its entry here, in the same change. If the new
// line READS a task type's trial, it does not belong here: go through
// resolveRoute() (its stack carries the trial entry and metadata).
export const ALLOWED = {
  "bench/estimate.mjs": [
    "// on this machine. Override via estimateRun()'s `overheadFactor`.",
  ],
  "bench/evidence-family.mjs": [
    "// family` override applied to any task with no declaration of its own",
    "// (bench/runner.mjs's `withEvidenceFamilyOverride()` -- an external",
  ],
  "bench/runner.mjs": [
    "// overrides). See docs/BENCHMARK.md \"Parallel runs\".",
    "// (see the fallback after the loop) -- see withEvidenceFamilyOverride().",
    "// override against the known-label registry BEFORE any cell/task loop runs",
    "export function checkEvidenceFamilyOverridePreflight(fine) {",
    "// FS2 fix: applies the run-wide evidence-family override to a task that",
    "export function withEvidenceFamilyOverride(task, override) {",
    "if (!override) return task;",
    "return { ...task, evidenceFamily: override };",
    "evidenceFamilyOverride = null,",
    // FS8 fix (2026-09-24 round-2 family-split review): runOne()/harnessErrorRow()
    // now also load and pass the local evidence-family mapping into this same
    // call -- the two lines below replace the pre-FS8 text (without
    // `, localMapping,`), one for each call site.
    "// declared evidenceFamily and no CLI/env override still gets the",
    "// brand-new row; task.evidenceFamily/override > local mapping > built-in",
    "taskId, task: withEvidenceFamilyOverride(task, evidenceFamilyOverride), taskFamilyOf, localMapping,",
    "taskId, task: withEvidenceFamilyOverride(task, evidenceFamilyOverride), taskFamilyOf, localMapping,",
    "cellId, cell, taskId, task, rep, error, cliVersion, evidenceFamilyOverride = null,",
    "// override would otherwise misclassify (pre-FS3) or abort mid-batch",
    "const evidenceFamilyOverride = checkEvidenceFamilyOverridePreflight(args.evidenceFamily);",
    "cellId, cell, taskId, task, rep, outDir, answersDir, isolateHome: args.isolateHome, evidenceFamilyOverride,",
    "JSON.stringify(harnessErrorRow({ cellId, cell, taskId, task, rep, error: e, evidenceFamilyOverride })) + \"\\n\",",
  ],
  "bench/tasks/common.mjs": [
    "// overrides either.",
  ],
  "bench/tasks/hard-instruction-logic.mjs": [
    "lines.push(\"11. Precedence: for records with CATEGORY = test AND owner exactly unassigned, do NOT add \" + bq(\"needs-owner\") + \" (this overrides rule 8) -- except see rule 12.\");",
    "lines.push(\"12. Precedence: rule 11's exemption is itself cancelled when the record is ACTIVE (as defined in rule 4). That is: a record with CATEGORY = test, owner exactly unassigned, AND ACTIVE = true DOES get the \" + bq(\"needs-owner\") + \" flag after all (this overrides rule 11, which overrides rule 8).\");",
    "lines.push(\"14. If a record is hot (rule 13), add the flag \" + bq(\"hot\") + \" to it -- except a record with CATEGORY = doc NEVER gets the \" + bq(\"hot\") + \" flag, no matter how high its SCORE is (this overrides rule 13 for doc records).\");",
  ],
  "bench/tasks/instruction-logic.mjs": [
    "lines.push(\"7. Precedence: for records with CATEGORY = test, the \" + bq(\"large\") + \" flag from rules 4 and 5 never applies, even if the record has more than 200 lines. Rule 7 overrides rules 4 and 5 for test-category records.\");",
  ],
  "bench/tasks/real-opt-fallback.mjs": [
    "// AGENT_COMPANION_HOME_OVERRIDE sandboxing, never touches the real machine's",
  ],
  "hooks/hold-message.mjs": [
    // The no-hold fast path: this line only locates release-hold.json (the *_OVERRIDE env var is the sandbox home, not a task type's trial).
    // It must not go through lib/context.mjs: importing that would defeat the exit-before-loading-anything path when no hold is active.
    "const holdFilePath = () => join(process.env.AGENT_COMPANION_STATE_DIR || join(process.env.CLAUDE_CONFIG_DIR || join(process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude'), 'agent-companion'), 'state', 'release-hold.json');",
  ],
  "hooks/lib/brevity.mjs": [
    "// directions, before the global override, before the plugin option default.",
    "// hand-edited config with a mistake in it degrades to \"no override\" for that",
  ],
  "hooks/lib/context.mjs": [
    "const h = holdoutOverride(key);",
    "// holdout_override_explicit (that listing is the consent). An empty string reads as unset, so it is a default.",
    "// feature is listed in holdout_override_explicit. Eligible sessions are in arm 'holdout' (hash below holdout_rate,",
    "// the override applies) or arm 'control' (nothing changes); ineligible sessions are neither.",
    "let _holdoutSid = null; // test seam: overrides the hook payload's session id",
    "let _holdoutAssign = null; // { sid, features: Map(feature -> { arm, base, mode }), override: Set }",
    "const override = new Set(listOption(resolveOptionBase('holdout_override_explicit').raw));",
    "if (explicit && !override.has(e.id)) continue; // the operator's own setting, no consent",
    "_holdoutAssign = { sid, features, override };",
    "function holdoutOverride(key) {",
    "return { feature: entry.id, raw: change.mode, consented: a.override.has(entry.id) };",
    "// The override merges BY ALIAS, so adding one model does not require",
    "// The operator override lives under the durable state root (stateRoot()) so",
    "// location under dataDir() is still honoured as a fallback so an override",
    "try { over = JSON.parse(readFileSync(join(dataDir(), 'model-tiers.json'), 'utf8')); } catch { /* no override: expected */ }",
    "} catch { /* bad regex in an override: skip it, fail open */ }",
    "// NOTHING ELSE reads `taskTypes.<type>.override` (tests/route-readers.test.mjs",
    "// 2. trial — the shipped ROUTING TRIAL (`taskTypes.<type>.override`).",
    "// trial override returned before effortFor() ran, so no consequence floor",
    "`${p.overridesKindDelta ? ', overrides the kind delta' : ''}${ev}`;",
    "// a test can set the override env vars per-test and get an isolated tree.",
    "return process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir();",
    "// transcript-harvest/, the legacy model-tiers.json override location). Durable",
    "// shipped TRIAL override* may waive it with waivesFloor: \"elevated\",",
    "// honoured ONLY when the row's/override's source is operator-observed",
    "// integration's trial override carries this waiver (opus/medium,",
  ],
  // 0.36.4: the in-flight marker directory. It must not import lib/context.mjs (dispatch-run.mjs loads before the reply is printed; a test pins that), so it repeats stateRootPath()'s lookup, as the release-hold line above does. It relocates state, no task type's trial.
  // The state root now lives in dispatch-state.mjs (dispatch-run.mjs and notice-gate.mjs import it); notice-gate.mjs also finds the settings folder for the notice_hold option without context.mjs. Both only locate files, no task type's trial.
  "hooks/lib/dispatch-state.mjs": [
    "return env.AGENT_COMPANION_STATE_DIR || join(env.CLAUDE_CONFIG_DIR || join(env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude'), 'agent-companion');",
  ],
  "hooks/lib/notice-gate.mjs": [
    "const dir = env.CLAUDE_CONFIG_DIR || join(env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude');",
  ],
  "hooks/lib/memory-index.mjs": [
    "// itself honours AGENT_COMPANION_HOME_OVERRIDE/CLAUDE_CONFIG_DIR — this used",
    "// memory files even with the override set.",
    "// silently override the 2000-char default, hitting 0 on the very first",
  ],
  "hooks/lib/push-delete-guard.mjs": [
    "const home = env.CLAUDE_CONFIG_DIR || join(env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude');",
  ],
  "hooks/lib/rules.mjs": [
    "// the operator's file overrides or disables any of them by id, or adds their",
    "// accepts as a valid override. New (non-builtin) rules are written in full.",
    "// main thread: file `global` override, then the plugin's `brevity` option.",
  ],
  "hooks/lib/state-sync.mjs": [
    "// model-tiers.json (operator override): most-recently-modified source, and",
  ],
  "hooks/self-update.mjs": [
    "return process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir();",
    "return process.env.AGENT_COMPANION_INSTALLED_PLUGINS_OVERRIDE",
    "// Same AGENT_COMPANION_HOME_OVERRIDE covers these two — a test fixture is one",
  ],
  "hooks/lib/sg-brief.mjs": [
    "// Model resolution order is: env override -> spawn parameter -> the agent's",
    "// and its routing-trial override entirely, fell back to the plain grid,",
    "// explicit TYPE (with its trial override) > a real WEIGHT: line >",
    "// the only place a benchmark-backed ROUTING TRIAL override attaches.",
    "// type's own weight/kind/consequence preset AND its override, same as",
    "// a deliberate deviation and bypasses the override when its value DEPARTS",
  ],
  "hooks/lib/sg-finish.mjs": [
    "// were wanted. Global switch, per-agent override in either direction,",
  ],
  "hooks/lib/sg-fit.mjs": [
    "// against it directly instead of recomputing an override-blind",
  ],
  "hooks/lib/sg-telemetry.mjs": [
    "rung_override: !!(fit && fit.statedRung),",
    "fit_trial: route?.trial ? true : false, // true when the fit judgement used a ROUTING TRIAL override, not the plain grid",
  ],
  // FS9 fix (2026-09-24 round-2 family-split review, HIGH): scripts/benchmark.mjs
  // (the gated entry point) gained its own --evidence-family flag/env
  // override, threaded through buildEstimatePlan()/runGlobalPool() the same
  // way bench/runner.mjs's own direct CLI already does -- none of this reads
  // taskTypes.<type>.override; it is bench/evidence-family.mjs's own,
  // unrelated real/synthetic classification override.
  "scripts/benchmark.mjs": [
    "checkEvidenceFamilyOverridePreflight, withEvidenceFamilyOverride, loadLocalEvidenceFamilyMapping,",
    "// FS9 fix (2026-09-24 round-2 family-split review, HIGH): `evidenceFamilyOverride`",
    "// task with no evidenceFamily of its own -- see withEvidenceFamilyOverride())",
    "cellIds, taskIds, tasksMap, reps, evidenceFamilyOverride = null, localMapping = null,",
    "taskId, task: withEvidenceFamilyOverride(task, evidenceFamilyOverride), taskFamilyOf, localMapping,",
    "cellId, cell, taskId: run.taskId, task, rep: run.rep, error: e, evidenceFamilyOverride: args.evidenceFamily,",
    "// FS9 fix: threads --evidence-family/the env override into the",
    "evidenceFamilyOverride: args.evidenceFamily,",
    "cellId, cell, taskId: run.taskId, task, rep: run.rep, error: e, evidenceFamilyOverride: args.evidenceFamily,",
    "let evidenceFamilyOverride;",
    "evidenceFamilyOverride = checkEvidenceFamilyOverridePreflight(args.evidenceFamily);",
    "cellIds: cellsToRun, taskIds, tasksMap, reps: args.reps, evidenceFamilyOverride, localMapping,",
    "cellIds: cellsToRun, taskIds, tasksMap, reps: args.reps, evidenceFamilyOverride, localMapping,",
  ],
  "scripts/brevity.mjs": [
    "// decided (per-agent beats the runtime global override, which beats the",
    "// node brevity.mjs default clear the runtime global override",
    "// node brevity.mjs clear --agent <type> drop that agent's override",
    "`brevity: runtime global override cleared; falling back to the plugin option ` +",
    "? `brevity: cleared the override for \"${agentType}\".`",
    ": `brevity: \"${agentType}\" had no override to clear.`,",
    "globalOverride: cfg.global,",
    "console.log(`runtime global override: ${out.globalOverride ?? '(not set)'}`);",
    "console.log('per-agent overrides:');",
    "console.log('per-agent overrides: (none)');",
    "if (agent) fail('\"default\" applies only to the global toggle; use \"clear --agent <type>\" to drop a per-agent override');",
  ],
  "scripts/capacity.mjs": [
    "// Full report: real machine stats + options/CLI overrides. This is what the",
  ],
  "scripts/checks.mjs": [
    "// AGENT_COMPANION_HOME_OVERRIDE (via claudeDir()) rather than raw homedir(),",
    "// ~/.claude/projects tree despite the override being set.",
    "// Same env-isolation convention as guardCanary: no override is set here, so",
  ],
  "scripts/detect.mjs": [
    "if (s.rung_override === true) return false;",
    "// location) IF it exists; the option overrides the path. Never required —",
    "// backing taskTypes.*.override actually covers it.\" Same freshness pattern",
    "// A taskType's `override` (config/model-tiers.json's routing trial: a",
    "// date. Past that date the override is still live and still routing spawns —",
    "// taskTypes.<type>.override — so a trial that stops winning (skipped by a",
    "// actually worked in. AGENT_COMPANION_DISCOVERY_CLAUDE_JSON overrides the",
    "// through homeRoot(); AGENT_COMPANION_DISCOVERY_DEV_ROOT overrides them",
    "const devRootOverride = process.env.AGENT_COMPANION_DISCOVERY_DEV_ROOT;",
    "const devRoots = devRootOverride",
    "? devRootOverride.split(/[,;]/).map((s) => s.trim()).filter(Boolean)",
  ],
  "scripts/install-global-hooks.mjs": [
    "// --settings/--hooks-dir stay the primary override for real installer use;",
    "// claudeDir() (AGENT_COMPANION_HOME_OVERRIDE / CLAUDE_CONFIG_DIR-aware) is",
  ],
  "scripts/leak-sweep-canary.mjs": [
    "// override, so the canary's LEAK_CHECK_DEV_ROOT (set via sweepOpts.env)",
  ],
  "scripts/lib/code-index/index-worker.mjs": [
    "* opts.parser overrides the parse.mjs lookup. Returns { ran, reason?, results? }.",
  ],
  "scripts/lib/code-index/indexer.mjs": [
    "// parser.name (optional) labels content.parser; parser.languageFor(path) (optional) overrides the extension lookup.",
  ],
  "scripts/lib/code-index/parse.mjs": [
    "// tags.scm (or an override in config/code-index-queries/). Output field names are the code.db column names (plan 1.3) of",
    "/** Bump when an override query or the extraction rules change: it is part of content.parser. */",
    "// Base query text: our override (<lang>.scm; tsx uses typescript.scm) else the grammar's own tags.scm.",
  ],
  "scripts/lib/cache-ttl.mjs": [
    "// a premium-tier-only pocket of savings that a per-agent override",
    "+ `clears ${MIN_REQUESTS_FOR_AGENT_ROW} requests with a negative delta to warrant a per-agent override${thinNote}`;",
  ],
  // Pricing moved out of lib/cache-ttl.mjs into its own module (shared with
  // lib/transcripts.mjs's report); the lines are unchanged.
  "scripts/lib/pricing.mjs": [
    "// override — one changed price does not require restating the table.",
    "try { over = JSON.parse(readFileSync(configFilePath('model-pricing.json', stateRoot()), 'utf8')); } catch { /* no override: expected */ }",
    "// at module scope and a test that writes an override needs the next call to",
  ],
  // 0.36.4 leg 4: the equivalence engine's sandbox env sets the *_OVERRIDE home variable; it only relocates state, no task type's trial.
  "scripts/lib/dispatch-equivalence.mjs": [
    "AGENT_COMPANION_HOME_OVERRIDE: home, AGENT_COMPANION_STATE_DIR: state, AGENT_COMPANION_DESKTOP_DIR: join(home, 'desktop'),",
  ],
  "scripts/lib/leak-scan-core.mjs": [
    "// Checked FIRST and OVERRIDES the generic placeholder set — a real handle",
  ],
  "scripts/lib/model-mismatch.mjs": [
    "} catch { /* bad regex in an override: skip */ }",
  ],
  "scripts/lib/publication-sweep.mjs": [
    "// listed so a caller can see them here, but sweepRepo() overrides both with",
  ],
  // 0.29.1 integration: the vault-guard track (branched before this scan
  // existed) added the shared git-env helper, whose `overrides` argument is
  // caller-supplied env vars, and vault comments about env overriding config.
  "scripts/lib/git-env.mjs": [
    "// case), then `overrides` laid on top. Overrides are the caller's explicit",
    "// merged `{ ...process.env, X }` passed as `overrides` must not smuggle the",
    "export function cleanGitEnv(env = process.env, overrides = {}) {",
    "for (const [k, v] of Object.entries(overrides || {})) {",
    "export function isolatedGitEnv(env = process.env, overrides = {}) {",
    "const out = cleanGitEnv(env, overrides);",
    "// GIT_AUTHOR_{NAME,EMAIL,DATE} / GIT_COMMITTER_{NAME,EMAIL,DATE} override the",
  ],
  "scripts/memory-vault.mjs": [
    "// env var remains a per-invocation override.",
    "// dates (vaultEnv()), which would otherwise override the vault's own",
    "// override as every other vault call. It is absolute here because init runs",
  ],
  "scripts/recommend.mjs": [
    "// Explicit flags override the preset; the preset fills what is not given.",
    "console.log(`\\nROUTING TRIAL — this type's output is a benchmark override, not the plain grid:`);",
    "if (out.trial.overridesKindDelta) console.log(` explicitly overrides the kind's effort delta (see rationale above)`);",
  ],
  "scripts/routing-table.mjs": [
    "// prevent. This reads config/model-tiers.json (plus any per-machine override)",
    "// — the only reader of taskTypes.<type>.override (tests/route-readers.test.mjs).",
    "L.push(`Each named task type is a preset over (weight, kind, consequence) and resolves through the same grid. \\`parity\\` weight = sized to the writer being reviewed (see Reviewer parity); \\`inherit\\` consequence = take the change's consequence. **\\`--type\\` is the preferred input over raw \\`--weight\\`/\\`--kind\\`**: a named type is the only place a measured routing-trial override (below) attaches; resolving by weight/kind alone always uses the plain grid.`);",
    "resolved = `\\`${tr.label}\\` _(trial override)_`;",
    "L.push(`### Routing trial (benchmark overrides, not the plain grid)`);",
    "L.push(`These task types resolve to a benchmark-backed (model, effort) pair that supersedes their own weight/kind/consequence grid resolution for the trial window below. The override applies only when the type is used as-is: passing an explicit \\`--weight\\`/\\`--kind\\`/\\`--consequence\\` that departs from the type's preset falls back to the plain grid (one equal to the preset restates the type and keeps the trial). Every OTHER task type in the list above is **UNBENCHMARKED** by this trial and keeps its grid-resolved routing unchanged.`);",
    "const trialLabel = `${ov.model}${ov.effort ? '/' + ov.effort : ''}` + (ov.overridesKindDelta ? ' _(overrides kind delta)_' : '');",
    "// reading taskTypes[].override directly, so a profile or a future layer",
    "// Overridable only for tests — same pattern as AGENT_COMPANION_HOME_OVERRIDE",
    "return process.env.AGENT_COMPANION_AGENTS_DIR_OVERRIDE",
  ],
  "scripts/resource-queue.mjs": [
    "const home = process.env.CLAUDE_CONFIG_DIR || join(process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude');",
  ],
  "scripts/lib/resource-rules.mjs": [
    "return env.CLAUDE_CONFIG_DIR || join(env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude');",
  ],
  "scripts/rules.mjs": [
    "if (findRule(rules, id)) usageError(`id \"${id}\" already exists — use enable/disable, or edit ${rulesPath()} directly to override a built-in`);",
  ],
  "scripts/transcript-harvest.mjs": [
    "// AGENT_COMPANION_MEMORY_ROOT override, for the same reason: tests need a",
  ],
  // 0.31.18 usage-analysis config loader: "override" here is one config layer (user > project > shipped)
  // overriding another scenario field by field. Unrelated to taskTypes.<type>.override.
  "scripts/lib/win-proc.mjs": [
    "const base = env.CLAUDE_CONFIG_DIR || join(env.AGENT_COMPANION_HOME_OVERRIDE || env.USERPROFILE || env.HOME || '.', '.claude');",
  ],
  "scripts/lib/usage/config.mjs": [
    "// through `overrides`, field by field.",
    "// exclusions, disable and overrides, every one scoped to the",
    "// can never collide with, shadow or override another layer.",
    "// layer, an invalid scenario/window/exclusion/override is dropped and",
    "const OVERRIDE_FIELDS = ['title', 'params', 'cohort', 'excludeSets', 'compare', 'groupBy', 'threshold', 'severity', 'cadence'];",
    "// Validate scenario (or override) fields. `ctx.names` carries the project's",
    "user: ['schema', 'schemaVersion', 'revision', 'environment', 'defaults', 'windows', 'exclusions', 'scenarios', 'metrics', 'disable', 'overrides'],",
    "project: ['schema', 'schemaVersion', 'revision', 'windows', 'exclusions', 'scenarios', 'disable', 'overrides'],",
    "return { layer, status: 'absent', path: null, label: null, errors: [], refusals: [], unknown: {}, scenarios: [], windows: {}, exclusions: {}, overrides: {}, disable: [], metrics: {}, environment: null, defaults: null, ...extra };",
    "if (layer === 'user' && !sc.id.startsWith('u.')) return bad(`user scenario ids must start with \"u.\" (use overrides to change \"${sc.id}\")`);",
    "if (raw.overrides !== undefined && allowedTop.includes('overrides')) {",
    "if (!isObj(raw.overrides)) rec.errors.push({ path: 'overrides', message: 'must be an object' });",
    "else for (const [id, ov] of Object.entries(raw.overrides)) {",
    "const p = `overrides.${id}`;",
    "if (!ownIds.has(id)) { rec.refusals.push({ path: p, id, message: `\"${id}\" is not a scenario of this project file (a project may override only its own)` }); continue; }",
    "const fields = validateScenarioFields(ov, layer, { label, names, metricInfo: null }, s, p, OVERRIDE_FIELDS);",
    "rec.overrides[targetId] = fields;",
    "* Precedence per field: user overrides > project (its own ids only) > shipped.",
    "const applyOverride = (id, ov, source) => {",
    "for (const rec of P) for (const [id, ov] of Object.entries(rec.overrides)) if (!applyOverride(id, ov, `${layerName(rec)} overrides`)) missing.push({ id, layer: layerName(rec) });",
    "for (const [id, ov] of Object.entries(U.overrides)) if (!applyOverride(id, ov, 'user overrides')) missing.push({ id, layer: 'user' });",
    "for (const m of missing) warnings.push(`${m.layer} overrides name unknown scenario \"${m.id}\"`);",
  ],
  // multOverride is a caller-supplied plan multiplier. Unrelated to taskTypes.<type>.override.
  "scripts/lib/usage/facts.mjs": [
    "export function unitsFromTokens(t, spec, multOverride) {",
    "return usd * (multOverride ?? spec.mult);",
  ],
  // gpu-command.mjs: queueStateDir() copies the queue's state folder rule (scripts/lib/resource-rules.mjs claudeHome(), used by ci-budget.mjs budgetDir())
  // so the hook need not load those files; AGENT_COMPANION_HOME_OVERRIDE is the test sandbox home switch, not a routing override.
  "scripts/lib/gpu-command.mjs": [
    "export const queueStateDir = (env = process.env) => env.CI_BUDGET_DIR || join(env.CLAUDE_CONFIG_DIR || join(env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude'), 'agent-companion', 'ci-budget');",
  ],
  // release-watch.mjs: AGENT_COMPANION_HOME_OVERRIDE is the test sandbox home switch, not a routing override.
  "scripts/release-watch.mjs": [
    "!process.env.AGENT_COMPANION_HOME_OVERRIDE && process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'ci-budget', 'clears.jsonl')].filter(Boolean).map((p) => p.replace(/\\\\/g, '/')))];",
  ],
  "shims/global-hooks/agent-companion-staleness.mjs": [
    "// Same override convention as hooks/self-update.mjs, so a test fixture can",
    "return process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir();",
    "return process.env.AGENT_COMPANION_INSTALLED_PLUGINS_OVERRIDE",
  ],
  "hooks/lib/knowledge-hook.mjs": [
    "// that `knowledge.mjs cost` switched to injection (spec H.3, the deny-overrides file) no longer asks for a deny.",
    "const ovr = !textOnly && group.some((f) => f.denyFirst) ? S.denyOverrides() : null;",
  ],
  "hooks/lib/knowledge-store.mjs": [
    "export const DENY_OVERRIDES_FILE = 'knowledge-deny-overrides.json';",
    "export function denyOverrides() {",
    "const raw = readJson(stateFile(DENY_OVERRIDES_FILE), null);",
    "export function addDenyOverrides(ids, { now = nowIso() } = {}) {",
    "const have = denyOverrides();",
    "try { readFileSync(stateFile(DENY_OVERRIDES_FILE)); } catch (e) {",
    "if (e && e.code !== 'ENOENT') return { added: [], all: [], error: `1 file not read: ${DENY_OVERRIDES_FILE} (${e.code || e.message}); nothing was written` };",
    "if (added.length) writeJsonAtomic(stateFile(DENY_OVERRIDES_FILE), { v: 1, updated: now, ids: [...have, ...added].sort() });",
    "// restore work on their ids). Built-ins are never edited in code: a changed built-in is written back as an OVERRIDE STUB, the",
  ],
  "scripts/lib/knowledge-cmds/cost.mjs": [
    "import { addDenyOverrides } from '../../../hooks/lib/knowledge-store.mjs';",
    "// injection (H.3: the deny-overrides file the hook honours). --no-write leaves both alone.",
    "const sw = addDenyOverrides(r.inject_instead.map((x) => x.id));",
  ],
  "scripts/lib/knowledge-cost.mjs": [
    "// whose denies cost more than carrying it is listed in inject_instead (`cost` writes those ids to the deny-overrides file, which",
  ],
  "scripts/lib/knowledge-public.mjs": [
    "// Home resolves like the rest of the plugin (AGENT_COMPANION_HOME_OVERRIDE first), so tests stay in a temp dir.",
    "const home = process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir();",
    "const home = process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir();",
  ],
  "scripts/lib/decision-register.mjs": [
    "rungOverride: 'boolean', // the lead named the rung (spawns row rung_override); absent counts as false",
    "case 'rungOverride': if (!!row.rung_override !== v) return false; break;",
  ],
};
