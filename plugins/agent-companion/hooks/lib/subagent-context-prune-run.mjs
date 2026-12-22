// The detached child of schedulePruneContextState() (lib/subagent-context.mjs): the hourly sweep of every per-agent state directory past its
// TTL, off the hook's decision path. The throttle stamp is already written by the hook that started this process. Not a hook; never prints.
//
// 0.36.10 ran the subagent-context sweep here. 0.36.12 adds the three that used to run unthrottled inside the hook on every subagent's first
// call (state/long-runs, state/allowance, state/step-budget (since removed): about 3000 files each, about 850 ms of CPU on that call). Each sweep has its own
// try, and its own import, so a failure in one never skips the others.
const SWEEPS = [
  ['./subagent-context.mjs', 'pruneContextFiles'],
  ['./long-run.mjs', 'pruneLongRunState'],
  ['./plan-allowance.mjs', 'pruneAllowanceState'],
  ['./notice-gate.mjs', 'pruneHeldNotices'],
];

for (const [mod, fn] of SWEEPS) {
  try { (await import(mod))[fn](); } catch { /* best effort */ }
}

// The removed worker step limit left its counters in state/step-budget. Nothing writes there now; this empties it as the files expire.
try {
  const { sweepDir } = await import('./state-ttl.mjs');
  const { stateRootPath } = await import('./context.mjs');
  sweepDir((await import('node:path')).join(stateRootPath(), 'state', 'step-budget'));
} catch { /* best effort */ }
