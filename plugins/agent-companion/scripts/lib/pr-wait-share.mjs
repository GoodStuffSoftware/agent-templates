// Shares one pr-wait between callers that wait on the same thing.
//
// The first pr-wait on a (repo, mode, target) creates state/pr-wait/<key>.json
// with an exclusive create (flag 'wx': pid, start, deadline) and is the OWNER.
// A later pr-wait that finds a live owner ATTACHES: it reads only
// <key>.result.json, so it makes no gh call. The owner writes the result file
// when it finishes. An owner that died (pid gone) or ran past its deadline is
// stale and is taken over.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from '../../hooks/lib/context.mjs';

const dir = () => {
  const d = join(stateDir(), 'pr-wait');
  try { if (!existsSync(d)) mkdirSync(d, { recursive: true }); } catch { /* fail open */ }
  return d;
};
const ownerPath = (key) => join(dir(), `${key}.json`);
const resultPath = (key) => join(dir(), `${key}.result.json`);

// The key names the thing waited on, never the caller. A PR URL is reduced to
// its repo and number; without --repo the working directory stands in for the
// repo, so two checkouts with the same PR number do not share a wait.
export function shareKey({ repo, mode, target, cwd }) {
  let r = String(repo || '');
  let t = String(target || '');
  const m = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(t);
  if (m) { if (!r) r = m[1]; t = m[2]; }
  if (mode === 'commit' && /^[0-9a-f]{7,40}$/i.test(t)) t = t.toLowerCase();
  const scope = r ? r.toLowerCase() : `cwd:${cwd || ''}`;
  return createHash('sha256').update(`${scope}|${mode}|${t}`).digest('hex').slice(0, 24);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

// null: no owner file. { stale, info }: the parsed owner. A file that does not
// parse yet is an owner still being written: live while it is young.
function readOwner(key, now) {
  const p = ownerPath(key);
  let text;
  try { text = readFileSync(p, 'utf8'); } catch { return null; }
  let info;
  try { info = JSON.parse(text); } catch { info = null; }
  if (!info) {
    let young = false;
    try { young = now - statSync(p).mtimeMs < 5000; } catch { /* gone */ }
    return { stale: !young, info: null, text };
  }
  const stale = !pidAlive(info.pid) || now > Number(info.deadline);
  return { stale, info, text };
}

// 'owner' (this process now holds the key) or 'attach' (a live owner exists; start is its start stamp).
export function claim(key, deadline, now = Date.now()) {
  const mine = JSON.stringify({ pid: process.pid, start: now, deadline });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(ownerPath(key), mine, { flag: 'wx' });
      try { unlinkSync(resultPath(key)); } catch { /* none left over */ }
      return { role: 'owner', start: now };
    } catch (e) {
      if (e?.code !== 'EEXIST') return { role: 'owner', start: now, untracked: true }; // unwritable state dir: wait alone
    }
    const cur = readOwner(key, now);
    if (!cur) continue; // released between the create and the read
    if (!cur.stale) return { role: 'attach', start: cur.info?.start ?? 0 };
    // Stale: remove it only if it is still the file judged stale.
    try { if (readFileSync(ownerPath(key), 'utf8') === cur.text) unlinkSync(ownerPath(key)); } catch { /* someone else took it */ }
  }
  const cur = readOwner(key, now);
  return cur && !cur.stale ? { role: 'attach', start: cur.info?.start ?? 0 } : { role: 'owner', start: now, untracked: true };
}

// The live owner's start stamp, or null when there is none (finished, killed, past its deadline).
export function liveOwnerStart(key, now = Date.now()) {
  const cur = readOwner(key, now);
  return cur && !cur.stale ? (cur.info?.start ?? 0) : null;
}

// The owner's result, but only the one that belongs to `start` (an older run's leftover is ignored).
export function readResult(key, start) {
  try {
    const r = JSON.parse(readFileSync(resultPath(key), 'utf8'));
    return r && r.owner_start === start && Number.isInteger(r.code) ? r : null;
  } catch { return null; }
}

// Owner, at its end: result first (atomic rename), then drop the owner file. An interrupted owner publishes nothing, so an attached waiter takes over.
export function release(key, state, result) {
  try {
    if (result) {
      const tmp = `${resultPath(key)}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...result, owner_start: state.start }));
      renameSync(tmp, resultPath(key));
    }
  } catch { /* fail open: an attached waiter then sees a dead owner and takes over */ }
  try {
    const info = JSON.parse(readFileSync(ownerPath(key), 'utf8'));
    if (info.pid === process.pid && info.start === state.start) unlinkSync(ownerPath(key));
  } catch { /* already gone */ }
}
