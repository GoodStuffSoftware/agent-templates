// Matcher rules of the Claude Code hooks reference ("Matcher patterns"), as pure
// functions for the hook dispatcher. No I/O. Written from the reference, not from
// what our hooks.json happens to use.
//
//   ""  "*"  omitted              match all
//   only [A-Za-z0-9_- ,|]         exact string, or a list split on "|" or ","
//                                 with optional surrounding whitespace
//   anything else                 JavaScript regular expression, UNANCHORED
//                                 (RegExp.prototype.test)
//
// FileChanged and StopFailure use the narrower set [A-Za-z0-9_|]: a hyphen,
// space or comma keeps the matcher on the regular-expression path and only "|"
// separates alternatives.
//
// MCP tool names (mcp__<server>__<tool>) need no special case: "mcp__memory" is
// all exact-match characters, so it is compared as a whole string and matches
// no tool; "mcp__memory__.*" is a regex.

const EXACT_RE = /^[A-Za-z0-9_\- ,|]*$/;
const NARROW_EXACT_RE = /^[A-Za-z0-9_|]*$/;
const NARROW_EVENTS = new Set(['FileChanged', 'StopFailure']);

// What each event's matcher is evaluated against (the payload field), from the
// reference's "Each event type matches on a different field" table, limited to
// events whose input field the reference names. null = the event has no matcher
// support (a matcher on it is silently ignored) or is not one the dispatcher
// handles.
const FIELD_BY_EVENT = {
  PreToolUse: 'tool_name',
  PostToolUse: 'tool_name',
  PostToolUseFailure: 'tool_name',
  PermissionRequest: 'tool_name',
  PermissionDenied: 'tool_name',
  SessionStart: 'source',
  SessionEnd: 'reason',
  SubagentStart: 'agent_type',
  SubagentStop: 'agent_type',
  PreCompact: 'trigger',
  PostCompact: 'trigger',
  ConfigChange: 'source',
  DirectoryAdded: 'source',
  StopFailure: 'error',
  InstructionsLoaded: 'load_reason',
  UserPromptExpansion: 'command_name',
};

const TOOL_EVENTS_WITH_MONITOR = new Set(['PreToolUse', 'PermissionRequest']);

/** The payload field the event's matcher filters on, or null (no matcher support). */
export function matcherField(event) {
  return Object.hasOwn(FIELD_BY_EVENT, event) ? FIELD_BY_EVENT[event] : null;
}

/** 'all' | 'exact' | 'regex' for a matcher string under the event's rules. */
export function matcherKind(matcher, event) {
  if (matcher === undefined || matcher === null || matcher === '' || matcher === '*') return 'all';
  if (typeof matcher !== 'string') return 'regex';
  const re = NARROW_EVENTS.has(event) ? NARROW_EXACT_RE : EXACT_RE;
  return re.test(matcher) ? 'exact' : 'regex';
}

function testValue(matcher, value, event) {
  const kind = matcherKind(matcher, event);
  if (kind === 'all') return true;
  if (kind === 'exact') {
    const sep = NARROW_EVENTS.has(event) ? /\|/ : /[|,]/;
    const items = matcher.split(sep).map((s) => s.trim()).filter((s) => s !== '');
    return items.includes(value);
  }
  let re;
  try {
    re = new RegExp(matcher);
  } catch {
    return false; // an invalid regex selects nothing
  }
  return re.test(value);
}

/**
 * Does `matcher` select `value` for `event`?
 * `value` is the already-extracted field (tool name, source, trigger, ...).
 * A non-string value counts as "" (a matcher naming types does not match an
 * empty agent_type; "*", "" and a regex that matches "" do).
 *
 * PreToolUse and PermissionRequest: a Bash matcher also selects a Monitor call
 * (reference "Match Monitor commands": `Bash`, `Bash|PowerShell`, `^Bash$`,
 * `Bash.*` are all Bash matchers). So for tool_name "Monitor" the matcher is
 * tried against "Monitor" and then against "Bash".
 */
export function matchesMatcher(matcher, value, { event } = {}) {
  const v = typeof value === 'string' ? value : '';
  if (testValue(matcher, v, event)) return true;
  if (v === 'Monitor' && TOOL_EVENTS_WITH_MONITOR.has(event)) return testValue(matcher, 'Bash', event);
  return false;
}

// A row's own `commandFilter` (a case-insensitive regex, not a Claude Code field): a call with a shell command that does not match
// starts no thread for the row. A call with no command (the Grep tool) passes, and so does a filter that is not a valid regex.
function commandSelects(row, payload) {
  const filter = row?.commandFilter;
  const command = payload?.tool_input?.command;
  if (!filter || typeof command !== 'string') return true;
  try { return new RegExp(filter, 'i').test(command); } catch { return true; }
}

/** Does a registry row select this payload: its commandFilter, and its matcher (events without matcher support always match). */
export function rowMatches(row, event, payload) {
  if (!commandSelects(row, payload)) return false;
  const field = matcherField(event);
  if (field === null) return true;
  const matcher = row ? row.matcher : undefined;
  if (matcherKind(matcher, event) === 'all') return true;
  const value = payload && typeof payload === 'object' ? payload[field] : undefined;
  return matchesMatcher(matcher, value, { event });
}

/**
 * Pick the registry rows one dispatcher run starts, in registry order.
 *   rows     handlers.json rows: { id, event, matcher?, group?, ... }
 *   event    the --event argument
 *   payload  the parsed hook JSON (used for the matcher field only)
 *   group    the --group argument, or null/undefined. When given, only rows with
 *            that exact `group` are selected; a row without a group is NOT
 *            selected for a grouped run (leg 2 keeps every SessionStart row
 *            grouped). When absent, group is not considered.
 */
export function selectHandlers(rows, event, payload, { group } = {}) {
  if (!Array.isArray(rows)) return [];
  const grouped = group !== undefined && group !== null && group !== '';
  return rows.filter((row) => {
    if (!row || row.event !== event) return false;
    if (grouped && row.group !== group) return false;
    return rowMatches(row, event, payload);
  });
}
