// Token bleed guard, phase 2: the new-file tripwire (hooks/scope-tripwire.mjs) and the brief
// matching helpers (hooks/lib/brief-match.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, decisionOf, readJsonl } from './helpers.mjs';
import { briefSketch, sketchSimilarity, briefBody, firstUserText } from '../hooks/lib/brief-match.mjs';
import { LOOKUP_DENY_REASON, WRITER_DENY_REASON, LOOKUP_WARN_NOTE, WRITER_WARN_NOTE, WRITER_WARN_THIRD_NOTE, isNamedOrExempt, isTempFile } from '../hooks/lib/scope-tripwire.mjs';
import { hooksConfig } from './lib/registrations.mjs';

// --- Fixtures -------------------------------------------------------------------------

const SID = 'lead-sess-1';

// A helper's transcript at the real layout: <project>/<session>/subagents/agent-<id>.jsonl,
// the brief as its first user message.
function helperTranscript(dir, brief, agentId, sid = SID) {
  const proj = join(dir, 'projects', 'p');
  const sub = join(proj, sid, 'subagents');
  mkdirSync(sub, { recursive: true });
  const f = join(sub, `agent-${agentId}.jsonl`);
  writeFileSync(f, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: brief }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } }),
  ].join('\n') + '\n');
  return { lead: join(proj, `${sid}.jsonl`), file: f };
}

function writeFile(dir, agentId, brief, filePath, extra = {}, env = {}) {
  const { lead } = helperTranscript(dir, brief, agentId);
  return runHook('hooks/scope-tripwire.mjs', {
    session_id: SID, agent_id: agentId, agent_type: 'agent-companion:ac-sonnet-high', transcript_path: lead,
    cwd: dir, tool_name: 'Write', tool_input: { file_path: filePath, content: 'x' }, ...extra,
  }, { env });
}

// --- Tripwire -------------------------------------------------------------------------

const LOOKUP_BRIEF = 'TYPE: research\nROLE: lookup\n\nFind out how the rate limiter in the gateway decides to reject a request and report the rule in three sentences. Read src/gateway/limiter.ts and its tests only.';
const WRITER_BRIEF = 'TYPE: bounded-feature\nROLE: writer\n\nAdd a --dry-run flag to scripts/prune.mjs and cover it in tests/prune.test.mjs. Write notes to notes/prune-dry-run.md.';

test('tripwire: a lookup helper is denied at its first unrequested new file, with the approved reason', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const r = writeFile(dir, 'a1', LOOKUP_BRIEF, join(dir, 'scripts', 'probe.mjs'));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(decisionOf(r.json), 'deny');
    assert.equal(r.json.hookSpecificOutput.permissionDecisionReason, 'Your brief asks for no new files: report the proposal instead.');
    assert.equal(LOOKUP_DENY_REASON, 'Your brief asks for no new files: report the proposal instead.');
    assert.equal(readJsonl(join(stateDir, 'telemetry', 'denials.jsonl'))[0].rule, 'lookup');
    // The same file again is still denied (a retry does not reset the count).
    assert.equal(decisionOf(writeFile(dir, 'a1', LOOKUP_BRIEF, join(dir, 'scripts', 'probe.mjs')).json), 'deny');
  } finally { cleanup(); }
});

test('tripwire: never counted - a file the brief names, the detail and handoff files, an existing file, scratchpad, the lead', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const brief = `${LOOKUP_BRIEF}\nWrite the answer to out/limiter-answer.md.`;
    const pass = (fp, extra) => assert.equal(decisionOf(writeFile(dir, 'a2', brief, fp, extra).json), null, fp);
    pass(join(dir, 'out', 'limiter-answer.md'));          // the requested output, by path
    pass(join(dir, 'elsewhere', 'limiter-answer.md'));    // ... or by name
    pass(join(dir, 'limiter-detail.md'));                 // <task>-detail.md
    pass(join(dir, 'limiter-handoff.md'));                // handoff file the context notice asks for
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'existing.ts'), 'x');
    pass(join(dir, 'src', 'existing.ts'));                // an overwrite is not a new file
    pass(join(dir, 'tmp', 'scratch.txt'), { scratchpad_dir: join(dir, 'tmp') });
    // The lead's own Write carries no agent_id.
    const lead = runHook('hooks/scope-tripwire.mjs', {
      session_id: SID, cwd: dir, tool_name: 'Write', tool_input: { file_path: join(dir, 'a-new-file.mjs'), content: 'x' },
    });
    assert.equal(decisionOf(lead.json), null);
    // A brief that names a directory covers files under it.
    const dirBrief = `${LOOKUP_BRIEF}\nPut the output under reports/out/.`;
    assert.equal(decisionOf(writeFile(dir, 'a3', dirBrief, join(dir, 'reports', 'out', 'x.md')).json), null);
    // Naming a file in a directory is not naming the directory.
    assert.equal(decisionOf(writeFile(dir, 'a4', LOOKUP_BRIEF, join(dir, 'src', 'gateway', 'probe.mjs')).json), 'deny');
    assert.equal(decisionOf(writeFile(dir, 'a5', WRITER_BRIEF, join(dir, 'scripts', 'extra-a.mjs')).json), null);
    writeFile(dir, 'a5', WRITER_BRIEF, join(dir, 'scripts', 'extra-b.mjs'));
    writeFile(dir, 'a5', WRITER_BRIEF, join(dir, 'scripts', 'extra-c.mjs'));
    assert.equal(decisionOf(writeFile(dir, 'a5', WRITER_BRIEF, join(dir, 'scripts', 'extra-d.mjs')).json), 'deny');
  } finally { cleanup(); }
});

test('tripwire: a temporary file outside the working tree is never counted; a real out-of-scope one still is', () => {
  const { dir, cleanup } = makeFixture();
  const other = makeFixture();
  try {
    const go = (agent, path, extra) => decisionOf(writeFile(dir, agent, LOOKUP_BRIEF, path, extra).json);
    assert.equal(go('t1', join(other.dir, 'probe.mjs')), null, 'under the OS temp dir');
    // The working tree is itself under temp here, so its own files stay counted.
    assert.equal(go('t2', join(dir, 'scripts', 'probe.mjs')), 'deny');
  } finally { cleanup(); other.cleanup(); }
});

test('isTempFile: Windows paths ignore case and separator; a look-alike prefix and a root temp value are not temp', () => {
  const o = { platform: 'win32', tmp: 'C:\\Box\\Data\\Temp', env: { TEMP: 'D:\\tmp\\', TMP: 'E:/' }, claude: 'C:/Box/.claude', cwd: 'C:/work/repo', sessionId: 's1' };
  for (const f of [
    'C:\\Box\\Data\\Temp\\a.txt', 'c:/box/data/temp/x/a.txt', 'C:/Box\\Data/TEMP\\a.txt',
    'D:/tmp/a.txt', 'C:\\Box\\.claude\\tasks\\s1\\1.json',
  ]) assert.equal(isTempFile(f, o), true, f);
  for (const f of [
    'C:/Box/Data/Temporary/a.txt', 'C:/Box/Data/Temp-old/a.txt', 'D:/tmp2/a.txt', 'E:/work/a.txt',
    'C:/Box/Data/Temp/../Programs/a.txt', 'C:/Box/.claude/tasks/s2/1.json', 'C:/work/repo/src/a.txt',
  ]) assert.equal(isTempFile(f, o), false, f);
});

test('isTempFile: POSIX paths are case sensitive; scratchpad and tasks folder count wherever they are', () => {
  const o = { platform: 'linux', tmp: '/tmp', env: { TEMP: '/var/scratch', TMP: '' }, claude: '/srv/u/.claude', cwd: '/srv/u/repo', scratchDir: '/srv/s/abc/scratchpad' };
  for (const f of ['/tmp/a', '/var/scratch/x/a', '/srv/s/abc/scratchpad/a', '/srv/s/abc/tasks/t1.output']) assert.equal(isTempFile(f, o), true, f);
  for (const f of ['/TMP/a', '/tmpfiles/a', '/var/scratch-2/a', '/srv/s/abc/tasks-old/a', '/srv/s/abc/other/a', '/srv/u/repo/a']) assert.equal(isTempFile(f, o), false, f);
  assert.equal(isTempFile('/etc/a', { ...o, tmp: '/', env: {}, scratchDir: '' }), false);
  // A project checked out under temp keeps its own files counted.
  assert.equal(isTempFile('/tmp/build/repo/a', { ...o, cwd: '/tmp/build/repo' }), false);
  assert.equal(isTempFile('/tmp/elsewhere/a', { ...o, cwd: '/tmp/build/repo' }), true);
});

test('isTempFile: a checkout under temp counts its own files above the working directory and through a linked path', () => {
  const h = makeFixture();
  try {
    const repo = join(h.dir, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'src'));
    const link = join(h.dir, 'link');
    symlinkSync(repo, link, 'junction');
    const o = { tmp: h.dir, env: {}, cwd: join(repo, 'src') };
    assert.equal(isTempFile(join(repo, 'lib', 'a'), o), false, 'git root above the working directory');
    assert.equal(isTempFile(join(repo, 'lib', 'a'), { ...o, cwd: join(link, 'src') }), false, 'folder reached through a link');
    assert.equal(isTempFile(join(link, 'lib', 'a'), o), false, 'file reached through a link');
    assert.equal(isTempFile(join(h.dir, 'elsewhere', 'a'), o), true);
  } finally { h.cleanup(); }
});

test('tripwire: a brief path written as a glob or <placeholder> names the files it covers', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const brief = `${LOOKUP_BRIEF}\nTests go in \`tests/knowledge-replay*.test.mjs\`; commands in scripts/lib/knowledge-cmds/<your commands>.mjs. Also docs/**/*.md.`;
    const verdict = (id, fp) => decisionOf(writeFile(dir, id, brief, join(dir, ...fp.split('/'))).json);
    assert.equal(verdict('g1', 'tests/knowledge-replay.test.mjs'), null);
    assert.equal(verdict('g2', 'tests/knowledge-replay-extra.test.mjs'), null);
    assert.equal(verdict('g3', 'scripts/lib/knowledge-cmds/lint.mjs'), null);
    assert.equal(verdict('g4', 'docs/a/b/c.md'), null);
    // Outside the pattern's directory, or without the written extension, still counts.
    assert.equal(verdict('g5', 'other/knowledge-replay.test.mjs'), 'deny');
    assert.equal(verdict('g6', 'scripts/lib/other/lint.mjs'), 'deny');
    assert.equal(verdict('g7', 'scripts/lib/knowledge-cmds/lint.txt'), 'deny');
    assert.equal(verdict('g8', 'scripts/lib/knowledge-cmds/sub/lint.mjs'), 'deny');
    // A bare * or ** names nothing.
    const bare = `${LOOKUP_BRIEF}\nTouch * and ** and \`*\` only.`;
    assert.equal(decisionOf(writeFile(dir, 'g9', bare, join(dir, 'scripts', 'x.mjs')).json), 'deny');
  } finally { cleanup(); }
});

test('tripwire: bold words and prose are never patterns; patterns are anchored to the working directory or repo root', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const d = dir.replace(/\\/g, '/');
    const ex = (brief, rel, cwd = dir) => isNamedOrExempt(join(cwd, ...rel.split('/')), cwd, brief);
    // g10: markdown bold is emphasis, not a wildcard
    assert.equal(ex('**Note** write only out/result.txt', 'src/notes/x.mjs'), false);
    assert.equal(ex('**src** is off limits', 'src/a.mjs'), false);
    assert.equal(ex('**Check 8, scope-tripwire.** the helper', 'lib/scope-tripwire.new.mjs'), false);
    assert.equal(ex('see **check** and *emphasis* here', 'tools/pre-check.mjs'), false);
    // g11: prose with a star and no separator or extension
    assert.equal(ex('the 2*3 grid', 'src/2x3'), false);
    // g12: a relative pattern is not a suffix match: same name in another directory or outside the repo is not named
    assert.equal(ex('Tests in tests/*.test.mjs', 'tests/a.test.mjs'), true);
    assert.equal(ex('Tests in tests/*.test.mjs', 'vendor/pkg/tests/a.test.mjs'), false);
    assert.equal(isNamedOrExempt('C:/other/tests/a.test.mjs', dir, 'Tests in tests/*.test.mjs'), false);
    // g13: no separator: "*.mjs" and "<name>.mjs" cover the top level only; a stem with a literal covers any depth below cwd
    assert.equal(ex('do not touch any *.mjs', 'z.mjs'), true);
    assert.equal(ex('do not touch any *.mjs', 'a/b/c/z.mjs'), false);
    assert.equal(ex('files named <name>.mjs', 'a/b/c/z.mjs'), false);
    assert.equal(ex('files named replay-*.test.mjs', 'tests/replay-x.test.mjs'), true);
    assert.equal(ex('files named replay-*.test.mjs', '../elsewhere/replay-x.test.mjs'), false);
    // g14: an absolute pattern covers its own directory only
    assert.equal(isNamedOrExempt(`${d}/out/a.md`, dir, `write ${d}/out/*.md`), true);
    assert.equal(isNamedOrExempt(`${d}/out/sub/a.md`, dir, `write ${d}/out/*.md`), false);
    assert.equal(isNamedOrExempt(`${d}/other/a.md`, dir, `write ${d}/out/*.md`), false);
    // g15: from a subdirectory, a repo-root-relative pattern still names the file
    mkdirSync(join(dir, '.git'), { recursive: true });
    mkdirSync(join(dir, 'pkg'), { recursive: true });
    assert.equal(isNamedOrExempt(join(dir, 'docs', 'a', 'b.md'), join(dir, 'pkg'), 'write docs/**/*.md'), true);
    assert.equal(isNamedOrExempt(join(dir, 'pkg', 'docs', 'b.md'), join(dir, 'pkg'), 'write docs/**/*.md'), true);
    assert.equal(isNamedOrExempt(join(dir, 'x', 'docs', 'b.md'), join(dir, 'pkg'), 'write docs/**/*.md'), false);
  } finally { cleanup(); }
});

test('tripwire: lookup kinds are research, lookup, survey, explore and verify; a brief without TYPE or ROLE, or a review, is never counted', () => {
  const { dir, cleanup } = makeFixture();
  try {
    let n = 0;
    for (const t of ['research', 'lookup', 'survey', 'explore', 'verify']) {
      n += 1;
      assert.equal(decisionOf(writeFile(dir, `k${n}`, `TYPE: ${t}\n\nlook at the thing`, join(dir, `new${n}.mjs`)).json), 'deny', t);
    }
    assert.equal(decisionOf(writeFile(dir, 'n1', 'look at the thing', join(dir, 'u1.mjs')).json), null);
    assert.equal(decisionOf(writeFile(dir, 'n2', 'TYPE: code-review\nROLE: reviewer\n\nreview it', join(dir, 'u2.mjs')).json), null);
    assert.equal(decisionOf(writeFile(dir, 'n3', 'ROLE: lookup\n\nlook at the thing', join(dir, 'u3.mjs')).json), 'deny'); // ROLE alone selects the kind
  } finally { cleanup(); }
});

test('tripwire: a writer gets one note at the third unrequested new file and is denied from the fourth', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const w = (name) => writeFile(dir, 'w1', WRITER_BRIEF, join(dir, 'src', name));
    assert.equal(decisionOf(w('one.mjs').json), null);
    assert.equal(decisionOf(w('two.mjs').json), null);
    // A file the brief names does not count toward the three.
    assert.equal(decisionOf(writeFile(dir, 'w1', WRITER_BRIEF, join(dir, 'tests', 'prune.test.mjs')).json), null);
    const third = w('three.mjs');
    assert.equal(decisionOf(third.json), 'proceed');
    assert.match(third.json.hookSpecificOutput.additionalContext, /third new file/);
    const fourth = w('four.mjs');
    assert.equal(decisionOf(fourth.json), 'deny');
    assert.equal(fourth.json.hookSpecificOutput.permissionDecisionReason, 'Check in with the lead before building more beyond the brief.');
    assert.equal(WRITER_DENY_REASON, 'Check in with the lead before building more beyond the brief.');
    assert.equal(decisionOf(w('five.mjs').json), 'deny');
    // Another helper starts its own count.
    assert.equal(decisionOf(writeFile(dir, 'w2', WRITER_BRIEF, join(dir, 'src', 'one.mjs')).json), null);
  } finally { cleanup(); }
});

test('tripwire: thresholds are options; scope_tripwire off counts nothing', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const env = { CLAUDE_PLUGIN_OPTION_SCOPE_TRIPWIRE_WRITER_NOTE: '2', CLAUDE_PLUGIN_OPTION_SCOPE_TRIPWIRE_WRITER_DENY: '3', CLAUDE_PLUGIN_OPTION_SCOPE_TRIPWIRE_LOOKUP_DENY: '2' };
    const w = (name) => writeFile(dir, 'o1', WRITER_BRIEF, join(dir, name), {}, env);
    assert.equal(decisionOf(w('a.mjs').json), null);
    assert.equal(decisionOf(w('b.mjs').json), 'proceed'); // note at the second
    assert.equal(decisionOf(w('c.mjs').json), 'deny');    // denied at the third
    assert.equal(decisionOf(writeFile(dir, 'o2', LOOKUP_BRIEF, join(dir, 'x.mjs'), {}, env).json), null);
    assert.equal(decisionOf(writeFile(dir, 'o2', LOOKUP_BRIEF, join(dir, 'y.mjs'), {}, env).json), 'deny');
    const off = writeFile(dir, 'o3', LOOKUP_BRIEF, join(dir, 'z.mjs'), {}, { CLAUDE_PLUGIN_OPTION_SCOPE_TRIPWIRE: 'false' });
    assert.equal(decisionOf(off.json), null);
  } finally { cleanup(); }
});

test('tripwire: warn mode lets the write through with a note; the default and an unknown value still refuse', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const env = { CLAUDE_PLUGIN_OPTION_SCOPE_TRIPWIRE_MODE: 'warn' };
    const note = (r) => {
      assert.equal(r.status, 0, r.stderr);
      assert.equal(decisionOf(r.json), 'proceed');
      assert.equal(r.json.hookSpecificOutput.permissionDecision, undefined);
      return r.json.hookSpecificOutput.additionalContext;
    };
    assert.equal(note(writeFile(dir, 'm1', LOOKUP_BRIEF, join(dir, 'probe.mjs'), {}, env)), LOOKUP_WARN_NOTE);
    const w = (name) => writeFile(dir, 'm2', WRITER_BRIEF, join(dir, name), {}, env);
    assert.equal(decisionOf(w('a.mjs').json), null);
    assert.equal(decisionOf(w('b.mjs').json), null);
    assert.equal(note(w('c.mjs')), WRITER_WARN_THIRD_NOTE);
    assert.equal(note(w('d.mjs')), WRITER_WARN_NOTE);
    assert.equal(note(w('six.mjs')), WRITER_WARN_NOTE);
    assert.equal(decisionOf(writeFile(dir, 'm3', LOOKUP_BRIEF, join(dir, 'probe.mjs')).json), 'deny');
    const other = { CLAUDE_PLUGIN_OPTION_SCOPE_TRIPWIRE_MODE: 'quiet' };
    assert.equal(decisionOf(writeFile(dir, 'm4', LOOKUP_BRIEF, join(dir, 'probe.mjs'), {}, other).json), 'deny');
  } finally { cleanup(); }
});

test('tripwire: fails open on an unreadable transcript, a missing file_path, an Edit', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const noTranscript = runHook('hooks/scope-tripwire.mjs', {
      session_id: 'nope', agent_id: 'zz', cwd: dir, tool_name: 'Write', tool_input: { file_path: join(dir, 'n.mjs'), content: 'x' },
    });
    assert.equal(decisionOf(noTranscript.json), null);
    assert.equal(decisionOf(writeFile(dir, 'e1', LOOKUP_BRIEF, undefined).json), null);
    assert.equal(decisionOf(writeFile(dir, 'e2', LOOKUP_BRIEF, join(dir, 'n.mjs'), { tool_name: 'Edit' }).json), null);
  } finally { cleanup(); }
});

test('tripwire: the plugin\'s appended clauses do not name files (the brief proper does)', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const appended = `${LOOKUP_BRIEF}\n\n[agent-companion: scope] Create no new files beyond the requested output and the <task>-detail.md detail file.\n[agent-companion: reporting contract] ... probe.mjs ...`;
    assert.equal(decisionOf(writeFile(dir, 'c1', appended, join(dir, 'probe.mjs')).json), 'deny');
  } finally { cleanup(); }
});

test('hooks.json registers the tripwire on Write only', () => {
  const hooks = hooksConfig();
  const e = hooks.hooks.PreToolUse.find((x) => x.hooks.some((h) => h.args.join(' ').includes('scope-tripwire.mjs')));
  assert.ok(e);
  assert.equal(e.matcher, '^Write$');
});

// --- Brief matching -------------------------------------------------------------------

// Three distinct tasks of one TYPE that share the usual acceptance boilerplate, and a re-send of the first.
const ACCEPT = 'Acceptance: tests for the change, a CHANGELOG line, the README row, version bump, CI green, fast-forward main through the normal flow. Do not touch the unrelated modules. Budget: about 60 tool calls; near it, write a handoff file and report partial.';
const BRIEF_A = `TYPE: bounded-feature\nROLE: writer\n\nThe upload client in src/net/uploader.ts gives up on the first network error. Add retry with exponential backoff (base 200 ms, factor 2, at most 5 attempts, jitter up to 20 percent) for connection resets and 502, 503 and 504 responses only; a 4xx must never be retried. Expose the attempt count in the returned result and log each retry at debug level through the existing logger. Cover the schedule, the 4xx case and the give-up case in tests/uploader.retry.test.mjs with a fake clock. ${ACCEPT}`;
const BRIEF_B = `TYPE: bounded-feature\nROLE: writer\n\nThe export command in scripts/export-report.mjs writes a CSV with a hard-coded column order. Add a --columns option that takes a comma-separated list of column names, validates each against the known set, rejects an unknown name with exit code 2 and a message that lists the valid names, and keeps the current order when the option is absent. Update the usage text and add three cases to tests/export-report.test.mjs. ${ACCEPT}`;
const BRIEF_C = `TYPE: bounded-feature\nROLE: writer\n\nThe settings page component in web/src/SettingsPage.tsx re-renders the whole form on every keystroke. Move the draft values into a reducer, memoize the section components, and debounce the autosave call by 400 ms so only the last edit in a burst is sent. Keep the visible behaviour and the existing test ids unchanged, and add a test in web/src/SettingsPage.test.tsx that types five characters quickly and expects one save. ${ACCEPT}`;
const BRIEF_A_RESENT = `${BRIEF_A}\n\nA first attempt stopped partway. Start from what is on the branch, do not redo the finished parts, and finish the retry schedule and its tests.`;

test('briefSketch: re-sent brief scores high, distinct briefs of one type score low', () => {
  const [a, b, c, a2] = [BRIEF_A, BRIEF_B, BRIEF_C, BRIEF_A_RESENT].map(briefSketch);
  assert.ok(a && b && c && a2);
  for (const [x, y, label] of [[a, b, 'A/B'], [a, c, 'A/C'], [b, c, 'B/C']]) {
    assert.ok(sketchSimilarity(x, y) < 0.4, `${label} ${sketchSimilarity(x, y)}`);
  }
  assert.ok(sketchSimilarity(a, a2) > 0.8, String(sketchSimilarity(a, a2)));
  assert.equal(briefSketch('run the tests'), null); // too short to be told apart
  assert.equal(sketchSimilarity(null, a), 0);
});

test('briefBody drops the plugin\'s appended text and the declaration lines; firstUserText reads the brief', () => {
  const body = briefBody(`TYPE: research\nfind the thing in src/a.ts\n\n[agent-companion: scope] clause\nmore`);
  assert.ok(body.includes('src/a.ts') && !body.includes('clause') && !/TYPE/.test(body));
  const { dir, cleanup } = makeFixture();
  try {
    const { file } = helperTranscript(dir, 'hello brief', 'f1');
    assert.equal(firstUserText(file), 'hello brief');
    assert.equal(firstUserText(join(dir, 'missing.jsonl')), '');
  } finally { cleanup(); }
});
