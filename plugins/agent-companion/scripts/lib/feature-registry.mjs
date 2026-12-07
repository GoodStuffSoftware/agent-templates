// Feature registry (0.34.0). One entry per feature: the options it owns, the hook scripts it runs, how its own cost is
// counted and what observable outcome pays for it. Operator rule (2026-12-07): every feature must have measurable
// savings or benefits; a feature that no longer shows either is deprecated (ADR 0010).
//
// Entry fields
//   id        stable feature id
//   class     'token' (saves tokens/usage) or 'safety' (blocks a dangerous action)
//   options   option ids from the plugin manifest; an entry ending in '*' is a prefix glob. An option matches
//             exactly one entry (tests/feature-registry.test.mjs).
//   hooks     hook script file names (hooks/*.mjs) the feature runs; a script belongs to exactly one entry.
//   guards    guard names this feature writes to telemetry/denials.jsonl
//   cost      'inject' (text it puts in a context), 'deny' (turns spent re-sending after a block), 'inject+deny' or 'none'
//   saving    { metric, method } | null: method 'estimator' (a priced model), 'holdout' (control sessions, leg 2) or 'none'
//   benefit   { metric, method:'observed' } | null: a count of outcomes (blocked actions), never tokens.
//             context_handoffs: true also counts the handoff notices in telemetry/subagent-context.jsonl (kind 'size'), once per notice.
//   infrastructure  true: telemetry only. Allowed only when the entry injects no text into any prompt.
//   holdout   { mode: 'off' | 'step' }: the feature may be held out (hooks/lib/holdout.mjs). Token, non-infrastructure entries only;
//             'step' lowers a guard one level from its effective value (block to warn, warn to off), so the held-out value differs from the base. Absent where the holdout mode is not obvious.
// Every entry has a saving or a benefit (a saving of method 'none' is the explicit "no metric yet" mark).

const est = (metric) => ({ metric, method: 'estimator' });
const hold = (metric) => ({ metric, method: 'holdout' });
const none = (metric) => ({ metric: metric || 'no metric defined yet', method: 'none' });
const obs = (metric) => ({ metric, method: 'observed' });

const T = 'token';
const S = 'safety';

export const REGISTRY = [
  // --- Spend control on the lead ---------------------------------------------------------------------------------
  { id: 'delegation_guard', class: T, holdout: { mode: 'step' }, options: ['delegation_guard*', 'delegation_threshold'], hooks: ['delegation-guard.mjs'], guards: ['delegation'],
    cost: 'inject+deny', saving: est('main-thread calls moved to a worker price'), benefit: null },
  { id: 'standing_rules', class: T, holdout: { mode: 'off' }, options: ['standing_rules*'], hooks: ['standing-rules.mjs'], guards: [],
    cost: 'inject', saving: hold('rework avoided by rules that fire'), benefit: null },
  { id: 'brevity', class: T, holdout: { mode: 'off' }, options: ['brevity*'], hooks: ['subagent-brevity.mjs'], guards: [],
    cost: 'inject', saving: hold('worker report length'), benefit: null },
  { id: 'self_review_parity', class: T, options: [], hooks: [], guards: [], cost: 'inject', saving: none('review rounds avoided'), benefit: null },
  { id: 'memory_brief', class: T, options: ['memory_brief*', 'memory_search*'], hooks: [], guards: [], cost: 'inject',
    saving: none('searches avoided by the brief'), benefit: null },
  { id: 'memory_budget', class: T, options: ['memory_budget*'], hooks: ['memory-budget.mjs'], guards: [], cost: 'inject',
    saving: none('memory file growth avoided'), benefit: null },
  { id: 'git_brief', class: T, holdout: { mode: 'off' }, options: ['git_brief'], hooks: ['git-brief.mjs'], guards: [], cost: 'inject',
    saving: none('read-only git calls avoided'), benefit: null },
  { id: 'subagent_handoff_limits', class: T, options: ['subagent_*'], hooks: ['subagent-context.mjs'], guards: ['handoff-hard-limit'],
    cost: 'inject+deny', saving: none('context growth of workers capped'), benefit: { ...obs('context handoffs (workers told to hand off before overflow) and workers stopped at the hard limit'), context_handoffs: true } },
  { id: 'runaway', class: T, options: ['runaway_*', 'session_budget_units'], hooks: ['runaway-check.mjs', 'runaway-notice.mjs'], guards: [],
    cost: 'inject', saving: none('runaway sessions stopped'), benefit: null },
  { id: 'step_budget', class: T, options: ['step_budget*'], hooks: [], guards: ['step-budget'], cost: 'inject+deny',
    saving: none('worker steps capped'), benefit: obs('workers stopped at the step budget') },
  { id: 'spawn_guard', class: T, options: ['spawn_telemetry', 'premium_*', 'type_line_required', 'project_*', 'opus_writer_policy', 'routing_profile'],
    hooks: ['spawn-guard.mjs', 'spawn-log.mjs', 'opus-code-edit.mjs'], guards: ['type-required', 'premium-cap', 'opus-code-edit', 'routing-autofix'],
    cost: 'inject+deny', saving: none('premium spawns avoided'), benefit: obs('spawns corrected or refused') },
  { id: 'fit_guard', class: T, options: ['fit_*', 'inherit_guard', 'warrant_required', 'effort_fit_policy', 'haiku_fit_leak_min_count', 'lookup_role_policy', 'role_line_nudge', 'type_line_nudge', 'lead_effort_*', 'foreground_guard', 'isolation_demotion_notice', 'shared_tree_notice'],
    hooks: [], guards: ['fit', 'inherit', 'warrant'], cost: 'deny', saving: est('worker spend avoided by a cheaper tier'), benefit: null },
  { id: 'namegate', class: T, options: ['namegate*'], hooks: [], guards: [], cost: 'inject', saving: none('name collisions avoided'), benefit: null },
  { id: 'resume_guard', class: T, options: ['resume_guard*'], hooks: ['resume-guard.mjs'], guards: [], cost: 'inject',
    saving: none('cold resumes avoided'), benefit: null },
  { id: 'keep_warm', class: T, options: ['keep_warm*'], hooks: ['advisory-b.mjs'], guards: [], cost: 'inject',
    saving: none('cache rebuilds avoided'), benefit: null },
  { id: 'checkpoint', class: T, options: ['checkpoint*'], hooks: ['checkpoint-trigger.mjs'], guards: [], cost: 'inject',
    saving: none('state lost at compaction avoided'), benefit: null },
  { id: 'compact_floor', class: T, options: ['main_compact_floor_tokens', 'compact_window_drift_pct'], hooks: ['compact-floor.mjs'], guards: [],
    cost: 'inject', saving: none('early compactions avoided'), benefit: null },
  { id: 'scope_tripwire', class: T, options: ['scope_tripwire*'], hooks: ['scope-tripwire.mjs'], guards: ['scope-tripwire'], cost: 'inject+deny',
    saving: none('scope growth avoided'), benefit: obs('scope overruns stopped') },
  { id: 'redo_alert', class: T, options: ['redo_alert'], hooks: [], guards: ['redo-alert'], cost: 'inject',
    saving: none('repeat spawns avoided'), benefit: null },
  { id: 'struggle_detector', class: T, holdout: { mode: 'off' }, options: ['struggle_detector'], hooks: ['struggle-detector.mjs'], guards: [], cost: 'inject',
    saving: none('stuck loops cut short'), benefit: null },
  { id: 'knowledge_check', class: T, holdout: { mode: 'off' }, options: ['knowledge_check*'], hooks: [], guards: [], cost: 'inject',
    saving: none('stale-knowledge errors avoided'), benefit: null },
  { id: 'knowledge_capture', class: T, options: ['knowledge_capture', 'knowledge_actions'], hooks: ['knowledge-capture.mjs'], guards: [], cost: 'inject',
    saving: none('repeat mistakes avoided'), benefit: null },
  { id: 'question_dialog', class: T, options: ['question_dialog'], hooks: ['question-dialog.mjs'], guards: [], cost: 'inject',
    saving: none('operator wait avoided'), benefit: null },
  { id: 'coordinator_gate', class: T, options: ['coordinator_message_gate', 'peer_message_warning', 'known_peers'], hooks: ['coordinator-gate.mjs'], guards: [],
    cost: 'inject', saving: none('wake-ups avoided'), benefit: null },
  { id: 'review_guards', class: T, options: ['review_*'], hooks: ['review-verdict.mjs'], guards: ['review-round', 'review-recursion'], cost: 'deny',
    saving: none('review rounds capped'), benefit: obs('review loops stopped') },

  // --- Output kept out of the context ----------------------------------------------------------------------------
  { id: 'worker_wait', class: T, options: ['worker_wait*'], hooks: [], guards: ['worker-wait'], cost: 'inject+deny',
    saving: est('worker calls avoided by background waits'), benefit: null },
  { id: 'poll_guard', class: T, options: ['poll_guard*', 'wait_loop_cap_minutes'], hooks: ['poll-guard.mjs'], guards: ['poll-guard'], cost: 'inject',
    saving: none('poll calls avoided'), benefit: null },
  { id: 'pr_wait', class: T, options: ['pr_wait', 'ci_status_signal'], hooks: [], guards: [], cost: 'none', saving: none('poll calls avoided'), benefit: null },
  { id: 'bash_tail', class: T, options: ['bash_tail*', 'bash_exit_telemetry', 'diff_cap', 'max_wrapped_command_chars'], hooks: ['bash-tail.mjs', 'bash-exit.mjs'], guards: [],
    cost: 'inject', saving: est('output chars kept out of context'), benefit: null },
  { id: 'read_cap', class: T, options: ['read_cap*'], hooks: ['read-cap.mjs'], guards: [], cost: 'inject', saving: none('read size capped'), benefit: null },
  { id: 'read_dedupe', class: T, options: ['read_dedupe'], hooks: ['read-dedupe.mjs'], guards: [], cost: 'inject+deny',
    saving: est('repeat read chars avoided'), benefit: null },
  { id: 'read_budget', class: T, options: ['read_budget*'], hooks: ['bash-read.mjs'], guards: [], cost: 'inject+deny',
    saving: est('read lines refused at the per-file budget'), benefit: null },
  { id: 'code_graph', class: T, options: ['code_graph*'], hooks: [], guards: [], cost: 'inject', saving: hold('search calls avoided'), benefit: null },
  { id: 'resource_gate', class: T, options: ['resource_gate*', 'worktree_remove_safe', 'node_switch_command', 'cloud_test_hint_min', 'shared_resources_line', 'reap_*', 'stuck_holder_policy', 'live_capacity'],
    hooks: [], guards: [], cost: 'inject', saving: none('contention retries avoided'), benefit: null },
  { id: 'capacity_probe', class: T, options: ['capacity_*', 'interrupted_worker_notice'], hooks: ['capacity-probe.mjs'], guards: [], cost: 'inject',
    saving: none('overload avoided'), benefit: null },
  { id: 'ladder_check', class: T, options: ['ladder_check'], hooks: ['ladder-check.mjs'], guards: [], cost: 'inject', saving: none('ladder drift caught'), benefit: null },
  { id: 'scout_surface', class: T, options: ['scout_*'], hooks: ['scout-surface.mjs'], guards: [], cost: 'inject', saving: none('findings surfaced'), benefit: null },

  // --- Safety: incidents prevented, never tokens -----------------------------------------------------------------
  { id: 'python_stdin_guard', class: S, options: ['python_stdin_guard'], hooks: [], guards: ['python-stdin'], cost: 'deny', saving: null, benefit: obs('blocked python-from-stdin runs') },
  { id: 'kill_by_name_guard', class: S, options: ['kill_by_name_guard'], hooks: [], guards: ['kill-by-name'], cost: 'deny', saving: null, benefit: obs('blocked kill-by-name commands') },
  { id: 'env_dump_guard', class: S, options: ['env_dump_guard'], hooks: [], guards: ['env-dump'], cost: 'deny', saving: null, benefit: obs('blocked environment dumps') },
  { id: 'push_delete_guard', class: S, options: [], hooks: [], guards: ['push-delete', 'plugin-uninstall'], cost: 'deny', saving: null, benefit: obs('blocked remote deletions') },
  { id: 'main_checkout_guard', class: S, options: ['main_checkout_*'], hooks: ['main-checkout-guard.mjs'], guards: ['main-checkout'], cost: 'inject+deny', saving: null,
    benefit: obs('blocked edits in the main checkout') },
  { id: 'release_hold', class: S, options: ['release_watch*', 'catchup_note'], hooks: ['hold-message.mjs'], guards: ['release-hold'], cost: 'inject+deny', saving: null,
    benefit: obs('release or install commands held') },

  // --- Telemetry (infrastructure: no prompt text, cost still reported) ------------------------------------------
  { id: 'telemetry', class: T, options: ['telemetry_*', 'hook_timing_telemetry', 'holdout_*'], hooks: ['telemetry-send.mjs', 'settings-journal.mjs', 'interrupt-event.mjs'], guards: [],
    cost: 'none', infrastructure: true, saving: none('measurement for the other features'), benefit: null },

  { id: 'feature_ledger', class: T, options: ['feature_ledger'], hooks: [], guards: [], cost: 'none', infrastructure: true, saving: none('measurement for the other features'), benefit: null },

  // --- Tooling and reports (no prompt text beyond a short notice) -----------------------------------------------
  { id: 'self_update', class: T, options: ['version_notice'], hooks: ['self-update.mjs'], guards: [], cost: 'inject', saving: none('stale installs avoided'), benefit: null },
  { id: 'session_signals', class: T, options: ['coverage_partial_ratio', 'cache_advisor_max_ms', 'live_sessions', 'related_repos', 'overdue_worker_*'], hooks: ['session-delta.mjs'], guards: [],
    cost: 'inject', saving: none('stale-state surprises avoided'), benefit: null },
  { id: 'routine_pins', class: T, options: ['routine_*', 'scheduled_task_worktree_guard', 'pinned_model_check'], hooks: ['cloud-routine-pin.mjs', 'routine-pin-check.mjs', 'routine-placement.mjs'], guards: [],
    cost: 'inject', saving: none('routine drift avoided'), benefit: null },
  { id: 'artifact_watch', class: T, options: ['artifact_watch_alerts'], hooks: ['artifact-watch.mjs', 'artifact-watch-start.mjs'], guards: [], cost: 'inject',
    saving: none('stale artifacts caught'), benefit: null },
  { id: 'mcp_failure', class: T, options: ['mcp_failure*'], hooks: ['mcp-failure.mjs'], guards: [], cost: 'inject', saving: none('reconnect detours avoided'), benefit: null },
  { id: 'project_tier', class: T, options: [], hooks: ['project-tier.mjs'], guards: [], cost: 'inject', saving: none('review tier set once'), benefit: null },
  { id: 'status_checks', class: T, options: ['window_check', 'chip_check', 'publish_check'], hooks: ['window-check.mjs', 'chip-check.mjs', 'publish-check.mjs'], guards: [], cost: 'inject',
    saving: none('stale status surprises avoided'), benefit: null },
  { id: 'publication_leak', class: S, options: ['publication_leak*'], hooks: [], guards: [], cost: 'none', saving: null, benefit: obs('leaks found by the sweep') },
  { id: 'plan_allowance', class: T, options: ['plan_allowance', 'allowance_notice_pct', 'weekly_limit_units', 'claude_accounts', 'daily_pace_target_pct', 'usage_analysis*'],
    hooks: ['plan-meter-sample.mjs'], guards: [], cost: 'inject', saving: none('overspend warned'), benefit: null },
  { id: 'api_budget', class: T, options: ['api_*'], hooks: [], guards: [], cost: 'none', saving: none('API spend kept inside the budget'), benefit: null },
  { id: 'memory_vault', class: T, options: ['memory_vault', 'memory_doctor', 'memory_archive_prefixes'], hooks: [], guards: [], cost: 'none', saving: none('memory kept lean'), benefit: null },
  { id: 'daily_ops', class: T, options: ['daily_checkup', 'decision_register'], hooks: [], guards: [], cost: 'none', saving: none('decisions recorded'), benefit: null },
];

const globRe = (p) => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');

// The entries that claim an option id (completeness wants exactly one).
export function entriesForOption(opt, registry = REGISTRY) {
  return registry.filter((e) => e.options.some((p) => (p.includes('*') ? globRe(p).test(opt) : p === opt)));
}

// The entries that list a hook script file name (completeness wants exactly one).
export function entriesForHook(file, registry = REGISTRY) {
  return registry.filter((e) => e.hooks.includes(file));
}

export function entryById(id, registry = REGISTRY) {
  return registry.find((e) => e.id === id) || null;
}

// A registry whose shape breaks the rules above: returns a list of problem strings (empty = valid).
export function registryProblems(registry = REGISTRY) {
  const out = [];
  const seen = new Set();
  const guards = new Map();
  for (const e of registry) {
    if (seen.has(e.id)) out.push(`duplicate id ${e.id}`);
    seen.add(e.id);
    if (e.class !== 'token' && e.class !== 'safety') out.push(`${e.id}: class must be token or safety`);
    if (!['inject', 'deny', 'inject+deny', 'none'].includes(e.cost)) out.push(`${e.id}: bad cost kind`);
    if (!e.saving && !e.benefit) out.push(`${e.id}: needs a saving or a benefit`);
    if (e.saving && !['estimator', 'holdout', 'none'].includes(e.saving.method)) out.push(`${e.id}: bad saving method`);
    if (e.benefit && e.benefit.method !== 'observed') out.push(`${e.id}: benefit method must be observed`);
    if (e.class === 'safety' && (e.saving || !e.benefit)) out.push(`${e.id}: safety is measured by incidents prevented only`);
    if (e.infrastructure && e.cost.startsWith('inject')) out.push(`${e.id}: infrastructure may not inject text`);
    if (e.holdout) {
      if (e.class !== 'token' || e.infrastructure) out.push(`${e.id}: only a token, non-infrastructure feature may carry a holdout`);
      if (e.holdout.mode !== 'off' && e.holdout.mode !== 'step') out.push(`${e.id}: holdout mode must be off or step`);
    }
    for (const g of e.guards || []) {
      if (guards.has(g)) out.push(`guard ${g} in ${guards.get(g)} and ${e.id}`);
      guards.set(g, e.id);
    }
  }
  return out;
}

export function featureOfGuard(guard, registry = REGISTRY) {
  return registry.find((e) => (e.guards || []).includes(guard))?.id || null;
}

export function featureOfHook(file, registry = REGISTRY) {
  return entriesForHook(file, registry)[0]?.id || null;
}
