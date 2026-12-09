// Matcher rules of the Claude Code hooks reference ("Matcher patterns"), one case
// per row of its table, plus the MCP and Monitor notes. Pure function tests.

import test from 'node:test';
import './isolate.mjs';
import assert from 'node:assert/strict';
import {
  matcherField,
  matcherKind,
  matchesMatcher,
  rowMatches,
  selectHandlers,
} from '../hooks/lib/dispatch-match.mjs';

const PRE = { event: 'PreToolUse' };

test('match all: empty, "*" and omitted select everything, including an empty value', () => {
  for (const m of ['', '*', undefined, null]) {
    assert.equal(matcherKind(m, 'PreToolUse'), 'all');
    assert.equal(matchesMatcher(m, 'Bash', PRE), true);
    assert.equal(matchesMatcher(m, 'mcp__a__b', PRE), true);
    assert.equal(matchesMatcher(m, '', PRE), true);
    assert.equal(matchesMatcher(m, undefined, PRE), true);
  }
});

test('exact: a single name matches that name only', () => {
  assert.equal(matcherKind('Bash', 'PreToolUse'), 'exact');
  assert.equal(matchesMatcher('Bash', 'Bash', PRE), true);
  assert.equal(matchesMatcher('Bash', 'PowerShell', PRE), false);
  assert.equal(matchesMatcher('Bash', 'BashOutput', PRE), false, 'exact is not a prefix match');
  assert.equal(matchesMatcher('Bash', 'bash', PRE), false, 'exact is case sensitive');
  assert.equal(matchesMatcher('code-reviewer', 'code-reviewer', { event: 'SubagentStart' }), true);
  assert.equal(matchesMatcher('code-reviewer', 'my-code-reviewer', { event: 'SubagentStart' }), false);
});

test('exact: "|" lists and "," lists with optional whitespace', () => {
  assert.equal(matcherKind('Edit|Write', 'PreToolUse'), 'exact');
  for (const m of ['Edit|Write', 'Edit, Write', 'Edit,Write', ' Edit | Write ']) {
    assert.equal(matchesMatcher(m, 'Edit', PRE), true, m);
    assert.equal(matchesMatcher(m, 'Write', PRE), true, m);
    assert.equal(matchesMatcher(m, 'NotebookEdit', PRE), false, m);
    assert.equal(matchesMatcher(m, 'Edit|Write', PRE), false, `${m}: the joined string is not a name`);
  }
});

test('exact: startup|resume style source lists on SessionStart', () => {
  assert.equal(matchesMatcher('startup|resume', 'resume', { event: 'SessionStart' }), true);
  assert.equal(matchesMatcher('startup|resume', 'clear', { event: 'SessionStart' }), false);
});

test('exact: a matcher of only spaces or separators selects nothing', () => {
  assert.equal(matchesMatcher(' ', 'Bash', PRE), false);
  assert.equal(matchesMatcher('|', 'Bash', PRE), false);
});

test('regex: anything else is an unanchored JavaScript regex', () => {
  assert.equal(matcherKind('Edit.*', 'PreToolUse'), 'regex');
  assert.equal(matchesMatcher('Edit.*', 'Edit', PRE), true);
  assert.equal(matchesMatcher('Edit.*', 'NotebookEdit', PRE), true, 'unanchored: matches anywhere');
  assert.equal(matchesMatcher('^Edit$', 'NotebookEdit', PRE), false);
  assert.equal(matchesMatcher('^Edit$', 'Edit', PRE), true);
  assert.equal(matchesMatcher('^Notebook', 'NotebookEdit', PRE), true);
  assert.equal(matchesMatcher('^Notebook', 'EditNotebook', PRE), false);
});

test('regex: the matchers this plugin registers behave as anchored alternations', () => {
  const m = '^(Bash|PowerShell|Edit|Write|NotebookEdit|Read|Grep|Glob)$';
  for (const t of ['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit', 'Read', 'Grep', 'Glob']) {
    assert.equal(matchesMatcher(m, t, PRE), true, t);
  }
  for (const t of ['BashOutput', 'MultiEdit', 'Agent', 'mcp__x__Read']) {
    assert.equal(matchesMatcher(m, t, PRE), false, t);
  }
  assert.equal(matchesMatcher('^(resume|compact)$', 'compact', { event: 'SessionStart' }), true);
  assert.equal(matchesMatcher('^(resume|compact)$', 'startup', { event: 'SessionStart' }), false);
  assert.equal(matchesMatcher('^(manual|auto)$', 'auto', { event: 'PreCompact' }), true);
});

test('regex: a plugin-scoped agent type needs the regex path (colon)', () => {
  const ev = { event: 'SubagentStart' };
  assert.equal(matcherKind('^my-plugin:reviewer$', 'SubagentStart'), 'regex');
  assert.equal(matchesMatcher('^my-plugin:reviewer$', 'my-plugin:reviewer', ev), true);
  assert.equal(matchesMatcher('^my-plugin:reviewer$', 'reviewer', ev), false);
});

test('regex: an invalid pattern selects nothing instead of throwing', () => {
  assert.equal(matchesMatcher('(', 'Bash', PRE), false);
  assert.equal(matchesMatcher('[', 'Bash', PRE), false);
});

test('MCP tool names: bare server prefix is exact and matches no tool', () => {
  assert.equal(matcherKind('mcp__memory', 'PreToolUse'), 'exact');
  assert.equal(matchesMatcher('mcp__memory', 'mcp__memory__create_entities', PRE), false);
  assert.equal(matchesMatcher('mcp__memory', 'mcp__memory', PRE), true, 'compared as an exact string');
  assert.equal(matchesMatcher('mcp__brave-search', 'mcp__brave-search__web_search', PRE), false);
});

test('MCP tool names: server prefix plus ".*" matches every tool of that server', () => {
  assert.equal(matcherKind('mcp__memory__.*', 'PreToolUse'), 'regex');
  assert.equal(matchesMatcher('mcp__memory__.*', 'mcp__memory__create_entities', PRE), true);
  assert.equal(matchesMatcher('mcp__memory__.*', 'mcp__filesystem__read_file', PRE), false);
  assert.equal(matchesMatcher('mcp__brave-search__.*', 'mcp__brave-search__web_search', PRE), true);
  assert.equal(matchesMatcher('mcp__.*', 'mcp__github__search_repositories', PRE), true);
  assert.equal(matchesMatcher('mcp__.*', 'Bash', PRE), false);
});

test('MCP tool names: any-server write tools and our registered shapes', () => {
  assert.equal(matchesMatcher('mcp__.*__write.*', 'mcp__filesystem__write_file', PRE), true);
  assert.equal(matchesMatcher('mcp__.*__write.*', 'mcp__filesystem__read_file', PRE), false);
  assert.equal(matchesMatcher('^mcp__.*spawn_task$', 'mcp__ccd_session__spawn_task', PRE), true);
  assert.equal(matchesMatcher('^mcp__.*__get_usage$', 'mcp__x__get_usage', PRE), true);
  assert.equal(matchesMatcher('^mcp__scheduled-tasks__(create|update)_scheduled_task$', 'mcp__scheduled-tasks__update_scheduled_task', PRE), true);
});

test('MCP tool names: plugin-bundled server segment is mcp__plugin_<plugin>_<server>__', () => {
  const tool = 'mcp__plugin_my-plugin_db__query';
  assert.equal(matchesMatcher('mcp__db__.*', tool, PRE), false, 'the bare server key never fires');
  assert.equal(matchesMatcher('mcp__plugin_my-plugin_db__.*', tool, PRE), true);
});

test('FileChanged and StopFailure: narrower exact set, hyphen/space/comma go to regex', () => {
  assert.equal(matcherKind('.envrc|.env', 'FileChanged'), 'regex', 'dot is outside every exact set');
  assert.equal(matcherKind('rate_limit|server_error', 'StopFailure'), 'exact');
  assert.equal(matchesMatcher('rate_limit|server_error', 'server_error', { event: 'StopFailure' }), true);
  // "a-b" is exact on PreToolUse but a regex on StopFailure
  assert.equal(matcherKind('a-b', 'PreToolUse'), 'exact');
  assert.equal(matcherKind('a-b', 'StopFailure'), 'regex');
  // "," does not separate on StopFailure: the matcher is a regex, tested unanchored
  assert.equal(matchesMatcher('rate_limit,server_error', 'server_error', { event: 'StopFailure' }), false);
});

test('Monitor: a Bash matcher also selects a Monitor call on PreToolUse and PermissionRequest', () => {
  for (const event of ['PreToolUse', 'PermissionRequest']) {
    for (const m of ['Bash', 'Bash|PowerShell', '^Bash$', 'Bash.*', '^(Bash|PowerShell)$']) {
      assert.equal(matchesMatcher(m, 'Monitor', { event }), true, `${event} ${m}`);
    }
    assert.equal(matchesMatcher('Bash|Monitor', 'Monitor', { event }), true);
    assert.equal(matchesMatcher('PowerShell', 'Monitor', { event }), false);
    assert.equal(matchesMatcher('^Read$', 'Monitor', { event }), false);
  }
  // the registered shape that names Monitor itself
  assert.equal(matchesMatcher('^(ScheduleWakeup|Monitor|Bash|PowerShell)$', 'Monitor', PRE), true);
});

test('Monitor: PostToolUse does not run a Bash matcher for Monitor', () => {
  assert.equal(matchesMatcher('Bash', 'Monitor', { event: 'PostToolUse' }), false);
  assert.equal(matchesMatcher('^Bash$', 'Monitor', { event: 'PostToolUse' }), false);
});

test('Empty agent_type: names do not match, "*", "" and an empty-matching regex do', () => {
  const ev = { event: 'SubagentStop' };
  assert.equal(matchesMatcher('Explore', '', ev), false);
  assert.equal(matchesMatcher('Explore|Plan', undefined, ev), false);
  assert.equal(matchesMatcher('*', '', ev), true);
  assert.equal(matchesMatcher('^$', '', ev), true);
  assert.equal(matchesMatcher('^(Explore)?$', '', ev), true);
});

test('matcherField: the payload field each event filters on', () => {
  for (const e of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) assert.equal(matcherField(e), 'tool_name');
  assert.equal(matcherField('SessionStart'), 'source');
  assert.equal(matcherField('SessionEnd'), 'reason');
  assert.equal(matcherField('SubagentStart'), 'agent_type');
  assert.equal(matcherField('SubagentStop'), 'agent_type');
  assert.equal(matcherField('PreCompact'), 'trigger');
  for (const e of ['UserPromptSubmit', 'Stop', 'Interrupt', 'PostToolBatch']) assert.equal(matcherField(e), null, e);
});

test('rowMatches: reads the right payload field per event', () => {
  assert.equal(rowMatches({ matcher: '^Read$' }, 'PreToolUse', { tool_name: 'Read' }), true);
  assert.equal(rowMatches({ matcher: '^Read$' }, 'PreToolUse', { tool_name: 'Write' }), false);
  assert.equal(rowMatches({ matcher: '^compact$' }, 'SessionStart', { source: 'compact', tool_name: 'x' }), true);
  assert.equal(rowMatches({ matcher: '^compact$' }, 'SessionStart', { source: 'startup' }), false);
  assert.equal(rowMatches({ matcher: '^(manual|auto)$' }, 'PreCompact', { trigger: 'auto' }), true);
  assert.equal(rowMatches({ matcher: '^Explore$' }, 'SubagentStart', { agent_type: 'Explore' }), true);
  assert.equal(rowMatches({ matcher: 'logout' }, 'SessionEnd', { reason: 'logout' }), true);
  assert.equal(rowMatches({}, 'PreToolUse', { tool_name: 'Read' }), true, 'no matcher: all');
  assert.equal(rowMatches({ matcher: '^Read$' }, 'PreToolUse', {}), false, 'missing field is an empty value');
  assert.equal(rowMatches({ matcher: '^Read$' }, 'PreToolUse', undefined), false);
});

test('rowMatches: events without matcher support ignore a matcher', () => {
  assert.equal(rowMatches({ matcher: 'nothing-matches-this' }, 'UserPromptSubmit', { prompt: 'x' }), true);
  assert.equal(rowMatches({ matcher: '^Bash$' }, 'Stop', {}), true);
});

test('selectHandlers: event, matcher and group filter, registry order kept', () => {
  const rows = [
    { id: 'a', event: 'PreToolUse', matcher: '^(Bash|PowerShell)$' },
    { id: 'b', event: 'PreToolUse' },
    { id: 'c', event: 'PostToolUse', matcher: '^Bash$' },
    { id: 'd', event: 'PreToolUse', matcher: '^Read$' },
    { id: 'e', event: 'PreToolUse', matcher: '^mcp__.*spawn_task$' },
    { id: 'f', event: 'SessionStart', group: 'rules' },
    { id: 'g', event: 'SessionStart', group: 'start', matcher: '^(compact|clear)$' },
    { id: 'h', event: 'SessionStart', group: 'start' },
    { id: 'i', event: 'SessionStart' },
  ];
  const ids = (rs) => rs.map((r) => r.id);
  assert.deepEqual(ids(selectHandlers(rows, 'PreToolUse', { tool_name: 'Bash' })), ['a', 'b']);
  assert.deepEqual(ids(selectHandlers(rows, 'PreToolUse', { tool_name: 'Monitor' })), ['a', 'b'], 'Bash matcher also takes Monitor');
  assert.deepEqual(ids(selectHandlers(rows, 'PreToolUse', { tool_name: 'Read' })), ['b', 'd']);
  assert.deepEqual(ids(selectHandlers(rows, 'PreToolUse', { tool_name: 'mcp__ccd_session__spawn_task' })), ['b', 'e']);
  assert.deepEqual(ids(selectHandlers(rows, 'PostToolUse', { tool_name: 'Bash' })), ['c']);
  assert.deepEqual(ids(selectHandlers(rows, 'SessionStart', { source: 'startup' }, { group: 'start' })), ['h']);
  assert.deepEqual(ids(selectHandlers(rows, 'SessionStart', { source: 'clear' }, { group: 'start' })), ['g', 'h']);
  assert.deepEqual(ids(selectHandlers(rows, 'SessionStart', { source: 'startup' }, { group: 'rules' })), ['f']);
  assert.deepEqual(ids(selectHandlers(rows, 'SessionStart', { source: 'startup' })), ['f', 'h', 'i'], 'no group asked: group not considered');
  assert.deepEqual(selectHandlers(rows, 'Stop', {}), []);
  assert.deepEqual(selectHandlers(undefined, 'Stop', {}), []);
});
