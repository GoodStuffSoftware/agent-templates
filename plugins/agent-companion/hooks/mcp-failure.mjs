// Removed in 0.36.18: no-op. The MCP-failure reconnect hint was cut (169 failures recorded, no session told: no
// measured benefit). The options `mcp_failure_hint`, `mcp_failure_cooldown_min`, `mcp_failure_ignore_servers`
// and `mcp_failure_extra_hints` are still accepted and ignored. This file stays only so a session that started on
// an earlier version and still calls it exits cleanly with no output.
import { passthrough } from './lib/context.mjs';

passthrough();
