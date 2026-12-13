// Queue app, stage 3: End for programs outside the queue (the server side of the page's "End" button).
//
// The request names processes the page showed: { items: [{ pid, start }], group }. This module never adds one. Right before
// ending, a FRESH reading of the outside list is taken and every item is checked against it (vet): gone, another start time
// (the number was used again), protected by the same marks the page shows (computeOutside decides, there is no second list),
// or in another group than the page said. Anything unclear is left alone and named. What passes is ended parents first
// (a parent starts before its child, so oldest start first). On Windows the whole list goes to the native helper in ONE call
// (win-proc.mjs, verb end): it opens each process once, checks the start time on that handle and ends it through the same
// handle. Only when the helper cannot run, up to MAX_FALLBACK processes go one by one through hidden PowerShell (async);
// more than that is answered as not possible now. One failure does not stop the others.
//
// Not Windows: the same pid + start time check against a fresh process list, then SIGTERM; no readable start time = refuse.

import { spawn as nodeSpawn } from 'node:child_process';
import { realKill, processSnapshot, winKillScript } from '../reaper.mjs';
import { endProcessesOnce } from '../win-proc.mjs';

/** The most processes the PowerShell route (one start each) is used for when the native helper cannot run. */
export const MAX_FALLBACK = 10;

export const MAX_END_ITEMS = 400;
const MAX_NAME = 80;

const clip = (s) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').slice(0, MAX_NAME);
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const round3 = (x) => Math.round(x * 1000) / 1000;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** The items of a request, checked for shape only: { items } or { error }. Duplicates (same pid and start) are dropped. */
export function parseItems(body) {
  const raw = body?.items;
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'The request did not name any process.' };
  if (raw.length > MAX_END_ITEMS) return { error: `At most ${MAX_END_ITEMS} processes can be ended at once. Nothing was ended.` };
  const seen = new Set(); const items = [];
  for (const it of raw) {
    if (!it || typeof it !== 'object' || !Number.isInteger(it.pid) || it.pid <= 0 || !Number.isFinite(it.start)) {
      return { error: 'Each process needs its number and its start time. Nothing was ended.' };
    }
    const k = `${it.pid}|${it.start}`;
    if (seen.has(k)) continue;
    seen.add(k); items.push({ pid: it.pid, start: it.start });
  }
  return { items };
}

/**
 * Compare the request with a fresh outside view. -> { targets, gone, leftAlone } where targets are the processes to end
 * (oldest start first), gone are items that no longer run, and leftAlone is [{ pid, name, why }].
 */
export function vet(items, view, group = null) {
  const found = new Map(); // pid -> { proc, group }
  let anyHidden = false;
  for (const g of Array.isArray(view?.groups) ? view.groups : []) {
    if (num(g?.hidden) > 0) anyHidden = true;
    for (const p of Array.isArray(g?.procs) ? g.procs : []) if (Number.isInteger(p?.pid)) found.set(p.pid, { proc: p, group: g });
  }
  const targets = []; const gone = []; const leftAlone = [];
  for (const it of items) {
    const hit = found.get(it.pid);
    if (!hit) {
      if (anyHidden) leftAlone.push({ pid: it.pid, name: `process ${it.pid}`, why: 'It is not in the current list, so it was not touched.' });
      else gone.push({ pid: it.pid, name: `process ${it.pid}` });
      continue;
    }
    const { proc: p, group: g } = hit;
    const name = clip(p.name) || `process ${it.pid}`;
    if (!Number.isFinite(p.startedAt)) { leftAlone.push({ pid: it.pid, name, why: 'Its start time cannot be read, so it cannot be told apart from another program.' }); continue; }
    if (p.startedAt !== it.start) { leftAlone.push({ pid: it.pid, name, why: 'Its number now belongs to another program than the one shown.' }); continue; }
    if (p.protected || g.kind === 'queue' || g.kind === 'claude' || g.kind === 'antivirus' || g.kind === 'system') {
      leftAlone.push({ pid: it.pid, name, why: (typeof p.why === 'string' && p.why) || 'It is protected.' }); continue;
    }
    if (typeof group === 'string' && group && g.key !== group) { leftAlone.push({ pid: it.pid, name, why: 'It is no longer part of the group shown.' }); continue; }
    targets.push({ pid: it.pid, start: it.start, name, cores: num(p.cores), memMb: num(p.memMb), group: g.key, groupName: clip(g.name) });
  }
  targets.sort((a, b) => a.start - b.start || a.pid - b.pid);
  return { targets, gone, leftAlone };
}

/** Not Windows: same pid + start time against a fresh process list, then SIGTERM. */
export function posixKill(target, { snapshot = processSnapshot, kill = process.kill.bind(process) } = {}) {
  if (!Number.isInteger(target?.pid) || target.pid <= 1) return { ok: false, error: 'refused pid' };
  if (!Number.isFinite(target.creationTime)) return { ok: false, error: 'no start time' };
  let rows = null;
  try { rows = snapshot(); } catch { rows = null; }
  if (!Array.isArray(rows)) return { ok: false, error: 'the process list could not be read' };
  const row = rows.find((r) => r.pid === target.pid);
  if (!row) return { ok: true, gone: true };
  if (row.creationTime == null) return { ok: false, error: 'its start time cannot be read' };
  if (Math.abs(row.creationTime - target.creationTime) > 1000) return { ok: true, gone: true, skipped: 'pid-reused' };
  try { kill(target.pid, 'SIGTERM'); return { ok: true }; } catch (e) { return e?.code === 'ESRCH' ? { ok: true, gone: true } : { ok: false, error: String(e?.message ?? e).slice(0, 200) }; }
}

const defaultKill = (platform) => (t) => (platform === 'win32' ? realKill(t, { platform }) : posixKill(t));

/** The old per-process route on Windows, without blocking the server: one hidden PowerShell, same exit codes as realKill. */
export function psKillAsync(target, { spawn = nodeSpawn, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    if (!Number.isInteger(target?.pid) || target.pid <= 4) { resolve({ ok: false, error: 'refused pid' }); return; }
    if (!Number.isFinite(target.creationTime)) { resolve({ ok: false, error: 'no creation time' }); return; }
    let err = ''; let child; let done = false;
    const end = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } end({ ok: false, error: 'timed out' }); }, timeoutMs);
    try { child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', winKillScript(target)], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) { end({ ok: false, error: String(e?.message ?? e).slice(0, 200) }); return; }
    child.stderr?.on('data', (d) => { err += d; });
    child.on('error', (e) => end({ ok: false, error: String(e?.message ?? e).slice(0, 200) }));
    child.on('close', (code) => {
      if (code === 0) end({ ok: true });
      else if (code === 128) end({ ok: true, gone: true });
      else if (code === 129) end({ ok: true, gone: true, skipped: 'pid-reused' });
      else end({ ok: false, error: err.trim().slice(0, 200) || `exit ${code}` });
    });
  });
}

const NATIVE_WHY = {
  no_rights: (e) => `Windows did not allow it (error ${e.err ?? '?'}).`,
  failed: (e) => `Windows could not end it (error ${e.err ?? '?'}).`,
  refused: () => 'It is a system process and is never ended.',
  bad_entry: () => 'The request for it was not understood.',
};

/** One helper answer row -> the same { ok, gone?, skipped?, error? } the per-process route gives. */
export function fromNative(row) {
  switch (row?.result) {
    case 'ended': return { ok: true };
    case 'gone': return { ok: true, gone: true };
    case 'other_start': return { ok: true, gone: true, skipped: 'pid-reused' };
    case 'not_in_job': return { ok: true, gone: true, skipped: 'not-in-job' };
    default: return { ok: false, error: (NATIVE_WHY[row?.result] ?? NATIVE_WHY.failed)(row ?? {}) };
  }
}

/**
 * The ender. Seams: outsideView() -> a fresh OutsideView (never the page's old one), kill(target) -> { ok, gone?, skipped?, error? },
 * platform. prepare(body) checks and returns what will happen without touching anything; execute(prep) ends it.
 */
export function createEnder({ outsideView, kill = null, platform = process.platform, endBatch = endProcessesOnce, killAsync = psKillAsync } = {}) {
  const doKill = kill ?? defaultKill(platform);
  const useBatch = !kill && platform === 'win32';
  // -> an array of results, one per target in order, or { refused: message } when nothing could be done.
  const run = async (targets) => {
    if (!useBatch) return targets.map((t) => { try { return doKill({ pid: t.pid, creationTime: t.start, image: t.name }); } catch (e) { return { ok: false, error: String(e?.message ?? e) }; } });
    let rows = null;
    try { rows = await endBatch(targets.map((t) => ({ pid: t.pid, start: t.start })), { platform }); } catch { rows = null; }
    if (Array.isArray(rows) && rows.length === targets.length) return rows.map(fromNative);
    if (targets.length > MAX_FALLBACK) return { refused: 'Ending this many programs is not possible just now (the fast way is not ready yet). Nothing was ended; try again in a minute or end fewer.' };
    const out = [];
    for (const t of targets) {
      try { out.push(await killAsync({ pid: t.pid, creationTime: t.start, image: t.name })); } catch (e) { out.push({ ok: false, error: String(e?.message ?? e) }); }
    }
    return out;
  };
  return {
    async prepare(body) {
      const parsed = parseItems(body);
      if (parsed.error) return { ok: false, code: 'bad-request', message: parsed.error };
      let view = null;
      try { view = await outsideView(); } catch { view = null; }
      if (!view || view.ok === false || !Array.isArray(view.groups)) return { ok: false, code: 'unreadable', message: 'The list of programs could not be read just now, so nothing was ended.' };
      const group = typeof body.group === 'string' ? body.group.slice(0, 200) : null;
      // A runtime that many unrelated programs share: one process at a time, never the whole group.
      const named = new Set(parsed.items.map((it) => it.pid));
      if (parsed.items.length > 1 && view.groups.some((g) => g?.shared === true && (g.key === group || (Array.isArray(g.procs) && g.procs.some((p) => named.has(p?.pid)))))) {
        return { ok: false, code: 'shared-group', message: 'These are separate programs that all run on the same thing. Nothing was ended; end them one by one.' };
      }
      return { ok: true, group, ...vet(parsed.items, view, group), asked: parsed.items.length };
    },
    async execute(prep) {
      const ended = []; const failed = []; const gone = [...prep.gone]; const leftAlone = [...prep.leftAlone];
      const results = prep.targets.length ? await run(prep.targets) : [];
      if (results.refused) return { ok: false, code: 'not-possible', message: results.refused };
      for (const [i, t] of prep.targets.entries()) {
        const r = results[i];
        if (r?.ok && r.skipped) leftAlone.push({ pid: t.pid, name: t.name, why: 'Its number now belongs to another program than the one shown.' });
        else if (r?.ok && r.gone) gone.push({ pid: t.pid, name: t.name });
        else if (r?.ok) ended.push(t);
        else failed.push({ pid: t.pid, name: t.name, error: String(r?.error ?? 'It could not be ended.').split(/\r?\n/)[0].slice(0, 160) });
      }
      const cores = round3(ended.reduce((a, t) => a + t.cores, 0));
      const memMb = Math.round(ended.reduce((a, t) => a + t.memMb, 0));
      const parts = [`Ended ${plural(ended.length, 'process', 'processes')}.`];
      if (gone.length) parts.push(`${plural(gone.length, 'was', 'were')} gone already.`);
      if (leftAlone.length) parts.push(`${plural(leftAlone.length, 'was', 'were')} left alone: ${[...new Set(leftAlone.map((l) => l.name))].slice(0, 5).join(', ')}.`);
      if (failed.length) parts.push(`Could not end: ${[...new Set(failed.map((f) => f.name))].slice(0, 5).join(', ')}.`);
      return {
        ok: true, action: 'end', id: null,
        ended: ended.length, gone: gone.length, leftAlone, failed,
        freed: { cores, memMb },
        message: parts.join(' '),
      };
    },
  };
}
