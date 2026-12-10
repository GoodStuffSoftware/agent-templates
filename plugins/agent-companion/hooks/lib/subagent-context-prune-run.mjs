// The detached child of schedulePruneContextState() (lib/subagent-context.mjs): sweeps the subagent-context state past its TTL, off the
// hook's decision path. The throttle stamp is already written by the hook that started this process. Not a hook; never prints.
import { pruneContextFiles } from './subagent-context.mjs';

try { pruneContextFiles(); } catch { /* best effort */ }
