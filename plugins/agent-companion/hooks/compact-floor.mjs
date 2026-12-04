// Main-session compaction floor: a hooks MODULE (function hook), not a command
// hook. Loaded through the "modules" key of hooks/hooks.json, it runs inside
// Claude Code's own module sandbox (no Node, no process.env), so everything it
// touches comes through `$`.
//
// What it does. Claude Code has ONE auto-compact window for the main session
// and every subagent (CLAUDE_CODE_AUTO_COMPACT_WINDOW / autoCompactWindow).
// This hook lets the MAIN session compact later than that window: it vetoes
// `session.compact` for trigger "auto" AND "precompute" on the main session
// until the context reaches `main_compact_floor_tokens` (clamped, see below).
// Subagents (e.agentId set), manual compaction and the plugin trigger always
// pass straight through to core.
//
// Why precompute too (measured in the 2.1.286 binary): core arms a precomputed
// summary early (a fraction of the window, ~184K at a 250K window), keeps it,
// and at the threshold APPLIES it as summary-of-the-first-184K plus every raw
// message since. Held back to a 367K floor that is a compaction that frees
// about half of what a fresh summary would, and a summary call paid for in
// vain. A vetoed precompute computes and keeps nothing and counts no failure
// (core records a veto, not a counted failure), so main just compacts
// synchronously, with a fresh summary, at the floor.
//
// Wedge guard. The engine blocks the prompt hard at about window - 23K
// ("Prompt is too long"), and a vetoed auto-compaction never lifts that. So the
// floor actually enforced is min(floor, window - WINDOW_MARGIN), where window is
// $.session.usage().context.window (the model's window). On a 200K model the
// enforced floor is 50K, which any auto-compaction already exceeds, so the hook
// never vetoes there. An unknown window passes (fail open, logged once).
//
// OFF by default: option unset or 0 means every call is `next(e)`. Fails open
// on a bad option value and on any exception: a broken veto must never block
// compaction, because a main session that cannot compact stalls at the limit.
//
// The pure decision lives in decideCompact() so a unit test can pin it without
// the engine. register() is the thin wrapper that reads the option, asks the
// engine for the token count, and writes one bounded log line per decision
// worth recording (see below).

export const MIN_FLOOR = 100000;
// A typo guard only: the real ceiling is the window clamp below (850K on a 1M
// model), so a floor between 850K and MAX_FLOOR is accepted and clamped.
export const MAX_FLOOR = 1000000;
// Headroom kept under the model window. The hard block sits at window - 23K, one
// turn can add 50-100K, and the compaction call itself needs room to run.
export const WINDOW_MARGIN = 150000;
export const LOG_MAX_LINES = 200;
export const LOG_FILE = 'compact-floor.log';

// The engine suppresses the "compaction skipped" toast only for a reason that
// starts with exactly this prefix (measured on 2.1.286); keep it first.
export const SKIP_REASON_PREFIX = 'Compaction blocked by PreCompact hook';
export const SKIP_REASON = `${SKIP_REASON_PREFIX}: main session below compact floor (agent-companion main_compact_floor_tokens)`;

// Normalise the option to { off } | { floor } | { bad }. Unset, 0, '' and
// false are OFF; a number or numeric string inside [MIN_FLOOR, MAX_FLOOR] is
// the floor; anything else (negative, tiny, huge, NaN, non-numeric, a list) is
// BAD and fails open with a one-time log line.
export function parseFloor(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === false) return { off: true };
  if (typeof raw === 'boolean' || Array.isArray(raw)) return { bad: String(raw) };
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n)) return { bad: String(raw) };
  if (n === 0) return { off: true };
  if (n < MIN_FLOOR || n > MAX_FLOOR) return { bad: String(raw) };
  return { floor: Math.floor(n) };
}

// The whole decision. `parsed` is parseFloor()'s result; returns
// { action: 'skip' | 'pass', why, floor?, clamped? } where `floor` is the floor
// actually enforced, min(floor, window - WINDOW_MARGIN). Only a MAIN-session
// AUTO or PRECOMPUTE compaction below that floor, with a known window and token
// count, is skipped. A clamped floor at or below the compact threshold never
// vetoes: auto-compaction fires at or above the threshold, so tokens >= floor.
export function decideCompact({ parsed, trigger, agentId, tokens, window }) {
  if (!parsed || parsed.off) return { action: 'pass', why: 'off' };
  if (parsed.bad !== undefined) return { action: 'pass', why: 'bad-option' };
  if (trigger !== 'auto' && trigger !== 'precompute') return { action: 'pass', why: 'trigger' };
  if (agentId) return { action: 'pass', why: 'subagent' };
  if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0) return { action: 'pass', why: 'no-window' };
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return { action: 'pass', why: 'no-tokens' };
  const cap = window - WINDOW_MARGIN;
  const clamped = parsed.floor > cap;
  const floor = clamped ? cap : parsed.floor;
  if (tokens >= floor) return { action: 'pass', why: 'at-floor', floor, clamped };
  return { action: 'skip', why: 'below-floor', floor, clamped };
}

// Keep the last LOG_MAX_LINES lines of `prev` plus `line`.
export function appendBounded(prev, line, max = LOG_MAX_LINES) {
  const lines = (prev || '').split('\n').filter(Boolean);
  lines.push(line);
  return lines.slice(-max).join('\n') + '\n';
}

// Both helpers are top-level function declarations because the engine scans
// the module's source and only follows `$` into functions declared at the top.
// Per-session state lives in the `state` object register() makes (module
// variables live for the session and restart on a reload).
function logLine($, state, text) {
  state.writing = state.writing
    .then(async () => {
      // The plugin's state-dir env var (the one the command hooks honour),
      // else the plugin data dir when the engine exposes it to modules (2.1.286
      // does not), else the plugin's state root under the Claude config dir.
      // Env names must be string literals ($.env.get is statically scanned).
      let dir = (await $.env.get('AGENT_COMPANION_STATE_DIR')) || (await $.env.get('CLAUDE_PLUGIN_DATA'));
      if (!dir) {
        const cfg = await $.env.get('CLAUDE_CONFIG_DIR');
        const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'));
        dir = cfg ? `${cfg}/agent-companion` : home ? `${home}/.claude/agent-companion` : undefined;
      }
      if (!dir) return;
      const path = `${dir.replace(/[\\/]+$/, '')}/${LOG_FILE}`;
      const prev = (await $.fs.exists(path)) ? await $.fs.read(path) : '';
      const ts = new Date(await $.clock.now()).toISOString();
      await $.fs.write(path, appendBounded(prev, `${ts} ${text}`));
    })
    .catch(() => {});
  return state.writing;
}

// The settings home (<state root>/config/settings.json, the first source for every plugin option: see the plugin
// README, "Settings"). A module has no process.env and cannot call opt(), so the one option it honours is read here
// through the engine's own file access. The state root is resolved the way hooks/lib/context.mjs stateRootPath()
// does: AGENT_COMPANION_STATE_DIR, else CLAUDE_CONFIG_DIR/agent-companion, else <home>/.claude/agent-companion (not
// the plugin data directory the log may use). Returns { found: true, value } only for a finite number in the file.
// A missing file, a file that is not a JSON object, an absent key, a value of another type and any exception all
// return { found: false }, so the plugin option (options.main_compact_floor_tokens) is used: fail open.
// Env names must be string literals ($.env.get is statically scanned).
async function homeFloor($) {
  try {
    let root = await $.env.get('AGENT_COMPANION_STATE_DIR');
    if (!root) {
      let base = (await $.env.get('CLAUDE_CONFIG_DIR')) || '';
      if (!base) {
        const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'));
        base = home ? `${home.replace(/[\\/]+$/, '')}/.claude` : '';
      }
      root = base ? `${base.replace(/[\\/]+$/, '')}/agent-companion` : '';
    }
    if (!root) return { found: false };
    const path = `${root.replace(/[\\/]+$/, '')}/config/settings.json`;
    if (!(await $.fs.exists(path))) return { found: false };
    const obj = JSON.parse(String(await $.fs.read(path)).replace(/^﻿/, ''));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { found: false };
    if (!Object.prototype.hasOwnProperty.call(obj, 'main_compact_floor_tokens')) return { found: false };
    const v = obj.main_compact_floor_tokens;
    return typeof v === 'number' && Number.isFinite(v) ? { found: true, value: v } : { found: false };
  } catch {
    return { found: false };
  }
}

// true = veto this compaction. Decided inside try/catch; the caller invokes
// next() outside it, so a throw from core's own compaction cannot make this
// hook run next() a second time. Logging stays bounded: ONE line at the first
// veto of the session, ONE per main-session pass, ONE per fail-open kind.
async function verdict($, e, state, options) {
  try {
    // The settings home wins over the plugin option, as it does for opt(); no home entry means the plugin option.
    const home = await homeFloor($);
    const parsed = parseFloor(home.found ? home.value : options?.main_compact_floor_tokens);
    // Cheap exits first: the option off, a subagent or a non-auto trigger
    // never reads usage and never touches the log.
    if (parsed.off) return false;
    if (parsed.bad !== undefined) {
      if (!state.failOpenLogged.has('bad-option')) {
        state.failOpenLogged.add('bad-option');
        await logLine($, state, `fail-open: main_compact_floor_tokens=${JSON.stringify(parsed.bad)} outside ${MIN_FLOOR}-${MAX_FLOOR}; compaction not vetoed`);
      }
      return false;
    }
    if ((e.trigger !== 'auto' && e.trigger !== 'precompute') || e.agentId) return false;
    const usage = await $.session.usage();
    const tokens = usage?.context?.tokens;
    const window = usage?.context?.window;
    const d = decideCompact({ parsed, trigger: e.trigger, agentId: e.agentId, tokens, window });
    if (d.clamped && !state.failOpenLogged.has('clamp')) {
      state.failOpenLogged.add('clamp');
      await logLine($, state, `clamp: floor ${parsed.floor} is within ${WINDOW_MARGIN} of the model window ${window}; enforcing ${d.floor} instead (a veto past the window would wedge the session)`);
    }
    if (d.action === 'skip') {
      // A skipped precompute computes and keeps nothing and costs core no
      // failure; it stays out of the log and the counters (it repeats per turn).
      if (e.trigger === 'precompute') return true;
      if (!state.vetoLogged) {
        state.vetoLogged = true;
        await logLine($, state, `veto: main auto-compaction held at tokens=${tokens} window=${window} floor=${d.floor} (first of this session; later vetoes are counted on the next pass line)`);
      } else {
        state.vetoesSinceLog += 1;
      }
      return true;
    }
    if (d.why === 'at-floor' && e.trigger === 'auto') {
      await logLine($, state, `pass: main auto-compaction allowed at tokens=${tokens} window=${window} floor=${d.floor} vetoes_since_last_line=${state.vetoesSinceLog}`);
      state.vetoesSinceLog = 0;
    } else if (d.why === 'no-tokens' && !state.failOpenLogged.has('no-tokens')) {
      state.failOpenLogged.add('no-tokens');
      await logLine($, state, 'fail-open: session usage had no context token count; compaction not vetoed');
    } else if (d.why === 'no-window' && !state.failOpenLogged.has('no-window')) {
      state.failOpenLogged.add('no-window');
      await logLine($, state, 'fail-open: session usage had no context window size; compaction not vetoed');
    }
    return false;
  } catch {
    // Fail open: any error here lets core compact as it would have.
    try {
      if (!state.failOpenLogged.has('error')) {
        state.failOpenLogged.add('error');
        await logLine($, state, 'fail-open: exception in the compact-floor hook; compaction not vetoed');
      }
    } catch {}
    return false;
  }
}


// ---- Prompt-cache bridge (formerly hooks/prompt-cache-probe.mjs) ----
// Prompt-cache bridge (item 28): a hooks MODULE (function hook) that copies the engine's own prompt-cache
// state for the main session to a small file the command hooks can read. Keep-warm (hooks/lib/keep-warm.mjs
// via hooks/lib/prompt-cache.mjs) uses it to skip arming on a 5-minute cache and to time its wakeup from the
// real expiry. Observe only: it never vetoes and calls next(e) exactly once. Needs Claude Code 2.1.333+ with
// function hooks on; anywhere else it writes nothing and keep-warm keeps its fixed 55-minute timer.
//
// The engine scans this file statically: every on() call needs a string-literal event name (a loop over an
// array of names makes the module fail to load), helpers are top-level function declarations and env names
// are literals. A module cannot write at load time, so the first write is on the first event.
// Files, flat in the plugin state root (a module cannot make directories; the root already exists):
//   prompt-cache-<session>.json   whole-file state { v, sid, at, ttl, expiresAt, isWarm, lastMissCauses, recacheTokens }
//   prompt-cache-misses.jsonl     one line per newly seen miss cause set, bounded

export const MISSES_FILE = 'prompt-cache-misses.jsonl';
export const MISSES_MAX_LINES = 500;

export function appendBoundedMisses(prev, line, max = MISSES_MAX_LINES) {
  const lines = (prev || '').split('\n').filter(Boolean);
  lines.push(line);
  return lines.slice(-max).join('\n') + '\n';
}

export const safeSid = (s) => String(s || '').replace(/[^A-Za-z0-9._-]/g, '_');

// The bridge record, or null when the engine gave no prompt-cache state (older host, no request yet).
export function bridgeRecord(pc, sid, at) {
  if (!pc || typeof pc !== 'object' || !sid || !Number.isFinite(at)) return null;
  const causes = Array.isArray(pc.lastMissCauses) && pc.lastMissCauses.length ? pc.lastMissCauses.map(String) : null;
  return {
    v: 1,
    sid: String(sid),
    at,
    ttl: typeof pc.ttl === 'string' ? pc.ttl : null,
    expiresAt: typeof pc.expiresAt === 'number' && Number.isFinite(pc.expiresAt) ? pc.expiresAt : null,
    isWarm: pc.isWarm === true,
    lastMissCauses: causes,
    recacheTokens: typeof pc.recacheTokens === 'number' && Number.isFinite(pc.recacheTokens) ? pc.recacheTokens : null,
    host: 'mod',
  };
}

// A miss worth a line: causes present and different from the last set written this session.
export function isNewMiss(prevCauses, pc) {
  const c = pc && Array.isArray(pc.lastMissCauses) && pc.lastMissCauses.length ? pc.lastMissCauses.map(String).join(',') : '';
  return c !== '' && c !== (prevCauses || '');
}

async function stateRoot($) {
  let root = await $.env.get('AGENT_COMPANION_STATE_DIR');
  if (!root) {
    let base = (await $.env.get('CLAUDE_CONFIG_DIR')) || '';
    if (!base) {
      const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'));
      base = home ? `${home.replace(/[\\/]+$/, '')}/.claude` : '';
    }
    root = base ? `${base.replace(/[\\/]+$/, '')}/agent-companion` : '';
  }
  return root ? root.replace(/[\\/]+$/, '') : '';
}

async function sessionId($) {
  try {
    const id = await $.session.id();
    if (typeof id === 'string' && id) return id;
  } catch {}
  try {
    const i = await $.session.info();
    const tp = i && typeof i === 'object' ? i.transcriptPath : null;
    const base = typeof tp === 'string' ? tp.split(/[\\/]/).pop().replace(/\.jsonl$/, '') : '';
    return base || null;
  } catch { return null; }
}

function record($, state, e) {
  state.writing = state.writing.then(async () => {
    if (e && e.agentId) return; // the engine exposes the main conversation's cache only
    let pc = e && typeof e === 'object' ? e.promptCache : undefined;
    if (!pc) { const u = await $.session.usage(); pc = u && u.promptCache; }
    if (!pc) return;
    const sid = await sessionId($);
    const rec = bridgeRecord(pc, sid, await $.clock.now());
    if (!rec) return;
    const root = await stateRoot($);
    if (!root) return;
    await $.fs.write(`${root}/prompt-cache-${safeSid(sid)}.json`, JSON.stringify(rec));
    if (isNewMiss(state.lastCauses, pc)) {
      state.lastCauses = rec.lastMissCauses.join(',');
      const path = `${root}/${MISSES_FILE}`;
      const prev = (await $.fs.exists(path)) ? await $.fs.read(path) : '';
      await $.fs.write(path, appendBoundedMisses(prev, JSON.stringify({ at: rec.at, sid, causes: rec.lastMissCauses, recacheTokens: rec.recacheTokens })));
    }
  }).catch(() => {});
}

// One module, two behaviours: Claude Code accepts exactly ONE entry in hooks.json "modules", so the compact floor
// above and the prompt-cache bridge below share this file and one register(). A module is scanned statically and
// cannot rely on imports, so the bridge is inlined here rather than imported from a second file.
export const register = (on, options) => {
  const state = { vetoLogged: false, vetoesSinceLog: 0, failOpenLogged: new Set(), writing: Promise.resolve() };
  on('session.compact', async ($, e, next) => ((await verdict($, e, state, options)) ? { skip: SKIP_REASON } : next(e)));
  const bridge = { writing: Promise.resolve(), lastCauses: '' };
  on('session.measure', async ($, e, next) => { try { record($, bridge, e); } catch {} return next(e); });
  on('turn.complete', async ($, e, next) => { try { record($, bridge, e); } catch {} return next(e); });
};
