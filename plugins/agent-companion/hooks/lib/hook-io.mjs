// The hook I/O seam, the part that must load nowhere near context.mjs. A hook script runs two ways: as its own process (stdin is
// fd 0, stdout is fd 1) and, under the hook dispatcher, as a worker thread that was handed the same stdin text in
// workerData.acDispatch = { stdin, handlerId, event } (see docs/adr/0013-hook-dispatcher.md). Everything that has to tell the two
// apart goes through here, so a script behaves the same in both places and the static test (tests/hook-io-static.test.mjs) can ban
// every other direct read of fd 0 and write to fd 1 under hooks/.
//
// Imports node built-ins only, on purpose: bash-read, hold-message and main-checkout-guard read their input through readStdinRaw()
// BEFORE they decide whether to load context.mjs at all (that load is what their fast path avoids), and context.mjs re-exports these
// functions for every other hook.
import { readFileSync } from 'node:fs';
import { isMainThread, workerData } from 'node:worker_threads';

// The dispatcher's hand-over for this worker ({ stdin, handlerId, event }), or null when this is a standalone hook process.
export function dispatchInfo() {
  if (isMainThread) return null;
  const d = workerData && typeof workerData === 'object' ? workerData.acDispatch : null;
  return d && typeof d === 'object' ? d : null;
}

// True inside a dispatcher worker, false in a standalone hook process (and in a test or CLI that imports a hook library).
export function inDispatchWorker() { return dispatchInfo() !== null; }

// The hook's stdin as raw text, untouched: the BOM, if any, and the surrounding whitespace are the caller's to deal with
// (readStdin() in context.mjs strips and parses). Standalone this is exactly readFileSync(0, 'utf8'): it throws where that throws
// (no stdin, a closed pipe), and each caller keeps its own fail-open catch. In a dispatcher worker it is the text the
// dispatcher read once for all handlers of the event; never touches fd 0.
export function readStdinRaw() {
  const d = dispatchInfo();
  if (d) return typeof d.stdin === 'string' ? d.stdin : '';
  return readFileSync(0, 'utf8');
}
