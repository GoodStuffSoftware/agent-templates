// What is a lease running? `resource-queue.mjs jobs [<lease id>]`: for each live lease, its processes with
// cpu and memory. Read only: nothing here stops, suspends or releases anything.
//
// Members come from the lease's Windows Job Object (`Local\ac-lease-<id>`, listed by the native helper's
// `jobpids` verb), which also holds detached children that left the wrapper's process tree. When the job
// cannot be read (bound or foreign lease, job gone, access denied, no helper) or off Windows, the members are
// the recorded process tree united with a live parent walk from the lease pid, and the report says why.
//
// buildJobsReport() and formatJobs() are pure; collectJobsReport() does the sampling through injected seams.

import { recordTree } from './reaper.mjs';
import { ramDiffers } from './live-capacity.mjs';

export const JOB_ROWS_DEFAULT = 40;
export const jobNameOf = (id) => `Local\\ac-lease-${id}`;

const num = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const round = (v, d = 2) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);
const startOf = (r) => num(r.creationTime ?? r.startedAt);

/** A short, plain reason a job could not be read, from the helper's reply (or the lack of one). */
export function jobReason(reply) {
  if (!reply) return 'native helper unavailable';
  if (reply.ok) return null;
  const why = String(reply.reason ?? '');
  if (/error 2\b/.test(why)) return 'job gone (its processes have exited, or it never had one)';
  if (/error 5\b/.test(why)) return 'access denied (the wrapper may run elevated)';
  return why || 'job unreadable';
}

/**
 * Pids of a lease's recorded process tree united with a live parent walk from its pid, restricted to processes
 * in `table` (a recorded pid counts only when its creation time still matches: a reused pid is not ours).
 * The lease's own pid is included when it is alive.
 */
export function treePids(table, lease, recorded = null) {
  const byPid = new Map(table.map((r) => [r.pid, r]));
  const out = new Set();
  if (byPid.has(lease.pid)) out.add(lease.pid);
  for (const p of recorded?.procs ?? []) {
    const live = byPid.get(p.pid);
    if (live && (p.creationTime == null || startOf(live) == null || startOf(live) === p.creationTime)) out.add(p.pid);
  }
  const walked = recordTree(table.map((r) => ({ ...r, creationTime: startOf(r) })), lease.pid);
  for (const p of walked?.procs ?? []) out.add(p.pid);
  if (!walked) { // no creation times (some platforms): a plain ppid walk
    const kids = new Map();
    for (const r of table) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r.pid); }
    const todo = [lease.pid];
    for (let i = 0; i < todo.length && i < 5000; i += 1) for (const k of kids.get(todo[i]) ?? []) if (k !== lease.pid && !out.has(k)) { out.add(k); todo.push(k); }
  }
  return [...out];
}

/**
 * Build the report. `leases`: [{id, pid, label, project, declared, charged, measuredCpu, overage?, bound, foreign}].
 * `table0` / `table1`: process rows ({pid, ppid, name, cpuMs, memMb, creationTime|startedAt}) `sampleMs` apart;
 * `table1` null means one snapshot only (cpu is then null per process). `jobOf(lease)` returns the helper's reply
 * for the lease's job (or null / undefined); `treeOf(lease)` returns the tree pids. Both are sync, pre-fetched by
 * the caller.
 */
export function buildJobsReport({
  leases, table0 = null, table1 = null, sampleMs = null, jobOf = () => null, treeOf = () => [], platform = process.platform, dir = null, at = Date.now(),
}) {
  const current = table1 ?? table0 ?? [];
  const byPid = new Map(current.map((r) => [r.pid, r]));
  const sampled = Boolean(table0 && table1 && sampleMs > 0);
  const before = new Map((sampled ? table0 : []).map((r) => [r.pid, r]));
  const out = leases.map((l) => {
    let source = 'tree'; let reason = null; let pids = null;
    if (platform === 'win32') {
      if (l.foreign) reason = 'job: lease belongs to another ledger';
      else if (l.bound) reason = 'job: bound lease (no job of its own)';
      else {
        const reply = jobOf(l);
        const why = jobReason(reply);
        if (!why) { source = 'job'; pids = reply.pids; } else reason = `job: ${why}`;
      }
    }
    if (pids === null) pids = treeOf(l) ?? [];
    const members = [];
    for (const pid of new Set(pids)) {
      const r = byPid.get(pid);
      if (!r) continue; // exited since the snapshot
      const was = before.get(pid);
      const sameProc = was && startOf(was) === startOf(r);
      let cpu = null;
      if (sampled) {
        if (sameProc) cpu = Math.max(0, (num(r.cpuMs) ?? 0) - (num(was.cpuMs) ?? 0)) / sampleMs;
        else if (!was && num(r.cpuMs) !== null) cpu = num(r.cpuMs) / sampleMs; // started inside the window: all its cpu is in it
      }
      members.push({
        pid, ppid: r.ppid ?? null, name: String(r.name ?? ''), cpu: round(cpu), cpuMs: num(r.cpuMs),
        ramMb: num(r.memMb), wsMb: num(r.wsMb ?? r.memMb), startedAt: startOf(r),
      });
    }
    members.sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1) || (b.ramMb ?? -1) - (a.ramMb ?? -1) || a.pid - b.pid);
    const cpus = members.filter((m) => m.cpu !== null);
    const rams = members.filter((m) => m.ramMb !== null);
    const measuredCpu = num(l.measuredCpu);
    const charged = num(l.charged);
    return {
      id: l.id, pid: l.pid, label: l.label || '', project: l.project || '', declared: num(l.declared), charged,
      measuredCpu, overage: l.overage ?? (measuredCpu !== null && charged !== null ? round(Math.max(0, measuredCpu - charged)) : null),
      source, reason, members,
      totals: { count: members.length, cpu: cpus.length ? round(cpus.reduce((a, m) => a + m.cpu, 0)) : null, ramMb: rams.length ? rams.reduce((a, m) => a + m.ramMb, 0) : null, wsMb: rams.length ? rams.reduce((a, m) => a + (m.wsMb ?? m.ramMb), 0) : null },
    };
  });
  return { ok: true, dir, at, sampleMs: sampled ? sampleMs : null, leases: out };
}

/** Text form: a header per lease, then members by cpu (at most `rows`, all when rows is null). */
export function formatJobs(report, { rows = JOB_ROWS_DEFAULT } = {}) {
  if (!report.leases.length) return 'no live leases';
  const lines = [];
  for (const l of report.leases) {
    const bits = [];
    if (l.declared !== null) bits.push(`box ${l.declared}`);
    if (l.measuredCpu !== null) bits.push(`measured ${l.measuredCpu} cpu`);
    if (ramDiffers(l.totals.ramMb, l.totals.wsMb)) bits.push(`ram ${l.totals.ramMb} MB committed, ${l.totals.wsMb} MB working set`);
    const src = l.reason ? `${l.source}; ${l.reason}` : l.source;
    lines.push(`lease ${l.id} pid ${l.pid}${l.label ? ` [${l.label}]` : ''}${l.project ? ` @${l.project}` : ''}${bits.length ? `, ${bits.join(', ')}` : ''}, ${l.totals.count} member${l.totals.count === 1 ? '' : 's'} (${src})`);
    if (l.members.length) {
      lines.push(`    ${'pid'.padStart(7)} ${'cpu'.padStart(6)} ${'ram MB'.padStart(7)}  name`);
      const shown = rows === null ? l.members : l.members.slice(0, rows);
      for (const m of shown) {
        lines.push(`    ${String(m.pid).padStart(7)} ${(m.cpu === null ? '-' : m.cpu.toFixed(2)).padStart(6)} ${(m.ramMb === null ? '-' : String(m.ramMb)).padStart(7)}  ${m.name}`);
      }
      if (shown.length < l.members.length) lines.push(`    ... ${l.members.length - shown.length} more (use --all)`);
      lines.push(`    ${'total'.padStart(7)} ${(l.totals.cpu === null ? '-' : l.totals.cpu.toFixed(2)).padStart(6)} ${(l.totals.ramMb === null ? '-' : String(l.totals.ramMb)).padStart(7)}${ramDiffers(l.totals.ramMb, l.totals.wsMb) ? `  (working set ${l.totals.wsMb})` : ''}`);
    }
  }
  if (report.sampleMs === null) lines.push('(one snapshot: cpu not measured)');
  return lines.join('\n');
}

/**
 * Take the snapshots and job reads, then build the report. Seams: `snap()` -> rows or null (async),
 * `jobPids(name)` -> reply or null (async), `fallbackTable()` -> rows or null, `readTreeOf(id)`, `sleep(ms)`, `now()`.
 * `noSample` takes one snapshot. Never writes anything.
 */
export async function collectJobsReport({
  leases, snap = null, jobPids = null, fallbackTable = () => null, readTreeOf = () => null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now, sampleMs = 1000, noSample = false, platform = process.platform, dir = null,
}) {
  const first = (snap ? await snap() : null) ?? fallbackTable();
  if (!first) return { ok: false, error: 'could not read the process table', dir, at: now(), sampleMs: null, leases: [] };
  const t0 = now();
  let table1 = null; let elapsed = null;
  if (!noSample) {
    await sleep(sampleMs);
    const second = (snap ? await snap() : null) ?? fallbackTable();
    if (second) { table1 = second; elapsed = Math.max(1, now() - t0); }
  }
  const nowTable = table1 ?? first;
  const replies = new Map();
  if (platform === 'win32' && jobPids) {
    for (const l of leases) if (!l.foreign && !l.bound) replies.set(l.id, await jobPids(jobNameOf(l.id)));
  }
  return buildJobsReport({
    leases, table0: first, table1, sampleMs: elapsed, jobOf: (l) => replies.get(l.id) ?? null,
    treeOf: (l) => treePids(nowTable, l, readTreeOf(l.id)), platform, dir, at: now(),
  });
}
