// Pure rules for hooks/mcp-failure.mjs: decide whether a failed mcp__ tool call looks like a
// down or disconnected server, and what to tell the agent. No I/O except pruneOld.
import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_IGNORE = ['ccd_*', 'claude-in-chrome', 'Claude_in_Chrome', 'Claude_Browser', 'computer-use', 'scheduled-tasks'];
export const DEFAULT_EXTRA_HINTS = {};

const AUTH_RE = /needs?[_ ]?auth|authenticat|unauthori[sz]ed|\b401\b|\b403\b|oauth|\/mcp\b|sign[- ]?in|token (has )?expired|invalid[_ ]token/i;
const CONNECTION_RE = /not connected|connection (closed|refused|reset|lost)|CONNECTION_CLOSED|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|Error POSTing to endpoint|Streamable HTTP error|SSE (error|stream disconnected)|transport (closed|error)|server (isn'?t|is not) responding|server (disconnected|not running|unavailable)|failed to connect|MCP error -3200[01]|\b(?:HTTP\/?[\d.]*|status(?: code)?|code|error)\s*[:=]?\s*(?:502|503|504|521|522|523|530)\b|\b(?:502|503|504|521|522|523|530)\s+(?:Bad gateway|Service Unavailable|Gateway Time-?out)|Error POSTing[^\n]{0,200}?\b(?:502|503|504|521|522|523|530)\b|Bad gateway|Service Unavailable|Cloudflare Tunnel error/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The server name: the payload's mcp_server.name, else the middle of mcp__<server>__<tool>.
export function serverOf(p) {
  const n = p && p.mcp_server && typeof p.mcp_server === 'object' ? p.mcp_server.name : null;
  if (typeof n === 'string' && n) return n;
  const m = /^mcp__(.+?)__[^_].*$/.exec(String((p && p.tool_name) || ''));
  return m ? m[1] : '';
}

export function displayName(server) {
  const s = String(server || '');
  const bare = s.replace(/^claude[_ ]ai[_ ]/i, '');
  if (UUID_RE.test(bare)) return `connector ${bare.slice(0, 8)} (search for it by a tool name; the UUID will not match)`;
  return s;
}

function globToRe(g) {
  return new RegExp('^' + String(g).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
}

export function ignored(server, ignore = DEFAULT_IGNORE) {
  const s = String(server || '');
  const bare = s.replace(/^plugin_[^_]+_/, '');
  return ignore.some((g) => { const re = globToRe(g); return re.test(s) || re.test(bare); });
}

// First match wins: interrupt, hook denial, ignored server, auth, connection, other.
export function classify(p, { ignore = DEFAULT_IGNORE } = {}) {
  if (p && p.is_interrupt === true) return 'silent-interrupt';
  const err = String((p && p.error) ?? '');
  if (/^\s*PreToolUse:/.test(err) || /hook error/i.test(err)) return 'silent-hook';
  if (ignored(serverOf(p), ignore)) return 'silent-ignored';
  if (AUTH_RE.test(err)) return 'auth';
  if (CONNECTION_RE.test(err)) return 'connection';
  return 'other';
}

// state: { groups: { key: lastToldMs }, agents: { agentKey: [toldMs...] } }. Never mutates the input.
export function decide({ state, key, agentKey, nowMs, cooldownMs = 30 * 60000, hourCap = 3 }) {
  const st = { groups: { ...(state && state.groups) }, agents: { ...(state && state.agents) } };
  const last = st.groups[key];
  if (typeof last === 'number' && nowMs - last < cooldownMs) return { tell: false, state: st };
  const recent = (Array.isArray(st.agents[agentKey]) ? st.agents[agentKey] : []).filter((t) => nowMs - t < 3600000);
  st.agents[agentKey] = recent;
  if (recent.length >= hourCap) return { tell: false, state: st };
  st.groups[key] = nowMs;
  st.agents[agentKey] = [...recent, nowMs];
  return { tell: true, state: st };
}

function oneLine(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}...` : t;
}

export function noticeText({ server, error, subagent, extraHint = '' }) {
  const head = `[agent-companion] MCP server \`${displayName(server)}\` looks down (${oneLine(error, 80)}). Before giving up`;
  const body = subagent
    ? `: (1) ToolSearch with the server's name re-dials it, then retry once; (2) still down: use a connected server that serves the same thing; (3) otherwise put the server name and its status in your report to your lead (SendMessage only if it blocks the whole task) and carry on with what you can.`
    : ` or hand-rolling another route: (1) ToolSearch with the server's name re-dials it; (2) call mcp__ccd_connectors__session_connectors_status, then reconnect_session_connector for each failed one, end the turn and re-check; (3) still down: use a connected server that serves the same thing; (4) otherwise tell the operator the server name and its status. A server that needs sign-in is the operator's: do not raise it.`;
  return `${head}${body}${extraHint ? ` ${extraHint}` : ''}`;
}

export function extraHintFor(server, map = DEFAULT_EXTRA_HINTS) {
  for (const [pat, text] of Object.entries(map || {})) {
    try { if (new RegExp(pat, 'i').test(String(server))) return String(text); } catch { /* bad pattern: skip */ }
  }
  return '';
}

// Delete files older than 2 days in dir, at most 20 per call. Fail open.
export function pruneOld(dir, nowMs, { maxAgeMs = 2 * 86400000, max = 20 } = {}) {
  let n = 0;
  try {
    for (const f of readdirSync(dir)) {
      if (n >= max) break;
      try {
        const full = join(dir, f);
        if (nowMs - statSync(full).mtimeMs > maxAgeMs) { unlinkSync(full); n += 1; }
      } catch { /* skip */ }
    }
  } catch { /* no dir */ }
  return n;
}
