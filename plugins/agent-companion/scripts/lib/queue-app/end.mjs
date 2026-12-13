// Queue app, stage 3: End for programs outside the queue (the server side of the page's "End" button).
//
// The request names processes the page showed: { items: [{ pid, start }], group }. This module never adds one. Right before
// ending, a FRESH reading of the outside list is taken and every item is checked against it (vet): gone, another start time
// (the number was used again), protected by the same marks the page shows (computeOutside decides, there is no second list),
// or in another group than the page said. Anything unclear is left alone and named. What passes is ended parents first
// (a parent starts before its child, so oldest start first), one process at a time, by the reaper's own kill: it re-reads the
// start time right before stopping that one process and refuses on a pid alone. One failure does not stop the others.
//
// Not Windows: the same pid + start time check against a fresh process list, then SIGTERM; no readable start time = refuse.

import { realKill, processSnapshot } from '../reaper.mjs';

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

/**
 * The ender. Seams: outsideView() -> a fresh OutsideView (never the page's old one), kill(target) -> { ok, gone?, skipped?, error? },
 * platform. prepare(body) checks and returns what will happen without touching anything; execute(prep) ends it.
 */
export function createEnder({ outsideView, kill = null, platform = process.platform } = {}) {
  const doKill = kill ?? defaultKill(platform);
  return {
    async prepare(body) {
      const parsed = parseItems(body);
      if (parsed.error) return { ok: false, code: 'bad-request', message: parsed.error };
      let view = null;
      try { view = await outsideView(); } catch { view = null; }
      if (!view || view.ok === false || !Array.isArray(view.groups)) return { ok: false, code: 'unreadable', message: 'The list of programs could not be read just now, so nothing was ended.' };
      const group = typeof body.group === 'string' ? body.group.slice(0, 200) : null;
      return { ok: true, group, ...vet(parsed.items, view, group), asked: parsed.items.length };
    },
    async execute(prep) {
      const ended = []; const failed = []; const gone = [...prep.gone]; const leftAlone = [...prep.leftAlone];
      for (const t of prep.targets) {
        let r;
        try { r = doKill({ pid: t.pid, creationTime: t.start, image: t.name }); } catch (e) { r = { ok: false, error: String(e?.message ?? e) }; }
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
