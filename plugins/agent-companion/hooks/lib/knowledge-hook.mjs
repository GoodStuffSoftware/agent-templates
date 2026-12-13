// Knowledge actions in hooks (docs/KNOWLEDGE.md section B): the records fire when the action they govern happens.
// One module, called from hook processes that already run on each event (no extra process per tool call):
//   knowledgeSessionStart(p)  SessionStart    (advisory-b.mjs, lead)
//   knowledgePrompt(p)        UserPromptSubmit (advisory-b.mjs, lead): channel event-turn when nothing was typed, else prompt
//   knowledgeBeforeTool(p)    PreToolUse       (subagent-context.mjs, lead and subagents): may deny
//   knowledgeAfterTool(p)     PostToolUse      (advisory-b.mjs tick, lead and subagents)
//   knowledgeSpawn({...})     sg-finish.mjs withAdditions (sync): the text appended to a spawn brief
// Each returns { deny, context } (spawn: a string). Rules of the road:
//   - Hooks never break a turn: on any error, no injection, no deny, one row in knowledge-errors.jsonl.
//   - Nothing fires, nothing is said: an empty result writes nothing but the fire log.
//   - Mode (knowledge-hook-mode.mjs): off = nothing; shadow = decide and log (shadow:true), deliver nothing; active = deliver.
//   - Remind never denies. A guard denies every matching call. A remind record with deny_first denies at most DENY_CAP (3) times
//     per agent per session, after which its text is injected instead.
//   - A `once` group (the sorted ids of the matching once-records) is told once per agent per session and mode; `every` repeats.
//   - Every fire writes one row to telemetry/knowledge-fires.jsonl, shadow or live (the cost projection reads it).
// Frustration is matched by the capture hook (knowledge-capture.mjs) through knowledgeFrustration below, so it obeys the same
// mode: shadow logs the fire rows and delivers nothing, off does nothing.

import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { stateFile, readJson, writeJsonAtomic, appendLog, callerIsSubagent, telemetryDir, isFixtureSession, pluginVersion } from './context.mjs';
import { knowledgeMode, deliversRecord, deliversAny, isLesson } from './knowledge-hook-mode.mjs';
import { noteReleaseWorker } from './knowledge-builtins.mjs';

export const DENY_CAP = 3;
export const TOOL_MAX = 1500;
export const START_MAX = 800;
export const POINTER = 'Rules fire when you take the action they govern; list them with /ac knowledge.';
export const FIRES_LOG = 'knowledge-fires.jsonl';
export const ERRORS_LOG = 'knowledge-errors.jsonl';
export const DROPS_LOG = 'knowledge-budget-drops.jsonl';
export const HEARTBEAT_FILE = 'knowledge-hook-events.json';
export const HEARTBEAT_DAYS = 30;
const HEADER = 'agent-companion knowledge:';
const SPAWN_HEADER = '[agent-companion: knowledge]';
const EMPTY = Object.freeze({ deny: null, context: '', included: [], dropped: [] });

// The matcher and the store are loaded once, and not at all when the mode is off (so `off` costs nothing).
const on = knowledgeMode() !== 'off';
const M = on ? await import('./knowledge-match.mjs') : null;
const S = on ? await import('./knowledge-store.mjs') : null;
// isGuardBypass(text) lives with the settle code (knowledge-lesson.mjs); until that file exists the check is absent and nothing is skipped.
const LES = on ? await import('./knowledge-lesson.mjs').catch(() => null) : null;

// A confirmed agent lesson about getting past a guard, hook, check or permission is delivered only when the operator confirmed it
// at the terminal. Operator records are not affected. `check` is injectable for tests.
export function lessonDeliverable(rec, check = LES?.isGuardBypass) {
  try {
    if (!isLesson(rec) || rec.confirmed_by === 'operator-terminal' || typeof check !== 'function') return true;
    return !check(String(rec.text || ''));
  } catch { return true; }
}
// The real repository name (worktree -> main checkout) comes from the capture side's shared function when it exists.
const PN = on ? await import('./project-name.mjs').catch(() => null) : null;

const sid = (p) => String(p?.session_id ?? '');
const agentOf = (p) => (p?.agent_id ? String(p.agent_id) : '');
const clean = (s) => String(s || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
const stateName = (p) => `knowledge-${clean(sid(p)) || 'nosession'}-${clean(agentOf(p)) || 'main'}.json`;
const lastSegment = (cwd) => String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || '';
const iso = () => new Date().toISOString();

// The one place an event is built from a hook payload: who is calling (a subagent when the payload carries an agent id), the
// project (the last segment of cwd) and the session. Every channel uses it, and `knowledge.mjs replay` imports it so the offline
// matcher sees the same event the hook did. `extra` carries the channel and its own fields (tool, args, text, role, result).
export function buildEvent(p, extra = {}) {
  const cwd = typeof p?.cwd === 'string' ? p.cwd : '';
  return { isSubagent: callerIsSubagent(p), agentId: agentOf(p), agentType: p?.agent_type, project: (() => { try { return PN?.projectName ? String(PN.projectName(cwd) || lastSegment(cwd)) : lastSegment(cwd); } catch { return lastSegment(cwd); } })(), cwd, sessionId: sid(p), ...extra };
}
export const buildSpawnEvent = (p, brief, role = '') => buildEvent(p, { channel: 'spawn', text: String(brief ?? ''), role: String(role || '').toLowerCase() });

function readState(p) {
  const raw = readJson(stateFile(stateName(p)), null);
  const ok = raw && typeof raw === 'object' && !Array.isArray(raw);
  const obj = (v) => (ok && v && typeof v === 'object' && !Array.isArray(v) ? v : null);
  return { told: obj(raw?.told) || {}, denies: obj(raw?.denies) || {}, lessons: obj(raw?.lessons) || undefined };
}

function logError(channel, p, e) {
  try { appendLog(ERRORS_LOG, { ts: iso(), session_id: sid(p), agent_id: agentOf(p), channel, error: String(e?.message || e).slice(0, 300) }); } catch { /* fail open */ }
}

const isLiveRec = (r) => r && Array.isArray(r.triggers) && S.isLive(r);
const hasTrigger = (r, channels) => r.triggers.some((t) => channels.includes(t?.on));
const needsRole = (records) => records.some((r) => [...(r.scope?.roles || []), ...r.triggers.flatMap((t) => t?.roles || [])].some((x) => x !== 'lead' && x !== 'worker'));

async function roleOf(p) {
  try {
    const { resolveAgentTranscript } = await import('./runaway.mjs');
    const { readBrief } = await import('./step-budget.mjs');
    const m = /^[ \t]*ROLE:[ \t]*([A-Za-z-]+)/m.exec(readBrief(resolveAgentTranscript(p)) || '');
    return m ? m[1].toLowerCase() : '';
  } catch { return ''; }
}

function resultText(r) {
  if (r === undefined || r === null) return '';
  if (typeof r === 'string') return r;
  if (Array.isArray(r)) return r.map(resultText).join('\n');
  if (typeof r === 'object') {
    if (typeof r.stdout === 'string' || typeof r.stderr === 'string') return [r.stdout, r.stderr].filter((s) => typeof s === 'string').join('\n');
    if (typeof r.text === 'string') return r.text;
    if (Array.isArray(r.content)) return resultText(r.content);
    try { return JSON.stringify(r); } catch { return ''; }
  }
  return String(r);
}

// What a fire says about its trigger, short: the tool for a tool event, else the trigger's own regex, else the channel.
const triggerOf = (f, ev) => String((ev.tool && (f.channel === 'before-tool' || f.channel === 'after-tool')) ? ev.tool : (f.trigger?.match || f.channel)).slice(0, 80);

// Heartbeat (spec G.3): one cheap beat per hook event, recorded even when nothing matches, so the digest can tell "the hook never
// ran" from "the hook ran and matched nothing". telemetry/knowledge-hook-events.json = { v, days: { 'YYYY-MM-DD': { <event>: { n,
// last, vers: { <plugin version>: n } } } } }, the last HEARTBEAT_DAYS days. It proves liveness and the hook copy's version, not
// volume: a beat for an event type and version already recorded in the last HEARTBEAT_GAP_MS is skipped (a write costs about 15 ms
// on Windows, which a hook latency budget of 30 ms cannot spend on every tool call), so n counts recorded beats. Off mode writes
// nothing; fixture sessions never reach it; a failed or racing write loses a beat and nothing else.
export const HEARTBEAT_GAP_MS = 60_000;
function heartbeat(event, p) {
  try {
    if (isFixtureSession(sid(p))) return;
    const file = join(telemetryDir(), HEARTBEAT_FILE);
    const raw = readJson(file, null);
    const days = raw && raw.days && typeof raw.days === 'object' && !Array.isArray(raw.days) ? raw.days : {};
    const now = iso();
    const v = pluginVersion() || 'unknown';
    const prior = days[now.slice(0, 10)]?.[event];
    if (prior?.vers?.[v] && Date.parse(now) - Date.parse(prior.last) < HEARTBEAT_GAP_MS) return;
    const e = ((days[now.slice(0, 10)] ||= {})[event] ||= { n: 0, vers: {} });
    e.n = (Number(e.n) || 0) + 1; e.last = now; e.vers = e.vers && typeof e.vers === 'object' ? e.vers : {}; e.vers[v] = (Number(e.vers[v]) || 0) + 1;
    for (const d of Object.keys(days).sort().slice(0, -HEARTBEAT_DAYS)) delete days[d];
    writeJsonAtomic(file, { v: 1, days });
  } catch { /* fail open */ }
}

// ---- the decision ------------------------------------------------------------------------------------------------------

// Lesson limits (spec section 3): a confirmed lesson is small, a few at a time. At most LESSON_MAX_N lessons and LESSON_MAX_CHARS
// characters (one "- text" line plus a newline each) per brief; the same again per agent for everything the tool-call channels
// deliver. Whole lessons only: one that does not fit is dropped (and logged), never cut. The operator's own records keep their
// own cap and are never pushed out by lessons.
export const LESSON_MAX_CHARS = 450;
export const LESSON_MAX_N = 3;
export const HOLD_ONE_IN = 5;

// Hold-out for the effect count: one in HOLD_ONE_IN (lead session, lesson) pairs gets nothing, on any channel, so the brief and
// the tool-call channel agree and sibling workers are treated alike. A fixed hash: the same pair is always held or always shown.
export function heldBack(sessionId, lessonId) {
  const s = String(sessionId || '');
  if (!s || !lessonId) return false;
  return createHash('sha1').update(`${s}|${lessonId}`).digest().readUInt32BE(0) % HOLD_ONE_IN === 0;
}

const sightingCount = (r) => (Array.isArray(r?.sightings) ? r.sightings.length : 0);
const sameProject = (f, ev) => !!(f.record?.scope?.projects?.length) && M.projectMatches(f.record.scope.projects, ev.project, ev.cwd);

// Lessons in delivery order: the ones scoped to this project first, then the most sighted; ties keep the file's order.
function lessonOrder(lessons, ev) {
  return lessons.map((f, i) => ({ f, i, p: sameProject(f, ev) ? 1 : 0, n: sightingCount(f.record) }))
    .sort((a, b) => b.p - a.p || b.n - a.n || a.i - b.i).map((x) => x.f);
}

// matched = { fires, shadow } from matchKnowledge. Writes the fire log (and drop rows), keeps the told/denies state, and returns
// what to deliver. Delivery is decided per record (deliversRecord): the same match in `shadow` mode logs and delivers nothing.
function decide({ channel, p, ev, matched, mode, maxChars, markers, prefix, pointer }) {
  const st = markers ? readState(p) : { told: {}, denies: {}, lessons: { n: 0, chars: 0, ids: [] } };
  if (!st.lessons || typeof st.lessons !== 'object') st.lessons = { n: 0, chars: 0, ids: [] };
  if (!Array.isArray(st.lessons.ids)) st.lessons.ids = [];
  let changed = false;
  const rows = [];
  const ts = iso(); // one stamp per decision: the rows of one deny share it, so the cost projection counts one deny turn
  const extraOf = (f) => (isLesson(f.record)
    ? { lesson: true, project: ev.project || '', role: ev.role || '', ...(p?.tool_use_id && channel === 'spawn' ? { call: String(p.tool_use_id) } : {}) }
    : {});
  const row = (f, would, shadow, more = {}) => rows.push({
    ts, session_id: sid(p), agent_id: agentOf(p), id: f.id, trigger: triggerOf(f, ev), channel, enforce: f.enforce,
    chars: f.chars, would_deny: !!would, shadow: !!shadow, ...extraOf(f), ...more,
  });

  // One pass over a set of fires: `live` delivers, otherwise the same decision is only logged. `key` names the marker set.
  const pass = (fires, live, key) => {
    const told = (k) => !!st.told[`${key}|${k}`];
    const mark = (k) => { st.told[`${key}|${k}`] = 1; changed = true; };
    const guards = channel === 'before-tool' ? fires.filter((f) => f.deny) : [];
    const rest = fires.filter((f) => !f.deny);
    const once = rest.filter((f) => f.repeat === 'once');
    const onceKey = `g:${M.groupKey(once)}`;
    const freshOnce = !markers || !once.length || !told(onceKey) ? once : [];
    const group = rest.filter((f) => f.repeat === 'every' || freshOnce.includes(f));
    const denies = Number(st.denies[key]) || 0;
    // A guard denies every matching call (spec A); only deny_first is capped (spec H.4), per agent per session. A deny_first record
    // that `knowledge.mjs cost` switched to injection (spec H.3, the deny-overrides file) no longer asks for a deny.
    const ovr = group.some((f) => f.denyFirst) ? S.denyOverrides() : null;
    const asks = (f) => f.denyFirst && !ovr.has(f.id);
    const dfAsk = group.some(asks) && denies < DENY_CAP;
    const out = { deny: null, context: '', included: [], dropped: [] };
    const shown = fires.filter((f) => guards.includes(f) || group.includes(f));
    if (guards.length > 0 || dfAsk) {
      for (const f of shown) row(f, f.deny || asks(f), !live);
      if (live) out.deny = M.denyText(shown, { retry: guards.length === 0 });
      if (dfAsk) { st.denies[key] = denies + 1; changed = true; }
      out.included = shown.map((f) => f.id);
      if (markers && freshOnce.length) mark(onceKey);
    } else if (shown.length) { // deny_first past its cap: the text is injected instead
      const r = M.renderInjection(shown, { maxChars, prefix });
      for (const f of shown) if (r.included.includes(f.id)) row(f, false, !live);
      out.dropped = r.dropped;
      out.included = r.included;
      if (r.included.length) {
        if (live) out.context = r.text;
        if (markers && freshOnce.length) mark(onceKey);
      }
    }
    return out;
  };

  for (const f of matched.shadow) { // status:'shadow' records: rows only, one per record per agent
    const k = `s:${f.id}`;
    if (markers && f.repeat !== 'every') { if (st.told[`shadow|${k}`]) continue; st.told[`shadow|${k}`] = 1; changed = true; }
    row(f, false, true);
  }

  const delivered = matched.fires.filter((f) => deliversRecord(f.record, mode) && lessonDeliverable(f.record));
  const logOnly = matched.fires.filter((f) => !deliversRecord(f.record, mode));
  // (a bypass lesson that is not operator-confirmed is neither delivered nor logged as shown)
  const lessons = delivered.filter((f) => isLesson(f.record));
  const ops = delivered.filter((f) => !isLesson(f.record));

  const logged = logOnly.length ? pass(logOnly, false, 'shadow') : { dropped: [] };
  const live = ops.length || !lessons.length ? pass(ops, true, mode) : { deny: null, context: '', included: [], dropped: [] };
  const drops = [...logged.dropped, ...live.dropped];
  let included = live.included;
  let { deny, context } = live;

  // Confirmed lessons: held back for the effect count, else delivered under the size limits. Never alongside a deny.
  if (lessons.length) {
    const held = lessons.filter((f) => heldBack(sid(p), f.id));
    for (const f of held) {
      if (markers) { if (st.told[`held|${f.id}`]) continue; st.told[`held|${f.id}`] = 1; changed = true; }
      row(f, false, false, { held: true });
    }
    if (!deny) {
      const lines = [];
      let n = markers ? st.lessons.n : 0; let chars = markers ? st.lessons.chars : 0;
      const add = [];
      for (const f of lessonOrder(lessons.filter((x) => !held.includes(x)), ev)) {
        if (markers && st.lessons.ids.includes(f.id)) continue; // told once per agent
        const line = `- ${String(f.text || '').trim()}`;
        const cost = line.length + 1;
        if (n + 1 > LESSON_MAX_N || chars + cost > LESSON_MAX_CHARS) { drops.push(f.id); continue; }
        lines.push(line); add.push(f); n += 1; chars += cost;
      }
      if (add.length) {
        for (const f of add) row(f, false, false, { held: false });
        if (markers) { st.lessons = { n, chars, ids: [...st.lessons.ids, ...add.map((f) => f.id)] }; changed = true; }
        const body = lines.join('\n');
        context = context ? `${context}\n${body}` : `${prefix ? `${prefix}\n` : ''}${body}`;
        included = [...included, ...add.map((f) => f.id)];
      }
    }
  }
  if (context && pointer) context = `${context}\n${pointer}`;

  for (const r of rows) appendLog(FIRES_LOG, r);
  if (drops.length) appendLog(DROPS_LOG, { ts: iso(), session_id: sid(p), agent_id: agentOf(p), channel, dropped: drops, shadow: !deliversAny(mode) });
  if (changed) writeJsonAtomic(stateFile(stateName(p)), st);
  return { deny, context, included, dropped: drops };
}

// ---- the channels -------------------------------------------------------------------------------------------------------

// prep (optional, async) runs after the cheap "does any record listen here" check and returns { channel, text?, tool?, args?, result? }
// or null to stay silent; without it the event is { channel: channels[0] }.
async function run(channels, p, { maxChars = TOOL_MAX, markers = true, pointer = '', prefix = HEADER, prep } = {}) {
  const label = channels[0];
  try {
    const mode = knowledgeMode();
    if (mode === 'off' || !M || !p || typeof p !== 'object') return EMPTY;
    heartbeat(label, p);
    const records = S.loadKnowledge().records.filter((r) => isLiveRec(r) && hasTrigger(r, channels));
    if (!records.length) return EMPTY;
    const extra = prep ? await prep(records) : { channel: label };
    if (!extra) return EMPTY;
    const ev = buildEvent(p, extra);
    if (ev.isSubagent && needsRole(records)) ev.role = await roleOf(p);
    const kn = { records: records.filter((r) => hasTrigger(r, [ev.channel])), gateCheck: null };
    if (kn.records.some((r) => r.gate)) kn.gateCheck = (await import('./rules.mjs')).gateSatisfied;
    const matched = M.matchKnowledge(ev, kn);
    if (!matched.fires.length && !matched.shadow.length) return EMPTY;
    return decide({ channel: ev.channel, p, ev, matched, mode, maxChars, markers, prefix, pointer });
  } catch (e) { logError(label, p, e); return EMPTY; }
}

export const knowledgeSessionStart = (p) => run(['session-start'], p, { maxChars: START_MAX, markers: false, pointer: POINTER });

export const knowledgeBeforeTool = (p) => run(['before-tool'], p, {
  prep: async () => (typeof p.tool_name === 'string' && p.tool_name ? { channel: 'before-tool', tool: p.tool_name, args: p.tool_input } : null),
});

export const knowledgeAfterTool = async (p) => (await run(['after-tool'], p, {
  prep: async (records) => {
    if (typeof p.tool_name !== 'string' || !p.tool_name) return null;
    const wantResult = records.some((r) => r.triggers.some((t) => t?.on === 'after-tool' && t.result));
    return { channel: 'after-tool', tool: p.tool_name, args: p.tool_input, result: wantResult ? resultText(p.tool_response) : '' };
  },
})).context;

// The prompt channel gets text already stripped by userOwnText; an event turn (nothing typed by the operator) is its own channel.
export const knowledgePrompt = async (p) => {
  if (callerIsSubagent(p)) return '';
  return (await run(['prompt', 'event-turn'], p, {
    prep: async () => {
      const { isEventTurn, userOwnText } = await import('./rules.mjs');
      const raw = p.prompt ?? p.user_input ?? '';
      // The turn's own text rides along (capped) so an event-turn trigger can carry a `match`; a trigger without one ignores it.
      if (isEventTurn(raw)) return { channel: 'event-turn', text: typeof raw === 'string' ? raw.slice(0, 20000) : '' };
      const text = userOwnText(raw);
      return text.trim() ? { channel: 'prompt', text } : null;
    },
  })).context;
};

// Frustration (UserPromptSubmit, capture hook, lead): the records listening on the frustration channel. `text` is the operator's
// own words. No once-markers (the detector decides how often); { context, included, dropped } with the caller's size cap.
export const knowledgeFrustration = (p, { text = '', maxChars = TOOL_MAX } = {}) => run(['frustration'], p, {
  maxChars, markers: false, prefix: '', prep: async () => ({ channel: 'frustration', text }),
});

// Spawn (sync, called from sg-finish withAdditions): the text appended to the brief ('' when nothing fires). No once-markers: every
// spawn is judged on its own brief. `gateCheck` is rules.mjs gateSatisfied (the caller has it loaded already). noteReleaseWorker
// runs AFTER the match, so the first fix-round or landing brief of a session never fires its own repeat record and the second does.
export function knowledgeSpawn({ p, brief, role = '', gateCheck = null, isCanary = false } = {}) {
  try {
    const mode = knowledgeMode();
    if (mode === 'off' || !M || isCanary || !p || typeof p !== 'object') return '';
    heartbeat('spawn', p);
    let out = '';
    try {
      const records = S.loadKnowledge().records.filter((r) => isLiveRec(r) && hasTrigger(r, ['spawn']));
      if (records.length) {
        const ev = buildSpawnEvent(p, brief, role);
        const matched = M.matchKnowledge(ev, { records, gateCheck });
        if (matched.fires.length || matched.shadow.length) {
          const d = decide({ channel: 'spawn', p, ev, matched, mode, maxChars: TOOL_MAX, markers: false, prefix: SPAWN_HEADER, pointer: '' });
          if (d.context) out = `\n\n${d.context}`;
        }
      }
    } catch (e) { logError('spawn', p, e); out = ''; }
    noteReleaseWorker(sid(p), brief);
    return out;
  } catch { return ''; }
}
