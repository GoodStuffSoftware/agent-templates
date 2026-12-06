// Feature 1 — Delegation guard.
//
// Target: the MAIN thread doing execution work that belongs in a subagent.
// Inert inside every subagent: isMainThread() is the shared test
// (lib/context.mjs, agent_id absent — the same one the spawn guard's gates
// use), so a worker's calls are never counted and never blocked, however
// much it reads or edits.
//
// Two events (argv, like the other multi-event hooks):
//   (none)          PreToolUse on EXECUTION_TOOLS: count the call; at the
//                   threshold, fire.
//   --event reset   PostToolUse on Agent / SendMessage: the lead delegated,
//                   so its streak ends. PostToolUse, not PreToolUse, so a
//                   spawn another guard denied does not count as delegating.
//
// delegation_guard (lib/delegation.mjs delegationMode):
//   "off"    nothing is counted.
//   "warn"   (shipped default) at the threshold the guard lets the call go on
//            (it is not the guard that stops it, if anything does), and the model
//            gets the same instructions as additionalContext.
//   "block"  at the threshold the call is denied with those instructions.
// Either way the streak restarts at 0 when the guard fires, so a denied call
// repeated once runs — the escape hatch for the one read a lead needs in
// order to decide what to delegate. It is a speed bump per threshold calls,
// not a wall: a guard that stopped every later call would get turned off.
//
// delegation_guard_scope (lib/delegation.mjs delegationScope):
//   "attended" (default)  a session whose hooks see CLAUDE_CODE_SESSION_ATTENDED
//                         exactly "0" (`claude -p`, SDK, woken/dispatched and
//                         background workers, separate-process teammates) is
//                         neither counted nor blocked: it IS the delegate. An
//                         absent variable counts, as before the option existed.
//   "all"                 every main thread counts, headless ones included.
// Calls a remote session had this machine run (session_id "served:...") are
// never counted: they are not this machine's lead.
//
// A call that does not fire gets NO decision (passthrough), never "allow":
// "allow" skips the permission prompt, and this hook runs on every main-thread
// Bash, Edit and Write.

import { fileURLToPath } from 'node:url';
import { dirname, join, posix } from 'node:path';
import {
  readStdin, isMainThread, noteAgentType, deny, passthrough, recordDenial, routedRung, routeLayerTag, ladderVariants, pluginName,
} from './lib/context.mjs';
import {
  guardSettings, isExecutionTool, isResetTool, recordExecutionCall, resetStreak, EXECUTION_TOOLS,
  outOfScope, isServedCall, attendedValue,
} from './lib/delegation.mjs';

const argv = process.argv.slice(2);
const eventIdx = argv.indexOf('--event');
const EVENT = eventIdx >= 0 ? argv[eventIdx + 1] : '';

// Task types whose rungs the instructions list: the ones main-thread
// execution work usually is. Grouped by rung, read from the routing table at
// fire time, so the advice follows the table.
const ROUTE_TYPES = ['explore', 'mechanical-edit', 'verify', 'bounded-feature', 'debug-root-cause'];
// Used only when the routing table cannot be read; the example normally
// comes from the current route of `subagent-worker` (routedRung).
const FALLBACK_RUNG = 'agent-companion:ac-sonnet-low';

function recommendScript() {
  try { return join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'recommend.mjs'); } catch { return 'scripts/recommend.mjs'; }
}

// Grouped by rung AND the layer that answered, so a type the operator's routing
// profile moved is listed apart and says so: the agent descriptions show the
// shipped table, and the two must not read as a contradiction.
function rungsByType() {
  const by = new Map();
  for (const t of ROUTE_TYPES) {
    const r = routedRung(t);
    if (!r) continue;
    const key = `${r.type}|${routeLayerTag(r.layer)}`;
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(t);
  }
  return [...by].map(([key, types]) => {
    const [rung, tag] = key.split('|');
    return `${rung} for ${types.join(', ')}${tag}`;
  }).join('; ');
}

// The numbered rungs have no browser tools; UI work goes to a browser variant
// (config ladderVariants), named here so the advice is not a dead end.
function browserHint() {
  try {
    const v = ladderVariants().filter((x) => x.browser);
    return v.length ? ` UI or browser work: ${v.map((x) => `${pluginName()}:${x.agent}`).join(' or ')} (the rungs have no browser).` : '';
  } catch { return ''; }
}

// Checkpoint bookkeeping is invisible to the guard: not counted, not blocked,
// and it does not reset the count. Exempt: exactly one `node <plugin
// scripts/checkpoint.mjs> <record|write|status|advise> <plain args>` (the path
// is one of the copies the checkpoint skill resolves, or "$AC/scripts/..."),
// with no node flag, no shell metacharacter and no chaining (a trailing 2>&1
// is the one allowed), or a Write/Edit of a file named SESSION-STATE.md.
const CK_S = String.raw`[\\/]`;
const CK_TAIL = String.raw`\.claude${CK_S}plugins${CK_S}(?:marketplaces${CK_S}[^\\/"' ]+${CK_S}plugins${CK_S}agent-companion|cache${CK_S}[^\\/"' ]+${CK_S}agent-companion${CK_S}[^\\/"' ]+)${CK_S}scripts${CK_S}checkpoint\.mjs`;
// The path starts with a drive letter, a root slash or ~ (never a flag such as --eval=...).
const CK_START = String.raw`(?:[A-Za-z]:|~)?${CK_S}`;
const CK_PATH_Q = CK_START + String.raw`[\w .:~+\\/-]*?` + CK_TAIL;
const CK_PATH_U = CK_START + String.raw`[\w.:~+\\/-]*?` + CK_TAIL;
const CK_ARG = String.raw`(?:"[^"]*"|'[^']*'|[^\s"']+)`;
const CHECKPOINT_CMD = new RegExp(
  String.raw`^\s*node(?:\.exe)?\s+(?:"\$AC/scripts/checkpoint\.mjs"|\$AC/scripts/checkpoint\.mjs|"` + CK_PATH_Q + String.raw`"|'` + CK_PATH_Q + String.raw`'|` + CK_PATH_U +
  String.raw`)\s+(?:record|write|status|advise)((?:\s+` + CK_ARG + String.raw`)*)\s*$`);
function isCheckpointBash(raw) {
  const cmd = String(raw || '').replace(/\s+2>&1\s*$/, '');
  const m = CHECKPOINT_CMD.exec(cmd);
  if (!m) return false;
  // No parent-directory hop in the script path.
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(cmd.slice(0, m[0].length - m[1].length))) return false;
  // The argument tail may hold spaces inside quotes, never a metacharacter or a line break.
  return !/[()<>{}$;&|`\r\n]/.test(m[1]);
}
function isCheckpointCall(p) {
  const input = p && typeof p.tool_input === 'object' && p.tool_input ? p.tool_input : {};
  const tool = String(p?.tool_name || '');
  if (tool === 'Bash' || tool === 'PowerShell') return isCheckpointBash(input.command);
  if (tool === 'Write' || tool === 'Edit') {
    const norm = posix.normalize(String(input.file_path || '').replace(/\\/g, '/'));
    return norm.split('/').pop() === 'SESSION-STATE.md';
  }
  return false;
}

function instructions({ mode, streak, threshold, tool }) {
  // subagent-worker, not explore: the calls that trip this guard (Bash, Edit,
  // Write ...) are execution work, and haiku validates, it does not operate.
  const example = routedRung('subagent-worker')?.type || FALLBACK_RUNG;
  const rungs = rungsByType();
  const head = mode === 'block'
    ? `Delegation guard (delegation_guard: block): this ${tool} call was NOT run. It is main-thread execution-class ` +
      `call ${streak} in a row with no delegation in between; the threshold is ${threshold} (delegation_threshold). ` +
      'If it truly belongs on the main thread, send the same call again unchanged and it runs.'
    : `Delegation guard (delegation_guard: warn): that ${tool} call is main-thread execution-class call ${streak} ` +
      `in a row with no delegation in between; the threshold is ${threshold} (delegation_threshold). ` +
      'This guard did not stop the call.';
  return `${head}\n\n` +
    'Next: delegate the work with the Agent tool, naming a ladder rung so model and effort are explicit, backgrounded, ' +
    'with the task type on its own line in the brief:\n' +
    `  subagent_type: "${example}", run_in_background: true, prompt: "TYPE: <task type>\\n<brief>"\n` +
    (rungs ? `Rungs now: ${rungs}. ` : '') +
    `Other types: node "${recommendScript()}" --type <task-type>.${browserHint()} Do not spawn general-purpose, Explore or Plan ` +
    'without a model: it inherits the lead\'s model and effort, and inherit_guard: block refuses that from a premium lead.' +
    // Warn blocks nothing, so it skips the lists that only matter to a lead
    // that has just been stopped (it fires every `threshold` calls on the
    // shipped default, and every word is paid for each time).
    (mode === 'block'
      ? `\n\nCounted: ${EXECUTION_TOOLS.join(', ')}. An Agent spawn or SendMessage that runs resets the count. ` +
        'Checkpoint bookkeeping (checkpoint.mjs, SESSION-STATE.md) is not counted. Agent, ' +
        'SendMessage, ToolSearch, AskUserQuestion, TaskStop and mcp__ tools are never counted or blocked.\n' +
        'Only if this one call truly belongs on the main thread (a read you need in order to decide what to ' +
        'delegate): repeat it. The count has been reset, so it will run.'
      : ' An Agent spawn or SendMessage that runs resets the count.');
}

try {
  const p = readStdin();
  noteAgentType(p);

  const { mode, scope, threshold } = guardSettings();
  if (mode === 'off') passthrough();
  if (isServedCall(p)) passthrough();
  if (!isMainThread(p)) passthrough();
  if (outOfScope(scope)) passthrough();

  if (EVENT === 'reset') {
    if (isResetTool(p.tool_name)) resetStreak(p.session_id);
    passthrough();
  }

  if (!isExecutionTool(p.tool_name)) passthrough();
  if (isCheckpointCall(p)) passthrough();
  const attended = attendedValue();
  const v = recordExecutionCall(p.session_id, threshold, { attended });
  if (!v.fires) passthrough();

  const detail = `${v.streak} consecutive execution-class calls on the main thread (threshold ${threshold}), ` +
    `last ${p.tool_name}; scope ${scope}, attended ${attended}`;
  const text = instructions({ mode, streak: v.streak, threshold, tool: p.tool_name });
  if (mode === 'block') {
    recordDenial('delegation', p, detail);
    deny(text);
  }
  recordDenial('delegation', p, detail, 'warn');
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text },
  }));
  process.exit(0);
} catch {
  passthrough(); // never break a session
}
