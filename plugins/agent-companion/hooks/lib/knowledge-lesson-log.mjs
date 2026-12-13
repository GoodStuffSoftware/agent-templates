// knowledge-lesson-log: what workers report with a LESSON: line, in knowledge-lessons.jsonl beside knowledge.json.
// A lesson is never a rule. It is never in the rule store and no hook reads this file back into a brief or a session; only the
// repeat list (scripts/lib/knowledge-repeats.mjs) does. Append-only, one JSON object per line:
//   { at, session, agent_id?, agent_type?, role?, project?, text, record? }
// `session` is the lead's session. `record` holds the whole old store record when `knowledge.mjs archive-lessons` moved it here.

import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { knowledgePath } from './knowledge-store.mjs';

export const LOG_FILE = 'knowledge-lessons.jsonl';

export const logPathFor = (storeFile = knowledgePath()) => join(dirname(storeFile), LOG_FILE);

// Every readable line in file order. Torn and foreign lines are skipped; a missing file is an empty log.
export function readLessons(file = logPathFor()) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r && typeof r === 'object' && typeof r.text === 'string' && r.text) out.push(r); } catch { /* torn line */ }
  }
  return out;
}

// Does the file end in the middle of a line (a write that was cut off)? A missing or empty file does not.
function endsTorn(file) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return false; }
  try {
    const { size } = fstatSync(fd);
    if (!size) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 10;
  } finally { closeSync(fd); }
}

// One write for the whole batch, so two workers that stop at the same moment do not mix their lines. After a torn last line the batch
// starts on a new line, or its first row would be glued to the torn one and lost.
export function appendRows(rows, file) {
  if (!rows.length) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, (endsTorn(file) ? '\n' : '') + rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
}
export const appendLessons = (rows, file = logPathFor()) => appendRows(rows, file);
