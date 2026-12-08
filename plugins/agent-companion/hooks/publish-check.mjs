// Deprecated in 0.36.1: no-op. The UI sign-off note was cut with status_checks (no measured benefit).
// The option `publish_check` is still accepted and ignored. The wiring stays so an old config never errors.
import { passthrough } from './lib/context.mjs';

passthrough();
