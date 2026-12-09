// Test-only handler (tests/dispatch-equivalence.test.mjs): adds context and a system message, exit 0.
const event = process.argv[2] || 'PreToolUse';
process.stdout.write(JSON.stringify({
  systemMessage: 'synthetic notice',
  hookSpecificOutput: { hookEventName: event, additionalContext: 'synthetic context' },
}));
process.exit(0);
