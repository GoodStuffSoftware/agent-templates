// knowledge.mjs replay: expected fires from real transcripts vs the fire log (spec section G, layer 4). Read-only.
import { replay } from '../knowledge-replay.mjs';

export const command = {
  name: 'replay',
  summary: 'run recent transcripts through the matcher and report fires missing from the fire log',
  usage: 'replay [--since 7d] [--root <transcripts dir>] [--file <fires log>] [--max-files N] [--min-hours 24] [--gate] [--json]',
  booleans: ['gate'],
  async run({ flags, json, out }) {
    const str = (v) => (typeof v === 'string' ? v : undefined);
    const r = await replay({
      since: str(flags.since) || '7d', root: str(flags.root), file: str(flags.file),
      maxFiles: flags['max-files'] ? Number(flags['max-files']) : undefined,
      minHours: flags['min-hours'] ? Number(flags['min-hours']) : undefined,
    });
    if (json) out(JSON.stringify(r, null, 2));
    else {
      out(`replay (window ${r.window.since}): ${r.files_read} transcripts, ${r.events} events over ${r.span_hours}h`);
      out(`expected ${r.expected}, logged ${r.log_rows}, matched ${r.matched}, before log start ${r.skipped_before_log}`);
      out(`misses ${r.misses.length}${r.misses.length ? ` (${Object.entries(r.by_reason).map(([k, v]) => `${k}=${v}`).join(', ')})` : ''}, extras ${r.extras.length}`);
      for (const m of r.misses.slice(0, 25)) out(`  MISS ${m.id} [${m.channel}${m.tool ? `:${m.tool}` : ''}] session ${String(m.session_id).slice(0, 8)}${m.agent_id ? ` agent ${String(m.agent_id).slice(0, 8)}` : ''} -> ${m.reason}`);
      if (r.misses.length > 25) out(`  ... ${r.misses.length - 25} more (use --json)`);
      if (r.unread_note) out(`NOTE: ${r.unread_note}; the counts above leave out what they held`);
      out(`gate: ${r.gate.pass ? 'PASS' : 'FAIL'} - ${r.gate.reason}`);
    }
    return flags.gate === true && !r.gate.pass ? 1 : 0;
  },
};
