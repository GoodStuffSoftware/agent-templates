// Built-in knowledge records (generic only; spec docs/KNOWLEDGE.md section F, built by leg 6).
// Plain records as knowledge.json holds them; a user record with the same id is shallow-merged over it.
// Every record keeps its text short (section H: the text is paid on every fire) and carries examples that
// checkExamples() passes (tests/knowledge-builtins.test.mjs runs them).

import { fileURLToPath } from 'node:url';
import { stateFile, readJson, writeJsonAtomic } from './context.mjs';

// The real plugin path for the records whose text names a script (resolved as rules.mjs does; rules.mjs is NOT imported here:
// it imports the store, which imports this file). An agent cannot expand a placeholder, so the path is in the text.
export const PLUGIN_ROOT = (process.env.CLAUDE_PLUGIN_ROOT || fileURLToPath(new URL('../..', import.meta.url))).replace(/\\/g, '/').replace(/\/+$/, '');
const at = (s) => s.replace(/@/g, () => PLUGIN_ROOT); // a function, so a `$` in the path is literal

const SRC = { by: 'builtin', at: '2026-12-05T00:00:00.000Z' };
const LEAD = { level: 'role', roles: ['lead'] };
const bt = (tool, args) => ({ on: 'before-tool', tool, ...(args ? { args } : {}) });
const tool = (name, args) => ({ tool: name, args });

// ---- the batched-release spawn record ----------------------------------------------------------------------------

// A brief that asks for a release's fix round or its landing: a TYPE/ROLE header naming it, or the phrase.
// Deliberately NOT a bare "landing"/"fix round": an ordinary leg brief mentions them ("the landing worker runs the suite").
export const RELEASE_WORKER_MATCH = String.raw`(?:^|\n)\s*(?:TYPE|ROLE):\s*(?:fix[- ]?round|fixer|landing|lander)\b|\bfix[- ]round\s+and\s+(?:the\s+)?landing\b|\bland\s+the\s+release\b`;

// The gate 'release-worker-repeat' (rules.mjs gateSatisfied) holds once an EARLIER fix-round or landing brief for the SAME
// release (the version or release/<x> branch the brief names) was noted in this session. The spawn hook calls
// noteReleaseWorker() after it has matched, so the first such brief of a release never fires the record and the second does.
// A brief that continues a worker from its auto-handoff file is not a second worker: neither counted nor reprimanded.
// State: <state dir>/release-workers.json = { ['<sessionId>|<release>']: { n, at } }; keys older than 7 days are pruned.
export const RELEASE_WORKER_STATE = 'release-workers.json';
const RW_TTL_MS = 7 * 24 * 3600 * 1000;

export function isReleaseWorkerBrief(text) {
  try { return new RegExp(RELEASE_WORKER_MATCH, 'i').test(String(text || '')); } catch { return false; }
}

// A continuation brief points at the predecessor's handoff file (or says it continues one).
export function isHandoffContinuation(text) {
  return /\bauto-handoff\b|[-_]handoff\.md\b|\bhandoff file\b|\bpredecessor\b|\bcontinuation of (?:the|a|an|your)\b/i.test(String(text || ''));
}

// The release a brief names: `release/<x>` first, else the first dotted version. '' when it names none.
export function releaseOf(text) {
  const t = String(text || '');
  const m = /\brelease\/([\w.-]*\d[\w.-]*)/i.exec(t) || /\b(\d+\.\d+\.\d+(?:-[\w.]+)?)\b/.exec(t);
  return m ? m[1].replace(/[.-]+$/, '') : '';
}

const rwKey = (sessionId, text) => `${sessionId}|${releaseOf(text)}`;

// True when this brief is a repeat: an earlier fix-round or landing brief of the same release was noted this session.
export function releaseWorkerRepeat(sessionId, text) {
  try {
    if (!sessionId || isHandoffContinuation(text)) return false;
    const st = readJson(stateFile(RELEASE_WORKER_STATE), {});
    const e = st && typeof st === 'object' ? st[rwKey(sessionId, text)] : null;
    return ((e && e.n) || 0) >= 1;
  } catch { return false; }
}

// Count one fix-round or landing brief for (session, release); returns the new count (0 when the brief is not one or is a
// handoff continuation). Never throws.
export function noteReleaseWorker(sessionId, text, now = Date.now()) {
  try {
    if (!sessionId || !isReleaseWorkerBrief(text) || isHandoffContinuation(text)) return 0;
    const file = stateFile(RELEASE_WORKER_STATE);
    const st = readJson(file, {});
    const doc = {};
    for (const [k, v] of Object.entries(st && typeof st === 'object' && !Array.isArray(st) ? st : {})) {
      if (v && typeof v.at === 'number' && now - v.at < RW_TTL_MS) doc[k] = v;
    }
    const key = rwKey(sessionId, text);
    const n = ((doc[key] && doc[key].n) || 0) + 1;
    doc[key] = { n, at: now };
    writeJsonAtomic(file, doc);
    return n;
  } catch { return 0; }
}

// ---- the records -------------------------------------------------------------------------------------------------

const KILL_BY_NAME = String.raw`\b(?:pkill|killall)\b|\btaskkill\b(?=[^|;&]*[/-]{1,2}(?:IM|FI)\b)|\bStop-Process\b[^|;&]*-Name\b`;
const POLL_LOOP = String.raw`\bsleep\s+\d{2,}|\bgh\s+run\s+watch\b|\bgh\s+pr\s+checks\b[^|;&]*--watch\b|\bwhile\s+(?:true|:)\b`;

export function builtinRecords() {
  return [
    {
      id: 'batched-release-one-worker',
      kind: 'rule',
      text: 'Batched release: after the whole-diff review, ONE worker does the fix round and the landing. A context-overflow handoff continues as one fresh worker carrying all the remaining scope. No separate lander.',
      scope: { level: 'role', roles: ['writer', 'fixer', 'lander'] },
      triggers: [{ on: 'spawn', match: RELEASE_WORKER_MATCH, roles: ['writer', 'fixer', 'lander'] }],
      enforce: 'remind',
      gate: 'release-worker-repeat',
      source: SRC,
      examples: {
        fire: ['TYPE: fix-round\nROLE: writer\nRelease 1.2.3: fix the review findings, then land.', 'ROLE: lander\nLand the release branch.'],
        skip: ['TYPE: bounded-feature\nROLE: writer\nBuild leg 3 of the release. The landing worker runs the full suite.', 'TYPE: code-review\nROLE: reviewer\nReview the whole diff of the release.'],
      },
    },
    {
      id: 'kill-by-pid-only',
      kind: 'rule',
      text: 'Never kill a process by image or name (taskkill /IM, pkill, killall, Stop-Process -Name): it hits other sessions\' processes. Look up the PID you own, then kill that PID only.',
      scope: { level: 'global' },
      triggers: [bt('^(?:Bash|PowerShell)$', KILL_BY_NAME)],
      enforce: 'guard',
      source: SRC,
      examples: {
        fire: [tool('Bash', { command: 'taskkill /F /IM node.exe' }), tool('Bash', { command: 'pkill -f server' }), tool('Bash', { command: 'killall chrome' }), tool('PowerShell', { command: 'Stop-Process -Name node -Force' })],
        skip: [tool('Bash', { command: 'taskkill /PID 4242 /F' }), tool('Bash', { command: 'kill 4242' }), tool('PowerShell', { command: 'Stop-Process -Id 4242' }), tool('Bash', { command: 'pgrep -f server' })],
      },
    },
    {
      id: 'one-wait-no-poll-loops',
      kind: 'rule',
      text: 'One completion wait: run long work in the background and block once for its result. No sleep, watch or poll loops. For CI, pr-wait in the background; never gh run watch.',
      scope: { level: 'global' },
      triggers: [bt('^(?:Bash|PowerShell)$', POLL_LOOP)],
      enforce: 'remind',
      legacy: 'poll-guard-doctrine',
      source: SRC,
      examples: {
        fire: [tool('Bash', { command: 'sleep 60 && gh pr checks 12' }), tool('Bash', { command: 'gh run watch 99' }), tool('Bash', { command: 'while true; do curl -s localhost; done' })],
        skip: [tool('Bash', { command: 'sleep 2' }), tool('Bash', { command: 'gh pr view 12' }), tool('Read', { file_path: 'a.txt' })],
      },
    },
    {
      id: 'look-before-asking',
      kind: 'rule',
      text: 'Before asking: read the files, docs and data that could answer it, and decide from them. Ask only what only the operator can settle.',
      scope: LEAD,
      triggers: [bt('^AskUserQuestion$')],
      enforce: 'remind',
      source: SRC,
      examples: {
        fire: [tool('AskUserQuestion', { question: 'Which option?' })],
        skip: [tool('Bash', { command: 'ls' })],
      },
    },
    {
      id: 'resume-or-spawn-fresh',
      kind: 'rule',
      text: 'Continue a worker only while its cache is warm (under 5 min) and the follow-on is short (about 10 calls); else spawn fresh with a short handoff.',
      scope: LEAD,
      triggers: [bt('^SendMessage$', '\\bto=(?!main\\b|parent\\b)')],
      enforce: 'remind',
      legacy: 'resume-doctrine',
      source: SRC,
      examples: {
        fire: [tool('SendMessage', { to: 'worker-a', message: 'continue' })],
        skip: [tool('SendMessage', { to: 'main', message: 'done' }), tool('SendMessage', { to: 'parent', message: 'done' })],
      },
    },
    {
      id: 'delegate-first-doctrine',
      kind: 'rule',
      text: 'Orchestrator: reads, searches, shell, tests and self-contained edits go to subagents; you plan and decide. Max three execution calls in a row. Set each spawn\'s model; writer briefs name files and functions or line ranges.',
      scope: LEAD,
      triggers: [bt('^Agent$')],
      enforce: 'remind',
      legacy: 'delegate-first',
      source: SRC,
      examples: { fire: [tool('Agent', { prompt: 'x' })], skip: [tool('Bash', { command: 'ls' }), tool('Read', { file_path: 'a.txt' })] },
    },
    {
      id: 'coordinator-message-prefixes',
      kind: 'rule',
      text: 'Messages to your coordinator start with QUESTION: (decision needed), BLOCKED: (stuck), DONE:, CHANGE:, FINDING:, ANSWER: or CLOUD-TEST: <branch> <sha40> [suite]. Status goes on your task list; never message to report progress or acknowledge.',
      scope: LEAD,
      triggers: [bt('^SendMessage$')],
      enforce: 'remind',
      gate: 'child_session',
      legacy: 'child-coordinator-messages',
      source: SRC,
      examples: { fire: [tool('SendMessage', { to: 'main', message: 'x' })], skip: [tool('Bash', { command: 'ls' })] },
    },
    {
      id: 'pr-wait-script',
      kind: 'rule',
      text: at('PR/CI wait: run_in_background (foreground dies at 2m), no gh/sleep loops, never gh run watch or gh pr checks --watch (parallel watchers emptied the hourly GitHub limit): node "@/scripts/pr-wait.mjs" <pr|branch|sha>'),
      scope: LEAD,
      triggers: [bt('^(?:Bash|PowerShell)$', String.raw`\bgh\s+(?:pr\s+(?:checks|status)|run\s+(?:watch|list|view))\b|\bsleep\s+\d{2,}`)],
      enforce: 'remind',
      gate: 'pr_wait',
      legacy: 'pr-wait-hint',
      source: SRC,
      examples: {
        fire: [tool('Bash', { command: 'gh pr checks 12' }), tool('Bash', { command: 'gh run watch 99' }), tool('Bash', { command: 'sleep 120' })],
        skip: [tool('Bash', { command: 'gh pr view 12' }), tool('Bash', { command: 'git status' }), tool('Bash', { command: 'sleep 2' })],
      },
    },
    {
      id: 'cloud-test-lead-handling',
      kind: 'rule',
      text: at('A worker line "CLOUD-TEST: <branch> <sha40> [suite]" is a cloud test run: node "@/scripts/cloud-test.mjs" lookup <repo-dir> gives trigger and suite; RemoteTrigger run {"text":"<branch> <sha40>"}; then same script: wait <repo-dir> <branch> <sha40> --suite <name>, in the background (exit 0 pass, 1 fail, 2 timeout). Reply: exit code, summary, "result committed as <oid>; git pull --no-rebase".'),
      scope: LEAD,
      // An event turn fires it only when the turn carries a worker line "CLOUD-TEST: <branch> <sha40>"; a plain event turn does not.
      triggers: [bt('^RemoteTrigger$'), { on: 'event-turn', match: String.raw`(?:^|[\r\n>])[ \t]*CLOUD-TEST:[ \t]+\S+[ \t]+[0-9a-f]{40}\b` }],
      enforce: 'remind',
      gate: 'cloud-test-runners',
      legacy: 'cloud-test-lead',
      source: SRC,
      examples: { fire: [tool('RemoteTrigger', { action: 'run' }), { channel: 'event-turn', text: `<task-notification>\nDONE: ok\nCLOUD-TEST: feat/x ${'a'.repeat(40)} unit\n</task-notification>` }], skip: [tool('Bash', { command: 'ls' }), { channel: 'prompt', text: 'hello' }, { channel: 'event-turn', text: '<task-notification>DONE: built it</task-notification>' }] },
    },
    {
      id: 'message-to-parent-format',
      kind: 'rule',
      text: 'Message to your parent: outcome first, one screen, no narration; start it with QUESTION:, BLOCKED: or DONE:. A blocker goes in full, once. Never message to report progress or acknowledge.',
      scope: { level: 'role', roles: ['worker'] },
      triggers: [bt('^SendMessage$', '\\bto=(?:main|parent)\\b')],
      enforce: 'remind',
      source: SRC,
      examples: {
        fire: [{ tool: 'SendMessage', args: { to: 'main', message: 'done' }, isSubagent: true, role: 'writer' }],
        skip: [{ tool: 'SendMessage', args: { to: 'worker-a', message: 'go' }, isSubagent: true, role: 'writer' }],
      },
    },
    {
      id: 'scheduled-task-reporting',
      kind: 'rule',
      text: 'A scheduled or remote task runs unattended: its prompt must say where results go, run to an end state, and never wait for an answer.',
      scope: LEAD,
      triggers: [bt('(?:RemoteTrigger|create_scheduled_task)$')],
      enforce: 'remind',
      source: SRC,
      examples: {
        fire: [tool('RemoteTrigger', { action: 'run' }), tool('mcp__scheduled-tasks__create_scheduled_task', { prompt: 'x' })],
        skip: [tool('mcp__scheduled-tasks__list_scheduled_tasks', {})],
      },
    },
    {
      id: 'artifact-layout',
      kind: 'rule',
      text: 'Artifact: lead with the result, one screen, plain headings; links or attachments rather than pasted paths.',
      scope: LEAD,
      triggers: [bt('^Artifact$')],
      enforce: 'remind',
      source: SRC,
      examples: { fire: [tool('Artifact', { title: 't' })], skip: [tool('Write', { file_path: 'a.md' })] },
    },
    {
      id: 'after-merge-cleanup',
      kind: 'rule',
      text: 'After a merge: confirm the sha is on the target, then delete the merged branch and worktree (git branch -d). Never delete unmerged work.',
      scope: LEAD,
      triggers: [bt('^Bash$', '\\b(?:gh\\s+pr\\s+merge|git\\s+merge)\\b')],
      enforce: 'remind',
      source: SRC,
      examples: {
        fire: [tool('Bash', { command: 'gh pr merge 12 --squash' }), tool('Bash', { command: 'git merge origin/main' })],
        skip: [tool('Bash', { command: 'git status' }), tool('Bash', { command: 'gh pr view 12' })],
      },
    },
    {
      id: 'post-install-verify',
      kind: 'rule',
      text: 'After a plugin install: start a fresh session and confirm the new version actually runs before calling it live.',
      scope: LEAD,
      triggers: [bt('^Bash$', '\\bplugin\\s+(?:install|update)\\b')],
      enforce: 'remind',
      source: SRC,
      examples: {
        fire: [tool('Bash', { command: 'claude plugin install my-plugin@market' })],
        skip: [tool('Bash', { command: 'claude plugin list' })],
      },
    },
    {
      id: 'hooks-change-release-check',
      kind: 'rule',
      text: 'A change under hooks/ alters behaviour for every session: add a test, and record it in the release notes.',
      scope: LEAD,
      triggers: [bt('^(?:Edit|Write)$', '(?:^|[\\\\/])hooks[\\\\/]')],
      enforce: 'remind',
      source: SRC,
      examples: {
        fire: [tool('Edit', { file_path: 'plugin/hooks/guard.mjs' })],
        skip: [tool('Edit', { file_path: 'plugin/docs/guide.md' })],
      },
    },
    {
      id: 'build-once-before-push',
      kind: 'rule',
      text: 'Build and test once before the push; the push starts CI, so do not rebuild after it.',
      scope: LEAD,
      triggers: [bt('^Bash$', '\\bgit\\s+push\\b')],
      enforce: 'remind',
      source: SRC,
      examples: {
        fire: [tool('Bash', { command: 'git push origin HEAD:release/1.2.3' })],
        skip: [tool('Bash', { command: 'git pull --no-rebase' })],
      },
    },
    {
      id: 'browser-tabs-reuse',
      kind: 'rule',
      text: 'Reuse an open tab when one fits; close the tabs you open when you are done.',
      scope: { level: 'global' },
      triggers: [bt('tabs_create')],
      enforce: 'remind',
      source: SRC,
      examples: {
        fire: [tool('mcp__browser__tabs_create_mcp', {})],
        skip: [tool('mcp__browser__tabs_context_mcp', {})],
      },
    },
  ];
}
