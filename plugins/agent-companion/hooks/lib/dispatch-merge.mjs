// Merge the outputs of the handlers one dispatcher process ran into the single
// output Claude Code would have produced from separate hooks. Pure: no I/O, no
// clock, no environment. Rules come from the Claude Code hooks reference
// ("Exit code output", "JSON output", "Decision control", "PreToolUse decision
// control"), not from what our own hooks happen to emit.
//
//   mergeResults({ event, toolName, results }) -> { stdout, stderr, exit, meta }
//
//   event     hook event name ("PreToolUse", ...)
//   toolName  payload tool_name (PreToolUse only; names the updatedInput owner)
//   results   one entry per STARTED handler, in registry order:
//             { id, exit, stdout, stderr, timedOut, crashed, updatesInputFor? }
//             updatesInputFor: the owner's tool matcher from the registry row
//             ("Bash|PowerShell", "Read", or an array of such strings)
//
//   stdout  what the dispatcher prints ('' = nothing)
//   stderr  what it writes to stderr ('' = nothing)
//   exit    0, or 2 when any handler exited 2
//   meta    { mode, emitters, ignored, conflicts, droppedUpdatedInput, over,
//             chars, blockedBy, spilled, spills }
//             spilled: characters moved out of an over-cap merged string; spills: [{ field, token, text, chars }]
//             (dispatch-spill.mjs writes each text to a file and puts its path where the token is)
//             mode: 'none' | 'single' | 'merged' | 'merged-empty'
//
// Verdict rules (reference):
//   exit 0                          JSON applies; plain text only on events that
//                                   take it (below)
//   exit 2                          blocking error; the reference still reads
//                                   the JSON fields, so the dispatcher exits 2
//                                   with the joined stderr AND the merged stdout
//   any other exit                  non-blocking error, but JSON that passes
//                                   validation still applies ("the fields alone
//                                   decide"); plain text and empty are ignored
//   merged string over 10,000       additionalContext and systemMessage are capped per string (reference "JSON output"):
//                                   whole handler contexts stay in registry order, the rest is spilled (capJoin below)
//   timeout or crash                no output, non-blocking
//   unparseable JSON-looking stdout non-blocking error: ignored

import { matchesMatcher } from './dispatch-match.mjs';

/** A joined string longer than this sets meta.over. */
export const SIZE_GUARD = 9500;

/**
 * The reference's cap on one `additionalContext` or `systemMessage` string ("JSON output": 10,000 characters; over it Claude Code
 * saves the text to a file and shows the model the path and the first 2,000 characters). Merged strings over this are spilled.
 */
export const CONTEXT_CAP = 10000;

/** Room kept for the spill file's path inside the pointer line (the path is filled in after the merge, by dispatch-spill.mjs). */
export const SPILL_PATH_ROOM = 400;

/** What stands in for the spill file's path in the merged text until dispatch-spill.mjs has written the file. */
export const spillToken = (i) => `@@AC-SPILL-${i}@@`;

/** The sentence that names the spill file: dispatch-spill.mjs swaps the token for the path, or the whole sentence for spillLost() when no file could be written. */
export const spillSentence = (chars, token) => `${chars} more characters were saved to ${token}`;
export const spillLost = (chars) => `${chars} more characters did not fit and could not be saved`;
const spillPointer = (chars, token) => `[agent-companion] Context over the ${CONTEXT_CAP}-character limit: ${spillSentence(chars, token)}.`;

/** deny > defer > ask > allow (reference "PreToolUse decision control"). */
export const DECISION_ORDER = ['deny', 'defer', 'ask', 'allow'];

/** Events whose plain-text stdout Claude Code adds to Claude's context (reference "Exit code 0"). */
export const PLAIN_CONTEXT_EVENTS = new Set([
  'SessionStart',
  'UserPromptSubmit',
  'UserPromptExpansion',
  'PostModelSwitch',
]);

const KNOWN_TOP = new Set([
  'continue',
  'stopReason',
  'suppressOutput',
  'systemMessage',
  'terminalSequence',
  'decision',
  'reason',
  'hookSpecificOutput',
]);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmptyStr = (v) => typeof v === 'string' && v !== '';
const joinBlank = (arr) => arr.filter(nonEmptyStr).join('\n\n');

function tryParseObject(text) {
  try {
    const v = JSON.parse(text);
    return isObj(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Classify one handler result.
 * -> { id, kind: 'none'|'json'|'text'|'ignored', json?, text?, raw?, reason?, blockingExit? }
 *   none     counts for nothing (empty stdout, or `{}`)
 *   json     stdout is one JSON object that applies
 *   text     plain-text stdout (exit 0 only)
 *   ignored  output discarded, with `reason`: timeout | crash | bad-json | exit:<n>
 * `blockingExit` is true when the handler exited 2 (its stderr is the block message).
 */
export function classifyResult(r) {
  const id = r && r.id;
  if (!r || r.timedOut) return { id, kind: 'ignored', reason: 'timeout' };
  if (r.crashed) return { id, kind: 'ignored', reason: 'crash' };
  const exit = typeof r.exit === 'number' ? r.exit : 0;
  const blockingExit = exit === 2;
  const raw = typeof r.stdout === 'string' ? r.stdout : '';
  const t = raw.trim();
  const base = { id, raw, blockingExit };
  if (t === '') return { ...base, kind: 'none' };

  const jsonShaped = t.startsWith('{') && t.endsWith('}');
  if (!jsonShaped) {
    // Plain text: success only on exit 0; on exit 2 stderr is the reason; any other exit is an error.
    if (exit === 0) return { ...base, kind: 'text', text: raw };
    if (blockingExit) return { ...base, kind: 'none' };
    return { id, kind: 'ignored', reason: `exit:${exit}`, blockingExit };
  }

  let json = tryParseObject(t);
  if (json === undefined) {
    // Two or more lines, each its own JSON object: plain text when no line sets a
    // field, otherwise a parse failure (reference "Exit code 0").
    const lines = t.split(/\r?\n/).filter((l) => l.trim() !== '');
    const objs = lines.map((l) => tryParseObject(l.trim()));
    if (lines.length >= 2 && objs.every((o) => o !== undefined)) {
      if (objs.some((o) => Object.keys(o).length > 0)) {
        return { id, kind: 'ignored', reason: 'bad-json', blockingExit };
      }
      if (exit === 0) return { ...base, kind: 'text', text: raw };
      return { ...base, kind: 'none' };
    }
    return { id, kind: 'ignored', reason: 'bad-json', blockingExit };
  }
  if (Object.keys(json).length === 0) return { ...base, kind: 'none' };
  return { ...base, kind: 'json', json };
}

function ownsUpdatedInput(result, toolName, event) {
  const spec = result.updatesInputFor;
  if (spec === undefined || spec === null || !nonEmptyStr(toolName)) return false;
  const list = Array.isArray(spec) ? spec : [spec];
  return list.some((m) => typeof m === 'string' && m !== '' && matchesMatcher(m, toolName, { event }));
}

/**
 * Join handler strings with a blank line and hold the result to CONTEXT_CAP. Over it, whole handler strings stay in registry
 * order up to the cap minus the pointer line; the rest goes to meta.spills (dispatch-spill.mjs writes it to a file) and one
 * pointer line closes the text. Only when the FIRST string alone does not fit is it cut, at its last line break in the second half of
 * the room (else hard), so the model still sees nearly as much as the cap allows. Under the cap the plain join comes back unchanged.
 */
function capJoin(pieces, field, meta) {
  const list = pieces.filter(nonEmptyStr);
  const joined = list.join('\n\n');
  if (joined.length <= CONTEXT_CAP) return joined;

  const token = spillToken(meta.spills.length);
  const room = CONTEXT_CAP - (spillPointer('9999999', token).length - token.length + SPILL_PATH_ROOM) - 2;
  const kept = [];
  let used = 0;
  let i = 0;
  for (; i < list.length; i++) {
    const add = (kept.length > 0 ? 2 : 0) + list[i].length;
    if (used + add > room) break;
    kept.push(list[i]);
    used += add;
  }
  const spilled = [];
  if (i < list.length) {
    let rest = list[i];
    if (kept.length === 0 && room > 0) {
      let cut = rest.lastIndexOf('\n', room);
      if (cut < room / 2) { // no line break near the end of the room: a short first line must not cost the model the rest of the cap
        cut = room;
        const c = rest.charCodeAt(cut - 1);
        if (c >= 0xd800 && c <= 0xdbff) cut -= 1; // never split a surrogate pair
      }
      kept.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^\r?\n/, '');
    }
    if (rest !== '') spilled.push(rest);
    spilled.push(...list.slice(i + 1));
  }
  const text = spilled.join('\n\n');
  meta.spills.push({ field, token, text, chars: text.length });
  meta.spilled += text.length;
  return [...kept, spillPointer(text.length, token)].join('\n\n');
}

function overOf(parts) {
  return parts.some((s) => typeof s === 'string' && s.length > SIZE_GUARD);
}

/** Longest string field the cap applies to, in a parsed JSON output. */
function jsonOver(j) {
  const hs = isObj(j.hookSpecificOutput) ? j.hookSpecificOutput : {};
  return overOf([hs.additionalContext, j.systemMessage, hs.initialUserMessage]);
}

export function mergeResults({ event, toolName, results } = {}) {
  const list = Array.isArray(results) ? results : [];
  const meta = {
    mode: 'none',
    emitters: [],
    ignored: [],
    conflicts: [],
    droppedUpdatedInput: false,
    over: false,
    chars: 0,
    blockedBy: [],
    spilled: 0,
    spills: [],
  };

  const entries = [];
  const exit2Stderr = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    const c = classifyResult(r);
    c.source = r;
    if (c.kind === 'ignored') meta.ignored.push({ id: c.id, reason: c.reason });
    if (c.blockingExit && !(r && (r.timedOut || r.crashed))) {
      meta.blockedBy.push(c.id);
      const err = typeof r.stderr === 'string' ? r.stderr.replace(/\s+$/, '') : '';
      if (err !== '') exit2Stderr.push(err);
    }
    if (c.kind === 'json' || c.kind === 'text') entries.push(c);
  }
  meta.emitters = entries.map((e) => e.id);

  const exit = meta.blockedBy.length > 0 ? 2 : 0;
  const stderr = exit2Stderr.join('\n');

  let stdout = '';
  if (entries.length === 1) {
    // One emitter: its stdout, byte for byte.
    meta.mode = 'single';
    const e = entries[0];
    stdout = e.raw;
    meta.over = e.kind === 'json' ? jsonOver(e.json) : e.raw.length > SIZE_GUARD;
  } else if (entries.length > 1) {
    const m = mergeEntries(event, toolName, entries, meta);
    stdout = m;
    meta.mode = m === '' ? 'merged-empty' : 'merged';
  }
  meta.chars = stdout.length;
  return { stdout, stderr, exit, meta };
}

function mergeEntries(event, toolName, entries, meta) {
  const contexts = [];
  const systemMessages = [];
  const blockReasons = [];
  let blocked = false;
  const stopReasons = [];
  let stopped = false;
  let suppressAll = true;
  const terminal = [];
  const reasonsByDecision = { deny: [], defer: [], ask: [], allow: [] };
  const hsExtra = {}; // other hookSpecificOutput fields, first wins (arrays concatenated, booleans OR-ed)
  const topExtra = {}; // unknown top-level fields, first wins
  let updatedInput;
  const plainTexts = [];
  const plainIsContext = PLAIN_CONTEXT_EVENTS.has(event);
  const preToolUse = event === 'PreToolUse';

  const noteConflict = (id, field) => meta.conflicts.push({ id, field });

  for (const e of entries) {
    if (e.kind === 'text') {
      if (plainIsContext) contexts.push(e.text.replace(/\s+$/, ''));
      else if (event === 'PreCompact') plainTexts.push(e.text.replace(/\r?\n$/, ''));
      else meta.ignored.push({ id: e.id, reason: 'plain-text-discarded' });
      suppressAll = false; // plain text did not set suppressOutput
      continue;
    }
    const j = e.json;
    const hs = isObj(j.hookSpecificOutput) ? j.hookSpecificOutput : {};

    // permission decision (PreToolUse). Legacy top-level approve/block map to allow/deny.
    let pd = typeof hs.permissionDecision === 'string' ? hs.permissionDecision : undefined;
    let pr = hs.permissionDecisionReason;
    if (pd === undefined && preToolUse && (j.decision === 'approve' || j.decision === 'block')) {
      pd = j.decision === 'approve' ? 'allow' : 'deny';
      pr = j.reason;
    }
    if (pd === 'approve') pd = 'allow';
    if (pd === 'block') pd = 'deny';
    if (pd !== undefined && DECISION_ORDER.includes(pd)) {
      if (nonEmptyStr(pr)) reasonsByDecision[pd].push(pr);
      else reasonsByDecision[pd].push(''); // present, reasonless: still counts as a vote
    }

    if (isObj(hs.updatedInput)) {
      if (ownsUpdatedInput(e.source, toolName, event)) {
        if (updatedInput === undefined) {
          updatedInput = hs.updatedInput;
        } else {
          noteConflict(e.id, 'updatedInput');
        }
      } else {
        noteConflict(e.id, 'updatedInput');
      }
    }

    if (nonEmptyStr(hs.additionalContext)) contexts.push(hs.additionalContext);
    if (nonEmptyStr(j.systemMessage)) systemMessages.push(j.systemMessage);
    if (nonEmptyStr(j.terminalSequence)) terminal.push(j.terminalSequence);

    if (!preToolUse && j.decision === 'block') {
      blocked = true;
      if (nonEmptyStr(j.reason)) blockReasons.push(j.reason);
    }
    if (j.continue === false) {
      stopped = true;
      if (nonEmptyStr(j.stopReason)) stopReasons.push(j.stopReason);
    }
    if (j.suppressOutput !== true) suppressAll = false;

    for (const [k, v] of Object.entries(hs)) {
      if (['hookEventName', 'permissionDecision', 'permissionDecisionReason', 'updatedInput', 'additionalContext'].includes(k)) continue;
      if (!(k in hsExtra)) hsExtra[k] = v;
      else if (Array.isArray(hsExtra[k]) && Array.isArray(v)) hsExtra[k] = [...new Set([...hsExtra[k], ...v])];
      else if (typeof hsExtra[k] === 'boolean' && typeof v === 'boolean') hsExtra[k] = hsExtra[k] || v;
      else if (JSON.stringify(hsExtra[k]) !== JSON.stringify(v)) noteConflict(e.id, `hookSpecificOutput.${k}`);
    }
    for (const [k, v] of Object.entries(j)) {
      if (KNOWN_TOP.has(k)) continue;
      if (!(k in topExtra)) topExtra[k] = v;
      else if (JSON.stringify(topExtra[k]) !== JSON.stringify(v)) noteConflict(e.id, k);
    }
  }

  // PreCompact: stdout is the compaction-summary instructions. Plain texts join with a
  // newline and print as plain text; a `decision: "block"` is the only JSON field that
  // matters, and when present it wins (compaction does not run, so the text is moot).
  if (event === 'PreCompact' && !blocked) {
    const text = plainTexts.join('\n');
    meta.over = overOf([text]);
    return text;
  }

  // Highest decision wins; its reasons (those at that level) joined with a blank line.
  let decision;
  for (const d of DECISION_ORDER) {
    if (reasonsByDecision[d].length > 0) {
      decision = d;
      break;
    }
  }
  const decisionReason = decision ? joinBlank(reasonsByDecision[decision]) : '';

  // updatedInput is dropped when the call is denied or deferred ("For defer, ignored").
  if (updatedInput !== undefined && (decision === 'deny' || decision === 'defer')) {
    updatedInput = undefined;
    meta.droppedUpdatedInput = true;
  }

  const hso = {};
  if (decision) {
    hso.permissionDecision = decision;
    if (decisionReason !== '') hso.permissionDecisionReason = decisionReason;
  }
  if (updatedInput !== undefined) hso.updatedInput = updatedInput;
  const ctx = capJoin(contexts, 'additionalContext', meta);
  if (ctx !== '') hso.additionalContext = ctx;
  Object.assign(hso, hsExtra);

  const out = {};
  if (stopped) {
    out.continue = false;
    if (stopReasons.length > 0) out.stopReason = stopReasons[0];
  }
  if (suppressAll && entries.length > 0 && entries.every((e) => e.kind === 'json')) out.suppressOutput = true;
  if (blocked) {
    out.decision = 'block';
    const reason = joinBlank(blockReasons);
    if (reason !== '') out.reason = reason;
  }
  const sys = capJoin(systemMessages, 'systemMessage', meta);
  if (sys !== '') out.systemMessage = sys;
  if (terminal.length > 0) out.terminalSequence = terminal.join('');
  Object.assign(out, topExtra);
  if (Object.keys(hso).length > 0) out.hookSpecificOutput = { hookEventName: event, ...hso };

  meta.over = meta.spilled > 0 || overOf([ctx, sys, out.reason]);
  if (Object.keys(out).length === 0) return '';
  return JSON.stringify(out);
}
