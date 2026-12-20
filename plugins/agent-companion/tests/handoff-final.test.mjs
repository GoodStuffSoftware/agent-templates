// The shared reading of "this final message is a planned handoff" (0.36.20): hooks/lib/handoff-final.mjs, used by the SubagentStop hook and release-watch.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { plannedHandoff, createEvidence, bashHandoffNames, bashMdNames, psMdNames, handoffNamesIn, statusOf, plannedFinal, isWorkCall, shellIsWork } from '../hooks/lib/handoff-final.mjs';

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
  ev.feed({ type: 'attachment', attachment: { type: 'hook_success', stdout: '{"hookSpecificOutput":{"additionalContext":"[agent-companion] Context at 163K: the record is at C:\\\\s\\\\auto\\\\ac-x-1234-auto-handoff.md; Read it, then Edit it to add at most 10 lines"}}' } });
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
});

// ---- 0.36.20 round 4: what counts as work, and the count's three rules ----
const tu = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const wr = (id, f) => tu(id, 'Write', { file_path: f, content: 'x' });
const bash = (id, command) => tu(id, 'Bash', { command });
const rep = (ev, tx, st = 'partial') => ({ len: tx.length, st, pl: plannedHandoff(tx, { own: ev.writtenMd, brief: ev.briefNames, needOwn: true }), seq: ev.length });
const feed = (ev, ...rs) => rs.forEach((r) => ev.feed(r));

test('work after the handoff: a look, git bookkeeping, a push, tidying and a note in a .md are not work; a run, a code edit, a tree change are', () => {
  for (const c of ['git -C /w status -sb', 'git add -A && git commit -q -m x', 'git push origin HEAD:refs/heads/f', 'cat /t/out.log | tail -5', 'grep -E "a|b" f | cut -c1-80', 'cmd //c rmdir "C:\\w\\node_modules"', 'node ~/.claude/agent-companion/bin/resource-queue.mjs status', 'cat >> x-handoff.md <<\'E\'\nnote && more\nE', 'git ls-remote origin f']) assert.equal(shellIsWork(c), false, c);
  for (const c of ['node tools/app.mjs 2>&1 | tail', 'git checkout -q other', 'npm test', 'cat a > out.txt', 'sed -i s/a/b/ f', 'python - <<\'E\'\nprint(1)\nE']) assert.equal(shellIsWork(c), true, c);
  assert.equal(isWorkCall('Read', { file_path: 'a.js' }), false);
  assert.equal(isWorkCall('Edit', { file_path: 'notes.md' }), false);
  assert.equal(isWorkCall('Edit', { file_path: 'a.js' }), true);
  assert.equal(isWorkCall('Agent', {}), true);
});

test('plannedFinal A: the last report declares the handoff and the worker wrote it: a test or tidy-up between the write and the report does not undo it', () => {
  const closing = 'STATUS: partial. DONE: partial, handoff at /w/a-handoff.md and more words here to be long enough';
  const run = (between) => {
    const ev = createEvidence(); feed(ev, wr('w1', '/w/a-handoff.md'), ...between);
    return plannedFinal({ status: 'partial', reports: [rep(ev, closing)], hitLimit: false, ev });
  };
  assert.equal(run([]), true);
  assert.equal(run([bash('b1', 'node --test tests/a.test.mjs')]), true, 'a test run between the write and the report');
  assert.equal(run([bash('b1', 'node run.mjs'), wr('w2', '/w/src/a.js'), bash('b2', 'cmd //c rmdir "C:\\w\\node_modules"'), bash('b3', 'git -C /w push origin f')]), true, 'a run, a code edit, a tidy-up and a push before the report');
  const lab = createEvidence(); feed(lab, wr('w1', '/w/a-handoff.md'), bash('b1', 'npm test'));
  assert.equal(plannedFinal({ status: 'partial', reports: [rep(lab, 'STATUS: partial.\nHandoff: /w/a-handoff.md')], hitLimit: false, ev: lab }), true, 'a Handoff label counts the same');
});

test('plannedFinal B: no declaration, but its own limit row and a handoff it wrote: planned only when no work follows the last write', () => {
  const closing = 'STATUS: partial. I stopped on context. The record has the next steps, longer than a stale reply would be';
  const run = (after) => {
    const ev = createEvidence(); feed(ev, wr('w1', '/w/a-handoff.md'), ...after);
    return plannedFinal({ status: 'partial', reports: [rep(ev, closing)], hitLimit: true, ev });
  };
  assert.equal(run([]), true);
  assert.equal(run([bash('b1', 'git -C /w push origin f'), bash('b2', 'cat /t/log | tail -3')]), true, 'git and a look after the write');
  assert.equal(run([bash('b1', 'node run.mjs')]), false, 'a program run after the write');
  assert.equal(run([wr('w2', '/w/src/a.js')]), false, 'a code edit after the write');
  const ev = createEvidence(); feed(ev, wr('w1', '/w/a-handoff.md'), wr('w2', '/w/a-handoff.md'));
  feed(ev, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w2', is_error: true, content: 'no' }] } });
  assert.equal(ev.lastWrite(['a-handoff.md']), 0, 'a failed write is not the last write');
});

test('plannedFinal C: work or a new report after the declaring report undoes it; a short reply to a stale wake-up does not', () => {
  const closing = 'STATUS: partial. DONE: partial, handoff at /w/a-handoff.md and more words here to be long enough';
  const run = (after, later = []) => {
    const ev = createEvidence(); feed(ev, wr('w1', '/w/a-handoff.md'));
    const reports = [rep(ev, closing)]; feed(ev, ...after);
    for (const t of later) reports.push(rep(ev, t, /^STATUS: done/.test(t) ? 'done' : 'partial'));
    return plannedFinal({ status: 'partial', reports, hitLimit: false, ev });
  };
  assert.equal(run([]), true);
  assert.equal(run([bash('b1', 'node run.mjs')]), false, 'a program run after the report');
  assert.equal(run([wr('w2', '/w/src/a.js')]), false, 'a code edit after the report');
  assert.equal(run([bash('b1', 'git -C /w push origin f'), bash('b2', 'cat /t/log | tail -3')]), true, 'git and a look after the report');
  assert.equal(run([], ['ok, still waiting']), true, 'a short reply to a wake-up');
  assert.equal(run([bash('b1', 'npm test')], ['ok, still waiting']), false, 'a short reply, but work came first');
  assert.equal(run([], ['STATUS: partial. Nothing else needed from me, plus a long new report with new results that is longer than the first one']), false, 'a later, longer report');
  assert.equal(run([], ['STATUS: done. ok']), false, 'a later report with a new status');
});

test('the worker\'s own write is seen through a shell variable, a node variable and PowerShell', () => {
  const sh = 'F="C:/Users/x/.claude/agent-companion/state/auto-handoff/ac-a-1-auto-handoff.md"; ls "$F" && cat >> "$F" <<\'EOF\'\n## Next steps\n- x\nEOF';
  assert.deepEqual(bashMdNames(sh), ['ac-a-1-auto-handoff.md']);
  assert.deepEqual(bashMdNames('H=/w/b-handoff.md\nprintf "%s\\n" "- done" >> $H'), ['b-handoff.md']);
  assert.deepEqual(bashMdNames('cd /w && F=\'/w/c-handoff.md\'; echo hi | tee -a "${F}"'), ['c-handoff.md']);
  assert.deepEqual(bashMdNames("node -e \"const fs=require('fs'),p='C:/w/d-handoff.md';fs.appendFileSync(p,'x')\""), ['d-handoff.md']);
  assert.deepEqual(bashMdNames('F=/w/e-handoff.md; cat "$F" | tail -3'), [], 'a read of the file is not a write');
  assert.deepEqual(bashMdNames('echo $F >> out.txt'), [], 'an unset variable names nothing');
  assert.deepEqual(psMdNames('$p="C:\\w\\f-handoff.md"; Add-Content $p "`n## Next steps"'), ['f-handoff.md']);
  assert.deepEqual(psMdNames('Add-Content -Encoding utf8 -Path C:\\w\\g-handoff.md -Value "- x"'), ['g-handoff.md']);
  assert.deepEqual(psMdNames('Get-Content C:\\w\\h-handoff.md | Select-Object -Last 5'), [], 'a read is not a write');
  const ev = createEvidence();
  feed(ev, bash('b1', 'F=/w/i-handoff.md; cat >> "$F" <<\'E\'\nnext\nE'), tu('p1', 'PowerShell', { command: "Add-Content C:\\w\\j-handoff.md 'x'; Stop-Process -Id 4 -Force" }));
  assert.deepEqual([...ev.written].sort(), ['i-handoff.md', 'j-handoff.md']);
  assert.equal(ev.workAfter(-1), 0, 'a note into a .md and a stop are not work');
  const closing = 'STATUS: partial. DONE: partial, handoff at /w/ac-k-auto-handoff.md';
  const k = createEvidence(); k.addOwn('/w/ac-k-auto-handoff.md');
  feed(k, bash('b1', 'F=/w/ac-k-auto-handoff.md; cat >> "$F" <<\'E\'\nnext\nE'));
  assert.equal(plannedFinal({ status: 'partial', reports: [rep(k, closing)], hitLimit: true, ev: k }), true, 'it extended the plugin record through a variable');
});

test('plannedFinal D: the worker must have written or extended the file itself; the plugin record alone does not count', () => {
  const closing = 'STATUS: partial. Handoff at /w/ac-x-auto-handoff.md';
  const a = createEvidence(); a.addOwn('/w/ac-x-auto-handoff.md'); // named in the plugin's notice, nothing written
  assert.equal(plannedFinal({ status: 'partial', reports: [rep(a, closing)], hitLimit: true, ev: a }), false);
  const b = createEvidence(); b.addOwn('/w/ac-x-auto-handoff.md'); feed(b, bash('b1', 'cat >> /w/ac-x-auto-handoff.md <<\'E\'\nnext\nE'));
  assert.equal(plannedFinal({ status: 'partial', reports: [rep(b, closing)], hitLimit: true, ev: b }), true, 'it extended the record');
  const c = createEvidence(); feed(c, wr('w1', '/w/other-handoff.md'));
  assert.equal(plannedFinal({ status: 'partial', reports: [rep(c, 'STATUS: partial. DONE: partial, handoff at /w/ac-y-handoff.md')], hitLimit: false, ev: c }), false, 'it declared a file it did not write');
});

test('plannedFinal E: declared (exact words or a Handoff label) or its own soft/hard/end-block limit row', () => {
  const mk = (tx) => { const ev = createEvidence(); feed(ev, wr('w1', '/w/a-handoff.md')); return { ev, reports: [rep(ev, tx)] }; };
  let x = mk('STATUS: partial. Done what I could; the file is /w/a-handoff.md'); // named only
  assert.equal(plannedFinal({ status: 'partial', reports: x.reports, hitLimit: false, ev: x.ev }), false, 'named only, no limit row');
  assert.equal(plannedFinal({ status: 'partial', reports: x.reports, hitLimit: true, ev: x.ev }), true, 'named only, but its own limit row');
  x = mk('STATUS: partial.\nHandoff: /w/a-handoff.md');
  assert.equal(plannedFinal({ status: 'partial', reports: x.reports, hitLimit: false, ev: x.ev }), true, 'declared by label, a stop at the brief line, no row');
  x = mk('STATUS: partial. DONE: partial, handoff at /w/a-handoff.md');
  assert.equal(plannedFinal({ status: 'partial', reports: x.reports, hitLimit: false, ev: x.ev }), true, 'exact words');
  assert.equal(plannedFinal({ status: 'blocked', reports: x.reports, hitLimit: true, ev: x.ev }), false, 'blocked is never planned');
  assert.equal(plannedFinal({ status: 'partial', reports: [], hitLimit: true, ev: createEvidence() }), false, 'a limit row with no file');
});

// ---- 0.36.21: two miscounts ----
const fail = (id, text) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: text }] } });
const DONE_WORDS = 'DONE: partial, handoff at /w/a-handoff.md and a few more words so the report is long enough';

test('a failed shell call keeps the handoff it wrote unless the error is about the write; a failed Write or Edit does not', () => {
  const heredoc = ['H=/w/a-handoff.md', 'cat >> "$H" <<EOF', 'next steps', 'EOF', 'git rev-parse nosuchref'].join(String.fromCharCode(10));
  const run = (call, text) => {
    const ev = createEvidence(); feed(ev, call, fail(call.message.content[0].id, text));
    return { ev, planned: plannedFinal({ status: 'partial', reports: [rep(ev, DONE_WORDS)], hitLimit: false, ev }) };
  };
  assert.equal(run(bash('b1', heredoc), 'Exit code 128\nfatal: Needed a single revision').planned, true, 'only the last command failed');
  assert.equal(run(bash('b1', heredoc), 'Exit code 128\nfatal: Needed a single revision').ev.writtenMd.has('a-handoff.md'), true);
  for (const t of ['bash: /w/a-handoff.md: No such file or directory', 'bash: /w/a-handoff.md: Permission denied', 'cannot create /w/a-handoff.md', 'The error mentions a-handoff.md itself']) assert.equal(run(bash('b1', heredoc), t).planned, false, t);
  const ps = tu('p1', 'PowerShell', { command: 'Add-Content -Path C:/w/a-handoff.md -Value x' });
  assert.equal(run(ps, 'Cannot find path because it does not exist.').planned, false, 'PowerShell: cannot find path');
  assert.equal(run(ps, 'Access to the path is denied.').planned, false, 'PowerShell: access denied');
  assert.equal(run(wr('w1', '/w/a-handoff.md'), 'File has not been read yet').planned, false, 'a failed Write');
  assert.equal(run(tu('e1', 'Edit', { file_path: '/w/a-handoff.md', old_string: 'a', new_string: 'b' }), 'String not found').planned, false, 'a failed Edit');
});

test('plannedFinal B: an interim line after the write is not the reference; a real report is, and a longer one after it still undoes the count', () => {
  const real = 'STATUS: partial. I stopped on context. Handoff: the notes for the next worker are in /w/a-handoff.md, with all the open points and the commands to run';
  const run = (...texts) => {
    const ev = createEvidence(); feed(ev, wr('w1', '/w/a-handoff.md'));
    const reports = texts.map((t) => { const r = { ...rep(ev, t, null), st: /^STATUS: (\w+)/.exec(t)?.[1] || null }; return r; });
    return plannedFinal({ status: 'partial', reports, hitLimit: true, ev });
  };
  assert.equal(run('waiting for the tests', real), true, 'interim line, then the real report');
  assert.equal(run(real), true);
  assert.equal(run(real, `${real} and then a lot more results from work done afterwards, longer than the first report`), false, 'it reported, worked on and reported more');
});

test('a variable that quotes itself does not grow without limit, and the names are still read', () => {
  const big = `A=${'x'.repeat(20000)}\nB="${'$A'.repeat(200)}"\ncat >> /w/a-handoff.md <<'E'\nnote\nE`;
  assert.deepEqual(bashMdNames(big), ['a-handoff.md']);
});

test('STATUS: paused reads as partial: a worker that stopped part-way with a handoff is a planned handoff', () => {
  assert.equal(statusOf('STATUS: paused\nfiles: a.mjs'), 'partial');
  assert.equal(statusOf('**STATUS: Paused** - waiting'), 'partial');
  assert.deepEqual(plannedHandoff(`STATUS: paused. Handoff at ${P}`, { own: own('task-handoff.md') }), { path: P, form: 'named' });
  assert.equal(plannedHandoff(`STATUS: paused. Handoff at ${P}`), null); // no proof of the worker's own file: not planned, as for partial
});

test('bold status lines: **STATUS: paused** and **DONE: partial, handoff at ...** are read', () => {
  assert.equal(statusOf('**STATUS: paused**\nfiles: a.mjs'), 'partial');
  assert.equal(statusOf('**STATUS: partial**'), 'partial');
  assert.deepEqual(plannedHandoff(`**STATUS: paused**\n**DONE: partial, handoff at ${P}**`), { path: P, form: 'exact' });
  assert.deepEqual(plannedHandoff(`**DONE: partial, handoff at ${P}**`), { path: P, form: 'exact' });
});
