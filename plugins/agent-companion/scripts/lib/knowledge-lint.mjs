// knowledge-lint: read-only checks over the knowledge records. Used by `lint` and by `digest` (overlap flags).
// Findings: { kind, severity: 'error'|'warn', ids: [..], detail }.
//   invalid-regex, over-length, invalid   a raw record the validator rejects (so it never fires)
//   overlap                               two live records, same trigger family, similarity above threshold
//   stale-project-copy                    a live project/role record that a live global record already covers
//   example-failed                        a record's own examples disagree with its triggers (trigger can never fire for it)
//   time-limited                          a live record with a compiling regex that is slow on adversarial input: on, capped per match (warn)
//   never-fires                           a live record the matcher can never deliver (expired, bad schedule, no trigger and not recall-only)

import { readKnowledgeFile, knowledgePath, validateRecord, loadKnowledge, isLive, limitedFields, buildOverlapFinder, similarity, OVERLAP_THRESHOLD } from '../../hooks/lib/knowledge-store.mjs';
import { checkExamples } from '../../hooks/lib/knowledge-match.mjs';

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

// `deadline` (epoch ms, optional): the overlap pass throws once it passes, for a caller on a time limit.
export function lintRecords({ now = Date.now(), scope, deadline } = {}) {
  const findings = [];
  const raw = readKnowledgeFile(knowledgePath());
  if (raw.state === 'invalid') findings.push({ kind: 'invalid', severity: 'error', ids: [], detail: `knowledge.json is not usable: ${raw.reason}` });
  for (const r of Array.isArray(raw.doc?.records) ? raw.doc.records : []) {
    const id = isObj(r) && typeof r.id === 'string' ? r.id : '(no id)';
    const v = validateRecord(r);
    if (v.ok) continue;
    for (const e of v.errors) {
      const kind = /does not compile/.test(e) ? 'invalid-regex' : /^text is \d+ chars/.test(e) ? 'over-length' : 'invalid';
      findings.push({ kind, severity: 'error', ids: [id], detail: e });
    }
  }
  // Whatever the loader drops (a duplicate id, a user record that breaks the built-in it replaces) that the raw pass above did not already name.
  for (const d of loadKnowledge().dropped) {
    for (const e of d.errors) {
      if (findings.some((f) => f.ids[0] === d.id && f.detail === e)) continue;
      findings.push({ kind: /does not compile/.test(e) ? 'invalid-regex' : 'invalid', severity: 'error', ids: [d.id], detail: e });
    }
  }
  const all = loadKnowledge().records;
  // A pattern that compiles but is slow on adversarial input stays on, time-limited: a warning, never a failure.
  for (const r of all) {
    const lim = isLive(r) && (!scope || r.scope?.level === scope) ? limitedFields(r) : [];
    if (lim.length) findings.push({ kind: 'time-limited', severity: 'warn', ids: [r.id], detail: `${lim.join(', ')} compile${lim.length === 1 ? 's' : ''} but ${lim.length === 1 ? 'is' : 'are'} slow on adversarial input: on, each match capped, a timeout counts as no match` });
  }
  const live = all.filter((r) => isLive(r) && (!scope || r.scope?.level === scope));
  const seen = new Set();
  const overlapsOf = buildOverlapFinder(all, { deadline });
  for (const r of live) {
    for (const o of overlapsOf(r)) {
      const key = [r.id, o.id].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const gl = (x) => (x.scope?.level || 'global') === 'global';
      if (gl(o.record) !== gl(r) && similarity(r.text, o.record.text) >= OVERLAP_THRESHOLD) {
        const stale = gl(r) ? o.record : r;
        findings.push({ kind: 'stale-project-copy', severity: 'warn', ids: [stale.id, (gl(r) ? r : o.record).id], detail: `"${stale.id}" is covered by a live global record (similarity ${o.score.toFixed(2)})` });
      } else findings.push({ kind: 'overlap', severity: 'warn', ids: [r.id, o.id], detail: `similarity ${o.score.toFixed(2)}, same trigger family` });
    }
  }
  for (const r of live) {
    if (!r.builtin && Array.isArray(r.triggers) && !r.triggers.length && r.enforce !== 'inform') {
      findings.push({ kind: 'never-fires', severity: 'warn', ids: [r.id], detail: `${r.enforce} record with no triggers is recall only and never fires` });
    }
    if (r.valid_to && Date.parse(r.valid_to) < now) findings.push({ kind: 'never-fires', severity: 'warn', ids: [r.id], detail: `valid_to ${r.valid_to} is in the past` });
    if (r.scheduleInvalid) findings.push({ kind: 'never-fires', severity: 'warn', ids: [r.id], detail: 'activeFrom is blank, so the schedule holds the record off' });
    if (r.examples) {
      const c = checkExamples(r);
      for (const f of c.failures) findings.push({ kind: 'example-failed', severity: 'error', ids: [r.id], detail: `${f.kind} example ${JSON.stringify(f.example).slice(0, 80)}: ${f.reason}` });
    }
  }
  return findings;
}
