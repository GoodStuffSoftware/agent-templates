// What a refused wait loop is told to do instead (0.36.6). One table, used by the Bash / PowerShell guard
// (hooks/bash-tail.mjs) and the Monitor guard (hooks/poll-guard.mjs); the README's loop-guard section carries the same table.
//
// The rule behind every row: ONE wait on a completion, with a timeout, and never a loop. A shell loop that re-checks a
// file, a log or a process starts a process every pass, outside the resource queue, and antivirus scans each start. The
// alternatives are harness notifications (a background command's exit notice, a subagent's task notice, pr-wait.mjs), or,
// for something the agent did not start, ONE blocking call with a timeout or the owner's own message.
//
//   loopDenyReason(kind, pluginRoot, { tool }) -> the deny text, about two lines
//
// kind: what the loop was waiting on, read from what is inside it (hooks/lib/busy-loop.mjs, waitLoopDeny):
//   output   a task output or log file read with tail / cat / head / grep / Get-Content / Select-String
//   ci       gh run / gh pr / gh api ... (CI or a PR)
//   process  Get-Process / tasklist / ps / pgrep / kill -0 (a process exiting)
//   file     a lock or marker file tested with test -f / [ -f / Test-Path / ls / stat
//   agent    a subagent's output file or transcript
//   generic  anything else (reached by a Monitor loop that matches none of the above)

export const LOOP_KINDS = ['output', 'ci', 'process', 'file', 'agent', 'generic'];

const WAITING_ON = {
  output: 'a task output or log file',
  ci: 'CI or a PR',
  process: 'a process',
  file: 'a lock or marker file',
  agent: "a subagent's output or transcript",
  generic: 'something outside the shell',
};

function root(pluginRoot) {
  return String(pluginRoot || '<plugin>').replace(/\\/g, '/').replace(/\/+$/, '');
}

const ALTERNATIVE = {
  output: () => 'Run the command that writes it with run_in_background and a bound (`timeout <s> <cmd>`); the harness notifies when it exits. Read the output once, after that notice, never while it runs; a worker never reads a task output file.',
  ci: (r) => `Run node "${r}/scripts/pr-wait.mjs" <pr|branch|sha> with run_in_background and act on its completion notice; it ends on its own timeout (exit 2).`,
  process: () => 'If you started it, run it with run_in_background and a timeout and act on the exit notice. If you did not, run ONE background `Wait-Process -Id <pid> -Timeout <s>` (PowerShell) or `timeout <s> tail --pid=<pid> -f /dev/null` (Linux), with no loop around it.',
  file: () => 'Run ONE background command that blocks on the file event with a timeout, with no loop around it: PowerShell `[IO.FileSystemWatcher]::new(<dir>, <name>).WaitForChanged([IO.WatcherChangeTypes]::All, <timeoutMs>)`. If another session owns the file, ask it with SendMessage to report when it is done.',
  agent: () => "Spawn the subagent in the background (run_in_background) and wait for its task notification; never read its output file or transcript.",
  generic: () => 'Run what you wait on with run_in_background and a timeout and act on its notice. For something you did not start, end the turn and let its owner wake you, or ask the owner with SendMessage to report when it is done.',
};

// What a worker is told instead (0.36.19). A foreground call ends at the tool's own timeout: 2 minutes unless the call sets its
// `timeout` parameter (milliseconds), 10 minutes (600000) at most. So a worker waits in the foreground only up to that, with the
// parameter set; a longer wait is ONE run_in_background command with a bound, whose completion notice arrives by itself (no polling,
// no reading of a task output file). The first 0.36.19 text named the foreground form and never said to set the call's timeout, so
// a wait over 2 minutes was cut. Every form here is one a worker can run: its own tool calls, and SendMessage to a session that owns
// what it waits on.
export const WORKER_CALL_LIMIT_S = 600;
const WORKER_CALL = `A foreground call ends at the tool's timeout: 2 minutes unless the call sets its \`timeout\` parameter (milliseconds), at most ${WORKER_CALL_LIMIT_S * 1000} (${WORKER_CALL_LIMIT_S / 60} minutes).`;
const WORKER_LONGER = ` For a wait that can take longer than ${WORKER_CALL_LIMIT_S / 60} minutes, run it as ONE command with run_in_background and a bound and act on its completion notice, which arrives by itself: no polling, never read a task output file. Or return to your lead naming what is still running and how to check it.`;
const WORKER_ALTERNATIVE = {
  output: () => `Run the command that writes it in the foreground with a bound (\`timeout <s> <cmd>\`) and set the call's \`timeout\` parameter just above <s>; read what it prints. ${WORKER_CALL}` + WORKER_LONGER,
  ci: (r) => `Run node "${r}/scripts/pr-wait.mjs" <pr|branch|sha> --timeout 9m in the foreground with the call's \`timeout\` parameter set to ${WORKER_CALL_LIMIT_S * 1000}; exit 2 means the 9 minutes ran out, not that CI failed. ${WORKER_CALL}` + WORKER_LONGER,
  process: () => `Run ONE foreground \`Wait-Process -Id <pid> -Timeout <s>\` (PowerShell) or \`timeout <s> tail --pid=<pid> -f /dev/null\` (Linux), with no loop around it and the call's \`timeout\` parameter just above <s>. ${WORKER_CALL}` + WORKER_LONGER,
  file: () => `Run ONE foreground command that blocks on the file event, with no loop around it and the call's \`timeout\` parameter just above the wait: PowerShell \`[IO.FileSystemWatcher]::new(<dir>, <name>).WaitForChanged([IO.WatcherChangeTypes]::All, <timeoutMs>)\`. ${WORKER_CALL} If another session owns the file, ask it with SendMessage to report when it is done.` + WORKER_LONGER,
  agent: ALTERNATIVE.agent,
  generic: () => `Run what you wait on in the foreground with a bound and the call's \`timeout\` parameter just above it. ${WORKER_CALL} For something you did not start, ask its owner with SendMessage to report when it is done.` + WORKER_LONGER,
};

/** The deny text for a wait loop of this kind. tool: 'Monitor' for the Monitor tool, otherwise a shell call. worker: the caller is a subagent. */
export function loopDenyReason(kind, pluginRoot, { tool = 'Bash', worker = false } = {}) {
  const k = LOOP_KINDS.includes(kind) ? kind : 'generic';
  const what = WAITING_ON[k];
  const head = tool === 'Monitor'
    ? `[agent-companion] Refused: Monitor with a loop that re-checks ${what} is a watcher; it starts a process every pass and loads the whole PC.`
    : `[agent-companion] Refused: a shell loop that re-checks ${what} starts a process every pass, outside the resource queue, and loads the whole PC.`;
  const table = worker ? WORKER_ALTERNATIVE : ALTERNATIVE;
  return `${head} Wait once, with a timeout, never in a loop. ${table[k](root(pluginRoot))}`;
}

/**
 * The deny text for a pure timer (hooks/lib/busy-loop.mjs timerWaitDeny, kind 'timer'; also a follow of /dev/null or nul):
 * `sleep infinity`, a background `sleep N`, `timeout N tail -f /dev/null`. A timer waits on the clock, not on the thing. It never
 * suggests a Monitor loop: the guard denies those.
 */
export function timerDenyReason(pluginRoot) {
  return '[agent-companion] Refused: this command only waits for the clock (sleep, Start-Sleep, sleep infinity, tail -f /dev/null); it waits on nothing. ' +
    'Wait on the thing itself with ONE run_in_background command that ends when it ends: `tail --pid=<pid> -f /dev/null` (Linux) or `Wait-Process -Id <pid> -Timeout <s>` (PowerShell) for a process, ' +
    'node "' + root(pluginRoot) + '/scripts/pr-wait.mjs" <pr|branch|sha> for a PR (or --run <id> for a run; never gh run watch, parallel watchers emptied the hourly GitHub limit), or the command that does the work, with a timeout. ' +
    'Or end the turn and wait for the notification.';
}

/**
 * The deny text for a follow that nothing ends (hooks/lib/follow-wait.mjs, kind 'follow' in the busy-loop row): tail -f, tail -F,
 * Get-Content -Wait, docker logs -f. It names the same replacements as the loop table: one backgrounded wait, pr-wait.mjs for CI.
 * Not part of LOOP_KINDS: it is not a loop and its head differs. `tool` is the caller's tool: PowerShell gets the PowerShell form.
 */
export function followDenyReason(pluginRoot, { tool } = {}) {
  const once = tool === 'PowerShell'
    ? 'run ONE command with run_in_background that ends on its own, `Get-Content <file> -Wait | Select-Object -First 1` (put `Where-Object { $_ -match "<marker>" }` before the Select-Object to wait for a marker), with a timeout on the call, and read the result after the completion notice; '
    : 'run ONE command with run_in_background that ends on its own, `timeout <s> tail -f <file> | grep -m1 <marker>`, and read the result after the completion notice; ';
  return '[agent-companion] Refused: following a log or output (tail -f, Get-Content -Wait, docker logs -f) with nothing that ends it is a watcher: ' +
    'it holds the call open for as long as the file or container lives. Wait once, with a timeout, never in a watcher. ' +
    'To wait for one line, ' + once +
    'or run the command that writes the log with run_in_background and a bound (`timeout <s> <cmd>`). ' +
    'For CI run node "' + root(pluginRoot) + '/scripts/pr-wait.mjs" <pr|branch|sha> with run_in_background.';
}
