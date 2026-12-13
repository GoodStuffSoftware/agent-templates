// UserPromptSubmit and SubagentStop: knowledge capture (hooks/lib/knowledge-capture.mjs, docs/KNOWLEDGE.md section C).
//   --event prompt  remember words and frustration phrases -> one short additionalContext line (main thread only)
//   --event stop    a worker's LESSON: lines -> pending records; repeated guard refusals -> pending proposals
// Fail open: on any error nothing is captured and one error row is written. Kill switch: plugin option `knowledge_capture`.
import { readStdin, opt, passthrough, callerIsSubagent } from './lib/context.mjs';
import { promptCapture, harvestLessons, guardRefusalCapture, retireStalePending, captureError } from './lib/knowledge-capture.mjs';

try {
  const p = readStdin();
  if (!opt('knowledge_capture', true)) passthrough();
  const i = process.argv.indexOf('--event');
  const event = i >= 0 ? process.argv[i + 1] : '';
  if (event === 'prompt' && !callerIsSubagent(p)) {
    const text = await promptCapture(p);
    if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } }));
  } else if (event === 'stop') {
    harvestLessons(p);
    guardRefusalCapture();
    retireStalePending();
  }
} catch (e) {
  try { captureError('entry', e, {}); } catch { /* fail open */ }
}
passthrough();
