// Which scout signal kinds are reported once a week instead of every day (option `scout_weekly_kinds`).
//
// A weekly kind is still detected on every run (and still reaches the decision register's triggers). It is only left out of the
// daily report until the weekly run, which carries what was held. Kinds that guard spend, security, backups or data loss are not
// on the default list.

export const WEEKLY_KINDS_DEFAULT = 'budget_notices,cli_release_available,model_tier_data_changed,oss_watch,project_agent_drift,session_churn,teammates_probe_suggested';

// A kind that is signalled once, when something changes: kept until the weekly run even when later runs do not repeat it. Every
// other kind describes a condition, so the weekly run reports it only if it still holds.
const ONE_SHOT = new Set(['model_tier_data_changed', 'teammates_probe_suggested']);

// Daily runs drift by a few hours: a run 6.5 days after the last weekly one counts as the next.
const WEEKLY_MS = 6.5 * 86400000;

export function weeklyKinds(value) {
  return new Set(String(value ?? '').split(/[,;\s]+/).map((k) => k.trim()).filter((k) => k && k !== 'none'));
}

// signals: this run's. held: { kind: [signal] } from the last run. weeklyAt: ISO time of the last weekly report, or undefined.
// Returns { signals, heldKinds, next: { weeklyAt, weeklyHeld } }. `heldKinds` are the kinds this run withheld, for the delta state.
export function applyCadence({ signals, kinds, held = {}, weeklyAt, nowMs }) {
  const last = Date.parse(weeklyAt ?? '');
  const due = !Number.isFinite(last) || nowMs - last >= WEEKLY_MS;
  const fresh = {};
  for (const s of signals) if (kinds.has(s.kind)) (fresh[s.kind] ||= []).push(s);
  const kept = {};
  for (const [kind, list] of Object.entries(held || {})) {
    if (kinds.has(kind) && ONE_SHOT.has(kind) && Array.isArray(list)) kept[kind] = list;
  }
  Object.assign(kept, fresh);
  const daily = signals.filter((s) => !kinds.has(s.kind));
  if (due) {
    return { signals: [...daily, ...Object.values(kept).flat()], heldKinds: [], next: { weeklyAt: new Date(nowMs).toISOString(), weeklyHeld: {} } };
  }
  return { signals: daily, heldKinds: [...kinds], next: { weeklyAt, weeklyHeld: kept } };
}
