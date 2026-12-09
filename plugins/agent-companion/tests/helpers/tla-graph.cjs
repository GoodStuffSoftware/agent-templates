// Scan for tests/dispatch-worker-safety.test.mjs. Run as:
//   node --experimental-vm-modules --no-warnings tla-graph.cjs <hooksDir> [<registry file>]
// (the flag is needed for V8's own parse through vm.SourceTextModule#hasTopLevelAwait, so the test runs this in a child process).
//
// For each distinct script of the registry (default <hooksDir>/handlers.json) it prints, as one JSON array:
//   { script, selfTla, asyncDeps: [modules of its STATIC relative import graph, entry excluded, that have top-level await],
//     exitDeps: [library modules reached by any literal relative import, entry excluded, with a top-level process.exit],
//     rows: [{ id, isolate }] }
// Dynamic import() is not followed: a module reached only that way is not part of the graph V8 evaluates before the entry's body.
'use strict';
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const hooksDir = path.resolve(process.argv[2]);
const registry = process.argv[3] ? path.resolve(process.argv[3]) : path.join(hooksDir, 'handlers.json');
const info = new Map();

function load(file) {
  if (info.has(file)) return info.get(file);
  let r;
  try {
    const m = new vm.SourceTextModule(fs.readFileSync(file, 'utf8'), { identifier: file });
    const specs = (m.moduleRequests || m.dependencySpecifiers.map((specifier) => ({ specifier }))).map((q) => q.specifier);
    r = {
      tla: m.hasTopLevelAwait(),
      deps: specs.filter((s) => s.startsWith('.')).map((s) => path.resolve(path.dirname(file), s)),
    };
  } catch (e) {
    r = { tla: false, deps: [], error: String((e && e.message) || e) };
  }
  info.set(file, r);
  return r;
}

function asyncDeps(entry) {
  const seen = new Set();
  const hits = [];
  const walk = (f) => {
    if (seen.has(f)) return;
    seen.add(f);
    const r = load(f);
    if (f !== entry && r.tla) hits.push(path.relative(hooksDir, f).split(path.sep).join('/'));
    r.deps.forEach(walk);
  };
  walk(entry);
  return hits;
}

// Library modules, reached by static or dynamic import() of a literal relative path, whose body runs process.exit() (or
// reallyExit, abort) at top level: a statement at column 0, alone or behind a one-line `if (...)`. Such a module ends the worker
// thread while the module graph is still being evaluated, the same stop as a terminate (nodejs/node#67550). The entry is not
// listed: its own process.exit is the normal way a handler ends.
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:\\'"`])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));
const TOP_EXIT = /^(?:(?:if|while)\s*\(.*\)\s*|else\s+)?process\s*\.\s*(?:exit|reallyExit|abort)\s*\(/m;
const IMPORT_RE = /(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*['"](\.{1,2}\/[^'"]+)['"]/g;
function exitDeps(entry) {
  const seen = new Set();
  const hits = [];
  const walk = (f) => {
    if (seen.has(f)) return;
    seen.add(f);
    let src;
    try { src = stripComments(fs.readFileSync(f, 'utf8')); } catch { return; }
    if (f !== entry && TOP_EXIT.test(src)) hits.push(path.relative(path.dirname(hooksDir), f).split(path.sep).join('/'));
    for (const m of src.matchAll(IMPORT_RE)) {
      const t = path.resolve(path.dirname(f), m[1]);
      if (/\.(?:mjs|js|cjs)$/.test(t) && fs.existsSync(t)) walk(t);
    }
  };
  walk(entry);
  return hits;
}

const rows = JSON.parse(fs.readFileSync(registry, 'utf8').replace(/^﻿/, ''));
const byScript = new Map();
for (const r of rows) {
  const script = path.basename(String(r.args[0]));
  if (!byScript.has(script)) byScript.set(script, []);
  byScript.get(script).push({ id: r.id, isolate: r.isolate === 'process' ? 'process' : null });
}
const out = [];
for (const [script, rs] of byScript) {
  const entry = path.join(hooksDir, script);
  const self = load(entry);
  out.push({ script, selfTla: self.tla, asyncDeps: asyncDeps(entry), exitDeps: exitDeps(entry), rows: rs, error: self.error || null });
}
process.stdout.write(JSON.stringify(out));
