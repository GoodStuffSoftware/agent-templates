// Spill files of the hook dispatcher (hooks/lib/dispatch-spill.mjs): a merged context over Claude Code's 10,000-character cap keeps
// whole handler contexts inline, writes the rest to a file under the plugin's state directory and says where in one pointer line;
// the run's `dispatch` hook-timing row records `spilled`. The merge itself is tests/dispatch-merge-exit-cap.test.mjs.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeFixture, childEnv, readJsonl, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import { mergeResults, CONTEXT_CAP } from '../hooks/lib/dispatch-merge.mjs';
import { applySpills, SPILL_KEEP_MS } from '../hooks/lib/dispatch-spill.mjs';

const DISPATCH = join(PLUGIN_ROOT, 'hooks', 'dispatch.mjs');
const root = mkdtempSync(join(realTmpdir(), `ac-dspill-${process.pid}-`));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

const res = (id, stdout) => ({ id, exit: 0, stdout, stderr: '', timedOut: false, crashed: false });
const sctx = (s) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: s } });
const bigLines = (tag, n) => Array.from({ length: n }, (_, i) => `${tag} line ${i}`).join('\n');

function merged(parts) {
  const r = mergeResults({ event: 'SessionStart', results: parts.map((p, i) => res(`h${i}`, sctx(p))) });
  return { stdout: r.stdout, stderr: '', exit: 0, meta: r.meta };
}

test('applySpills: writes the overflow to a file and puts its path in the pointer line', async () => {
  const parts = [bigLines('one', 300), bigLines('two', 300), bigLines('three', 300)];
  const run = merged(parts);
  assert.ok(run.meta.spilled > 0);
  const dir = join(root, 'unit', 'dispatch-spill');
  await applySpills(run, { dir, event: 'SessionStart', nowMs: 1000, pid: 7 });
  const ctx = JSON.parse(run.stdout).hookSpecificOutput.additionalContext;
  assert.ok(ctx.length <= CONTEXT_CAP, `${ctx.length}`);
  assert.ok(!ctx.includes('@@AC-SPILL'), 'the token is gone');
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  const path = join(dir, files[0]);
  assert.ok(ctx.includes(path), 'the pointer line names the file');
  assert.equal(readFileSync(path, 'utf8'), run.meta.spills[0].text);
  assert.equal(run.meta.chars, run.stdout.length, 'chars is what is printed');
  assert.equal(`${ctx.slice(0, ctx.lastIndexOf('\n\n[agent-companion]'))}\n\n${readFileSync(path, 'utf8')}`, parts.join('\n\n'));
});

test('applySpills: nothing spilled changes nothing; an unwritable folder says so in the pointer and does not throw', async () => {
  const none = mergeResults({ event: 'SessionStart', results: [res('a', sctx('a')), res('b', sctx('b'))] });
  const run = { stdout: none.stdout, meta: none.meta };
  await applySpills(run, { dir: join(root, 'never') });
  assert.equal(run.stdout, none.stdout);
  assert.equal(existsSync(join(root, 'never')), false);

  const blocker = join(root, 'a-file');
  writeFileSync(blocker, 'x'); // a folder cannot be created under a file
  const bad = merged([bigLines('one', 400), bigLines('two', 400)]);
  await applySpills(bad, { dir: join(blocker, 'sub') });
  const badCtx = JSON.parse(bad.stdout).hookSpecificOutput.additionalContext;
  assert.match(badCtx, /more characters did not fit and could not be saved./);
  assert.ok(!badCtx.includes('were saved to'), 'the pointer does not claim a file');
  assert.equal(bad.meta.spillFailed, bad.meta.spilled);
});

test('applySpills: files older than a week are removed, newer ones stay', async () => {
  const dir = join(root, 'prune', 'dispatch-spill');
  mkdirSync(dir, { recursive: true });
  const old = join(dir, 'spill-old.txt');
  const fresh = join(dir, 'spill-fresh.txt');
  writeFileSync(old, 'o');
  writeFileSync(fresh, 'f');
  const nowMs = Date.now();
  const t = new Date(nowMs - SPILL_KEEP_MS - 60000);
  utimesSync(old, t, t);
  await applySpills(merged([bigLines('one', 400), bigLines('two', 400)]), { dir, nowMs, event: 'SessionStart' });
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(fresh), true);
});

// ---- through the entry point ------------------------------------------------------------------------------------------------------
function writeFixtureRegistry(name, handlers) {
  const dir = join(root, 'reg', name, 'hooks');
  mkdirSync(dir, { recursive: true });
  const rows = [];
  handlers.forEach(([hname, text], i) => {
    writeFileSync(join(dir, `${hname}.mjs`), `process.stdout.write(${JSON.stringify(sctx(text))});\nprocess.exit(0);\n`);
    rows.push({ id: `SessionStart.${hname}.${i}`, event: 'SessionStart', matcher: '', args: [`${hname}.mjs`], timeout: 5 });
  });
  const file = join(dir, 'handlers.json');
  writeFileSync(file, JSON.stringify(rows));
  return file;
}
function cli(registry, sessionId) {
  const e = childEnv({});
  e.AC_DISPATCH_REGISTRY = registry;
  const r = spawnSync(process.execPath, [DISPATCH, '--event', 'SessionStart'], {
    windowsHide: true, input: JSON.stringify({ session_id: sessionId, hook_event_name: 'SessionStart' }), encoding: 'utf8', env: e, timeout: 60000,
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('dispatch.mjs: an over-cap merge prints the cap, writes the spill file and records spilled on the dispatch row', () => {
  const fx = makeFixture();
  try {
    const parts = [bigLines('one', 250), bigLines('two', 250), bigLines('three', 250), bigLines('four', 250)];
    const reg = writeFixtureRegistry('over', parts.map((p, i) => [`h${i}`, p]));
    const r = cli(reg, 'sess-spill');
    assert.equal(r.status, 0);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.ok(ctx.length <= CONTEXT_CAP, `${ctx.length}`);
    assert.ok(ctx.startsWith(`${parts[0]}\n\n${parts[1]}\n\n`), 'whole contexts, registry order');
    const dir = join(fx.stateDir, 'state', 'dispatch-spill');
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    const spilledText = readFileSync(join(dir, files[0]), 'utf8');
    assert.ok(ctx.includes(join(dir, files[0])), 'the pointer names the file');
    assert.equal(`${ctx.slice(0, ctx.lastIndexOf('\n\n[agent-companion]'))}\n\n${spilledText}`, parts.join('\n\n'));
    const d = readJsonl(join(fx.stateDir, 'telemetry', 'hook-timing.jsonl')).filter((x) => x.hook === 'dispatch');
    assert.equal(d.length, 1);
    assert.equal(d[0].spilled, spilledText.length);
    assert.equal(d[0].over, true);
    assert.equal(d[0].chars, r.stdout.length);
  } finally { fx.cleanup(); }
});

test('dispatch.mjs: under the cap there is no spill file and no spilled field', () => {
  const fx = makeFixture();
  try {
    const reg = writeFixtureRegistry('under', [['h0', 'small one'], ['h1', 'small two']]);
    const r = cli(reg, 'sess-nospill');
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, 'small one\n\nsmall two');
    assert.equal(existsSync(join(fx.stateDir, 'state', 'dispatch-spill')), false);
    const d = readJsonl(join(fx.stateDir, 'telemetry', 'hook-timing.jsonl')).filter((x) => x.hook === 'dispatch');
    assert.equal(d.length, 1);
    assert.equal('spilled' in d[0], false);
  } finally { fx.cleanup(); }
});
