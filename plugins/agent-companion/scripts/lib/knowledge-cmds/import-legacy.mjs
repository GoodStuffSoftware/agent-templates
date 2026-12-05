// knowledge.mjs import-legacy: convert an operator's own legacy sources into knowledge records (spec section F).
//   standing-rules.json  user rules (built-in ids are covered by built-in records) -> records with a `legacy` link, so the
//                        engine treats the old rule as superseded (supersededLegacyIds) and delivers it once;
//   memory files         feedback memories -> recall-only records (no triggers: searchable, never injected).
// Dry run by default (prints what it would do); --apply writes, through editKnowledge/upsertInto only. Idempotent: a rule
// whose id is already a record's `legacy` (any status), or whose record id exists, is skipped, so a second run changes nothing.

import { readFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';
import { loadKnowledge, editKnowledge, upsertInto, supersededLegacyIds, slugFor, isKebab, TEXT_MAX } from '../../../hooks/lib/knowledge-store.mjs';
import { rulesPath, defaultRules } from '../../../hooks/lib/rules.mjs';
import { memoryRoot, discoverFiles } from '../../../hooks/lib/memory-index.mjs';

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const nowIso = () => new Date().toISOString();

function readJsonFile(file) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } }

// standing-rules.json entries (array, or {rules: []}).
function readUserRules() {
  const doc = readJsonFile(rulesPath());
  const list = Array.isArray(doc) ? doc : isObj(doc) && Array.isArray(doc.rules) ? doc.rules : [];
  const builtin = new Set(defaultRules().map((r) => r.id));
  return list.filter((r) => isObj(r) && typeof r.id === 'string' && r.id && !builtin.has(r.id));
}

// One rule -> the incoming record (or {skip: reason}). `over` is the hand-made --map entry for this rule.
export function convertRule(rule, over = {}) {
  if (rule.enabled === false) return { skip: 'disabled' };
  const then = typeof rule.then === 'string' ? rule.then.trim() : '';
  if (!then) return { skip: 'no text' };
  if (then.length > TEXT_MAX) return { skip: `text over ${TEXT_MAX} chars (shorten it, or import it by hand with upsert)` };
  const when = typeof rule.when === 'string' && rule.when ? rule.when : null;
  let triggers;
  switch (rule.scope) {
    case 'user-prompt': triggers = [{ on: 'prompt', match: when || '[\\s\\S]' }]; break;
    case 'spawn': triggers = [{ on: 'spawn', ...(when ? { match: when } : {}) }]; break;
    case 'session-start': triggers = [{ on: 'session-start' }]; break;
    case 'event-turn': triggers = [{ on: 'event-turn' }]; break;
    case 'always': triggers = [{ on: 'prompt', match: '[\\s\\S]' }]; break;
    default: return { skip: `unknown scope ${JSON.stringify(rule.scope)}` };
  }
  const incoming = {
    text: then,
    kind: 'rule',
    scope: rule.audience === 'lead' ? { level: 'role', roles: ['lead'] } : { level: 'global' },
    triggers,
    enforce: 'inform',
    legacy: rule.id,
    source: { by: 'import', at: nowIso() },
  };
  if (isKebab(rule.id)) incoming.id = rule.id;
  if (typeof rule.gate === 'string' && rule.gate) incoming.gate = rule.gate;
  if (typeof rule.activeFrom === 'string' && rule.activeFrom.trim()) incoming.activeFrom = rule.activeFrom.trim();
  if (isObj(rule.after)) incoming.after = rule.after;
  for (const k of ['triggers', 'enforce', 'scope', 'id', 'unless', 'repeat', 'deny_first']) if (over[k] !== undefined) incoming[k] = over[k];
  return { incoming };
}

// Feedback memory files -> recall-only records. Id = mem-<file stem>; text = the file's description line.
export function memoryCandidates() {
  const out = [];
  for (const f of discoverFiles(memoryRoot())) {
    if (/^memory\.md$/i.test(basename(f.absPath))) continue; // the index, not a memory
    let raw; try { raw = readFileSync(f.absPath, 'utf8'); } catch { continue; }
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) continue;
    const field = (k) => (fm[1].match(new RegExp(`^${k}:\\s*(.*)$`, 'm')) || [, ''])[1].trim();
    if (field('type') !== 'feedback') continue;
    const text = field('description') || field('name');
    if (!text) continue;
    const stem = basename(f.absPath).replace(/\.md$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    if (!stem) continue;
    out.push({ id: `mem-${stem}`, text: text.slice(0, TEXT_MAX), file: f.relKey });
  }
  return out;
}

export const command = {
  name: 'import-legacy',
  summary: 'convert standing rules and feedback memories into records (dry run unless --apply)',
  usage: 'import-legacy [--apply] [--dry-run] [--map <file>] [--no-memory] [--json]',
  booleans: ['apply', 'dry-run', 'no-memory'],
  async run({ flags, json, out, err }) {
    const apply = flags.apply === true && flags['dry-run'] !== true;
    let map = {};
    if (typeof flags.map === 'string') {
      if (!existsSync(flags.map)) { err(`--map file not found: ${flags.map}`); return 2; }
      map = readJsonFile(flags.map);
      if (!isObj(map)) { err('--map must be a JSON object: { "<rule id>": { triggers, enforce, scope } }'); return 2; }
    }

    const kn = loadKnowledge({ force: true });
    const have = new Set(kn.records.map((r) => r.id));
    const haveLegacy = new Set(kn.records.map((r) => r.legacy).filter(Boolean));

    const plan = []; // { source, id, action: 'add'|'skip', reason?, incoming? }
    for (const rule of readUserRules()) {
      if (haveLegacy.has(rule.id) || have.has(rule.id)) { plan.push({ source: 'standing-rule', id: rule.id, action: 'skip', reason: 'already imported' }); continue; }
      const c = convertRule(rule, map[rule.id]);
      plan.push(c.skip ? { source: 'standing-rule', id: rule.id, action: 'skip', reason: c.skip } : { source: 'standing-rule', id: c.incoming.id || rule.id, action: 'add', incoming: c.incoming });
    }
    if (flags['no-memory'] !== true) {
      for (const m of memoryCandidates()) {
        if (have.has(m.id)) { plan.push({ source: 'memory', id: m.id, action: 'skip', reason: 'already imported' }); continue; }
        plan.push({ source: 'memory', id: m.id, action: 'add', incoming: { id: m.id, text: m.text, kind: 'lesson', triggers: [], enforce: 'inform', source: { by: 'import', at: nowIso(), quote: m.file.slice(0, 200) } } });
      }
    }

    const adds = plan.filter((p) => p.action === 'add');
    let written = [];
    let failed = [];
    if (apply && adds.length) {
      const res = editKnowledge((recs) => {
        const done = []; const bad = [];
        for (const p of adds) {
          // Re-check inside the lock: a concurrent run must not double-add (idempotency).
          if (recs.some((r) => r && (r.id === p.incoming.id || (p.incoming.legacy && r.legacy === p.incoming.legacy)))) continue;
          try {
            const inc = { ...p.incoming };
            if (!inc.id) inc.id = slugFor(inc.text, new Set(recs.map((r) => r && r.id)));
            upsertInto(recs, inc, { mode: 'add' });
            done.push(inc.id);
          } catch (e) { bad.push({ id: p.id, reason: String(e.message || e) }); }
        }
        return { done, bad };
      });
      if (!res.ok) { err(`knowledge.json not written: ${res.reason}`); return 1; }
      written = res.result.done; failed = res.result.bad;
    }

    const after = apply ? loadKnowledge({ force: true }) : kn;
    const superseded = [...supersededLegacyIds(after.records)];
    if (json) {
      out(JSON.stringify({ applied: apply, plan: plan.map(({ incoming, ...p }) => p), written, failed, supersededLegacy: superseded }, null, 2));
    } else {
      out(apply ? 'import-legacy: applying' : 'import-legacy: DRY RUN (nothing written; add --apply to write)');
      for (const p of plan) out(`  ${p.action === 'add' ? (apply ? (written.includes(p.id) ? 'added  ' : 'failed ') : 'would add') : 'skip   '} ${p.source} ${p.id}${p.reason ? `  (${p.reason})` : ''}`);
      for (const f of failed) out(`  failed ${f.id}: ${f.reason}`);
      out(`${apply ? written.length : adds.length} ${apply ? 'added' : 'to add'}, ${plan.length - adds.length} skipped, ${superseded.length} legacy rule id(s) superseded`);
    }
    return failed.length ? 1 : 0;
  },
};
