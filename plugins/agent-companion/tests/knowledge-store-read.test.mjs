// A rule store (or the deny-override file) that exists but cannot be read is never taken for an empty one by a writer; a reader that only
// loads rules for a session still fails open. A folder where the file is expected gives EISDIR on every platform.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runScript } from './helpers.mjs';
import { editKnowledge, readKnowledgeFile, loadKnowledge, knowledgePath, addDenyOverrides, denyOverrides, DENY_OVERRIDES_FILE } from '../hooks/lib/knowledge-store.mjs';
import { stateFile } from '../hooks/lib/context.mjs';
import { weeklyRun } from '../scripts/weekly-ledger-run.mjs';
import { repeatsFailureSignal } from '../scripts/lib/ledger-weekly.mjs';

const withFx = (fn) => async () => { const fx = makeFixture(); try { await fn(fx); } finally { fx.cleanup(); } };
const add = (id) => (recs) => { recs.push({ id, text: 'A rule.', status: 'active' }); return id; };
const NO_BUILTINS = { builtins: false };

test('editing rules with an unreadable store refuses, names the file and the code, and writes nothing', withFx((fx) => {
  const file = join(fx.dir, 'store', 'knowledge.json');
  mkdirSync(file, { recursive: true }); // a folder where the store should be: EISDIR on read
  const r = editKnowledge(add('one'), { file, ...NO_BUILTINS });
  assert.equal(r.ok, false);
  assert.match(r.reason, /^1 file not read: knowledge\.json \(E[A-Z]+\); nothing was written$/);
  assert.deepEqual(readdirSync(file), [], 'the folder is as it was');
  assert.deepEqual(readdirSync(join(fx.dir, 'store')), ['knowledge.json'], 'no temp or lock file was left');
}));

test('a missing store is no store yet: editing rules creates it, then adds to it', withFx((fx) => {
  const file = join(fx.dir, 'knowledge.json');
  assert.equal(readKnowledgeFile(file).error, undefined, 'a missing file carries no error');
  const made = editKnowledge(add('one'), { file, ...NO_BUILTINS });
  assert.equal(made.ok, true);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).records.length, 1);
  const more = editKnowledge(add('two'), { file, ...NO_BUILTINS });
  assert.equal(more.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).records.map((x) => x.id), ['one', 'two']);
}));

test('the raw reader marks an unreadable file with the code and keeps state missing, so session loading fails open', withFx((fx) => {
  const file = knowledgePath();
  mkdirSync(file, { recursive: true });
  const raw = readKnowledgeFile(file);
  assert.equal(raw.state, 'missing');
  assert.match(raw.error, /^E[A-Z]+$/);
  assert.deepEqual(raw.doc.records, []);
  const loaded = loadKnowledge({ force: true, builtins: false });
  assert.equal(loaded.fileState, 'missing');
  assert.deepEqual(loaded.records, []);
}));

test('the deny-override file: an unreadable one is not rewritten from an empty list; a missing one is created; the hook reader fails open', withFx((fx) => {
  const file = stateFile(DENY_OVERRIDES_FILE);
  mkdirSync(file, { recursive: true });
  const bad = addDenyOverrides(['a-rule']);
  assert.deepEqual(bad.added, []);
  assert.match(bad.error, /^1 file not read: knowledge-deny-overrides\.json \(E[A-Z]+\); nothing was written$/);
  assert.deepEqual(readdirSync(file), []);
  assert.equal(denyOverrides().size, 0, 'the reader for the hook fails open');
  // a missing file is the normal start
  const fx2 = makeFixture();
  try {
    assert.deepEqual(addDenyOverrides(['a-rule']).added, ['a-rule']);
    assert.deepEqual([...denyOverrides()], ['a-rule']);
  } finally { fx2.cleanup(); }
}));

// ---- the weekly run -----------------------------------------------------------------------------------------------------
const NOW = Date.parse('2026-12-13T12:00:00Z');

test('weekly run: a failing list leaves a note, the ledger still runs, the note is in the scout output and a good run removes it', withFx((fx) => {
  const dir = join(fx.stateDir, 'state', 'ledger');
  let ran = 0;
  const ledgerFn = () => { ran += 1; return 0; };
  const stderr = []; const orig = process.stderr.write;
  process.stderr.write = (s) => { stderr.push(String(s)); return true; };
  try {
    assert.equal(weeklyRun(['--html'], { dir, now: NOW, repeatsFn: () => { throw new Error('1 file not read: knowledge-fixes.jsonl (EISDIR); nothing was written'); }, ledgerFn }), 0);
  } finally { process.stderr.write = orig; }
  assert.equal(ran, 1, 'the ledger ran');
  const sentence = repeatsFailureSignal(dir);
  assert.match(sentence, /2026-12-13/);
  assert.match(sentence, /knowledge-fixes\.jsonl \(EISDIR\)/);
  // the scout shows it as its own signal, without a dispatch
  const res = runScript('scripts/detect.mjs', [], { cwd: fx.dir, timeout: 90000, env: { AGENT_COMPANION_STATE_DIR: fx.stateDir, AGENT_COMPANION_TRANSCRIPTS_ROOT: join(fx.dir, 'none') } });
  assert.equal(res.status, 0, res.stderr);
  const s = (res.json.signals || []).filter((x) => x.kind === 'repeat_list_failed');
  assert.equal(s.length, 1);
  assert.equal(s[0].dispatch, 'none');
  assert.equal(s[0].detail, sentence);
  assert.equal((res.json.signals || []).some((x) => x.kind === 'feature_deprecation_candidates'), false, 'the candidate signal is separate');
  // the next good run removes the note
  assert.equal(weeklyRun(['--html'], { dir, now: NOW + 864e5, repeatsFn: () => ({ items: 0 }), ledgerFn }), 0);
  assert.equal(ran, 2);
  assert.equal(existsSync(join(dir, 'repeats-failed.json')), false);
  assert.equal(repeatsFailureSignal(dir), null);
}));

test('weekly run: an unwritable ledger folder for the note never stops the ledger', withFx((fx) => {
  const blocker = join(fx.dir, 'file-not-folder');
  writeFileSync(blocker, 'x');
  let ran = 0;
  const orig = process.stderr.write; process.stderr.write = () => true;
  try {
    assert.equal(weeklyRun([], { dir: join(blocker, 'ledger'), now: NOW, repeatsFn: () => { throw new Error('boom'); }, ledgerFn: () => { ran += 1; return 4; } }), 4);
  } finally { process.stderr.write = orig; }
  assert.equal(ran, 1);
}));
