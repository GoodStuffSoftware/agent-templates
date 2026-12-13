// The shared reading of "this final message is a planned handoff" (0.36.20): hooks/lib/handoff-final.mjs, used by the SubagentStop hook and release-watch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { plannedHandoff, createEvidence, bashHandoffNames, bashMdNames, handoffNamesIn, statusOf, plannedByLimit } from '../hooks/lib/handoff-final.mjs';

const own = (...names) => new Set(names);
const P = 'C:/w/tmp/task-handoff.md';

test('exact words: alone, after a STATUS: partial prefix, bold, with trailing words; the last valid line wins', () => {
  for (const m of [`DONE: partial, handoff at ${P}`, `STATUS: partial. DONE: partial, handoff at ${P}`, `STATUS: partial\n**DONE: partial, handoff at \`${P}\`**`, `STATUS: partial \u2014 DONE: partial, handoff at ${P} (see next steps)`, `x\nDONE: partial, handoff at ${P}\nKnowledge check: none`]) {
    assert.deepEqual(plannedHandoff(m), { path: P, form: 'exact' }, m);
  }
  assert.equal(plannedHandoff(`DONE: partial, handoff at C:/a/one-handoff.md\nDONE: partial, handoff at ${P}`).path, P);
});

test('not planned: a placeholder, a quoted rule, a detail file, a non-partial status', () => {
  for (const m of ['DONE: partial, handoff at <path>', 'Rule: "DONE: partial, handoff at x-handoff.md" means a fresh worker', 'DONE: partial, handoff at C:/w/task-detail.md', `STATUS: done\nDONE: partial, handoff at ${P}`, `STATUS: blocked\nDONE: partial, handoff at ${P}`, `STATUS: fail\nHandoff at ${P}`, 'DONE: all good', '']) {
    assert.equal(plannedHandoff(m, { own: own('task-handoff.md') }), null, m);
  }
});

test('a path in other words needs the worker\'s own write; a partial with no STATUS line does not get the lenient form', () => {
  const cases = [`STATUS: partial. Handoff at ${P}`, `STATUS: partial\nFILES: a.mjs\nHandoff: \`${P}\``, `STATUS: partial\nthe design is in ${P}.`, `STATUS: partial\nSee C:\\w\\tmp\\Task-Handoff.md for next steps`];
  for (const m of cases) {
    assert.equal(plannedHandoff(m), null, `no evidence: ${m}`);
    assert.ok(['named', 'declared'].includes(plannedHandoff(m, { own: own('task-handoff.md') })?.form), m);
  }
  assert.equal(plannedHandoff(cases[0], { own: own('task-handoff.md') }).form, 'declared');
  assert.equal(plannedHandoff(cases[2], { own: own('task-handoff.md') }).form, 'named');
  assert.equal(plannedHandoff(`Handoff at ${P}`, { own: own('task-handoff.md') }), null, 'no STATUS line, no exact words');
  assert.equal(plannedHandoff('STATUS: partial\nHandoff at <task>-handoff.md', { own: own('-handoff.md') }), null, 'a placeholder never counts');
});

test('the handoff the worker was started from is not its own', () => {
  const brief = handoffNamesIn('Continue from C:/w/tmp/task-handoff.md and finish');
  assert.deepEqual([...brief], ['task-handoff.md']);
  assert.equal(plannedHandoff(`STATUS: partial. DONE: partial, handoff at ${P}`, { brief }), null);
  assert.equal(plannedHandoff(`STATUS: partial. DONE: partial, handoff at ${P}`, { brief, own: own('task-handoff.md') })?.path, P, 'unless it wrote it too');
  assert.equal(plannedHandoff(`STATUS: partial. DONE: partial, handoff at C:/w/next-handoff.md`, { brief })?.path, 'C:/w/next-handoff.md');
});

test('exists is called only when given, on the path as written', () => {
  const seen = [];
  assert.equal(plannedHandoff(`DONE: partial, handoff at ${P}`, { exists: (p) => { seen.push(p); return false; } }), null);
  assert.deepEqual(seen, [P]);
  assert.equal(plannedHandoff(`DONE: partial, handoff at ${P}`, { exists: () => true })?.path, P);
});

test('evidence: Write, Edit, shell redirect and tee count; a failed call, a Read and a directory named handoff do not; the plugin record is kept apart', () => {
  const use = (name, input, id) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const res = (id, err) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: err }] } });
  const ev = createEvidence();
  for (const o of [use('Write', { file_path: 'C:\\w\\A-Handoff.md' }, 'a'), res('a', false), use('Edit', { file_path: '/w/b-handoff.md' }, 'b'), res('b', true),
    use('Bash', { command: 'cat > /w/c-handoff.md <<EOF\nx\nEOF' }, 'c'), res('c', false), use('Bash', { command: 'printf x | tee -a "/w/d-handoff.md"' }, 'd'),
    use('Read', { file_path: '/w/e-handoff.md' }, 'e'), use('Bash', { command: 'echo x > /w/handoff/notes.md' }, 'f'), use('Write', { file_path: '/w/src/handoff.ts' }, 'g')]) ev.feed(o);
  assert.deepEqual([...ev.written].sort(), ['a-handoff.md', 'c-handoff.md', 'd-handoff.md']);
  ev.feed({ type: 'attachment', attachment: { type: 'hook_success', stdout: '{"hookSpecificOutput":{"additionalContext":"[agent-companion] Context at 163K: the record is at C:\\\\s\\\\auto\\\\ac-x-1234-auto-handoff.md; append at most 10 lines"}}' } });
  assert.equal(ev.written.has('ac-x-1234-auto-handoff.md'), false);
  assert.equal(ev.own.has('ac-x-1234-auto-handoff.md'), true);
  assert.equal(plannedHandoff('STATUS: partial\nHandoff: C:/s/auto/ac-x-1234-auto-handoff.md', { own: ev.own })?.form, 'declared');
  assert.deepEqual([...ev.writtenMd].sort(), ['a-handoff.md', 'c-handoff.md', 'd-handoff.md', 'notes.md'], 'writtenMd: any .md the worker wrote (a Write of a .ts file is not one)');
});

test('a declared file may have any name when the worker wrote it (the DONE words, or a Handoff label)', () => {
  const S = 'C:/w/tmp/pd8-build-state.md';
  const wrote = own('pd8-build-state.md');
  for (const m of [`DONE: partial, handoff at ${S}`, `STATUS: partial. DONE: partial, handoff at ${S}`, `STATUS: partial\nHandoff: ${S}`, `STATUS: partial\n**Handoff:** \`${S}\``, `STATUS: partial. Handoff at ${S}`, `STATUS: partial\n- Handoff file: ${S}.`]) {
    assert.equal(plannedHandoff(m), null, `not written: ${m}`);
    assert.equal(plannedHandoff(m, { own: own('other-handoff.md') }), null, `another file written: ${m}`);
    assert.equal(plannedHandoff(m, { own: wrote })?.path, S, m);
  }
  assert.equal(plannedHandoff(`DONE: partial, handoff at ${S}`, { own: wrote }).form, 'exact');
  // still partial: a state file only mentioned (prose, FILES list, "State:" label), a quoted rule, a placeholder, a closing that is not partial
  for (const m of [`STATUS: partial\nthe state is in ${S}`, `STATUS: partial\nFILES: ${S}, a.mjs`, `STATUS: partial\nState: ${S}`, `STATUS: partial\nNotes at ${S}`, 'STATUS: partial\nHandoff: <path>.md',
    `STATUS: partial\nRule: "Handoff: ${S}" is what the lead reads`, `STATUS: done\nDONE: partial, handoff at ${S}`, `STATUS: blocked\nHandoff: ${S}`, `STATUS: fail\nHandoff: ${S}`, `Handoff: ${S}`]) {
    assert.equal(plannedHandoff(m, { own: wrote }), null, m);
  }
  // the exists check still applies to a declared file
  assert.equal(plannedHandoff(`DONE: partial, handoff at ${S}`, { own: wrote, exists: () => false }), null);
  assert.equal(plannedHandoff(`STATUS: partial\nHandoff: ${S}`, { own: wrote, exists: () => false }), null);
});

test('evidence for a declared file: the shell write and the Edit of a non-handoff name, a failed write and a Read do not count', () => {
  const use = (name, input, id) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const res = (id, err) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: err }] } });
  const ev = createEvidence();
  for (const o of [use('Write', { file_path: 'C:\\w\\Build-State.md' }, 'a'), res('a', false), use('Bash', { command: 'cat >> /w/notes/pd-detail.md <<EOF\nx\nEOF' }, 'b'), res('b', false),
    use('Edit', { file_path: '/w/failed.md' }, 'c'), res('c', true), use('Read', { file_path: '/w/read.md' }, 'd'), use('Bash', { command: 'git diff > /w/out.txt' }, 'e')]) ev.feed(o);
  assert.deepEqual([...ev.own].sort(), ['build-state.md', 'pd-detail.md']);
  assert.equal(ev.written.size, 0, 'the limit rule and the end guard still read handoff names only');
  assert.deepEqual(bashMdNames('echo x > /w/a.md && cat b.md | tee -a "/w/c.md"'), ['a.md', 'c.md']);
});

test('small helpers', () => {
  assert.deepEqual(bashHandoffNames('cat > docs/handoff/design.md'), []);
  assert.deepEqual(bashHandoffNames('echo x >> Fix-Handoff.md'), ['fix-handoff.md']);
  assert.equal(statusOf('x\n**STATUS: Failed**'), 'fail');
  assert.equal(statusOf('no status'), null);
  assert.equal(plannedByLimit({ status: 'partial', hitLimit: true, written: new Set(['a-handoff.md']) }), true);
  for (const a of [{ status: 'partial', hitLimit: true, written: new Set() }, { status: 'partial', hitLimit: false, written: new Set(['a']) }, { status: 'blocked', hitLimit: true, written: new Set(['a']) }, { status: 'fail', hitLimit: true, written: new Set(['a']) }]) assert.equal(plannedByLimit(a), false);
});
