// Shared view of which hook scripts are registered on which event and matcher.
// Reads hooks/handlers.json when it exists, else hooks/hooks.json, so tests survive
// the switch of hooks.json to dispatcher entries.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOKS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks');
const PREFIX = '${CLAUDE_PLUGIN_ROOT}/hooks/';
const readJson = (f) => JSON.parse(readFileSync(join(HOOKS, f), 'utf8'));

// Flat per-handler registrations: {event, matcher, type, command, args, timeout, ...}.
// args[0] is the full ${CLAUDE_PLUGIN_ROOT}/hooks/<script> path, as in hooks.json.
export function registrations() {
  if (existsSync(join(HOOKS, 'handlers.json'))) {
    return readJson('handlers.json').map((r) => {
      const { args, ...rest } = r;
      return { ...rest, type: 'command', command: 'node', args: args.map((a, i) => (i === 0 ? PREFIX + a : a)) };
    });
  }
  const out = [];
  for (const [event, groups] of Object.entries(readJson('hooks.json').hooks)) {
    for (const g of groups) for (const h of g.hooks) out.push({ ...h, event, matcher: g.matcher });
  }
  return out;
}

// hooks.json-shaped config ({modules, hooks: {Event: [{matcher?, hooks: [...]}]}}), one group per handler.
export function hooksConfig() {
  const modules = readJson('hooks.json').modules;
  const cfg = { ...(modules ? { modules } : {}), hooks: {} };
  for (const r of registrations()) {
    const { event, matcher, id, group, updatesInputFor, ...h } = r;
    (cfg.hooks[event] ||= []).push({ ...(matcher !== undefined ? { matcher } : {}), hooks: [h] });
  }
  return cfg;
}

export const hooksText = () => JSON.stringify(hooksConfig());
export const script = (r) => String(r.args[0]).slice(PREFIX.length);
export const handlersFor = (event) => registrations().filter((r) => r.event === event);
export const isRegistered = (scriptName, event, matcher) =>
  registrations().some((r) => script(r) === scriptName && r.event === event && (matcher === undefined || r.matcher === matcher));
