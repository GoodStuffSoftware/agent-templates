// The model a hook's own input names, so a hook need not read a transcript to learn it.
// Claude Code 2.1.345 and later put `model` (a string, including any [1m] suffix) on the tool,
// permission and Stop events, and in a subagent it is the subagent's own model. Older builds and
// other events have no such field: modelMeta() then reads the transcript as before.
//
// `context_window.context_window_size` arrives on the same events. No hook needs a window size,
// so nothing here reads it.

import { lastAssistantMeta } from './context.mjs';

// The payload's model id without the [1m] suffix (a transcript's message.model never has one),
// or null when the payload names none.
export function payloadModel(p) {
  const raw = p && typeof p.model === 'string' ? p.model : '';
  return raw.trim().replace(/\[[^\]]*\]$/, '') || null;
}

// { model, effort } of the caller of this event: from the payload when it names a model
// (effort is then the payload's, absent for a model without effort), else the last assistant
// turn of the transcript at `path` (lastAssistantMeta; null when there is none).
export function modelMeta(p, path, { deep = false, read = lastAssistantMeta } = {}) {
  const model = payloadModel(p);
  if (model) return { model, effort: typeof p.effort?.level === 'string' ? p.effort.level : null };
  return path ? read(path, { deep }) : null;
}
