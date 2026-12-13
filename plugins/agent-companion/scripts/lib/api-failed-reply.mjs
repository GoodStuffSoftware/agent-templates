// api-failed-reply.mjs — keep the reply of an API review that failed for want of a verdict (0.36.18).
//
// A run that ends with text but no usable verdict (no VERDICT line, cut off, refused) used to lose that text: the failure line said
// "no VERDICT line" and the reply was gone, so nobody could tell a reviewer that answered in prose from one that said nothing useful.
// The reply is now written to a small file beside the credit ledger (state/api-failed-replies/), the same place the run's own record
// (state/api-credits.json) lives, and the failure text names the file.
//
// Same redaction as everything else that leaves the engines: the key is cut out of the text, and so is anything shaped like any
// Console key or matched by hooks/lib/redact.mjs (a reviewer can echo a secret it read from the repository). Size limits: one file holds at most MAX_CHARS characters of the
// reply, and the folder keeps the newest KEEP_FILES files. Never throws: a reply that cannot be saved is simply not kept.

import { mkdirSync, writeFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ledgerPath } from './api-credits.mjs';
import { redact } from '../../hooks/lib/redact.mjs';

export const REPLY_DIR_NAME = 'api-failed-replies';
export const MAX_CHARS = 32768;
export const KEEP_FILES = 30;

export const failedReplyDir = () => join(dirname(ledgerPath()), REPLY_DIR_NAME);

const KEY_SHAPE = /sk-ant-[A-Za-z0-9_-]{6,}/g;
export function redactReply(text, key = '') {
  let t = String(text ?? '');
  if (key) t = t.split(key).join('[key removed]');
  // The plugin's one rule list (hooks/lib/redact.mjs): GitHub and cloud tokens, Bearer, NAME=secret, private keys.
  return redact(t.replace(KEY_SHAPE, '[key removed]'));
}

const safeId = (id) => String(id || '').replace(/[^\w.-]/g, '').slice(0, 40) || 'run';

// Returns the absolute path (forward slashes) of the file written, or null.
export function keepFailedReply({ text, key = '', id = null, why = '', dir = failedReplyDir(), now = Date.now() } = {}) {
  try {
    const body = redactReply(text, key);
    if (!body.trim()) return null;
    const cut = body.length > MAX_CHARS;
    const head = `# Reply of a failed API review (${redactReply(why, key).replace(/\s+/g, ' ').slice(0, 200)})\n# review id: ${safeId(id)}, kept ${new Date(now).toISOString()}\n\n`;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${safeId(id)}-${now}.txt`);
    writeFileSync(file, `${head}${cut ? body.slice(0, MAX_CHARS) : body}${cut ? `\n[reply cut at ${MAX_CHARS} characters]` : ''}\n`);
    prune(dir);
    return file.replace(/\\/g, '/');
  } catch { return null; }
}

function prune(dir) {
  try {
    const files = readdirSync(dir).filter((n) => n.endsWith('.txt')).map((n) => ({ f: join(dir, n), t: statSync(join(dir, n)).mtimeMs }));
    files.sort((a, b) => b.t - a.t);
    for (const x of files.slice(KEEP_FILES)) { try { rmSync(x.f, { force: true }); } catch { /* best effort */ } }
  } catch { /* none yet */ }
}

// The words a refusal failure uses, one source for both engines. `details` is the response's stop_details (category, explanation).
export function refusalReason(details) {
  const cat = details && typeof details.category === 'string' ? details.category.replace(/[^\w .-]/g, '').trim().slice(0, 40) : '';
  return `the model refused to review (stop_reason refusal${cat ? `, ${cat}` : ''}); this is not a review`;
}

export const fmtDuration = (ms) => {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${Math.round(n)} ms`;
  if (n < 120000) return `${Math.round(n / 100) / 10} s`;
  return `${Math.round(n / 6000) / 10} minutes`;
};
