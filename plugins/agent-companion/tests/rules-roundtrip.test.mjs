// The rules CLI edits the operator's standing-rules.json as authored: add, disable, enable
// and remove change only the rule they name. activeFrom, after, then, and any unknown key,
// on every rule and at top level, come back unchanged. (0.31.13 rewrote the file and dropped
// activeFrom/after from a staged rule.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { makeFixture, runScript } from './helpers.mjs';
import { rulesPath } from '../hooks/lib/rules.mjs';

const staged = {
  id: 'staged-note', enabled: true, scope: 'session-start', when: null, then: 'Current wording.',
  gate: null, note: 'staged rollout', activeFrom: 'leads-high', after: { then: 'New wording.', enabled: true },
  futureKey: { nested: [1, 2, 3] },
};
const other = { id: 'plain-rule', enabled: true, scope: 'user-prompt', when: 'foo', then: 'Plain.', gate: null, note: null };
const operator = () => ({ version: 1, ownerNote: 'keep me', rules: [structuredClone(staged), structuredClone(other)] });

const cli = (...args) => {
  const r = runScript('scripts/rules.mjs', args);
  assert.equal(r.status, 0, `rules ${args.join(' ')} failed: ${r.stderr}`);
};
const readBack = () => JSON.parse(readFileSync(rulesPath(), 'utf8'));
const seed = (text) => {
  mkdirSync(dirname(rulesPath()), { recursive: true });
  writeFileSync(rulesPath(), text);
};

test('add, disable, enable, remove of another rule leave every field they do not own untouched', () => {
  const fx = makeFixture();
  try {
    seed(JSON.stringify(operator(), null, 2));

    cli('add', '--id', 'brand-new', '--scope', 'session-start', '--then', 'Added text.');
    const expected = operator();
    expected.rules.push({ id: 'brand-new', enabled: true, scope: 'session-start', when: null, then: 'Added text.', gate: null, note: null });
    assert.deepEqual(readBack(), expected, 'add changed only the new entry');

    cli('disable', 'plain-rule');
    expected.rules[1].enabled = false;
    assert.deepEqual(readBack(), expected, 'disable changed only enabled on plain-rule');

    cli('enable', 'plain-rule');
    expected.rules[1].enabled = true;
    assert.deepEqual(readBack(), expected, 'enable changed only enabled on plain-rule');

    cli('remove', 'brand-new');
    assert.deepEqual(readBack(), operator(), 'remove restored the original file');

    // disabling the staged rule itself keeps its schedule, overlay, wording and unknown key
    cli('disable', 'staged-note');
    const doc = readBack();
    assert.equal(doc.rules[0].enabled, false);
    assert.equal(doc.rules[0].activeFrom, 'leads-high');
    assert.deepEqual(doc.rules[0].after, staged.after);
    assert.equal(doc.rules[0].then, 'Current wording.');
    assert.deepEqual(doc.rules[0].futureKey, staged.futureKey);
    assert.equal(doc.ownerNote, 'keep me');

    assert.deepEqual(readdirSync(dirname(rulesPath())).filter((f) => f.endsWith('.tmp')), [], 'no temp file left behind');
  } finally { fx.cleanup(); }
});

test('an unparseable rules file is not overwritten by a write', () => {
  const fx = makeFixture();
  try {
    seed('{ "rules": [ oops');
    const r = runScript('scripts/rules.mjs', ['add', '--id', 'x-rule', '--scope', 'session-start', '--then', 'T']);
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(rulesPath(), 'utf8'), '{ "rules": [ oops');
  } finally { fx.cleanup(); }
});
