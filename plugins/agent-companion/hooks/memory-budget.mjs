// Removed in 0.36.18: no-op. The instruction-budget notice and the unreachable-memory warning were cut in 0.36.1
// (no measured benefit). The option `memory_budget` is gone and an old entry for it is ignored. hooks.json no
// longer calls this file; it stays only so a session that started on an earlier version and still calls it exits
// cleanly. `memory_budget_tokens`, `scripts/memory-doctor.mjs` and the instruction-budget check in
// `scripts/checks.mjs` still work when run by hand.
import { passthrough } from './lib/context.mjs';

passthrough();
