// Queue app, stage 3: End for programs outside the queue (the server side of the page's "End" button).
//
// The request names processes the page showed: { items: [{ pid, start }], group }. This module never adds one. Right before
// ending, a FRESH reading of the outside list is taken and every item is checked against it (vet): gone, another start time
// (the number was used again), protected by the same marks the page shows (computeOutside decides, there is no second list),
// or in another group than the page said. Anything unclear is left alone and named. What passes is ended parents first
// (a parent starts before its child, so oldest start first). On Windows the whole list goes to the native helper in ONE call
// (win-proc.mjs, verb end): it opens each process once, checks the start time on that handle and ends it through the same
// handle. When the helper times out or crashes, nothing is assumed: the list is read again and each process is said to be gone,
// running or not known (list unreadable: "not known which ended"). Only the ones still running go one by one through hidden
// PowerShell (async), at most MAX_FALLBACK and FALLBACK_TOTAL_MS in all; the rest is said not to be tried. One failure does not stop the others.
//
// Not Windows: the same pid + start time check against a fresh process list, then SIGTERM; no readable start time = refuse.

import { spawn as nodeSpawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, relative, isAbsolute, sep } from 'node:path';
import { realKill, processSnapshot, winKillScript } from '../reaper.mjs';
import { endProcessesOnce } from '../win-proc.mjs';

/** The most processes the PowerShell route (one start each) is used for when the native helper cannot run, and its time in all. */
export const MAX_FALLBACK = 10;
export const FALLBACK_TOTAL_MS = 20_000;
export const UNKNOWN_SENTENCE = 'It is not known which of them ended. Look at the list again in a few seconds.';

/** Not Windows: the time one End may take in all (signals plus the wait for the processes to go), and the pause between two checks. */
export const POSIX_TOTAL_MS = 10_000;
export const POSIX_STEP_MS = 100;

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

/** The program file a command line starts: its first word, or the quoted first part. '' when it is not an absolute path. */
export function programPathOf(cmd) {
  const s = String(cmd ?? '').trim();
  const m = /^"([^"]*)"|^'([^']*)'|^(\S+)/.exec(s);
  const p = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
  return p && isAbsolute(p) ? p : '';
}

/** Is this program file (real path, links resolved) named `only` and inside the folder `dir` (already a real path)? -> null when yes, else the plain reason. */
function outsideQueueFolder(cmd, only, dir, realpath) {
  const p = programPathOf(cmd);
  if (!p) return 'Its program file cannot be read from its command, so it was not ended.';
  let real = '';
  try { real = realpath(p); } catch { return 'Its program file could not be checked, so it was not ended.'; }
  if (typeof real !== 'string' || !real) return 'Its program file could not be checked, so it was not ended.';
  const fold = (x) => (process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() : x);
  const file = fold(real);
  if (basename(file) !== only) return 'Its program file is not the one this page may end.';
  const r = relative(dir, file);
  if (r === '' || r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r)) return 'Its program file is outside the queue folder, so it was not ended.';
  return null;
}

/**
 * Compare the request with a fresh outside view. -> { targets, gone, leftAlone } where targets are the processes to end
 * (oldest start first), gone are items that no longer run, and leftAlone is [{ pid, name, why }].
 */
export function vet(items, view, group = null, only = null, never = [], onlyDir = null, realpath = realpathSync.native) {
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
    const kept = never.find((n) => { try { return n.test({ name: p.name, cmd: p.cmd }); } catch { return false; } });
    if (kept) { leftAlone.push({ pid: it.pid, name, why: `It is on your never-end list (${kept.src}).` }); continue; }
    if (only && String(p.name ?? '').trim().toLowerCase() !== only) { leftAlone.push({ pid: it.pid, name, why: 'Ending is limited to one program here, and this is not it.' }); continue; }
    if (only && onlyDir) {
      const why = outsideQueueFolder(p.cmd, only, onlyDir, realpath);
      if (why) { leftAlone.push({ pid: it.pid, name, why }); continue; }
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

/**
 * Not Windows, the whole list at once: ONE process list for the request, each target compared with it on its start time, SIGTERM,
 * then the processes are looked at again (signal 0, no new list) until they are gone or the time is up. -> one result per target:
 * { ok: true } gone after the signal, { ok: true, gone, skipped? } not there or another program, { ok: false, stillRunning } still
 * there when the time was up, { ok: false, notTried } no time left before its turn, { ok: false, error }.
 */
export async function posixEnd(targets, { snapshot = processSnapshot, kill = process.kill.bind(process), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), clock = Date.now, totalMs = POSIX_TOTAL_MS } = {}) {
  const deadline = clock() + totalMs;
  let rows = null;
  try { rows = await snapshot(); } catch { rows = null; }
  if (!Array.isArray(rows)) return targets.map(() => ({ ok: false, error: 'the process list could not be read' }));
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const results = new Array(targets.length).fill(null);
  const sent = [];
  for (const [i, t] of targets.entries()) {
    if (!Number.isInteger(t?.pid) || t.pid <= 1) { results[i] = { ok: false, error: 'refused pid' }; continue; }
    if (!Number.isFinite(t.start)) { results[i] = { ok: false, error: 'no start time' }; continue; }
    const row = byPid.get(t.pid);
    if (!row) { results[i] = { ok: true, gone: true }; continue; }
    if (row.creationTime == null) { results[i] = { ok: false, error: 'its start time cannot be read' }; continue; }
    if (Math.abs(row.creationTime - t.start) > 1000) { results[i] = { ok: true, gone: true, skipped: 'pid-reused' }; continue; }
    if (clock() >= deadline) { results[i] = { ok: false, notTried: true, error: 'Not tried.' }; continue; }
    try { kill(t.pid, 'SIGTERM'); sent.push(i); } catch (e) { results[i] = e?.code === 'ESRCH' ? { ok: true, gone: true } : { ok: false, error: String(e?.message ?? e).slice(0, 200) }; }
  }
  const there = (pid) => { try { kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
  let waiting = sent;
  for (;;) {
    waiting = waiting.filter((i) => there(targets[i].pid));
    if (!waiting.length || clock() >= deadline) break;
    await sleep(POSIX_STEP_MS);
  }
  const stay = new Set(waiting);
  for (const i of sent) results[i] = stay.has(i) ? { ok: false, stillRunning: true, error: 'It was still running when the time was up.' } : { ok: true };
  return results;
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
const SHARED_SENTENCE = 'These are separate programs that all run on the same thing. Nothing was ended; end them one by one.';

/** Is the request more than one process of a runtime that many unrelated programs share (in this reading)? */
function sharedGroupIn(view, items, group) {
  const named = new Set((items ?? []).map((it) => it.pid));
  return named.size > 1 && (view?.groups ?? []).some((g) => g?.shared === true && (g.key === group || (Array.isArray(g.procs) && g.procs.some((p) => named.has(p?.pid)))));
}

/** What a fresh reading says of one target: 'running', 'gone', 'reused' (the number belongs to another program now) or 'unknown'. */
export function stateIn(view, t) {
  let anyHidden = false;
  for (const g of Array.isArray(view?.groups) ? view.groups : []) {
    if (num(g?.hidden) > 0) anyHidden = true;
    for (const p of Array.isArray(g?.procs) ? g.procs : []) {
      if (p?.pid !== t.pid) continue;
      if (!Number.isFinite(p.startedAt)) return 'unknown';
      return p.startedAt === t.start ? 'running' : 'reused';
    }
  }
  return anyHidden ? 'unknown' : 'gone';
}

export function createEnder({ outsideView, kill = null, platform = process.platform, endBatch = endProcessesOnce, killAsync = psKillAsync, clock = Date.now, only = null, never: neverIn = [], neverOff = 'Ending programs is off.', onlyDir = null, realpath = realpathSync.native, posix = {} } = {}) {
  // The never-end list, read at every use when it is a function. A function may answer { never, ok }: ok false, or a throw, means the
  // list cannot be read, and then nothing is ended (neverOff is the sentence the caller owns). -> { list, ok }.
  const neverRead = () => {
    let v = neverIn;
    if (typeof neverIn === 'function') { try { v = neverIn(); } catch { return { list: [], ok: false }; } }
    if (Array.isArray(v)) return { list: v, ok: true };
    return { list: Array.isArray(v?.never) ? v.never : [], ok: v?.ok !== false };
  };
  const doKill = kill ?? defaultKill(platform);
  const useBatch = !kill && platform === 'win32';
  // -> { results: one per target in order, reread } or { unknown: true } when the helper failed and the list could not be read again.
  // After a helper timeout or crash some of the processes may be ended already, so nothing is assumed: the list is read again, each
  // process is gone, running or not known, and only the ones still running go the slow way (at most MAX_FALLBACK, within FALLBACK_TOTAL_MS).
  const run = async (targets, prep) => {
    if (!useBatch && !kill && platform !== 'win32') return { results: await posixEnd(targets, { clock, ...posix }) };
    if (!useBatch) return { results: targets.map((t) => { try { return doKill({ pid: t.pid, creationTime: t.start, image: t.name }); } catch (e) { return { ok: false, error: String(e?.message ?? e) }; } }) };
    let rows = null;
    try { rows = await endBatch(targets.map((t) => ({ pid: t.pid, start: t.start })), { platform }); } catch { rows = null; }
    if (Array.isArray(rows) && rows.length === targets.length) return { results: rows.map(fromNative) };
    let fresh = null;
    try { fresh = await outsideView(); } catch { fresh = null; }
    if (!fresh || fresh.ok === false || !Array.isArray(fresh.groups)) return { unknown: true };
    const deadline = clock() + FALLBACK_TOTAL_MS;
    let tried = 0;
    const results = [];
    // The fresh reading is judged again, as before the first time: protected, never-list, one program, group, shared runtime.
    const shared = sharedGroupIn(fresh, prep.items, prep.group);
    const nv = neverRead();
    const again = vet(prep.items, fresh, prep.group, only, nv.list, onlyDir, realpath);
    const ok = new Set(again.targets.map((x) => x.pid));
    const why = new Map(again.leftAlone.map((x) => [x.pid, x.why]));
    for (const t of targets) {
      const st = stateIn(fresh, t);
      if (st === 'running' && !nv.ok) { results.push({ ok: true, gone: true, skipped: 'left', why: neverOff }); continue; }
      if (st === 'running' && shared) { results.push({ ok: true, gone: true, skipped: 'left', why: SHARED_SENTENCE }); continue; }
      if (st === 'running' && !ok.has(t.pid)) { results.push({ ok: true, gone: true, skipped: 'left', why: why.get(t.pid) ?? 'It is not on the current list, so it was not touched.' }); continue; }
      if (st === 'gone') { results.push({ ok: true, gone: true }); continue; }
      if (st === 'reused') { results.push({ ok: true, gone: true, skipped: 'pid-reused' }); continue; }
      if (st === 'unknown') { results.push({ ok: false, error: 'It is not known whether it ended.', unknown: true }); continue; }
      const left = deadline - clock();
      if (tried >= MAX_FALLBACK || left <= 0) { results.push({ ok: false, notTried: true, error: 'Not tried.' }); continue; }
      tried += 1;
      try { results.push(await killAsync({ pid: t.pid, creationTime: t.start, image: t.name }, { timeoutMs: left })); } catch (e) { results.push({ ok: false, error: String(e?.message ?? e) }); }
    }
    return { results, reread: true };
  };
  return {
    async prepare(body) {
      const parsed = parseItems(body);
      if (parsed.error) return { ok: false, code: 'bad-request', message: parsed.error };
      let view = null;
      try { view = await outsideView(); } catch { view = null; }
      if (!view || view.ok === false || !Array.isArray(view.groups)) return { ok: false, code: 'unreadable', message: 'The list of programs could not be read just now, so nothing was ended.' };
      const nv = neverRead();
      if (!nv.ok) return { ok: false, code: 'end-off', message: neverOff };
      const group = typeof body.group === 'string' ? body.group.slice(0, 200) : null;
      // A runtime that many unrelated programs share: one process at a time, never the whole group.
      if (sharedGroupIn(view, parsed.items, group)) return { ok: false, code: 'shared-group', message: SHARED_SENTENCE };
      return { ok: true, group, items: parsed.items, ...vet(parsed.items, view, group, only, nv.list, onlyDir, realpath), asked: parsed.items.length };
    },
    async execute(prep) {
      const ended = []; const failed = []; const gone = [...prep.gone]; const leftAlone = [...prep.leftAlone];
      const ran = prep.targets.length ? await run(prep.targets, prep) : { results: [] };
      if (ran.unknown) return { ok: false, code: 'unknown', message: UNKNOWN_SENTENCE };
      const { results, reread } = ran;
      const notTried = []; const unknown = []; const stillRunning = [];
      for (const [i, t] of prep.targets.entries()) {
        const r = results[i];
        if (r?.notTried) notTried.push({ pid: t.pid, name: t.name });
        else if (r?.stillRunning) stillRunning.push({ pid: t.pid, name: t.name });
        else if (r?.ok && r.skipped === 'left') leftAlone.push({ pid: t.pid, name: t.name, why: r.why });
        else if (r?.unknown) unknown.push({ pid: t.pid, name: t.name });
        else if (r?.ok && r.skipped) leftAlone.push({ pid: t.pid, name: t.name, why: 'Its number now belongs to another program than the one shown.' });
        else if (r?.ok && r.gone) gone.push({ pid: t.pid, name: t.name });
        else if (r?.ok) ended.push(t);
        else failed.push({ pid: t.pid, name: t.name, error: String(r?.error ?? 'It could not be ended.').split(/\r?\n/)[0].slice(0, 160) });
      }
      const cores = round3(ended.reduce((a, t) => a + t.cores, 0));
      const memMb = Math.round(ended.reduce((a, t) => a + t.memMb, 0));
      const names = (l) => [...new Set(l.map((x) => x.name))].slice(0, 5).join(', ');
      const parts = reread ? ['The fast way stopped partway, so the list was read again.'] : [];
      if (ended.length) parts.push(`Ended ${plural(ended.length, 'process', 'processes')}.`);
      else if (!reread) parts.push('Nothing was ended.');
      if (gone.length) parts.push(`${plural(gone.length, 'was', 'were')} gone already.`);
      if (leftAlone.length) parts.push(`${plural(leftAlone.length, 'was', 'were')} left alone: ${[...new Set(leftAlone.map((l) => l.name))].slice(0, 5).join(', ')}.`);
      if (failed.length) parts.push(`Could not end: ${names(failed)}.`);
      if (notTried.length) parts.push(`${plural(notTried.length, 'was', 'were')} not tried (the slow way ends at most ${MAX_FALLBACK}, within ${FALLBACK_TOTAL_MS / 1000} s): ${names(notTried)}. Look at the list and try again.`);
      if (stillRunning.length) parts.push(`${plural(stillRunning.length, 'was', 'were')} still running when the time was up: ${names(stillRunning)}. Look at the list again.`);
      if (unknown.length) parts.push(`It is not known whether these ended: ${names(unknown)}. Look at the list again in a few seconds.`);
      return {
        ok: true, action: 'end', id: null,
        ended: ended.length, gone: gone.length, leftAlone, failed, notTried, unknown, stillRunning,
        freed: { cores, memMb },
        message: parts.join(' '),
      };
    },
  };
}
