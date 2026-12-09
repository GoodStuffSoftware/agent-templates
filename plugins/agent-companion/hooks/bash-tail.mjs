// PreToolUse on Bash: the ONE hook that rewrites a Bash command's input.
//
// Only one PreToolUse hook's updatedInput survives a call, so the rewrites live
// here, in a fixed order, as one `updatedInput`:
//   0. worktree remove (hooks/lib/worktree-remove.mjs, scripts/worktree-remove-safe.mjs):
//      `git worktree remove <tree>` of a tree holding a Windows junction or a directory
//      symlink is rewritten IN PLACE to the safe script, which unlinks each link first
//      (git follows a junction and empties its target). Bash: updatedInput; PowerShell:
//      a denial carrying the rewritten command unless resource_gate_powershell_rewrite.
//      A line it cannot rewrite cleanly is denied. Option worktree_remove_safe (default
//      true). Not seen: `bash -c "..."`, `xargs git worktree remove`, aliases and functions.
//   0-nvm. `nvm use <version>` (hooks/lib/node-switch.mjs): each such segment is replaced in place, silently, by
//      the command in option node_switch_command ({version} placeholder; default empty = off), in both tools.
//   0a-busy. busy-loop guard (hooks/lib/busy-loop.mjs): a loop that waits on a file, log, CI or process is refused with the right alternative; any other polling loop with no pause gets one (option poll_guard_busy_loop: rewrite | warn | off).
//   0b. wait-loop cap (hooks/lib/wait-cap.mjs): a background command's unbounded `until/while ... sleep`
//      loop gets a $SECONDS deadline (option wait_loop_cap_minutes, default 60, 0 = off).
//   1. resource gate (hooks/lib/resource-gate.mjs): a heavy command (full test
//      suite, E2E, emulator, gradle...) is sent through the machine-wide resource
//      queue. Setting resource_gate: rewrite | deny | hint | off, default deny.
//      deny and hint end or annotate the call; rewrite replaces the whole command
//      line (after a leading `cd <dir> &&`) with `node <launcher> run --class <id>
//      --shell bash -- '<line>'`, which runs the line unchanged in bash.
//   2. output tail (below): a known long-runner's output goes to a file and only
//      its tail comes back. It analyzes the command as steps 0 and 1 left it
//      (the worktree-remove rewrite included) and wraps that, so all survive together.
//
// The output tail: send a known long-runner's output to a file and return
// only its tail (plus the file's path). Rules and the generated shell:
// hooks/lib/bash-tail.mjs. Decision record: docs/adr/0004-bash-output-tail.md.
//
// Runs for the main thread AND for subagents (the 2026-10-02 measurement put
// 78% of plan units in subagents). Returns `updatedInput` with NO
// permissionDecision, exactly as spawn-guard does: "allow" would skip the
// permission prompt, which is not this hook's call to make. A command that is
// not a known long-runner, or is piped, redirected, backgrounded and so on,
// passes through with no output at all.
//
// bash_tail (default true) is the opt-out: `false`, or
// CLAUDE_PLUGIN_OPTION_BASH_TAIL=0 in the environment.
// bash_tail_permission_modes (default "bypassPermissions"): the permission
// modes the rewrite applies in; see modeAllowed() for why. Independently of
// the mode, a command is left alone when a deny or ask rule from settings
// (user, project, local, managed) could match the original or a helper command
// the wrapper adds (readPermissionRules / blockingPermissionRule).
//
// Telemetry, telemetry/bash-tail.jsonl: `wrapped` rows (this hook) and
// `result` rows (written by the wrapper itself when the command finishes:
// exit code, lines, bytes, characters returned). `skipped` rows only for a
// command that WAS a known runner and was left alone, with the reason.
// The gate writes telemetry/resource-gate.jsonl (denied | hinted | rewritten | queued |
// fallback rows; `queued` = the command already runs through the queue wrapper, e.g. a retry after a denial: class, mode, command length; never the command text). The worktree-remove
// step writes `worktree-remove-denied` and `worktree-remove-rewritten` rows to the same stream
// (tool, command_chars, count; no mode or classes).

import { isReviewerSession, recordDenial, readStdin, opt, passthrough, noteAgentType, appendLog, telemetryDir, callerIsSubagent, isFixtureSession, writeAndExit } from './lib/context.mjs';
import { isServedCall } from './lib/delegation.mjs';
import {
  analyze, wrapCommand, outputTarget, pruneOldOutputs, modeAllowed, shellPath, TELEMETRY_STREAM, WRAP_MAX_CHARS_DEFAULT,
} from './lib/bash-tail.mjs';
import { diffCapTarget, diffCapWrap } from './lib/diff-cap.mjs';
import { worktreeRemoveDecision } from './lib/worktree-remove.mjs';
import { nodeSwitchRewrite } from './lib/node-switch.mjs';
import { busyLoopFix, busyLoopMode, waitLoopDeny, BUSY_LOOP_NOTE, BUSY_LOOP_TASK_NOTE } from './lib/busy-loop.mjs';
import { loopDenyReason } from './lib/loop-alternatives.mjs';
import { waitCapRewrite, WAIT_REWRITE_NOTE } from './lib/wait-cap.mjs';
import { tailWaitApplies, tailRewritesWait, tailStampKey, windowMinutesOpt, permissionHit } from './lib/worker-wait-rewrite.mjs';
import { readStamp, writeStamp } from './lib/subagent-context.mjs';
import { gateDecision, gateMode, DEFAULT_GATE_MODE, TELEMETRY_STREAM as GATE_STREAM } from './lib/resource-gate.mjs';
import { resolve as resolvePath, join as joinPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, statSync, readFileSync, mkdirSync, appendFileSync, realpathSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';

const SELF = fileURLToPath(import.meta.url);
// Realpaths on both sides: a plugin directory reached through a junction or symlink (the plugin cache) still compares equal to itself.
const IS_MAIN = (() => { try { return !!process.argv[1] && realpathSync(resolvePath(SELF)) === realpathSync(resolvePath(process.argv[1])); } catch { return false; } })();
const CI_CLI = resolvePath(SELF, '..', '..', 'scripts', 'code-index.mjs').replace(/\\/g, '/');
const CI_SHADOW_EVERY = 20;
const CI_LOGS_CONFIG = /(^|[\\/])(logs?|\.env)([\\/]|$)|\.(log|json|ya?ml|toml|ini|cfg|conf|env|properties|lock)$/i;
const CI_IDENT = /^[A-Za-z_][A-Za-z0-9_]{2,}$/;

// Shadow check (plan section 2). One rewrite in CI_SHADOW_EVERY also runs the real grep, in a detached hidden copy of this script
// (argv: --ci-shadow <orig> <cwd> <stamp> <session> <agent>). It compares the two outputs order-insensitively, writes a shadow row
// (result match|mismatch, missing = lines of the real grep the index answer lacks) and, on a mismatch, a time stamp; two stamps within
// 24 h switch rewrites off for that view (codeIndexRewrite reads them).
async function ciShadowMain([orig, cwd, stamp, sid, aid]) {
  try {
    const h = await import('./lib/code-index-hook.mjs');
    const a = spawnSync(process.execPath, [CI_CLI, 'grep', '--orig', Buffer.from(orig).toString('base64')], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });
    // The real grep runs the way the CLI's own fallback does: Git Bash, never System32's WSL bash.exe, the command's own words when there is none.
    const gc = await import('../scripts/lib/code-index/grep-compat.mjs');
    const b = gc.runOriginal(orig, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, stdin: 'ignore' });
    if (b.error) return;
    const lines = (t) => String(t || '').split('\n').filter(Boolean).sort();
    const x = lines(a.stdout); const y = lines(b.stdout);
    const have = new Set(x);
    const missing = y.filter((l) => !have.has(l)).length;
    const ok = missing === 0 && x.length === y.length;
    h.logRow('code_index', 'shadow', { session_id: sid, agent_id: aid }, { result: ok ? 'match' : 'mismatch', missing });
    if (!ok) appendFileSync(stamp, Date.now() + '\n');
  } catch { /* optional */ }
}

/**
 * Step 1c, code index grep rewrite (option code_index, off by default; the holdout turns it off per session). Returns { command } when a
 * grep/rg command is rewritten to `code-index.mjs grep --orig <b64>`, else null; each pass-through of a grep-like command writes a
 * telemetry/code-index.jsonl row {action:'rewrite', outcome:'pass:<reason>'}. A direct `code-index.mjs search` records its words as named
 * symbols. Read-only index access, fails open, no process except the detached shadow check.
 */
export async function codeIndexRewrite(p, command, { random = Math.random } = {}) {
  try {
    const h = await import('./lib/code-index-hook.mjs');
    if (!h.gateOn('code_index')) return null;
    const sid = String(p.session_id ?? ''); const aid = String(p.agent_id ?? '');
    const search = /code-index\.mjs"?\s+search\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
    if (search) for (const w of String(search[1] ?? search[2] ?? search[3]).split(/\s+/)) if (CI_IDENT.test(w)) h.noteNamedSymbol(sid, aid, w);
    const m = /^\s*(git\s+grep|grep|egrep|fgrep|rg|findstr)\b/.exec(command);
    if (!m) return null;
    const t0 = Date.now();
    const pass = (reason, extra = {}) => { h.logRow('code_index', 'rewrite', p, { tool: 'Bash', kind: 'grep-compat', outcome: 'pass:' + reason, ms: Date.now() - t0, ...extra }); return null; };
    if (m[1] === 'findstr' || /^git/.test(m[1])) return pass(m[1].replace(/\s+/g, '-'));
    const g = await import('../scripts/lib/code-index/grep-compat.mjs');
    const parsed = g.parseGrepCommand(command);
    if (!parsed.ok) return pass('parse');
    const comp = g.compileGrepPattern(parsed);
    if (comp.error) return pass('pattern');
    if (parsed.operands.some((o) => CI_LOGS_CONFIG.test(o))) return pass('logs-config');
    const root = h.findRoot(p.cwd || process.cwd());
    if (!root) return pass('no-repo');
    const r = await h.loadRepos();
    const key = r.hashId(r.normPath(root));
    const db = await h.openIndexRo();
    if (!db) return pass('no-index');
    let candidates;
    try {
      const view = db.prepare('SELECT view_id, head FROM view WHERE path = ?').get(r.normPath(root));
      if (!view) return pass('not-indexed');
      const head = r.readHead(root);
      if (head && view.head && head !== view.head) return pass('stale');
      candidates = g.dbIndex(db, view.view_id).candidates(comp.plan).length;
    } finally { h.closeQuiet(db); }
    const dirty = joinPath(h.indexDir(), 'dirty', key + '.jsonl');
    try { if (existsSync(dirty) && statSync(dirty).size > 0) return pass('dirty', { candidates }); } catch { /* ignore */ }
    const stamp = joinPath(h.indexDir(), 'shadow-' + key + '.log');
    try {
      const recent = readFileSync(stamp, 'utf8').split('\n').filter(Boolean).filter((t) => Date.now() - Number(t) < 86400000);
      if (recent.length >= 2) return pass('shadow-disabled', { candidates });
    } catch { /* no stamp */ }
    for (const t of comp.plan.tokens) if (CI_IDENT.test(t)) h.noteNamedSymbol(sid, aid, t);
    h.logRow('code_index', 'rewrite', p, { tool: 'Bash', kind: 'grep-compat', outcome: 'rewritten', candidates, fresh: true, ms: Date.now() - t0 });
    if (!process.env.AC_CODE_INDEX_NO_SHADOW && random() < 1 / CI_SHADOW_EVERY) {
      try {
        mkdirSync(h.indexDir(), { recursive: true });
        const c = spawn(process.execPath, [SELF, '--ci-shadow', command, p.cwd || process.cwd(), stamp, sid, aid], { detached: true, windowsHide: true, stdio: 'ignore' });
        c.on('error', () => {}); c.unref();
      } catch { /* the shadow check is optional */ }
    }
    return { command: 'node "' + CI_CLI + '" grep --orig ' + Buffer.from(command, 'utf8').toString('base64') };
  } catch { return null; }
}

function row(p, extra) {
  appendLog(TELEMETRY_STREAM, {
    at: new Date().toISOString(),
    session_id: String(p.session_id ?? ''),
    agent_type: p.agent_type,
    caller_is_subagent: callerIsSubagent(p),
    ...extra,
  });
}

function gateRow(p, extra) {
  appendLog(GATE_STREAM, {
    at: new Date().toISOString(),
    session_id: String(p.session_id ?? ''),
    agent_type: p.agent_type,
    caller_is_subagent: callerIsSubagent(p),
    ...extra,
  });
}

let input = null;
let gateCommand = null; // the command after step 1, when the gate rewrote it
let origCommand = null; // the caller's command, when step 0 rewrote it (steps 1 and 2 then see the rewritten text)
let bgRewrite = false; // step 0a made the call a background command (the worker one-wait rewrite)
let gateText = null; // additionalContext from step 1 (hint mode, rewrite note)
let busyNote = null; // the busy-loop note (step 0a-busy): step 1 sets gateText afresh, and this note must survive it

// What the call becomes once the tail step is done (or skipped): the gate's
// rewrite and note if there were any, otherwise nothing at all.
function finish(command, extra = {}) {
  const out = { hookEventName: 'PreToolUse' };
  const cmd = command ?? gateCommand ?? (origCommand ? input.command : null);
  if (cmd && input && cmd !== (origCommand ?? input.command)) out.updatedInput = { ...input, command: cmd };
  if (bgRewrite) out.updatedInput = { ...input, command: cmd ?? input.command, run_in_background: true };
  if (gateText) out.additionalContext = gateText;
  if (!out.updatedInput && !out.additionalContext) passthrough();
  Object.assign(out, extra);
  // updatedInput echoes the caller's whole command, so the reply can be large: send it whole (context.mjs).
  writeAndExit(JSON.stringify({ hookSpecificOutput: out }));
}

if (IS_MAIN && process.argv[2] === '--ci-shadow') { await ciShadowMain(process.argv.slice(3)); process.exit(0); }
if (IS_MAIN) try {
  const p = readStdin();
  const isPs = p.tool_name === 'PowerShell';
  if (p.tool_name !== 'Bash' && !isPs) passthrough();
  input = p.tool_input;
  if (!input || typeof input.command !== 'string') passthrough();
  if (isServedCall(p)) passthrough();

  // Size cap: a rewrite that would grow a command past this is not made (the Windows CLI cuts or refuses very long
  // Bash commands). 0 = no cap. Option max_wrapped_command_chars.
  const capNum = Number(opt('max_wrapped_command_chars', WRAP_MAX_CHARS_DEFAULT));
  const capChars = Number.isFinite(capNum) && capNum > 0 ? capNum : 0;
  let sizeCapped = 0; // the wrapped length when the gate's rewrite was refused for size

  // ---- step 0: worktree remove over junctions (scripts/worktree-remove-safe.mjs) ---------
  // A `git worktree remove` of a tree that holds junctions or directory symlinks is rewritten to the
  // safe script (git follows a Windows junction and empties its target). Silent: no note, a rewrite
  // the agent never has to act on; a denial only when a rewrite is not clean. Opt-out: worktree_remove_safe=false.
  try {
    if (opt('worktree_remove_safe', true) && /worktree/.test(input.command) && !permissionHit(p, input.command)) {
      const w = worktreeRemoveDecision(input.command, {
        cwd: typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd(),
        shell: isPs ? 'powershell' : 'bash',
        psRewrite: opt('resource_gate_powershell_rewrite', false) === true,
      });
      if (w.action !== 'none') {
        gateRow(p, { event: w.action === 'deny' ? 'worktree-remove-denied' : 'worktree-remove-rewritten', tool: p.tool_name, command_chars: input.command.length, count: w.count });
        if (w.action === 'deny') {
          writeAndExit(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: w.text } }));
        }
        // Fall through: the resource gate and the output tail run on the rewritten text, so one command
        // still gets both rewrites (a heavy command next to the remove is queued or denied as usual).
        origCommand = input.command;
        input = { ...input, command: w.command };
      }
    }
  } catch { /* fails open: the command runs as written */ }

  // ---- step 0-nvm: `nvm use <version>` to a safe switch command (hooks/lib/node-switch.mjs) ---------
  // On nvm for Windows `nvm use` removes the node link and then waits on a UAC prompt, and every hook that runs bare
  // `node` fails to start meanwhile. With option node_switch_command set (default empty = off; {version} marks the
  // version) each `nvm use <version>` segment is replaced in place, in both tools, silently (no note). A deny or ask
  // rule that could match the original or the rewrite leaves the command alone. Steps 1 and 2 see the rewritten text.
  try {
    const tpl = String(opt('node_switch_command', '') ?? '');
    if (tpl && /nvm/i.test(input.command)) {
      const r = nodeSwitchRewrite(input.command, tpl, isPs ? 'powershell' : 'bash');
      if (r && !permissionHit(p, origCommand ?? input.command) && !permissionHit(p, input.command) && !permissionHit(p, r.command)) {
        gateRow(p, { event: 'node-switch-rewritten', tool: p.tool_name, command_chars: input.command.length, count: r.count });
        origCommand = origCommand ?? input.command;
        input = { ...input, command: r.command };
      }
    }
  } catch { /* fails open: the command runs as written */ }

  // ---- step 0a: worker one-wait rewrite (0.31.79) ------------------------------------------
  // A subagent's REPEAT foreground sleep / poll / watch loop (same window and session rule as poll-guard.mjs's deny-repeat) runs as
  // the sanctioned one-wait form, a background command that notifies on finish, instead of being refused. poll-guard.mjs
  // leaves such a call alone; any command this hook rewrites for another reason (heavy, a long-runner, worktree remove) keeps
  // poll-guard's refusal. Own stamp, so it does not race poll-guard's. Bash only; option worker_wait_rewrite (default true).
  try {
    if (tailWaitApplies(p, isPs)) {
      const key = tailStampKey(p);
      const fake = Date.parse(process.env.AGENT_COMPANION_FAKE_NOW || '');
      const now = Number.isFinite(fake) ? fake : Date.now();
      const prev = readStamp(key);
      writeStamp(key, { s: String(p.session_id ?? ''), t: now, id: typeof p.tool_use_id === 'string' ? p.tool_use_id : null, pt: prev && Number.isFinite(prev.t) ? prev.t : null, ps: prev ? String(prev.s ?? '') : null });
      // The same predicate poll-guard.mjs uses to stand down (lib/worker-wait-rewrite.mjs): the two cannot disagree.
      if (tailRewritesWait(p, { isPs, prev, nowMs: now })) {
        const windowMinutes = windowMinutesOpt();
        gateRow(p, { event: 'worker-wait-rewritten', tool: p.tool_name, command_chars: input.command.length });
        recordDenial('worker-wait', p, 'repeat wait within ' + windowMinutes + ' min, run in the background', 'rewrite');
        bgRewrite = true;
        input = { ...input, run_in_background: true };
        gateText = WAIT_REWRITE_NOTE;
      }
    }
  } catch { /* fails open: poll-guard's refusal applies instead */ }

  // ---- step 0a-busy: busy-loop guard (hooks/lib/busy-loop.mjs) ------------------------------
  // 0.36.6: a shell loop that re-checks a file, a log, CI or a process is DENIED at any sleep length, with the one alternative that fits
  // what it waits on (hooks/lib/loop-alternatives.mjs). The deny is logged in the existing busy-loop row (event busy-loop-denied, kind
  // loop-<what>) and in denials.jsonl (guard busy-loop, outcome deny). Mode warn only adds the text as a note; off skips all of it.
  // A polling loop with no pause (`until <cmd>; do :; done`, `while true`, PowerShell `while (...) { }`) gets a pause in its body, silently
  // (a note names the completion notice when the loop read a background task's output file). Runs before step 0b so a background loop
  // also gets its deadline. Options: poll_guard (the guard's off switch) and poll_guard_busy_loop = rewrite | warn | off (default rewrite).
  // PowerShell: nothing documents that the tool applies updatedInput, so unless resource_gate_powershell_rewrite is on, the call is denied
  // with the fixed command in the reason (the resource gate's rule). A deny or ask rule that could match the fixed command leaves the call alone.
  try {
    const bmode = busyLoopMode(opt('poll_guard_busy_loop', 'rewrite'));
    if (bmode !== 'off' && opt('poll_guard', true) && !isReviewerSession() && /\b(?:while|until|do|for)\b/i.test(input.command)) {
      const wd = waitLoopDeny(input.command, isPs ? 'powershell' : 'bash');
      if (wd) {
        const reason = loopDenyReason(wd.kind, process.env.CLAUDE_PLUGIN_ROOT || fileURLToPath(new URL('..', import.meta.url)), { tool: p.tool_name });
        if (bmode === 'warn') {
          gateRow(p, { event: 'busy-loop-warned', tool: p.tool_name, command_chars: input.command.length, count: wd.count, kind: 'loop-' + wd.kind });
          recordDenial('busy-loop', p, `${wd.count} wait loop(s), ${wd.kind}`, 'warn');
          gateText = [gateText, reason].filter(Boolean).join('\n\n');
          busyNote = reason;
        } else {
          gateRow(p, { event: 'busy-loop-denied', tool: p.tool_name, command_chars: input.command.length, count: wd.count, kind: 'loop-' + wd.kind });
          recordDenial('busy-loop', p, `${wd.count} wait loop(s), ${wd.kind}`);
          writeAndExit(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
        }
      }
      const b = wd ? null : busyLoopFix(input.command, isPs ? 'powershell' : 'bash');
      if (b) {
        const note = b.taskOutput ? BUSY_LOOP_TASK_NOTE : BUSY_LOOP_NOTE;
        const kind = b.taskOutput ? 'task-output' : 'plain';
        if (bmode === 'warn') {
          gateRow(p, { event: 'busy-loop-warned', tool: p.tool_name, command_chars: input.command.length, count: b.count, kind });
          recordDenial('busy-loop', p, `${b.count} sleepless loop(s), ${kind}`, 'warn');
          gateText = [gateText, note].filter(Boolean).join('\n\n');
          busyNote = note;
        } else if (!permissionHit(p, input.command) && !permissionHit(p, b.command)) {
          if (isPs && opt('resource_gate_powershell_rewrite', false) !== true) {
            gateRow(p, { event: 'busy-loop-denied', tool: p.tool_name, command_chars: input.command.length, count: b.count, kind });
            recordDenial('busy-loop', p, `${b.count} sleepless PowerShell loop(s), ${kind}`);
            writeAndExit(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: note + ' Run this instead:\n' + b.command } }));
          }
          gateRow(p, { event: 'busy-loop-rewritten', tool: p.tool_name, command_chars: input.command.length, count: b.count, kind });
          recordDenial('busy-loop', p, `${b.count} sleepless loop(s), ${kind}`, 'rewrite');
          origCommand = origCommand ?? input.command;
          input = { ...input, command: b.command };
          gateText = [gateText, note].filter(Boolean).join('\n\n');
          busyNote = note;
        }
      }
    }
  } catch { /* fails open: the command runs as written */ }

  // ---- step 0b: wait-loop cap (hooks/lib/wait-cap.mjs) ------------------------------------
  // A BACKGROUND Bash command with an unbounded `until/while ... sleep ...` loop gets a $SECONDS deadline in the
  // loop body (prints `wait-cap: gave up after N min; condition never met`, exit 124). Foreground calls die at the
  // tool timeout and are left alone. Silent: no note. Option wait_loop_cap_minutes (default 60, 0 = off).
  try {
    const capMin = Number(opt('wait_loop_cap_minutes', 60));
    if (!isPs && input.run_in_background === true && capMin > 0 && /sleep/.test(input.command) && !permissionHit(p, input.command)) {
      const c = waitCapRewrite(input.command, capMin);
      if (c) {
        gateRow(p, { event: 'wait-cap-rewritten', tool: p.tool_name, command_chars: input.command.length, count: c.count, cap_minutes: capMin });
        origCommand = origCommand ?? input.command;
        input = { ...input, command: c.command };
      }
    }
  } catch { /* fails open: the command runs as written */ }

  // ---- step 1: the resource gate (independent of the output-tail option) ------
  try {
    const mode = gateMode(opt('resource_gate', DEFAULT_GATE_MODE));
    if (mode !== 'off') {
      const permOk = mode === 'rewrite'
        && modeAllowed(p.permission_mode, opt('resource_gate_permission_modes', 'bypassPermissions'))
        // Fail closed: nothing documents that the PowerShell tool applies updatedInput, and this hook cannot
        // tell. Unless the option is on, a PowerShell rewrite becomes a deny that carries the queued command.
        && (!isPs || opt('resource_gate_powershell_rewrite', false) === true);
      const d = await gateDecision(input.command, {
        payload: p,
        cwd: typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd(),
        mode,
        shell: isPs ? 'powershell' : 'bash',
        // Deny and ask rules apply in every mode and are checked against the text
        // that RUNS, so a rewrite is allowed only when no rule could match the
        // original (a rewrite must not step around `Bash(git push:*)`) or the
        // wrapped command.
        rewriteAllowed: (wrapped) => {
          // Over the size cap: refuse with a reason the denial text can state (not the permission-mode one).
          if (capChars && wrapped.length > capChars) { sizeCapped = wrapped.length; return { ok: false, why: 'size', chars: wrapped.length, cap: capChars }; }
          return permOk && !permissionHit(p, origCommand ?? input.command) && !permissionHit(p, input.command) && !permissionHit(p, wrapped);
        },
      });
      if (d.queued) gateRow(p, { event: 'queued', mode, classes: d.classes, tool: p.tool_name, command_chars: input.command.length, run_in_background: Boolean(input.run_in_background) });
      if (sizeCapped) gateRow(p, { event: 'size-capped', step: 'gate', mode, tool: p.tool_name, command_chars: input.command.length, wrapped_chars: sizeCapped });
      if (d.action === 'deny') {
        gateRow(p, { event: 'denied', mode, classes: d.classes, tool: p.tool_name, command_chars: input.command.length });
        // The reason carries the wrapped command (tests/resource-gate.test.mjs), so it can be as large as the command.
        writeAndExit(JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: d.text },
        }));
      }
      if (d.action === 'hint') {
        gateRow(p, { event: 'hinted', mode, classes: d.classes, command_chars: input.command.length });
        gateText = busyNote ? [busyNote, d.text].filter(Boolean).join('\n\n') : d.text;
      }
      if (d.action === 'rewrite') {
        gateRow(p, { event: 'rewritten', mode, classes: d.classes, tool: p.tool_name, command_chars: input.command.length, run_in_background: Boolean(input.run_in_background) });
        gateCommand = d.command;
        gateText = busyNote ? [busyNote, d.text].filter(Boolean).join('\n\n') : d.text;
      }
    }
  } catch { /* the gate fails open: the command runs as written */ }

  // The PowerShell tool gets the gate only: the output tail is bash-specific.
  if (isPs) finish();

  // ---- step 1b: diff cap (hooks/lib/diff-cap.mjs) -----------------------------------------
  // One git diff / show / log -p call returns at most 400 lines: more goes to a file, and the stat, the first 300 lines and the
  // file's path come back (read the rest by range). Silent; exit status kept. Option diff_cap (default true). Only in the permission modes of
  // bash_tail_permission_modes (default bypassPermissions): the permission rules are checked against the REWRITTEN command, so in other modes an allow
  // rule (Bash(git diff:*)) would stop matching it. Not widened on purpose.
  try {
    if (opt('diff_cap', true) && !gateCommand && !input.run_in_background && diffCapTarget(input.command)
      && modeAllowed(p.permission_mode, opt('bash_tail_permission_modes', 'bypassPermissions'))) {
      const t = outputTarget();
      pruneOldOutputs(t.dir);
      const wrapped = diffCapWrap(input.command, { file: t.file });
      if (capChars && wrapped.length > capChars) {
        row(p, { event: 'skipped', reason: 'size-cap', step: 'diff-cap', wrapped_chars: wrapped.length });
      } else if (!permissionHit(p, input.command) && !permissionHit(p, wrapped)) {
        row(p, { event: 'diff-capped', id: t.id, command_chars: input.command.length });
        finish(wrapped);
      }
    }
  } catch { /* fails open: the diff prints as written */ }

  // ---- step 1c: code index grep rewrite (codeIndexRewrite above; option code_index, off by default) ----------------------
  try {
    if (!gateCommand && !input.run_in_background && /grep|rg|findstr|code-index/.test(input.command)
      && modeAllowed(p.permission_mode, opt('bash_tail_permission_modes', 'bypassPermissions'))) {
      const ci = await codeIndexRewrite(p, input.command);
      if (ci && !permissionHit(p, input.command) && !permissionHit(p, ci.command)) finish(ci.command);
    }
  } catch { /* fails open: the command runs as written */ }

  // ---- step 2: the output tail -------------------------------------------------
  if (!opt('bash_tail', true)) finish();
  noteAgentType(p);

  // A background command's output already goes to the task's own file.
  if (input.run_in_background) finish();

  const a = analyze(input.command);
  if (!a.runner) finish();

  if (!modeAllowed(p.permission_mode, opt('bash_tail_permission_modes', 'bypassPermissions'))) {
    row(p, { event: 'skipped', runner: a.runner, reason: `permission_mode:${p.permission_mode ?? 'absent'}` });
    finish();
  }
  if (a.blockers.length) {
    row(p, { event: 'skipped', runner: a.runner, reason: a.blockers.join(',') });
    finish();
  }

  // Deny and ask rules apply in EVERY mode (bypassPermissions too) and are
  // matched against the rewritten text, which carries rm, tail, grep, printf
  // and redirects. If any rule could match the original or a helper, the
  // command runs as written. The managed-settings file is skipped when the
  // home directory is redirected (a test fixture) so a real one cannot leak in.
  const toRun = gateCommand ?? input.command;
  const hit = permissionHit(p, toRun);
  if (hit) {
    row(p, { event: 'skipped', runner: a.runner, reason: `permission-rule:${hit.kind}` });
    finish();
  }

  const t = outputTarget();
  pruneOldOutputs(t.dir);
  // A fixture or canary session's results must not reach production telemetry
  // (appendLog redirects its own rows; the wrapper's shell write cannot).
  const resultLog = isFixtureSession(p.session_id) ? '' : shellPath(`${telemetryDir()}/${TELEMETRY_STREAM}`);
  const command = wrapCommand(toRun, { file: t.file, dir: t.dir, resultLog, id: t.id });
  if (capChars && command.length > capChars) {
    row(p, { event: 'skipped', runner: a.runner, reason: 'size-cap', wrapped_chars: command.length });
    finish();
  }
  row(p, { event: 'wrapped', id: t.id, runner: a.runner, command_chars: input.command.length });
  finish(command);
} catch {
  // Never break a session: keep the gate's rewrite if there is one, else pass.
  try { finish(); } catch { /* exit */ }
  passthrough();
}
