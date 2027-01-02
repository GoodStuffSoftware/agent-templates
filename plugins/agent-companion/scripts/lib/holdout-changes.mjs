// When the hold-out settings changed, worked out from the hold-out rows. A change of holdout_rate or holdout_features can move a
// running session to the other side (the hooks work the side out on every call) while its first row keeps the old one, so a trial
// counts a session only up to the first change after its assignment. Nothing here reads files or options. The settings journal is
// no source: it holds a digest of all options, which cannot tell a hold-out change from any other.
import { holdoutFraction, eligibleFeatures } from '../../hooks/lib/holdout.mjs';
import { REGISTRY } from './feature-registry.mjs';

export const FLIP_GROUP_MS = 10 * 60 * 1000; // flips this close together are one change, at the earliest

// How far a row's settings reach: '*' = the saved configuration (every session it governs), or the row's project when the session
// ran with other settings than the saved ones (an environment or per-project setting; the row says persisted: false).
export const holdoutScope = (r) => (r.persisted === false ? `p:${r.project || ''}` : '*');

const recorded = (r) => Number.isFinite(r.rate) && Array.isArray(r.features);

// rows: v2 hold-out rows with _t (ms). now: { rate, features } of the saved configuration when the window ends at the present, else
// null. -> Map(scope -> change times (ms), ascending). Three signs:
//  1. rows that record their settings (rate, features): the first row of a scope that shows different ones marks the change.
//  2. a session's arm differs from its earlier arm.
//  3. rows without settings that the next known saved settings (a later row's, or `now`) contradict: the session's side at that rate
//     is the other one, or its feature is no longer listed. The change is placed just after the last contradicted row.
// A feature the registry no longer holds out is never "no longer listed": retiring one is not a change of the operator's settings.
export function holdoutChanges(rows, now = null, registry = REGISTRY) {
  const live = new Set(eligibleFeatures(registry).map((e) => e.id));
  const key = (s) => `${s.rate} ${[...new Set(s.features)].filter((f) => live.has(f)).sort()}`;
  const contradicts = (r, s) => (live.has(r.feature) && !s.features.includes(r.feature))
    || (holdoutFraction(r.session_id, r.feature) < s.rate) !== (r.arm === 'holdout');
  const sorted = (rows || []).filter((r) => r.session_id && r.feature && Number.isFinite(r._t) && (r.arm === 'holdout' || r.arm === 'control'))
    .sort((a, b) => a._t - b._t);
  const found = new Map(); // scope -> Set of times
  const add = (scope, t) => (found.get(scope) || found.set(scope, new Set()).get(scope)).add(t);

  const last = new Map(); // scope -> last row that recorded its settings
  const arms = new Map(); // feature|session -> last arm seen
  const flipped = new Map(); // scope -> time of the last flip counted
  for (const r of sorted) {
    const scope = holdoutScope(r);
    if (recorded(r)) {
      if (last.has(scope) && key(last.get(scope)) !== key(r)) add(scope, r._t);
      last.set(scope, r);
    }
    const k = `${r.feature}\u0000${r.session_id}`;
    if (arms.has(k) && arms.get(k) !== r.arm && r._t - (flipped.get(scope) ?? -Infinity) > FLIP_GROUP_MS) { add(scope, r._t); flipped.set(scope, r._t); }
    arms.set(k, r.arm);
  }
  // changed since the last row that recorded the saved settings: nothing after that row is known to be from them
  const saved = last.get('*');
  if (now && saved && key(now) !== key(saved)) add('*', saved._t + 1);

  // Sign 3, walking back in time. A later per-project-setting row of the same project that agrees with the old row explains it.
  let nextSaved = null;
  const nextHere = new Map(); // project -> next row that recorded its settings
  const latest = new Map(); // the settings that contradict -> time of the last contradicted row
  for (let i = sorted.length - 1; i >= 0; i--) {
    const r = sorted[i];
    if (recorded(r)) {
      nextHere.set(r.project || '', r);
      if (holdoutScope(r) === '*') nextSaved = r;
      continue;
    }
    const known = nextSaved || now;
    const own = nextHere.get(r.project || '');
    if (!known || !contradicts(r, known) || (own?.persisted === false && !contradicts(r, own))) continue;
    if (!latest.has(key(known))) latest.set(key(known), r._t);
  }
  for (const t of latest.values()) add('*', t + 1);

  return new Map([...found].map(([scope, times]) => [scope, [...times].sort((a, b) => a - b)]));
}

// The first change after the assignment row `row`, in its scope, or Infinity.
export const holdoutUntil = (row, changes) => (row && changes?.get(holdoutScope(row))?.find((t) => t > row._t)) ?? Infinity;
