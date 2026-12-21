// The model a spawn actually ran, for the detectors that count spawns by model.
//
// A spawn row records what the CALL named (`model: '(inherited)'` when it named none). A built-in agent
// type can carry its own model: web-fetch runs Haiku by its Claude Code definition whatever the lead runs,
// so counting its unnamed spawns as "inherited the lead's tier" overstates the spend. Claude Code writes a
// small record beside each subagent transcript, <projects>/<project>/<session>/subagents/agent-<id>.meta.json,
// with the spawn's tool_use_id (`toolUseId`) and the model it ran (`model`). This joins a row to it.
//
//   ranModel(row, { root })   -> { model } | null   (null: no record found or it names no model)
//   countsAsInherited(row, o) -> boolean
//
// Only types in OWN_MODEL_BUILTINS are looked up; every other spawn counts exactly as its row says. Files are
// read with readLines, and the record is skipped when it is larger than a few KB (it is a few hundred bytes).
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readLines } from './read-lines.mjs';
import { transcriptsRoot } from './transcripts.mjs';

export const OWN_MODEL_BUILTINS = new Set(['web-fetch']);
const PREMIUM = /opus|fable/i;
const MAX_META_BYTES = 64 * 1024;

function readMeta(file) {
  try {
    if (statSync(file).size > MAX_META_BYTES) return null;
    let text = '';
    for (const line of readLines(file)) text += line + '\n';
    const meta = JSON.parse(text);
    return meta && typeof meta === 'object' ? meta : null;
  } catch { return null; }
}

export function ranModel(row, { root } = {}) {
  const sid = row && row.session_id;
  const id = row && row.tool_use_id;
  if (!sid || !id || /[\\/]/.test(String(sid))) return null;
  const base = transcriptsRoot(root);
  let projects;
  try { projects = readdirSync(base); } catch { return null; }
  for (const proj of projects) {
    const dir = join(base, proj, String(sid), 'subagents');
    let files;
    try { files = readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.meta.json')) continue;
      const meta = readMeta(join(dir, f));
      if (meta && meta.toolUseId === id) {
        return typeof meta.model === 'string' && meta.model ? { model: meta.model } : null;
      }
    }
  }
  return null;
}

// A row whose type carries its own model counts only when that model is premium; with no record it does not
// count. Any other row counts as its own fields say (the caller already tested them).
export function countsAsInherited(row, opts) {
  if (!row || !OWN_MODEL_BUILTINS.has(row.subagent_type)) return true;
  const ran = ranModel(row, opts);
  return !!ran && PREMIUM.test(ran.model);
}
