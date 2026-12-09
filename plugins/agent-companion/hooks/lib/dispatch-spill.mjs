// Spill files of the hook dispatcher: the part of a merged context that passed Claude Code's 10,000-character cap per string.
//
// lib/dispatch-merge.mjs keeps whole handler contexts up to the cap and ends the text with a pointer line holding a token
// (meta.spills[i].token). This file writes each overflow text to a file under the plugin's state directory and puts the file's path
// where the token is, so the model can read what did not fit. Failing open, like every hook: a file that cannot be written leaves
// the pointer saying so, and nothing here throws.
//
//   applySpills(run, { dir?, nowMs?, pid?, event?, sessionId? }) -> run, with run.stdout and run.meta.chars updated
//
// `dir` is the folder for the files (default: <state dir>/dispatch-spill, imported from lib/context.mjs only when something
// spilled, which is rare). Files older than SPILL_KEEP_MS are removed on each write.
import { mkdirSync, writeFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { SPILL_PATH_ROOM, spillSentence, spillLost } from './dispatch-merge.mjs';

export const SPILL_KEEP_MS = 7 * 24 * 3600 * 1000;
export const SPILL_DIR_NAME = 'dispatch-spill';

const safe = (s) => String(s || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);

async function defaultDir() {
  const { stateDir } = await import('./context.mjs');
  return join(stateDir(), SPILL_DIR_NAME);
}

function prune(dir, nowMs) {
  try {
    for (const f of readdirSync(dir)) {
      if (!f.startsWith('spill-')) continue;
      try {
        const p = join(dir, f);
        if (nowMs - statSync(p).mtimeMs > SPILL_KEEP_MS) unlinkSync(p);
      } catch { /* a racing process removed it, or it is locked: leave it */ }
    }
  } catch { /* no folder yet */ }
}

export async function applySpills(run, opts = {}) {
  const spills = run && run.meta && Array.isArray(run.meta.spills) ? run.meta.spills : [];
  if (spills.length === 0 || typeof run.stdout !== 'string') return run;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const pid = opts.pid ?? process.pid;
  let dir = opts.dir;
  try { if (!dir) dir = await defaultDir(); } catch { dir = undefined; }
  let pruned = false;
  let stdout = run.stdout;
  let failed = 0;
  spills.forEach((s, i) => {
    let shown;
    try {
      if (!dir) throw new Error('no folder');
      mkdirSync(dir, { recursive: true });
      if (!pruned) { prune(dir, nowMs); pruned = true; }
      const name = `spill-${safe(opts.event) || 'event'}-${safe(s.field)}-${nowMs}-${pid}-${i}.txt`;
      const path = join(dir, name);
      if (path.length > SPILL_PATH_ROOM) throw new Error('path too long');
      writeFileSync(path, s.text, { flag: 'wx' });
      shown = path;
    } catch { /* fail open: the pointer sentence says the overflow is lost */ }
    if (shown === undefined) {
      failed += s.chars;
      stdout = stdout.split(spillSentence(s.chars, s.token)).join(spillLost(s.chars));
    } else {
      // The merged output is JSON: the path goes in as it would inside a JSON string.
      stdout = stdout.split(s.token).join(JSON.stringify(shown).slice(1, -1));
    }
  });
  run.stdout = stdout;
  if (run.meta) {
    run.meta.chars = stdout.length;
    run.meta.spillFailed = failed; // characters that did not fit and could not be saved; meta.spilled minus this was saved
  }
  return run;
}
