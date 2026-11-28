#!/usr/bin/env node
// api-task.mjs — run a scheduled task on an API worker when the plan is at its limit and the slot was missed (0.31.81).
//
//   node api-task.mjs sweep [--dry-run]     every opted-in task, once; quiet and quick when nothing is due
//   node api-task.mjs run <task> [--dry-run]  run one opted-in task's latest slot now (ignores the limit signal, never an existing claim)
//   node api-task.mjs status [--json]       the opt-in list, the limit signal, each task's verdict, the latest runs
//   node api-task.mjs check <task>          exit 1 when the API already ran this task's current slot (a task prompt calls it to stop), else 0
//
// Opt-in: the api_task_fallback option (README "API fallback for scheduled tasks"); empty = off. Exit codes: 0 ok, 2 usage or a bad
// option value, 3 refused, 4 a run failed (the codes of api-worker.mjs). `--now <ISO time>` is a test seam.

import { isMain } from './lib/is-main.mjs';
import { parseOptIn, context, sweep, evaluate, execute, statusOf, checkTask, isOptedIn } from './lib/api-task.mjs';

const USAGE = 'usage: api-task.mjs sweep [--dry-run] | run <task> [--dry-run] | status [--json] | check <task>';
const iso = (ms) => (ms === null || ms === undefined ? '-' : new Date(ms).toISOString());

export async function main(argv, { out = (s) => process.stdout.write(`${s}\n`), env = process.env, now = Date.now(), runWorker = null, workerInject = null } = {}) {
  const pos = []; const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--now') { now = Date.parse(argv[++i]); if (!Number.isFinite(now)) { out('bad --now'); return 2; } } else if (argv[i].startsWith('--')) flags.add(argv[i]); else pos.push(argv[i]);
  }
  const [cmd, task] = pos;
  const known = { sweep: ['--dry-run'], run: ['--dry-run'], status: ['--json'], check: [] };
  if (!known[cmd] || [...flags].some((f) => !known[cmd].includes(f)) || (cmd === 'sweep' || cmd === 'status' ? pos.length !== 1 : pos.length !== 2)) { out(USAGE); return 2; }
  const dry = flags.has('--dry-run');

  if (cmd === 'check') { const r = checkTask(task, now); out(r.line); return r.ran ? 1 : 0; }

  const ctx = context({ now, env, runWorker, workerInject });
  if (cmd === 'status') {
    const s = statusOf(ctx);
    if (flags.has('--json')) { out(JSON.stringify(s)); return 0; }
    for (const e of s.errors) out(`option problem: ${e}`);
    out(`limit: ${s.limit.atLimit ? `at ${s.limit.weekly}% until ${s.limit.resetsAt}` : `not at the limit (${s.limit.why})`}`);
    if (!s.tasks.length) out('no task is opted in (option api_task_fallback is empty)');
    for (const t of s.tasks) out(`${t.task}: ${t.verdict} (${t.code}) slot ${iso(t.slot)}; ${t.reason}; cap $${t.maxUsd}${t.allowPush ? '; push allowed' : ''}`);
    for (const r of s.recent) out(`run ${r.t} ${r.task} ${r.action}/${r.outcome} $${r.usd} ${r.target || '-'} ${r.reason}`.slice(0, 220));
    return 0;
  }

  const { tasks, errors } = parseOptIn();
  if (cmd === 'sweep') {
    if (errors.length && !Object.keys(tasks).length) { for (const e of errors) out(`option problem: ${e}`); return 2; }
    const s = await sweep(ctx, { dry });
    for (const e of s.errors) out(`option problem: ${e}`);
    const acted = s.results.filter((r) => r.verdict !== 'skip');
    if (!acted.length && !s.stopped) { out(`api-task sweep: nothing to do (${s.optedIn} task${s.optedIn === 1 ? '' : 's'} opted in)`); return 0; }
    let code = 0;
    for (const r of acted) {
      out(`${r.task}: ${r.action || r.verdict}${r.outcome ? ` ${r.outcome}` : ''}${r.usd ? ` $${r.usd.toFixed(4)}` : ''}${r.target ? ` on ${r.target}` : ''}; ${r.reason}`.slice(0, 300));
      if (r.exit === 4) code = 4;
    }
    if (s.stopped) { out(`api-task sweep: ${s.stoppedReason}`); return 4; }
    return code;
  }

  // run <task>
  if (!isOptedIn(tasks, task)) { out(`${task}: not opted in (add it to the api_task_fallback option)${errors.length ? `; ${errors.join('; ')}` : ''}`); return 3; }
  const ev = evaluate(task, tasks[task], { ...ctx, force: true });
  if (ev.verdict !== 'run') { out(`${task}: ${ev.verdict === 'refuse' ? 'refused' : 'not run'}: ${ev.reason}`); return ev.verdict === 'refuse' ? 3 : 0; }
  const r = await execute(task, tasks[task], ev, ctx, { dry });
  out(`${task}: ${r.action} ${r.outcome}${r.usd ? ` $${r.usd.toFixed(4)}` : ''}${r.target ? ` on ${r.target}` : ''}; ${r.reason}`.slice(0, 300));
  return r.exit;
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
