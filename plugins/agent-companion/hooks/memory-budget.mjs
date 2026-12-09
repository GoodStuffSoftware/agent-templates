// Deprecated in 0.36.1: no-op. The instruction-budget notice and the unreachable-memory warning were cut
// (no measured benefit). The options `memory_budget`, `memory_budget_tokens` and `memory_doctor` are still
// accepted and ignored. `scripts/memory-doctor.mjs` and the instruction-budget check in `scripts/checks.mjs`
// still work when run by hand.
import { passthrough } from './lib/context.mjs';

passthrough();
