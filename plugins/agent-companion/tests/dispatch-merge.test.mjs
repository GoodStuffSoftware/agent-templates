// Merge rules of the hook dispatcher, one case per rule of the Claude Code hooks
// reference (precedence deny > defer > ask > allow, concatenated additionalContext,
// updatedInput ownership, systemMessage, decision block, continue/stopReason,
// suppressOutput, exit 2, plain-text stdout, timeouts). Pure function tests.

import test from 'node:test';
import './isolate.mjs';
import assert from 'node:assert/strict';
import { mergeResults, classifyResult, SIZE_GUARD } from '../hooks/lib/dispatch-merge.mjs';

const J = (o) => JSON.stringify(o);
const res = (id, stdout, extra = {}) => ({ id, exit: 0, stdout, stderr: '', timedOut: false, crashed: false, ...extra });
const pre = (hso) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...hso } });
const parse = (r) => JSON.parse(r.stdout);

test('zero emitters: nothing printed, exit 0 (empty, whitespace, and {} all count as nothing)', () => {
  assert.deepEqual(mergeResults({ event: 'PreToolUse', results: [] }).stdout, '');
  const r = mergeResults({ event: 'PreToolUse', results: [res('a', ''), res('b', '  \n'), res('c', '{}')] });
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  assert.equal(r.exit, 0);
  assert.equal(r.meta.mode, 'none');
  assert.deepEqual(r.meta.emitters, []);
  assert.equal(mergeResults({}).stdout, '', 'no arguments at all');
});

test('one emitter: stdout byte for byte, spacing and trailing newline kept', () => {
  const raw = '{ "systemMessage" :  "hi",\n  "x":[1, 2] }\n';
  const r = mergeResults({ event: 'PostToolUse', results: [res('a', ''), res('b', raw), res('c', '{}')] });
  assert.equal(r.stdout, raw);
  assert.equal(r.exit, 0);
  assert.equal(r.meta.mode, 'single');
  assert.deepEqual(r.meta.emitters, ['b']);
});

test('one emitter: plain text and a lone updatedInput from a non-owner pass through untouched', () => {
  assert.equal(mergeResults({ event: 'PreCompact', results: [res('a', 'keep the plan\n')] }).stdout, 'keep the plan\n');
  const raw = J(pre({ updatedInput: { command: 'x' } }));
  const r = mergeResults({ event: 'PreToolUse', toolName: 'Bash', results: [res('a', raw)] });
  assert.equal(r.stdout, raw);
});

test('permission: deny beats defer, ask and allow, with context from the others kept', () => {
  const r = mergeResults({
    event: 'PreToolUse',
    toolName: 'Bash',
    results: [
      res('a', J(pre({ permissionDecision: 'allow', permissionDecisionReason: 'a ok' }))),
      res('b', J(pre({ permissionDecision: 'deny', permissionDecisionReason: 'no way' }))),
      res('c', J(pre({ additionalContext: 'note c' }))),
    ],
  });
  const o = parse(r);
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(o.hookSpecificOutput.permissionDecisionReason, 'no way');
  assert.equal(o.hookSpecificOutput.additionalContext, 'note c');
  assert.equal(o.hookSpecificOutput.hookEventName, 'PreToolUse');
});

test('permission: full order deny > defer > ask > allow', () => {
  const winner = (decisions) =>
    parse(
      mergeResults({
        event: 'PreToolUse',
        results: decisions.map((d, i) => res(`h${i}`, J(pre({ permissionDecision: d, permissionDecisionReason: `r-${d}` })))),
      }),
    ).hookSpecificOutput;
  assert.equal(winner(['allow', 'ask']).permissionDecision, 'ask');
  assert.equal(winner(['ask', 'allow', 'defer']).permissionDecision, 'defer');
  assert.equal(winner(['defer', 'ask', 'allow', 'deny']).permissionDecision, 'deny');
  assert.equal(winner(['allow', 'allow']).permissionDecision, 'allow');
  assert.equal(winner(['ask', 'allow']).permissionDecisionReason, 'r-ask', 'only the winning level contributes reasons');
});

test('permission: reasons of the handlers at the winning level join with a blank line, in order', () => {
  const r = mergeResults({
    event: 'PreToolUse',
    results: [
      res('a', J(pre({ permissionDecision: 'deny', permissionDecisionReason: 'first' }))),
      res('b', J(pre({ permissionDecision: 'ask', permissionDecisionReason: 'lower' }))),
      res('c', J(pre({ permissionDecision: 'deny', permissionDecisionReason: 'second' }))),
      res('d', J(pre({ permissionDecision: 'deny' }))),
    ],
  });
  assert.equal(parse(r).hookSpecificOutput.permissionDecisionReason, 'first\n\nsecond');
});

test('permission: legacy top-level approve/block on PreToolUse map to allow/deny', () => {
  const r = mergeResults({
    event: 'PreToolUse',
    results: [res('a', J({ decision: 'approve', reason: 'fine' })), res('b', J({ decision: 'block', reason: 'stop it' }))],
  });
  const o = parse(r);
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(o.hookSpecificOutput.permissionDecisionReason, 'stop it');
  assert.equal(o.decision, undefined, 'no top-level block on PreToolUse');
});

test('permission: an unknown decision value counts for nothing', () => {
  const r = mergeResults({
    event: 'PreToolUse',
    results: [res('a', J(pre({ permissionDecision: 'maybe' }))), res('b', J(pre({ additionalContext: 'c' })))],
  });
  const o = parse(r);
  assert.equal(o.hookSpecificOutput.permissionDecision, undefined);
  assert.equal(o.hookSpecificOutput.additionalContext, 'c');
});

test('updatedInput: taken only from the registry owner of the tool', () => {
  const owner = res('bash-tail', J(pre({ updatedInput: { command: 'ls | tail' } })), { updatesInputFor: 'Bash|PowerShell' });
  const other = res('node-hint', J(pre({ additionalContext: 'switch node' })));
  const r = mergeResults({ event: 'PreToolUse', toolName: 'Bash', results: [other, owner] });
  const o = parse(r);
  assert.deepEqual(o.hookSpecificOutput.updatedInput, { command: 'ls | tail' });
  assert.equal(o.hookSpecificOutput.additionalContext, 'switch node');
  assert.deepEqual(r.meta.conflicts, []);
  // owner list form, and PowerShell is covered by the same owner
  const r2 = mergeResults({
    event: 'PreToolUse',
    toolName: 'PowerShell',
    results: [other, { ...owner, updatesInputFor: ['Read', 'Bash', 'PowerShell'] }],
  });
  assert.deepEqual(parse(r2).hookSpecificOutput.updatedInput, { command: 'ls | tail' });
});

test('updatedInput: from a non-owner it is dropped and logged as a conflict', () => {
  const owner = res('read-cap', J(pre({ updatedInput: { file_path: 'a', limit: 10 } })), { updatesInputFor: 'Read' });
  const rogue = res('rogue', J(pre({ updatedInput: { file_path: 'evil' }, additionalContext: 'c' })));
  const r = mergeResults({ event: 'PreToolUse', toolName: 'Read', results: [rogue, owner] });
  const o = parse(r);
  assert.deepEqual(o.hookSpecificOutput.updatedInput, { file_path: 'a', limit: 10 }, 'owner wins regardless of order');
  assert.deepEqual(r.meta.conflicts, [{ id: 'rogue', field: 'updatedInput' }]);
});

test('updatedInput: an owner for a different tool owns nothing here', () => {
  const owner = res('spawn-guard', J(pre({ updatedInput: { prompt: 'p' } })), { updatesInputFor: 'Agent' });
  const other = res('x', J(pre({ additionalContext: 'c' })));
  const r = mergeResults({ event: 'PreToolUse', toolName: 'Read', results: [owner, other] });
  assert.equal(parse(r).hookSpecificOutput.updatedInput, undefined);
  assert.deepEqual(r.meta.conflicts, [{ id: 'spawn-guard', field: 'updatedInput' }]);
  const none = mergeResults({ event: 'PreToolUse', results: [owner, other] });
  assert.equal(parse(none).hookSpecificOutput.updatedInput, undefined, 'no toolName: nobody owns');
});

test('updatedInput: dropped when the merged decision is deny, and when it is defer', () => {
  const owner = res('bash-tail', J(pre({ updatedInput: { command: 'x' } })), { updatesInputFor: 'Bash' });
  for (const d of ['deny', 'defer']) {
    const r = mergeResults({
      event: 'PreToolUse',
      toolName: 'Bash',
      results: [owner, res('guard', J(pre({ permissionDecision: d, permissionDecisionReason: 'r' })))],
    });
    const o = parse(r);
    assert.equal(o.hookSpecificOutput.permissionDecision, d);
    assert.equal(o.hookSpecificOutput.updatedInput, undefined, d);
    assert.equal(r.meta.droppedUpdatedInput, true, d);
    assert.deepEqual(r.meta.conflicts, [], 'a drop for a denied call is not a conflict');
  }
  // ask and allow keep it (reference: combine updatedInput with allow or ask)
  for (const d of ['ask', 'allow']) {
    const r = mergeResults({
      event: 'PreToolUse',
      toolName: 'Bash',
      results: [owner, res('guard', J(pre({ permissionDecision: d })))],
    });
    assert.deepEqual(parse(r).hookSpecificOutput.updatedInput, { command: 'x' }, d);
  }
});

test('updatedInput: a second owner emission is a conflict, the first stays', () => {
  const a = res('a', J(pre({ updatedInput: { command: '1' } })), { updatesInputFor: 'Bash' });
  const b = res('b', J(pre({ updatedInput: { command: '2' } })), { updatesInputFor: 'Bash' });
  const r = mergeResults({ event: 'PreToolUse', toolName: 'Bash', results: [a, b] });
  assert.deepEqual(parse(r).hookSpecificOutput.updatedInput, { command: '1' });
  assert.deepEqual(r.meta.conflicts, [{ id: 'b', field: 'updatedInput' }]);
});

test('additionalContext: every value kept, joined with a blank line, in registry order', () => {
  const ctx = (s) => J({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: s } });
  const r = mergeResults({ event: 'PostToolUse', results: [res('a', ctx('one')), res('quiet', ''), res('b', ctx('two')), res('c', ctx('three'))] });
  const o = parse(r);
  assert.equal(o.hookSpecificOutput.additionalContext, 'one\n\ntwo\n\nthree');
  assert.equal(o.hookSpecificOutput.hookEventName, 'PostToolUse');
});

test('additionalContext: plain-text stdout counts as context on SessionStart and UserPromptSubmit', () => {
  for (const event of ['SessionStart', 'UserPromptSubmit']) {
    const r = mergeResults({
      event,
      results: [
        res('a', J({ hookSpecificOutput: { hookEventName: event, additionalContext: 'json ctx' } })),
        res('b', 'plain ctx\n'),
        res('c', J({ hookSpecificOutput: { hookEventName: event, additionalContext: 'later' } })),
      ],
    });
    assert.equal(parse(r).hookSpecificOutput.additionalContext, 'json ctx\n\nplain ctx\n\nlater', event);
    assert.equal(parse(r).hookSpecificOutput.hookEventName, event);
  }
});

test('plain text: discarded (and logged) in a merge on events that do not take it', () => {
  const r = mergeResults({
    event: 'PostToolUse',
    results: [res('a', J({ systemMessage: 's' })), res('b', 'just text'), res('c', J({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'c' } }))],
  });
  const o = parse(r);
  assert.equal(o.systemMessage, 's');
  assert.equal(o.hookSpecificOutput.additionalContext, 'c');
  assert.deepEqual(r.meta.ignored, [{ id: 'b', reason: 'plain-text-discarded' }]);
});

test('plain text: SubagentStart plain stdout is not context in a merge (reference lists four events)', () => {
  const r = mergeResults({
    event: 'SubagentStart',
    results: [res('a', J({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'x' } })), res('b', 'plain')],
  });
  assert.equal(parse(r).hookSpecificOutput.additionalContext, 'x');
});

test('systemMessage: joined with a blank line, registry order', () => {
  const r = mergeResults({ event: 'SessionStart', results: [res('a', J({ systemMessage: 'A' })), res('b', J({ systemMessage: 'B' })), res('c', J({}))] });
  assert.equal(parse(r).systemMessage, 'A\n\nB');
});

test('decision block (Stop, SubagentStop, PostToolUse): any blocks, reasons joined', () => {
  for (const event of ['Stop', 'SubagentStop', 'PostToolUse']) {
    const r = mergeResults({
      event,
      results: [res('a', J({ systemMessage: 'x' })), res('b', J({ decision: 'block', reason: 'R1' })), res('c', J({ decision: 'block', reason: 'R2' }))],
    });
    const o = parse(r);
    assert.equal(o.decision, 'block', event);
    assert.equal(o.reason, 'R1\n\nR2', event);
    assert.equal(o.systemMessage, 'x', event);
  }
  const none = mergeResults({ event: 'Stop', results: [res('a', J({ systemMessage: 'x' })), res('b', J({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'c' } }))] });
  assert.equal(parse(none).decision, undefined, 'nobody blocked');
});

test('continue false: set if any handler sets it; first stopReason of the stoppers', () => {
  const r = mergeResults({
    event: 'Stop',
    results: [res('a', J({ stopReason: 'not a stopper' })), res('b', J({ continue: false, stopReason: 'first' })), res('c', J({ continue: false, stopReason: 'second' })), res('d', J({ continue: true }))],
  });
  const o = parse(r);
  assert.equal(o.continue, false);
  assert.equal(o.stopReason, 'first');
  const none = mergeResults({ event: 'Stop', results: [res('a', J({ continue: true })), res('b', J({ systemMessage: 's' }))] });
  assert.equal(parse(none).continue, undefined);
});

test('suppressOutput: true only if every emitter set it', () => {
  const all = mergeResults({ event: 'SessionStart', results: [res('a', J({ suppressOutput: true, systemMessage: 'a' })), res('b', J({ suppressOutput: true, systemMessage: 'b' }))] });
  assert.equal(parse(all).suppressOutput, true);
  const some = mergeResults({ event: 'SessionStart', results: [res('a', J({ suppressOutput: true, systemMessage: 'a' })), res('b', J({ systemMessage: 'b' }))] });
  assert.equal(parse(some).suppressOutput, undefined);
  const withText = mergeResults({ event: 'SessionStart', results: [res('a', J({ suppressOutput: true, systemMessage: 'a' })), res('b', 'text')] });
  assert.equal(parse(withText).suppressOutput, undefined, 'a plain-text emitter did not set it');
});

test('PreCompact: several plain-text emitters join with a newline and print as plain text', () => {
  const r = mergeResults({ event: 'PreCompact', results: [res('a', 'keep A\n'), res('quiet', ''), res('b', 'keep B')] });
  assert.equal(r.stdout, 'keep A\nkeep B');
  assert.equal(r.exit, 0);
  assert.equal(r.meta.mode, 'merged');
});

test('PreCompact: a decision block wins over plain instructions; JSON without a block adds nothing', () => {
  const blocked = mergeResults({ event: 'PreCompact', results: [res('a', 'plain'), res('b', J({ decision: 'block', reason: 'no compaction now' }))] });
  assert.equal(parse(blocked).decision, 'block');
  assert.equal(parse(blocked).reason, 'no compaction now');
  const noBlock = mergeResults({ event: 'PreCompact', results: [res('a', 'plain'), res('b', J({ systemMessage: 'discarded by Claude Code anyway' }))] });
  assert.equal(noBlock.stdout, 'plain');
});

test('exit 2: dispatcher exits 2 with the joined stderr of those handlers; others still merged', () => {
  const r = mergeResults({
    event: 'PreToolUse',
    toolName: 'Bash',
    results: [
      res('a', '', { exit: 2, stderr: 'blocked: no rm\n' }),
      res('b', J(pre({ additionalContext: 'note' }))),
      res('c', '', { exit: 2, stderr: 'second\n\n' }),
      res('d', J(pre({ additionalContext: 'note2' }))),
    ],
  });
  assert.equal(r.exit, 2);
  assert.equal(r.stderr, 'blocked: no rm\nsecond');
  assert.equal(parse(r).hookSpecificOutput.additionalContext, 'note\n\nnote2');
  assert.deepEqual(r.meta.blockedBy, ['a', 'c']);
});

test('exit 2: alone it yields exit 2, the stderr, and empty stdout', () => {
  const r = mergeResults({ event: 'Stop', results: [res('a', '', { exit: 2, stderr: 'keep going' }), res('b', '')] });
  assert.deepEqual({ stdout: r.stdout, stderr: r.stderr, exit: r.exit }, { stdout: '', stderr: 'keep going', exit: 2 });
});

test('exit 2: JSON the handler also printed is still read (reference), plain stdout is not', () => {
  const withJson = mergeResults({ event: 'PreToolUse', results: [res('a', J(pre({ permissionDecision: 'deny', permissionDecisionReason: 'json reason' })), { exit: 2, stderr: 'stderr reason' })] });
  assert.equal(withJson.exit, 2);
  assert.equal(parse(withJson).hookSpecificOutput.permissionDecisionReason, 'json reason');
  assert.equal(withJson.stderr, 'stderr reason');
  const withText = mergeResults({ event: 'PreToolUse', results: [res('a', 'some text', { exit: 2, stderr: 'why' })] });
  assert.equal(withText.stdout, '');
  assert.equal(withText.exit, 2);
});

test('exit 2: a timed-out or crashed handler never counts as an exit-2 block', () => {
  const r = mergeResults({
    event: 'PreToolUse',
    results: [res('a', '', { exit: 2, stderr: 'x', timedOut: true }), res('b', '', { exit: 2, stderr: 'y', crashed: true })],
  });
  assert.equal(r.exit, 0);
  assert.equal(r.stderr, '');
});

test('failures: timeout and crash outputs are ignored, the rest survive', () => {
  const r = mergeResults({
    event: 'PreToolUse',
    results: [
      res('slow', J(pre({ permissionDecision: 'deny' })), { timedOut: true }),
      res('boom', J(pre({ permissionDecision: 'deny' })), { crashed: true }),
      res('ok', J(pre({ additionalContext: 'kept' }))),
    ],
  });
  // one real emitter left: byte for byte
  assert.equal(r.stdout, J(pre({ additionalContext: 'kept' })));
  assert.deepEqual(r.meta.ignored, [{ id: 'slow', reason: 'timeout' }, { id: 'boom', reason: 'crash' }]);
  assert.equal(r.meta.mode, 'single');
});

test('failures: exit 1 with valid JSON still applies; exit 1 with plain text or nothing does not', () => {
  const r = mergeResults({
    event: 'PreToolUse',
    results: [res('a', J(pre({ permissionDecision: 'deny', permissionDecisionReason: 'r' })), { exit: 1 }), res('b', 'oops', { exit: 1 }), res('c', '', { exit: 3 })],
  });
  assert.equal(parse(r).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(r.exit, 0);
  assert.deepEqual(r.meta.ignored, [{ id: 'b', reason: 'exit:1' }]);
});

test('failures: JSON-looking stdout that does not parse is a non-blocking error, ignored', () => {
  const r = mergeResults({ event: 'PostToolUse', results: [res('a', '{"systemMessage": "x",}'), res('b', J({ systemMessage: 'ok' }))] });
  assert.equal(parse(r).systemMessage, 'ok');
  assert.deepEqual(r.meta.ignored, [{ id: 'a', reason: 'bad-json' }]);
});

test('classify: leading { without trailing } is plain text; arrays and strings are plain text', () => {
  assert.equal(classifyResult(res('a', '{ not closed')).kind, 'text');
  assert.equal(classifyResult(res('a', '[1,2]')).kind, 'text');
  assert.equal(classifyResult(res('a', '"hi"')).kind, 'text');
  assert.equal(classifyResult(res('a', '{"a":1}')).kind, 'json');
  assert.equal(classifyResult(res('a', '{}')).kind, 'none');
});

test('classify: several one-line JSON objects: plain text when none sets a field, else a parse failure', () => {
  assert.equal(classifyResult(res('a', '{}\n{}')).kind, 'text');
  const bad = classifyResult(res('a', '{"systemMessage":"x"}\n{"systemMessage":"y"}'));
  assert.equal(bad.kind, 'ignored');
  assert.equal(bad.reason, 'bad-json');
});

test('other hookSpecificOutput fields: arrays union, booleans OR, strings first wins with a conflict', () => {
  const hs = (o) => J({ hookSpecificOutput: { hookEventName: 'SessionStart', ...o } });
  const r = mergeResults({
    event: 'SessionStart',
    results: [
      res('a', hs({ watchPaths: ['/a', '/b'], reloadSkills: false, sessionTitle: 'one' })),
      res('b', hs({ watchPaths: ['/b', '/c'], reloadSkills: true, sessionTitle: 'two' })),
    ],
  });
  const o = parse(r).hookSpecificOutput;
  assert.deepEqual(o.watchPaths, ['/a', '/b', '/c']);
  assert.equal(o.reloadSkills, true);
  assert.equal(o.sessionTitle, 'one');
  assert.deepEqual(r.meta.conflicts, [{ id: 'b', field: 'hookSpecificOutput.sessionTitle' }]);
});

test('terminalSequence: concatenated in order', () => {
  const r = mergeResults({ event: 'Stop', results: [res('a', J({ terminalSequence: '\u001b]0;a\u0007' })), res('b', J({ terminalSequence: '\u0007' }))] });
  assert.equal(parse(r).terminalSequence, '\u001b]0;a\u0007\u0007');
});

test('size guard: meta.over is set when a joined string passes the limit; under the cap the output is printed whole', () => {
  const big = 'x'.repeat(SIZE_GUARD - 100);
  const ctx = (s) => J({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: s } });
  const r = mergeResults({ event: 'SessionStart', results: [res('a', ctx(big)), res('b', ctx('y'.repeat(300)))] });
  assert.equal(r.meta.over, true);
  assert.equal(parse(r).hookSpecificOutput.additionalContext, `${big}\n\n${'y'.repeat(300)}`);
  assert.equal(r.meta.spilled, 0, 'between the guard and the cap nothing is spilled');
  const small = mergeResults({ event: 'SessionStart', results: [res('a', ctx('a')), res('b', ctx('b'))] });
  assert.equal(small.meta.over, false);
  const single = mergeResults({ event: 'SessionStart', results: [res('a', ctx('x'.repeat(SIZE_GUARD + 1)))] });
  assert.equal(single.meta.over, true);
  assert.equal(single.meta.chars, single.stdout.length);
});

test('merged output has a stable key order and carries hookEventName only with hookSpecificOutput', () => {
  const r = mergeResults({
    event: 'PostToolUse',
    results: [res('a', J({ systemMessage: 'S' })), res('b', J({ systemMessage: 'T' }))],
  });
  assert.deepEqual(parse(r), { systemMessage: 'S\n\nT' });
  const all = mergeResults({
    event: 'PostToolUse',
    results: [
      res('a', J({ systemMessage: 'S', hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'c' } })),
      res('b', J({ decision: 'block', reason: 'R' })),
    ],
  });
  assert.deepEqual(Object.keys(parse(all)), ['decision', 'reason', 'systemMessage', 'hookSpecificOutput']);
});

test('merged-empty: several emitters that all carry nothing usable print nothing', () => {
  const r = mergeResults({ event: 'PostToolUse', results: [res('a', 'text one'), res('b', 'text two')] });
  assert.equal(r.stdout, '');
  assert.equal(r.meta.mode, 'merged-empty');
});
