// Queue app, stage 1: turn the resource queue status object into the one shape the page draws.
//
// Pure: no file, clock or process access. The caller passes the status (resourceStatus(...) from
// scripts/ci-budget.mjs), the busy-core reading it has, the core count and the time. A missing or odd
// field never throws; the view then says what it could not read.
//
// QueueView = { v: 1, at, ok, error,
//   box: { capacity, held, lost, free }, cpu: { busy, cores, outside }, full: { text } | null,
//   named: [{ name, capacity, held, holders: [{ label, project }] }],
//   running: [Job], waiting: [Job] }
// Job = { id, label, project, session, worktree, resources, state, startedAt | queuedAt, position,
//         paused, blockedBy: [plain sentences], idleMs, pid }
// A running Job also has control: { slowed, cancelling, can: { cancel, slow, normal }, why: { cancel, slow }, label, notes: [sentences] }
// (see runControlOf): what the job's own wrapper says it can do, and the plain sentence for what it cannot.
// box.lost = slots taken away by work outside the queue (the queue's own rule, countedExternal in ci-budget.mjs: only the busy
// cores above what the budget leaves to outside work count); box.free = the slots the queue would hand out now.

import { whySentence, sparedSentence, isNameableSpared } from '../run-control.mjs';

const BOX = 'box';

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const str = (x) => (typeof x === 'string' ? x : '');
const arr = (x) => (Array.isArray(x) ? x : []);
const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
const round1 = (x) => Math.round(x * 10) / 10;

function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

function mbText(mb) {
  return mb >= 1024 ? `${round1(mb / 1024)} GB` : `${Math.round(mb)} MB`;
}

export function minutesText(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
}

/** One clean line from a label that came out of a shell command: no line breaks, no stray quotes or escapes, no double spaces. */
export function cleanLabel(x) {
  let t = str(x);
  if (!t) return '';
  t = t.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, '');
  // \n, \r, \t written out as text are line breaks only when the label holds no Windows path (C:\repo\new\run.mjs).
  if (!/(?:^|[^A-Za-z0-9])[A-Za-z]:\\|\\\\[^\s\\]|\\[^\s\\]+\\/.test(t)) t = t.replace(/\\[nrt]/g, ' ');
  t = t.replace(/\\(["'])/g, '$1').replace(/[\r\n\t\v\f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i += 1) { // quotes that wrap the whole label, also doubled
    const m = /^(["'`])(.*)\1$/.exec(t);
    if (!m) break;
    t = m[2].trim();
  }
  t = t.replace(/^["'`]+(?=\S)/, (q) => (t.slice(q.length).includes(q[0]) ? q : '')).replace(/(?<=\S)["'`]+$/, (q) => (t.slice(0, -q.length).includes(q[0]) ? q : '')).trim();
  // A piped tail from the shell command ("... run.log" | head -8"): cut it when what stays is still a meaningful line.
  const pipe = t.search(/\s\|\s/);
  if (pipe > 0) {
    const head = t.slice(0, pipe).trim();
    if (head.length >= 6 && /[A-Za-z]{3}/.test(head)) t = head;
  }
  // A quote left over without its partner, at either end ("... run.log\""): drop it. Quotes inside a line are not touched.
  for (const q of ['"', '`']) {
    if ((t.split(q).length - 1) % 2 === 1) {
      if (t.endsWith(q)) t = t.slice(0, -1).trimEnd();
      else if (t.startsWith(q)) t = t.slice(1).trimStart();
    }
  }
  return t.length > 160 ? `${t.slice(0, 159).trimEnd()}\u2026` : t;
}

// The queue's own figures for "is there room for another job": free cores = load limit - busy cores - cores promised to
// jobs that are still starting (evaluateFit in ci-budget.mjs: cpuRoom). The status carries the busy cores and, per box
// holder, its declared, expected and measured use; the limit (overloadThreshold) comes from the caller, which has the
// configuration. A job needs at least one core (capCpu in evaluateFit never asks for less), so under one free core the
// machine counts as full. Not known (no limit, no busy reading): null.
export const FULL_BELOW_CORES = 1;
export function freeCoresOf(status, { loadLimit, busy, now, warmingMs = 150_000 } = {}) {
  const limit = num(loadLimit);
  const b = num(busy);
  if (limit === null || b === null) return null;
  let promised = 0;
  const at = num(now);
  for (const h0 of arr(obj(arr(obj(status).resources).find((r) => obj(r).name === BOX)).holders)) {
    const h = obj(h0);
    if (h.kind !== 'run' || h.bound === true || h.stale || h.alive === false) continue;
    const age = num(h.ageMs) ?? (at !== null && num(h.startedAt) !== null ? at - h.startedAt : null);
    if (age === null || age >= warmingMs) continue;
    const m = obj(h.measured);
    if (m.warm === true && m.fresh === true) continue; // measured and past warm-up: its load is in the busy figure
    const want = num(obj(h.expected).cpu) ?? num(h.declared) ?? num(h.units) ?? 0;
    promised += Math.max(0, want - (num(m.cpu) ?? 0));
  }
  return round1(limit - b - promised);
}

/** Two readings in a row with room before the line goes away; one reading without room brings it back at once. */
export function createFullLatch({ clearAfter = 2 } = {}) {
  let full = false; let ok = 0;
  return {
    update(raw) {
      if (raw === null || raw === undefined) return full; // no reading: keep what was said
      if (raw) { full = true; ok = 0; } else if (full) { ok += 1; if (ok >= clearAfter) { full = false; ok = 0; } }
      return full;
    },
  };
}

function fullLine(cpu) {
  const o = cpu.outside;
  return `The machine is full: ${cpu.busy} of ${cpu.cores} cores busy${o !== null ? `, ${o} of them outside the queue` : ''}. New jobs start when there is room again.`;
}

// A name for a job in a sentence: its label, else its project, else a neutral phrase.
function nameOf(x) {
  const o = obj(x);
  return cleanLabel(o.label) || str(o.project).trim() || 'another job';
}

function holdersText(holders) {
  const names = [...new Set(arr(holders).map(nameOf))];
  if (names.length === 0) return '';
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

function resourcesOf(status) {
  const byName = new Map();
  for (const r of arr(status.resources)) {
    const o = obj(r);
    if (str(o.name)) byName.set(o.name, o);
  }
  return byName;
}

function holderOf(byName, name) {
  return arr(obj(byName.get(name)).holders).filter((h) => obj(h).alive !== false);
}

// The ticket or lease that has this process number, so "behind pid 123" becomes a name.
function labelOfPid(status, pid) {
  if (!Number.isFinite(pid)) return '';
  for (const q of arr(status.queue)) if (obj(q).pid === pid) return nameOf(q);
  for (const r of arr(status.resources)) for (const h of arr(obj(r).holders)) if (obj(h).pid === pid) return nameOf(h);
  return '';
}

// The graphics-card part of a ticket's blockedReason (the pieces are joined with "; "): what is left after the pieces that name
// another resource or a slot of the gpu name. Empty when there is none.
function cardTextOf(text, blocked) {
  if (!text) return '';
  const others = blocked.filter((r) => r !== 'gpu');
  const parts = text.split('; ').filter((p) => p && !/^gpu (\d+\/\d+ held|is reserved)|^this request |^queued behind|^paused by|^Stopped by|^RAM /.test(p)
    && !others.some((r) => p.startsWith(`${r} `)));
  const t = parts.join('; ').trim();
  if (!/graphics card/i.test(t)) return '';
  const cap = t[0].toUpperCase() + t.slice(1);
  return `${cap}${/[.!]$/.test(cap) ? '' : '.'}`;
}

// Plain sentences for why one waiting ticket waits. Reads blockedBy (resource names) and the text of
// blockedReason, which is the only place the queue says whom a ticket waits behind.
function reasonsFor(q, status, byName, at) {
  const out = [];
  const blocked = arr(q.blockedBy).filter((x) => typeof x === 'string');
  const text = str(q.blockedReason);
  const wants = obj(q.wants);
  if (q.paused === true || blocked.includes('hold') || /paused by "hold"/.test(text)) {
    const until = num(q.pausedUntil);
    out.push(until !== null && at !== null && until > at
      ? `Paused for another ${minutesText(until - at)}. It will not start until then or until someone resumes it.`
      : 'Paused. It will not start until someone resumes it.');
    return out;
  }
  const reserved = /(\S+) is reserved for group "([^"]*)"/.exec(text);
  if (reserved) {
    out.push(`Kept back: ${reserved[1]} is reserved for the "${reserved[2]}" group for now. It keeps its place in line.`);
  }
  const behind = /queued behind pid (\d+) \(([^)]*)\)/.exec(text);
  let behindRes = null;
  if (behind) {
    const who = labelOfPid(status, Number(behind[1])) || 'an earlier job';
    const shared = behind[2].split(',').map((s) => s.trim()).filter(Boolean);
    behindRes = shared[0] ?? null;
    out.push(blocked.includes('queue') || /waited past the aging limit/.test(text)
      ? `Waiting behind ${who}, which has waited a long time and goes first.`
      : `Waiting its turn behind ${who}, which needs the same ${shared.map((n) => (n === BOX ? 'box slots' : `${n} slot`)).join(' and ') || 'slots'}.`);
  } else if (blocked.includes('queue')) {
    out.push('Waiting behind an earlier job that has waited a long time and goes first.');
  }
  const slotText = /(?:^|; )gpu \d+\/\d+ held/.test(text);
  for (const r of blocked) {
    if (r === 'hold' || r === 'queue') continue;
    if (r === 'gpu') { // the ticket carries the reason text of its wait for the graphics card (gpu-wait.mjs cardWait)
      const card = cardTextOf(text, blocked);
      if (card) { out.push(card); if (!slotText) continue; }
    }
    if (r === 'stop' || r === 'operator-stop') {
      const until = num(obj(status.stop).until);
      const said = /until (\d{1,2}:\d{2}\s?[AP]M)/i.exec(text);
      const when = until !== null && Number.isFinite(new Date(until).getTime()) ? new Date(until).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : said ? said[1] : null;
      out.push(when ? `New jobs are stopped until ${when}.` : 'New jobs are stopped.');
      continue;
    }
    if (reserved && reserved[1] === r) continue;
    if (behindRes !== null && r === behindRes) continue;
    if (r === 'cpu') {
      const free = num(q.cpuFree);
      const need = /cpu ([\d.]+) wanted/.exec(text);
      const busyOf = /([\d.]+) cores busy of (\d+)/.exec(text);
      const how = busyOf ? ` ${round1(Number(busyOf[1]))} of ${busyOf[2]} cores are busy.` : '';
      out.push(free !== null && need
        ? `Waiting for free processor cores: it needs about ${round1(Number(need[1]))} and ${free} are free.${how}`
        : `Waiting for free processor cores: the machine is busy.${how}`);
    } else if (r === 'ram') {
      const m = /RAM (\d+) MB needed.*?, (\d+) MB free/.exec(text);
      out.push(m ? `Waiting for memory: it needs ${mbText(Number(m[1]))} and ${mbText(Number(m[2]))} is free.` : 'Waiting for free memory.');
    } else if (r === BOX) {
      const res = obj(byName.get(BOX));
      const want = num(wants[BOX]);
      const m = /(\d+) available of (\d+)/.exec(text);
      const free = m ? Number(m[1]) : num(res.free);
      const cap = m ? Number(m[2]) : num(res.capacity);
      const asked = want !== null ? plural(want, 'slot', 'slots') : 'slots';
      let s = `Waiting for ${asked} in the box`;
      if (free !== null && cap !== null) s += `: ${free} free of ${cap}`;
      s += '.';
      if (free !== null && num(res.free) !== null && free < res.free) s += ' Work outside the queue is using part of the machine.';
      out.push(s);
    } else {
      const res = obj(byName.get(r));
      const held = holdersText(holderOf(byName, r));
      const cap = num(res.capacity);
      const want = num(wants[r]);
      const inUse = num(res.held) ?? holderOf(byName, r).length;
      const slots = want !== null && want > 1 ? `${want} ${r} slots` : `${/^[aeiou]/i.test(r) ? 'an' : 'a'} ${r} slot`;
      const lead = cap === 1 || cap === null ? `Waiting for the ${r} slot`
        : `Waiting for ${slots} (${inUse >= cap ? `all ${cap}` : `${inUse} of ${cap}`} are in use)`;
      out.push(held ? `${lead}, held by ${held}.` : `${lead}.`);
    }
  }
  if (out.length === 0) {
    const measured = num(obj(status.machine).busyCores) !== null;
    out.push(num(q.position) !== 1 ? 'Waiting its turn in line.'
      : measured ? 'Next in line; the slots and cores it needs are free, so it should start in a moment.'
        : 'Next in line. The processor load was not measured, so it is not known whether cores are free.');
  }
  if (q.alive === false) out.push('Its process has gone; the queue will clear it soon.');
  return out;
}


// ---- a running job paused because a program outside the queue uses the graphics card. Read from the holder's `gpu` field
// ({phase, program, pausedMs, pausedSince, memMb}, null or missing when the job has none). Returns { text, program, ms } while paused, else null.
export function gpuPauseOf(h, at) {
  const g = obj(obj(h).gpu);
  if (g.phase !== 'paused') return null;
  const program = cleanLabel(g.program).slice(0, 80);
  const since = num(g.pausedSince);
  const ms = since !== null && at !== null ? Math.max(0, at - since) : num(g.pausedMs);
  const how = ms !== null ? ` (${minutesText(ms)})` : '';
  return { text: program ? `Paused: ${program} is using the graphics card${how}` : `Paused: another program is using the graphics card${how}`, program, ms };
}

// ---- what a running job can be asked to do. Read from the lease's .ctl (the queue puts it in the holder as `control`; absent when the
// wrapper never wrote one: a version that cannot be stopped or slowed down here). No pause: it is not built.
export const NO_CTL_SENTENCE = "This job was started by a version that can't be stopped or slowed down here.";
export const STALE_SENTENCE = "The queue has lost track of this job's process, so it can't be stopped or slowed down here.";
export const NOT_READ_SENTENCE = whySentence('no-reading') ?? 'Its processes could not be read. Nothing was ended.';
const WHY_FALLBACK = "The queue can't stop or slow down this job.";

// "one processor core", "2 processor cores", "0.5 of a processor core": the words for the cores a slowed job may use (null: unknown).
export function coresWords(n) {
  const v = Math.round(Number(n) * 100) / 100;
  if (!Number.isFinite(v) || v <= 0) return null;
  if (v === 1) return 'one processor core';
  return v < 1 ? `${v} of a processor core` : `${v} processor cores`;
}
// The line under the Slow down button (and, once it is on, under Normal speed). Empty when the wrapper did not say how many cores.
export function slowHint(cores, on = false) {
  const w = coresWords(cores);
  return w ? `It ${on ? 'is running' : 'keeps running'} on at most ${w} and keeps its place in the queue.` : '';
}

// The sentence for a why code from the wrapper. An unknown code still gives a plain sentence, never the code itself.
export function whyWords(code) {
  if (typeof code !== 'string' || !code) return WHY_FALLBACK;
  return whySentence(code) ?? (/^[A-Z].*[.!]$/s.test(code.trim()) ? code.trim().slice(0, 200) : WHY_FALLBACK);
}

/**
 * The controls of one running job from its holder (status.resources[].holders[]): what it can do now and, for each thing it cannot,
 * one sentence. cancelling stays true until the job is gone (the reading no longer has it). Pure.
 */
export function runControlOf(holder) {
  const h = obj(holder);
  const c = h.control && typeof h.control === 'object' && !Array.isArray(h.control) ? h.control : null;
  const stale = Boolean(str(h.stale)) || h.alive === false;
  const cancelling = c !== null && c.state === 'cancelling';
  const slowed = c !== null && !cancelling && Boolean(c.slow);
  const can = obj(c?.can);
  const why = obj(c?.why);
  let noCancel = '';
  let noSlow = '';
  if (c === null) { noCancel = NO_CTL_SENTENCE; noSlow = NO_CTL_SENTENCE; }
  else if (stale) { noCancel = STALE_SENTENCE; noSlow = STALE_SENTENCE; }
  else {
    if (can.cancel !== true) noCancel = whyWords(why.cancel);
    if (can.slow !== true) noSlow = whyWords(why.slow);
  }
  const notes = [];
  const spared = c === null ? [] : [...new Set(arr(c.spared).map((p) => cleanLabel(obj(p).name)).filter(isNameableSpared))];
  const nothingToEnd = c !== null && c.state === 'refused' && c.refusal === 'nothing-to-end'; // its reason sentence already says what runs on
  if (nothingToEnd) { /* only the reason, below */ } else if (spared.length === 1) notes.push(sparedSentence(spared[0]));
  else if (spared.length > 1) notes.push(`${spared.slice(0, -1).join(', ')} and ${spared[spared.length - 1]} keep running; other jobs may use them.`);
  if (cancelling) {
    const left = [...new Set(arr(c.left).map((p) => cleanLabel(obj(p).name)).filter(Boolean))];
    if (left.length) notes.push(`Still running: ${left.join(', ')}.`);
  } else if (c !== null && c.state === 'refused') notes.push((typeof c.refusal === 'string' ? whySentence(c.refusal) : null) ?? NOT_READ_SENTENCE);
  return {
    slowed, cancelling,
    can: { cancel: !cancelling && noCancel === '', slow: !cancelling && !slowed && noSlow === '', normal: slowed && !cancelling },
    why: { cancel: cancelling ? '' : noCancel, slow: cancelling || slowed ? '' : noSlow },
    label: cancelling ? 'Cancelling' : slowed ? 'Slowed down' : '',
    slowCores: c === null ? null : (coresWords(c.slowCores) ? Math.round(Number(c.slowCores) * 100) / 100 : null),
    hint: c === null || cancelling ? '' : slowHint(c.slowCores, slowed),
    notes,
  };
}

const MAX_CANCEL_NAMES = 5;
function cancelNames(list, more, keep = Boolean) {
  if (!Array.isArray(list)) return null;
  const names = [...new Set(list.filter((n) => typeof n === 'string').map(cleanLabel).filter(keep))];
  const extra = Number.isInteger(more) && more > 0 ? more : 0;
  return { names: names.slice(0, MAX_CANCEL_NAMES), more: extra + Math.max(0, names.length - MAX_CANCEL_NAMES) };
}

/**
 * How each cancel of the last minute ended, from status.cancels (oldest first): one entry per cancel, checked field by field.
 * Always an array; an older queue without the field, and any entry that is not in the agreed shape, give nothing. Pure.
 */
export function cancelsOf(status) {
  const out = [];
  for (const raw of arr(obj(status).cancels)) {
    const c = obj(raw);
    const id = typeof c.id === 'string' ? c.id.trim() : '';
    const kind = c.kind;
    if (!id || (kind !== 'run' && kind !== 'wait') || (c.how !== 'ended' && c.how !== 'left')) continue;
    const startedAt = kind === 'run' ? num(c.startedAt) : null;
    const queuedAt = kind === 'wait' ? num(c.queuedAt) : null;
    const at = num(c.at);
    if (at === null || (kind === 'run' ? startedAt === null : queuedAt === null)) continue;
    const spared = cancelNames(c.spared, c.sparedMore, isNameableSpared);
    const left = cancelNames(c.left, c.leftMore);
    if (spared === null || left === null) continue;
    out.push({ id, kind, startedAt, queuedAt, label: cleanLabel(c.label), at, how: c.how, spared: spared.names, sparedMore: spared.more, left: left.names, leftMore: left.more, leftCount: Number.isInteger(c.leftCount) && c.leftCount > 0 ? c.leftCount : null });
  }
  return out;
}

function runningJobs(status, at) {
  const jobs = new Map();
  const holders = new Map();
  for (const r of arr(status.resources)) {
    const res = obj(r);
    const name = str(res.name);
    if (!name) continue;
    for (const h0 of arr(res.holders)) {
      const h = obj(h0);
      const id = str(h.id) || `pid-${h.pid ?? '?'}`;
      let job = jobs.get(id);
      if (!job) {
        const stuck = h.stuck != null || obj(h.progress).stuck === true;
        job = {
          id, tid: str(h.tid), label: cleanLabel(h.label), project: str(h.project) || str(h.repo), session: str(h.session), worktree: str(h.worktree),
          resources: {},
          state: str(h.stale) ? 'stale' : h.alive === false ? 'stale' : stuck ? 'stuck' : 'running',
          startedAt: num(h.startedAt), position: null, paused: false, blockedBy: [],
          idleMs: num(h.idleMs) ?? num(h.heartbeatAgeMs), pid: num(h.pid), control: null, gpuPause: null,
        };
        jobs.set(id, job);
      }
      holders.set(id, (!holders.get(id) || (!obj(holders.get(id)).control && h.control)) ? h : holders.get(id)); // the one that carries the control record
      const units = num(h.units);
      if (units !== null && units > 0) job.resources[name] = units;
    }
  }
  const list = [...jobs.values()];
  for (const j of list) {
    j.control = runControlOf(holders.get(j.id));
    j.gpuPause = gpuPauseOf(holders.get(j.id), at);
    // A paused job is not stuck: it waits for the card on purpose (a lost process still shows as stale).
    if (j.gpuPause && j.state === 'stuck') j.state = 'running';
    // box first, then the named slots by name, so every row lists them the same way
    const { [BOX]: box, ...rest } = j.resources;
    j.resources = { ...(box !== undefined ? { [BOX]: box } : {}), ...Object.fromEntries(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b))) };
  }
  return list.sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity));
}

function waitingJobs(status, byName, at) {
  return arr(status.queue).map((q0, i) => {
    const q = obj(q0);
    const wants = {};
    for (const [k, v] of Object.entries(obj(q.wants))) if (num(v) !== null && v > 0) wants[k] = v;
    const paused = q.paused === true;
    const heartbeat = num(q.heartbeatAt);
    return {
      id: str(q.id) || `ticket-${i}`, label: cleanLabel(q.label), project: str(q.project) || str(q.repo), session: str(q.session),
      worktree: str(q.worktree), resources: wants, state: paused ? 'paused' : 'waiting',
      queuedAt: num(q.createdAt), position: num(q.position) ?? i + 1, paused,
      blockedBy: reasonsFor(q, status, byName, at),
      idleMs: heartbeat !== null && at !== null ? Math.max(0, at - heartbeat) : null, pid: num(q.pid),
    };
  }).sort((a, b) => a.position - b.position);
}

// The queue's rule for the slots outside work takes away (countedExternal in ci-budget.mjs): only the outside cores above
// the cores the budget leaves to outside work (cores - capacity) count. Needs a sampled reading (machine.externalCores).
function boxOf(capacity, held, statusFree, machine) {
  const m = obj(machine);
  const cores = num(m.cores);
  const external = num(m.externalCores);
  const plain = statusFree ?? (capacity !== null && held !== null ? Math.max(0, capacity - held) : null);
  if (capacity === null || held === null || cores === null || external === null) return { capacity, held, lost: null, free: plain };
  const limit = m.liveCapacity === false || m.liveCapacity == null ? capacity : Math.min(capacity, cores);
  const counted = Math.max(0, external - Math.max(0, cores - capacity));
  const room = Math.max(0, limit - held);
  const lost = Math.min(counted, room);
  return { capacity, held, lost, free: room - lost };
}

export function buildQueueView({ status, busyCores, cores, now, loadLimit = null, warmingMs, latch = null } = {}) {
  const at = num(now);
  const base = {
    v: 1, at, ok: true, error: null,
    box: { capacity: null, held: null, lost: null, free: null },
    cpu: { busy: null, cores: null, outside: null },
    full: null, stop: null,
    named: [], running: [], waiting: [], cancels: [],
  };
  const s = status && typeof status === 'object' && !Array.isArray(status) ? status : null;
  const machine = obj(s?.machine);
  const coreCount = num(cores) ?? num(machine.cores);
  const busy = num(busyCores) ?? num(machine.busyCores);
  const ours = num(machine.oursCores);
  const outside = num(machine.outsideCores) ?? (busy !== null && ours !== null ? round1(Math.max(0, busy - ours)) : null);
  base.cpu = { busy: busy === null ? null : round1(busy), cores: coreCount, outside };
  if (!s) return { ...base, ok: false, error: 'No reading of the queue was available.' };
  if (s.ok === false) {
    const why = str(s.error).trim();
    return { ...base, ok: false, error: why ? `The queue could not be read: ${why}` : 'The queue could not be read.' };
  }
  const byName = resourcesOf(s);
  const box = obj(byName.get(BOX));
  const capacity = num(box.capacity);
  const held = num(box.held);
  base.box = boxOf(capacity, held, num(box.free), s.machine);
  base.named = [...byName.values()].filter((r) => r.name !== BOX).map((r) => ({
    name: r.name, capacity: num(r.capacity), held: num(r.held),
    holders: arr(r.holders).map((h) => ({ label: nameOf(h), project: str(obj(h).project) || str(obj(h).repo) })),
  })).sort((a, b) => a.name.localeCompare(b.name));
  base.running = runningJobs(s, at);
  base.waiting = waitingJobs(s, byName, at);
  base.cancels = cancelsOf(s);
  // New jobs stopped by the operator: { until, notCovered } while the stop lasts (notCovered: waiting jobs of an older version the stop does not hold).
  const st = obj(s.stop);
  if (num(st.until) !== null && (at === null || st.until > at)) base.stop = { at: num(st.at), until: st.until, notCovered: Math.max(0, Math.floor(num(st.notCovered) ?? 0)) };
  // The machine is the limit: said once above the lists, only while something waits.
  const room = freeCoresOf(s, { loadLimit, busy, now: at, ...(warmingMs !== undefined ? { warmingMs } : {}) });
  const rawFull = room === null ? null : (room < FULL_BELOW_CORES && base.waiting.length > 0);
  const isFull = latch ? latch.update(rawFull) : rawFull === true;
  if (isFull && base.waiting.length > 0 && coreCount !== null && base.cpu.busy !== null) base.full = { text: fullLine(base.cpu) };
  if (byName.size === 0 && !Array.isArray(s.resources)) {
    return { ...base, ok: false, error: 'The queue reading had no slot information.' };
  }
  return base;
}
