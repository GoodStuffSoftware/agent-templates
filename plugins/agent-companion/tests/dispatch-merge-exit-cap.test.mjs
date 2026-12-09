// The dispatcher's merge, two review fixes (docs/adr/0013-hook-dispatcher.md):
//   1. exit codes other than 0 and 2: each handler's output is read the way Claude Code reads a standalone hook's;
//   2. the 10,000-character cap on a merged string: whole contexts stay inline, the rest is spilled to a file.
// Pure function tests of hooks/lib/dispatch-merge.mjs; the spill file itself is tests/dispatch-spill.test.mjs.

import test from 'node:test';
import './isolate.mjs';
import assert from 'node:assert/strict';
import { mergeResults, CONTEXT_CAP, SPILL_PATH_ROOM } from '../hooks/lib/dispatch-merge.mjs';

const J = (o) => JSON.stringify(o);
const res = (id, stdout, extra = {}) => ({ id, exit: 0, stdout, stderr: '', timedOut: false, crashed: false, ...extra });
const pre = (hso) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...hso } });
const parse = (r) => JSON.parse(r.stdout);

// ---- exit codes other than 0 and 2 ----------------------------------------------------------------------------------------------
// Claude Code hooks reference, "Exit code output" (https://code.claude.com/docs/en/hooks, read 2026-12-09), outcome table, column
// "Any other exit code":
//   valid JSON object                        -> "Success. Claude Code ignores the exit code, and the fields alone decide."
//   plain text or nothing                    -> "Non-blocking error"
//   invalid JSON or failed schema validation -> "Non-blocking error."
// Exit 2 is a "Blocking error": "If your hook also printed JSON that makes a blocking decision, Claude Code uses that decision's
// reason instead", so the fields are read there too. Exit 0 applies the JSON fields; plain stdout reaches Claude only on
// UserPromptSubmit, UserPromptExpansion, SessionStart and PostModelSwitch.
// (The reference adds that a hook "whose failure blocks the action" counts a non-zero exit as a failure even with JSON. That is a
// per-hook setting (onFailure); no registration of this plugin sets it.)
// `standalone` below is that reference for ONE hook, written without the dispatcher's code: what Claude Code does with the output.
// Each case runs the handler alone and next to a second emitter, and the merged outcome must match.
const denyJson = J(pre({ permissionDecision: 'deny', permissionDecisionReason: 'no' }));
const ctxJson = J(pre({ additionalContext: 'CTX' }));

function standalone(event, exit, stdout) {
  const t = stdout.trim();
  let parsed;
  try { parsed = JSON.parse(t); } catch { parsed = undefined; }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return { reads: 'json', json: parsed };
  // Output that starts like JSON but does not parse is invalid JSON ("Non-blocking error"), not plain text.
  if (t !== '' && exit === 0 && !t.startsWith('{')) return { reads: 'text', context: ['SessionStart', 'UserPromptSubmit'].includes(event) };
  return { reads: 'nothing' };
}

const OUTPUTS = [['deny json', denyJson], ['context json', ctxJson], ['plain text', 'some text\n'], ['broken json', '{"a":}'], ['nothing', '']];

test('exit 0, 1, 2, 3 x JSON, plain text, broken JSON, nothing: the merge reads each handler as Claude Code reads a standalone hook', () => {
  let cases = 0;
  for (const exit of [0, 1, 2, 3]) {
    for (const [label, stdout] of OUTPUTS) {
      for (const event of ['PreToolUse', 'SessionStart']) {
        cases += 1;
        const where = `${event} exit ${exit} ${label}`;
        const want = standalone(event, exit, stdout);
        const stderr = 'stderr says why'; // every handler writes some
        const alone = mergeResults({ event, results: [res('h', stdout, { exit, stderr })] });
        const other = res('o', J({ hookSpecificOutput: { hookEventName: event, additionalContext: 'OTHER' } }));
        const both = mergeResults({ event, results: [res('h', stdout, { exit, stderr }), other] });
        assert.equal(alone.exit, exit === 2 ? 2 : 0, `${where}: dispatcher exit`);
        // The dispatcher forwards stderr on exit 2 only (the block message). On exit 1 or 3 a standalone hook's stderr would show as
        // a "hook failed" notice in the transcript; the dispatcher drops it, which is a known difference and changes no decision.
        assert.equal(alone.stderr, exit === 2 ? stderr : '', `${where}: stderr travels on exit 2 only`);
        assert.equal(both.exit, exit === 2 ? 2 : 0, `${where}: merged exit`);
        assert.equal(both.stderr, exit === 2 ? stderr : '', `${where}: merged stderr`);
        if (want.reads === 'json') {
          const hs = want.json.hookSpecificOutput || {};
          assert.equal(alone.stdout, stdout, `${where}: alone, byte for byte`);
          assert.deepEqual(both.meta.emitters, ['h', 'o'], `${where}: both are emitters`);
          const m = parse(both).hookSpecificOutput;
          assert.equal(m.permissionDecision, hs.permissionDecision, `${where}: decision`);
          assert.equal(m.additionalContext, [hs.additionalContext, 'OTHER'].filter(Boolean).join('\n\n'), `${where}: context`);
        } else if (want.reads === 'text') {
          assert.equal(alone.stdout, stdout, `${where}: plain text alone`);
          // Exit 0 plain text: a lone emitter passes through (Claude Code ignores it unless the event takes context as plain
          // text); merged, it joins the context on those events and is dropped on the others.
          if (want.context) assert.equal(parse(both).hookSpecificOutput.additionalContext, `${stdout.replace(/\s+$/, '')}\n\nOTHER`, `${where}: joins the context`);
          else assert.equal(both.stdout, other.stdout, `${where}: dropped when merged`);
        } else {
          assert.equal(alone.stdout, '', `${where}: ignored alone`);
          assert.deepEqual(alone.meta.emitters, [], `${where}: not an emitter`);
          assert.equal(both.stdout, other.stdout, `${where}: the second emitter is printed as it is`);
        }
      }
    }
  }
  assert.equal(cases, 40);
});

test('exit codes: exit 2 with JSON has its fields read alongside handlers that exited 1 or 3', () => {
  const r = mergeResults({
    event: 'PreToolUse',
    results: [res('a', denyJson, { exit: 2, stderr: 'blocked' }), res('b', ctxJson, { exit: 1 }), res('c', 'ignored text', { exit: 3 })],
  });
  assert.equal(r.exit, 2);
  assert.equal(r.stderr, 'blocked');
  const hs = parse(r).hookSpecificOutput;
  assert.equal(hs.permissionDecision, 'deny');
  assert.equal(hs.additionalContext, 'CTX');
  assert.deepEqual(r.meta.ignored, [{ id: 'c', reason: 'exit:3' }]);
});

// ---- the 10,000-character cap -----------------------------------------------------------------------------------------------------
// Reference, "JSON output" (https://code.claude.com/docs/en/hooks, read 2026-12-09): "A hook's `additionalContext`, `systemMessage`,
// and `initialUserMessage` strings, and its plain stdout, are capped at 10,000 characters". Over it, "Claude Code saves the output
// to a file in the session directory. It replaces the output with the file path and a preview of up to the first 2,000
// characters", and "Claude Code doesn't ask Claude to read the file". So the merge keeps what fits inline and spills the rest.
const sctx = (s, event = 'SessionStart') => J({ hookSpecificOutput: { hookEventName: event, additionalContext: s } });
const lines = (tag, n) => Array.from({ length: n }, (_, i) => `${tag} line ${i}`).join('\n');
const fill = (text, path = '/work/state/dispatch-spill/spill-0.txt') => text.split('@@AC-SPILL-0@@').join(path);
const ctxOf = (r) => parse(r).hookSpecificOutput.additionalContext;
const inlineOf = (ctx) => ctx.slice(0, ctx.lastIndexOf('\n\n[agent-companion]'));

test('cap: at exactly the cap nothing is spilled', () => {
  const a = 'a'.repeat(4000);
  const b = 'b'.repeat(CONTEXT_CAP - 4000 - 2);
  const r = mergeResults({ event: 'SessionStart', results: [res('a', sctx(a)), res('b', sctx(b))] });
  assert.equal(ctxOf(r).length, CONTEXT_CAP);
  assert.equal(ctxOf(r), `${a}\n\n${b}`);
  assert.equal(r.meta.spilled, 0);
  assert.deepEqual(r.meta.spills, []);
});

test('cap: over it, whole handler contexts stay in registry order and the rest goes behind one pointer line', () => {
  const a = lines('first', 200);
  const b = lines('second', 300);
  const c = lines('third', 300);
  const d = lines('fourth', 50);
  const r = mergeResults({ event: 'SessionStart', results: [res('a', sctx(a)), res('b', sctx(b)), res('c', sctx(c)), res('d', sctx(d))] });
  const ctx = fill(ctxOf(r));
  assert.ok(ctx.length <= CONTEXT_CAP, `inline ${ctx.length}`);
  assert.ok(ctx.startsWith(`${a}\n\n${b}\n\n[agent-companion]`), 'whole contexts first, in registry order, then the pointer');
  assert.ok(!ctx.includes('third line 0'), 'the context that no longer fits is not cut');
  assert.equal(r.meta.spills.length, 1);
  assert.equal(r.meta.spills[0].field, 'additionalContext');
  assert.equal(r.meta.spills[0].text, `${c}\n\n${d}`);
  assert.equal(r.meta.spilled, r.meta.spills[0].chars);
  assert.match(ctx.slice(ctx.lastIndexOf('[agent-companion]')), new RegExp(`${r.meta.spilled} more characters were saved to /work/state/dispatch-spill/spill-0\\.txt`));
  assert.equal(ctx.split('[agent-companion]').length, 2, 'one pointer line');
  assert.equal(r.meta.over, true);
  assert.equal(r.meta.chars, r.stdout.length);
  assert.equal(`${inlineOf(ctx)}\n\n${r.meta.spills[0].text}`, [a, b, c, d].join('\n\n'), 'nothing is lost');
});

test('cap: the pointer line fits even with a path of SPILL_PATH_ROOM characters', () => {
  const parts = Array.from({ length: 8 }, (_, i) => String.fromCharCode(97 + i).repeat(1400));
  const r = mergeResults({ event: 'SessionStart', results: parts.map((p, i) => res(`h${i}`, sctx(p))) });
  const longPath = `/work/${'p'.repeat(SPILL_PATH_ROOM - 6)}`;
  assert.equal(longPath.length, SPILL_PATH_ROOM);
  const ctx = fill(ctxOf(r), longPath);
  assert.ok(ctx.length <= CONTEXT_CAP, `${ctx.length}`);
  assert.ok(ctx.length > CONTEXT_CAP - 1700, 'the model sees nearly the whole cap inline');
});

test('cap: a first context over the cap by itself is cut at a line break, so the model still gets the cap; the rest is spilled', () => {
  const huge = lines('only', 1200);
  const r = mergeResults({ event: 'SessionStart', results: [res('a', sctx(huge)), res('b', sctx('tail'))] });
  const ctx = ctxOf(r);
  const inline = inlineOf(ctx);
  assert.ok(inline.length > CONTEXT_CAP - 700, `${inline.length}`);
  assert.ok(fill(ctx).length <= CONTEXT_CAP);
  assert.ok(huge.startsWith(inline), 'a prefix of the context');
  assert.equal(huge[inline.length], '\n', 'cut at a line break');
  assert.equal(r.meta.spills[0].text, `${huge.slice(inline.length + 1)}\n\ntail`);
});

test('cap: a short first line in front of one long line still leaves the model nearly the whole cap', () => {
  const huge = `header
${'w'.repeat(20000)}`;
  const r = mergeResults({ event: 'SessionStart', results: [res('a', sctx(huge)), res('b', sctx('x'))] });
  const inline = inlineOf(ctxOf(r));
  assert.ok(inline.length > CONTEXT_CAP - 700, `${inline.length}`);
  assert.equal(`${inline}${r.meta.spills[0].text}`, `${huge}

x`);
});

test('cap: a hard cut never splits a surrogate pair', () => {
  const huge = '\u{1F600}'.repeat(8000);
  const r = mergeResults({ event: 'SessionStart', results: [res('a', sctx(huge)), res('b', sctx('x'))] });
  const inline = inlineOf(ctxOf(r));
  assert.equal(inline.length % 2, 0);
  assert.ok(huge.startsWith(inline));
  assert.equal(inline + r.meta.spills[0].text, `${huge}\n\nx`, 'nothing is lost');
});

test('cap: systemMessage is capped the same way, with its own spill', () => {
  const sys = (s) => J({ systemMessage: s });
  const r = mergeResults({ event: 'PostToolUse', results: [res('a', sys('s'.repeat(6000))), res('b', sys('t'.repeat(6000)))] });
  const m = parse(r).systemMessage;
  assert.ok(m.startsWith(`${'s'.repeat(6000)}\n\n[agent-companion]`));
  assert.ok(fill(m).length <= CONTEXT_CAP);
  assert.equal(r.meta.spills[0].field, 'systemMessage');
  assert.equal(r.meta.spills[0].text, 't'.repeat(6000));
});

test('cap: plain-text contexts (SessionStart) count toward the same cap', () => {
  const r = mergeResults({ event: 'SessionStart', results: [res('a', 'p'.repeat(7000)), res('b', sctx('q'.repeat(7000)))] });
  assert.ok(ctxOf(r).startsWith(`${'p'.repeat(7000)}\n\n[agent-companion]`));
  assert.equal(r.meta.spills[0].text, 'q'.repeat(7000));
});

test('cap: one emitter stays byte for byte (Claude Code applies its own cap to it); PreCompact text is left alone', () => {
  const raw = sctx('z'.repeat(CONTEXT_CAP + 500));
  const one = mergeResults({ event: 'SessionStart', results: [res('a', raw), res('b', '')] });
  assert.equal(one.stdout, raw);
  assert.equal(one.meta.spilled, 0);
  const pc = mergeResults({ event: 'PreCompact', results: [res('a', 'k'.repeat(7000)), res('b', 'm'.repeat(7000))] });
  assert.equal(pc.stdout, `${'k'.repeat(7000)}\n${'m'.repeat(7000)}`);
  assert.equal(pc.meta.spilled, 0);
});
