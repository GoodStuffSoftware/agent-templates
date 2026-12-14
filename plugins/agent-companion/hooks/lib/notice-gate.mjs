// The dispatcher's hold gate for automatic notices (UserPromptSubmit), built on judgeNotice() in notice-hold.mjs.
//
// When a worker pauses on its own background work the app sends its lead a <task-notification> that starts a model turn for nothing.
// holdNotice() runs inside the dispatcher BEFORE any handler starts. When the judge says hold, the full text is written to disk and the
// prompt is blocked (no model call, and no other handler runs or changes state: a held prompt never becomes a turn). takeHeld() runs
// AFTER the handlers of the next prompt that does run and hands the held texts over as one more additionalContext piece.
//
// Storage: <state root>/state/held-notices/<session id>/. One file per held prompt (all its notices), written whole to a temp name and
// renamed, so a reader never sees half a file and two notices at the same moment get two unique names (arrival time, pid, random).
//   <key>.json                   pending (never handed over)          <key>.aN.json              pending again, N hand-overs so far
//   <key>.b-<batch>.aN.json      handed over in batch <batch>, delivery not yet confirmed     spill-<batch>.txt   text that did not fit
//
// Delivery (handed over once, never lost): a hand-over first renames the files it includes to the in-flight name, then prints. The text's
// first line carries the batch id. At the next prompt that runs, takeHeld() looks for "batch <id>" in the lead's transcript, from the size it had at the hand-over (stored in the claimed name, up to 8 MB forward; the last 1 MB when none is stored, the file is another or smaller)
// (Claude Code records hook context there as an attachment row of type hook_additional_context). Found: the files are deleted, never
// handed over again. Not found (another plugin's hook blocked that prompt, or the process died after printing): the files go back to
// pending and are handed over again in the next batch. A notice that stays unconfirmed MAX_ATTEMPTS times is dropped and logged, so a
// transcript this scheme cannot read does not repeat the same text forever.
//
// Log: telemetry/notice-hold.jsonl, one row per hold, per paused notice let through, per hand-over, per confirm/drop.
// Everything here fails open: any error means "no hold" or "no hand-over", never a throw. Nothing is written to stderr.
import { readdirSync, readFileSync, writeFileSync, renameSync, mkdirSync, appendFileSync, rmSync, statSync, rmdirSync, openSync, readSync, fstatSync, closeSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { stateRoot } from './dispatch-state.mjs';
import { heldRoot, heldDir, PENDING_RE, FLIGHT_RE } from './dispatch-held.mjs';

export const HOLD_REASON = 'Held: worker still running.';
export const HANDOVER_MAX = 8000;
/** The dispatcher's own guard for one merged context: the hand-over only uses what the other handlers left of it (dispatch-merge.mjs SIZE_GUARD). */
export const CONTEXT_GUARD = 9500;
export const MIN_ROOM = 700;
export const MAX_ATTEMPTS = 4;
/** Files claimed by one hand-over; the rest stay pending, in order, for the next prompt. */
export const MAX_CLAIM = 40;
export const HELD_TTL_MS = 14 * 86400000;
const TMP_TTL_MS = 3600000;
const CONFIRM_TAIL_BYTES = 1024 * 1024;
// Reading forward from the stored size: the prompt's own row comes first there and can be several MB (pasted images), so the
// hook-context row after it must still be reached. The fallback to the last 1 MB keeps CONFIRM_TAIL_BYTES.
const CONFIRM_FORWARD_BYTES = 8 * 1024 * 1024;
const PAUSED_SUMMARY = 'is waiting on its own background work';
const LOG_SCHEMA = 2;

export { heldRoot, heldDir };
/** An in-flight file younger than this is another process's hand-over in progress, not an unconfirmed one: it is left alone. */
export const FLIGHT_GRACE_MS = 15000;

export function logRow(root, row) {
  try {
    const dir = join(root, 'telemetry');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'notice-hold.jsonl'), `${JSON.stringify({ v: LOG_SCHEMA, at: new Date().toISOString(), ...row })}\n`);
  } catch { /* a row that cannot be written changes nothing */ }
}

// Written completely under a temp name, then renamed: the final name never holds a partial file.
function writeWhole(dir, name, text) {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `${name}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, join(dir, name));
}

// The option, read without context.mjs (loading it writes README.txt into the state folder; docs/adr/0013-hook-dispatcher.md). Order: the
// environment variable, the settings home file under the state root, then pluginConfigs in settings.local.json and settings.json.
const OPTION_KEY = 'notice_hold';
function readJsonObject(file) {
  try { const o = JSON.parse(readFileSync(file, 'utf8')); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
}
const scalar = (v) => (typeof v === 'string' ? v : typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) ? String(v) : undefined);
const truthy = (v) => !/^(false|0|no|off)$/i.test(String(v));
export function noticeHoldOption(env = process.env, root = stateRoot(env)) {
  try {
    for (const name of ['CLAUDE_PLUGIN_OPTION_NOTICE_HOLD', 'CLAUDE_PLUGIN_OPTION_notice_hold']) {
      if (env[name] !== undefined && env[name] !== '') return truthy(env[name]);
    }
    const hv = scalar(readJsonObject(join(root, 'config', 'settings.json'))?.[OPTION_KEY]);
    if (hv !== undefined && hv !== '') return truthy(hv);
    const dir = env.CLAUDE_CONFIG_DIR || join(env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude');
    for (const file of ['settings.local.json', 'settings.json']) {
      const configs = readJsonObject(join(dir, file))?.pluginConfigs;
      if (!configs || typeof configs !== 'object') continue;
      for (const k of Object.keys(configs).sort()) {
        if (k !== 'agent-companion' && !k.startsWith('agent-companion@')) continue;
        const o = configs[k]?.options;
        if (!o || typeof o !== 'object' || !Object.prototype.hasOwnProperty.call(o, OPTION_KEY)) continue;
        const v = scalar(o[OPTION_KEY]);
        if (v !== undefined && v !== '') return truthy(v);
      }
    }
  } catch { /* unreadable: the default */ }
  return true;
}

/**
 * Decide one UserPromptSubmit payload. -> { stdout } when the prompt is held (the full text is on disk), else null.
 * A prompt that does not look like a paused notice costs one string search and returns.
 */
export async function holdNotice(payload, { root, env = process.env } = {}) {
  try {
    const prompt = payload && payload.prompt;
    if (typeof prompt !== 'string' || !prompt.includes(PAUSED_SUMMARY) || !prompt.includes('<task-notification>')) return null;
    const { judgeNotice } = await import('./notice-hold.mjs');
    const sid = payload.session_id;
    const j = judgeNotice({ prompt, transcriptPath: payload.transcript_path });
    if (j.why === 'not-paused') return null;
    const ids = j.agents.map((a) => a.id);
    const base = { session_id: String(sid ?? ''), kind: j.hold ? 'hold' : 'let-through', why: j.why, agent_id: ids[0] ?? null, ...(ids.length > 1 ? { agent_ids: ids } : {}), contextTokens: j.contextTokens, chars: prompt.length };
    const through = (why) => { logRow(root, { ...base, kind: 'let-through', why }); return null; };
    if (!j.hold) return through(j.why);
    if (typeof sid !== 'string' || !sid) return through('no-session');
    if (!noticeHoldOption(env, root)) return through('option-off');
    const now = Date.now();
    const at = new Date(now).toISOString();
    const key = `${String(now).padStart(13, '0')}-${process.pid}-${randomBytes(3).toString('hex')}`;
    try {
      writeWhole(heldDir(root, sid), `${key}.json`, JSON.stringify({ at, session_id: sid, notices: j.notices.map((n) => ({ ...n, at })) }));
    } catch { return through('write-failed'); }
    logRow(root, base);
    return { stdout: JSON.stringify({ decision: 'block', reason: HOLD_REASON, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true } }) };
  } catch { return null; }
}


function readFile(path) { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } }

const pathHash = (p) => createHash('sha1').update(String(p)).digest('hex').slice(0, 6);

/** The transcript's size now and a short hash of its path: stored in the claimed file's name so the confirmation reads forward from there. */
function transcriptMark(transcriptPath) {
  try {
    if (typeof transcriptPath !== 'string' || !transcriptPath) return '';
    return `-${statSync(transcriptPath).size}-${pathHash(transcriptPath)}`;
  } catch { return ''; }
}

/**
 * The text to search for one claimed file: from the stored offset forward (up to 8 MB: the hook-context row is written right after the
 * prompt), or the last 1 MB when no offset is stored, the transcript is another file, smaller than the offset, or missing.
 */
function confirmText(transcriptPath, m, cache) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return '';
  let from = null;
  if (m[3] !== undefined && m[4] === pathHash(transcriptPath)) from = Number(m[3]);
  const key = from === null ? 'tail' : String(from);
  if (!cache.has(key)) cache.set(key, rangeOf(transcriptPath, from));
  return cache.get(key);
}

function rangeOf(path, from) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const forward = from !== null && from <= size;
    const start = forward ? from : Math.max(0, size - CONFIRM_TAIL_BYTES);
    const buf = Buffer.alloc(Math.min(size - start, forward ? CONFIRM_FORWARD_BYTES : CONFIRM_TAIL_BYTES));
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    return buf.toString('utf8', 0, got);
  } catch { return ''; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
}

function renderUnit(file, data) {
  const parts = [];
  for (const n of data.notices) {
    parts.push(`[${n.name || 'worker'}, agent ${n.id}, held ${n.at}]\n${n.result}`);
  }
  return parts.join('\n\n');
}

/**
 * Confirm or revive what an earlier hand-over left in flight, then hand over what is pending.
 * -> the text to add as additionalContext ('' for nothing). `othersChars` is what the other handlers print, so the merged context stays
 * under the cap (this piece never pushes their text out: it is last, and it only gets the room they left, 8,000 characters at most).
 */
export async function takeHeld(payload, { root, othersChars = 0 } = {}) {
  try {
    const sid = payload && payload.session_id;
    if (typeof sid !== 'string' || !sid) return '';
    const dir = heldDir(root, sid);
    let names;
    try { names = readdirSync(dir); } catch { return ''; }
    if (names.length === 0) return '';

    const flights = names.map((n) => ({ n, m: FLIGHT_RE.exec(n) })).filter((x) => x.m);
    if (flights.length > 0) {
      const cache = new Map();
      let confirmed = 0;
      const now = Date.now();
      for (const { n, m } of flights) {
        const path = join(dir, n);
        if (confirmText(payload.transcript_path, m, cache).includes(`batch ${m[2]}`)) { try { rmSync(path, { force: true }); confirmed++; } catch { /* TTL sweep */ } continue; }
        // Not in the transcript yet. A file claimed a moment ago belongs to a hand-over that is still being printed (another prompt of
        // this session or another hook process at the same time): leave it, so one file is never handed over twice.
        try { if (now - statSync(path).mtimeMs < FLIGHT_GRACE_MS) continue; } catch { continue; }
        if (Number(m[5]) >= MAX_ATTEMPTS) {
          // Stop repeating it, but keep the text: it stays on disk under a name no hand-over reads until the 14-day sweep, and the row names it.
          const kept = `${m[1]}.dropped-${m[2]}.json`;
          let ids = [];
          try { ids = readFile(path).notices.map((x) => x.id); } catch { /* the row still names the file */ }
          let moved = true;
          try { renameSync(path, join(dir, kept)); } catch { moved = false; }
          logRow(root, { session_id: sid, kind: 'dropped', why: 'unconfirmed', batch: m[2], count: 1, file: moved ? kept : n, attempts: Number(m[5]), ...(ids.length ? { agent_ids: ids } : {}) });
          continue;
        }
        try { renameSync(path, join(dir, `${m[1]}.a${m[5]}.json`)); } catch { /* stays in flight: tried again next prompt */ }
      }
      if (confirmed > 0) logRow(root, { session_id: sid, kind: 'confirmed', count: confirmed });
      names = readdirSync(dir);
    }

    const pending = names.map((n) => ({ n, m: PENDING_RE.exec(n) })).filter((x) => x.m).sort((a, b) => (a.m[1] < b.m[1] ? -1 : a.m[1] > b.m[1] ? 1 : 0));
    if (pending.length === 0) return '';
    const room = Math.min(HANDOVER_MAX, CONTEXT_GUARD - Math.max(0, othersChars) - 2);
    if (room < MIN_ROOM) return '';

    const batch = randomBytes(4).toString('hex').slice(0, 6).replace(/[^a-z0-9]/g, 'x');
    const headLine = (count, again, spillPath) => `Notices held earlier, no action was needed at the time (batch ${batch}, ${count} held prompt${count === 1 ? '' : 's'}${again ? ', some handed over again because their delivery was not confirmed' : ''})${spillPath ? `. The part that did not fit is in ${spillPath}` : ''}:`;
    const spillPath = join(dir, `spill-${batch}.txt`);
    // Longest form of the header, so the room it takes is never underestimated. No room even for that: nothing is claimed, the texts
    // stay pending for the next prompt.
    if (headLine(pending.length, true, spillPath).length + 2 > room) return '';

    // Claim first: the rename to the in-flight name is atomic, so of two processes that read the same pending file only one wins it,
    // and only the winner hands it over. The claimed file's time is set to now, which is what FLIGHT_GRACE_MS measures.
    const claimTime = new Date();
    const units = [];
    const mark = transcriptMark(payload.transcript_path);
    for (const p of pending.slice(0, MAX_CLAIM)) {
      const attempts = Number(p.m[2] || 0);
      const flight = `${p.m[1]}.b-${batch}${mark}.a${attempts + 1}.json`;
      try { renameSync(join(dir, p.n), join(dir, flight)); } catch { continue; } // taken by another process, or gone
      try { utimesSync(join(dir, flight), claimTime, claimTime); } catch { /* the grace check then reads the older time: harmless */ }
      const data = readFile(join(dir, flight));
      if (!data || !Array.isArray(data.notices)) { try { renameSync(join(dir, flight), join(dir, `${p.n}.bad`)); } catch { /* TTL sweep */ } continue; }
      units.push({ p, flight, data, text: renderUnit(p.n, data), attempts });
    }
    const release = (list) => { for (const u of list) { try { renameSync(join(dir, u.flight), join(dir, u.p.n)); } catch { /* stays in flight: found unconfirmed later */ } } };
    if (units.length === 0) return '';

    const again = units.some((u) => u.attempts > 0);
    let used = headLine(units.length, again, spillPath).length + 2;
    const fit = [];
    let overflow = [];
    for (let i = 0; i < units.length; i++) {
      const add = units[i].text.length + 2;
      if (used + add > room) { overflow = units.slice(i); break; }
      used += add;
      fit.push(units[i]);
    }
    let headText = '';
    if (overflow.length > 0) {
      // Whatever does not fit whole goes to a file that is written before anything is handed over; the model sees the first part of
      // the first notice that did not fit, so the text is never only a path.
      try {
        writeWhole(dir, `spill-${batch}.txt`, overflow.map((u) => u.text).join('\n\n'));
        const cut = '\n[cut: the rest of this notice and later ones are in the file above]';
        const left = room - used - cut.length; // used already counts the separator after every piece before this one
        if (left >= 400) {
          let end = left;
          const last = overflow[0].text.charCodeAt(end - 1);
          if (last >= 0xd800 && last <= 0xdbff) end--; // never cut inside a surrogate pair
          headText = overflow[0].text.slice(0, end) + cut;
        }
      } catch {
        release(overflow); // no file: those stay pending for the next prompt
        overflow = [];
      }
    }
    const handed = [...fit, ...overflow];
    if (handed.length === 0) return '';
    const body = [...fit.map((u) => u.text), ...(headText ? [headText] : [])];
    const text = [headLine(handed.length, again, overflow.length > 0 ? spillPath : ''), ...body].join('\n\n');
    logRow(root, {
      session_id: sid, kind: 'handover', why: 'next-prompt', batch, count: handed.reduce((s, u) => s + u.data.notices.length, 0),
      repeated: handed.filter((u) => u.attempts > 0).length, spilled: overflow.length, chars: text.length,
    });
    return text;
  } catch { return ''; }
}

/** The existing hourly sweep (subagent-context-prune-run.mjs) calls this: files past the TTL go, a held file only after 14 days. */
export function pruneHeldNotices({ root = stateRoot(), now = Date.now() } = {}) {
  const top = heldRoot(root);
  let sessions = [];
  try { sessions = readdirSync(top); } catch { return; }
  for (const s of sessions) {
    const dir = join(top, s);
    let files = [];
    try { files = readdirSync(dir); } catch { continue; }
    let left = files.length;
    for (const f of files) {
      try {
        const age = now - statSync(join(dir, f)).mtimeMs;
        if (age > (f.endsWith('.tmp') ? TMP_TTL_MS : HELD_TTL_MS)) { rmSync(join(dir, f), { force: true }); left--; }
      } catch { /* best effort */ }
    }
    if (left <= 0) { try { rmdirSync(dir); } catch { /* not empty or busy */ } }
  }
}
