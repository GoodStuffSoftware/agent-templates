// PreToolUse on the desktop scheduled-task tools. ADVISORY ONLY: one short
// additionalContext note on routine placement (folder effort pin, start effort,
// the /ac recommend rule). Never blocks, no permissionDecision. Fail-open.
// Kill switch: plugin option `routine_placement_note` (default true).
// ONE DENY: a create_scheduled_task call from a session whose cwd is under a `.claude/worktrees/` path is
// refused, because the app records the creating session's cwd as the task's cwd (the tool has no cwd input)
// and the task breaks when the worktree is removed. Kill switch: `scheduled_task_worktree_guard` (default true).
import { join } from 'node:path';
import { readStdin, opt, passthrough, claudeDir, configDir } from './lib/context.mjs';
import {
  applies, buildNote, folderPinInfo, userDefault, readFolderMap, registerHasId, taskModelLine, pinApplicability, skillPath,
} from './lib/routine-placement.mjs';

function inWorktree(cwd) {
  return /(^|[\\/])\.claude[\\/]worktrees([\\/]|$)/i.test(String(cwd || ''));
}

try {
  const p = readStdin();
  if (p.tool_name === 'mcp__scheduled-tasks__create_scheduled_task'
      && opt('scheduled_task_worktree_guard', true) && inWorktree(p.cwd || process.cwd())) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'create_scheduled_task would record this worktree as the working folder of the task, and the task breaks when the worktree is removed. Create it from a session in a stable folder instead (option scheduled_task_worktree_guard turns this check off).',
      },
    }));
    process.exit(0);
  }
  if (!opt('routine_placement_note', true)) passthrough();
  if (!applies(p.tool_name, p.tool_input)) passthrough();
  const cwd = p.cwd || process.cwd();
  const cfg = configDir();
  const info = folderPinInfo(cwd);
  const taskId = p.tool_input && typeof p.tool_input.taskId === 'string' ? p.tool_input.taskId : '';
  const taskModel = taskModelLine(claudeDir(), taskId);
  const note = buildNote({
    cwd,
    pin: info ? info.text : null,
    pinStart: info ? info.start : null,
    taskModel,
    applic: pinApplicability(cwd, taskModel.model),
    skill: skillPath(claudeDir(), taskId),
    userDef: userDefault(claudeDir()),
    map: readFolderMap(cfg),
    why: registerHasId(join(cfg, 'decision-register.json')),
  });
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: note },
  }));
} catch {
  // fail open
}
passthrough();
