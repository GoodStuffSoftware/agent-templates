// promote: move a record up. `promote <id> --to global` (project/role record -> global, original superseded),
// `promote <id> --to active` (the lead activates a pending agent record), `promote --auto [--dry-run]` (cross-project
// recurrence -> global, plus the pending sweep: second independent source activates, 30 days without one retires).
import { editKnowledge, loadKnowledge } from '../../../hooks/lib/knowledge-store.mjs';
import { memoryRoot, loadOrBuildIndex, displayText } from '../../../hooks/lib/memory-index.mjs';
import { dataDir } from '../../../hooks/lib/context.mjs';
import { promoteIn, activateIn, planPending, sweepPendingIn, recurrenceCandidates, logRow, PROMOTIONS_FILE, PENDING_DAYS } from '../knowledge-lifecycle.mjs';

function memoryChunks() {
  try {
    const { index } = loadOrBuildIndex({ root: memoryRoot(), dataDirPath: dataDir(), rebuildIfStale: false });
    return (index.chunks || []).map((c) => ({ project: c.project, file: c.file, text: displayText(c) }));
  } catch { return []; }
}

export const command = {
  name: 'promote',
  summary: 'promote a record to global, activate a pending one, or run the automatic promotion and pending sweep',
  usage: 'promote <id> --to global|active [--reason <t>] | promote --auto [--dry-run] [--no-memory]',
  booleans: ['auto', 'dry-run', 'no-memory'],
  run({ args, flags, json, out, err }) {
    const reason = typeof flags.reason === 'string' ? flags.reason : undefined;
    if (flags.auto === true) {
      const kn = loadKnowledge();
      const cands = recurrenceCandidates(kn.records, flags['no-memory'] === true ? [] : memoryChunks());
      const plan = planPending(kn.records);
      const report = { promote: cands, activate: plan.activate, retire: plan.retire, dryRun: flags['dry-run'] === true };
      if (flags['dry-run'] !== true) {
        const r = editKnowledge((recs) => {
          const done = [];
          for (const c of cands) { try { done.push({ ...promoteIn(recs, c.ids, { reason: `recurs in ${c.projects.join(', ')} (${c.via})` }), via: c.via }); } catch (e) { done.push({ skipped: c.ids, why: e.message }); } }
          return { promoted: done, pending: sweepPendingIn(recs) };
        });
        if (!r.ok) { err(`promote: ${r.reason}`); return 1; }
        report.result = r.result;
        for (const p of r.result.promoted) if (p.id) logRow(PROMOTIONS_FILE, { action: 'auto-promote', id: p.id, from: p.supersededIds, via: p.via });
        for (const id of r.result.pending.activate) logRow(PROMOTIONS_FILE, { action: 'pending-activate', id });
        for (const id of r.result.pending.retire) logRow(PROMOTIONS_FILE, { action: 'pending-retire', id });
      }
      if (json) { out(JSON.stringify(report, null, 2)); return 0; }
      const verb = report.dryRun ? 'would' : 'did';
      for (const c of cands) out(`${verb} promote ${c.ids.join(', ')} -> global (recurs in ${c.projects.join(', ')} via ${c.via})`);
      for (const id of plan.activate) out(`${verb} activate ${id} (second independent source)`);
      for (const id of plan.retire) out(`${verb} retire ${id} (pending over ${PENDING_DAYS} days)`);
      if (!cands.length && !plan.activate.length && !plan.retire.length) out('nothing to promote or sweep');
      return 0;
    }
    const id = args[0];
    if (!id) { err('promote needs <id> --to global|active, or --auto'); return 1; }
    const to = flags.to;
    if (to === 'global') {
      const r = editKnowledge((recs) => promoteIn(recs, [id], { reason }));
      if (!r.ok) { err(`promote: ${r.reason}`); return 1; }
      logRow(PROMOTIONS_FILE, { action: 'promote', id: r.result.id, from: [id], ...(reason ? { reason } : {}) });
      out(json ? JSON.stringify(r.result) : `promoted ${id} -> ${r.result.id} (global); undo with: demote ${r.result.id}`);
      return 0;
    }
    if (to === 'active') {
      const r = editKnowledge((recs) => activateIn(recs, id));
      if (!r.ok) { err(`promote: ${r.reason}`); return 1; }
      logRow(PROMOTIONS_FILE, { action: 'activate', id, ...(reason ? { reason } : {}) });
      out(json ? JSON.stringify(r.result) : `activated ${id}`);
      return 0;
    }
    err('promote needs --to global or --to active');
    return 1;
  },
};
