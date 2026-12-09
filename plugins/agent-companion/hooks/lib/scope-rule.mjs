// Scope kind: which kind of helper a spawn is, by the brief's TYPE first (the writer types and the
// lookup/research/verify types below), else by its ROLE line. Reviews, operate work, docs and anything
// undeclared are neither. The new-file tripwire (scope-tripwire.mjs) and the writer clauses read it.
// Since 0.36.1 the spawn no longer carries a scope clause; SCOPE_MARKER stays so briefs sent by an older
// version are still stripped when a brief is compared.

export const SCOPE_MARKER = '[agent-companion: scope]';

export const SCOPE_WRITER_TYPES = [
  'bounded-feature', 'bounded-feature-small', 'integration', 'debug-root-cause', 'large-refactor',
  'novel-design', 'critical-change', 'long-autonomous-run', 'mechanical-edit', 'subagent-worker',
];
export const SCOPE_LOOKUP_TYPES = ['explore', 'lookup', 'research', 'survey', 'verify'];

// 'writer' | 'lookup' | null
export function scopeKind(type, role) {
  const t = typeof type === 'string' ? type.toLowerCase() : '';
  if (SCOPE_WRITER_TYPES.includes(t)) return 'writer';
  if (SCOPE_LOOKUP_TYPES.includes(t)) return 'lookup';
  if (t) return null; // another type (code-review, operate) or an unknown one: no clause
  const r = typeof role === 'string' ? role.toLowerCase() : '';
  if (r === 'writer' || r === 'fixer') return 'writer';
  if (r === 'lookup') return 'lookup';
  return null;
}
