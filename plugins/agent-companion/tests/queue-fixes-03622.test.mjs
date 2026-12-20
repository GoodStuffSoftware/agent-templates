// Fixes after the 0.36.22 review of the queue and the graphics-card code (ci-budget.mjs, resource-queue.mjs, gpu-command.mjs,
// gpu-ask.mjs, resource-gate.mjs). One test per behaviour; each fails on the code it was written against. Spec: docs/resource-queue.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { acquire } from '../scripts/ci-budget.mjs';
import { makeWorld } from './resource-queue-world.mjs';

function patchFs(name, fn) {
  const real = fs[name];
  fs[name] = (...args) => fn(real, args);
  syncBuiltinESMExports();
  return () => { fs[name] = real; syncBuiltinESMExports(); };
}
const fault = (code) => Object.assign(new Error(`${code}: injected`), { code });

test('resize: a lease write that fails leaves the record as the file says, so the ledger never charges less than the work running', () => {
  const w = makeWorld({ cores: 64, budget: 16 });
  try {
    const a = acquire({ ...w.opts, kind: 'full', desired: 4 });
    assert.equal(a.resize(2).units, 2);
    const undo = patchFs('renameSync', (real, args) => {
      if (/lease-[^/\\]+\.json$/.test(String(args[1]))) throw fault('EPERM');
      return real(...args);
    });
    let got;
    try { got = a.resize(4, { resample: true }); } finally { undo(); }
    assert.equal(got.units, 2, 'the grown size was not granted: nothing was written');
    const [e] = w.leases();
    assert.equal(e.units, 2, 'the file still holds the old size');
    assert.equal(a.resize(2).units, 2, 'the record, which feeds the heartbeat, is the old size too');
    a.release();
  } finally { w.done(); }
});
