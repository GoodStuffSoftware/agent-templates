// SessionStart / UserPromptSubmit — inject the operator's standing rules.
//
// One file, two events, selected by ARGV (`--event session-start` /
// `--event user-prompt`), never sniffed from the payload — the two events'
// payloads barely overlap (session-start has no prompt text at all), and an
// event inferred from payload shape cannot be driven deterministically from
// a test. tests/helpers.mjs's runHook() already supports passing argv for
// exactly this reason.
//
// Silence is the default state (see hooks/lib/rules.mjs's own banner): a
// turn with nothing to say produces EMPTY STDOUT, not an empty JSON envelope
// and never a systemMessage. A rule firing is not news the operator needs a
// line of chrome about on every single prompt — that chrome is exactly the
// token tax this whole feature exists to cut.
//
// user-prompt evaluates TWO scopes — 'always' (unconditional; the reason
// gates exist, see delegate-reminder) and 'user-prompt' (regex-gated) — and
// the results are re-sorted back into the ORIGINAL FILE ORDER (built-ins in
// shipped order, then user rules in file order) rather than left in
// call-then-call order, so an 'always' rule checked second in this file
// never jumps ahead of a 'user-prompt' rule that appears earlier in
// standing-rules.json.
//
// The rendered block is hard-capped at the standing_rules_max_chars option
// (default 4000 when unset, never above 9500): the harness silently truncates
// additionalContext above 10000 by writing it to a file and substituting a
// preview (verified behaviour), and there is no reason for this feature — built
// to SAVE tokens — to ever approach that. See outputCap() and cutToCap() in lib/rules.mjs: the "(N more rules dropped)" note rides on top of the cap, so the cut never takes it.

import { readStdin, opt, passthrough, sessionIsSubagent, appendLog } from './lib/context.mjs';
import { matchRules, renderRules, renderSessionStart, readRules, ruleProblems, cutToCap, outputCap, logRuleFires, pickEventTurnText, markEventTurnTold } from './lib/rules.mjs';

// One line for the main session when a rule or knowledge record the config says is on was refused by validation (a bad
// regex that does not compile, a bad field). Empty string when everything is valid: nothing is emitted, no tokens.
async function invalidNotice() {
  let rules = 0; let records = 0;
  try { rules = ruleProblems().length; } catch { /* fail open */ }
  try {
    const { loadKnowledge } = await import('./lib/knowledge-store.mjs');
    records = loadKnowledge().dropped.filter((d) => d.configuredOn).length;
  } catch { /* fail open */ }
  if (!rules && !records) return '';
  const parts = [rules && `${rules} standing rule${rules === 1 ? '' : 's'}`, records && `${records} knowledge record${records === 1 ? '' : 's'}`].filter(Boolean).join(' and ');
  return `agent-companion: ${parts} switched on in the config ${rules + records === 1 ? 'is' : 'are'} off because validation refused ${rules + records === 1 ? 'it' : 'them'}. Run rules.mjs lint${records ? ' and knowledge.mjs lint' : ''} to see why.`;
}

function emit(hookEventName, text, cap = outputCap()) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName, additionalContext: cutToCap(text, cap) },
  }));
  process.exit(0);
}

try {
  const p = readStdin();
  const argv = process.argv.slice(2);
  const eventIdx = argv.indexOf('--event');
  const event = eventIdx >= 0 ? argv[eventIdx + 1] : '';
  const sessionId = p.session_id;
  if (!opt('standing_rules', true)) passthrough(); // off means off: no rules loaded, no notice

  if (event === 'session-start') {
    // SessionStart also fires inside a subagent that compacts. A worker gets
    // only the rules that apply to a worker (audience 'all'); the orchestration
    // rules (spawn, ask the operator, resume, poll) would be noise it cannot act on.
    const isSub = sessionIsSubagent(p);
    // The notice goes to the main session only, never to a worker.
    const notice = isSub ? '' : await invalidNotice();
    const slow = [];
    const matched = matchRules({ scope: 'session-start', sessionId, subagent: isSub, cwd: p.cwd, slow });
    // A gate that ran out of its time budget silenced only the rules behind it; one row says which gate, how long, how many files.
    for (const s of slow) appendLog('standing-rules.jsonl', { at: new Date().toISOString(), session_id: String(sessionId ?? ''), event: 'session-start-gate-slow', gate: s.gate, ms: s.ms, files: s.files });
    const r = renderSessionStart(matched);
    if (!r.text && !notice) passthrough();
    if (!r.text) emit('SessionStart', notice, notice.length + 10);
    if (notice) { r.text = `${r.text}\n${notice}`; r.extra += notice.length + 1; }
    // A rule lost to the budget is said loudly at the top of the block (renderSessionStart) and recorded here, so the
    // scout and a later look can count the sessions that ran without a rule. Nothing is written when all rules fit.
    if (r.dropped.length > 0) {
      appendLog('standing-rules.jsonl', {
        at: new Date().toISOString(),
        session_id: String(sessionId ?? ''),
        event: 'session-start-overflow',
        audience: sessionIsSubagent(p) ? 'subagent' : 'lead',
        cap: r.cap,
        wanted: r.wanted,
        delivered: r.used,
        dropped: r.dropped,
      });
    }
    logRuleFires({ rules: matched, scope: 'session-start', cap: r.cap, sessionId, agentId: p.agent_id });
    emit('SessionStart', r.text, outputCap({ sessionStart: true }) + r.extra);
  } else if (event === 'user-prompt') {
    const prompt = p.prompt ?? p.user_input ?? '';
    const always = matchRules({ scope: 'always', sessionId });
    const prompted = matchRules({ scope: 'user-prompt', text: prompt, sessionId });

    const { rules: all } = readRules();
    const order = new Map(all.map((r, i) => [r.id, i]));
    // An event turn (nothing typed by the operator) also gets the 'event-turn' rules; a subagent never does.
    const events = pickEventTurnText(
      matchRules({ scope: 'event-turn', text: prompt, sessionId, subagent: sessionIsSubagent(p) }), sessionId,
    );
    const matched = [...always, ...prompted, ...events].sort(
      (a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0),
    );

    const text = renderRules(matched);
    if (!text) passthrough();
    // A delegation-drift rule is due once per guard firing: record that this
    // one went out, so the next prompt is silent until the guard fires again.
    if (matched.some((r) => r.gate === 'delegation-drift')) {
      try {
        const { markReminded } = await import('./lib/delegation.mjs');
        markReminded(sessionId);
      } catch { /* fail open: at worst the reminder repeats */ }
    }
    const delivered = cutToCap(text);
    markEventTurnTold(events, sessionId, delivered);
    const scopeOf = new Map([...always.map((r) => [r.id, 'always']), ...prompted.map((r) => [r.id, 'user-prompt']), ...events.map((r) => [r.id, 'event-turn'])]);
    logRuleFires({ rules: matched, scope: (r) => scopeOf.get(r.id) ?? 'user-prompt', sessionId, agentId: p.agent_id });
    emit('UserPromptSubmit', text);
  } else {
    passthrough(); // unknown/missing --event: never guess which payload shape this is
  }
} catch {
  passthrough(); // never break a session
}
