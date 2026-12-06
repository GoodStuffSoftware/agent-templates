// Session checkpoint, stage 1: scripts/lib/checkpoint.mjs and scripts/checkpoint.mjs. Temp dirs only; invented ids and paths.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, utimesSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import './isolate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FX = join(HERE, 'fixtures', 'checkpoint');
const CLI = join(HERE, '..', 'scripts', 'checkpoint.mjs');
const SID = '12345678-1111-4222-8333-444444444444';

const ROOT = mkdtempSync(join(tmpdir(), 'ac-checkpoint-'));
const STATE = join(ROOT, 'state-root');
const CFG = join(ROOT, 'cfg');
process.env.AGENT_COMPANION_STATE_DIR = STATE;
process.env.CLAUDE_CONFIG_DIR = CFG;

const lib = await import('../scripts/lib/checkpoint.mjs');
const fx = (n) => readFileSync(join(FX, n), 'utf8');
const ENV = { ...process.env, AGENT_COMPANION_STATE_DIR: STATE, CLAUDE_CONFIG_DIR: CFG };
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { env: ENV, encoding: 'utf8', windowsHide: true });
const fresh = (name, content = 'content\n') => { const f = join(ROOT, name); writeFileSync(f, content); return f; };
const sidDir = () => join(ROOT, 'tmp', 'claude', 'hashdir', SID, 'scratchpad');

test('parseTrigger: whole-line forms match, mentions and partial lines do not', () => {
  assert.equal(lib.parseTrigger(fx('prompt-wrapped.txt')), 'account-switch');
  assert.equal(lib.parseTrigger(fx('prompt-typed.txt')), 'account-switch');
  assert.equal(lib.parseTrigger(fx('prompt-markdown.txt')), 'account-switch');
  assert.equal(lib.parseTrigger(fx('prompt-quoted.txt')), null);
  assert.equal(lib.parseTrigger('CHECKPOINT: account switch'), null);
  assert.equal(lib.parseTrigger('hello\r\nCHECKPOINT: account switch (session-sync)\r\nbye'), 'account-switch');
  assert.equal(lib.parseTrigger(null), null);
});

test('parseTrigger: a fenced copy, a bullet, a mid-prose quote and a line past line 8 do not match', () => {
  const T = 'CHECKPOINT: account switch (session-sync)';
  assert.equal(lib.parseTrigger(`Docs:\n\`\`\`\n${T}\n\`\`\`\n`), null);
  assert.equal(lib.parseTrigger(`~~~\n${T}\n~~~`), null);
  assert.equal(lib.parseTrigger(`Notes:\n- ${T}\n`), null);
  assert.equal(lib.parseTrigger(`He wrote this earlier, quoting ${T} in a sentence.`), null);
  assert.equal(lib.parseTrigger(`${'filler\n'.repeat(8)}${T}`), null);
  assert.equal(lib.parseTrigger(`${'filler\n'.repeat(7)}${T}`), 'account-switch');
  // A fence that closed before the line does not hide it.
  assert.equal(lib.parseTrigger(`\`\`\`\ncode\n\`\`\`\n${T}`), 'account-switch');
});

test('sessionIdFromPath: hashed scratchpad path, and a non-matching path', () => {
  assert.equal(lib.sessionIdFromPath(`C:/Temp/claude/hashdir/${SID}/scratchpad/SESSION-STATE.md`), SID);
  assert.equal(lib.sessionIdFromPath(`C:\\Temp\\claude\\hashdir\\${SID}\\scratchpad\\x.md`), SID);
  assert.equal(lib.sessionIdFromPath('C:/Temp/notes/SESSION-STATE.md'), null);
});

test('findScratchpad: hashed dir is found; absent is null', () => {
  const tmp = join(ROOT, 'tmp');
  assert.equal(lib.findScratchpad(SID, tmp), null);
  mkdirSync(sidDir(), { recursive: true });
  assert.equal(lib.findScratchpad(SID, tmp), sidDir());
  assert.equal(lib.findScratchpad('00000000-0000-0000-0000-000000000000', tmp), null);
});

test('findTranscript finds <cfg>/projects/X/<sid>.jsonl', () => {
  assert.equal(lib.findTranscript(SID), null);
  const f = join(CFG, 'projects', 'proj-x', `${SID}.jsonl`);
  mkdirSync(dirname(f), { recursive: true });
  copyFileSync(join(FX, 'transcript-212k.jsonl'), f);
  assert.equal(lib.findTranscript(SID), f);
});

test('verifyFiles: each failure names its reason; a fresh non-empty file passes', () => {
  const ok = fresh('ok.md');
  const blank = fresh('blank.md', '  \n\t\n');
  const empty = fresh('empty.md', '');
  const stale = fresh('stale.md');
  const old = new Date(Date.now() - 2 * 3600 * 1000);
  utimesSync(stale, old, old);
  const since = Date.now() - 60 * 1000;
  const r = lib.verifyFiles([ok, join(ROOT, 'missing.md'), empty, blank, ROOT, stale], { sinceMs: since });
  assert.equal(r.ok, false);
  const why = Object.fromEntries(r.results.map((x) => [x.path, x.ok ? 'ok' : x.reason]));
  assert.equal(why[ok], 'ok');
  assert.match(why[join(ROOT, 'missing.md')], /does not exist/);
  assert.match(why[empty], /empty/);
  assert.match(why[blank], /whitespace/);
  assert.match(why[ROOT], /not a file/);
  assert.match(why[stale], /not written by this checkpoint/);
  assert.equal(lib.verifyFiles([ok], { sinceMs: since }).ok, true);
});

test('buildMarker: exact keys, v 1, ISO UTC, bad reason throws', () => {
  const m = lib.buildMarker({ reason: 'phase-boundary', files: [join(ROOT, 'a.md')], summaryChars: 10 });
  assert.deepEqual(Object.keys(m), ['v', 'at', 'reason', 'files', 'summaryChars']);
  assert.equal(m.v, 1);
  assert.ok(m.at.endsWith('Z') && Number.isFinite(Date.parse(m.at)));
  assert.throws(() => lib.buildMarker({ reason: 'nope', files: ['x'], summaryChars: 1 }));
});

test('CLI write, success: marker shape, summaryChars, COMPACT last line', () => {
  const state = fresh('state-a.md', fx('state-ok.md'));
  const other = fresh('decisions.md', 'one decision\n');
  const sid = 'aaaaaaaa-0000-4000-8000-000000000001';
  const r = cli('write', '--reason', 'account-switch', '--state', state, '--session', sid, '--file', other);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const m = JSON.parse(readFileSync(lib.markerPath(sid), 'utf8'));
  assert.deepEqual(Object.keys(m), ['v', 'at', 'reason', 'files', 'summaryChars']);
  assert.equal(m.reason, 'account-switch');
  assert.equal(m.summaryChars, fx('state-ok.md').length);
  assert.equal(m.files.length, 2);
  assert.match(m.files[0].replace(/\\/g, '/'), /state-a\.md$/);
  const lines = r.stdout.trim().split('\n');
  assert.match(lines[0], /^CHECKPOINT ok: 2 files verified/);
  assert.match(lines[lines.length - 1], /^COMPACT:/);
});

test('CLI write, failure: old marker byte-identical, no .tmp left, exit 2', () => {
  const sid = 'aaaaaaaa-0000-4000-8000-000000000002';
  const good = fresh('state-b.md', fx('state-ok.md'));
  assert.equal(cli('write', '--reason', 'phase-boundary', '--state', good, '--session', sid).status, 0);
  const before = readFileSync(lib.markerPath(sid));
  const blank = fresh('state-blank.md', fx('state-blank.md'));
  const r = cli('write', '--reason', 'phase-boundary', '--state', blank, '--session', sid);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /FAIL .*state-blank\.md: whitespace only/);
  assert.ok(before.equals(readFileSync(lib.markerPath(sid))));
  assert.deepEqual(readdirSync(dirname(lib.markerPath(sid))).filter((n) => n.endsWith('.tmp')), []);
});

test('compactAdvice table', () => {
  assert.match(lib.compactAdvice({ ctx: 212000, minTokens: 140000, verified: true }), /safe=yes worthwhile=yes/);
  assert.match(lib.compactAdvice({ ctx: 64000, minTokens: 140000, verified: true }), /worthwhile=no .*not worth it/);
  assert.match(lib.compactAdvice({ ctx: null, verified: true }), /worthwhile=unknown/);
  assert.match(lib.compactAdvice({ ctx: 212000, verified: true, reason: 'account-switch' }), /before the account switch/);
  assert.doesNotMatch(lib.compactAdvice({ ctx: 212000, verified: true, reason: 'phase-boundary' }), /before the account switch/);
  assert.match(lib.compactAdvice({ ctx: 212000, verified: false }), /safe=no/);
});

test('CLI record: writes lead-<sid8>-auto-handoff.md, non-empty, token redacted', () => {
  const sid = 'bbbbbbbb-0000-4000-8000-000000000003';
  const tr = join(FX, 'transcript-212k.jsonl');
  const r = cli('record', '--session', sid, '--cwd', ROOT, '--transcript', tr);
  assert.equal(r.status, 0, r.stderr);
  const file = r.stdout.trim();
  assert.equal(file.replace(/\\/g, '/').split('/').pop(), 'lead-bbbbbbbb-auto-handoff.md');
  assert.equal(file, lib.leadRecordPath(sid));
  const text = readFileSync(file, 'utf8');
  assert.ok(text.length > 0);
  assert.ok(!text.includes('ghp_0123456789abcdefghij'));
  assert.match(text, /\[REDACTED|redacted/i);
});

test('CLI usage errors exit 1; status with no marker exits 4', () => {
  const state = fresh('state-c.md', 'x\n');
  assert.equal(cli('write', '--state', state).status, 1);
  assert.equal(cli('write', '--reason', 'bogus', '--state', state).status, 1);
  assert.equal(cli('write', '--reason', 'account-switch').status, 1);
  assert.equal(cli('status', '--session', 'cccccccc-0000-4000-8000-000000000004').status, 4);
  assert.equal(cli('bogus').status, 1);
});

test('advise: an automatic pre-compact marker is not a verified offload (safe=no); a model checkpoint is (safe=yes)', () => {
  const none = 'cccccccc-0000-4000-8000-000000000005';
  const auto = 'cccccccc-0000-4000-8000-000000000006';
  const model = 'cccccccc-0000-4000-8000-000000000007';
  const f = fresh('state-advise.md', 'x\n');
  lib.writeMarkerAtomic(auto, lib.buildMarker({ reason: 'pre-compact', files: [f], summaryChars: 0 }));
  lib.writeMarkerAtomic(model, lib.buildMarker({ reason: 'phase-boundary', files: [f], summaryChars: 2 }));
  const say = (sid) => cli('advise', '--session', sid).stdout;
  assert.match(say(none), /COMPACT: safe=no/);
  assert.match(say(auto), /COMPACT: safe=no/);
  assert.match(say(model), /COMPACT: safe=yes/);
});
