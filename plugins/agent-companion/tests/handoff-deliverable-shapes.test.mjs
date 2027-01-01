// The brief shapes that name a worker's one output file, as invented briefs shaped like the ones workers get.
// At the hard context limit only that file may be written (hooks/lib/handoff-limit.mjs handoffExtra).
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
