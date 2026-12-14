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
    if (!(name in fresh) || !readFewer(name, stored[name], fresh[name])) continue;
    const old = sourcesOf(name, stored[name]);
    const now = isObj(fresh[name]) && !fresh[name].gap ? sourcesOf(name, fresh[name]) : { read: 0 };
    fresh[name] = stored[name];
    const entry = { part: `efficiency.${name}`, figure: spec.figure, gone: old ? old.read - (now ? now.read : 0) : null, of: old ? old.read : null, storedAt: storedDate(priorRes, stored[name]) };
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
  return `${e.figure} kept: ${gone}, ${date}${ver}`;
}

/** The line text for the day's report: '' when nothing was kept. */
export function keptText(list) {
  return Array.isArray(list) && list.length ? list.map(keptWords).join('; ') : '';
}
