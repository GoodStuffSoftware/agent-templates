// Preloaded (node --require) into a handler's child process by the hook dispatcher on macOS and Linux. Not a hook, not imported.
//
// On those systems a Node process writes to a pipe asynchronously: process.stdout.write() of more than the pipe buffer (64 KB on
// Linux) returns at once with the rest queued, and a process.exit() right after drops whatever was still queued. A handler that
// prints its reply with process.stdout.write() and then exits would lose the tail of a large reply. Making the two stdio pipe
// handles blocking means each write returns when the dispatcher has read it, so the exit loses nothing. Windows already writes
// pipes synchronously, so the dispatcher does not load this file there. Everything is best effort: a stream without a pipe handle
// (a file, a terminal) is left alone. _handle.setBlocking() is not a documented API (Node itself calls it for stdio on Windows): if a
// future Node drops it this file silently does nothing, and tests/dispatch-run.test.mjs (the 2 MB reply in processes mode) says so.
'use strict';
for (const name of ['stdout', 'stderr']) {
  try {
    const handle = process[name] && process[name]._handle;
    if (handle && typeof handle.setBlocking === 'function') handle.setBlocking(true);
  } catch { /* leave the stream as it is */ }
}
