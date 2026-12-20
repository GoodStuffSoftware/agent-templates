// Feature registry (0.34.0, metric specs 0.35.0). One entry per feature: the options it owns, the hook scripts it runs, how
// its own cost is counted and what observable outcome pays for it. Operator rule (2026-12-07): every feature must have
// measurable savings or benefits; a feature that no longer shows either is deprecated (ADR 0010).
//
// Entry fields
//   id        stable feature id
//   class     'token' (saves tokens/usage) or 'safety' (blocks or repairs a dangerous or silent failure; never held out)
//   options   option ids from the plugin manifest; an entry ending in '*' is a prefix glob. An option matches
//             exactly one entry (tests/feature-registry.test.mjs).
//   hooks     hook script file names (hooks/*.mjs) the feature runs; a script belongs to exactly one entry.
//   guards    guard names this feature writes to telemetry/denials.jsonl
//   cost      'inject' (text it puts in a context), 'deny' (turns spent re-sending after a block), 'inject+deny' or 'none'
//   saving    { metric, method, estimator? } | null: method 'estimator' (a priced model; `estimator` names the module id,
//             always the feature id; the module exports savingEventsExtra), 'holdout' (control sessions) or 'none'
//   benefit   { metric, method:'observed', source?, context_handoffs? } | null: a count of outcomes, never tokens.
//             source { file, where }: count the rows of a telemetry file (telemetry-relative path) that the filter named
//             by `where` accepts (BENEFIT_FILTER_KEYS, implemented by the ledger estimator module).
//             context_handoffs: true also counts the handoff notices in telemetry/subagent-context.jsonl (kind 'size').
//   infrastructure  true: telemetry only. Allowed only when the entry injects no text into any prompt.
//   holdout   { mode: 'off' | 'step', outcome?: { counter, unitsPer } }: the feature may be held out (hooks/lib/holdout.mjs).
//             Token, non-infrastructure entries only. mode is the value the owned option (the option named like the
//             feature) takes in the held-out arm; it must differ from that option's default. 'step' lowers a guard one level
//             from its effective value (block to warn, warn to off). outcome.counter is one of OUTCOME_NAMES (a per-session
//             counter compared between arms); unitsPer is the fallback usage units one event is worth.
//             shippedOff: true marks a feature that ships off (mode 'off' equals its default); the equals-default check skips it.
//   proposed  'deprecate' | 'merge:<feature id>': the maintainer's proposal after the 0.35.0 metric review; the ledger
//             prints it, nothing is removed until the maintainer decides (ADR 0010).
// Every entry has a saving or a benefit (a saving of method 'none' is the explicit "no metric yet" mark).

// Filter keys a benefit.source.where may name (implemented as BENEFIT_FILTERS by the ledger estimator module).
export const BENEFIT_FILTER_KEYS = ['artifact_watch_repaired', 'ladder_caught', 'oss_watch_adopted', 'resource_gate_serialized', 'routine_pin_denied', 'self_update_recovered', 'window_check_resolved'];

// Per-session counters a holdout outcome may compare (the ledger outcome module computes them; 'corrections' is the
// existing holdout outcome).
// 'allowance_overrun' is computed from telemetry/allowance.jsonl by the ledger and reported as entry.allowance (no holdout).
export const OUTCOME_NAMES = ['git_state_calls', 'noop_wakes', 'post_compact_rereads', 'memory_file_reads', 'dialog_queue_minutes', 'review_fix', 'redo_followons', 'corrections', 'allowance_overrun'];

// benefit.source.file -> the key of the telemetry object the ledger reads those rows from. 'grants.jsonl' is the resource queue's
// own file (not under telemetry/); the other files are telemetry-relative.
export const BENEFIT_SOURCE_KEYS = {
  'telemetry/denials.jsonl': 'denials', 'telemetry/ladder-check.jsonl': 'ladderCheck', 'telemetry/self-update.jsonl': 'selfUpdate',
  'telemetry/artifact-watch.jsonl': 'artifactWatch', 'telemetry/status-checks.jsonl': 'statusChecks', 'grants.jsonl': 'resourceGrants',
  'telemetry/oss-watch.jsonl': 'ossWatch',
};

const est = (metric, estimator) => ({ metric, method: 'estimator', ...(estimator ? { estimator } : {}) });
const hold = (metric) => ({ metric, method: 'holdout' });
const none = (metric) => ({ metric: metric || 'no metric defined yet', method: 'none' });
const obs = (metric) => ({ metric, method: 'observed' });
const src = (metric, file, where) => ({ ...obs(metric), source: { file, where } });
// holdout with a per-session outcome counter; unitsPer = fallback usage units per event (see each entry's comment).
// placeholder: true marks a unitsPer that is a guess, not a measurement: the ledger reports that outcome but does not let it set status.
const ho = (mode, counter, unitsPer, placeholder = false) => ({ mode, outcome: { counter, unitsPer, ...(placeholder ? { placeholder: true } : {}) } });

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
  // Held out with option self_review_parity (boolean, default true; added to the manifest by the switches leg).
  // unitsPer 1.0: one review FIX round (a reviewer pass plus a fix pass) is roughly one 1.14 u cache rebuild at 200K opus;
  // conservative estimate, no measured figure.
  { id: 'self_review_parity', class: T, holdout: ho('off', 'review_fix', 1.0), options: ['self_review_parity'], hooks: [], guards: [], cost: 'inject',
    saving: hold('review FIX rate and post-pass defects per writer, held-out vs control'), benefit: null },
  // No holdout: the option named like the feature (memory_brief) defaults to false, so holdout mode 'off' would equal the default
  // (a no-op) and the holdout code has no ON mode. It stays out of the default holdout_features list. The memory_file_reads
  // counter is still reported per session.
  { id: 'memory_brief', class: T, options: ['memory_brief*', 'memory_search*'], hooks: [], guards: [], cost: 'inject',
    saving: hold('worker Read calls of memory files and worker usage per spawn, held-out vs control'), benefit: null },
  // unitsPer 0.077: the 10-16 measured units of one gh poll result, used as the stand-in for one git-state call result.
  { id: 'git_brief', class: T, holdout: ho('off', 'git_state_calls', 0.077), options: ['git_brief'], hooks: ['git-brief.mjs'], guards: [], cost: 'inject',
    saving: hold('git-state Bash calls per session, held-out vs control'), benefit: null },
  { id: 'subagent_handoff_limits', class: T, options: ['subagent_*'], hooks: ['subagent-context.mjs'], guards: ['handoff-hard-limit'],
    cost: 'inject+deny', saving: none('context growth of workers capped'), benefit: { ...obs('context handoffs (workers told to hand off before overflow) and workers stopped at the hard limit'), context_handoffs: true } },
  { id: 'runaway', class: T, options: ['runaway_*', 'session_budget_units'], hooks: ['runaway-check.mjs', 'runaway-notice.mjs'], guards: [],
    cost: 'inject', saving: none('runaway sessions stopped'), benefit: null, proposed: 'merge:plan_allowance' },
  { id: 'notice_hold', class: T, options: ['notice_hold'], hooks: [], guards: [], cost: 'inject',
    saving: est('lead context not re-read for held paused-worker notices (cache-read price) minus the handed-over text. A notice about a paused worker that names a merge, a landing, a deploy, a release or a go-live is let through (reason landing-words), because such notices were acted on more often; it gives up 0.03% and 0.06% of a week of usage in the two recorded periods. The note the app sends when side sessions the lead started have ended a turn (<side-sessions-event>) is a different kind of message and is never held: the only harmless rule would have saved 0.06% and 0.13% of a week of usage in those periods, below the 0.3% that would justify it, and a broader rule also held notes the lead acted on.', 'notice_hold'), benefit: null },
  { id: 'step_budget', class: T, options: ['step_budget*'], hooks: [], guards: ['step-budget'], cost: 'inject+deny',
    saving: none('worker steps capped'), benefit: obs('workers stopped at the step budget') },
  { id: 'spawn_guard', class: T, options: ['spawn_telemetry', 'premium_*', 'type_line_required', 'project_*', 'opus_writer_policy', 'routing_profile'],
    hooks: ['spawn-guard.mjs', 'spawn-log.mjs', 'opus-code-edit.mjs'], guards: ['type-required', 'premium-cap', 'opus-code-edit', 'routing-autofix'],
    cost: 'inject+deny', saving: none('premium spawns avoided'), benefit: obs('spawns corrected or refused') },
  { id: 'fit_guard', class: T, options: ['fit_*', 'inherit_guard', 'warrant_required', 'effort_fit_policy', 'haiku_fit_leak_min_count', 'lookup_role_policy', 'role_line_nudge', 'type_line_nudge', 'lead_effort_*', 'foreground_guard', 'isolation_demotion_notice', 'shared_tree_notice'],
    hooks: [], guards: ['fit', 'inherit', 'warrant'], cost: 'deny', saving: est('worker spend avoided by a cheaper tier'), benefit: null },
  { id: 'namegate', class: T, options: ['namegate*'], hooks: [], guards: [], cost: 'none', // 0.36.1: the auto-name note is cut, naming stays
    saving: est('autofilled workers later addressed by name x median fresh-spawn startup units', 'namegate'), benefit: null },
  { id: 'resume_guard', class: T, options: ['resume_guard*'], hooks: ['resume-guard.mjs'], guards: [], cost: 'inject',
    saving: none('cold resumes avoided'), benefit: null, proposed: 'deprecate' },
  // Holdout later (the lead decides); the estimator measures from transcripts meanwhile.
  { id: 'keep_warm', class: T, options: ['keep_warm*'], hooks: ['advisory-b.mjs', 'prompt-cache-bridge.mjs'], guards: [], cost: 'inject',
    saving: est('bridged idle gaps (ping, then a cache-read turn) x (rebuild units - ping units)', 'keep_warm'), benefit: null },
  // unitsPer 0.13: one extra Read result in a post-compaction context is about one cache-read turn (the 0.13 u keep-warm
  // ping figure at 200K opus); conservative stand-in, replaced by the measured mean Read result when the scan has it.
  { id: 'checkpoint', class: T, holdout: ho('off', 'post_compact_rereads', 0.13), options: ['checkpoint*'], hooks: ['checkpoint-trigger.mjs'], guards: [], cost: 'inject',
    saving: hold('post-compaction re-reads of already-read files per compaction, held-out vs control'), benefit: null },
  { id: 'scope_tripwire', class: T, options: ['scope_tripwire*'], hooks: ['scope-tripwire.mjs'], guards: ['scope-tripwire'], cost: 'deny', // 0.36.1: the spawn clause is cut, the deny path stays
    saving: none('scope growth avoided'), benefit: obs('scope overruns stopped') },
  // Writer split (0.36.1): warns the lead about an oversized writer brief and maps large files. Unmeasured unitsPer 1.0: a writer that
  // ends partial costs at least one follow-on spawn (a startup plus a few turns); conservative.
  { id: 'writer_split', class: T, holdout: ho('off', 'review_fix', 1.0), options: ['writer_split*'], hooks: [], guards: [], cost: 'inject',
    saving: hold('writer spawns ending partial or at the handoff limit, held-out vs control'), benefit: null },
  // unitsPer 1.0: one follow-on spawn of a redo is at least a startup plus a few turns (one 1.14 u rebuild at 200K opus);
  // conservative estimate, replaced by the median units of such a spawn from the scan when available.
  { id: 'redo_alert', class: T, holdout: ho('off', 'redo_followons', 1.0), options: ['redo_alert'], hooks: [], guards: ['redo-alert'], cost: 'inject',
    saving: hold('further same-TYPE spawns after the alert point, held-out vs control'), benefit: null },
  // unitsPer 0.5: one operator correction costs about four cache-read turns of rework (4 x 0.13 u); conservative estimate.
  { id: 'struggle_detector', class: T, holdout: ho('off', 'corrections', 0.5, true), options: ['struggle_detector'], hooks: ['struggle-detector.mjs'], guards: [], cost: 'inject',
    saving: hold('flagged prompts after a fire and operator corrections per session, held-out vs control'), benefit: null },
  // unitsPer 1.0: one review blocker or partial costs a fix round (see self_review_parity); conservative estimate.
  { id: 'knowledge_check', class: T, holdout: ho('off', 'review_fix', 1.0), options: ['knowledge_check*'], hooks: [], guards: [], cost: 'inject',
    saving: hold('review blockers and partials per builder worker, held-out vs control'), benefit: null },
  { id: 'knowledge_capture', class: T, holdout: ho('off', 'corrections', 0.5, true), options: ['knowledge_capture', 'knowledge_actions'], hooks: ['knowledge-capture.mjs'], guards: [], cost: 'inject',
    saving: hold('operator corrections per 100 prompts, held-out vs control. Use: worker LESSON lines go to a log (not into rules); a script turns the repeats into a list of at most ten (knowledge.mjs repeats) that the maintainer reads when planning a release. Kept only if the list led to a permanent fix within four weeks of 0.36.20'), benefit: null },
  // unitsPer 0.01 per minute of queued-message wait: a placeholder (waiting costs no tokens); the reported outcome is the
  // minutes themselves, the usage figure comes from the usage difference.
  { id: 'question_dialog', class: T, holdout: ho('off', 'dialog_queue_minutes', 0.01, true), options: ['question_dialog'], hooks: ['question-dialog.mjs'], guards: [], cost: 'inject',
    saving: hold('queued-message wait minutes per session, held-out vs control'), benefit: null },
  // Holdout later (step); the estimator measures from the message log meanwhile.
  { id: 'coordinator_gate', class: T, options: ['coordinator_message_gate', 'peer_message_warning', 'known_peers'], hooks: ['coordinator-gate.mjs'], guards: [],
    cost: 'inject', saving: est('final denies x median coordinator wake-up units', 'coordinator_gate'), benefit: null },
  { id: 'review_guards', class: T, options: ['review_*'], hooks: ['review-verdict.mjs'], guards: ['review-round', 'review-recursion'], cost: 'deny',
    saving: none('review rounds capped'), benefit: obs('review loops stopped') },

  // --- Output kept out of the context ----------------------------------------------------------------------------
  { id: 'worker_wait', class: T, options: ['worker_wait*', 'gh_watch_guard'], hooks: [], guards: ['worker-wait', 'gh-watch'], cost: 'inject+deny',
    saving: est('worker calls avoided by background waits'), benefit: null },
  // unitsPer 0.13: one no-op wake is one cache-read turn (the 0.13 u keep-warm ping figure at 200K opus).
  { id: 'poll_guard', class: T, holdout: ho('off', 'noop_wakes', 0.13), options: ['poll_guard*', 'wait_loop_cap_minutes'], hooks: ['poll-guard.mjs'], guards: ['poll-guard'], cost: 'inject',
    saving: hold('no-op wakes (ScheduleWakeup, Monitor) per session, held-out vs control'), benefit: null },
  { id: 'pr_wait', class: T, options: ['pr_wait', 'ci_status_signal'], hooks: [], guards: [], cost: 'none',
    saving: est('polls avoided per PR wait x mean units of a gh check result', 'pr_wait'), benefit: null },
  { id: 'bash_tail', class: T, options: ['bash_tail*', 'bash_exit_telemetry', 'diff_cap', 'max_wrapped_command_chars'], hooks: ['bash-tail.mjs', 'bash-exit.mjs'], guards: [],
    cost: 'inject', saving: est('output chars kept out of context'), benefit: null },
  { id: 'read_cap', class: T, options: ['read_cap*'], hooks: ['read-cap.mjs'], guards: [], cost: 'inject',
    saving: est('lines kept out by capped reads minus later re-reads beyond the cap', 'read_cap'), benefit: null },
  { id: 'read_dedupe', class: T, options: ['read_dedupe'], hooks: ['read-dedupe.mjs'], guards: [], cost: 'inject+deny',
    saving: est('repeat read chars avoided'), benefit: null },
  { id: 'read_budget', class: T, options: ['read_budget*'], hooks: ['bash-read.mjs'], guards: [], cost: 'inject+deny',
    saving: est('read lines refused at the per-file budget'), benefit: null },
  // 0.36.0 (ADR 0010, code-index plan section 2). Ship off, so holdout mode 'off' equals the option default: shippedOff marks that
  // as intended (the holdout only acts once the operator turns the feature on). The code_index hooks live inside shared hook scripts.
  { id: 'code_index', class: T, holdout: { mode: 'off', shippedOff: true },
    options: ['code_index', 'code_index_projects', 'code_index_budget_tokens', 'code_index_read_narrow'], hooks: [], guards: [], cost: 'inject',
    saving: hold('discovery tokens per session, held-out vs control'), benefit: null },
  { id: 'lesson_recall', class: T, holdout: { mode: 'off', shippedOff: true }, options: ['lesson_recall*'], hooks: ['lesson-recall.mjs'], guards: [], cost: 'inject',
    saving: hold('rework tokens on files with anchored lessons, held-out vs control'), benefit: null },
  // 0.36.0: the docs standard (skill, docs-check workflow, markdownlint config). A repo-level standard with no option or hook;
  // the metric is the docs-check workflow's findings per docs-touching PR, which should trend down as the standard is followed.
  { id: 'docs_standard', class: T, options: [], hooks: [], guards: [], cost: 'none', saving: null, benefit: obs('docs-check findings per docs-touching PR, trending down') },
  { id: 'code_store', class: T, infrastructure: true, options: ['code_store', 'code_store_roots', 'code_store_excludes', 'transcript_store', 'transcript_store_keep_days'], hooks: ['code-store.mjs'], guards: [], cost: 'none',
    saving: none('storage for code_index and lesson_recall'), benefit: null },
  // Safety: machine contention (out-of-memory and stalled runs); the benefit is heavy runs that waited for another one.
  { id: 'resource_gate', class: S, options: ['resource_gate*', 'worktree_remove_safe', 'node_switch_command', 'cloud_test_hint_min', 'shared_resources_line', 'reap_*', 'lease_tmp_*', 'stuck_holder_policy', 'live_capacity',
      'capacity_per_agent_mb', 'capacity_headroom_gb', 'capacity_concurrency_threshold'],
    hooks: [], guards: [], cost: 'inject', saving: null,
    benefit: src('heavy runs serialized behind another heavy run', 'grants.jsonl', 'resource_gate_serialized') },
  // 0.36.1: the line moved into the resource_gate session line (advisory-b); the option is a deprecated no-op.
  { id: 'capacity_probe', class: T, options: ['capacity_probe', 'interrupted_worker_notice'], hooks: [], guards: [], cost: 'none',
    saving: none('overload avoided'), benefit: null, proposed: 'merge:resource_gate' },
  // Safety: a broken or stale ladder is a failure.
  { id: 'ladder_check', class: S, options: ['ladder_check'], hooks: ['ladder-check.mjs'], guards: [], cost: 'inject', saving: null,
    benefit: src('broken, missing or stale-copy ladders caught', 'telemetry/ladder-check.jsonl', 'ladder_caught') },
  // compact_window_drift_pct is read by the scout detector (scripts/detect.mjs) that signals a moved auto-compact window.
  { id: 'scout_surface', class: T, options: ['scout_*', 'compact_window_drift_pct'], hooks: ['scout-surface.mjs'], guards: [], cost: 'inject', saving: none('findings surfaced'), benefit: null,
    proposed: 'merge:session_signals' },

  // --- Safety: incidents prevented, never tokens -----------------------------------------------------------------
  { id: 'python_stdin_guard', class: S, options: ['python_stdin_guard'], hooks: [], guards: ['python-stdin'], cost: 'deny', saving: null, benefit: obs('blocked python-from-stdin runs') },
  { id: 'kill_by_name_guard', class: S, options: ['kill_by_name_guard'], hooks: [], guards: ['kill-by-name'], cost: 'deny', saving: null, benefit: obs('blocked kill-by-name commands') },
  { id: 'env_dump_guard', class: S, options: ['env_dump_guard'], hooks: [], guards: ['env-dump'], cost: 'deny', saving: null, benefit: obs('blocked environment dumps') },
  { id: 'push_delete_guard', class: S, options: [], hooks: [], guards: ['push-delete', 'plugin-uninstall'], cost: 'deny', saving: null, benefit: obs('blocked remote deletions') },
  { id: 'main_checkout_guard', class: S, options: ['main_checkout_*'], hooks: ['main-checkout-guard.mjs'], guards: ['main-checkout'], cost: 'inject+deny', saving: null,
    benefit: obs('blocked edits in the main checkout') },
  { id: 'release_hold', class: S, options: ['release_watch*', 'catchup_note'], hooks: ['hold-message.mjs'], guards: ['release-hold'], cost: 'inject+deny', saving: null,
    benefit: obs('release or install commands held') },
  { id: 'release_watch_flags_only', class: T, options: [], hooks: [], guards: [], cost: 'none', saving: null,
    benefit: obs('characters read per watch check (release-watch status: summary, --flags-only or --json instead of the full text), trending down') },

  // --- Telemetry (infrastructure: no prompt text, cost still reported) ------------------------------------------
  { id: 'telemetry', class: T, options: ['telemetry_*', 'hook_timing_telemetry', 'hook_dispatch_mode', 'holdout_*'], hooks: ['telemetry-send.mjs', 'settings-journal.mjs', 'interrupt-event.mjs', 'dispatch.mjs'], guards: [],
    cost: 'none', infrastructure: true, saving: none('measurement for the other features'), benefit: null },

  { id: 'feature_ledger', class: T, options: ['feature_ledger'], hooks: [], guards: [], cost: 'none', infrastructure: true, saving: none('measurement for the other features'), benefit: null },

  // --- Tooling and reports (no prompt text beyond a short notice) -----------------------------------------------
  // Safety: a stale plugin copy runs the wrong rules for days; the benefit is flagged stale sessions that then ran the installed version.
  { id: 'self_update', class: S, options: ['version_notice'], hooks: ['self-update.mjs'], guards: [], cost: 'inject', saving: null,
    benefit: src('stale-copy sessions flagged that then ran the installed version', 'telemetry/self-update.jsonl', 'self_update_recovered') },
  // No holdout: the option named like the feature (session_signals) does not exist in the manifest, and holding out 'off' would
  // flip live_sessions and overdue_worker_warning as well as the signals rows. It stays out of the default holdout_features list.
  { id: 'session_signals', class: T, options: ['coverage_partial_ratio', 'cache_advisor_max_ms', 'live_sessions', 'related_repos', 'overdue_worker_*'], hooks: ['session-delta.mjs'], guards: [],
    cost: 'inject', saving: hold('operator corrections per session and directive re-types, held-out vs control'), benefit: null },
  // Safety: the benefit is unpinned routine creates and updates that were denied.
  { id: 'routine_pins', class: S, options: ['routine_*', 'scheduled_task_worktree_guard', 'pinned_model_check'], hooks: ['cloud-routine-pin.mjs', 'routine-pin-check.mjs', 'routine-placement.mjs'], guards: [],
    cost: 'inject', saving: null, benefit: src('unpinned routine creates and updates denied', 'telemetry/denials.jsonl', 'routine_pin_denied') },
  // Safety: 9 watches once failed silently for 13 hours; the benefit is failed watches surfaced and later relisted connected.
  { id: 'artifact_watch', class: S, options: ['artifact_watch_alerts'], hooks: ['artifact-watch.mjs', 'artifact-watch-start.mjs'], guards: [], cost: 'inject', saving: null,
    benefit: src('failed artifact watches surfaced and later repaired', 'telemetry/artifact-watch.jsonl', 'artifact_watch_repaired') },
  // The npm library watch (scout detector). Injects nothing (scout-surface hides the kind), so cost is none. Benefit: flags the
  // operator acted on (ack adopt or evaluate). No hook script of its own: the scout runs it.
  { id: 'oss_watch', class: S, options: ['oss_watch'], hooks: [], guards: [], cost: 'none', saving: null,
    benefit: src('library flags the operator adopted or chose to evaluate', 'telemetry/oss-watch.jsonl', 'oss_watch_adopted') },
  { id: 'project_tier', class: T, options: [], hooks: ['project-tier.mjs'], guards: [], cost: 'inject',
    saving: est('low-risk writers that skipped a reviewer x median review units at that risk', 'project_tier'), benefit: null },
  // window_check was split out of the retired status_checks (2026-12-07): the operator's hard rule is that nothing may open a window.
  // It keeps the status-checks log (telemetry/status-checks.jsonl) its benefit reads.
  { id: 'window_check', class: S, options: ['window_check'], hooks: ['window-check.mjs'], guards: [], cost: 'inject', saving: null,
    benefit: src('window-opening notes followed by a windowsHide fix to the same file', 'telemetry/status-checks.jsonl', 'window_check_resolved') },
  { id: 'publication_leak', class: S, options: ['publication_leak*'], hooks: [], guards: [], cost: 'none', saving: null, benefit: obs('leaks found by the sweep') },
  // No holdout: turning the option off also stops the meter writing allowance.jsonl, so there would be no control data. The
  // allowance_overrun counter (allowance.jsonl) is reported as entry.allowance.
  { id: 'plan_allowance', class: T, options: ['plan_allowance', 'allowance_notice_pct', 'weekly_limit_units', 'claude_accounts', 'daily_pace_target_pct', 'usage_analysis*'],
    hooks: ['plan-meter-sample.mjs'], guards: [], cost: 'inject', saving: hold('allowance overrun per budgeted worker, held-out vs control'), benefit: null },
  { id: 'api_budget', class: T, options: ['api_*'], hooks: [], guards: [], cost: 'none',
    saving: est('plan units displaced by API-routed reviews (plan-equivalent units of the same risk tier)', 'api_budget'), benefit: null },
  // Infrastructure: a backup; injects nothing.
  { id: 'memory_vault', class: T, options: ['memory_vault', 'memory_doctor', 'memory_archive_prefixes', 'memory_budget_tokens'], hooks: [], guards: [], cost: 'none', infrastructure: true,
    saving: none('memory kept lean'), benefit: null },
  // Infrastructure: maintainer reports; no prompt text.
  { id: 'daily_ops', class: T, options: ['daily_checkup', 'decision_register'], hooks: [], guards: [], cost: 'none', infrastructure: true,
    saving: none('decisions recorded'), benefit: null },
];

// Features removed from the registry (0.36.18: they showed no measurable benefit). They are not current features: the ledger does not
// list them. They stay here only so that old data still reads cleanly: a transcript scanned now that holds text one of their hooks
// put in a context is charged to the retired id (and dropped from the report) instead of landing under '(unattributed)' or under
// another feature, and the hook stubs that remain on disk for sessions that still call them are not "unmapped hooks".
//   id     the retired feature id (it still appears in old ledger files, telemetry and history)
//   since  the release that removed it
//   hooks  hook script file names it ran (the files may remain as no-op stubs)
export const RETIRED_FEATURES = [
  { id: 'memory_budget', since: '0.36.18', hooks: ['memory-budget.mjs'] },
  { id: 'compact_floor', since: '0.36.18', hooks: ['compact-floor.mjs'] },
  { id: 'mcp_failure', since: '0.36.18', hooks: ['mcp-failure.mjs'] },
  { id: 'status_checks', since: '0.36.18', hooks: ['chip-check.mjs', 'publish-check.mjs'] },
  { id: 'code_graph', since: '0.36.21', hooks: [] }, // no hook of its own: its nudge text is found by the [code-graph] marker in feature-ledger-lib.mjs
];

// The retired feature that ran a hook script, or null.
export function retiredFeatureOfHook(file, retired = RETIRED_FEATURES) {
  return retired.find((e) => e.hooks.includes(file))?.id || null;
}

// True when the id belongs to a retired feature (its old rows are history, not a current feature).
export function isRetiredFeature(id, retired = RETIRED_FEATURES) {
  return retired.some((e) => e.id === id);
}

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

const OFF_LIKE = /^(off|false|0|no|none|disabled)$/i;

// A registry whose shape breaks the rules above: returns a list of problem strings (empty = valid).
// opts.defaults (optional): Map or object of option id -> declared default; when given, a holdout whose owned option (the
// option named like the feature) has a default equal to the held-out mode is reported (a holdout equal to the default is a no-op).
export function registryProblems(registry = REGISTRY, opts = {}) {
  const out = [];
  const seen = new Set();
  const guards = new Map();
  const ids = new Set(registry.map((e) => e.id));
  const defaults = opts.defaults instanceof Map ? opts.defaults : new Map(Object.entries(opts.defaults || {}));
  for (const e of registry) {
    if (seen.has(e.id)) out.push(`duplicate id ${e.id}`);
    seen.add(e.id);
    if (e.class !== 'token' && e.class !== 'safety') out.push(`${e.id}: class must be token or safety`);
    if (!['inject', 'deny', 'inject+deny', 'none'].includes(e.cost)) out.push(`${e.id}: bad cost kind`);
    if (!e.saving && !e.benefit) out.push(`${e.id}: needs a saving or a benefit`);
    if (e.saving && !['estimator', 'holdout', 'none'].includes(e.saving.method)) out.push(`${e.id}: bad saving method`);
    if (e.saving && e.saving.estimator !== undefined && (e.saving.method !== 'estimator' || e.saving.estimator !== e.id)) out.push(`${e.id}: estimator id must equal the feature id`);
    if (e.benefit && e.benefit.method !== 'observed') out.push(`${e.id}: benefit method must be observed`);
    if (e.benefit && e.benefit.source !== undefined) {
      const s = e.benefit.source;
      if (!s || typeof s !== 'object' || typeof s.file !== 'string' || !Object.hasOwn(BENEFIT_SOURCE_KEYS, s.file) || typeof s.where !== 'string') out.push(`${e.id}: benefit.source.file must be one of BENEFIT_SOURCE_KEYS`);
      else if (!BENEFIT_FILTER_KEYS.includes(s.where)) out.push(`${e.id}: benefit.source.where ${s.where} is not a filter key`);
    }
    if (e.class === 'safety' && (e.saving || !e.benefit)) out.push(`${e.id}: safety is measured by incidents prevented only`);
    if (e.infrastructure && e.cost.startsWith('inject')) out.push(`${e.id}: infrastructure may not inject text`);
    if (e.proposed !== undefined) {
      const m = typeof e.proposed === 'string' ? /^(deprecate|merge:([a-z_]+))$/.exec(e.proposed) : null;
      if (!m) out.push(`${e.id}: proposed must be deprecate or merge:<feature id>`);
      else if (m[2] && (m[2] === e.id || !ids.has(m[2]))) out.push(`${e.id}: proposed merge target ${m[2]} is not another feature`);
    }
    if (e.holdout) {
      if (e.class !== 'token' || e.infrastructure) out.push(`${e.id}: only a token, non-infrastructure feature may carry a holdout${e.class === 'safety' ? ' (a safety entry carries no holdout)' : ''}`);
      if (e.holdout.mode !== 'off' && e.holdout.mode !== 'step') out.push(`${e.id}: holdout mode must be off or step`);
      const o = e.holdout.outcome;
      if (o !== undefined) {
        if (!o || typeof o !== 'object' || !OUTCOME_NAMES.includes(o.counter)) out.push(`${e.id}: holdout outcome counter ${o && o.counter} is not in OUTCOME_NAMES`);
        if (!o || typeof o !== 'object' || typeof o.unitsPer !== 'number' || !Number.isFinite(o.unitsPer) || !(o.unitsPer > 0)) out.push(`${e.id}: holdout outcome unitsPer must be a positive number`);
      }
      if (defaults.has(e.id) && !e.holdout.shippedOff) {
        const d = defaults.get(e.id);
        const stepBase = /^block$/i.test(String(d ?? '')) ? 'block' : OFF_LIKE.test(String(d ?? '').trim()) ? 'off' : 'warn';
        if (e.holdout.mode === 'off' ? OFF_LIKE.test(String(d ?? '').trim()) : stepBase === 'off') out.push(`${e.id}: holdout mode ${e.holdout.mode} equals the option default ${JSON.stringify(d)}`);
      }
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
