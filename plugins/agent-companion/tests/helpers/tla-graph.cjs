// Scan for tests/dispatch-worker-safety.test.mjs. Run as:
//   node --experimental-vm-modules --no-warnings tla-graph.cjs <hooksDir> [<registry file>]
// (the flag is needed for V8's own parse through vm.SourceTextModule#hasTopLevelAwait, so the test runs this in a child process).
//
// For each distinct script of the registry (default <hooksDir>/handlers.json) it prints, as one JSON array:
//   { script, selfTla, asyncDeps: [modules of its STATIC relative import graph, entry excluded, that have top-level await],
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
  out.push({ script, selfTla: self.tla, asyncDeps: asyncDeps(entry), rows: rs, error: self.error || null });
}
process.stdout.write(JSON.stringify(out));
