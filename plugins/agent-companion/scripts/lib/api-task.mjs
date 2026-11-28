// API fallback for scheduled tasks (0.31.81). When the plan is at its weekly limit, a scheduled task of the Claude desktop app
// is skipped ("global_limit"). A task the user opted in (option api_task_fallback) is run on an API worker instead, once per slot,
// through runWorker (scripts/api-worker.mjs: category workers, the configured target chain, the credit governor, a per-run cap).
//
// What fires a run (all of them, for one slot of one opted-in task):
//   - the slot is the latest cron occurrence (local time) that is at least api_task_fallback_grace_min old and at most
//     api_task_fallback_max_age_hours old (a one-shot task: its fireAt);
//   - the plan did not run it: the app's lastRunAt for the task is before the slot, or the run happened inside the limit window;
//   - the account is at its limit: the newest plan-meter sample of the CURRENT account is at or over api_task_fallback_limit_pct and its
//     weekly_resets_at is still ahead (and no sample below the limit was seen after the slot), OR the app recorded a skip with
//     reason global_limit for the task at or after the slot (read only, current account's folder only);
//   - nobody claimed the slot: a claim file state/api-task/claims/<task>@<slotMs> is created (wx) BEFORE the run.
// A refused or failed run that spent nothing releases its claim; a run that spent keeps it (no slot runs twice).
// Tasks that need what an API worker lacks (connectors, MCP, Artifact, a browser, notifications, web tools) are refused with a reason.
// Nothing here schedules anything: `sweep` is called by whatever the user already runs on a timer. No child process is started here.

import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, unlinkSync, appendFileSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { opt, claudeDir, stateRootPath } from '../../hooks/lib/context.mjs';
import { currentAccount, appDataDir } from '../../hooks/lib/account.mjs';
import { readSampleLines, samplesOf } from '../../hooks/lib/plan-meter.mjs';
import { validateAllowDir } from './api-worker-paths.mjs';
import { runWorker, DEFAULT_MAX_TURNS } from '../api-worker.mjs';

export const SHIPPED = { limitPct: 99, maxUsd: 3, graceMin: 30, maxAgeHours: 24 };
const MIN = 60000;
const CHECK_LOOKBACK_DAYS = 31;
const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

// --- settings -------------------------------------------------------------------------------------------------------------

export function settings() {
  const num = (k, d) => { const v = Number(opt(k, d)); return Number.isFinite(v) && v > 0 ? v : d; };
  return {
    limitPct: num('api_task_fallback_limit_pct', SHIPPED.limitPct),
    maxUsd: num('api_task_fallback_max_usd', SHIPPED.maxUsd),
    graceMin: Math.max(0, Number(opt('api_task_fallback_grace_min', SHIPPED.graceMin)) || 0),
    maxAgeHours: num('api_task_fallback_max_age_hours', SHIPPED.maxAgeHours),
  };
}

// The opt-in map: JSON { "<task>": true | { allowPush, maxUsd, model, cwd, allowRead[], allowWrite[] } }. "" = off.
// Returns { tasks: { name: entry }, errors: [string] }; a bad entry is dropped with an error, the others stay.
export function parseOptIn(raw = opt('api_task_fallback', '')) {
  const out = { tasks: {}, errors: [] };
  const text = String(raw || '').trim();
  if (!text) return out;
  let j;
  try { j = JSON.parse(text); } catch (e) { out.errors.push(`api_task_fallback is not valid JSON (${String(e.message).slice(0, 60)})`); return out; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) { out.errors.push('api_task_fallback must be a JSON object keyed by task name'); return out; }
  for (const [name, v] of Object.entries(j)) {
    if (!TASK_RE.test(name)) { out.errors.push(`${name}: not a valid task name`); continue; }
    if (v === false || v === null) continue; // an explicit off
    const e = v === true ? {} : v;
    if (!e || typeof e !== 'object' || Array.isArray(e)) { out.errors.push(`${name}: the entry must be true or an object`); continue; }
    const dirs = (k) => (Array.isArray(e[k]) ? e[k].map(String) : e[k] === undefined ? [] : null);
    const allowRead = dirs('allowRead'); const allowWrite = dirs('allowWrite');
    if (!allowRead || !allowWrite) { out.errors.push(`${name}: allowRead and allowWrite are lists of directories`); continue; }
    if (e.maxUsd !== undefined && !(Number(e.maxUsd) > 0)) { out.errors.push(`${name}: maxUsd must be a positive number`); continue; }
    const cwd = e.cwd === undefined ? '' : String(e.cwd);
    const bad = [...allowRead, ...allowWrite].map((d) => validateAllowDir(d, cwd || process.cwd())).find(Boolean);
    if (bad) { out.errors.push(`${name}: ${bad}`); continue; }
    out.tasks[name] = { allowPush: e.allowPush === true, maxUsd: e.maxUsd === undefined ? null : Number(e.maxUsd), model: e.model ? String(e.model) : '', cwd, allowRead, allowWrite };
  }
  return out;
}

// --- cron (local time) ----------------------------------------------------------------------------------------------------

const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
function parseField(text, [lo, hi]) {
  const set = new Set();
  for (const part of String(text).split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return null;
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (!(step >= 1)) return null;
    let a; let b;
    if (m[1] === '*') { a = lo; b = hi; } else if (m[1].includes('-')) { [a, b] = m[1].split('-').map(Number); } else { a = Number(m[1]); b = m[2] === undefined ? a : hi; }
    if (!(a >= lo && b <= hi && a <= b)) return null;
    for (let v = a; v <= b; v += step) set.add(v);
  }
  return set;
}
export function parseCron(expr) {
  const f = String(expr || '').trim().split(/\s+/);
  if (f.length !== 5) return null;
  const sets = f.map((x, i) => parseField(x, RANGES[i]));
  if (sets.some((s) => !s)) return null;
  if (sets[4].has(7)) sets[4].add(0);
  return { min: sets[0], hour: sets[1], dom: sets[2], mon: sets[3], dow: sets[4], domStar: f[2].startsWith('*'), dowStar: f[4].startsWith('*') };
}
function cronHas(c, d) {
  if (!c.min.has(d.getMinutes()) || !c.hour.has(d.getHours()) || !c.mon.has(d.getMonth() + 1)) return false;
  const dm = c.dom.has(d.getDate()); const dw = c.dow.has(d.getDay());
  return c.domStar || c.dowStar ? dm && dw : dm || dw; // cron: both restricted means either
}
// The latest minute <= atMs and >= floorMs that matches, in ms, or null.
export function lastOccurrence(c, atMs, floorMs) {
  let t = Math.floor(atMs / MIN) * MIN;
  const lo = Math.ceil(floorMs / MIN) * MIN;
  for (; t >= lo; t -= MIN) if (cronHas(c, new Date(t))) return t;
  return null;
}

// --- the app's scheduled-tasks.json files ---------------------------------------------------------------------------------

export const tms = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) { const n = Number(v); if (Number.isFinite(n) && /^\d+$/.test(v.trim())) return n; const d = Date.parse(v); return Number.isFinite(d) ? d : null; }
  return null;
};

// [{ acct, file, data }] for every claude-code-sessions/<account>/<org>/scheduled-tasks.json. A missing folder is an empty list.
export function readAppFiles() {
  const base = join(appDataDir(), 'claude-code-sessions');
  const out = [];
  let accts = [];
  try { accts = readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return out; }
  for (const a of accts) {
    let orgs = [];
    try { orgs = readdirSync(join(base, a.name), { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { continue; }
    for (const o of orgs) {
      const file = join(base, a.name, o.name, 'scheduled-tasks.json');
      try { out.push({ acct: a.name.toLowerCase(), file, data: JSON.parse(readFileSync(file, 'utf8')) }); } catch { /* absent or torn */ }
    }
  }
  return out;
}

const matches = (rec, task) => !!rec && typeof rec === 'object' && (rec.id === task || (typeof rec.filePath === 'string' && basename(dirname(rec.filePath.replace(/\\/g, '/'))) === task));

// What the app knows about one task: the schedule, the last plan run, the recorded limit skips. With a current account, only that account's
// records count (it is the account that would run the task, and the one at its limit); a task that exists only under another account's
// folder is "found: false, otherAccount: true". Without an account (none signed in) every record counts, as the check command needs.
export function appFacts(files, task, account) {
  const all = [];
  for (const f of files) for (const r of (Array.isArray(f.data && f.data.scheduledTasks) ? f.data.scheduledTasks : [])) if (matches(r, task)) all.push({ rec: r, acct: f.acct, file: f.file });
  const recs = account ? all.filter((r) => r.acct === String(account).toLowerCase()) : all;
  const otherAccount = !!account && !recs.length && all.length > 0;
  const primary = recs.find((r) => r.rec.cronExpression || r.rec.fireAt) || recs[0] || null;
  const runs = recs.map((r) => tms(r.rec.lastRunAt)).filter((v) => v !== null);
  const ids = new Set([task, ...recs.map((r) => r.rec.id).filter(Boolean)]);
  const skips = [];
  if (account) {
    for (const f of files) {
      if (f.acct !== String(account).toLowerCase()) continue;
      const rs = f.data && f.data.recordedSkips && typeof f.data.recordedSkips === 'object' ? f.data.recordedSkips : {};
      for (const id of ids) for (const s of (Array.isArray(rs[id]) ? rs[id] : [])) if (s && s.reason === 'global_limit' && tms(s.at) !== null) skips.push(tms(s.at));
    }
  }
  return { found: recs.length > 0, otherAccount, rec: primary && primary.rec, enabled: recs.length > 0 && recs.every((r) => r.rec.enabled !== false), lastRunAt: runs.length ? Math.max(...runs) : null, skips: skips.sort((a, b) => a - b) };
}

// --- the limit signal -----------------------------------------------------------------------------------------------------

// The plan-meter reading of the current account. atLimit needs the newest sample at/over `pct` with its weekly reset still ahead.
// limitSince = the first sample of the unbroken at-limit tail; prevOkAt = the last sample seen below the limit before it.
export function limitState(samples, account, now, pct) {
  const mine = samplesOf(samples, account);
  const last = mine[mine.length - 1];
  if (!last) return { atLimit: false, why: 'no plan-meter sample for this account' };
  if (!(last.weekly >= pct)) return { atLimit: false, weekly: last.weekly, why: `weekly meter ${last.weekly}% is below ${pct}%` };
  const resetMs = Date.parse(last.weeklyResetsAt);
  if (!(resetMs > now)) return { atLimit: false, weekly: last.weekly, why: 'the at-limit reading carries no weekly reset still ahead' };
  let i = mine.length - 1;
  while (i > 0 && mine[i - 1].weekly >= pct && mine[i - 1].weeklyResetsAt === last.weeklyResetsAt) i--;
  return { atLimit: true, weekly: last.weekly, resetsAt: last.weeklyResetsAt, limitSince: mine[i].tMs, prevOkAt: i > 0 ? mine[i - 1].tMs : null };
}

// --- the task file --------------------------------------------------------------------------------------------------------

export function readSkill(task, rec) {
  const tries = [];
  if (rec && typeof rec.filePath === 'string') tries.push(rec.filePath);
  tries.push(join(claudeDir(), 'scheduled-tasks', task, 'SKILL.md'));
  for (const p of tries) { try { return { path: p, text: readFileSync(p, 'utf8') }; } catch { /* next */ } }
  return null;
}
export function splitSkill(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const front = {};
  if (m) for (const ln of m[1].split(/\r?\n/)) { const k = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(ln); if (k) front[k[1].toLowerCase()] = k[2].trim().replace(/^["']|["']$/g, ''); }
  return { front, body: m ? text.slice(m[0].length) : text };
}
const NEEDS = [
  [/mcp__/, 'connector or MCP tools (mcp__)'], [/\bArtifact\b/, 'Artifact'], [/claude-in-chrome|Claude_Browser|computer-use/, 'a browser or computer use'],
  [/\bPushNotification\b/, 'PushNotification'], [/\bSendMessage\b/, 'SendMessage'], [/\bWebFetch\b/, 'WebFetch'], [/\bWebSearch\b/, 'WebSearch'],
];
const VOUCH_OK = new Set(['shell', 'bash', 'files', 'file', 'read', 'write', 'git']);
// null when an API worker can run it; else the reason it cannot. The findings-report block (its text forbids notifications) is not scanned.
export function needsReason(front, body) {
  if (/^(no|false|off|0)$/i.test(front['api-fallback'] || '')) return 'the task file says api-fallback: no';
  if (front['api-needs'] !== undefined) {
    const extra = front['api-needs'].split(/[,\s]+/).filter(Boolean).filter((x) => !VOUCH_OK.has(x.toLowerCase()));
    return extra.length ? `the task file says it needs ${extra.join(', ')}` : null;
  }
  const scan = body.replace(/<!--\s*findings-report BEGIN[\s\S]*?<!--\s*findings-report END\s*-->/g, '');
  const hit = NEEDS.find(([re]) => re.test(scan));
  return hit ? `needs ${hit[1]}, which an API worker does not have (add "api-needs: shell, files" to the task file frontmatter if that is wrong)` : null;
}

// --- state: claims, runs, results -----------------------------------------------------------------------------------------

const dirOf = (...p) => join(stateRootPath(), 'state', 'api-task', ...p);
const claimPath = (task, slot) => dirOf('claims', `${task}@${slot}`);
export const hasClaim = (task, slot) => existsSync(claimPath(task, slot));
// 'ok' (claimed now), 'claimed' (the file exists: another run has the slot), or 'error:<code>' (the claim could not be written: not a claim).
export function tryClaim(task, slot, now) {
  const err = (e) => `error:${(e && e.code) || 'unknown'}`;
  try { mkdirSync(dirOf('claims'), { recursive: true }); } catch (e) { return err(e); }
  try { writeFileSync(claimPath(task, slot), JSON.stringify({ t: new Date(now).toISOString(), pid: process.pid }), { flag: 'wx' }); return 'ok'; } catch (e) { return e && e.code === 'EEXIST' ? 'claimed' : err(e); }
}
// Own-key lookup in the opt-in map: a task named "constructor" or "toString" is not opted in by inheritance.
export const isOptedIn = (tasks, task) => Object.hasOwn(tasks, task);
export function releaseClaim(task, slot) { try { unlinkSync(claimPath(task, slot)); } catch { /* gone already */ } }

const RUNS = () => dirOf('runs.jsonl');
export function readRuns(max = 50) {
  let text = '';
  try { text = readFileSync(RUNS(), 'utf8'); } catch { return []; }
  const rows = [];
  for (const ln of text.split('\n')) { if (!ln.trim()) continue; try { rows.push(JSON.parse(ln)); } catch { /* torn line */ } }
  return rows.slice(-max);
}
// One row per decision: { t, task, slot, action, outcome, target, model, usd, reason }. A row identical to the task's previous one
// (apart from t) is not written again, so a sweep that keeps hitting the same refusal does not grow the file.
export function logRun(row, now) {
  try {
    const prev = [...readRuns(200)].reverse().find((r) => r.task === row.task);
    const same = (a, b) => ['slot', 'action', 'outcome', 'target', 'model', 'usd', 'reason'].every((k) => (a[k] ?? null) === (b[k] ?? null));
    const full = { t: new Date(now).toISOString(), task: row.task, slot: row.slot === null || row.slot === undefined ? null : new Date(row.slot).toISOString(), action: row.action, outcome: row.outcome, target: row.target ?? null, model: row.model ?? null, usd: Number((row.usd || 0).toFixed(4)), reason: String(row.reason || '').slice(0, 300) };
    if (prev && same(prev, full)) return false;
    mkdirSync(dirOf(), { recursive: true });
    appendFileSync(RUNS(), `${JSON.stringify(full)}\n`);
    return true;
  } catch { return false; }
}

// --- the decision ---------------------------------------------------------------------------------------------------------

// evaluate(task, entry, ctx) -> { task, verdict: 'run' | 'skip' | 'refuse', code, reason, slot, signal }
// ctx: { now, set, account, samples, files, force }. `force` (the run command) skips the limit signal and the plan-ran test, never the claim or the refusals.
export function evaluate(task, entry, ctx) {
  const { now, set, force = false } = ctx;
  const out = (verdict, code, reason, extra = {}) => ({ task, verdict, code, reason, slot: null, signal: null, ...extra });
  const facts = appFacts(ctx.files, task, ctx.account);
  if (facts.otherAccount) return out('refuse', 'other-account', "the task is only in another account's scheduled tasks; it runs from the signed-in account's folder only");
  if (!facts.found) return out('skip', 'no-schedule', "the task is not in the app's scheduled tasks");
  if (!facts.enabled) return out('skip', 'disabled', 'the task is disabled in the app');
  const rec = facts.rec || {};
  const graceMs = (force ? 0 : set.graceMin) * MIN;
  const floor = force ? now - CHECK_LOOKBACK_DAYS * 86400000 : now - set.maxAgeHours * 3600000;
  let slot = null;
  const cron = rec.cronExpression ? parseCron(rec.cronExpression) : null;
  if (cron) slot = lastOccurrence(cron, now - graceMs, floor);
  else if (tms(rec.fireAt) !== null) { const f = tms(rec.fireAt); slot = f <= now - graceMs && f >= floor ? f : null; }
  else if (rec.cronExpression) return out('skip', 'no-schedule', 'the cron expression is not one this tool understands');
  if (slot === null && force) slot = Math.floor(now / MIN) * MIN; // a manual run with no schedule still gets a claim
  if (slot === null) return out('skip', 'no-slot', `no slot between ${set.maxAgeHours} hours and ${set.graceMin} minutes ago`);
  if (hasClaim(task, slot)) return out('skip', 'claimed', 'this slot already ran on the API', { slot });
  if (!force) {
    const lim = ctx.limit || limitState(ctx.samples, ctx.account, now, set.limitPct);
    const lastRun = facts.lastRunAt;
    const ranInWindow = lim.atLimit && lim.limitSince !== null && lastRun !== null && lastRun >= lim.limitSince;
    const skipAfter = facts.skips.filter((s) => s >= slot);
    const skippedLast = skipAfter.length && !(lastRun !== null && lastRun > skipAfter[skipAfter.length - 1]);
    if (lastRun !== null && lastRun >= slot && !ranInWindow && !skippedLast) return out('skip', 'plan-ran', 'the plan already ran this slot', { slot });
    const meter = lim.atLimit && !(lim.prevOkAt !== null && slot <= lim.prevOkAt);
    if (!meter && !skipAfter.length) return out('skip', 'not-at-limit', lim.atLimit ? 'a sample below the limit was seen after the slot' : lim.why, { slot });
    ctx = { ...ctx, signalName: meter ? 'plan-meter' : 'recorded-skip' };
  }
  const skill = readSkill(task, rec);
  if (!skill) return out('refuse', 'no-task-file', `no SKILL.md found for the task`, { slot });
  const { front, body } = splitSkill(skill.text);
  const why = needsReason(front, body);
  if (why) return out('refuse', 'needs', why, { slot });
  return out('run', 'ok', force ? 'run on request' : `at the limit (${ctx.signalName}); the plan did not run the slot`, { slot, signal: force ? 'manual' : ctx.signalName, rec, front, body });
}

export function briefFor(task, slot, body, allowPush) {
  return [
    `This is the scheduled task "${task}" (slot ${new Date(slot).toISOString()}). The plan's weekly limit is reached, so it runs on an API worker instead.`,
    'The slot is already claimed by this run: if the task text below has a line that checks for an earlier run of this slot, skip that line and do not stop on it.',
    'You have shell and file tools only: no connectors, MCP, Artifact, browser or web tools. Do what the task asks with those; say plainly what you could not do.',
    allowPush ? 'git push is allowed for this task, only where the task asks for it.' : 'Do not git push; commit only.',
    '',
    '--- task ---',
    body.trim(),
  ].join('\n');
}
export function systemFor(maxTurns, allowPush) {
  return [
    'You are running a scheduled task on an API worker because the plan limit is reached. The brief is the task: do it exactly, in your working directory, and nothing else.',
    `You have about ${Math.max(1, maxTurns - 3)} tool turns: finish and report before they run out.`,
    allowPush ? 'git push is allowed, only where the task asks for it.' : 'Do not push; commit only.',
    'Never print the environment or any secret (env, printenv, set, echoing a KEY, TOKEN or SECRET variable): those commands are blocked.',
    'Your final message is the report: say what you did, the files changed, and anything you could not finish.',
  ].join(' ');
}

// Run one evaluated task. dry: say what would run, change nothing. Returns { action, outcome, reason, exit, ... }.
export async function execute(task, entry, ev, ctx, { dry = false } = {}) {
  const { now, set } = ctx;
  const rec = ev.rec || {};
  const cwd = rec.cwd || entry.cwd || '';
  const model = entry.model || ev.front.model || 'sonnet';
  const maxUsd = entry.maxUsd || set.maxUsd;
  const row = { task, slot: ev.slot, model };
  if (!cwd) { if (!dry) logRun({ ...row, action: 'refuse', outcome: 'refused_cwd', reason: 'no working directory: the app has none for the task and the opt-in has no cwd' }, now); return { action: 'refuse', outcome: 'refused_cwd', reason: 'no working directory (set cwd in the api_task_fallback entry)', exit: 3 }; }
  if (dry) return { action: 'dry-run', outcome: 'would-run', reason: `would run on ${model}, cap $${maxUsd}${entry.allowPush ? ', push allowed' : ''}, cwd ${cwd}`, slot: ev.slot, model, maxUsd, exit: 0 };
  const claim = tryClaim(task, ev.slot, now);
  if (claim === 'claimed') return { action: 'skip', outcome: 'claimed', reason: 'the slot was claimed by another run', exit: 0 };
  if (claim !== 'ok') {
    const reason = `the slot's claim could not be written (${claim.slice(6)}); not run`;
    logRun({ ...row, action: 'skip', outcome: 'claim_error', reason }, now);
    return { action: 'skip', outcome: 'claim_error', reason, exit: 4 };
  }
  const run = ctx.runWorker || runWorker;
  let r;
  try {
    r = await run({
      prompt: briefFor(task, ev.slot, ev.body, entry.allowPush), cwd: resolve(cwd), model, maxUsd, maxTurns: DEFAULT_MAX_TURNS, meta: `api-task ${task}`,
      allowPush: !!entry.allowPush, allowRead: entry.allowRead, allowWrite: entry.allowWrite, system: systemFor(DEFAULT_MAX_TURNS, entry.allowPush), env: ctx.env || process.env, ...(ctx.workerInject || {}),
    });
  } catch (e) { r = { status: 'failed', ok: false, exit: 4, usd: 0, text: '', model, reason: String((e && e.message) || e) }; }
  const usd = Number(r.usd) || 0;
  if (!(usd > 0) && !r.ok) releaseClaim(task, ev.slot); // nothing was spent: the slot may run again when the cause is gone
  const notes = Array.isArray(r.notes) && r.notes.length ? ` [${r.notes.join('; ')}]` : '';
  logRun({ ...row, model: r.model || model, action: 'run', outcome: r.status, target: r.target || 'primary', usd, reason: `${r.reason || ''}${notes}` }, now);
  if (r.text) { try { mkdirSync(dirOf('results'), { recursive: true }); writeFileSync(dirOf('results', `${task}@${ev.slot}.txt`), r.text); } catch { /* the row stands */ } }
  return { action: 'run', outcome: r.status, reason: `${r.reason || ''}${notes}`.trim(), usd, target: r.target || 'primary', model: r.model || model, exit: r.exit ?? (r.ok ? 0 : 4), slot: ev.slot, ...(r.signaled ? { signaled: true } : {}) };
}

export function context({ now = Date.now(), force = false, env = process.env, runWorker: rw = null, workerInject = null } = {}) {
  const account = currentAccount();
  const set = settings();
  return { now, set, force, env, account, samples: readSampleLines(), files: readAppFiles(), limit: null, runWorker: rw, workerInject };
}

// The sweep: every opted-in task, one decision each. Quiet and quick when there is nothing to do.
export async function sweep(ctx, { dry = false } = {}) {
  const { tasks, errors } = parseOptIn();
  const names = Object.keys(tasks).sort();
  const results = [];
  if (!names.length) return { errors, results, optedIn: 0 };
  ctx.limit = limitState(ctx.samples, ctx.account, ctx.now, ctx.set.limitPct);
  const skipSignal = ctx.files.some((f) => f.acct === String(ctx.account || '').toLowerCase() && f.data && f.data.recordedSkips && Object.keys(f.data.recordedSkips).length);
  if (!ctx.limit.atLimit && !skipSignal) return { errors, results, optedIn: names.length, quiet: true, limit: ctx.limit };
  for (const task of names) {
    const ev = evaluate(task, tasks[task], ctx);
    if (ev.verdict === 'skip') { results.push({ task, ...ev }); continue; }
    if (ev.verdict === 'refuse') { if (!dry) logRun({ task, slot: ev.slot, action: 'refuse', outcome: `refused_${ev.code}`, reason: ev.reason }, ctx.now); results.push({ task, ...ev, action: 'refuse', outcome: `refused_${ev.code}` }); continue; }
    const ex = await execute(task, tasks[task], ev, ctx, { dry });
    results.push({ task, ...ev, ...ex, body: undefined, rec: undefined, front: undefined });
    // A run stopped by SIGINT/SIGTERM/SIGHUP/SIGBREAK: the worker's listener replaced Node's default exit, so the sweep itself stops here,
    // starts no further task, records why and lets the caller exit non-zero.
    if (ex.signaled) {
      const rest = names.slice(names.indexOf(task) + 1);
      const reason = `the sweep was stopped by a signal during ${task}; ${rest.length ? `not started: ${rest.join(', ')}` : 'no task was left'}`;
      if (!dry) logRun({ task, slot: ev.slot, action: 'stop', outcome: 'stopped_signal', reason }, ctx.now);
      return { errors, results, optedIn: names.length, limit: ctx.limit, stopped: 'signal', stoppedReason: reason };
    }
  }
  return { errors, results, optedIn: names.length, limit: ctx.limit };
}

// check <task>: has the API already run the slot this prompt was started for? Exit 1 only on a claim; any problem answers 0.
export function checkTask(task, now = Date.now()) {
  try {
    if (!TASK_RE.test(task)) return { ran: false, line: 'api-task: not a task name (continue)' };
    const account = currentAccount();
    const facts = appFacts(readAppFiles(), task, account);
    const rec = facts.rec || {};
    const cron = rec.cronExpression ? parseCron(rec.cronExpression) : null;
    const slots = new Set();
    const floor = now - CHECK_LOOKBACK_DAYS * 86400000;
    const lsf = tms(rec.lastScheduledFor);
    if (cron) {
      const a = lastOccurrence(cron, now, floor); if (a !== null) slots.add(a);
      if (lsf !== null) { const b = lastOccurrence(cron, lsf, floor); if (b !== null) slots.add(b); }
    } else {
      const f = tms(rec.fireAt); if (f !== null && f <= now) slots.add(f);
      if (lsf !== null) slots.add(Math.floor(lsf / MIN) * MIN);
    }
    const hit = [...slots].find((s) => hasClaim(task, s));
    return hit !== undefined ? { ran: true, line: `api-task: slot ${new Date(hit).toISOString()} already ran on the API (stop)` } : { ran: false, line: 'api-task: no API run for this slot (continue)' };
  } catch { return { ran: false, line: 'api-task: check failed (continue)' }; }
}

// status: the opted-in tasks, the limit, and the latest rows.
export function statusOf(ctx) {
  const { tasks, errors } = parseOptIn();
  const limit = limitState(ctx.samples, ctx.account, ctx.now, ctx.set.limitPct);
  const rows = Object.keys(tasks).sort().map((task) => {
    const ev = evaluate(task, tasks[task], ctx);
    return { task, verdict: ev.verdict, code: ev.code, reason: ev.reason, slot: ev.slot, maxUsd: tasks[task].maxUsd || ctx.set.maxUsd, allowPush: tasks[task].allowPush };
  });
  return { errors, settings: ctx.set, account: !!ctx.account, limit, tasks: rows, recent: readRuns(5) };
}
