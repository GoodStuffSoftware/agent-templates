// usage/keep.mjs: a recompute of a usage day never replaces a stored value with one worked out from FEWER source files.
//
// Each efficiency part that rests on sources which can shrink or vanish later (lead transcripts, git repositories, spawn telemetry rows,
// handoff log rows, the account history) is counted: how many sources the value could read. The count is stored with the part
// (`sources: { read, total, at }`). A new reading with a lower count keeps the stored part; the other parts still refresh. The same count
// is worked out from what an older stored day holds (its `unreadable` count, its repository list, ...), so days stored before the count
// existed are protected too.

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fin = (v) => (Number.isFinite(v) ? v : null);

const usable = (b) => isObj(b) && !b.gap && b.deferred !== true;

/**
 * A part the run's time did not reach is stored as a placeholder ({ deferred: true, gap, stored }); `stored` is the block the day held before,
 * so the later reading that completes the part is compared with that figure and not with the placeholder. Returns the block that counts as stored.
 */
export function storedOf(b) {
  return isObj(b) && b.deferred === true && isObj(b.stored) ? b.stored : b;
}

/** The placeholder for a part this run did not reach: it carries the usable block the day held before (a placeholder's own carried block counts). */
export function carryStored(fresh, priorBlock) {
  if (!isObj(fresh) || fresh.deferred !== true) return fresh;
  const held = storedOf(priorBlock);
  return usable(held) ? { ...fresh, stored: held } : fresh;
}

/** Per part: the words for the figure and how to count the sources a stored block rests on ({ read, total } or null when it cannot tell). */
export const KEEP_PARTS = {
  compactions: {
    figure: 'lead compaction counts',
    count(b) {
      const total = fin(b.leadSessions);
      if (total === null) return null;
      return { read: Math.max(0, total - (fin(b.unreadable) || 0)), total };
    },
  },
  landings: {
    figure: 'landings per repository',
    count(b) {
      if (!Array.isArray(b.repos)) return null;
      return { read: b.repos.filter((r) => isObj(r) && Number.isFinite(r.landings)).length, total: b.repos.length };
    },
  },
  opus: {
    figure: 'opus share figures',
    count(b) {
      const total = fin(b.opusSpawns);
      if (total === null) return null;
      return { read: Math.max(0, total - (fin(b.spawnsWithoutGuardRow) || 0)), total };
    },
  },
  handoff: {
    figure: 'handoff counts',
    count(b) { const n = fin(b.rows); return n === null ? null : { read: n, total: n }; },
  },
  accounts: {
    figure: 'per-account units',
    count(b) {
      if (b.single === true) return { read: 0, total: 0 };
      if (!Array.isArray(b.rows)) return null;
      const n = b.rows.filter((r) => isObj(r) && r.account !== 'unknown' && r.account !== 'unattributed').length;
      return { read: n, total: b.rows.length };
    },
  },
};

/** The sources a stored part rests on: its stored count, else one worked out from what it holds; null when it cannot tell. */
export function sourcesOf(name, block) {
  if (!usable(block)) return null;
  if (isObj(block.sources) && Number.isFinite(block.sources.read)) return { read: block.sources.read, total: fin(block.sources.total) };
  const spec = KEEP_PARTS[name];
  return spec ? spec.count(block) : null;
}

/** Does the new reading of a part rest on fewer sources than the stored one? A deferred reading says nothing (the run's time ran out). */
export function readFewer(name, stored, fresh) {
  if (!usable(stored)) return false;
  if (isObj(fresh) && fresh.deferred === true) return false;
  const old = sourcesOf(name, stored);
  const now = isObj(fresh) && !fresh.gap ? sourcesOf(name, fresh) : { read: 0, total: 0 };
  if (old === null) {
    // the stored result cannot tell: a new reading with a gap or an unreadable source where the stored one had none counts as fewer
    return !isObj(fresh) || !!fresh.gap || (fresh.unreadable > 0 && !(stored.unreadable > 0));
  }
  if (now === null) return false;
  return now.read < old.read;
}

/** Stamp the count into a part that was freshly read (never into a stored part carried over as it was). */
export function stampSources(name, block, nowT) {
  if (!usable(block) || isObj(block.sources)) return block;
  const c = sourcesOf(name, block);
  return c ? { ...block, sources: { read: c.read, total: c.total, at: new Date(nowT).toISOString().slice(0, 10) } } : block;
}

const dayOf = (iso) => (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : null);

/** The date a stored value was worked out: its stamp, else the day's own marks and history; null when nothing says. */
export function storedDate(prior, block) {
  const own = isObj(block) && isObj(block.sources) ? dayOf(block.sources.at) : null;
  if (own) return own;
  const h = prior && Array.isArray(prior.valueHistory) ? prior.valueHistory.filter(isObj).map((e) => dayOf(e.at)).filter(Boolean) : [];
  return (prior && prior.incomplete && dayOf(prior.incomplete.checkedAt)) || (h.length ? h[h.length - 1] : null);
}

/**
 * Compare each part of `fresh` (the new efficiency block) with the stored one and put the stored part back where the new reading rests on
 * fewer sources. Mutates `fresh`; returns the list of kept parts [{ part, figure, gone, of, storedAt, storedRunner? }] (empty when none).
 */
export function keepFewer(fresh, priorRes, { runner } = {}) {
  const out = [];
  const stored = priorRes && isObj(priorRes.efficiency) ? priorRes.efficiency : null;
  if (!stored || !isObj(fresh)) return out;
  for (const [name, spec] of Object.entries(KEEP_PARTS)) {
    const held = storedOf(stored[name]);
    if (!(name in fresh) || !readFewer(name, held, fresh[name])) continue;
    const old = sourcesOf(name, held);
    const now = isObj(fresh[name]) && !fresh[name].gap ? sourcesOf(name, fresh[name]) : { read: 0 };
    fresh[name] = held;
    const entry = { part: `efficiency.${name}`, figure: spec.figure, gone: old ? old.read - (now ? now.read : 0) : null, of: old ? old.read : null, storedAt: storedDate(priorRes, held) };
    if (Number.isInteger(priorRes.runnerVersion) && priorRes.runnerVersion !== runner) entry.storedRunner = priorRes.runnerVersion;
    out.push(entry);
  }
  return out;
}

/** One entry as words. */
export function keptWords(e) {
  const gone = e.of !== null ? `${e.gone} of ${e.of} source files are gone` : 'source files are gone';
  const date = e.storedAt ? `stored value of ${e.storedAt}` : 'stored value';
  const ver = e.storedRunner ? ` (runner version ${e.storedRunner})` : '';
  return `${e.figure} kept: ${gone}, ${date}${ver}; deleting that day's stored file rebuilds it from the files that are left, and the kept figure is lost`;
}

/** The line text for the day's report: '' when nothing was kept. */
export function keptText(list) {
  return Array.isArray(list) && list.length ? list.map(keptWords).join('; ') : '';
}

// ------------------------------------------------------------------ scenarios --
//
// A scenario whose metric reads something besides the day's stored facts rests on sources that can shrink or vanish: the scheduled-run records
// and pin files (source 'routines'), the spawn telemetry rows (source 'spawns'), the checkup history record (source 'history'). Its entry carries
// `sources: { read, total, at }`. A new reading with a lower count leaves the stored entry in place WHOLE (value, comparisons with the trailing
// days, flags), so nothing in the day mixes stored and new figures; regressions and the gap list are worked out from what stays.
// The plan meter file (source 'plan-meter') is only ever appended to and needs none.

/** The metric sources whose scenarios are counted. */
export const SCENARIO_KINDS = new Set(['routines', 'spawns', 'history']);

const currentOf = (e) => {
  if (!isObj(e)) return null;
  const c = Array.isArray(e.comparisons) ? e.comparisons.find((x) => isObj(x) && isObj(x.current)) : null;
  return c ? c.current : null;
};
const hasValue = (e) => { const c = currentOf(e); return !!c && Number.isFinite(c.value); };

/** The sources the day's figure of a scenario entry rests on (a count worked out from what it holds), or null when it cannot tell. */
function countOf(kind, entry, { histPresent = null } = {}) {
  if (kind === 'history') {
    if (histPresent === true) return null; // the record is there: nothing is missing
    return { read: hasValue(entry) ? 1 : 0, total: 1 };
  }
  const c = currentOf(entry);
  if (!c || !hasValue(entry)) return { read: 0, total: 0 };
  const d = isObj(c.detail) ? c.detail : {};
  if (entry.metric === 'routine.modelDrift') return { read: fin(d.pinnedFires) ?? fin(c.sample) ?? 0, total: fin(d.fires) ?? fin(c.sample) ?? 0 };
  if (entry.metric === 'routine.missedRuns') {
    const seen = isObj(d.tasks) ? Object.values(d.tasks).reduce((a, t) => a + ((isObj(t) && fin(t.seen)) || 0), 0) : 0;
    return { read: seen, total: seen };
  }
  const n = fin(c.sample) ?? 0;
  return { read: n, total: n };
}

/** The sources a stored scenario entry rests on: its stored count, else one worked out from what it holds. */
export function scenarioSourcesOf(kind, entry, { histWas = null } = {}) {
  if (!isObj(entry) || entry.skipped) return null;
  if (isObj(entry.sources) && Number.isFinite(entry.sources.read)) return { read: entry.sources.read, total: fin(entry.sources.total) };
  if (kind === 'history') return { read: histWas === false ? 0 : hasValue(entry) ? 1 : 0, total: 1 };
  return countOf(kind, entry);
}

const tasksOf = (e) => { const c = currentOf(e); return c && isObj(c.detail) && isObj(c.detail.tasks) ? Object.keys(c.detail.tasks).sort().join('\n') : ''; };

/**
 * After the scenarios of a day are worked out: stamp each counted entry with its sources, and put the stored entry back where the new reading
 * rests on fewer. Mutates `scenarios` (the array of entries); returns the kept list [{ part, figure, gone, of, storedAt, storedRunner? }].
 * `kinds` maps a scenario id to its metric's source; `same` says the stored scenario was worked out under the same scenario definition and environment
 * (a changed definition is a different figure, not a smaller reading; changed facts of the day are not a reason to give up a stored reading); `histPresent` says the checkup history record is there.
 */
export function keepScenarios(scenarios, priorRes, { kinds, same, histPresent, nowT, runner } = {}) {
  const out = [];
  if (!Array.isArray(scenarios)) return out;
  const stored = priorRes && Array.isArray(priorRes.scenarios) ? priorRes.scenarios : [];
  const histWas = priorRes && isObj(priorRes.inputs) && 'history' in priorRes.inputs ? priorRes.inputs.history !== null : null;
  const at = new Date(nowT).toISOString().slice(0, 10);
  scenarios.forEach((e, i) => {
    const kind = kinds && kinds.get(e.id);
    if (!SCENARIO_KINDS.has(kind) || !isObj(e) || e.skipped) return;
    const old = stored.find((s) => isObj(s) && s.id === e.id && s.metric === e.metric);
    const now = countOf(kind, e, { histPresent });
    const oldN = old ? scenarioSourcesOf(kind, old, { histWas }) : null;
    // missed runs: only comparable while the same tasks are watched (a changed watch list is a different figure)
    const comparable = e.metric !== 'routine.missedRuns' || tasksOf(e) === tasksOf(old);
    // Before runner 5 a scheduled run was counted once per copy of its record, so a smaller count is not a smaller reading:
    // such a stored entry stays only when the new reading has no records at all, and stays marked so a later runner does not take it for genuine.
    const inflated = kind === 'routines' && !!old && (old.countedCopies === true || (Number.isInteger(priorRes.runnerVersion) && priorRes.runnerVersion < 5));
    const countedCopies = inflated && now !== null && now.read > 0;
    const fewer = oldN !== null && now !== null && same(e.id) && comparable && !countedCopies && now.read < oldN.read;
    if (fewer) {
      scenarios[i] = inflated ? { ...old, countedCopies: true } : old;
      out.push({
        part: `scenarios[${e.id}]`, figure: `scenario ${e.id}`, gone: oldN.read - now.read, of: oldN.read, storedAt: storedDate(priorRes, old), ...(Number.isInteger(priorRes.runnerVersion) && priorRes.runnerVersion !== runner ? { storedRunner: priorRes.runnerVersion } : {}),
      });
    } else if (now !== null && now.read > 0 && !isObj(e.sources)) {
      scenarios[i] = { ...e, sources: { read: now.read, total: now.total, at } };
    }
  });
  return out;
}
