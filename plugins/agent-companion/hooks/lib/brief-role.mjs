// The role a worker was briefed with: the ROLE: line of its brief, in lower case, or '' when there is none. No hook payload carries the
// brief, so it is read from the head of the worker's own transcript. Both readers are loaded on use: most hook calls never need them.
export async function briefRole(p) {
  try {
    const { resolveAgentTranscript } = await import('./runaway.mjs');
    const { readBrief } = await import('./step-budget.mjs');
    const m = /^[ \t]*ROLE:[ \t]*([A-Za-z-]+)/m.exec(readBrief(resolveAgentTranscript(p)) || '');
    return m ? m[1].toLowerCase() : '';
  } catch { return ''; }
}
