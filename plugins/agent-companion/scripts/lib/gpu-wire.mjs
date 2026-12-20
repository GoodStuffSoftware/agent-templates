// Connects the pause controller (gpu-run.mjs) to the run command (resource-queue.mjs runUnderQueue): a running job that uses the
// graphics card gives way when a program outside the queue starts using it, and always goes on afterwards.
//
//   startGpuWire({io, platform, lease, nestedIn, declared, key, needMb, sampler, getControl, err}) -> null | wire
//   wire.paused()                  true while the job is paused (the wrapper then counts the job as active)
//   wire.finish({ending})          the job has exited: stop the controller, resume what it froze. ending = a cancel or a signal:
//                                  the job is not started again to be ended; wire.thaw() after the clean-up resumes the rest
//   wire.thaw()                    resume what is still frozen (up to 3 rounds); returns the number still frozen
//   wire.cleanup()                 remove the side files the controller left in the ledger folder
//
// Only for a lease of the wrapper's own (not "already held", not bound to a pid), on Windows. Anything wrong in here is logged by the
// controller and never changes the job or its exit code. Seams, all optional, in io.gpu: off, cfg, now, setTimer, clearTimer, readCard
// (async ({maxAgeMs}) -> the shared sample), suspend, resume (a function or a list tried in order), ownProcesses, queuePids,
// freeRamMb (default: the free system RAM in MB), table (async -> process rows), jobPids (async -> pids of the lease job, or null).

import { readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { createGpuRun, sideFile } from './gpu-run.mjs';
import { takeSample } from './gpu-card.mjs';
import { ownProcessesOf } from './gpu-wait.mjs';
import { readTree } from './reaper.mjs';
import { gpuOnce, snapOnce, suspendProcessesOnce, resumeProcessesOnce } from './win-proc.mjs';

const AC_PROC = /^ac-proc(-[0-9a-f]+)?(\.exe)?$/i;
const WRAPPER_CMD = /resource-queue(\.mjs)?["']?\s+run(\s|$)/i;
export const UNDECLARED_TEXT = 'resource-queue: this job uses the graphics card, so its next run also takes the gpu slot.';

const pidOf = (v) => (Number.isInteger(v) && v > 0 ? v : null);

/** The pids of the queue wrappers that have a lease or a ticket in the ledger folder: [{id, pid}] each. Never throws. */
export function ledgerWrappers(dir) {
  const leases = []; const tickets = [];
  let names = [];
  try { names = readdirSync(dir); } catch { return { leases, tickets }; }
  for (const n of names) {
    const m = /^(lease|ticket)-([0-9a-f]+)\.json$/.exec(n);
    if (!m) continue;
    let pid = null;
    try { pid = pidOf(JSON.parse(readFileSync(join(dir, n), 'utf8'))?.pid); } catch { pid = null; }
    if (pid) (m[1] === 'lease' ? leases : tickets).push({ id: m[2], pid });
  }
  return { leases, tickets };
}

/**
 * The pids that are never frozen: this wrapper, every other queue wrapper (from the ledger's leases and tickets, and any process
 * that is `resource-queue run`), every native helper (ac-proc) and its direct children (console hosts). A frozen wrapper stops its
 * heartbeat and may hold the ledger lock.
 */
export function neverFrozen(rows, wrapperPids, selfPids = []) {
  const out = new Set([...selfPids, ...wrapperPids].map(Number));
  const list = Array.isArray(rows) ? rows : [];
  const helpers = new Set();
  for (const r of list) {
    if (AC_PROC.test(String(r?.name ?? ''))) { out.add(r.pid); helpers.add(r.pid); } else if (WRAPPER_CMD.test(String(r?.cmd ?? ''))) out.add(r.pid);
  }
  for (const r of list) if (helpers.has(r?.ppid)) out.add(r.pid);
  return out;
}

export function startGpuWire({ io = {}, platform = process.platform, lease, nestedIn = false, declared = false, key = null, needMb = 0, sampler, getControl = () => null, err = () => {} } = {}) {
  const seam = io.gpu && typeof io.gpu === 'object' ? io.gpu : {};
  if (seam.off === true || platform !== 'win32' || !lease || lease.off || lease.bound || nestedIn || !lease.dir || !lease.id) return null;
  const dir = lease.dir;
  const id = lease.id;
  const helper = () => (sampler?.helper && !sampler.helper.dead ? sampler.helper : null);
  let lastRows = null;

  const table = seam.table ?? (async () => {
    const h = helper();
    let rows = null;
    if (h?.snap) { try { rows = await h.snap(); } catch { rows = null; } }
    return Array.isArray(rows) ? rows : snapOnce();
  });
  const jobPids = seam.jobPids ?? (async () => {
    const h = helper();
    if (!sampler?.job?.on || !h || typeof h.jobPids !== 'function') return null;
    const r = await h.jobPids(`Local\\ac-lease-${id}`);
    return r?.ok && Array.isArray(r.pids) ? r.pids : null;
  });

  // Every process of the job now, with its start time: the job object's members, else the recorded tree.
  const ownProcesses = seam.ownProcesses ?? (async () => {
    const rows = await table();
    lastRows = Array.isArray(rows) ? rows : null;
    const byPid = new Map((lastRows ?? []).map((r) => [r.pid, r]));
    let cands = null;
    const members = await jobPids();
    if (Array.isArray(members)) cands = members.map((pid) => ({ pid, start: null }));
    else {
      const tree = readTree(dir, id);
      if (tree) cands = [tree.root, ...(Array.isArray(tree.procs) ? tree.procs : [])].filter(Boolean).map((p) => ({ pid: p.pid, start: Number.isFinite(p.creationTime) ? p.creationTime : null }));
    }
    if (!cands) return [];
    const { leases, tickets } = ledgerWrappers(dir);
    const keep = neverFrozen(lastRows, [...leases, ...tickets].map((w) => w.pid), [process.pid, helper()?.pid ?? 0]);
    const out = [];
    for (const c of cands) {
      if (!Number.isInteger(c.pid) || keep.has(c.pid)) continue;
      const row = byPid.get(c.pid);
      if (lastRows && !row) continue; // gone since it was recorded
      const start = row?.creationTime ?? c.start;
      if (!Number.isFinite(start)) continue; // no start time: it cannot be told from a later process with the same number
      if (row && c.start && Math.abs(row.creationTime - c.start) > 2000) continue;
      out.push({ pid: c.pid, start });
    }
    return out;
  });

  // The other queue jobs' processes, so one of them is never an "outside program".
  const queuePids = seam.queuePids ?? (() => {
    const { leases } = ledgerWrappers(dir);
    const byPid = new Map((lastRows ?? []).map((r) => [r.pid, r]));
    return ownProcessesOf({ dir }, { leases }).filter((e) => {
      const row = byPid.get(e.pid);
      return !row || e.start == null || !row.creationTime || Math.abs(row.creationTime - e.start) <= 2000;
    }).map((e) => e.pid);
  });

  let run = null;
  let ended = false;
  const readCard = async (opts = {}) => {
    const control = getControl();
    // The job was cancelled or its lease is gone: the controller makes no further contact (a cancel is not started again to be ended).
    if (!ended && (lease.released || control?.cancelled || lease.checkCleared?.())) {
      ended = true;
      void run?.stop({ ending: Boolean(control?.cancelled) });
      return null;
    }
    if (typeof seam.readCard === 'function') return seam.readCard(opts);
    return takeSample({ dir, now: (seam.now ?? Date.now)(), cfg: { ...(seam.cfg ?? {}), ...(opts.maxAgeMs !== undefined ? { maxAgeMs: opts.maxAgeMs } : {}) }, read: () => { const h = helper(); return h?.gpu ? h.gpu() : gpuOnce(); } });
  };

  const suspend = seam.suspend ?? ((entries) => { const h = helper(); return h?.suspend ? h.suspend(entries) : suspendProcessesOnce(entries); });
  const resume = seam.resume ?? [(entries) => { const h = helper(); return h?.resume ? h.resume(entries) : null; }, (entries) => resumeProcessesOnce(entries)];

  let saidUndeclared = false;
  try {
    run = createGpuRun({
      dir, leaseId: id, key, declared, needMb, readCard, ownProcesses, suspend, resume, queuePids,
      excludePids: [process.pid, helper()?.pid ?? 0],
      freeRamMb: typeof seam.freeRamMb === 'function' ? seam.freeRamMb : () => Math.round(freemem() / 1048576), // a pause moves the job's card memory into RAM
      ...(seam.cfg ? { cfg: seam.cfg } : {}),
      ...(seam.now ? { now: seam.now } : {}), ...(seam.setTimer ? { setTimer: seam.setTimer } : {}), ...(seam.clearTimer ? { clearTimer: seam.clearTimer } : {}),
      log: (text) => err(`resource-queue: ${text}`),
      onUndeclared: () => { if (!saidUndeclared) { saidUndeclared = true; err(UNDECLARED_TEXT); } },
    });
    run.start();
  } catch { return null; }

  const thaw = async () => {
    let frozen = 0;
    for (let i = 0; i < 3; i += 1) {
      try { frozen = (await run.thaw()).frozen; } catch { frozen = 1; }
      if (!frozen) break;
    }
    return frozen;
  };
  return {
    paused: () => { try { return run.state().phase === 'paused'; } catch { return false; } },
    state: () => run.state(),
    async finish({ ending = false } = {}) {
      ended = true;
      try { await run.stop({ ending }); } catch { /* never throws */ }
      if (!ending && run.state().suspended) await thaw();
    },
    thaw,
    cleanup() {
      try { if (run.state().suspended) return; } catch { /* clean up anyway */ } // still frozen: the file is the only record of who
      const f = sideFile(dir, id);
      for (const p of [f]) { try { unlinkSync(p); } catch { /* gone */ } }
      try { for (const n of readdirSync(dir)) if (n.startsWith(`lease-${id}.gpu.`) && n.endsWith('.tmp')) unlinkSync(join(dir, n)); } catch { /* none */ }
    },
  };
}
