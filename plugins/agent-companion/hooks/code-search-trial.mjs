// Code search trial (0.36.32, option code_search_trial, off by default; acts only where code_index is on; ADR 0017). PostToolUse on
// Grep, Bash and PowerShell through the dispatcher (--event post), and called by hooks/bash-exit.mjs for a failed Bash call ('failed').
//
// When a call searches for plain code names, half of the searches get the code index's file and line for each name it knows, added next
// to the normal result. The search always runs as typed: this only ever adds text. Both halves do the same lookup and write the same
// telemetry/code-index.jsonl row (docs/TELEMETRY.md). Fails open: any error adds nothing and exits 0.
//
// Only context.mjs loads until the two options say on.

import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { readStdin, opt, passthrough, writeAndExit, pluginVersion } from './lib/context.mjs';

/** Set to false if a live check shows that a failed call's added text never reaches the agent: those rows then leave the comparison. */
export const FAILURE_DELIVERS = true;
export const TRIAL_VERSION = 1;
const QUERY_MAX = 300;
const TOOLS = new Set(['Grep', 'Bash', 'PowerShell']);

/**
 * One tool call. `event` is 'post' or 'failed'. Returns the hook output to print, or null to add nothing.
 * deps (test seams): { lookup (options of lookup()), failureDelivers, now() }.
 */
export async function handle(p, event = 'post', deps = {}) {
  const t0 = Date.now();
  let row = null; let h = null;
  try {
    if (opt('code_search_trial', false) !== true || opt('code_index', false) !== true) return null;
    const tool = p?.tool_name;
    if (!TOOLS.has(tool)) return null;
    const input = p.tool_input || {};
    h = await import('./lib/code-index-hook.mjs');
    const t = await import('./lib/code-search-trial.mjs');
    const cwd = p.cwd || process.cwd();
    let got;
    if (tool === 'Grep') got = t.eligibleGrep(input, h.findRoot(cwd), { cwd });
    else {
      if (typeof input.command !== 'string') return null;
      // A background command's result goes to a file: nothing to put the answer next to.
      got = t.eligibleShell(input.command, cwd, { tool, background: input.run_in_background === true || !!p.tool_response?.backgroundTaskId });
    }
    if (got.skip && !got.log) return null;

    const eligible = !got.skip;
    const { names, root } = got;
    const key = t.armKey(p);
    const own = t.grepPaths(tool, event === 'failed' ? undefined : p.tool_response, { root, cwd: got.cwd || cwd });
    row = {
      plugin_version: pluginVersion(), agent_id: String(p.agent_id ?? ''), agent_type: String(p.agent_type ?? ''), trial_version: TRIAL_VERSION,
      arm: null, arm_key: key, search_id: t.searchId(key, names), tool_use_id: String(p.tool_use_id ?? ''), repeat_of_search_id: null,
      event, tool, form: got.form, list: got.list, query: (tool === 'Grep' ? String(input.pattern) : got.stages.join(' ; ')).slice(0, QUERY_MAX),
      names, names_matched: [], eligible, in_comparison: eligible,
      index_state: null, index_hits: 0, index_paths: [], index_paths_total: 0, grep_paths: own.paths, grep_paths_total: own.total,
      would_serve: false, would_reason: eligible ? 'error' : got.reason, served: false, added_chars: 0, added_ms: 0, lookup_ms: null,
      exact_definition: null,
    };

    let text = '';
    if (eligible) {
      row.arm = t.armOf(key, names);
      row.repeat_of_search_id = t.noteRepeat(String(p.session_id ?? ''), row.agent_id, row.search_id, row.tool_use_id, deps.now?.());
      const r = await t.lookup(root, names, deps.lookup);
      Object.assign(row, {
        index_state: r.index_state, lookup_ms: r.lookup_ms, index_hits: r.hits.reduce((n, x) => n + x.places.length, 0),
        index_paths: r.paths, index_paths_total: r.paths_total, names_matched: r.hits.map((x) => x.name),
        // stale_file: the lookup ran and every place was dropped. Any other state but fresh: no finished lookup to judge.
        exact_definition: r.index_state === 'fresh' || r.index_state === 'stale_file' ? r.hits.some((x) => x.places.some((y) => y.def)) : null,
      });
      // One name the index knows is enough: the text lists the names it found.
      text = r.index_state === 'fresh' ? t.answerText(r.hits) : '';
      if (event === 'failed' && !(deps.failureDelivers ?? FAILURE_DELIVERS)) {
        row.would_reason = 'failed_call_no_delivery';
        row.in_comparison = false;
      } else {
        row.would_reason = r.index_state !== 'fresh' ? r.index_state : text ? 'none' : 'no_match';
        row.would_serve = row.would_reason === 'none';
      }
      row.served = row.would_serve && row.arm === 'served';
      row.added_chars = row.served ? text.length : 0;
    }
    row.added_ms = Date.now() - t0;
    h.logRow('code_search_trial', 'search', p, row);
    return row.served ? { hookSpecificOutput: { hookEventName: event === 'failed' ? 'PostToolUseFailure' : 'PostToolUse', additionalContext: text } } : null;
  } catch {
    if (row && h) h.logRow('code_search_trial', 'search', p, { ...row, would_serve: false, would_reason: 'error', served: false, added_chars: 0, added_ms: Date.now() - t0 });
    return null;
  }
}

const IS_MAIN = (() => { try { return !!process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); } catch { return false; } })();

if (IS_MAIN) {
  try {
    if (opt('code_search_trial', false) === true) {
      const out = await handle(readStdin(), 'post');
      if (out) writeAndExit(JSON.stringify(out));
    }
  } catch { /* fail open */ }
  passthrough();
}
