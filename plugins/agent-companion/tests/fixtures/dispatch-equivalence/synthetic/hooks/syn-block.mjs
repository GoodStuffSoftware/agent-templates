// Test-only handler (tests/dispatch-equivalence.test.mjs): blocks the call, exit 2 with a reason on stderr.
process.stderr.write('synthetic block: this call is not allowed\n');
process.exit(2);
