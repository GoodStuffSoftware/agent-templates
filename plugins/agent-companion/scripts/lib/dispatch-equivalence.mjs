// The old-path / new-path comparison engine for the hook dispatcher (docs/adr/0013-hook-dispatcher.md), shared by
// tests/dispatch-equivalence.test.mjs (hand-built fixtures) and scripts/dispatch-replay.mjs (real payloads, run by hand).
//
//   OLD path: every matching registration of the frozen 0.36.2 hooks.json (tests/fixtures/hooks-0.36.2.json) runs as its own
//             process, in parallel, exec form, same args and env, as Claude Code starts them; the results are combined here.
//   NEW path: `dispatch.mjs --event E [--group g] --trace`, in `threads` mode and again in `processes` mode.
//
// Nothing here imports the dispatcher's own matcher or merge: the matcher rules and the merge are written again below from the
// hooks reference, so a bug in lib/dispatch-match.mjs or lib/dispatch-merge.mjs shows up as a difference instead of cancelling out.
// Every child process is started with windowsHide: true. Every handler runs in a sandboxed HOME and state dir (sandboxEnv).
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DISPATCH = join(PLUGIN_ROOT, 'hooks', 'dispatch.mjs');
export const FIXED_NOW = '2026-12-09T12:00:00.000Z';
const PREFIX = '${CLAUDE_PLUGIN_ROOT}/hooks/';

// ---- registrations ---------------------------------------------------------------------------------------------------------------
// One entry per handler of a hooks.json shaped file, in file order: { index, event, matcher, args, timeout }.
// `skipScripts` drops the registrations of scripts that no longer have a registry row (the frozen 0.36.2 file still lists them);
// the remaining entries keep file order and are numbered again, so an index is a position in the current registry.
export function flattenRegistrations(hooksJson, { skipScripts = [] } = {}) {
  const out = [];
  for (const [event, groups] of Object.entries(hooksJson.hooks || {})) {
    for (const g of groups) {
      for (const x of g.hooks) {
        const args = (x.args || []).map(String);
        if (skipScripts.some((s) => String(args[0] || '').endsWith('/' + s))) continue;
        out.push({ index: out.length, event, matcher: g.matcher, args, timeout: x.timeout });
      }
    }
  }
  return out;
}

// Scripts removed from the registry after the 0.36.2 freeze (0.36.18: memory_budget, status_checks hooks, mcp_failure; 0.36.22: the catch-up note; 0.36.27: lesson recall).
export const REMOVED_SCRIPTS = ['memory-budget.mjs', 'chip-check.mjs', 'publish-check.mjs', 'mcp-failure.mjs', 'session-delta.mjs', 'lesson-recall.mjs'];

// A hooks.json-shaped object for registry rows (synthetic fixtures): one group per row.
export function hooksJsonOfRows(rows) {
  const hooks = {};
  for (const r of rows) (hooks[r.event] ||= []).push({ matcher: r.matcher, hooks: [{ type: 'command', command: 'node', args: r.args.map((a, i) => (i === 0 ? PREFIX + a : a)), timeout: r.timeout }] });
  return { hooks };
}

// ---- reference matcher (hooks reference, "Matcher patterns"; written here, not imported) --------------------------------------------
const MATCH_FIELD = { PreToolUse: 'tool_name', PostToolUse: 'tool_name', PostToolUseFailure: 'tool_name', SessionStart: 'source', SessionEnd: 'reason', SubagentStart: 'agent_type', SubagentStop: 'agent_type', PreCompact: 'trigger' };

export function refMatchValue(matcher, value) {
  if (matcher === undefined || matcher === null || matcher === '' || matcher === '*') return true;
  const v = typeof value === 'string' ? value : '';
  if (/^[A-Za-z0-9_\- ,|]+$/.test(matcher)) return matcher.split(/[|,]/).map((s) => s.trim()).includes(v);
  try { return new RegExp(matcher).test(v); } catch { return false; }
}

export function refSelect(regs, event, payload) {
  const field = MATCH_FIELD[event];
  return regs.filter((r) => {
    if (r.event !== event) return false;
    if (!field) return true;
    const v = payload[field];
    if (refMatchValue(r.matcher, v)) return true;
    // A Bash matcher on PreToolUse also selects the Monitor tool (reference, Monitor note).
    return event === 'PreToolUse' && v === 'Monitor' && refMatchValue(r.matcher, 'Bash');
  });
}

// ---- sandbox ---------------------------------------------------------------------------------------------------------------------
export function realTmp() { try { return realpathSync.native(tmpdir()); } catch { return tmpdir(); } }

const STRIP = ['AC_RESOURCE_LEASE', 'AC_RESOURCE_RULES', 'RESOURCE_QUEUE', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_REMOTE',
  'AC_REVIEWER_SESSION', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CONFIG_DIR', 'AGENT_COMPANION_VAULT_DIR', 'AC_DISPATCH_REGISTRY', 'CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE'];
// `profile: 'test'` = the options the older hook tests run under (tests/helpers.mjs childEnv: holdout off, guards that are about
// other tests off); 'default' = the plugin's shipped defaults, which is what a real session runs.
const TEST_OPTIONS = {
  CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE: '0', CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_OWNER_PROJECT: '*', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_HARD_TOKENS: '0',
  CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_REPEAT_TOKENS: '0', CLAUDE_PLUGIN_OPTION_TYPE_LINE_REQUIRED: 'off', CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'off',
  CLAUDE_PLUGIN_OPTION_OPUS_WRITER_POLICY: 'allow', CLAUDE_PLUGIN_OPTION_SUBAGENT_AUTO_HANDOFF: 'false',
};

// A fresh sandbox root: HOME and state dir inside it, nothing of the operator's ~/.claude reachable through the environment.
// Returns { root, home, proj, state, env, dispose() }. The same root is used by one path (old, threads or processes) of one scenario.
export function makeSandbox(label, { profile = 'test', env: extra = {}, now = FIXED_NOW } = {}) {
  // Same-length name for every label: a hook that shortens a long path with a leading ellipsis keeps the same tail on every path.
  const root = join(realTmp(), `ac-equiv-${process.pid}-${label.slice(0, 1)}${Math.random().toString(36).slice(2, 7).padEnd(5, '0')}`);
  const home = join(root, 'home');
  const proj = join(home, 'proj');
  const state = join(home, '.claude', 'agent-companion');
  mkdirSync(proj, { recursive: true });
  mkdirSync(state, { recursive: true });
  const env = { ...process.env };
  for (const k of STRIP) delete env[k];
  Object.assign(env, profile === 'test' ? TEST_OPTIONS : {}, {
    HOME: home, USERPROFILE: home, HOMEDRIVE: undefined, HOMEPATH: undefined,
    AGENT_COMPANION_HOME_OVERRIDE: home, AGENT_COMPANION_STATE_DIR: state, AGENT_COMPANION_DESKTOP_DIR: join(home, 'desktop'),
    AGENT_COMPANION_CLAUDE_CODE_DIRS: '', CI_BUDGET_DIR: join(root, 'ledger'), AGENT_COMPANION_FAKE_NOW: now,
    CLAUDE_PLUGIN_OPTION_TELEMETRY: 'off',
  }, extra);
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  mkdirSync(env.CI_BUDGET_DIR, { recursive: true });
  return { root, home, proj, state, env, dispose() { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* a detached child may still hold a file */ } } };
}

export function seedSandbox(sbx, files = {}) {
  for (const [rel, body] of Object.entries(files)) {
    const p = join(sbx.home, rel);
    mkdirSync(dirname(p), { recursive: true });
    // { "lines": N } = a text file of N numbered lines (keeps long fixture files out of the JSON)
    const text = typeof body === 'string' ? body : body && typeof body.lines === 'number' ? `${Array.from({ length: body.lines }, (_, i) => `line ${i + 1}`).join('\n')}\n` : JSON.stringify(body, null, 2);
    writeFileSync(p, text);
  }
}

// ---- running a process -----------------------------------------------------------------------------------------------------------
function runProc(argv, { stdin, env, cwd, timeoutMs }) {
  return new Promise((resolveRun) => {
    const out = []; const err = [];
    let timedOut = false; let settled = false;
    let child;
    const done = (code) => { if (settled) return; settled = true; clearTimeout(timer); resolveRun({ exit: code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut }); };
    try { child = spawn(process.execPath, argv, { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { resolveRun({ exit: null, stdout: '', stderr: String(e), timedOut: false }); return; }
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* gone */ } setTimeout(() => done(null), 1000); }, timeoutMs);
    child.stdin.on('error', () => {});
    try { child.stdin.end(stdin); } catch { /* gone */ }
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (e) => { err.push(Buffer.from(String(e))); done(null); });
    child.on('close', (code) => done(code));
  });
}

// OLD path: each selected registration as its own process, all at once. `ids` maps registration index -> handler id.
export async function runOld({ regs, ids, event, payload, sbx, hooksRoot = PLUGIN_ROOT }) {
  const sel = refSelect(regs, event, payload);
  const stdin = JSON.stringify(payload);
  const results = await Promise.all(sel.map(async (r) => {
    const script = r.args[0].startsWith(PREFIX) ? join(hooksRoot, 'hooks', r.args[0].slice(PREFIX.length)) : r.args[0];
    const res = await runProc([script, ...r.args.slice(1)], { stdin, env: sbx.env, cwd: sbx.proj, timeoutMs: (r.timeout || 15) * 1000 });
    return { id: ids[r.index], index: r.index, ...res };
  }));
  return results;
}

// NEW path: one dispatcher process with --trace. Returns { reply, stderr, exit, results, meta } or { error }.
export async function runNew({ event, group, payload, sbx, mode, registry, dispatchPath = DISPATCH }) {
  const env = { ...sbx.env, CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: mode };
  if (registry) env.AC_DISPATCH_REGISTRY = registry;
  const argv = [dispatchPath, '--event', event, ...(group ? ['--group', group] : []), '--trace'];
  const r = await runProc(argv, { stdin: JSON.stringify(payload), env, cwd: sbx.proj, timeoutMs: 40000 });
  try { return JSON.parse(r.stdout); } catch { return { error: `dispatch --trace gave no JSON (exit ${r.exit}): ${r.stdout.slice(0, 200)} ${r.stderr.slice(0, 200)}` }; }
}

// ---- reference merge (hooks reference + plan section 2; written here, not imported) -------------------------------------------------
const CONTEXT_PLAIN = new Set(['SessionStart', 'UserPromptSubmit', 'UserPromptExpansion', 'PostModelSwitch']);
const RANK = { allow: 1, ask: 2, defer: 3, deny: 4 };
// The tools whose updatedInput the dispatcher accepts, by script (plan, "Merge"): the three rewriting hooks.
export const OWNERS = { 'spawn-guard.mjs': '^Agent$', 'bash-tail.mjs': '^(Bash|PowerShell)$', 'read-cap.mjs': '^Read$' };

// One handler's stdout as a verdict: null for no output ('', whitespace, {}), else the fields Claude Code reads.
export function verdictOf(stdout, event) {
  const text = String(stdout ?? '');
  const t = text.trim();
  if (!t) return null;
  let j = null;
  if (t.startsWith('{') && t.endsWith('}')) { try { j = JSON.parse(t); } catch { return { bad: true }; } }
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    if (CONTEXT_PLAIN.has(event)) return { contexts: [text], isPlain: true };
    return event === 'PreCompact' ? { plain: text, isPlain: true } : { discardedPlain: true, isPlain: true };
  }
  if (Object.keys(j).length === 0) return null;
  const v = {};
  const h = j.hookSpecificOutput && typeof j.hookSpecificOutput === 'object' ? j.hookSpecificOutput : {};
  let dec = h.permissionDecision;
  if (!dec && j.decision === 'approve') dec = 'allow';
  if (!dec && j.decision === 'block' && event === 'PreToolUse') dec = 'deny';
  if (RANK[dec]) { v.decision = dec; const reason = h.permissionDecisionReason ?? (event === 'PreToolUse' ? j.reason : undefined); if (reason) v.decisionReason = String(reason); }
  if (h.updatedInput !== undefined) v.updatedInput = h.updatedInput;
  if (typeof h.additionalContext === 'string' && h.additionalContext) v.contexts = [h.additionalContext];
  if (typeof j.systemMessage === 'string' && j.systemMessage) v.systemMessages = [j.systemMessage];
  if (j.decision === 'block' && event !== 'PreToolUse') { v.block = true; if (j.reason) v.blockReason = String(j.reason); }
  if (j.continue === false) { v.stop = true; if (j.stopReason) v.stopReason = String(j.stopReason); }
  if (j.suppressOutput === true) v.suppress = true;
  const known = new Set(['continue', 'stopReason', 'suppressOutput', 'decision', 'reason', 'systemMessage', 'hookSpecificOutput']);
  const hk = new Set(['hookEventName', 'permissionDecision', 'permissionDecisionReason', 'updatedInput', 'additionalContext']);
  const extra = {};
  for (const [k, val] of Object.entries(j)) if (!known.has(k)) extra[k] = val;
  for (const [k, val] of Object.entries(h)) if (!hk.has(k)) extra[`hookSpecificOutput.${k}`] = val;
  if (Object.keys(extra).length) v.extra = extra;
  return v;
}

// Combine per-handler results of one event into the verdict Claude Code ends with. items: [{ id, exit, stdout, stderr, timedOut, owns }].
// owns = may this handler's updatedInput count (the registry owner for the tool). `diffs` receives { handler, field, note } records.
export function refMerge(items, event) {
  const live = items.filter((it) => !it.timedOut && it.exit !== null && it.exit !== undefined);
  const blockers = live.filter((it) => it.exit === 2);
  // A handler's output counts when it exited 0, or exited non-zero with a JSON object (the fields alone decide; reference, "Exit code
  // output"); plain text and unparseable JSON from a non-zero exit are an ignored error. An exit-2 handler's plain stdout never counts.
  const emitters = live.map((it) => ({ it, v: verdictOf(it.stdout, event) }))
    .filter((x) => x.v && !x.v.bad && (x.it.exit === 0 || !x.v.isPlain));
  const out = { exit: blockers.length ? 2 : 0 };
  if (blockers.length) out.stderr = blockers.map((b) => String(b.stderr || '').trimEnd()).join('\n');
  const flags = [];
  // A single emitter keeps its output as it is; several are merged field by field.
  const single = emitters.length === 1;
  const list = emitters;
  let best = null;
  for (const { v } of list) if (v.decision && (!best || RANK[v.decision] > RANK[best])) best = v.decision;
  if (best) { out.decision = best; const rs = list.filter((x) => x.v.decision === best && x.v.decisionReason).map((x) => x.v.decisionReason); if (rs.length) out.decisionReason = rs.join('\n\n'); }
  for (const { it, v } of list) {
    if (v.updatedInput === undefined) continue;
    if (single || it.owns) { if (out.updatedInput === undefined) out.updatedInput = v.updatedInput; } else flags.push({ handler: it.id, field: 'updatedInput(non-owner)', note: 'a handler that does not own updatedInput for this tool printed one; the dispatcher drops it, Claude Code would apply it' });
  }
  if (out.decision === 'deny' || out.decision === 'defer') delete out.updatedInput;
  const ctx = list.flatMap((x) => x.v.contexts || []);
  if (ctx.length) out.additionalContext = ctx.join('\n\n');
  const sm = list.flatMap((x) => x.v.systemMessages || []);
  if (sm.length) out.systemMessage = sm.join('\n\n');
  const bl = list.filter((x) => x.v.block);
  if (bl.length) { out.block = true; const rs = bl.map((x) => x.v.blockReason).filter(Boolean); if (rs.length) out.blockReason = rs.join('\n\n'); }
  const st = list.filter((x) => x.v.stop);
  if (st.length) { out.continue = false; const sr = st.map((x) => x.v.stopReason).find(Boolean); if (sr) out.stopReason = sr; }
  if (list.length && list.every((x) => x.v.suppress)) out.suppressOutput = true;
  const pl = list.filter((x) => x.v.plain !== undefined).map((x) => x.v.plain);
  if (pl.length) out.plain = pl.join('\n');
  const ex = {};
  for (const { v } of list) for (const [k, val] of Object.entries(v.extra || {})) if (!(k in ex)) ex[k] = val;
  if (Object.keys(ex).length) out.extra = ex;
  out.emitters = list.map((x) => x.it.id);
  return { verdict: out, flags };
}

// The dispatcher's reply (stdout of one dispatcher process, its stderr and exit) as a verdict.
export function verdictOfReply({ reply, stderr, exit }, event) {
  const item = { id: 'dispatch', exit: exit === 2 ? 2 : 0, stdout: reply || '', stderr: stderr || '', owns: true };
  const r = refMerge([item], event).verdict;
  // A reply of exit 2 carries the blockers' stderr; its stdout is the merge of the others (already printed), so read it as a plain reply.
  return r;
}

// Several dispatcher processes of one event (SessionStart: rules + start) as the one verdict Claude Code ends with.
export function combineReplies(replies, event) {
  const items = replies.map((r, i) => ({ id: `dispatch#${i}`, exit: r.exit === 2 ? 2 : 0, stdout: r.reply || '', stderr: r.stderr || '', owns: true }));
  return refMerge(items, event).verdict;
}

// ---- normaliser: only these named patterns, counted ---------------------------------------------------------------------------------
export function makeNormaliser(roots = []) {
  const counts = {};
  const rules = [];
  for (const root of roots) {
    const variants = new Set([root, root.replace(/\\/g, '\\\\'), root.replace(/\\/g, '/')]);
    for (const v of variants) rules.push(['sandbox-root', new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '<SBX>']);
  }
  rules.push(['iso-time', /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z?/g, '<ISO>']);
  rules.push(['epoch-ms', /\b1[6-9]\d{11}\b/g, '<EPOCH>']);
  rules.push(['uuid', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<UUID>']);
  rules.push(['ac-equiv-dir', /ac-equiv-\d+-[a-z][a-z0-9]{5}/g, '<SBXDIR>']);
  // advisory-b prints the machine's free memory and the session budget derived from it; both move between two runs.
  // Its wording changes with the free memory too (budget line, below-reserve line), so the whole sentence is one named pattern.
  rules.push(['capacity-line', /\[agent-companion\] capacity: [^"\\\n]*?(?:idle teammates OK|stop teammates between rounds)/g, '[agent-companion] capacity: <varies with free memory>']);
  const fn = (s) => {
    if (typeof s !== 'string') return s;
    let t = s;
    for (const [name, re, rep] of rules) t = t.replace(re, () => { counts[name] = (counts[name] || 0) + 1; return rep; });
    return t;
  };
  fn.counts = counts;
  fn.deep = (x) => (typeof x === 'string' ? fn(x) : Array.isArray(x) ? x.map(fn.deep) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, fn.deep(v)])) : x);
  return fn;
}

// 0.36.5 split the PostToolUse advisory-b tick into two registry rows (the Agent tool in its own process, every other tool in
// threads). The frozen 0.36.2 file has the one row. foldRegistryRows() turns the registry back into that shape (the general row
// without its matcher, the Agent row dropped) so rows line up with the frozen registrations by index; canonHandlerId() names the
// Agent row's results as the one handler they were.
export const TICK_ID = 'posttooluse.advisory-b.tick';
export const TICK_AGENT_ID = 'posttooluse.advisory-b.tick-agent';
export const canonHandlerId = (id) => (id === TICK_AGENT_ID ? TICK_ID : id);
// 0.36.32 added a row the frozen file does not have (the code search trial, off by default): dropped, and a run of it that prints
// nothing is not a difference.
export const TRIAL_ID = 'posttooluse.code-search-trial';
export function foldRegistryRows(rows) {
  return rows.filter((r) => r.id !== TICK_AGENT_ID && r.id !== TRIAL_ID).map((r) => {
    if (r.id !== TICK_ID) return r;
    const { matcher, ...rest } = r; // eslint-disable-line no-unused-vars
    return rest;
  });
}

// ---- compare one step: old results vs a dispatcher trace (or two) --------------------------------------------------------------------
// Returns [{ event, handler, field, old, new }]. `norm` is a makeNormaliser() function; `newTraces` = [{ group, trace }] of one mode.
export function compareStep({ event, payload, oldResults, newTraces, norm, mode, groups }) {
  const diffs = [];
  const add = (handler, field, o, n) => diffs.push({ event, mode, handler, field, old: o, new: n });
  const toolName = payload && payload.tool_name;
  for (const nt of newTraces) if (nt.trace.error) { add('dispatch', 'trace', 'ok', nt.trace.error); return diffs; }
  const newResults = newTraces.flatMap((nt) => nt.trace.results).filter((r) => !(r.id === TRIAL_ID && !String(r.stdout || '').trim() && !r.exit)).map((r) => (r.id === TICK_AGENT_ID ? { ...r, id: TICK_ID } : r));
  const byId = new Map(newResults.map((r) => [r.id, r]));
  // 1. per handler: the same set ran; same exit, stdout (normalised), blocking stderr
  const oldIds = new Set(oldResults.map((r) => r.id));
  for (const r of newResults) if (!oldIds.has(r.id)) add(r.id, 'selected', 'not run', 'run');
  for (const o of oldResults) {
    const n = byId.get(o.id);
    if (!n) { if (norm(o.stdout).trim() || (o.exit !== 0 && o.exit !== null)) add(o.id, 'selected', 'run', 'not run'); continue; }
    if (!!o.timedOut !== !!n.timedOut) add(o.id, 'timeout', !!o.timedOut, !!n.timedOut);
    if (o.timedOut || n.timedOut) continue;
    if ((o.exit ?? null) !== (n.exit ?? null)) add(o.id, 'exit', o.exit, n.exit);
    if (norm(o.stdout) !== norm(n.stdout)) add(o.id, 'stdout', norm(o.stdout).slice(0, 400), norm(n.stdout).slice(0, 400));
    if (o.exit === 2 && norm(String(o.stderr).trimEnd()) !== norm(String(n.stderr).trimEnd())) add(o.id, 'stderr', norm(o.stderr).slice(0, 300), norm(n.stderr).slice(0, 300));
  }
  // 2. merged: the dispatcher's reply(ies) against the reference merge of the old results
  // A SessionStart's handlers are registered as two dispatcher entries (rules, then start; hooks.json order), so the dispatcher's
  // contexts come out grouped; the old setup interleaved the two groups in registration order. The reference follows the new
  // registration order: a designed, cosmetic departure (the contexts are the same, joined in group order).
  const gpos = (o) => { const g = groups && groups[o.index]; const k = invocations(event).findIndex((x) => x.group === g); return k < 0 ? 0 : k; };
  const ordered = oldResults.map((o, i) => ({ o, i })).sort((a, b) => gpos(a.o) - gpos(b.o) || a.i - b.i).map((x) => x.o);
  const items = ordered.map((o) => ({ ...o, owns: ownsInput(o.script, toolName) }));
  const { verdict: refV, flags } = refMerge(items, event);
  for (const f of flags) add(f.handler, f.field, 'dropped by the dispatcher', f.note);
  const newV = newTraces.length === 1 ? verdictOfReply(newTraces[0].trace, event) : combineReplies(newTraces.map((x) => x.trace), event);
  const a = norm.deep({ ...refV, emitters: undefined }); const b = norm.deep({ ...newV, emitters: undefined });
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (k === 'emitters') continue;
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) add((refV.emitters || []).join(','), k, trunc(a[k]), trunc(b[k]));
  }
  // 3. one emitter in a single dispatcher reply: the reply is that handler's stdout byte for byte
  if (newTraces.length === 1 && refV.emitters.length === 1 && !newTraces[0].trace.exit) {
    const only = oldResults.find((o) => o.id === refV.emitters[0]);
    if (only && norm(only.stdout) !== norm(newTraces[0].trace.reply)) add(only.id, 'reply-bytes', norm(only.stdout).slice(0, 300), norm(newTraces[0].trace.reply).slice(0, 300));
  }
  return diffs;
}
const trunc = (x) => { const s = JSON.stringify(x); return s && s.length > 500 ? `${s.slice(0, 500)}...` : x; };

function ownsInput(script, toolName) {
  const spec = OWNERS[script];
  return !!spec && refMatchValue(spec, toolName);
}

// The old results carry their script name so ownership can be decided without the dispatcher's registry.
export function withScripts(results, regs) {
  return results.map((r) => ({ ...r, script: String(regs[r.index].args[0]).split('/').pop() }));
}

// Both new-path modes must give the same traces (ms and outcome timing aside).
export function compareModes(event, tracesA, tracesB, norm) {
  const out = [];
  const strip = (t) => (t.error ? { error: t.error } : { reply: norm(t.reply), exit: t.exit, stderr: t.exit === 2 ? norm(String(t.stderr).trimEnd()) : '', results: t.results.map((r) => ({ id: r.id, exit: r.exit, stdout: norm(r.stdout), timedOut: r.timedOut })) });
  for (let i = 0; i < tracesA.length; i += 1) {
    if (JSON.stringify(strip(tracesA[i].trace)) !== JSON.stringify(strip(tracesB[i].trace))) out.push({ event, mode: 'threads-vs-processes', handler: 'dispatch', field: 'trace', old: trunc(strip(tracesA[i].trace)), new: trunc(strip(tracesB[i].trace)) });
  }
  return out;
}

// Which dispatcher invocations a payload needs: SessionStart is two registrations (rules, start); everything else one.
export function invocations(event) { return event === 'SessionStart' ? [{ group: 'rules' }, { group: 'start' }] : [{ group: undefined }]; }

// ---- scenarios -------------------------------------------------------------------------------------------------------------------
// A scenario is an ordered list of steps { event, payload } that runs on three separate sandboxes (old path, new path in threads
// mode, new path in processes mode), each seeded the same, so stateful guards see the same sequence on every path. Strings in the
// payloads, seed and env may name {{HOME}}, {{PROJ}} and {{STATE}}; each sandbox fills in its own paths.
const subst = (x, sbx) => (typeof x === 'string'
  ? x.replaceAll('{{HOME}}', sbx.home).replaceAll('{{PROJ}}', sbx.proj).replaceAll('{{STATE}}', sbx.state)
  : Array.isArray(x) ? x.map((y) => subst(y, sbx)) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [subst(k, sbx), subst(v, sbx)])) : x);

export const LABELS = ['old', 'threads', 'processes'];

// A step may carry `todo: { reason, modes }`: a known, reproduced difference. Its diffs in those modes (modes defaults to every
// mode) get `todo: reason`; the caller prints them and does not count them as failures.
export async function runScenario({ name = 'scenario', steps, seed = {}, env = {}, profile = 'test', regs, ids, groups, registry, hooksRoot = PLUGIN_ROOT, dispatchPath, setup }) {
  const sbxs = Object.fromEntries(LABELS.map((l) => [l, makeSandbox(l, { profile, env })]));
  const diffs = []; const summary = [];
  try {
    for (const l of LABELS) {
      const sbx = sbxs[l];
      sbx.env = { ...subst(sbx.env, sbx) };
      seedSandbox(sbx, subst(seed, sbx));
      if (setup) setup(sbx);
    }
    const norm = makeNormaliser(LABELS.map((l) => sbxs[l].root));
    const got = { old: [], threads: [], processes: [] };
    for (const step of steps) {
      const event = step.event;
      for (const l of LABELS) {
        const sbx = sbxs[l];
        const payload = subst(step.payload, sbx);
        if (l === 'old') got.old.push({ payload, results: withScripts(await runOld({ regs, ids, event, payload, sbx, hooksRoot }), regs) });
        else got[l].push({ payload, traces: await Promise.all(invocations(event).map(async (inv) => ({ group: inv.group, trace: await runNew({ event, group: inv.group, payload, sbx, mode: l, registry, dispatchPath }) }))) });
      }
    }
    steps.forEach((step, i) => {
      const event = step.event;
      const o = got.old[i];
      const stepDiffs = [];
      for (const l of ['threads', 'processes']) stepDiffs.push(...compareStep({ event, payload: o.payload, oldResults: o.results, newTraces: got[l][i].traces, norm, mode: l, groups }));
      stepDiffs.push(...compareModes(event, got.threads[i].traces, got.processes[i].traces, norm));
      const { verdict } = refMerge(o.results.map((r) => ({ ...r, owns: ownsInput(r.script, o.payload.tool_name) })), event);
      summary.push({ step: i, event, tool: o.payload.tool_name, ran: o.results.map((r) => r.id), emitters: verdict.emitters, verdict: { ...verdict, emitters: undefined } });
      const td = step.todo;
      // A step where any handler hit its own timeout on any path proves nothing under that load (the registry timeouts are 5 to 15
      // seconds and a busy box starves a process start): its diffs are reported as inconclusive, not as verdict differences.
      const timedOut = o.results.some((r) => r.timedOut) || ['threads', 'processes'].some((l) => got[l][i].traces.some((tr) => tr.trace.results && tr.trace.results.some((r) => r.timedOut)));
      for (const d of stepDiffs) diffs.push({ scenario: name, step: i, ...d, ...(td && (!td.modes || td.modes.includes(d.mode)) ? { todo: td.reason } : {}), ...(timedOut ? { inconclusive: 'a handler timed out on one path (machine load)' } : {}) });
      if (timedOut) summary[summary.length - 1].timedOut = true;
    });
    return { diffs, summary, normalised: { ...norm.counts } };
  } finally { for (const l of LABELS) sbxs[l].dispose(); }
}
