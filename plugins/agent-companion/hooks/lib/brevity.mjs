// Feature: the reporting contract injected into every spawn brief, plus the
// operator's on/off/per-agent switches that control it.
//
// This module is PURE FUNCTIONS AND CONFIG I/O — it is NOT a second
// PreToolUse hook on ^Agent$. hooks/spawn-guard.mjs already owns the single
// PreToolUse response for that matcher (it fills in a blank `model` from the
// routing table, then appends the memory brief/nudge into that SAME
// updatedInput). A second hook on the same matcher returning its own
// updatedInput would silently clobber spawn-guard's — exactly one
// PreToolUse response wins per tool call, the other's updatedInput is simply
// dropped, and a live cost-control feature goes quiet with no error anywhere.
// That is the same failure lib/memory-brief.mjs's own banner documents as its
// reason to be pure functions rather than a hook, and the same fix applies
// here: spawn-guard.mjs calls buildContract() and merges the text into the
// updatedInput it is already building.
//
// Precedence is BIDIRECTIONAL by design, and that is the operator's headline
// requirement, not an incidental detail: a per-agent 'on' wins over a global
// 'off', and a per-agent 'off' wins over a global 'on'. "Brevity everywhere
// except the one agent type that still needs to narrate" (or its mirror,
// "brevity nowhere except this one noisy type") cannot be expressed by a
// switch where the global setting can only ever mute — so the per-agent
// entry is checked FIRST and short-circuits the rest of the chain in both
// directions, before the global override, before the plugin option default.
//
// Every read fails open to the plugin option default: a missing config file,
// an unparseable one, or one with the wrong shape (wrong types, unknown
// fields, not an object at all) all resolve exactly as if no file existed —
// never a throw. The contract defaults to ON (opt('brevity', true)), so
// failing open here means MORE brevity is asked for, not less, which is the
// safe direction for a feature whose entire purpose is capping what a
// subagent is allowed to say back to its caller.

import { writeFileSync, mkdirSync, readdirSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, opt, readJson, stateDir } from './context.mjs';

export const CONTRACT_MARKER = '[agent-companion: reporting contract]';
export const PEER_MARKER = '[agent-companion: peer brevity]';

// Verbatim text — paid for on every single spawn it applies to, so the
// wording stays exactly as specified and is not reassembled or paraphrased
// at call sites. See hooks/subagent-brevity.mjs for the other half of the
// contract: the marker text below is also what that hook checks for to
// decide whether the PreToolUse rewrite already landed.
const CONTRACT_BODY = [
  CONTRACT_MARKER,
  'Your final message (max ~300 tokens) is all your caller reads.',
  '- Open with STATUS: done | blocked | partial.',
  '- BLOCKERS next, in full: what is blocked, what you tried, what you need.',
  '- Then the outcome: files changed, key commands, results as facts.',
  '- Omit narration, resolved dead ends, tool recaps, brief restatements, what you chose not to do.',
  '- Detail beyond that: write <task>-detail.md (or .json/.csv), put its path here; never name a file report/summary/findings/analysis*.md.',
  '- No interim notices for planned background waits; only blockers and the final message wake the lead.',
  '- A hook will tell you when to hand off, and how.',
  '- A reusable rule learned: one `LESSON: <rule>` line.',
  'To other agents: a decision or fact, one screen max.',
  '[end contract]',
].join('\n');

// The peer-brevity sentence also appears inside CONTRACT_BODY above, so the
// two blocks are never both emitted for the same spawn — buildContract()
// below returns one or the other, never both.
const PEER_LINE = `${PEER_MARKER} Messages to other agents are a decision or a fact — one screen at most, no recap of context they already have.`;

// USER-AUTHORED config, not derived state — lives under configDir() (see
// context.mjs), which survives a plugin uninstall and is never treated as
// "safe to delete to reset history" the way telemetry/state are.
export function brevityConfigPath() {
  return join(configDir(), 'brevity.json');
}

function normalizeGlobal(v) {
  return v === 'on' || v === 'off' ? v : null;
}

// Keeps only string keys mapped to the literal 'on'/'off' — anything else
// (a number, a boolean, a typo'd value) is dropped rather than trusted, so a
// hand-edited config with a mistake in it degrades to "no override" for that
// entry instead of doing something unexpected.
function normalizeAgents(v) {
  const out = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [key, val] of Object.entries(v)) {
      if (typeof key === 'string' && key && (val === 'on' || val === 'off')) out[key] = val;
    }
  }
  return out;
}

// Never throws: readJson() already falls back on a missing/unparseable file,
// and normalizeGlobal/normalizeAgents fall back on a wrong-shaped one (a
// string, a number, an array, or an object with the wrong field types).
export function readBrevityConfig() {
  const raw = readJson(brevityConfigPath(), {});
  const obj = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  return {
    version: 1,
    global: normalizeGlobal(obj.global),
    agents: normalizeAgents(obj.agents),
  };
}

// Returns false rather than throwing on an unwritable config directory, so
// the CLI can report the failure instead of crashing.
export function writeBrevityConfig(cfg) {
  try {
    const safe = {
      version: 1,
      global: normalizeGlobal(cfg?.global),
      agents: normalizeAgents(cfg?.agents),
    };
    writeFileSync(brevityConfigPath(), `${JSON.stringify(safe, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

// The decision for one spawn. subagentType may be null/undefined (main
// thread has no per-agent entry to match). Agent-key matching is
// case-insensitive against the stored config keys, not against a
// canonicalised list — the operator's file can spell an agent type however
// the spawn actually spells it.
export function resolveBrevity(subagentType) {
  const cfg = readBrevityConfig();
  const key = subagentType ? String(subagentType).toLowerCase() : '';

  if (key) {
    for (const [agentKey, val] of Object.entries(cfg.agents)) {
      if (agentKey.toLowerCase() === key) {
        return { on: val === 'on', source: 'agent', agent: agentKey };
      }
    }
  }

  if (cfg.global === 'on' || cfg.global === 'off') {
    return { on: cfg.global === 'on', source: 'file', agent: null };
  }

  return { on: opt('brevity', true), source: 'option', agent: null };
}

// The text to append to a spawn brief. '' means nothing to add — callers
// (spawn-guard.mjs's withBrief(), subagent-brevity.mjs) must not append an
// empty string, though doing so would be harmless.
export function buildContract(subagentType) {
  const { on } = resolveBrevity(subagentType);
  if (on) return `\n\n${CONTRACT_BODY}`;
  if (opt('brevity_peer', true)) return `\n\n${PEER_LINE}`;
  return '';
}

// --- spawn-guard -> SubagentStart handoff ------------------------------------
// The SubagentStart payload carries NO prompt (session fields, agent_id and
// agent_type only), so subagent-brevity.mjs can never see whether the
// PreToolUse rewrite already appended the contract: a marker check on
// agent_prompt never matches, and the contract was delivered twice on every
// spawn where the rewrite landed (measured 2026-10-06: about 71% of spawns).
// So spawn-guard leaves one small file per spawn it appended the contract (or
// the peer line) to, and the SubagentStart hook removes one file per start for
// its session. One file per record, never a shared list: creating and
// unlinking are each atomic, so no lock is needed, which matters because the
// spawn guard runs on every spawn and must not load the lock helper (the hook
// path budget, tests/premium-window-lock.test.mjs). A record older than
// CONTRACT_PENDING_MS is dead and ignored: a spawn the harness then rejected,
// or whose rewrite another hook overwrote, must not suppress a later spawn's
// self-heal for long.
export const CONTRACT_PENDING_MS = 3 * 60 * 1000;

function pendingDir() {
  return join(stateDir(), 'contract-pending');
}

function safeSid(sessionId) {
  return String(sessionId || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
}

// The agent type as spawn-guard and SubagentStart each see it: the part after
// any plugin namespace, lower-cased, general-purpose when none (the same rule
// as premiumAgentType in lib/premium-window.mjs, repeated here because that
// module loads the lock helper and this one must stay light). A start only
// consumes a record written for its own type, so a workflow-subagent start
// (which has no spawn-guard record) can never eat an ac-* spawn's record.
function typeToken(t) {
  const v = String(t || 'general-purpose').split(':').pop().trim().toLowerCase() || 'general-purpose';
  return v.replace(/[^a-z0-9_-]/g, '_').slice(0, 60);
}

// Record names: <sid>.<ms>.<random>[.<type>[+<type>...]].pending
// The first type is the one the spawn will start as; a later one is the type
// it was before a ladder rewrite (a harness that ignores the rewrite starts
// the original type). A record with no type (an older spawn-guard) matches
// any start.
function parseRecord(name) {
  const m = /^([^.]+)\.(\d+)\.[0-9a-f]+(?:\.([a-z0-9_+-]+))?\.pending$/.exec(name);
  return m ? { sid: m[1], t: Number(m[2]), types: m[3] ? m[3].split('+') : null } : null;
}

// Remove every expired record (any session). Called on write as well as on
// consume, so records nobody consumes (brevity_reinforce off, a spawn the
// harness denied) never accumulate.
function pruneExpiredRecords(dir, now) {
  try {
    for (const name of readdirSync(dir)) {
      const r = parseRecord(name);
      if (r && !(now - r.t < CONTRACT_PENDING_MS)) { try { unlinkSync(join(dir, name)); } catch { /* raced */ } }
    }
  } catch { /* fail open */ }
}

// spawn-guard: the contract (or the peer line) was appended to this spawn.
// `agentTypes`: the type it will start as, then (after a rewrite) its
// original type.
export function noteContractAppended(sessionId, now = Date.now(), agentTypes = null) {
  try {
    const dir = pendingDir();
    mkdirSync(dir, { recursive: true });
    pruneExpiredRecords(dir, now);
    const list = (Array.isArray(agentTypes) ? agentTypes : agentTypes ? [agentTypes] : []).map(typeToken);
    const tag = list.length ? `.${[...new Set(list)].join('+')}` : '';
    const rand = Math.random().toString(16).slice(2, 10);
    writeFileSync(join(dir, `${safeSid(sessionId)}.${now}.${rand}${tag}.pending`), '', { flag: 'wx' });
  } catch { /* fail open: the worst case is one duplicated contract */ }
}

// SubagentStart: true when a spawn-guard rewrite for this session AND this
// agent type is waiting (the oldest live one is consumed; a record whose
// primary type matches is taken before one that matches only its pre-rewrite
// type), so the hook must not reinforce. Expired records of every session are
// removed on the way. `agentType` null: no type filter.
export function consumeContractAppended(sessionId, now = Date.now(), agentType = null) {
  try {
    const dir = pendingDir();
    const want = agentType === null ? null : typeToken(agentType);
    const mine = [];
    pruneExpiredRecords(dir, now);
    for (const name of readdirSync(dir)) {
      const r = parseRecord(name);
      if (!r || !(now - r.t < CONTRACT_PENDING_MS) || r.sid !== safeSid(sessionId)) continue;
      const rank = want === null || !r.types ? 0 : r.types[0] === want ? 0 : r.types.includes(want) ? 1 : -1;
      if (rank >= 0) mine.push({ name, t: r.t, rank });
    }
    mine.sort((x, y) => x.rank - y.rank || x.t - y.t);
    for (const { name } of mine) {
      try { unlinkSync(join(dir, name)); return true; } catch { /* another start took it: try the next */ }
    }
    return false;
  } catch { return false; } // fail open: reinforce rather than lose the contract
}

// Remove files older than maxAgeMs from a marker directory (the hook's
// brevity-started/<agent_id> markers: one empty file per agent, never read
// back, so nothing else removes them). Opportunistic and fail-open.
export function pruneStaleMarkers(dir, maxAgeMs, now = Date.now()) {
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      try {
        const f = join(dir, name);
        if (now - statSync(f).mtimeMs > maxAgeMs) { unlinkSync(f); removed++; }
      } catch { /* raced or unreadable: leave it */ }
    }
  } catch { /* no dir yet */ }
  return removed;
}
