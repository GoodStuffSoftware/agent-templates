// Shared plumbing and the built-in commands for scripts/knowledge.mjs.
//
// Commands are entries of a table, never a switch. The eight built-ins (list, show, test, match, upsert, supersede,
// retire, restore) are in BUILTIN_COMMANDS below. A later leg adds a command by adding ONE file scripts/lib/knowledge-cmds/<name>.mjs
// that exports `command` (same shape); loadCommands() picks it up, so nobody edits this file to add one.
//   command = { name, summary, usage, booleans?: [flag names that take no value], run({args, flags, json, out, err}) -> exit code }

import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openKnowledge, matchKnowledge, renderInjection, denyText } from '../../hooks/lib/knowledge-match.mjs';
import {
  loadKnowledge, editKnowledge, upsertInto, supersedeIn, retireIn, restoreIn, similarity, sharesFamily, limitedFields, CHANNELS, LIVE_STATUSES, OVERLAP_THRESHOLD,
} from '../../hooks/lib/knowledge-store.mjs';
import { memoryRoot, loadOrBuildIndex, search, breadcrumb, displayText } from '../../hooks/lib/memory-index.mjs';
import { dataDir } from '../../hooks/lib/context.mjs';
import { appendLessons } from '../../hooks/lib/knowledge-lesson-log.mjs';

export const COMMAND_DIR = join(dirname(fileURLToPath(import.meta.url)), 'knowledge-cmds');

// argv (after the command word) -> { args: positionals, flags: {name: string|true} }. `--k v` and `--k=v` both work;
// names in `booleans` (plus `json`) take no value. A word starting with `--` is never taken as a flag's value.
export function parseArgs(argv, booleans = []) {
  const bools = new Set([...booleans, 'json']);
  const args = []; const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i]);
    if (a === '--') { args.push(...argv.slice(i + 1).map(String)); break; }
    if (!a.startsWith('--') || a.length === 2) { args.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const name = a.slice(2);
    if (bools.has(name) || i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) flags[name] = true;
    else { flags[name] = String(argv[i + 1]); i += 1; }
  }
  return { args, flags };
}

export function parseJsonFlag(value, label) {
  if (value === undefined) return undefined;
  if (value === true) throw new Error(`${label} needs a JSON value`);
  try { return JSON.parse(value); } catch (e) { throw new Error(`${label} is not valid JSON: ${e.message}`); }
}

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' '); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
export const triggerSummary = (rec) => {
  const ts = Array.isArray(rec.triggers) ? rec.triggers : [];
  if (!ts.length) return 'recall';
  return ts.map((t) => (t.on === 'before-tool' || t.on === 'after-tool' ? `${t.on}:${t.tool}` : t.on === 'prompt' || t.on === 'spawn' ? `${t.on}${t.match ? `:${t.match}` : ''}` : t.on)).join(', ');
};
export const scopeSummary = (rec) => {
  const sc = rec.scope || { level: 'global' };
  return [sc.level, sc.projects ? `projects=${sc.projects.join(',')}` : '', sc.roles ? `roles=${sc.roles.join(',')}` : ''].filter(Boolean).join(' ');
};
// One line per record for list/match output.
export function fmtRecord(rec, width = 90) {
  return `${rec.id}  [${rec.status || 'active'}/${rec.enforce || 'inform'}]  ${scopeSummary(rec)}  <${triggerSummary(rec)}>  ${clip(rec.text, width)}${limitedFields(rec).length ? '  [time-limited]' : ''}`;
}
const str = (v) => (typeof v === 'string' ? v : undefined);

// ---- built-in commands ------------------------------------------------------------------

const MAX_CHARS = { 'before-tool': 1500, 'after-tool': 1500, 'session-start': 800 };

const list = {
  name: 'list', summary: 'records (live ones by default)', usage: 'list [--scope global|project|role] [--status <s>|all] [--json]', booleans: [],
  run({ flags, json, out }) {
    const kn = loadKnowledge();
    const want = str(flags.status);
    let recs = kn.records.filter((r) => (want === 'all' ? true : want ? r.status === want : LIVE_STATUSES.includes(r.status)));
    if (str(flags.scope)) recs = recs.filter((r) => r.scope?.level === flags.scope);
    if (json) { out(JSON.stringify({ path: kn.path, records: recs, dropped: kn.dropped }, null, 2)); return 0; }
    for (const r of recs) out(fmtRecord(r));
    for (const d of kn.dropped) if (d.configuredOn) out(`${d.id}  off (invalid: ${d.errors.join('; ')})`);
    out(`${recs.length} record${recs.length === 1 ? '' : 's'}${kn.dropped.length ? `, ${kn.dropped.length} invalid and ignored (${kn.dropped.map((d) => d.id).join(', ')})` : ''}`);
    return 0;
  },
};

const show = {
  name: 'show', summary: 'one record in full', usage: 'show <id> [--json]', booleans: [],
  run({ args, json, out, err }) {
    if (!args[0]) { err('show needs a record id'); return 1; }
    const kn = loadKnowledge();
    const rec = kn.records.find((r) => r.id === args[0]);
    const bad = !rec && kn.dropped.find((d) => d.id === args[0]);
    if (bad) {
      if (json) { out(JSON.stringify({ id: bad.id, off: true, invalid: bad.errors }, null, 2)); return 0; }
      out(`${bad.id}  off (invalid: ${bad.errors.join('; ')})`);
      return 0;
    }
    if (!rec) { err(`no record "${args[0]}"`); return 1; }
    if (json) { out(JSON.stringify(rec, null, 2)); return 0; }
    out(`${rec.id}  [${rec.status}/${rec.enforce}]  ${rec.kind}${rec.builtin ? '  (built-in)' : ''}`);
    out(`scope:    ${scopeSummary(rec)}`);
    out(`triggers: ${triggerSummary(rec)}`);
    out(`text:     ${rec.text}`);
    for (const k of ['unless', 'repeat', 'deny_first', 'gate', 'legacy', 'activeFrom', 'supersedes', 'superseded_by', 'valid_from', 'valid_to']) if (rec[k] !== undefined) out(`${`${k}:`.padEnd(10)}${typeof rec[k] === 'string' ? rec[k] : JSON.stringify(rec[k])}`);
    if (rec.source) out(`source:   ${JSON.stringify(rec.source)}`);
    const lim = limitedFields(rec);
    if (lim.length) out(`time-limited: ${lim.join(', ')} (on; slow on adversarial input, so each match is capped and a timeout counts as no match)`);
    return 0;
  },
};

const testCmd = {
  name: 'test', summary: 'which records fire for a prompt or a tool call, and the exact text injected or denied',
  usage: 'test "<text>" | --tool <name> [--args <json>] [--channel <c>] [--result <text>] [--role r] [--project p] [--cwd c] [--subagent] [--session id] [--now iso] [--json]',
  booleans: ['subagent'],
  async run({ args, flags, json, out, err }) {
    const tool = str(flags.tool) || '';
    const channel = str(flags.channel) || (tool ? 'before-tool' : 'prompt');
    if (!CHANNELS.includes(channel)) { err(`--channel must be one of ${CHANNELS.join(', ')}`); return 1; }
    const toolArgs = parseJsonFlag(flags.args, '--args');
    const text = args.join(' ');
    if (!text && !tool && !['session-start', 'event-turn', 'frustration'].includes(channel)) { err('test needs "<text>" or --tool <name>'); return 1; }
    const event = {
      channel, text, tool, args: toolArgs === undefined ? {} : toolArgs, result: str(flags.result) || '',
      isSubagent: flags.subagent === true || !!str(flags.role), role: str(flags.role), project: str(flags.project), cwd: str(flags.cwd), sessionId: str(flags.session),
    };
    const kn = await openKnowledge();
    const { fires, shadow } = matchKnowledge(event, kn, { now: str(flags.now) });
    const denies = fires.filter((f) => f.deny);
    const denyFirst = fires.filter((f) => f.denyFirst);
    const cap = MAX_CHARS[channel] || 1500;
    const inj = renderInjection(fires.filter((f) => !f.deny && !f.denyFirst), { maxChars: cap });
    const result = {
      channel, tool: tool || null,
      fires: fires.map((f) => ({ id: f.id, enforce: f.enforce, deny: f.deny, denyFirst: f.denyFirst, chars: f.chars })),
      shadow: shadow.map((f) => f.id),
      deny: denies.length ? denyText(denies) : denyFirst.length ? denyText(denyFirst, { retry: true }) : null,
      inject: inj.text || null, dropped: inj.dropped,
    };
    if (json) { out(JSON.stringify(result, null, 2)); return 0; }
    if (!fires.length && !shadow.length) { out(`nothing fires on ${channel}${tool ? ` ${tool}` : ''}`); return 0; }
    for (const f of fires) out(`FIRES  ${f.id}  [${f.enforce}${f.deny ? ', deny' : ''}${f.denyFirst ? ', deny-first' : ''}${limitedFields(f.record).length ? ', time-limited' : ''}]  ${f.chars} chars`);
    for (const f of shadow) out(`SHADOW ${f.id}  [${f.enforce}]  (logged only, never delivered)`);
    if (result.deny) out(`--- deny reason ---\n${result.deny}`);
    if (result.inject) out(`--- injected text ---\n${result.inject}`);
    if (inj.dropped.length) out(`(left out for the ${cap}-char cap: ${inj.dropped.join(', ')})`);
    return 0;
  },
};

// Ranked existing records and memory files for a candidate text (BM25 from memory-index, a same-family boost, an overlap flag).
const match = {
  name: 'match', summary: 'ranked existing records and memory files for a text (BM25), same-trigger-family boost',
  usage: 'match "<text>" [--tool <name>] [--channel <c>] [--limit n] [--no-memory] [--json]', booleans: ['no-memory'],
  run({ args, flags, json, out, err }) {
    const query = args.join(' ').trim();
    if (!query) { err('match needs "<text>"'); return 1; }
    const limit = Math.max(1, Number(flags.limit) || 10);
    const recs = loadKnowledge().records;
    const chunks = recs.map((r) => ({ project: '', text: `${r.id.replace(/-/g, ' ')} ${r.text}`, rec: r }));
    const probe = str(flags.tool) || str(flags.channel) ? { triggers: [{ on: str(flags.channel) || 'before-tool', tool: str(flags.tool) || '' }] } : null;
    const hits = search(chunks, query, { limit: chunks.length }).map((h) => {
      const boost = probe && sharesFamily(h.chunk.rec, probe);
      return { kind: 'record', id: h.chunk.rec.id, status: h.chunk.rec.status, score: h.score * (boost ? 1.5 : 1), boost: !!boost, overlap: similarity(query, h.chunk.rec.text) >= OVERLAP_THRESHOLD, text: h.chunk.rec.text };
    });
    if (flags['no-memory'] !== true) {
      try {
        const { index } = loadOrBuildIndex({ root: memoryRoot(), dataDirPath: dataDir(), rebuildIfStale: false });
        for (const h of search(index.chunks || [], query, { limit })) hits.push({ kind: 'memory', file: h.chunk.file, heading: breadcrumb(h.chunk), score: h.score, text: clip(displayText(h.chunk), 160) });
      } catch { /* no memory index: records only */ }
    }
    hits.sort((a, b) => b.score - a.score);
    const top = hits.slice(0, limit);
    if (json) { out(JSON.stringify({ query, hits: top }, null, 2)); return 0; }
    if (!top.length) { out(`no matches for "${query}"`); return 0; }
    for (const h of top) {
      out(h.kind === 'record'
        ? `${h.score.toFixed(3).padStart(7)}  record  ${h.id} [${h.status}]${h.boost ? ' +family' : ''}${h.overlap ? ' OVERLAP' : ''}  ${clip(h.text, 100)}`
        : `${h.score.toFixed(3).padStart(7)}  memory  ${h.file} · ${h.heading}  ${h.text}`);
    }
    return 0;
  },
};

const upsert = {
  name: 'upsert', summary: 'add, update or supersede a record (never leaves two live copies)',
  usage: 'upsert --text <t> [--id i] [--kind k] [--scope <json>] [--triggers <json>] [--enforce e] [--unless re] [--repeat once|every] [--deny-first] [--gate g] [--source <json>] [--status s] [--examples <json>] [--mode auto|add|update|supersede]',
  booleans: ['deny-first'],
  run({ flags, out, err }) {
    const incoming = { text: str(flags.text) };
    for (const k of ['id', 'kind', 'enforce', 'unless', 'repeat', 'gate', 'status', 'legacy', 'activeFrom']) if (str(flags[k]) !== undefined) incoming[k] = flags[k];
    for (const [k, f] of [['scope', 'scope'], ['triggers', 'triggers'], ['source', 'source'], ['examples', 'examples'], ['after', 'after']]) {
      const v = parseJsonFlag(flags[f], `--${f}`);
      if (v !== undefined) incoming[k] = v;
    }
    if (flags['deny-first'] === true) incoming.deny_first = true;
    if (incoming.source?.by === 'agent') { // an agent's report is a lesson, never a record: it goes to the lesson log and knowledge.json is not touched
      const src = incoming.source;
      appendLessons([{ at: new Date().toISOString(), session: String(src.session ?? ''), agent_id: String(src.agent_id ?? ''), agent_type: String(src.agent_type ?? ''), ...(src.role ? { role: String(src.role) } : {}), project: String(src.project ?? ''), text: incoming.text }]);
      out('logged as a lesson (knowledge-lessons.jsonl); knowledge.json is unchanged. Only the operator turns a lesson into a record.');
      return 0;
    }
    const mode = str(flags.mode) || 'auto';
    if (!['auto', 'add', 'update', 'supersede'].includes(mode)) { err('--mode must be auto, add, update or supersede'); return 1; }
    const r = editKnowledge((recs) => upsertInto(recs, incoming, { mode }));
    if (!r.ok) { err(`upsert: ${r.reason}`); return 1; }
    const x = r.result;
    out(x.action === 'superseded' ? `superseded ${x.supersededId} -> ${x.id}` : `${x.action} ${x.id}${x.overlap !== undefined ? ` (overlap ${x.overlap.toFixed(2)})` : ''}`);
    return 0;
  },
};

const lifecycle = (name, usage, summary, needs, fn, say) => ({
  name, summary, usage, booleans: [],
  run({ args, out, err }) {
    if (args.length < needs) { err(`${name} needs ${usage.split(' ').slice(1, 1 + needs).join(' ')}`); return 1; }
    const r = editKnowledge((recs) => fn(recs, ...args));
    if (!r.ok) { err(`${name}: ${r.reason}`); return 1; }
    out(say(r.result, args));
    return 0;
  },
});
const supersede = lifecycle('supersede', 'supersede <old-id> <new-id>', 'close a record in favour of another live one', 2, supersedeIn, (r) => `superseded ${r.supersededId} -> ${r.id}`);
const retire = lifecycle('retire', 'retire <id>', 'retire a record (kept, never fires)', 1, retireIn, (r) => `retired ${r.id}`);
const restore = lifecycle('restore', 'restore <id>', 'bring a retired or superseded record back (refused if it would duplicate a live one)', 1, restoreIn, (r) => `restored ${r.id} (${r.status})`);

export const BUILTIN_COMMANDS = [list, show, testCmd, match, upsert, supersede, retire, restore];

// ---- discovery and dispatch -------------------------------------------------------------------

// name -> command: the built-ins, then every scripts/lib/knowledge-cmds/*.mjs that exports a well-formed `command`. A broken
// or clashing module is skipped (reported on stderr) so one leg's bug never takes the others down.
export async function loadCommands(dir = COMMAND_DIR) {
  const map = new Map(BUILTIN_COMMANDS.map((c) => [c.name, c]));
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort(); } catch { /* no extra commands */ }
  for (const f of files) {
    try {
      const { command } = await import(pathToFileURL(join(dir, f)).href);
      if (!command || typeof command.name !== 'string' || typeof command.run !== 'function') process.stderr.write(`knowledge: ${f} does not export a command; skipped\n`);
      else if (map.has(command.name)) process.stderr.write(`knowledge: ${f} redefines "${command.name}"; skipped\n`);
      else map.set(command.name, command);
    } catch (e) { process.stderr.write(`knowledge: ${f} failed to load (${e?.message || e}); skipped\n`); }
  }
  return map;
}

const defaultIo = () => ({ out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) });

// Run the CLI; resolves to the exit code. Never throws.
export async function main(argv, io = defaultIo()) {
  const cmds = await loadCommands();
  const [name, ...rest] = argv;
  if (!name || name === '--help' || name === '-h' || name === 'help') {
    io.out('Usage: knowledge.mjs <command> [args]');
    for (const c of [...cmds.values()].sort((a, b) => a.name.localeCompare(b.name))) io.out(`  ${c.name.padEnd(10)} ${c.summary || ''}\n             ${c.usage || c.name}`);
    return name ? 0 : 1;
  }
  const cmd = cmds.get(name);
  if (!cmd) { io.err(`knowledge: unknown command "${name}" (${[...cmds.keys()].sort().join(', ')})`); return 1; }
  try {
    const { args, flags } = parseArgs(rest, cmd.booleans || []);
    const code = await cmd.run({ args, flags, json: flags.json === true, out: io.out, err: io.err });
    return Number.isInteger(code) ? code : 0;
  } catch (e) {
    io.err(`knowledge ${name}: ${e?.message || e}`);
    return 2;
  }
}
