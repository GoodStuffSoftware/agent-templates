// Where held notices live. Kept apart from notice-gate.mjs so the dispatcher can ask "is anything held for this session?" with one
// directory read, without loading the gate for the prompts that have nothing held (nearly all of them).
import { join } from 'node:path';

const safe = (s) => String(s || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
export const heldRoot = (root) => join(root, 'state', 'held-notices');
export const heldDir = (root, sid) => join(heldRoot(root), safe(sid));

/** A file waiting to be handed over: <key>.json or <key>.aN.json. */
export const PENDING_RE = /^(\d{13}-[A-Za-z0-9]+-[a-f0-9]+)(?:\.a(\d+))?\.json$/;
/** A file claimed by a hand-over: <key>.b-<batch>[-<transcript size>-<path hash>].aN.json. */
export const FLIGHT_RE = /^(\d{13}-[A-Za-z0-9]+-[a-f0-9]+)\.b-([a-z0-9]+)(?:-(\d+)-([a-f0-9]+))?\.a(\d+)\.json$/;
/** True when the names hold a pending or an in-flight file. A leftover spill, dropped, .bad or .tmp file is no reason to load the gate. */
export const hasLiveFiles = (names) => names.some((n) => PENDING_RE.test(n) || FLIGHT_RE.test(n));
