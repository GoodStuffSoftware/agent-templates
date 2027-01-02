// When the hold-out settings changed, worked out from the hold-out rows. A change of holdout_rate or holdout_features can move a
// running session to the other side (the hooks work the side out on every call) while its first row keeps the old one, so a trial
// counts a session only up to the first change after its assignment. Nothing here reads files or options.
import { holdoutFraction, listHash } from '../../hooks/lib/holdout.mjs';

export const FLIP_GROUP_MS = 10 * 60 * 1000; // flips this close together are one change, at the earliest

const key = (rate, hash) => `${rate}\u0000${hash}`;

// rows: v2 hold-out rows with _t (ms). now: { rate, features } in force when the ledger runs, or null when not known.
// -> change times (ms), ascending. Three signs, in the order they are trusted:
//  1. rows that record their settings (rate, list_hash): the first row showing different ones marks the change.
//  2. a session's arm differs from its earlier arm.
//  3. rows without settings that the next known settings (a later row's, or `now`) contradict: the session's side at that rate is the
//     other one, or its feature is no longer listed. The change is placed just after the last contradicted row, so nothing later counts.
export function holdoutChangeTimes(rows, now = null) {
  const sorted = (rows || []).filter((r) => r.session_id && r.feature && Number.isFinite(r._t) && (r.arm === 'holdout' || r.arm === 'control'))
    .sort((a, b) => a._t - b._t);
  const times = [];
  const flips = [];
  const arms = new Map(); // feature|session -> last arm seen
  let bare = []; // rows without settings since the last row that had them
  let last = null; // the last row that recorded its settings
  const check = (known) => {
    const listed = known.features ? new Set(known.features) : null;
    let t = -Infinity;
    for (const r of bare) {
      const gone = listed && !listed.has(r.feature);
      const moved = Number.isFinite(known.rate) && (holdoutFraction(r.session_id, r.feature) < known.rate) !== (r.arm === 'holdout');
      if (gone || moved) t = Math.max(t, r._t);
    }
    if (t > -Infinity) times.push(t + 1);
  };
  for (const r of sorted) {
    const k = `${r.feature}\u0000${r.session_id}`;
    if (arms.has(k) && arms.get(k) !== r.arm) flips.push(r._t);
    arms.set(k, r.arm);
    if (Number.isFinite(r.rate) && r.list_hash) {
      if (!last) check({ rate: r.rate }); // the list is a hash in a row: only the rate can be checked against older rows
      else if (key(r.rate, r.list_hash) !== key(last.rate, last.list_hash)) times.push(r._t);
      last = r; bare = [];
    } else bare.push(r);
  }
  if (now) {
    if (last && key(now.rate, listHash(now.features)) !== key(last.rate, last.list_hash)) {
      // changed since the last row that recorded them: nothing after that row is known to be from the old settings
      times.push(last._t + 1);
    }
    check(now);
  }
  let group = -Infinity;
  for (const t of flips) if (t - group > FLIP_GROUP_MS) { times.push(t); group = t; }
  return [...new Set(times)].sort((a, b) => a - b);
}

// The first change after an assignment at `at`, or Infinity.
export const holdoutUntil = (at, changes) => (changes || []).find((t) => t > at) ?? Infinity;
