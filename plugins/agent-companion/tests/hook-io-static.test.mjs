// A hook must read its input and write its reply through the seam (hooks/lib/hook-io.mjs, hooks/lib/context.mjs), because under the
// hook dispatcher the script is a worker thread: fd 0 and fd 1 there are the dispatcher's, not the handler's, so a direct
// readFileSync(0) or writeSync(1) would read nothing / write into the dispatcher's own reply. This test bans both anywhere under
// hooks/ except the two seam files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { PLUGIN_ROOT } from './helpers.mjs';

const HOOKS = join(PLUGIN_ROOT, 'hooks');
const SEAM_FILES = new Set(['lib/context.mjs', 'lib/hook-io.mjs']); // paths under hooks/, forward slashes

// What a hook may not do directly. Each pattern also catches the spaced and the named-descriptor forms.
const FORBIDDEN = [
  { re: /\breadFileSync\s*\(\s*0\b/, what: 'readFileSync(0 ...) reads fd 0: use readStdin() or readStdinRaw()' },
  { re: /\breadFileSync\s*\(\s*(['"`])\/dev\/stdin\1/, what: "readFileSync('/dev/stdin') reads fd 0: use readStdin() or readStdinRaw()" },
  { re: /\breadFileSync\s*\(\s*process\.stdin\.fd\b/, what: 'readFileSync(process.stdin.fd ...) reads fd 0: use readStdin() or readStdinRaw()' },
  { re: /\breadSync\s*\(\s*0\b/, what: 'readSync(0 ...) reads fd 0: use readStdin() or readStdinRaw()' },
  { re: /\bwriteSync\s*\(\s*1\b/, what: 'writeSync(1 ...) writes fd 1: use writeAndExit() or process.stdout.write' },
  { re: /\bwriteFileSync\s*\(\s*(?:1\b|(['"`])\/dev\/stdout\1|process\.stdout\.fd\b)/, what: 'writeFileSync to fd 1: use writeAndExit() or process.stdout.write' },
];

// Violations in one file's text: [{ line, what, text }].
export function findViolations(text) {
  const out = [];
  text.split(/\r?\n/).forEach((text1, i) => {
    for (const { re, what } of FORBIDDEN) if (re.test(text1)) out.push({ line: i + 1, what, text: text1.trim() });
  });
  return out;
}

function hookFiles(dir = HOOKS) {
  const files = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) files.push(...hookFiles(p));
    else if (/\.(mjs|js|cjs)$/.test(e.name)) files.push(p);
  }
  return files;
}

test('no hook reads fd 0 or writes fd 1 directly, except the seam files', () => {
  const found = [];
  let scanned = 0;
  for (const f of hookFiles()) {
    const rel = relative(HOOKS, f).split(sep).join('/');
    if (SEAM_FILES.has(rel)) continue;
    scanned++;
    for (const v of findViolations(readFileSync(f, 'utf8'))) found.push(`hooks/${rel}:${v.line}  ${v.what}\n    ${v.text}`);
  }
  assert.ok(scanned > 100, `scanned ${scanned} files: the walk found the hooks`);
  assert.deepEqual(found, [], `direct stdio under hooks/:\n${found.join('\n')}`);
});

test('the seam files exist and are the only holders of the direct calls', () => {
  const holders = hookFiles().filter((f) => findViolations(readFileSync(f, 'utf8')).length).map((f) => relative(HOOKS, f).split(sep).join('/')).sort();
  assert.deepEqual(holders, ['lib/context.mjs', 'lib/hook-io.mjs']);
});

test('the scan catches a planted readFileSync(0 and writeSync(1, and every spelling of them', () => {
  const planted = [
    "const raw = readFileSync(0, 'utf8');",
    "const raw = fs.readFileSync( 0 );",
    "const raw = readFileSync('/dev/stdin', 'utf8');",
    'const raw = readFileSync(process.stdin.fd, "utf8");',
    'readSync(0, buf, 0, 10, null);',
    'writeSync(1, text);',
    'fs.writeSync( 1, buf, off, len);',
    "writeFileSync('/dev/stdout', text);",
    'writeFileSync(1, text);',
  ];
  for (const line of planted) assert.equal(findViolations(`import x from 'y';\n${line}\n`).length, 1, line);
  assert.equal(findViolations(`import x from 'y';\n${planted[0]}\n`)[0].line, 2);
});

test('the scan leaves other reads and writes alone', () => {
  const fine = [
    "const j = JSON.parse(readFileSync(path, 'utf8'));",
    'readFileSync(0x10)', // not fd 0 spelled out as a literal zero: a different number
    'writeSync(fd, text);',
    'writeSync(10, text);',
    "writeFileSync(file, 'x');",
    'process.stdout.write(text);',
    'const n = readStdinRaw();',
  ];
  for (const line of fine) assert.deepEqual(findViolations(line), [], line);
});
