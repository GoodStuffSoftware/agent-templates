// The brief shapes that name a worker's one output file, as invented briefs shaped like the ones workers get.
// At the hard context limit only that file may be written (hooks/lib/handoff-limit.mjs handoffExtra).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { briefDeliverable } from '../hooks/lib/handoff-append.mjs';
import { handoffExtra } from '../hooks/lib/handoff-limit.mjs';

const real = new Set(['C:/Box/w', 'C:/Box/w/.git', 'C:/Box/w/drafts', 'C:/Box/w/out', 'C:/Box/meta']);
const back = (x) => x.split('/').join(String.fromCharCode(92)); // Windows spelling, built here so no such path sits in the file
const BD = (brief, cwd = 'C:/Box/w') => briefDeliverable(brief, 'win32', { cwd, exists: (p) => real.has(p) });

const SHAPES = [
  ['one output file', back('No edits and no builds. Your one output file is `C:/Box/w/drafts/moves-plan.md`.'), 'C:/Box/w/drafts/moves-plan.md'],
  ['only output is the plan file', 'Read-only on the code; your only output is the plan file C:/Box/w/drafts/queue-plan.md', 'C:/Box/w/drafts/queue-plan.md'],
  ['output one file', 'Design only. Output one file, C:/Box/meta/DESIGN.md, and nothing else.', 'C:/Box/meta/DESIGN.md'],
  ['output file is, any name', 'The output file is C:/Box/meta/data-inventory.md', 'C:/Box/meta/data-inventory.md'],
  ['produce as a markdown file', 'Produce, as a markdown file at C:/Box/meta/inputs/data-inventory.md (create the folder), a list of the tables.', 'C:/Box/meta/inputs/data-inventory.md'],
  ['plan file label after the declaration', 'Your only output file is the plan.\nPLAN FILE: C:/Box/meta/app-plan.md', 'C:/Box/meta/app-plan.md'],
  ['numbered item under deliverables', 'DELIVERABLES \n1. What ties a record to a person today.\n2. How other products show it.\n3. A table of the places.\n4. DESIGN-my-list.md in C:/Box/meta/ (create it), at most 150 lines.\n\nREQUIREMENTS \n- One definition.', 'C:/Box/meta/DESIGN-my-list.md'],
  ['path on the line under OUTPUT', 'OUTPUT \nC:/Box/w/drafts/fill-plan.md, at most 130 lines.', 'C:/Box/w/drafts/fill-plan.md'],
  ['folder alias', back('W = C:/Box/w (the repo).\nOUTPUT: write W/drafts/stage-review.md with the verdict first.'), 'C:/Box/w/drafts/stage-review.md'],
  ['revise the design in', 'W = C:/Box/w. Goal: revise the handover design in W/drafts/modules-plan.md so a writer can build it.\nRead first:\n1. W/drafts/modules-plan.md, all of it.', 'C:/Box/w/drafts/modules-plan.md'],
  ['write the list, ranked, to', 'Write the list, ranked by harm, to C:/Box/meta/second-read-detail.md.', 'C:/Box/meta/second-read-detail.md'],
  ['findings name', 'Write it to C:/Box/meta/rails-findings.md. Report back in 20 lines.', 'C:/Box/meta/rails-findings.md'],
];

for (const [name, brief, want] of SHAPES) {
  test(`brief shape: ${name}`, () => {
    assert.equal(BD(brief)?.replace(/\\/g, '/'), want.replace(/\\/g, '/'));
  });
}

test('an output noun right before at or as still names the file', () => {
  for (const brief of ['Produce the review at C:/Box/meta/x-review.md.', 'Produce a patch file as C:/Box/meta/x-plan.md.', 'Produce a summary at C:/Box/meta/x-notes-detail.md.']) {
    assert.ok(BD(brief), brief);
  }
});

test('brief shapes that stay without a file', () => {
  for (const brief of [
    'Fix the login page, run its tests and report in 20 lines.',
    'Review the diff and answer with a verdict. Read C:/Box/meta/old-review.md first.',
    'Your one output file is C:/Box/meta/README.md.', // a repo document needs no such allowance
    'Your one output file is C:/Box/meta/a-notes.md.\nThe output file is C:/Box/meta/b-notes.md.', // two
    'DELIVERABLES \n1. a-plan.md in C:/Box/meta/\n2. b-plan.md in C:/Box/meta/', // two
    'PLAN FILE: C:/Box/meta/app-plan.md', // without the declaration this label names inputs as often
    'W = C:/Box/w. W = C:/Box/meta. Write the findings to W/drafts/a-review.md.', // an alias that means two folders
    'OUTPUT: none.\n\nRead these:\n- C:/Box/meta/old-plan.md',
    'The output file is not C:/Box/meta/x-notes.md.',
    'Produce a patch for the gaps listed at C:/Box/meta/DESIGN.md.',
    'DELIVERABLES \n- C:/Box/meta/old-plan.md (the plan you work from)',
    'Write the plan to C:/Box/meta/old-plan.md, the plan you work from.',
    'Your one output file is C:/Box/w/.claude/commands/run-plan.md.',
    'Write the review to C:/Box/w/.claude/agents/x-review.md.',
    'Write the notes to C:/Box/w/.claude/hooks/notes-plan.md.',
    'Your one output file is C:/Box/w/.claude/settings.local.md.',
  ]) assert.equal(BD(brief), null, brief);
});

test('at the limit only the named file may be written', () => {
  const brief = SHAPES[0][1];
  const find = { record: () => null, deliverable: () => BD(brief), platform: 'win32' };
  const call = (file) => handoffExtra({ tool_name: 'Write', tool_input: { file_path: file, content: 'x' } }, find);
  assert.equal(call(back('C:/Box/w/drafts/moves-plan.md')), true);
  assert.equal(call('C:/Box/w/drafts/other-plan.md'), null);
  assert.equal(call('C:/Box/w/src/app.mjs'), null);
  const none = { record: () => null, deliverable: () => BD('Fix the login page.'), platform: 'win32' };
  assert.equal(handoffExtra({ tool_name: 'Write', tool_input: { file_path: 'C:/Box/w/drafts/moves-plan.md' } }, none), null);
});

test('a relative path written from above a folder with no .git means the worker folder itself', () => {
  const cwd = 'C:/Box/loose/drafts/research/maker';
  const at = (brief, dir = cwd) => briefDeliverable(brief, 'win32', { cwd: dir, exists: (p) => p === dir });
  const rel = back('drafts/research/maker/rails-findings.md');
  assert.equal(at(`Write it to ${rel} as you go.`), `${cwd}/rails-findings.md`);
  assert.equal(at(`Read first, in ${back(cwd)}: a.txt. \nWrite it to ${rel}.`), `${cwd}/rails-findings.md`);
  assert.equal(at(`The same layout is in C:/Box/other/drafts/research/maker. \nWrite it to ${rel}.`), null);
  assert.equal(at('Write it to research/other/rails-findings.md.'), null); // not the folder's own names
  assert.equal(at('Write it to maker/rails-findings.md.'), null); // one folder name is too little to go on
  assert.equal(briefDeliverable(`Write it to ${rel}.`, 'win32', { cwd, exists: (p) => p === cwd || p === `${cwd}/.git` }), null); // a repo root
});

test('at the limit no other write and no other command is let through', () => {
  const brief = SHAPES[0][1];
  const find = { record: () => null, deliverable: () => BD(brief), platform: 'win32' };
  const other = 'C:/Box/w/drafts/other-plan.md';
  for (const tool_name of ['Write', 'Edit', 'MultiEdit']) assert.equal(handoffExtra({ tool_name, tool_input: { file_path: other } }, find), null, tool_name);
  for (const command of [
    'node C:/Box/w/run.mjs', 'git commit -m done', 'rm C:/Box/w/drafts/moves-plan.md', `echo x >> ${other}`, `echo x > ${other}`,
    'echo x >> C:/Box/w/drafts/moves-plan.md && node C:/Box/w/run.mjs', 'cat C:/Box/w/drafts/moves-plan.md | sh',
  ]) assert.notEqual(handoffExtra({ tool_name: 'Bash', tool_input: { command } }, find), true, command);
  assert.equal(handoffExtra({ tool_name: 'PowerShell', tool_input: { command: 'node run.mjs' } }, find), null);
  assert.equal(handoffExtra({ tool_name: 'Agent', tool_input: {} }, find), null);
});

// An order to write to a file names it whatever its name, even when the brief also lists it as reading.
const ORDERED = [
  ['append a section, also read first', back('Read first, in this order: C:/Box/w/drafts/Widget-setup-work.md, then C:/Box/w/drafts/Widget-setup-state.md (stage A results).\nAppend a "Stage B" section to C:/Box/w/drafts/Widget-setup-state.md: commit sha and tests.'), 'C:/Box/w/drafts/Widget-setup-state.md'],
  ['append through a folder alias', back('W = C:/Box/w. Read first W/drafts/Widget-setup-state.md.\nWhen done, append your results to W/drafts/Widget-setup-state.md.'), 'C:/Box/w/drafts/Widget-setup-state.md'],
  ['update a file, any name', 'Read C:/Box/w/drafts/progress.md, do the step, then update C:/Box/w/drafts/progress.md.', 'C:/Box/w/drafts/progress.md'],
  ['carry on from a handoff, then update the handoff file', back('FIRST read C:/Box/w/drafts/gear-rebind-handoff.md (design and plan) and carry on from its exact next step. Also read C:/Box/w/drafts/gear-grouped-handoff.md.\nIf you run long: commit, update the handoff file, and return.'), 'C:/Box/w/drafts/gear-rebind-handoff.md'],
];
for (const [name, brief, want] of ORDERED) {
  test(`brief shape: ${name}`, () => {
    assert.equal(BD(brief)?.replace(/\\/g, '/'), want);
  });
}

test('an order does not reach a file that is only read or mentioned, or one the rules exclude', () => {
  for (const brief of [
    'Read C:/Box/w/drafts/Widget-setup-state.md first, then fix the bug.',
    'The script writes its log to C:/Box/w/drafts/run-log.md. Test it.',
    'Do not update C:/Box/w/drafts/progress.md.',
    'Another worker will append, and you must not: append your results to C:/Box/w/drafts/progress.md is its job.',
    'Then update C:/Box/w/README.md.',
    'Then update C:/Box/w/.claude/commands/run.md.',
    'Append a section to C:/Box/w/drafts/a.md and then update C:/Box/w/drafts/b.md.', // two
    'Read C:/Box/w/drafts/gear-handoff.md and answer. Then update the handoff file.', // nothing says carry on from it
    'FIRST read C:/Box/w/drafts/gear-handoff.md and carry on from its next step.', // never told to update it
  ]) assert.equal(BD(brief), null, brief);
});

test('with an ordered file, every other write stays refused', () => {
  const find = { record: () => null, deliverable: () => BD(ORDERED[0][1]), platform: 'win32' };
  const call = (file) => handoffExtra({ tool_name: 'Edit', tool_input: { file_path: file } }, find);
  assert.equal(call('C:/Box/w/drafts/Widget-setup-state.md'), true);
  assert.equal(call('C:/Box/w/drafts/Widget-setup-work.md'), null);
});

// --- 0.36.30: quoted or described text is never an order, and more ways of saying one ------------------------------
test('a fenced, quoted, example or negated line is no order', () => {
  for (const brief of [
    'For example: update C:/Box/w/x.md',
    'e.g. update C:/Box/w/x.md',
    'Shape of a brief: \n```\nupdate C:/Box/w/x.md\n```\nDone.',
    '> append your results to C:/Box/w/x.md',
    'Never do these: \n- update C:/Box/w/x.md',
    'Check that the tool can open and write to C:/Box/w/sample.md',
    'For example: \n- update the handoff file.\nCarry on from C:/Box/w/a-handoff.md.',
  ]) assert.equal(BD(brief), null, brief);
});

test('clear orders with more words still name the file', () => {
  for (const brief of [
    'Append a Stage B section to C:/Box/w/x.md',
    'Update the state file C:/Box/w/x.md',
    'Append to your notes file C:/Box/w/x.md',
    'When done update C:/Box/w/x.md',
    'Before returning append your results to C:/Box/w/x.md',
    'Read the notes, then update C:/Box/w/x.md',
    'Do the review and append your findings to C:/Box/w/x.md',
  ]) assert.equal(BD(brief), 'C:/Box/w/x.md', brief);
});
