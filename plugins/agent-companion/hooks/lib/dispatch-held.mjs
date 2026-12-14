// Where held notices live. Kept apart from notice-gate.mjs so the dispatcher can ask "is anything held for this session?" with one
// directory read, without loading the gate for the prompts that have nothing held (nearly all of them).
import { join } from 'node:path';

const safe = (s) => String(s || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
export const heldRoot = (root) => join(root, 'state', 'held-notices');
export const heldDir = (root, sid) => join(heldRoot(root), safe(sid));
