// Reader side of the prompt-cache bridge (item 28). hooks/prompt-cache-bridge.mjs (a hooks module) writes
// <state root>/prompt-cache-<session>.json from the engine's own promptCache state; keep-warm reads it here.
// Every reader fails open: a missing, unreadable, stale, foreign or malformed file is null, and keep-warm then
// behaves as before (fixed 55-minute wakeup). Never throws.

import { join } from 'node:path';
import { readFileSync, appendFileSync, writeFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { stateRootPath } from './context.mjs';

// Local choices (not engine values): a bridge record older than this is ignored, and a ping with more than
// this left on the cache is "early" (it renewed a cache that was not close to expiring).
export const BRIDGE_STALE_MS = 2 * 3600_000;
export const EARLY_MS = 15 * 60_000;
export const ARM_MARGIN_S = 300; // arm this long before expiry (the fixed timer's 5 min margin)
export const ARM_MIN_S = 600; // the poll guard's line: a shorter wakeup reads as a poll
export const ARM_MAX_S = 3300; // the fixed 55 minutes
export const TELEMETRY_FILE = 'prompt-cache-keep-warm.jsonl';
export const TELEMETRY_MAX_LINES = 500;

const safe = (s) => String(s || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
export const bridgeFile = (sid, root = stateRootPath()) => join(root, `prompt-cache-${safe(sid)}.json`);

/** The engine's cache state for this session, or null. */
export function readCacheState(sessionId, { now = Date.now(), root } = {}) {
  try {
    if (!sessionId) return null;
    const r = JSON.parse(readFileSync(bridgeFile(sessionId, root), 'utf8').replace(/^﻿/, ''));
    if (!r || typeof r !== 'object' || r.v !== 1 || r.sid !== String(sessionId)) return null;
    if (r.ttl !== '5m' && r.ttl !== '1h') return null;
    if (!Number.isFinite(r.at) || now - r.at > BRIDGE_STALE_MS || r.at - now > 60_000) return null;
    const expiresAt = Number.isFinite(r.expiresAt) ? r.expiresAt : null;
    return {
      ttl: r.ttl,
      expiresAt,
      warm: expiresAt !== null && expiresAt > now,
      msLeft: expiresAt !== null ? expiresAt - now : null,
      lastMissCauses: Array.isArray(r.lastMissCauses) ? r.lastMissCauses : null,
      recacheTokens: Number.isFinite(r.recacheTokens) ? r.recacheTokens : null,
      at: r.at,
    };
  } catch { return null; }
}

/**
 * Seconds until a wakeup armed now should fire, from the reported expiry; null = do not arm (5-minute cache).
 * No state, no expiry or an expiry already past (the next request renews it) = the fixed 55 minutes.
 */
export function armDelaySeconds(state, now = Date.now()) {
  try {
    if (!state) return ARM_MAX_S;
    if (state.ttl === '5m') return null;
    if (!Number.isFinite(state.expiresAt) || state.expiresAt <= now) return ARM_MAX_S;
    const s = Math.floor((state.expiresAt - now) / 1000) - ARM_MARGIN_S;
    return Math.min(ARM_MAX_S, Math.max(ARM_MIN_S, s));
  } catch { return ARM_MAX_S; }
}

/** How a ping landed against the reported expiry: 'late' | 'early' | 'on-time', or null without a reading. */
export function pingTiming(state, now = Date.now()) {
  try {
    if (!state || !Number.isFinite(state.expiresAt)) return null;
    if (state.expiresAt <= now) return 'late';
    return state.expiresAt - now > EARLY_MS ? 'early' : 'on-time';
  } catch { return null; }
}

/** One bounded telemetry line: { at, sid, kind: 'arm'|'ping'|'skip-5m', src, delayS, timing, ttl, msLeft, recacheTokens, causes }. */
export function recordKeepWarm(sessionId, kind, extra = {}, { now = Date.now(), root = stateRootPath() } = {}) {
  try {
    const f = join(root, TELEMETRY_FILE);
    appendFileSync(f, `${JSON.stringify({ at: now, sid: sessionId, kind, ...extra })}\n`);
    const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean);
    if (lines.length > TELEMETRY_MAX_LINES + 50) writeFileSync(f, `${lines.slice(-TELEMETRY_MAX_LINES).join('\n')}\n`);
  } catch { /* telemetry is best effort */ }
}

/** Remove per-session bridge files untouched for longer than maxAgeMs. */
export function prunePromptCacheFiles(maxAgeMs, { now = Date.now(), root = stateRootPath() } = {}) {
  try {
    for (const n of readdirSync(root)) {
      if (!/^prompt-cache-.+\.json$/.test(n)) continue;
      const f = join(root, n);
      try { if (now - statSync(f).mtimeMs > maxAgeMs) rmSync(f, { force: true }); } catch { /* best effort */ }
    }
  } catch { /* best effort */ }
}
