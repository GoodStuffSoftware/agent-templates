// knowledge-public: turn a user's global knowledge record into a public-safe proposal, or refuse it.
//
// The rules are the plugin's own leak scanner (scripts/lib/leak-scan-core.mjs: private paths, the OS handle, project
// names derived from the machine's dev folders and ~/.claude/projects, an optional private token file, git-sha-like
// runs). This file adds only what that scanner lacks for free text: an email class, and the rewrite step. No second
// list of names or paths lives here.
//
// Policy: text and examples are rewritten (leaks replaced by placeholders) and re-scanned; a record whose regex fields
// (trigger match/tool/args/result, unless) carry a leak is refused, because rewriting a regex would change what it matches.

import { originAllowed } from '../../hooks/lib/knowledge-hook-mode.mjs';
import { join, basename } from 'node:path';
import { existsSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { opt, stateRoot, configFilePath } from '../../hooks/lib/context.mjs';
import { defaultDevRoots } from './repo-discovery.mjs';
import { scanText, deriveTokens, compileDerived, escapeRe } from './leak-scan-core.mjs';
import { validateRecord, slugFor } from '../../hooks/lib/knowledge-store.mjs';

export const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const PUBLIC_NAMES = ['agent-companion'];

// Leak context for this machine. Read-only: lists the dev folders and ~/.claude/projects, never writes.
// Home resolves like the rest of the plugin (AGENT_COMPANION_HOME_OVERRIDE first), so tests stay in a temp dir.
export function buildLeakContext({ devRoots, claudeProjectsDir, tokenFile = null, users, ownNames = PUBLIC_NAMES } = {}) {
  const home = process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir();
  const handles = users || [];
  if (!users) {
    try { handles.push(userInfo().username); } catch { /* no passwd entry */ }
    if (process.env.USERNAME) handles.push(process.env.USERNAME);
    handles.push(basename(home));
  }
  const d = deriveTokens({
    devRoots: devRoots || [join(home, 'dev')], claudeProjectsDir: claudeProjectsDir === undefined ? join(home, '.claude', 'projects') : claudeProjectsDir,
    tokenFile, users: handles, ownNames, publicNames: [],
  });
  const derived = compileDerived({ names: d.names, joined: d.joined, prefixes: d.prefixes, users: d.users });
  const realUsers = new Set([...d.realUsers, ...handles.map((u) => String(u).toLowerCase())]);
  return { derived, realUsers, notes: d.notes };
}

// The leak context the publication leak check uses: the operator's private token file (option publication_leak_token_file,
// else <state root>/config/leak-tokens.txt when it exists) and the configured dev roots (the main checkout's parent plus ~/dev).
export function operatorLeakContext(over = {}) {
  const home = process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir();
  let tokenFile = null;
  try {
    const configured = opt('publication_leak_token_file', '');
    if (configured) tokenFile = configured;
    else { const d = configFilePath('leak-tokens.txt', stateRoot()); if (existsSync(d)) tokenFile = d; }
  } catch { tokenFile = null; }
  let devRoots;
  try { devRoots = [...new Set([join(home, 'dev'), ...defaultDevRoots({ home })])]; } catch { devRoots = undefined; }
  return buildLeakContext({ tokenFile, devRoots, ...over });
}

// All leak hits in a string (scanner classes plus emails).
export function findLeaks(text, ctx) {
  const s = String(text ?? '');
  const { hits } = scanText(s, { derived: ctx.derived, realUsers: ctx.realUsers, strict: true });
  const out = hits.map((h) => ({ label: h.label, token: h.token }));
  for (const m of s.matchAll(EMAIL_RE)) out.push({ label: 'email', token: m[0] });
  return out;
}

const PATH_RUN = '[^\\s"\'`<>|),;]*';
// Rewrite every leak in `text`. Returns { text, changes: [labels], residue: hits still found after the rewrite }.
export function sanitizeText(text, ctx) {
  let out = String(text ?? '');
  const changes = new Set();
  for (let pass = 0; pass < 4; pass += 1) {
    const hits = findLeaks(out, ctx);
    if (!hits.length) break;
    // longest token first so a path is replaced whole before its own fragments
    for (const h of [...hits].sort((a, b) => b.token.length - a.token.length)) {
      const isPath = h.label.startsWith('private-path');
      const re = new RegExp(escapeRe(h.token) + (isPath ? PATH_RUN : ''), 'gi');
      const rep = h.label === 'email' ? '<email>' : isPath ? '<path>' : h.label.startsWith('derived-') ? '<name>' : '<redacted>';
      if (re.test(out)) { out = out.replace(re, rep); changes.add(h.label); }
    }
  }
  return { text: out, changes: [...changes], residue: findLeaks(out, ctx) };
}

// A trigger is rebuilt from known keys only: an unknown key (a note, a path) would otherwise ride along unscanned.
const TRIGGER_KEYS = ['on', 'match', 'tool', 'args', 'result', 'roles'];
const whitelistTrigger = (t) => { const o = {}; for (const k of TRIGGER_KEYS) if (t && t[k] !== undefined) o[k] = structuredClone(t[k]); return o; };
const REGEX_FIELDS = ['match', 'tool', 'args', 'result'];
function regexStrings(rec) {
  const list = [];
  for (const t of Array.isArray(rec.triggers) ? rec.triggers : []) for (const f of REGEX_FIELDS) if (typeof t?.[f] === 'string') list.push([`trigger.${f}`, t[f]]);
  if (typeof rec.unless === 'string') list.push(['unless', rec.unless]);
  return list;
}

// -> { ok:true, proposal, changes } | { ok:false, reason }. Only the operator's live, active, global records qualify.
export function sanitizeRecord(rec, ctx) {
  if (rec.builtin) return { ok: false, reason: 'built-in (already public)' };
  if (!originAllowed(rec)) return { ok: false, reason: 'not written by the operator' };
  if (rec.status !== 'active') return { ok: false, reason: `status ${rec.status}` };
  if ((rec.scope?.level || 'global') !== 'global') return { ok: false, reason: `scope ${rec.scope.level} (only global records are exported)` };
  for (const [where, src] of regexStrings(rec)) {
    const hits = findLeaks(src, ctx);
    if (hits.length) return { ok: false, reason: `${where} contains ${[...new Set(hits.map((h) => h.label))].join(', ')}; a regex cannot be rewritten safely` };
  }
  const changes = new Set();
  const clean = (s) => { const r = sanitizeText(s, ctx); r.changes.forEach((c) => changes.add(c)); return r; };
  const t = clean(rec.text);
  if (t.residue.length) return { ok: false, reason: `text still has ${[...new Set(t.residue.map((h) => h.label))].join(', ')} after rewriting` };
  const out = {
    text: t.text, kind: rec.kind, enforce: rec.enforce, scope: { level: 'global' },
    triggers: (Array.isArray(rec.triggers) ? rec.triggers : []).map(whitelistTrigger),
  };
  for (const f of ['unless', 'repeat', 'deny_first']) if (rec[f] !== undefined) out[f] = rec[f];
  if (rec.examples) {
    out.examples = {};
    for (const k of ['fire', 'skip']) {
      if (!Array.isArray(rec.examples[k])) continue;
      out.examples[k] = [];
      for (const ex of rec.examples[k]) {
        if (typeof ex !== 'string') { // an event object: any leak in it drops this example only
          if (findLeaks(JSON.stringify(ex), ctx).length) { changes.add('example-dropped'); continue; }
          out.examples[k].push(ex);
        } else { const r = clean(ex); if (r.residue.length) { changes.add('example-dropped'); continue; } out.examples[k].push(r.text); }
      }
    }
  }
  const id = slugFor(out.text, new Set());
  const v = validateRecord({ id, ...out });
  if (!v.ok) return { ok: false, reason: `invalid after rewriting: ${v.errors.join('; ')}` };
  // Last gate: the whole proposal, as it would be written, must scan clean.
  const final = findLeaks(JSON.stringify({ id, ...out }), ctx);
  if (final.length) return { ok: false, reason: `proposal still has ${[...new Set(final.map((h) => h.label))].join(', ')} after rewriting` };
  return { ok: true, proposal: { id, ...out }, changes: [...changes] };
}
