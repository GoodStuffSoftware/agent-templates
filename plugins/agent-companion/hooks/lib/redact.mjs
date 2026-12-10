// Secret redaction: the one rule list, with no imports. hooks/lib/auto-handoff.mjs (handoff records) and hooks/lib/dispatch-run.mjs (the
// in-flight marker's command head) both use it. dispatch-run.mjs may load node: built-ins and dispatch-*, hook-io and redact modules only,
// so this file must stay free of other imports. Token shapes, secret-named assignments and credentials in URLs are replaced.

const REDACT_MAX = 64 * 1024;   // redact() itself never looks at more than this

const SECRET_WORD = '(?:token|secret|passw(?:or)?d|passwd|api[_-]?key|apikey|private[_-]?key|credential|access[_-]?key|auth[_-]?key|authorization|client[_-]?secret|session[_-]?key)';
const RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted key]'],
  [/\b(?:sk|pk|rk)[-_](?:(?:live|test)[-_])?[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[redacted]'],
  [/\bxapp-[A-Za-z0-9-]{10,}/g, '[redacted]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/\bdop_v1_[A-Za-z0-9]{20,}/g, '[redacted]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[redacted jwt]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [redacted]'],
  [/(:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1[redacted]@'],
  // -u user:password, --user user:password
  [/(^|\s)(-u|--user)(\s+|=)[^\s:]{1,64}:\S+/g, '$1$2$3[redacted]'],
  // --token X, --api-key=X, --key X, --pat X (a flag name may carry a prefix: --stripe-key)
  [new RegExp(`(--(?:[a-z-]{0,40}${SECRET_WORD}[a-z-]{0,40}|key|pat|[a-z-]{1,40}-(?:key|pat)))(=|\\s+)(?:"[^"]*"|'[^']*'|[^\\s"']+)`, 'gi'), '$1$2[redacted]'],
  // NAME=value or name: value with a secret word in the name, or a name ending in _KEY / _PAT. The name part is bounded (60), so a long
  // unbroken run of dashes or dots costs linear time.
  [new RegExp(`(\\b[A-Za-z0-9_.-]{0,60}(?:${SECRET_WORD}[A-Za-z0-9_.-]{0,60}|[_-](?:key|pat))["']?\\s*[=:]\\s*)(?:"[^"]*"|'[^']*'|[^\\s"',;]+)`, 'gi'), '$1[redacted]'],
  // X-Something-Auth / -Token / -Key / -Secret headers: the rest of the line
  [/(\bX-[A-Za-z-]{0,40}(?:auth|token|key|secret)[A-Za-z-]{0,40}\s*:\s*)[^\r\n]+/gi, '$1[redacted]'],
  // a long mixed-case token with digits (a hex hash such as a git sha is lower-case only, so it stays)
  // (a callback, not lookaheads: lookaheads rescan a long run at every boundary, which is quadratic)
  [/\b[A-Za-z0-9_-]{40,}\b/g, (m) => (/[a-z]/.test(m) && /[A-Z]/.test(m) && /\d/.test(m) ? '[redacted]' : m)],
];
export function redact(text) {
  let s = String(text ?? '');
  if (s.length > REDACT_MAX) s = `${s.slice(0, REDACT_MAX)}... [clipped]`;
  try { for (const [re, to] of RULES) s = s.replace(re, to); } catch { /* keep what we have */ }
  return s;
}
