// A hook handler that blocks in a synchronous child-process call holds its worker thread, and worker.terminate() cannot interrupt
// a native call. The dispatcher still ends (it kills itself after the reply, tests/dispatch-worker-safety.test.mjs), but a handler
// that stays stuck past its row timeout is a handler whose verdict is lost, so the primary defence is this static test: every
// spawnSync / execSync / execFileSync (and the proc.mjs "Hidden" wrappers) that a registry row's handler can reach passes a timeout
// below the row's own, unless the row has `"isolate": "process"` (its own child process, which a kill ends) -- docs/adr/0013-hook-dispatcher.md,
// "A stuck worker".
//
// "Reach" is the import graph: static imports and dynamic import() of a literal relative path, from the row's script. That is wider
// than what a handler calls (a module may be imported for one pure helper and hold a git call in another function), so a call in
// the graph that no hook path runs sits in ALLOWED below with the reason, keyed by file and top-level function. The test fails for a
// stale entry too, so the list cannot rot.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, resolve, relative, sep } from 'node:path';
import { realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import { timeoutMs, isolatesProcess } from '../hooks/lib/dispatch-run.mjs';
import { HOOK_DEADLINE_MS } from '../scripts/git-brief.mjs';

const HOOKS = join(PLUGIN_ROOT, 'hooks');
const SYNC_CALL = /(?<![\w$])(?:[\w$]+\s*\.\s*)?(spawnSync|execSync|execFileSync)(Hidden)?\s*\(/g;

// ---- the scan --------------------------------------------------------------------------------------------------------------------
const blankComments = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  .replace(/(^|[^:\\'"`])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));

/** The text between the parenthesis at src[open] and its match, skipping quoted text. */
function balanced(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return src.slice(open + 1, i);
  }
  return src.slice(open + 1);
}

/** The expression after `timeout:` (or the shorthand `timeout`) in a call's argument text, or null. */
function timeoutExpr(args) {
  const m = /(?<![\w$.])timeout\s*(:|(?=[,}\s]))/.exec(args);
  if (!m) return null;
  if (m[1] !== ':') return 'timeout';
  let depth = 0;
  let i = m.index + m[0].length;
  const start = i;
  for (; i < args.length; i++) {
    const c = args[i];
    if (c === '"' || c === "'" || c === '`') { for (i++; i < args.length && args[i] !== c; i++) if (args[i] === '\\') i++; continue; }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) { if (depth === 0) break; depth--; } else if (c === ',' && depth === 0) break;
  }
  return args.slice(start, i).trim();
}

/** Milliseconds an expression evaluates to, reading same-file `const NAME = expr;` declarations before `at`; NaN when it cannot be told. */
function evalMs(expr, src, at, depth = 0) {
  if (depth > 4 || !expr) return NaN;
  // A member chain (o.timeoutMs) is unknown; every other free name is a same-file declaration or unknown.
  let e = expr.replace(/(?<![\w$.])(?!(?:Math|Number)\b)[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)+(?!\s*\()/g, 'NaN');
  e = e.replace(/(?<![\w$.])([A-Za-z_$][\w$]*)(?![\w$(])(?!\s*:)/g, (name) => {
    if (['Math', 'Number', 'Infinity', 'NaN'].includes(name)) return name;
    const decls = [...src.slice(0, at).matchAll(new RegExp(`(?:const|let)\\s+${name.replace(/\$/g, '\\$')}\\s*=\\s*([^;\\n]+)`, 'g'))];
    if (!decls.length) return 'NaN';
    const v = evalMs(decls[decls.length - 1][1], src, at, depth + 1);
    return Number.isNaN(v) ? 'NaN' : String(v);
  });
  if (!/^[\d\s.+\-*/()?|:,<>=!&]*$/.test(e.replace(/\b(?:Math|Number|NaN|Infinity|max|min)\b/g, ''))) return NaN;
  try { const v = Function(`"use strict"; return (${e});`)(); return typeof v === 'number' ? v : NaN; } catch { return NaN; }
}

/** The top-level function a position sits in: the nearest preceding column-0 `function X` / `const X = (...) =>`. */
function enclosing(src, at) {
  const head = src.slice(0, at);
  const re = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)|^(?:export\s+)?(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\(|function|[\w$]+\s*=>)/gm;
  let name = '(top level)';
  for (const m of head.matchAll(re)) name = m[1] || m[2];
  return name;
}

const IMPORT_RE = /(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*['"](\.{1,2}\/[^'"]+)['"]/g;

/** Every sync child-process call reachable from a script, with the smallest timeout of the rows that reach it. */
export function scanSyncCalls(hooksDir, rows) {
  const reach = new Map(); // file -> { minMs, rows:Set }
  const walk = (file, row, seen) => {
    if (seen.has(file)) return;
    seen.add(file);
    const ms = timeoutMs(row);
    const e = reach.get(file) || { minMs: Infinity, rows: new Set() };
    e.minMs = Math.min(e.minMs, ms); e.rows.add(row.id);
    reach.set(file, e);
    let src;
    try { src = blankComments(readFileSync(file, 'utf8')); } catch { return; }
    for (const m of src.matchAll(IMPORT_RE)) {
      const t = resolve(dirname(file), m[1]);
      if (/\.(?:mjs|js|cjs)$/.test(t) && existsSync(t)) walk(t, row, seen);
    }
  };
  for (const row of rows) if (!isolatesProcess(row)) walk(join(hooksDir, String(row.args[0]).replace(/^.*[\\/]/, '')), row, new Set());
  const sites = [];
  for (const [file, e] of reach) {
    const src = blankComments(readFileSync(file, 'utf8'));
    for (const m of src.matchAll(SYNC_CALL)) {
      const open = m.index + m[0].length - 1;
      const args = balanced(src, open);
      const expr = timeoutExpr(args);
      const ms = expr === null ? NaN : evalMs(expr, src, open);
      const key = `${relative(dirname(hooksDir), file).split(sep).join('/')}::${enclosing(src, m.index)}`;
      sites.push({
        key, line: src.slice(0, m.index).split('\n').length, call: m[1] + (m[2] || ''), expr, ms, rowMs: e.minMs, rows: [...e.rows],
        ok: Number.isFinite(ms) && ms > 0 && ms < e.minMs,
      });
    }
  }
  return sites;
}

// ---- calls in the graph that no hook path runs, or that are bounded by something the scan cannot read ------------------------------
// key: file::function. `why` says which. `check` re-proves a bound the scan cannot evaluate.
const ALLOWED = [
  { key: 'hooks/bash-tail.mjs::ciShadowMain', why: 'runs only in the detached copy of this script (`--ci-shadow`), a process of its own that the dispatcher does not wait for' },
  { key: 'scripts/lib/code-index/grep-compat.mjs::runOriginal', why: 'reached from ciShadowMain only (the detached copy), never from the hook body' },
  { key: 'scripts/lib/code-index/grep-compat.mjs::gitIgnored', why: 'the index walk of the code-index CLI; the hook reads the index (dbIndex, parseGrepCommand, compileGrepPattern) and never walks' },
  { key: 'scripts/lib/code-index/repos.mjs::git', why: 'the CLI and the indexer; hooks import hashId, normPath and readHead (file reads) from this module' },
  { key: 'scripts/worktree-remove-safe.mjs::findWorktree', why: 'a CLI; hooks/lib/worktree-remove.mjs imports findLinks, a file-system walk with its own entry and time cap' },
  { key: 'scripts/worktree-remove-safe.mjs::run', why: 'the CLI entry of the script; the hook module imports findLinks only' },
  { key: 'scripts/lib/publication-sweep.mjs::run', why: 'imported for normalizeGitUrl (a string function); the git sweep is a CLI' },
  { key: 'scripts/lib/leak-scan-core.mjs::listCommittableFiles', why: 'reached through publication-sweep only; the leak scan is a CLI' },
  { key: 'scripts/lib/leak-scan-core.mjs::mainCheckoutDir', why: 'reached through publication-sweep only; the leak scan is a CLI' },
  { key: 'scripts/lib/leak-scan-core.mjs::ownRepoNames', why: 'reached through publication-sweep only; the leak scan is a CLI' },
  { key: 'scripts/lib/ci-status.mjs::defaultExec', why: 'imported for githubOwnerRepoFromUrl and repoCacheKey (string functions); the CI lookup is a CLI' },
  { key: 'scripts/lib/git-env.mjs::gitClean', why: 'reached through publication-sweep for cleanGitEnv (an environment builder); the git helpers are CLI code' },
  { key: 'scripts/lib/git-env.mjs::gitIsolated', why: 'reached through publication-sweep for cleanGitEnv (an environment builder); the git helpers are CLI code' },
  { key: 'scripts/git-brief.mjs::killTree', why: 'text of a child node runner (FETCH_RUNNER), not code of the worker; the parent bounds the runner with a timeout and a SIGKILL' },
  { key: 'scripts/git-brief.mjs::fetchEnv', why: 'text of a child node runner (ORPHAN_KILLER), not code of the worker; it runs after a fetch timeout, outside the git-brief deadline' },
  {
    key: 'scripts/git-brief.mjs::git', why: 'timeout is the smaller of the per-call figure and what is left of RUN.deadline, which is HOOK_DEADLINE_MS',
    check: () => assert.ok(HOOK_DEADLINE_MS < 5000, 'git-brief caps every git call at its hook deadline, inside the 5 s row timeout'),
  },
  {
    key: 'scripts/git-brief.mjs::runFetch', why: 'cap (inside the hook deadline) plus a 2 s backstop; the fetch is a node runner that kills the git tree itself',
    check: () => assert.ok(HOOK_DEADLINE_MS + 2000 < 5000, 'the fetch backstop stays inside the 5 s row timeout'),
  },
  {
    key: 'hooks/lib/git-scope.mjs::git', why: 'the caller passes the smaller of GIT_MS and what is left of TOTAL_MS, shared by all calls for one command',
    check: () => assert.ok(constant('lib/git-scope.mjs', 'TOTAL_MS') < 5000, 'the stopped-worker git checks stay inside the 5 s row timeout'),
  },
  {
    key: 'hooks/lib/push-delete-guard.mjs::gitRunner', why: 'only poll-guard runs the guard; other hooks import the module for its message through designed-denies',
    check: () => assert.ok(constant('lib/push-delete-guard.mjs', 'SHARED_MS') < timeoutMs(registry().find((r) => r.id === 'pretooluse.poll-guard')), 'the guard stays inside the poll-guard row timeout'),
  },
];
const constant = (file, name) => Number(new RegExp(`const ${name} = (\\d+)`).exec(readFileSync(join(HOOKS, file), 'utf8'))?.[1]);
const allowedKey = (s) => ALLOWED.find((a) => s.key === a.key || (s.key.startsWith(a.key + '::')));

// The sanctioned wrappers: they pass the caller's options through, so the callers' calls are the ones that count.
const WRAPPER_FILES = ['scripts/lib/proc.mjs'];

function violations(sites) {
  return sites.filter((s) => !s.ok && !allowedKey(s) && !WRAPPER_FILES.some((w) => s.key.startsWith(w + '::')))
    .map((s) => `${s.key} line ${s.line}: ${s.call}() ${s.expr === null ? 'has no timeout' : `has timeout ${s.expr} (${Number.isFinite(s.ms) ? s.ms + ' ms' : 'not readable'})`}, `
      + `but the rows ${s.rows.slice(0, 3).join(', ')}${s.rows.length > 3 ? ' ...' : ''} time out at ${s.rowMs} ms. Pass a literal or const timeout below that, or set "isolate": "process" on the rows.`);
}

const registry = () => JSON.parse(readFileSync(join(HOOKS, 'handlers.json'), 'utf8').replace(/^﻿/, ''));

test('every sync child-process call a hook handler can reach has a timeout below its row timeout', () => {
  const sites = scanSyncCalls(HOOKS, registry());
  assert.ok(sites.length > 10, `the scan found ${sites.length} calls: it is not reading the import graph`);
  assert.deepEqual(violations(sites), []);
});

test('the allow list has no stale entry, and each bound it asserts holds', () => {
  const sites = scanSyncCalls(HOOKS, registry());
  const stale = ALLOWED.filter((a) => !sites.some((s) => !s.ok && (s.key === a.key)));
  assert.deepEqual(stale.map((a) => a.key), [], 'an allowed call that is gone, or that now carries a good timeout: remove its entry');
  for (const a of ALLOWED) if (a.check) a.check();
});

test('the scan reads real call sites: main-checkout-guard (2000 ms) and scout-surface (5000 ms) are bounded', () => {
  const sites = scanSyncCalls(HOOKS, registry());
  const g = sites.find((s) => s.key.startsWith('hooks/lib/main-checkout-guard.mjs::'));
  assert.ok(g && g.ok && g.ms === 2000, JSON.stringify(g));
  const sc = sites.find((s) => s.key.startsWith('hooks/scout-surface.mjs::'));
  assert.ok(sc && sc.ok, JSON.stringify(sc));
});

// ---- the rule on fixtures --------------------------------------------------------------------------------------------------------
const root = mkdtempSync(join(realTmpdir(), `ac-dsync-${process.pid}-`));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

test('the rule flags a missing, too-long or unreadable timeout and accepts a short one or isolate: "process" (fixture registry)', () => {
  const dir = join(root, 'hooks');
  mkdirSync(join(dir, 'lib'), { recursive: true });
  const put = (f, s) => writeFileSync(join(dir, f), s);
  put('none.mjs', "import { spawnSync } from 'node:child_process';\nspawnSync('git', ['status'], { windowsHide: true });\n");
  put('long.mjs', "import { execFileSync } from 'node:child_process';\nconst LIMIT = 9000;\nexecFileSync('git', [], { timeout: LIMIT });\n");
  put('short.mjs', "import { execSync } from 'node:child_process';\nconst T = 1500;\nexecSync('git status', { timeout: T + 500 });\n");
  put('computed.mjs', "import { spawnSync } from 'node:child_process';\nexport function f(o) { return spawnSync('git', [], { timeout: o.ms, windowsHide: true }); }\n");
  put('via-lib.mjs', "import './lib/deep.mjs';\n");
  put('lib/deep.mjs', "import { execFileSync } from 'node:child_process';\nexport const g = () => execFileSync('git', [], { windowsHide: true });\n");
  put('lazy.mjs', "const m = await import('./lib/deep.mjs');\n");
  put('commented.mjs', "// spawnSync('git', [])\n/* execSync('x', {}) */\nexport const x = 1;\n");
  put('wrapped.mjs', "import { spawnSyncHidden } from './lib/proc.mjs';\nspawnSyncHidden('git', [], { timeout: 100 });\nspawnSyncHidden('git', []);\n");
  put('spread.mjs', "import { spawnSync } from 'node:child_process';\nconst opts = {};\nspawnSync('git', [], { ...opts });\n");
  const mk = (id, script, extra = {}) => ({ id, event: 'PreToolUse', matcher: '', args: [script], timeout: 5, ...extra });
  const rows = [
    mk('a', 'none.mjs'), mk('b', 'long.mjs'), mk('c', 'short.mjs'), mk('d', 'computed.mjs'), mk('e', 'via-lib.mjs'),
    mk('f', 'lazy.mjs', { isolate: 'process' }), mk('g', 'commented.mjs'), mk('h', 'wrapped.mjs'), mk('i', 'spread.mjs'),
  ];
  const sites = scanSyncCalls(dir, rows);
  const bad = Object.fromEntries(violations(sites).map((v) => [v.split(':')[0].replace(/^.*\//, ''), v]));
  assert.deepEqual(Object.keys(bad).sort(), ['computed.mjs', 'deep.mjs', 'long.mjs', 'none.mjs', 'spread.mjs', 'wrapped.mjs']);
  assert.match(bad['none.mjs'], /has no timeout/);
  assert.match(bad['long.mjs'], /timeout LIMIT \(9000 ms\)/);
  assert.match(bad['computed.mjs'], /not readable/);
  assert.equal(sites.filter((s) => s.key.endsWith('short.mjs::(top level)')).every((s) => s.ok && s.ms === 2000), true, 'a const plus an offset is read');
  assert.equal(sites.filter((s) => s.key.includes('lib/deep.mjs')).length, 1, 'a module reached only through the isolated row (lazy) still counts through via-lib');
  assert.equal(sites.some((s) => s.key.includes('commented.mjs')), false, 'comments are not calls');
  assert.equal(sites.filter((s) => s.key.includes('wrapped.mjs')).length, 2, 'the Hidden wrappers count');
});

test('the scan keys a call by its top-level function', () => {
  const dir = join(root, 'hooks2');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'h.mjs'), "import { spawnSync } from 'node:child_process';\nexport function alpha() {\n  const x = 1;\n  return spawnSync('git', [], { windowsHide: true });\n}\nexport const beta = (a) => spawnSync('git', [a], { timeout: 10, windowsHide: true });\n");
  const sites = scanSyncCalls(dir, [{ id: 'z', event: 'Stop', args: ['h.mjs'], timeout: 5 }]);
  assert.deepEqual(sites.map((s) => [s.key.split('::')[1], s.ok]), [['alpha', false], ['beta', true]]);
});
