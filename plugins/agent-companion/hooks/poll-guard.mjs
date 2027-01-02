// Guard (b) — polling wakes (cache-advisor deliverable 7). PreToolUse on
// ScheduleWakeup / Monitor. ADVISORY ONLY: a hint via systemMessage, never a
// block — see hooks/lib/poll-guard.mjs for the detection doctrine and a
// pure, unit-testable evaluate(). Fail-open everywhere: a missing/unreadable
// transcript, a malformed payload, or any thrown error all fall through to
// passthrough() with no hint, never a stall or a block.
//
// Kill switch: plugin option `poll_guard` (default true).
// Reviewer sessions (env AC_REVIEWER_SESSION=1, set by the SDK API-review engine): the Bash/PowerShell safety denials below stay on; the
// worker one-wait advisory and the poll guard are off.
//
// Bash and PowerShell also get the process-kill deny (lib/process-kill-guard.mjs: kill_by_name_guard, plugin uninstall).
// Bash on win32 also gets the python_stdin_guard DENY (hooks/lib/python-stdin.mjs): the only
// blocking path for the main thread; worker_wait_guard (0.31.23) can refuse a worker repeat loop, see below.
//
// Also PreToolUse on Bash / PowerShell, for SUBAGENTS only: the worker one-wait
// rule (workerWaitPattern in lib/poll-guard.mjs). A sleep, poll or watch loop in
// a worker gets one additionalContext line (the model sees it; the lead keeps its
// own rule), and every match is logged to telemetry/worker-wait.jsonl. Kill switch:
// `worker_wait_advisory` (default true). Since 0.31.23 option `worker_wait_guard`
// (hint | deny-repeat | off, default deny-repeat) adds a DENY for a repeat match by the
// same agent within `worker_wait_repeat_window_minutes` of its previous match (see
// workerWaitDecision in lib/poll-guard.mjs); `hint` is the earlier hint-only behaviour.

import {
  readStdin, opt, optNoHoldout, passthrough, deny, callerTranscriptPath, tailRecords, callerIsSubagent, appendLog, recordDenial, isReviewerSession, writeAndExit,
} from './lib/context.mjs';
import { pythonStdinGuard } from './lib/python-stdin.mjs';
import { processGuard } from './lib/process-kill-guard.mjs';
import { envDumpGuard } from './lib/env-dump-guard.mjs';
import { pushDeleteGuard } from './lib/push-delete-guard.mjs';
import { claimOnce, readStamp, writeStamp } from './lib/subagent-context.mjs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { busyLoopMode, waitLoopDeny } from './lib/busy-loop.mjs';
import { loopDenyReason } from './lib/loop-alternatives.mjs';
import {
  evaluate, POLL_TOOLS, TAIL_BYTES, workerWaitPattern, workerWaitHint, workerWaitDenyText, workerWaitDecision,
  workerWaitMode, WORKER_WAIT_WINDOW_MINUTES,
  ghWatchMode, ghWatchTargets, ghWatchKey, ghWatchTtlMs, ghWatchFresh, ghWatchDenyText, ghWatchSameCommandDenyText, GH_PREFILTER,
} from './lib/poll-guard.mjs';

// The clock; AGENT_COMPANION_FAKE_NOW (an ISO time) moves it for tests.
function fakeNowMs() {
  const fake = process.env.AGENT_COMPANION_FAKE_NOW;
  if (fake) { const t = Date.parse(fake); if (Number.isFinite(t)) return t; }
  return Date.now();
}

// One claim on a gh watch target: { ok: true } (this call holds the claim now, or it is its own re-check) or { ok: false, stamp } (a
// fresh claim by another call). The claim is a stamp; claimOnce on a key made of the stale stamp's time decides between concurrent
// callers (parallel hooks of one assistant turn), so exactly one of them wins a stale or empty key. A loser waits a few ms for the
// winner's stamp; if none comes (the winner died) the loser takes the claim itself, so a crash never locks a key.
function claimGhWatch(key, ttlMs, now, p) {
  if (!key) return { ok: true };
  const mine = { t: now, ttl: ttlMs, id: typeof p.tool_use_id === 'string' ? p.tool_use_id : null, s: String(p.session_id ?? ''), a: String(p.agent_id ?? '') };
  const prev = readStamp(key);
  if (ghWatchFresh(prev, now)) return prev.id && prev.id === mine.id ? { ok: true } : { ok: false, stamp: prev };
  const gen = key + '-after-' + (prev && Number.isFinite(prev.t) ? prev.t : 0);
  if (claimOnce(gen)) { writeStamp(key, mine); return { ok: true }; }
  for (let i = 0; i < 10; i++) {
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } catch { /* no wait */ }
    const s = readStamp(key);
    if (ghWatchFresh(s, now)) return { ok: false, stamp: s };
  }
  writeStamp(key, mine);
  return { ok: true };
}

// gh watch guard (0.36.16, option gh_watch_guard deny | off): while a fresh claim exists for the same repo and run (or PR), a second
// `gh run watch` / `gh pr checks --watch` from ANY caller (lead or subagent, any session) is refused, and so is one command that holds
// two watches on one key; see ghWatch* in lib/poll-guard.mjs. The claim is a stamp (readStamp / writeStamp / claimOnce) keyed
// gh-watch-<repo>-<run|pr>-<id>, not by agent. Reviewer sessions are exempt. Only a command that mentions `gh` is read at all (the
// hot path pays nothing else). Fail-open: a throw in here passes the call.
//
// It runs from finish(), that is AFTER the python-stdin deny and after the worker one-wait decision: a call this hook refuses for
// those reasons never takes a claim (a worker's refused second watch used to leave one behind, and the lead was then told another
// task was watching). A claim taken in here is given back if a later deny of THIS hook fires (a second target of the same command
// that is already claimed). A deny by another dispatcher handler (the resource gate, bash-tail) comes after this hook has answered
// and cannot be undone from here: that claim stays until its TTL, which is the call's own lifetime (ghWatchTtlMs).
function ghWatchGuard(p, toolName) {
  const input = p.tool_input || {};
  const cmdText = typeof input.command === 'string' ? input.command : '';
  if (!GH_PREFILTER.test(cmdText) || isReviewerSession() || ghWatchMode(optNoHoldout('gh_watch_guard', 'deny')) !== 'deny') return;
  const targets = ghWatchTargets(cmdText);
  if (!targets.length) return;
  const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd();
  const now = fakeNowMs();
  const root = process.env.CLAUDE_PLUGIN_ROOT || fileURLToPath(new URL('..', import.meta.url));
  const keyed = targets.map((t) => ({ t, key: ghWatchKey(t, cwd) })).filter((x) => x.key);
  const refuse = (rule, text, detail) => {
    appendLog('worker-wait.jsonl', {
      ts: new Date().toISOString(), session_id: p.session_id || null, agent_id: p.agent_id,
      agent_type: p.agent_type || null, tool: toolName, kind: 'gh-watch', first: false, action: 'deny',
    });
    try { recordDenial('gh-watch', p, detail, 'deny', { rule }); } catch { /* telemetry never blocks */ }
    deny(text);
  };
  const seen = new Set();
  for (const { t, key } of keyed) {
    if (t.fanout || seen.has(key)) refuse('same-command', ghWatchSameCommandDenyText(root, t), `${t.sub === 'run' ? 'run' : 'PR'} watch started more than once by one command`);
    seen.add(key);
  }
  if (!keyed.length) return;
  const ttl = ghWatchTtlMs(cmdText, { background: input.run_in_background === true, toolTimeoutMs: input.timeout });
  const taken = [];
  for (const { t, key } of keyed) {
    const claim = claimGhWatch(key, ttl, now, p);
    if (claim.ok) { taken.push(key); continue; }
    // Give back what this call took a moment ago: it is refused as a whole, so it holds no claim. A fresh t keeps the
    // claim-after generation unused, so the next caller wins it cleanly.
    for (const k of taken) writeStamp(k, { t: now, released: true });
    refuse('claimed-target', ghWatchDenyText(root, t, claim.stamp && claim.stamp.t), `second ${t.sub === 'run' ? 'run' : 'PR'} watch on a claimed target`);
  }
}

// The hint, and NO permissionDecision: "allow" would also skip the permission
// prompt for the ScheduleWakeup / Monitor call, which advice has no business
// deciding. Without a decision the normal permission flow applies.
function hint(systemMessage) {
  // The text can echo the Monitor call's description, so it goes out whole (writeAndExit, context.mjs).
  writeAndExit(JSON.stringify({
    ...(systemMessage ? { systemMessage } : {}),
    hookSpecificOutput: { hookEventName: 'PreToolUse' },
  }));
}

try {
  const p = readStdin();
  const toolName = p.tool_name;

  if (toolName === 'Bash' || toolName === 'PowerShell') {
    // python_stdin_guard (0.31.18): a DENY path in this hook (worker_wait_guard is the other), separate from the advisories
    // below. Bash on win32 only; fail-open (any error falls through to the advisory path).
    // In warn mode the python note does not end the hook: the worker one-wait advisory (and its telemetry row) still run,
    // and the two additionalContext strings go out together.
    let pyNote = null;
    // process_kill guards (0.31.25), Bash and PowerShell on every platform: kill-by-name (kill_by_name_guard deny|warn|off,
    // default deny) and `claude plugin uninstall` (always denied). Fail-open like the rest of this block.
    try {
      const pk = processGuard(p, { mode: String(opt('kill_by_name_guard', 'deny')) });
      if (pk) {
        try { recordDenial(pk.kind, p, pk.detail, pk.mode === 'warn' ? 'warn' : 'deny', { rule: pk.rule }); } catch { /* telemetry never blocks */ }
        if (pk.mode === 'deny') deny(pk.message);
        pyNote = pk.message;
      }
    } catch { /* fail open */ }
    // env_dump_guard (0.31.25): bulk environment-value dumps and prints of secret-named variables (deny|warn|off, default deny).
    try {
      const ed = envDumpGuard(p, { mode: String(opt('env_dump_guard', 'deny')) });
      if (ed) {
        try { recordDenial(ed.kind, p, ed.detail, ed.mode === 'warn' ? 'warn' : 'deny', { rule: ed.rule }); } catch { /* telemetry never blocks */ }
        if (ed.mode === 'deny') deny(ed.message);
        pyNote = [pyNote, ed.message].filter(Boolean).join('\n\n');
      }
    } catch { /* fail open */ }
    // push_delete_guard (0.31.30): a git push that deletes remote refs (`:ref`, `+:ref`, --delete, -d, --prune,
    // --mirror) needs `# guard-ack: destructive-git` (lib/push-delete-guard.mjs). Always deny; fail-open.
    try {
      const pd = pushDeleteGuard(p);
      if (pd) {
        try { recordDenial(pd.kind, p, pd.detail, 'deny', { rule: pd.rule, tip_merged: pd.tipMerged }); } catch { /* telemetry never blocks */ }
        deny(pd.message);
      }
    } catch { /* fail open */ }
    if (toolName === 'Bash') {
      try {
        const mode = String(opt('python_stdin_guard', 'deny')).toLowerCase();
        // An empty heredoc on `-` is corrected by bash-tail.mjs, not refused: the guard stands down for exactly the commands that
        // bash-tail rewrites (the same predicate, lib/python-stdin.mjs). When the settings-rule check cannot load, nothing stands down.
        let hit = () => true;
        const cmdText = String(((p.tool_input || {}).command) ?? '');
        if (mode === 'deny' && /<</.test(cmdText) && /py/i.test(cmdText)) { try { hit = (await import('./lib/worker-wait-rewrite.mjs')).permissionHit; } catch { /* keeps the refusal */ } }
        const capNum = Number(opt('max_wrapped_command_chars', 26000));
        const py = pythonStdinGuard(p, { mode, hit, cap: Number.isFinite(capNum) && capNum > 0 ? capNum : 0 });
        if (py && py.mode === 'deny') deny(py.message);
        if (py) pyNote = [pyNote, py.message].filter(Boolean).join('\n\n');
      } catch { /* fail open */ }
    }
    const finish = (advisory) => {
      // Every way out of this block that is not a deny comes through here, so the gh watch claim is taken only for a call that runs.
      try { ghWatchGuard(p, toolName); } catch { /* fail open */ }
      const parts = [pyNote, advisory].filter(Boolean);
      if (!parts.length) passthrough();
      writeAndExit(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: parts.join('\n\n') },
      }));
    };
    const mode = workerWaitMode(opt('worker_wait_guard', 'deny-repeat'));
    // A reviewer session (AC_REVIEWER_SESSION, hooks/lib/context.mjs) keeps the safety denials above and skips the worker one-wait advisory.
    if (isReviewerSession() || !callerIsSubagent(p) || !opt('worker_wait_advisory', true) || mode === 'off') finish(null);
    const input = p.tool_input || {};
    const hit = workerWaitPattern(input.command, { background: input.run_in_background === true });
    if (!hit) finish(null);
    const windowMinutes = Math.max(1, opt('worker_wait_repeat_window_minutes', WORKER_WAIT_WINDOW_MINUTES));
    const key = 'worker-wait-' + p.agent_id;
    const now = fakeNowMs();
    const prev = mode === 'deny-repeat' ? readStamp(key) : null;
    const firstClaim = claimOnce(key);
    const d = workerWaitDecision({
      mode, prev, sessionId: p.session_id, nowMs: now, windowMs: windowMinutes * 60000, firstClaim,
    });
    if (mode === 'deny-repeat') writeStamp(key, { s: String(p.session_id ?? ''), t: now });
    // The row records the real outcome: a repeat that bash-tail will rewrite is 'stand-down', not 'deny' (release-watch counts
    // 'deny' rows as refusals). The predicate is lib/worker-wait-rewrite.mjs's, the one bash-tail.mjs acts on (a dynamic import: it
    // loads the resource gate and the tail wrapper, needed only on this rare path).
    let rewrites = false;
    let predicateError = null;
    if (d.action === 'deny' && toolName === 'Bash' && opt('worker_wait_rewrite', true)) {
      try { rewrites = (await import('./lib/worker-wait-rewrite.mjs')).tailWillRewriteWait(p, now); } catch (e) { predicateError = String(e && (e.code || e.message) || e).slice(0, 120); }
    }
    appendLog('worker-wait.jsonl', {
      ts: new Date().toISOString(), session_id: p.session_id || null, agent_id: p.agent_id,
      agent_type: p.agent_type || null, tool: toolName, kind: hit.kind, first: d.first, action: rewrites ? 'stand-down' : d.action,
      ...(predicateError ? { predicate_error: predicateError } : {}),
    });
    if (d.action === 'silent') finish(null);
    const root = process.env.CLAUDE_PLUGIN_ROOT || fileURLToPath(new URL('..', import.meta.url));
    if (d.action === 'deny') {
      // A repeat wait on Bash is not refused: it is run as the one sanctioned wait (run_in_background), so the agent
      // spends no round trip on a retry. Anything the rewrite cannot do safely falls through to the refusal below.
      // bash-tail.mjs is the one hook that rewrites shell calls (one rewrite per call survives), so it does this rewrite; this
      // hook just stays out of the way. A command bash-tail rewrites for another reason keeps the refusal below.
      // Residual case: bash-tail crashing or timing out after this hook stood down cannot be seen from here; the wait then runs in
      // the foreground. A predicate that cannot be loaded or run keeps the refusal (bash-tail imports the same module, so it cannot
      // rewrite either) and is logged in the row above (predicate_error).
      if (rewrites) finish(null);
      const text = workerWaitDenyText(root, windowMinutes);
      recordDenial('worker-wait', p, `${hit.kind} repeat within ${windowMinutes} min of the one-wait notice`, 'deny', { rule: 'repeat-wait' });
      deny(text);
    }
    finish(workerWaitHint(root, { denyRepeat: mode === 'deny-repeat', windowMinutes }));
  }

  if (!POLL_TOOLS.includes(toolName) || isReviewerSession()) passthrough(); // the poll guard is lead doctrine: off in a reviewer session
  const input = p.tool_input || {};
  // A short hash of the Monitor command (never its text): rows with the same hash show that a warned loop was armed again.
  const monitorHash = toolName === 'Monitor' && typeof input.command === 'string'
    ? createHash('sha1').update(input.command).digest('hex').slice(0, 16) : null;
  // 0.36.6: Monitor with a loop that re-checks (until / while / for (;;)) is a watcher: refused, with the one alternative that fits
  // what it waits on. A stream (`tail -f x | grep ...`, `... | while read`) is not a loop that re-checks and passes. Option
  // poll_guard_busy_loop: deny (the default) | warn (note only) | off. Logged in denials.jsonl under this guard, outcome deny.
  // The deny reads the options WITHOUT the feature holdout (optNoHoldout): a held-out session keeps this brake (the holdout measures
  // the advice below, not whether a runaway loop is stopped).
  if (toolName === 'Monitor' && optNoHoldout('poll_guard', true) && typeof input.command === 'string') {
    const bmode = busyLoopMode(optNoHoldout('poll_guard_busy_loop', 'deny'));
    const wd = bmode === 'off' ? null : waitLoopDeny(input.command, 'bash', { monitor: true });
    if (wd) {
      const reason = loopDenyReason(wd.kind, process.env.CLAUDE_PLUGIN_ROOT || fileURLToPath(new URL('..', import.meta.url)), { tool: 'Monitor', worker: callerIsSubagent(p) });
      if (bmode === 'warn') {
        try { recordDenial('poll-guard', p, `monitor-loop ${wd.kind}: Monitor`, 'warn', { rule: `monitor-loop-${wd.kind}`, monitor_hash: monitorHash }); } catch { /* telemetry never blocks */ }
        hint(reason);
      }
      try { recordDenial('poll-guard', p, `monitor-loop ${wd.kind}: Monitor`, 'deny', { rule: `monitor-loop-${wd.kind}`, monitor_hash: monitorHash }); } catch { /* telemetry never blocks */ }
      deny(reason);
    }
  }
  if (!opt('poll_guard', true)) passthrough(); // the advisory hints below: the holdout steps these down
  const path = callerTranscriptPath(p);
  // Both assistant tool_use lines (launches) AND user task-notification
  // lines (their completions) are needed — hasInFlightLaunch() pairs the
  // two (see hooks/lib/poll-guard.mjs) — so the cheap substring prefilter
  // keeps both kinds and drops everything else (prompts, tool results with
  // no notification wrapper, ...).
  const records = path
    ? tailRecords(path, {
      bytes: opt('poll_guard_tail_bytes', TAIL_BYTES),
      filter: (line) => line.includes('"type":"assistant"')
        || (line.includes('"type":"user"') && (line.includes('task-notification') || line.includes('"isMeta":true'))),
    })
    : [];

  const result = evaluate({
    toolName,
    input,
    records,
    opts: {
      noopStreak: opt('poll_guard_noop_streak', 2),
      shortDelaySeconds: opt('poll_guard_short_delay_seconds', 600),
      monitorRearmStreak: opt('poll_guard_monitor_rearm_streak', 2),
      monitorShortTimeoutMs: opt('poll_guard_monitor_short_timeout_ms', 600000),
    },
  });

  if (result) {
    // Count the fire in denials.jsonl like the other guards (outcome warn: advice, the call runs).
    try { recordDenial('poll-guard', p, `${result.kind || 'poll'}: ${toolName}`, 'warn', { rule: result.kind || 'poll', monitor_hash: monitorHash }); } catch { /* telemetry never blocks */ }
    hint(result.hint);
  }
} catch {
  // fail open — this guard is advice, not enforcement
}
passthrough();
