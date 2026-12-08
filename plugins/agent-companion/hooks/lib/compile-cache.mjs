// V8 compile cache for a hook process. A hook is a fresh node process on every tool call, so the plugin's modules are
// parsed and compiled again each time; node:module's enableCompileCache keeps the compiled code on disk between runs.
// It must run BEFORE the hook's own imports load, so a hook imports this file first (it has no imports of its own beyond
// node:) and loads the rest with await import(). Older Node has no module.enableCompileCache: the call is skipped.
// The cache lives under the plugin's state root and is safe to delete; it is keyed by file content, never by version.
import * as nodeModule from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function enableHookCompileCache() {
  try {
    if (typeof nodeModule.enableCompileCache !== 'function') return;
    const root = process.env.AGENT_COMPANION_STATE_DIR
      || join(process.env.CLAUDE_CONFIG_DIR || join(process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude'), 'agent-companion');
    nodeModule.enableCompileCache(join(root, 'compile-cache'));
  } catch { /* fail open: a missing cache only costs the old startup time */ }
}

enableHookCompileCache();
