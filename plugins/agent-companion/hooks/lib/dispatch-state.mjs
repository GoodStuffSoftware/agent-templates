// The state root, resolved the way context.mjs stateRootPath() does but with no import of it (context.mjs writes a README.txt into the
// folder when it loads, and the dispatcher must stay free of that). dispatch-run.mjs and notice-gate.mjs both import this one, so neither
// needs the other. tests/dispatch-worker-safety.test.mjs and tests/notice-hold-hook.test.mjs check it agrees with context.mjs.
import { homedir } from 'node:os';
import { join } from 'node:path';

export function stateRoot(env = process.env) {
  return env.AGENT_COMPANION_STATE_DIR || join(env.CLAUDE_CONFIG_DIR || join(env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude'), 'agent-companion');
}
