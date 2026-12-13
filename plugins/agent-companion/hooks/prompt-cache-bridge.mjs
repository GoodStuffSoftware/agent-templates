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

// Claude Code accepts exactly ONE entry in hooks.json "modules", so this file is that entry. A module is scanned
// statically and cannot rely on imports. (Until 0.36.17 this code shared hooks/compact-floor.mjs with the main
// compact floor; the floor was removed in 0.36.18 and the bridge moved here unchanged.)
export const register = (on) => {
  const bridge = { writing: Promise.resolve(), lastCauses: '' };
  on('session.measure', async ($, e, next) => { try { record($, bridge, e); } catch {} return next(e); });
  on('turn.complete', async ($, e, next) => { try { record($, bridge, e); } catch {} return next(e); });
};

