#!/usr/bin/env node
// Manual tool, not part of the test suite (it reads private session transcripts): rebuild real PreToolUse and PostToolUse hook
// payloads from local transcripts and run each one through the OLD path (every matching 0.36.2 registration as its own process)
// and the NEW path (hooks/dispatch.mjs --trace, threads and processes mode), then report any verdict difference.
// The comparison engine is scripts/lib/dispatch-equivalence.mjs (shared with tests/dispatch-equivalence.test.mjs).
//
//   node scripts/dispatch-replay.mjs [--count 50] [--since <ISO>] [--seed <text>] [--mode threads|processes|both]
//                                    [--profile test|default] [--projects-dir <dir>] [--out <file>]
// --profile test (default) = the option set the hook tests run under (holdout off, so both paths are deterministic); default = shipped options.
//
// Payload source: transcripts under ~/.claude/projects. A tool_use block gives tool_name, tool_input and tool_use_id; the file's
// lines give session_id and cwd, the file path gives transcript_path, and a subagent file gives agent_id; the matching
// tool_result gives tool_response (PostToolUse; a failed call gets a PreToolUse only, as Claude Code fires PostToolUseFailure).
// Selection: stratified by tool_name (the tools that carry guards first), seeded, so the same --seed gives the same sample.
// Safety: every handler runs in a sandboxed HOME and state dir; the payload's cwd is replaced by the sandbox project dir so no
// handler writes into a real working tree. transcript_path stays real and is only read. Payloads are processed one at a time.
// Nothing from a transcript is written to disk except by --out (give it a path outside the repo). Exit: 0 no differences,
// 1 differences, 2 error.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readLines as readFileLines } from './lib/read-lines.mjs';
import { flattenRegistrations, foldRegistryRows, REMOVED_SCRIPTS, runScenario, PLUGIN_ROOT } from './lib/dispatch-equivalence.mjs';

export const PRIORITY_TOOLS = ['Agent', 'Bash', 'PowerShell', 'Read', 'Write', 'Edit', 'SendMessage'];
const MAX_CALL_BYTES = 200 * 1024;
const MAX_FILES = 300;

// ---- seeded randomness -----------------------------------------------------------------------------------------------------------
export function makeRng(seed) {
  let h = 1779033703 ^ String(seed).length;
  for (const c of String(seed)) { h = Math.imul(h ^ c.charCodeAt(0), 3432918353); h = (h << 13) | (h >>> 19); }
  let a = h >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function shuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i -= 1) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// ---- extraction ------------------------------------------------------------------------------------------------------------------
// Parse transcript text (JSONL) into calls: [{ tool_name, tool_input, tool_use_id, session_id, cwd, agent_id?, ts, result? }].
// `result` = { response, isError } when the matching tool_result is in the file. Pure: no I/O.
export function extractCalls(lines, { agentId } = {}) {
  const uses = new Map(); const results = new Map();
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const content = o.message && o.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (o.type === 'assistant' && b.type === 'tool_use' && b.id && b.name) {
        uses.set(b.id, { tool_name: b.name, tool_input: b.input ?? {}, tool_use_id: b.id, session_id: o.sessionId, cwd: o.cwd, ts: o.timestamp, agent_id: o.agentId || agentId });
      } else if (o.type === 'user' && b.type === 'tool_result' && b.tool_use_id) {
        results.set(b.tool_use_id, { response: o.toolUseResult !== undefined ? o.toolUseResult : b.content, isError: !!b.is_error });
      }
    }
  }
  return [...uses.values()].map((u) => ({ ...u, result: results.get(u.tool_use_id) }));
}

// The hook payloads of one call: PreToolUse always, PostToolUse when the call succeeded and its result is known.
export function buildPayloads(call, transcriptPath) {
  const base = { session_id: call.session_id, transcript_path: transcriptPath, cwd: call.cwd, ...(call.agent_id ? { agent_id: call.agent_id } : {}) };
  const out = [{ event: 'PreToolUse', payload: { ...base, hook_event_name: 'PreToolUse', tool_name: call.tool_name, tool_input: call.tool_input, tool_use_id: call.tool_use_id } }];
  if (call.result && !call.result.isError) out.push({ event: 'PostToolUse', payload: { ...base, hook_event_name: 'PostToolUse', tool_name: call.tool_name, tool_input: call.tool_input, tool_response: call.result.response, tool_use_id: call.tool_use_id } });
  return out;
}

// Subagent transcripts live in <session>/subagents/agent-<id>.jsonl.
export function subagentIdOf(file) {
  const p = file.replaceAll('\\', '/');
  const m = /\/subagents\/agent-([^/]+)\.jsonl$/.exec(p);
  return m ? m[1] : undefined;
}

// The lines of one transcript, whatever its size (0.36.21: no size limit; lib/read-lines.mjs cuts the bytes at newlines). A file that cannot be read throws.
const readLines = (file) => readFileLines(file);

export function listTranscripts(projectsDir, sinceMs) {
  const files = [];
  const walk = (dir, depth) => {
    let ents; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(dir, e.name);
      if (e.isDirectory() && depth < 4) { if (e.name !== 'tool-results') walk(p, depth + 1); } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try { const st = statSync(p); if (st.size > 0 && (!sinceMs || st.mtimeMs >= sinceMs)) files.push(p); } catch { /* gone */ }
      }
    }
  };
  walk(projectsDir, 0);
  return files.sort();
}

// Stratified, seeded sample of calls: per-tool reservoirs while scanning files in seeded order, then round-robin across tools
// (priority tools first) so rare guarded tools are in. Returns [{ call, file }].
// `stats` (optional) gets `unreadable`: the number of files that could not be read.
export async function sampleCalls({ files, count, seed, sinceMs, readFile = readLines, stats = null }) {
  const rng = makeRng(seed);
  const order = shuffle(files, rng);
  const cap = Math.max(count, 8);
  const pools = new Map(); const seen = new Map();
  let scanned = 0;
  for (const file of order) {
    if (scanned >= MAX_FILES) break;
    scanned += 1;
    let calls;
    try { calls = extractCalls(await readFile(file), { agentId: subagentIdOf(file) }); } catch { if (stats) stats.unreadable = (stats.unreadable || 0) + 1; continue; }
    for (const c of calls) {
      if (!c.session_id || !c.cwd) continue;
      if (sinceMs && c.ts && Date.parse(c.ts) < sinceMs) continue;
      if (JSON.stringify([c.tool_input, c.result && c.result.response]).length > MAX_CALL_BYTES) continue;
      const n = (seen.get(c.tool_name) || 0) + 1; seen.set(c.tool_name, n);
      const pool = pools.get(c.tool_name) || []; pools.set(c.tool_name, pool);
      if (pool.length < cap) pool.push({ call: c, file });
      else { const j = Math.floor(rng() * n); if (j < cap) pool[j] = { call: c, file }; }
    }
    if (scanned >= 30 && PRIORITY_TOOLS.every((t) => (pools.get(t) || []).length >= cap)) break;
  }
  const names = [...pools.keys()].sort();
  const tools = [...PRIORITY_TOOLS.filter((t) => pools.has(t)), ...shuffle(names.filter((t) => !PRIORITY_TOOLS.includes(t)), rng)];
  const lists = new Map(tools.map((t) => [t, shuffle(pools.get(t), rng)]));
  const picked = [];
  while (picked.length < count && [...lists.values()].some((l) => l.length)) {
    for (const t of tools) { const l = lists.get(t); if (l.length && picked.length < count) picked.push(l.shift()); }
  }
  return picked;
}

// ---- run -------------------------------------------------------------------------------------------------------------------------
const MODE_KEEP = { threads: ['threads'], processes: ['processes'], both: ['threads', 'processes', 'threads-vs-processes'] };
const clip = (v, n = 200) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s && s.length > n ? `${s.slice(0, n)}...` : s; };

export function parseArgs(argv) {
  const o = { count: 50, mode: 'both', profile: 'test', seed: 'replay', since: undefined, out: undefined, projectsDir: join(homedir(), '.claude', 'projects') };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]; const v = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); i += 1; return argv[i]; };
    if (a === '--count') o.count = Number(v());
    else if (a === '--since') o.since = v();
    else if (a === '--seed') o.seed = v();
    else if (a === '--profile') o.profile = v();
    else if (a === '--mode') o.mode = v();
    else if (a === '--out') o.out = resolve(v());
    else if (a === '--projects-dir') o.projectsDir = resolve(v());
    else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isInteger(o.count) || o.count < 1) throw new Error('--count must be a positive integer');
  if (o.profile !== 'test' && o.profile !== 'default') throw new Error('--profile must be test or default');
  if (!MODE_KEEP[o.mode]) throw new Error('--mode must be threads, processes or both');
  if (o.since !== undefined && Number.isNaN(Date.parse(o.since))) throw new Error('--since must be an ISO date');
  return o;
}

export async function main(argv) {
  const o = parseArgs(argv);
  const sinceMs = o.since ? Date.parse(o.since) : 0;
  const files = listTranscripts(o.projectsDir, sinceMs);
  if (!files.length) throw new Error('no transcripts found');
  const stats = { unreadable: 0 };
  const sample = await sampleCalls({ files, count: o.count, seed: o.seed, sinceMs, stats });
  if (stats.unreadable) console.log(`${stats.unreadable} transcript file${stats.unreadable === 1 ? '' : 's'} could not be read and ${stats.unreadable === 1 ? 'was' : 'were'} left out of the sample`);
  if (!sample.length) throw new Error('no tool calls found');

  const tests = join(PLUGIN_ROOT, 'tests');
  const regs = flattenRegistrations(JSON.parse(readFileSync(join(tests, 'fixtures', 'hooks-0.36.2.json'), 'utf8')), { skipScripts: REMOVED_SCRIPTS });
  const rows = foldRegistryRows(JSON.parse(readFileSync(join(PLUGIN_ROOT, 'hooks', 'handlers.json'), 'utf8')));
  const ids = rows.map((r) => r.id); const groups = rows.map((r) => r.group);
  const keep = new Set(MODE_KEEP[o.mode]);

  const counts = { calls: sample.length, tools: {}, events: { PreToolUse: 0, PostToolUse: 0 }, modes: {} };
  const diffs = []; const inconclusive = []; let failedRuns = 0;
  for (const { call, file } of sample) {
    counts.tools[call.tool_name] = (counts.tools[call.tool_name] || 0) + 1;
    // cwd is the sandbox project dir (never a real working tree); {{PROJ}} is filled in by the engine per sandbox
    const steps = buildPayloads(call, file).map((s) => ({ ...s, payload: { ...s.payload, cwd: '{{PROJ}}' } }));
    for (const s of steps) counts.events[s.event] += 1;
    let r;
    try { r = await runScenario({ name: `${call.tool_name}`, steps, regs, ids, groups, profile: o.profile }); } catch (e) { failedRuns += 1; diffs.push({ event: steps[0].event, mode: 'engine', handler: 'replay', field: 'error', old: 'ok', new: clip(String(e && e.message || e)) }); continue; }
    for (const d of r.diffs) {
      if (!keep.has(d.mode)) continue;
      (d.inconclusive ? inconclusive : diffs).push({ event: d.event, mode: d.mode, handler: d.handler, field: d.field, old: clip(d.old), new: clip(d.new), tool: call.tool_name });
    }
  }
  for (const d of diffs) counts.modes[d.mode] = (counts.modes[d.mode] || 0) + 1;
  const modeRuns = o.mode === 'both' ? ['threads', 'processes'] : [o.mode];

  console.log(`dispatch-replay: ${counts.calls} calls, ${counts.events.PreToolUse} PreToolUse + ${counts.events.PostToolUse} PostToolUse payloads, modes: ${modeRuns.join(' + ')}`);
  console.log(`tools: ${Object.entries(counts.tools).sort().map(([k, v]) => `${k}=${v}`).join(' ')}`);
  for (const m of modeRuns) for (const ev of ['PreToolUse', 'PostToolUse']) console.log(`  ${ev} [${m}]: ${counts.events[ev]} payloads, ${diffs.filter((d) => d.event === ev && (d.mode === m)).length} differences`);
  if (o.mode === 'both') console.log(`  threads-vs-processes: ${diffs.filter((d) => d.mode === 'threads-vs-processes').length} differences`);
  console.log(`differences: ${diffs.length}${inconclusive.length ? `; inconclusive (a handler timed out under load, not counted): ${inconclusive.length}` : ''}${failedRuns ? `; engine errors: ${failedRuns}` : ''}`);
  for (const d of diffs) console.log(`- ${d.event} [${d.mode}] handler=${d.handler} field=${d.field}\n    old: ${d.old}\n    new: ${d.new}`);
  if (o.out) writeFileSync(o.out, JSON.stringify({ args: { ...o, projectsDir: undefined }, counts, differences: diffs, inconclusive }, null, 2));
  return diffs.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(`dispatch-replay: ${e && e.message || e}`); process.exitCode = 2; });
}
