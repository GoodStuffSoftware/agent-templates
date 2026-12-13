// Removed in 0.36.18: no-op. The UI sign-off note was cut in 0.36.1 with the other status checks (no measured
// benefit). The option `publish_check` is gone and an old entry for it is ignored. hooks.json no longer calls this
// file; it stays only so a session that started on an earlier version and still calls it exits cleanly.
import { passthrough } from './lib/context.mjs';

passthrough();
